/**
 * How much one cache may be asked for in a day: keys walked and bytes received, counted in memory (zero
 * after a restart, one count per replica), by UTC day. It exists for services that bill by use; the limit is
 * the worker's, so no page and no script goes around it.
 */
import { CommandError } from "./protocol";
import { DAILY_BYTES_MAX, DAILY_KEYS_MAX } from "./settings";

export interface DailyLimits {
  keys: number;
  bytes: number;
}

export interface DailyUse {
  /** Refuses when the cache's day is spent; otherwise how many keys are left to walk. */
  check(cache: string, limits: DailyLimits): number;
  add(cache: string, use: DailyLimits): void;
}

/** A metered service has the most as its default; any other has a limit only when a setting gives one. */
export function dailyLimitsFor(metered: boolean, settings: { dailyKeys?: number; dailyBytes?: number }): DailyLimits {
  return {
    keys: settings.dailyKeys ?? (metered ? DAILY_KEYS_MAX : Infinity),
    bytes: settings.dailyBytes ?? (metered ? DAILY_BYTES_MAX : Infinity),
  };
}

export function createDailyUse(now: () => number = Date.now): DailyUse {
  let day = "";
  const used = new Map<string, DailyLimits>();
  const today = () => {
    const current = new Date(now()).toISOString().slice(0, 10);
    if (current !== day) {
      day = current;
      used.clear();
    }
    return used;
  };
  return {
    check(cache, limits) {
      const spent = today().get(cache) ?? { keys: 0, bytes: 0 };
      if (spent.keys >= limits.keys || spent.bytes >= limits.bytes) {
        const again = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString();
        throw new CommandError(`the Cache browser reached its daily limit on this cache; it starts again at ${again}`, 429, "DAILY_LIMIT_REACHED");
      }
      return limits.keys - spent.keys;
    },
    add(cache, { keys, bytes }) {
      const uses = today();
      const spent = uses.get(cache) ?? { keys: 0, bytes: 0 };
      uses.set(cache, { keys: spent.keys + keys, bytes: spent.bytes + bytes });
    },
  };
}
