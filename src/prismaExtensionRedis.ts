import {Prisma} from '@prisma/client/extension';
import {
  getAutoKeyGen,
  getKeyGen,
  getKeyPatternGen,
  snakeCase,
} from './cacheKey';
import {
  autoCacheAction,
  autoInvalidateAction,
  cache,
  customCacheAction,
  customUncacheAction,
  isAutoCacheEnabled,
  isAutoInvalidateEnabled,
  isCustomCacheEnabled,
  isCustomUncacheEnabled,
  uncache,
} from './cacheUncache';
import type {WarmOptions, WarmQuery} from './cacheWarmer';
import {createCacheWarmer} from './cacheWarmer';
import {
  DEFAULT_DELIMITER,
  DEFAULT_PREFIX,
  JSON_UNSUPPORTED_HINT,
} from './constants';
import {createDebugLogger, noopLogger} from './debug';
import {checkHealth} from './healthCheck';
import type {CleanupOptions, FlushModelOptions} from './maintenance';
import {
  cleanupOrphanedKeys,
  flushModelCache,
  getCacheStats,
} from './maintenance';
import {
  getServerClock,
  probeJsonSupport,
  type RedisClientInput,
  resolveRedisApi,
} from './redisApi';
import type {
  CacheParams,
  ExtendedModel,
  NonCachedMetaResult,
  PrismaExtensionRedisOptions,
  UncacheParams,
} from './types';
import {validateConfig} from './validation';

/**
 * Creates a Prisma extension that adds Redis caching capabilities.
 *
 * @param options - Configuration options for the extension
 * @param options.config - Cache configuration (ttl, stale, auto, type, etc.)
 * @param options.client - Your Redis client instance (ioredis-family,
 * Upstash-style, or a custom RedisApi implementation)
 * @returns A Prisma extension with caching methods and automatic query caching
 *
 * @example
 * ```typescript
 * import { PrismaClient } from './generated/prisma/client';
 * import { PrismaExtensionRedis } from 'prisma-extension-redis';
 * import { Redis } from 'iovalkey'; // or ioredis, or @upstash/redis
 *
 * const prisma = new PrismaClient({ adapter }).$extends(
 *   PrismaExtensionRedis({
 *     config: { ttl: 60, stale: 30, auto: true, type: 'JSON' },
 *     client: new Redis({ host: 'localhost', port: 6379 }),
 *   })
 * );
 * ```
 */
