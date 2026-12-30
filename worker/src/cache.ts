/**
 * The only module that talks to a cache. One connection per action, opened when the action holds a turn
 * and closed when it ends: no pool, no reconnection, no command that is not in the lists below, on top of
 * what the engine's own users allow. The first commands name the connection and ask the engine not to count
 * what the browser reads as use of the key (`CLIENT NO-TOUCH`), so looking does not change what gets evicted.
 *
 * Limits: time to connect, per command and in total, and bytes received. The last one is counted on the
 * socket, because no command bounds the size of an element: fifty elements of 20 MB are 1 GB in one reply.
 */
import { Redis } from "ioredis";
import type { CacheConnection } from "./connection";
import { CacheError, cacheErrorOf } from "./errors";
import { CommandError } from "./protocol";

export const CONNECT_TIMEOUT_MS = 3_000;
export const COMMAND_TIMEOUT_MS = 3_000;
/** The whole of an action's work on the cache, the connection included. */
export const ENGINE_TIMEOUT_MS = 10_000;
export const MAX_RECEIVED_BYTES = 4 * 1024 * 1024;

const COMMANDS = {
  read: new Set(["SCAN", "TYPE", "PTTL", "STRLEN", "GETRANGE", "HLEN", "HSCAN", "HSTRLEN", "HMGET", "LLEN", "LRANGE", "SCARD", "SSCAN", "ZCARD", "ZRANGE", "XLEN", "XRANGE", "MEMORY USAGE", "OBJECT ENCODING", "OBJECT IDLETIME", "OBJECT FREQ", "INFO", "DBSIZE"]),
  delete: new Set(["TYPE", "UNLINK"]),
};
export type CacheUser = keyof typeof COMMANDS;

export type Argument = string | number | Buffer;
/** A command, and its reply with every string as bytes. */
export type Command = [name: string, ...args: Argument[]];

export interface CacheSession {
  /** One command. An engine error is a CacheError, without the engine's words. */
  call(...command: Command): Promise<unknown>;
  /** Several in one round trip; each answers its reply or its CacheError. One that loses the connection throws. */
  callAll(commands: Command[]): Promise<unknown[]>;
  /** Whether the engine accepted NO-TOUCH. */
  readonly noTouch: boolean;
  readonly received: number;
}

export interface CacheLimits {
  engineTimeoutMs?: number;
  commandTimeoutMs?: number;
  maxReceivedBytes?: number;
}

/** Codes after which the connection is not used again. */
const LOST = new Set(["CACHE_UNREACHABLE", "CACHE_TIMEOUT", "VALUE_TOO_LARGE"]);

