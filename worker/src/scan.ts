/**
 * Finds keys with SCAN, a stretch of the keyspace per action. A search that finds little walks a lot, so a
 * walk ends at whichever comes first: enough keys, the end, so many keys walked, or so much time. The answer
 * says which, and a cursor to go on from; nothing goes on by itself. KEYS, which blocks the engine for the
 * whole keyspace, is never used.
 */
import type { CacheSession } from "./cache";
import { CacheError } from "./errors";
import type { KeyRefs } from "./keyRef";
import { type KeyName, createMatcher, keyNameOf } from "./names";
import { type KeySummary, type KeyType, type SampleAnswer, type ScanAnswer, isKeyType } from "./protocol";
import { describeKeys, numberOf } from "./value";

/** The most SCAN looks at in one call: each call blocks the engine for as long as it takes. */
export const COUNT_MAX = 1_000;
export const SCAN_BUDGET_MS = 6_000;
/** Keys a sample measures, and the largest of them it lists. */
export const SAMPLE_KEYS = 1_000;
export const SAMPLE_LISTED = 50;

export interface WalkLimits {
  /** Keys this action may walk. */
  maxKeys: number;
  budgetMs?: number;
  now?: () => number;
}

export interface Search {
  match: string;
  type: KeyType | null;
  cursor: string;
}

/** Told of every key walked, as it is walked: a walk that fails half way counts too. */
export type OnWalked = (keys: number) => void;

/** `section:field` of INFO. Every field is optional: a managed service leaves out what it wants. */
export function parseInfo(reply: unknown): Map<string, string> {
  const lines = (reply as Buffer).toString("utf8").split(/\r?\n/);
  return new Map(lines.filter((line) => line && !line.startsWith("#")).map((line) => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1)]));
}