export const PrismaExtensionRedis = <C extends RedisClientInput>(
  options: PrismaExtensionRedisOptions<C>,
) => {
  const {
    config,
    config: {auto, cacheKey},
    client,
  } = options;

  // Validate configuration at initialization
  validateConfig(config);

  const {delimiter, caseTransformer, prefix} = cacheKey ?? {};

  // Accepts an ioredis-compatible instance, an Upstash-style REST
  // client, or a custom RedisApi implementation — always caller-owned
  const {api} = resolveRedisApi(client);
  const redis = client;

  // Keep cache timestamps aligned with the Redis server's clock; sync
  // failures degrade to the local clock and are reported for visibility
  const logger = config.debug ? createDebugLogger(config.debug) : noopLogger;
  const clock = getServerClock(api, error => {
    logger.warn(`Redis TIME sync failed; timestamps use the local clock`, {
      error: error.message,
    });
    if (config.onError) config.onError(error);
  });
  void clock.prime();

  // A JSON config against a server without RedisJSON does not crash — it
  // silently serves every query from the database, so the misconfiguration
  // is announced through every available channel exactly once
  if (config.type === 'JSON') {
    void probeJsonSupport(api).then(({supported, error}) => {
      if (supported) return;
      const problem = new Error(
        `prisma-extension-redis: ${JSON_UNSUPPORTED_HINT}${
          error ? ` (probe failed with: ${error.message})` : ''
        }`,
      );
      console.warn(problem.message);
      logger.warn(problem.message);
      if (config.onError) config.onError(problem);
    });
  }

  const getKey = getKeyGen(delimiter, caseTransformer, prefix);
  const getAutoKey = getAutoKeyGen(getKey);
  const getKeyPattern = getKeyPatternGen(delimiter, caseTransformer, prefix);

  // Bind maintenance utilities with configured prefix/delimiter
  const configuredPrefix = prefix ?? DEFAULT_PREFIX;
  const configuredDelimiter = delimiter ?? DEFAULT_DELIMITER;

  // Auto keys are `prefix:model:op:operation:key:hash` after the case
  // transformer; the op segment scopes the pattern to auto-cache entries
  // so custom keys under the same model survive write invalidation
  const transform = caseTransformer ?? snakeCase;
  const autoKeyPatternFor = (model: string) =>
    [transform(configuredPrefix), transform(model), transform('op'), '*'].join(
      configuredDelimiter,
    );

  return Prisma.defineExtension({
    name: 'prisma-extension-redis',
    client: {
      /**
       * The Redis client you supplied, exactly as typed, for direct
       * access if needed.
       */
      redis,

      /**
       * Generates a cache key from the provided parameters.
       * @param options - Key generation options
       * @param options.params - Array of key-value pairs to include in the key
       * @returns A formatted cache key string
       * @example
       * ```typescript
       * const key = prisma.getKey({ params: [{ prisma: 'User' }, { id: '1' }] });
       * // Returns: 'prisma:user:id:1'
       * ```
       */
      getKey,

      /**
       * Generates a cache key pattern for wildcard invalidation.
       * @param options - Pattern generation options
       * @param options.params - Array of key-value pairs, use '*' or 'glob' for wildcards
       * @returns A pattern string for Redis SCAN matching
       * @example
       * ```typescript
       * const pattern = prisma.getKeyPattern({ params: [{ prisma: 'User' }, { glob: '*' }] });
       * // Returns: 'prisma:user:*'
       * ```
       */
      getKeyPattern,

      /**
       * Generates an auto-cache key based on model, operation, and arguments.
       * Used internally for automatic cache key generation.
       * @param options - Auto-key generation options
       * @param options.model - The Prisma model name
       * @param options.operation - The Prisma operation (findUnique, findMany, etc.)
       * @param options.args - The query arguments
       * @returns A unique cache key for the query
       */
      getAutoKey,

      /**
       * Get cache statistics for monitoring.
       * @returns Cache statistics including total keys, keys by model, and estimated size
       */
      getCacheStats: () =>
        getCacheStats(
          api,
          configuredPrefix,
          configuredDelimiter,
          caseTransformer,
        ),

      /**
       * Clean up cache keys for models that no longer exist in the schema.
       */
      cleanupOrphanedKeys: (
        validModels: string[],
        opts?: Partial<Omit<CleanupOptions, 'redis' | 'validModels'>>,
      ) =>
        cleanupOrphanedKeys({
          redis: api,
          validModels,
          prefix: configuredPrefix,
          delimiter: configuredDelimiter,
          caseTransformer,
          ...opts,
        }),

      /**
       * Flush all cache entries for a specific model.
       */
      flushModelCache: (
        model: string,
        opts?: Partial<Omit<FlushModelOptions, 'redis' | 'model'>>,
      ) =>
        flushModelCache({
          redis: api,
          model,
          prefix: configuredPrefix,
          delimiter: configuredDelimiter,
          caseTransformer,
          ...opts,
        }),

      /**
       * Write a value to the cache directly, without a database
       * operation. The entry uses the same envelope cached reads
       * consume, so auto and custom cached queries serve it until it
       * expires after ttl + stale seconds.
       * @param options - Key, value, and optional ttl/stale overrides
       * @returns The entry's cachedAt/expiresAt/staleUntil timestamps
       * @example
       * ```typescript
       * await prisma.cache({key: 'prisma:user:id:1', value: user, ttl: 60});
       * ```
       */
      cache: (options: Omit<CacheParams, 'redis' | 'config' | 'clock'>) =>
        cache({redis: api, config, clock, ...options}),

      /**
       * Delete cache entries directly, without a database operation.
       * Exact keys are removed immediately; when hasPattern is true,
       * keys containing glob characters (* or ?) are expanded with SCAN
       * while the remaining exact keys are still removed directly.
       * @param options - Keys or patterns to remove
       * @returns The number of cache entries deleted
       * @example
       * ```typescript
       * const {deleted} = await prisma.uncache({
       *   uncacheKeys: ['prisma:user:id:1', 'prisma:post:*'],
       *   hasPattern: true,
       * });
       * ```
       */
      uncache: (options: Omit<UncacheParams, 'redis'>) =>
        uncache({
          redis: api,
          chunkSize: config.chunkSize,
          maxConcurrentBatches: config.maxConcurrentBatches,
          ...options,
        }),

      /**
       * Check Redis connection health. When the extension is configured
       * with type JSON, the result also reports RedisJSON support.
       */
      healthCheck: () => checkHealth(api, {checkJson: config.type === 'JSON'}),

      /**
       * Warm the cache with predefined queries.
       * Note: This returns a function that must be called with the extended prisma client.
       */
      createCacheWarmer: (prisma: unknown) =>
        createCacheWarmer(
          prisma,
          {ttl: config.ttl, stale: config.stale},
          getAutoKey,
        ),

      /**
       * Warm the cache with predefined queries using this client.
       * @param queries - Array of queries to warm
       * @param options - Warming options (concurrency, callbacks)
       */
      warmCache: function (
        this: unknown,
        queries: WarmQuery[],
        opts?: WarmOptions,
      ) {
        const warmer = createCacheWarmer(
          this,
          {ttl: config.ttl, stale: config.stale},
          getAutoKey,
        );
        return warmer(queries, opts);
      },
    },
    model: {
      $allModels: {} as ExtendedModel,
    },
    query: {
      $allModels: {
        async $allOperations(options) {
          const {args, query} = options;

          if (isAutoCacheEnabled({auto, options}))
            return autoCacheAction(
              {
                redis: api,
                options,
                config,
              },
              getAutoKey,
            );

          if (isCustomCacheEnabled({options}))
            return customCacheAction({
              redis: api,
              options,
              config,
            });

          if (isAutoInvalidateEnabled({auto, options}))
            return autoInvalidateAction(
              {redis: api, options, config},
              autoKeyPatternFor(options.model),
            );

          if (isCustomUncacheEnabled({options}))
            return customUncacheAction({
              redis: api,
              options,
              config,
            });

          const executeNonCached = () =>
            query({
              ...args,
              cache: undefined,
              meta: undefined,
              uncache: undefined,
            });

          // recache re-runs the query; uncache is a no-op because nothing
          // was written to the cache on this path
          const buildNonCached = (result: unknown): NonCachedMetaResult => ({
            result,
            meta: {
              cachedAt: 0,
              expiresAt: 0,
              isCached: false,
              key: '',
              recache: async () => buildNonCached(await executeNonCached()),
              source: 'db',
              staleUntil: 0,
              uncache: async () => ({deleted: 0}),
            },
          });

          const result = await executeNonCached();

          // If meta is not requested, return plain result
          if (!args.meta) return result;

          return buildNonCached(result);
        },
      },
    },
  });
};
