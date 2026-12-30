/**
 * Every failure of this worker as a code, and what the log may say about one: the code alone.
 *
 * Redis repeats a command's arguments in its errors (`unknown command 'X', with args beginning with: ...`),
 * and the client library attaches the whole command to the error it throws. Both can hold a key's name, a
 * pattern or a password, so an engine error is turned into a code here, and its text and object are dropped.
 */
import { PlatformError } from "./platform";
import { CommandError } from "./protocol";

/** A failure of the cache: a code and the worker's own words, nothing of the engine's. */
export class CacheError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) {
    super(message);
    this.name = "CacheError";
  }
}

const NETWORK = new Set(["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "ECONNABORTED"]);

/** What the engine or the client library raised, as a CacheError. */
export function cacheErrorOf(raised: unknown): Error {
  if (raised instanceof CacheError || raised instanceof CommandError || raised instanceof PlatformError) return raised;
  const { message = "", code = "" } = (raised ?? {}) as { message?: string; code?: string };
  if (/^(WRONGPASS|NOAUTH)\b/.test(message)) return new CacheError("the cache refused the Cache browser's user or password", 502, "CACHE_AUTH_FAILED");
  if (/^NOPERM\b/.test(message) || /unknown (sub)?command/i.test(message)) return new CacheError("the cache does not allow a command this action needs", 502, "COMMAND_NOT_ALLOWED");
  if (/^(MOVED|ASK|CROSSSLOT|CLUSTERDOWN)\b/.test(message)) return new CacheError("the cache is a cluster, which this version does not open", 501, "CLUSTER_NOT_SUPPORTED");
  if (/^WRONGTYPE\b/.test(message)) return new CacheError("the key holds another type now", 409, "KEY_CHANGED");
  if (/timed out/i.test(message) || code === "ETIMEDOUT") return new CacheError("the cache did not answer in time", 504, "CACHE_TIMEOUT");
  if (NETWORK.has(code) || /connection is closed|socket closed|certificate|tls|ssl|getaddrinfo/i.test(`${message} ${code}`)) return new CacheError("the cache could not be reached, or the connection to it was lost", 502, "CACHE_UNREACHABLE");
  return new CacheError("the cache answered with an error", 502, "CACHE_ERROR");
}

/** The error's code, or WORKER for one this worker did not raise. */
export const codeOf = (error: unknown): string => (error instanceof CommandError || error instanceof PlatformError || error instanceof CacheError ? error.code : "WORKER");

/** What the log says about an error: its code, and for a call to nullplatform the HTTP status. */
export const logText = (error: unknown): string => `${codeOf(error)}${error instanceof PlatformError ? ` (HTTP ${error.status})` : ""}`;

/** An error as the requester reads it, sealed. Every message is this worker's own; an unexpected error has none. */
export function describeError(error: unknown): { status: number; code: string; message: string } {
  if (error instanceof CommandError || error instanceof PlatformError || error instanceof CacheError) return { status: error.status, code: error.code, message: error.message };
  return { status: 500, code: "WORKER", message: "the worker failed while running the action" };
}
