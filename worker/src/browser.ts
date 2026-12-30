/**
 * What each action does on a cache, in this order: the cache's daily limit, a turn, the claim of the action
 * (the caller's, `onTurn`), and only then a connection. It logs what an action cost, and nothing of what it saw.
 */
import { type CacheLimits, type CacheSession, type Command, type CacheUser, ENGINE_TIMEOUT_MS, type Turns, withCache } from "./cache";
import type { CacheConnection } from "./connection";
import { type DailyUse, dailyLimitsFor } from "./daily";
import { CacheError } from "./errors";
import type { KeyRefs } from "./keyRef";
import { keyNameOf } from "./names";
import { type CacheInfoAnswer, CommandError, type DeleteRequest, type ReadRequest } from "./protocol";
import { keyspaceOf, otherKeysOf, parseInfo, sampleKeys, scanKeys } from "./scan";
import type { CacheSettings } from "./settings";
import { readKey } from "./value";

/** How long an action waits for a turn: past it another try is better than a page that hangs. */
export const TURN_WAIT_MS = 5_000;

export interface Execution {
  actionId: string;
  /** What is left for the cache; throws when nothing is. */
  timeLeft(): number;
  /** Runs with the turn in hand, before the cache is asked anything: the claim. */
  onTurn(leftMs: number): Promise<void>;
}

export interface Browser {
  read(connection: CacheConnection, linkId: string, request: ReadRequest, execution: Execution): Promise<unknown>;
  /** The caller holds the action already. */
  remove(connection: CacheConnection, linkId: string, request: DeleteRequest, actionId: string): Promise<"deleted" | "already_gone">;
}

export interface BrowserOptions {
  settings: CacheSettings;
  keyRefs: KeyRefs;
  turns: Turns;
  daily: DailyUse;
  log?: (text: string) => void;
  /** The tests lower them. */
  limits?: CacheLimits & { scanBudgetMs?: number; turnWaitMs?: number };
}

async function cacheInfo(session: CacheSession, ownUser: boolean): Promise<CacheInfoAnswer> {
  const reply = await session.call("INFO");
  const info = parseInfo(reply);
  const number = (field: string) => (/^\d+$/.test(info.get(field) ?? "") ? Number(info.get(field)) : null);
  const keyspace = keyspaceOf(reply);
  // Whether each command is allowed, asked about a key that need not exist.
  const probe = "np-cache-browser:probe";
  const allowed = (await session.callAll([["MEMORY USAGE", probe], ["OBJECT ENCODING", probe]] satisfies Command[])).map((answer) => !(answer instanceof CacheError && answer.code === "COMMAND_NOT_ALLOWED"));
  const [size, encoding] = allowed as [boolean, boolean];
  const policy = info.get("maxmemory_policy") ?? null;
  // The engine keeps one of the two, by its policy. OBJECT is one permission in every service that limits it.
  const lfu = policy?.includes("lfu") ?? false;
  const valkey = info.get("valkey_version");
  return {
    engine: valkey || info.get("server_name") === "valkey" ? "valkey" : "redis",
    version: valkey ?? info.get("redis_version") ?? null,
    used_memory: number("used_memory"),
    max_memory: number("maxmemory"),
    keys: keyspace?.keys ?? ((await session.call("DBSIZE")) as number),
    other_keys: otherKeysOf(reply),
    expires: keyspace?.expires ?? null,
    eviction_policy: policy,
    can: { size, idle: encoding && !lfu, frequency: encoding && lfu, encoding },
    own_user: ownUser,
    no_touch: session.noTouch,
  };
}

export function createBrowser({ settings, keyRefs, turns, daily, log = (text: string) => console.error(text), limits = {} }: BrowserOptions): Browser {
  const { scanBudgetMs, turnWaitMs = TURN_WAIT_MS, engineTimeoutMs = ENGINE_TIMEOUT_MS, ...cacheLimits } = limits;

  async function run<T>(connection: CacheConnection, user: CacheUser, action: string, { actionId, timeLeft, onTurn }: Execution, work: (session: CacheSession, keysLeft: number, onWalked: (keys: number) => void) => Promise<T>): Promise<T> {
    const cache = `${connection.host}:${connection.port}`;
    const daylimits = dailyLimitsFor(connection.metered, settings);
    daily.check(cache, daylimits);
    const release = await turns.take(cache, Math.min(turnWaitMs, timeLeft()));
    try {
      // Again: the actions this one waited for may have spent the day.
      const keysLeft = daily.check(cache, daylimits);
      await onTurn(timeLeft());
      const started = Date.now();
      let walked = 0;
      return await withCache(connection, user, (session) => work(session, keysLeft, (keys) => void (walked += keys)), { ...cacheLimits, engineTimeoutMs: Math.min(engineTimeoutMs, timeLeft()) }, (received) => {
        daily.add(cache, { keys: walked, bytes: received });
        log(`[cache-browser] ${action} ${actionId} cost: ${Date.now() - started} ms, ${walked} keys walked, ${received} bytes received`);
      });
    } finally {
      release();
    }
  }

  /** The key a reference names. For a reveal and a delete, checked against the name the action shows for it. */
  function open(linkId: string, keyRef: string, label?: string) {
    const name = keyRefs.open(linkId, keyRef);
    const known = keyNameOf(name);
    const shown = keyRefs.label(linkId, name, known);
    if (label !== undefined && shown !== label) throw new CommandError("key_label is not the name of the key that key_ref refers to", 400, "KEY_LABEL_MISMATCH");
    return { name, label: shown, sensitive: known.sensitive };
  }

  return {
    async read(connection, linkId, request, execution) {
      switch (request.action) {
        case "cache-info":
          return run(connection, "read", request.action, execution, (session) => cacheInfo(session, connection.ownUser));
        case "scan-keys":
        case "sample-keys":
          return run(connection, "read", request.action, execution, (session, keysLeft, onWalked) => {
            const walk = { maxKeys: Math.min(settings.maxKeysWalked, keysLeft), ...(scanBudgetMs === undefined ? {} : { budgetMs: scanBudgetMs }) };
            return request.action === "scan-keys" ? scanKeys(session, keyRefs, linkId, request, walk, onWalked) : sampleKeys(session, keyRefs, linkId, request, walk, onWalked);
          });
        case "read-key":
        case "reveal-key": {
          const reveal = request.action === "reveal-key";
          // Before the turn: a reference that does not open costs nothing, and leaves the action pending.
          const { name, label, sensitive } = open(linkId, request.keyRef, reveal ? request.label : undefined);
          return run(connection, "read", request.action, execution, (session) => readKey(session, { name, part: request.part, reveal, known: { key_ref: request.keyRef, label, sensitive } }));
        }
      }
    },
    async remove(connection, linkId, { keyRef, label, type }, actionId) {
      const { name } = open(linkId, keyRef, label);
      return run(connection, "delete", "delete-key", { actionId, timeLeft: () => engineTimeoutMs, onTurn: async () => {} }, async (session) => {
        const found = String(await session.call("TYPE", name));
        if (found === "none") return "already_gone";
        if (found !== type) throw new CacheError("the key holds another type now, so it was not deleted", 409, "KEY_CHANGED");
        return (await session.call("UNLINK", name)) === 1 ? "deleted" : "already_gone";
      });
    },
  };
}