/** Opens the cache, does `work` and closes it, whatever happens. `onEnd` gets the bytes received. */
export async function withCache<T>(connection: CacheConnection, user: CacheUser, work: (session: CacheSession) => Promise<T>, { engineTimeoutMs = ENGINE_TIMEOUT_MS, commandTimeoutMs = COMMAND_TIMEOUT_MS, maxReceivedBytes = MAX_RECEIVED_BYTES }: CacheLimits = {}, onEnd: (received: number) => void = () => {}): Promise<T> {
  const { username, password } = connection.users[user];
  const redis = new Redis({
    host: connection.host,
    port: connection.port,
    ...(connection.tls ? { tls: connection.tls } : {}),
    lazyConnect: true,
    protocol: 2,
    connectTimeout: Math.min(CONNECT_TIMEOUT_MS, engineTimeoutMs),
    commandTimeout: commandTimeoutMs,
    disableClientInfo: true,
    enableReadyCheck: false,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
    autoResendUnfulfilledCommands: false,
    autoResubscribe: false,
  });
  const close = () => {
    redis.disconnect();
    // disconnect() only says goodbye: what the engine is still sending would go on arriving.
    redis.stream?.destroy();
  };
  let received = 0;
  // Why this side closed the socket: what a command in flight fails with instead of "connection closed".
  let stopped: CacheError | undefined;
  const stop = (reason: CacheError) => {
    stopped ??= reason;
    close();
  };
  // Without a listener the library prints the error, with the command and its arguments.
  let lost: unknown;
  redis.on("error", (error) => (lost ??= error));
  const failure = (raised: unknown): Error => {
    if (stopped) return stopped;
    const error = cacheErrorOf(raised);
    // "Connection is closed" says less than what closed it.
    return lost && error instanceof CacheError && error.code === "CACHE_UNREACHABLE" ? cacheErrorOf(lost) : error;
  };
  redis.once("connect", () => {
    redis.stream.on("data", (chunk: Uint8Array) => {
      received += chunk.length;
      if (received > maxReceivedBytes) stop(new CacheError("the cache answered with more than one action may bring", 413, "VALUE_TOO_LARGE"));
    });
  });
  const deadline = setTimeout(() => stop(new CacheError("the cache took longer than one action may", 504, "CACHE_TIMEOUT")), engineTimeoutMs);

  const send = async ([name, ...args]: Command): Promise<unknown> => {
    const [verb, ...sub] = name.split(" ");
    try {
      return await redis.callBuffer(verb!, ...sub, ...args);
    } catch (error) {
      throw failure(error);
    }
  };
  const allowed = (command: Command) => {
    if (!COMMANDS[user].has(command[0])) throw new Error(`${command[0]} is not one of the Cache browser's commands`);
    return send(command);
  };
  try {
    try {
      await redis.connect();
    } catch (error) {
      throw failure(error);
    }
    // Here and not in the library's options, which only warn when the engine refuses it.
    await send(username === undefined ? ["AUTH", password] : ["AUTH", username, password]);
    const [, touch] = await Promise.allSettled([send(["CLIENT", "SETNAME", "np-cache-browser"]), send(["CLIENT", "NO-TOUCH", "ON"])]);
    return await work({
      call: (...command) => allowed(command),
      callAll: async (commands) => {
        const replies = await Promise.all(commands.map((command) => allowed(command).catch((error: unknown) => error)));
        for (const reply of replies) if (reply instanceof Error && (!(reply instanceof CacheError) || LOST.has(reply.code))) throw reply;
        return replies;
      },
      noTouch: touch!.status === "fulfilled",
      get received() {
        return received;
      },
    });
  } finally {
    clearTimeout(deadline);
    close();
    onEnd(received);
  }
}

/** Who may be at work: at most `maxConcurrent` actions, and `maxPerCache` on one cache. */
export interface Turns {
  /** Waits up to `waitMs` for a turn on a cache; WORKER_BUSY when none comes. Call what it answers to give it back. */
  take(cache: string, waitMs: number): Promise<() => void>;
}

export function createTurns({ maxConcurrent, maxPerCache }: { maxConcurrent: number; maxPerCache: number }): Turns {
  let working = 0;
  const perCache = new Map<string, number>();
  const waiting: Array<{ cache: string; start: () => void }> = [];
  const free = (cache: string) => working < maxConcurrent && (perCache.get(cache) ?? 0) < maxPerCache;
  const begin = (cache: string) => {
    working += 1;
    perCache.set(cache, (perCache.get(cache) ?? 0) + 1);
    let given = false;
    return () => {
      if (given) return;
      given = true;
      working -= 1;
      const left = perCache.get(cache)! - 1;
      if (left) perCache.set(cache, left);
      else perCache.delete(cache);
      const next = waiting.findIndex((entry) => free(entry.cache));
      if (next >= 0) waiting.splice(next, 1)[0]!.start();
    };
  };
  return {
    take(cache, waitMs) {
      if (free(cache)) return Promise.resolve(begin(cache));
      return new Promise((resolve, reject) => {
        const entry = {
          cache,
          start: () => {
            clearTimeout(timer);
            resolve(begin(cache));
          },
        };
        const timer = setTimeout(() => {
          waiting.splice(waiting.indexOf(entry), 1);
          reject(new CommandError("the Cache browser is busy with other requests", 429, "WORKER_BUSY"));
        }, waitMs);
        waiting.push(entry);
      });
    },
  };
}
