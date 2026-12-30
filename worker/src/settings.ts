/**
 * The Cache browser's settings, read once at startup. Unset or blank is the default; anything else must be
 * a whole number within the range, or the worker does not start. Every setting has a maximum: a setting can
 * make the browser ask the cache for less, never for more than the limits here.
 */
export class SettingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettingError";
  }
}

export type Env = Record<string, string | undefined>;

export interface CacheSettings {
  /** Actions at work on any cache at the same time. */
  maxConcurrent: number;
  /** Actions at work on one cache at the same time. */
  maxPerCache: number;
  /** Keys one action walks with SCAN. */
  maxKeysWalked: number;
  /** Keys and bytes per cache and UTC day. Undefined: the default, which is the most on a metered service and none on any other. */
  dailyKeys?: number;
  dailyBytes?: number;
}

export const DAILY_KEYS_MAX = 10_000_000;
export const DAILY_BYTES_MAX = 2 * 1024 ** 3;
export const MAX_KEYS_WALKED = 100_000;

/** A positive whole number from `env[name]`, at most `max`, or `fallback` when it is unset or blank. */
function positiveInteger<F extends number | undefined>(env: Env, name: string, fallback: F, max: number): number | F {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(value) || value <= 0) throw new SettingError(`${name} must be a positive whole number`);
  if (value > max) throw new SettingError(`${name} must be at most ${max}, not ${value}`);
  return value;
}

export function cacheSettingsOf(env: Env): CacheSettings {
  return {
    maxConcurrent: positiveInteger(env, "CACHE_BROWSER_MAX_CONCURRENT", 8, 16),
    maxPerCache: positiveInteger(env, "CACHE_BROWSER_MAX_PER_CACHE", 2, 4),
    maxKeysWalked: positiveInteger(env, "CACHE_BROWSER_MAX_KEYS_WALKED", MAX_KEYS_WALKED, MAX_KEYS_WALKED),
    dailyKeys: positiveInteger(env, "CACHE_BROWSER_DAILY_KEYS", undefined, DAILY_KEYS_MAX),
    dailyBytes: positiveInteger(env, "CACHE_BROWSER_DAILY_BYTES", undefined, DAILY_BYTES_MAX),
  };
}

/** What the user who created the action must hold at the link's NRN. */
export interface Permissions {
  read: string;
  reveal: string;
  delete: string;
}

export function permissionsOf(env: Env): Permissions {
  const name = (variable: string, fallback: string) => {
    const value = env[variable]?.trim() || fallback;
    if (!/^[a-z][a-z0-9_-]*(:[a-z0-9_-]+)+$/.test(value)) throw new SettingError(`${variable} must be a platform action, like ${fallback}`);
    return value;
  };
  return {
    read: name("CACHE_BROWSER_PERMISSION_READ", "service:link:read"),
    reveal: name("CACHE_BROWSER_PERMISSION_REVEAL", "service:link:read-secrets"),
    delete: name("CACHE_BROWSER_PERMISSION_DELETE", "service:link:write"),
  };
}