/** Keys in the databases this browser does not look into, every one but 0; null when INFO has no keyspace section. */
export function otherKeysOf(reply: unknown): number | null {
  if (!/(^|\n)# Keyspace/i.test(String(reply))) return null;
  return [...parseInfo(reply)].reduce((sum, [name, value]) => sum + (/^db[1-9]\d*$/.test(name) ? Number(/(?:^|,)keys=(\d+)/.exec(value)?.[1] ?? 0) : 0), 0);
}

/**
 * How many keys database 0 has and how many of them expire, from the one line of INFO that has both: counted apart,
 * keys that expire in between make it look as if every key did. Null when the cache does not say, or not both.
 */
export function keyspaceOf(reply: unknown): { keys: number; expires: number | null } | null {
  if (otherKeysOf(reply) === null) return null;
  const line = parseInfo(reply).get("db0");
  // A database with no keys has no line.
  if (line === undefined) return { keys: 0, expires: 0 };
  const [keys, expires] = ["keys", "expires"].map((name) => Number(new RegExp(`(?:^|,)${name}=(\\d+)`).exec(line)?.[1] ?? NaN)) as [number, number];
  return Number.isNaN(keys) ? null : { keys, expires: expires <= keys ? expires : null };
}

/** How many keys there are: an answer that says only the first is taken for the whole cache. */
async function countKeys(session: CacheSession): Promise<{ total: number; other_keys: number | null }> {
  const total = (await session.call("DBSIZE")) as number;
  const [keyspace] = await session.callAll([["INFO", "keyspace"]]);
  return { total, other_keys: keyspace instanceof CacheError ? null : otherKeysOf(keyspace) };
}

interface Found {
  bytes: Buffer;
  name: KeyName;
}

async function scanOnce(session: CacheSession, cursor: string, count: number, { match, type }: Pick<Search, "match" | "type">): Promise<{ cursor: string; names: Buffer[] }> {
  const [next, names] = (await session.call("SCAN", cursor, ...(match === "*" ? [] : ["MATCH", match]), "COUNT", count, ...(type ? ["TYPE", type] : []))) as [Buffer, Buffer[]];
  return { cursor: next.toString("latin1"), names };
}

async function summaries(session: CacheSession, refs: KeyRefs, linkId: string, found: Found[]): Promise<KeySummary[]> {
  const described = await describeKeys(session, found.map(({ bytes }) => bytes));
  return found.flatMap(({ bytes, name }, index) => {
    const known = described[index];
    if (!known) return [];
    const ref = refs.make(linkId, bytes);
    return [{ key_ref: ref, label: refs.label(linkId, bytes, name), sensitive: name.sensitive, ...known, readable: ref !== null && isKeyType(known.type) }];
  });
}

export async function scanKeys(session: CacheSession, refs: KeyRefs, linkId: string, { limit, ...search }: Search & { limit: number }, { maxKeys, budgetMs = SCAN_BUDGET_MS, now = Date.now }: WalkLimits, onWalked: OnWalked = () => {}): Promise<ScanAnswer> {
  const until = now() + budgetMs;
  const { total, other_keys } = await countKeys(session);
  const matches = createMatcher(search.match);
  // SCAN can give a key twice; within an answer it is given once.
  const found = new Map<string, Found>();
  let { cursor } = search;
  let walked = 0;
  let count = limit;
  let stoppedBy: ScanAnswer["stopped_by"] | undefined;
  while (!stoppedBy) {
    const step = Math.min(count, maxKeys - walked);
    const reply = await scanOnce(session, cursor, step, search);
    walked += step;
    onWalked(step);
    // What a search may not find is dropped without a trace: nothing below, nor the answer, depends on it.
    const fresh = reply.names.map((bytes) => ({ bytes, name: keyNameOf(bytes) })).filter(({ bytes, name }) => !found.has(bytes.toString("latin1")) && matches(name));
    const again = found.size + fresh.length > 2 * limit && step > limit;
    if (again) {
      // A long stretch without results and then many at once. All of them are answered or none: the
      // cursor cannot point inside a step. So the same step again, shorter.
      count = limit;
    } else {
      for (const key of fresh) found.set(key.bytes.toString("latin1"), key);
      cursor = reply.cursor;
      count = fresh.length ? limit : Math.min(count * 2, COUNT_MAX);
    }
    if (!again && cursor === "0") stoppedBy = "end";
    else if (found.size >= limit) stoppedBy = "limit";
    else if (walked >= maxKeys) stoppedBy = "walked";
    else if (now() >= until) stoppedBy = "time";
  }
  return { keys: await summaries(session, refs, linkId, [...found.values()]), cursor, walked: Math.min(walked, total), total, other_keys, stopped_by: stoppedBy };
}

/**
 * One stretch of the keyspace, every key of it measured. SCAN walks in hash order, so a stretch is close to a
 * random sample. `bytes` is of all of them, whatever the search: it says nothing about what the search left out.
 */
export async function sampleKeys(session: CacheSession, refs: KeyRefs, linkId: string, { match, type, cursor }: Search, { maxKeys }: WalkLimits, onWalked: OnWalked = () => {}): Promise<SampleAnswer> {
  const { total, other_keys } = await countKeys(session);
  const step = Math.min(SAMPLE_KEYS, maxKeys);
  const reply = await scanOnce(session, cursor, step, { match: "*", type: null });
  onWalked(step);
  const names = [...new Map(reply.names.map((name) => [name.toString("latin1"), name])).values()];
  const sizes = (await session.callAll(names.map((name) => ["MEMORY USAGE", name]))).map(numberOf);
  const types = type ? (await session.callAll(names.map((name) => ["TYPE", name]))).map(String) : [];
  const matches = createMatcher(match);
  const listed = names
    .map((bytes, index) => ({ bytes, name: keyNameOf(bytes), size: sizes[index] ?? 0, type: types[index] }))
    .filter((key) => (!type || key.type === type) && matches(key.name))
    .sort((a, b) => b.size - a.size)
    .slice(0, SAMPLE_LISTED);
  const known = sizes.filter((size) => size !== null);
  return {
    keys: await summaries(session, refs, linkId, listed),
    cursor: reply.cursor,
    walked: names.length,
    total,
    other_keys,
    stopped_by: reply.cursor === "0" ? "end" : "walked",
    // Not one key measured: this cache does not say. An empty stretch holds nothing.
    bytes: known.length || !names.length ? known.reduce((sum, size) => sum + size, 0) : null,
  };
}
