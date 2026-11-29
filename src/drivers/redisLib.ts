/**
 * ioredis and its command table (each command's flags: readonly, write, blocking…), loaded on the first Redis
 * connection (`redisLib()` in redis.ts) from its own file, dist/redis.js (esbuild.mjs LIBRARY_BUNDLES). Pure
 * JavaScript. Pinned to 5.11.1 (the mature line; 6.x is newer, decision R1).
 */
import Redis from 'ioredis';
import { exists, getKeyIndexes, hasFlag } from '@ioredis/commands';

/** A command's flags as ioredis knows them, or undefined for a command it doesn't know (module commands). */
export function commandFlags(name: string): string[] | undefined {
  const n = name.toLowerCase();
  if (!exists(n)) return undefined;
  return ['readonly', 'write', 'admin', 'blocking', 'pubsub', 'noscript', 'loading', 'stale'].filter((f) => hasFlag(n, f as Parameters<typeof hasFlag>[1]));
}

export { Redis, getKeyIndexes };
