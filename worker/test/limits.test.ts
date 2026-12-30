import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import net from "node:net";
import type { Redis } from "ioredis";
import { CACHES, tlsAuthority } from "../dev/caches";
import { PASSWORDS } from "../dev/service";
import { MAX_RECEIVED_BYTES } from "../src/cache";
import type { CacheConnection } from "../src/connection";
import type { CacheInfoAnswer, SampleAnswer, ScanAnswer } from "../src/protocol";
import { type EnvOptions, application, setup } from "./support";

// What an action may cost a cache, and what each failure of a cache is told as. On the Redis the service creates.

let app: Redis;
beforeAll(async () => {
  app = await application();
  await app.flushall();
});
afterAll(async () => {
  await app.flushall();
  app.disconnect();
});

const connection = (changes: Partial<CacheConnection> = {}): CacheConnection => ({
  host: "127.0.0.1", port: CACHES.redis.port, users: { read: { username: "cache-browser", password: PASSWORDS.read }, delete: { username: "cache-browser-delete", password: PASSWORDS.delete } }, ownUser: true, metered: false, ...changes,
});
/** The commands the engine ran while `work` did, by name. */
async function commandsDuring(work: () => Promise<unknown>): Promise<Record<string, number>> {
  await app.config("RESETSTAT");
  await work();
  return Object.fromEntries([...(await app.info("commandstats")).matchAll(/cmdstat_([^:]+):calls=(\d+)/g)].map((match) => [match[1]!, Number(match[2])]));
}

describe("a million keys", () => {
  const KEYS = 1_000_000;
  beforeAll(async () => {
    await app.eval(`for i = 1, ${KEYS} do redis.call('SET', 'key:' .. i, 'v') end`, 0);
    await app.mset("rare:one", "1", "rare:two", "2");
  }, 60_000);

  test("a pattern few keys match stops at 100,000 keys walked, says so, and goes on from its cursor", async () => {
    const env = setup();
    const found: string[] = [];
    let cursor = "0";
    let actions = 0;
    let walked = 0;
    const stats = await commandsDuring(async () => {
      do {
        const answer: ScanAnswer = await env.read("scan-keys", { match: "rare:*", cursor });
        found.push(...answer.keys.map((key) => key.label));
        expect(answer.walked).toBeLessThanOrEqual(100_000);
        if (answer.cursor !== "0") expect(["walked", "time"]).toContain(answer.stopped_by);
        cursor = answer.cursor;
        walked += answer.walked;
        actions += 1;
      } while (cursor !== "0");
    });
    expect(found.sort()).toEqual(["rare:one", "rare:two"]);
    expect(actions).toBeGreaterThanOrEqual(10);
    // COUNT is about how many keys a step looks at, not exactly how many.
    expect(walked).toBeWithin(0.99 * KEYS, 1.01 * KEYS);
    expect(stats.keys).toBeUndefined();
  }, 60_000);

  test("a pattern many keys match answers with a page of them at once", async () => {
    const env = setup();
    const answer = await env.read<ScanAnswer>("scan-keys", { match: "key:*", limit: 20 });
    expect(answer.keys.length).toBeWithin(20, 41);
    expect(answer).toMatchObject({ stopped_by: "limit", total: KEYS + 2 });
    expect(answer.walked).toBeLessThan(100);
  });

  test("a cursor past what a JavaScript number holds goes through as it is", async () => {
    const env = setup();
    await env.read<ScanAnswer>("scan-keys", { cursor: "18446744073709551615" });
    await expect(env.read("scan-keys", { cursor: "18446744073709551616" })).rejects.toThrow("BAD_EXECUTION_INPUT");
  });

  test("a sample is 1,000 keys, however many there are", async () => {
    const env = setup();
    let answer!: SampleAnswer;
    const stats = await commandsDuring(async () => (answer = await env.read<SampleAnswer>("sample-keys")));
    expect(answer.walked).toBeWithin(900, 1_100);
    expect(answer.keys).toHaveLength(50);
    expect(answer.bytes).toBeGreaterThan(0);
    expect(stats.scan).toBe(1);
  });

  test("the time budget ends a walk too, with what it found", async () => {
    const env = setup({ limits: { scanBudgetMs: 1 } });
    const answer = await env.read<ScanAnswer>("scan-keys", { match: "nothing:*" });
    expect(answer).toMatchObject({ keys: [], stopped_by: "time" });
    expect(answer.cursor).not.toBe("0");
    expect(answer.walked).toBeLessThan(100_000);
  });

  test("a setting lowers how much is walked", async () => {
    const env = setup({ env: { CACHE_BROWSER_MAX_KEYS_WALKED: "3000" } });
    expect(await env.read<ScanAnswer>("scan-keys", { match: "nothing:*" })).toMatchObject({ walked: 3000, stopped_by: "walked" });
  });

  test("keys added during the walk break nothing: every key that was there all along is found once", async () => {
    await app.flushall();
    await app.eval("for i = 1, 5000 do redis.call('SET', 'old:' .. i, 'v') end", 0);
    const env = setup();
    const seen = new Set<string>();
    let cursor = "0";
    let round = 0;
    do {
      const answer: ScanAnswer = await env.read("scan-keys", { match: "old:*", cursor, limit: 100 });
      for (const key of answer.keys) seen.add(key.label);
      cursor = answer.cursor;
      round += 1;
      if (round <= 20) await app.eval("for i = 1, 2000 do redis.call('SET', 'new:' .. ARGV[1] .. ':' .. i, 'v') end", 0, round);
    } while (cursor !== "0");
    expect(seen.size).toBe(5000);
    await app.flushall();
  }, 30_000);
});

describe("nothing runs that was not asked for", () => {
  test("one action, one connection, closed at its end; the commands of a read are the ones it needs", async () => {
    await app.set("plain", "text");
    const env = setup();
    const { key_ref } = await env.find("plain");
    const before = Number(/total_connections_received:(\d+)/.exec(await app.info("stats"))![1]);
    const stats = await commandsDuring(() => env.read("read-key", { key_ref }));
    expect(Object.keys(stats).filter((name) => !["config|resetstat", "info"].includes(name)).sort()).toEqual(["auth", "client|no-touch", "client|setname", "getrange", "memory|usage", "object|encoding", "object|freq", "object|idletime", "pttl", "strlen", "type"]);
    // RESETSTAT put the count back to zero: this read opened one.
    expect(Number(/total_connections_received:(\d+)/.exec(await app.info("stats"))![1])).toBe(1);
    expect(before).toBeGreaterThan(0);
    await Bun.sleep(50);
    expect(await app.client("LIST")).not.toContain("np-cache-browser");
  });

  test("the engine's users: the read user cannot write, the delete user can neither read nor write", async () => {
    const refused = async (user: string, password: string, ...command: string[]) => {
      const redis = app.duplicate({ username: user, password, enableReadyCheck: false, disableClientInfo: true, retryStrategy: () => null, lazyConnect: true });
      redis.on("error", () => {});
      await redis.connect();
      const answer = await redis.call(command[0]!, ...command.slice(1)).then(() => "allowed", (error: Error) => error.message.split(" ")[0]);
      redis.disconnect();
      return answer;
    };
    for (const command of [["SET", "a", "b"], ["GET", "plain"], ["DEL", "plain"], ["UNLINK", "plain"], ["EXPIRE", "plain", "1"], ["FLUSHALL"], ["KEYS", "*"], ["CONFIG", "GET", "*"], ["ACL", "LIST"], ["CLIENT", "KILL", "ID", "1"], ["EVAL", "return 1", "0"], ["MEMORY", "PURGE"], ["PUBLISH", "a", "b"], ["SHUTDOWN"]]) {
      expect([command[0], await refused("cache-browser", PASSWORDS.read, ...command)]).toEqual([command[0], "NOPERM"]);
    }
    for (const command of [["SET", "a", "b"], ["GETRANGE", "plain", "0", "1"], ["SCAN", "0"], ["DEL", "plain"], ["FLUSHALL"], ["KEYS", "*"], ["INFO"]]) {
      expect([command[0], await refused("cache-browser-delete", PASSWORDS.delete, ...command)]).toEqual([command[0], "NOPERM"]);
    }
    // The application's user is what it was: the default one, with its password and every command.
    expect(await refused("default", PASSWORDS.app, "SET", "a", "b")).toBe("allowed");
  });

  test("the 4 MB guard: a cache that does not say how large its elements are", async () => {
    const pipeline = app.pipeline();
    for (let index = 0; index < 50; index += 1) pipeline.rpush("heavy", "x".repeat(1024 * 1024));
    await pipeline.exec();
    await app.acl("SETUSER", "serverless", "on", ">serverless", "~*", "-@all", "+scan", "+type", "+pttl", "+llen", "+lrange", "+hlen", "+hscan", "+hstrlen", "+hmget", "+strlen", "+getrange", "+info", "+dbsize", "+auth");
    const limited = setup({ connection: connection({ ownUser: false, users: { read: { username: "serverless", password: "serverless" }, delete: { username: "serverless", password: "serverless" } } }) });
    const { key_ref } = await limited.find("heavy");
    await expect(limited.read("read-key", { key_ref })).rejects.toThrow("VALUE_TOO_LARGE");
    const received = Number(/read-key .* (\d+) bytes received/.exec(limited.logged.join("\n"))![1]);
    expect(received).toBeWithin(MAX_RECEIVED_BYTES, MAX_RECEIVED_BYTES + 1024 * 1024);

    // Without MEMORY, OBJECT and CLIENT, everything else is there, and what is missing is null, never zero.
    expect(await limited.read<CacheInfoAnswer>("cache-info")).toMatchObject({ can: { size: false, idle: false, frequency: false, encoding: false }, own_user: false, no_touch: false });
    expect(await limited.readKey("plain")).toMatchObject({ encoding: null, summary: { size: null, idle: null }, value: { piece: { text: "text" } } });
    expect((await limited.read<SampleAnswer>("sample-keys")).bytes).toBeNull();
    await app.del("heavy");
    await app.acl("DELUSER", "serverless");
  }, 20_000);

  test("under an LFU policy there is no idle time, and there is a frequency", async () => {
    await app.config("SET", "maxmemory-policy", "allkeys-lfu");
    try {
      const env = setup();
      expect((await env.read<CacheInfoAnswer>("cache-info")).can).toEqual({ size: true, idle: false, frequency: true, encoding: true });
      const answer = await env.readKey("plain");
      expect(answer.summary.idle).toBeNull();
      expect(answer.frequency).toBeNumber();
    } finally {
      await app.config("SET", "maxmemory-policy", "allkeys-lru");
    }
  });

  test("an empty cache is empty, not unknown", async () => {
    await app.flushall();
    const env = setup();
    expect(await env.read<CacheInfoAnswer>("cache-info")).toMatchObject({ keys: 0, expires: 0 });
    expect(await env.read<ScanAnswer>("scan-keys")).toMatchObject({ keys: [], cursor: "0", stopped_by: "end", total: 0, walked: 0 });
    expect(await env.read<SampleAnswer>("sample-keys")).toMatchObject({ keys: [], bytes: 0, walked: 0 });
  });

  test("TLS, with the certificate checked", async () => {
    const tls = connection({ host: "localhost", port: CACHES.tls.port, tls: { ca: tlsAuthority() } });
    expect(await setup({ connection: tls }).read<CacheInfoAnswer>("cache-info")).toMatchObject({ engine: "redis" });
    await expect(setup({ connection: { ...tls, tls: {} } }).read("cache-info")).rejects.toThrow("CACHE_UNREACHABLE");
  });
});

describe("the cache fails", () => {
  const servers: net.Server[] = [];
  afterEach(() => void servers.splice(0).forEach((server) => server.close()));
  /** A server in place of a cache: `reply` answers each write; undefined holds it without a word. */
  const fake = async (reply?: (request: string) => string) => {
    let connections = 0;
    const server = net.createServer((socket) => {
      connections += 1;
      socket.on("error", () => {});
      socket.on("data", (data) => reply && socket.write(reply(String(data))));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { port: (server.address() as net.AddressInfo).port, connections: () => connections };
  };
  const codeOf = async (options: EnvOptions, slug: "cache-info" | "scan-keys" = "cache-info", input = {}) => {
    const env = setup(options);
    const { id } = await env.create(slug);
    const { error, opened, action } = await env.execute(id, input);
    // The code outside, and the worker's own words inside, sealed.
    expect(opened).toMatchObject({ ok: false, error: { code: error, message: expect.any(String) } });
    expect(env.standIn.actions.get(id)).toMatchObject({ status: "failed", results: { error: { code: error } } });
    expect(action.status).toBe("failed");
    return error;
  };

  test("a wrong password, a refused connection, a name that does not resolve", async () => {
    expect(await codeOf({ connection: connection({ users: { read: { username: "cache-browser", password: "wrong" }, delete: { password: "" } } }) })).toBe("CACHE_AUTH_FAILED");
    expect(await codeOf({ connection: connection({ port: 15_699 }) })).toBe("CACHE_UNREACHABLE");
    expect(await codeOf({ connection: connection({ host: "nowhere.invalid" }) })).toBe("CACHE_UNREACHABLE");
  });

  test("a cache that accepts and says nothing: CACHE_TIMEOUT, one connection, no other try", async () => {
    const { port, connections } = await fake();
    const started = performance.now();
    expect(await codeOf({ connection: connection({ port }), limits: { commandTimeoutMs: 300 } })).toBe("CACHE_TIMEOUT");
    expect(await codeOf({ connection: connection({ port }), limits: { engineTimeoutMs: 300 } })).toBe("CACHE_TIMEOUT");
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(connections()).toBe(2);
  });

  test("a cluster, a command it does not have, and an error with the arguments in it: the code alone", async () => {
    const env = { connection: connection() };
    const answering = async (error: string) => ({ ...env, connection: connection({ port: (await fake((request) => (/scan|info/i.test(request) ? `-${error}\r\n` : "+OK\r\n".repeat(request.includes("SETNAME") ? 2 : 1)))).port }) });
    expect(await codeOf(await answering("MOVED 1234 10.0.0.7:6379"))).toBe("CLUSTER_NOT_SUPPORTED");
    expect(await codeOf(await answering("ERR unknown command 'INFO', with args beginning with: 'topsecret'"))).toBe("COMMAND_NOT_ALLOWED");
    expect(await codeOf(await answering("OOM something about topsecret"))).toBe("CACHE_ERROR");
  });
});

describe("turns", () => {
  test("two actions at a time on one cache; the third waits, and is busy when none ends", async () => {
    let claims = 0;
    const server = net.createServer((socket) => void socket.on("error", () => {}));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const env = setup({
      connection: connection({ port: (server.address() as net.AddressInfo).port }), limits: { commandTimeoutMs: 1_000, turnWaitMs: 200 },
      intercept: ({ method }) => void (method === "PATCH" && (claims += 1)),
    });
    const ids = await Promise.all([1, 2, 3].map(async () => (await env.create("cache-info")).id));
    const answers = await Promise.all(ids.map((id) => env.execute(id)));
    server.close();
    expect(answers.map(({ error }) => error).sort()).toEqual(["CACHE_TIMEOUT", "CACHE_TIMEOUT", "WORKER_BUSY"]);
    // The busy one was not claimed: it is there to be executed again.
    const busy = ids[answers.findIndex(({ error }) => error === "WORKER_BUSY")]!;
    expect(env.standIn.actions.get(busy)).toMatchObject({ status: "pending", results: {} });
    expect(claims).toBe(4);
  });
});

describe("the daily limit", () => {
  test("counts keys and bytes, refuses before the claim and the connection, says when it starts again, and does", async () => {
    await app.eval("for i = 1, 3000 do redis.call('SET', 'k:' .. i, 'v') end", 0);
    for (const env of [{ CACHE_BROWSER_DAILY_KEYS: "2000" }, { CACHE_BROWSER_DAILY_BYTES: "50" }] as Array<Record<string, string>>) {
      let clock = Date.parse("2026-12-28T10:00:00Z");
      const worker = setup({ env, now: () => clock });
      // The walk itself stops at what is left of the day.
      const first = await worker.read<ScanAnswer>("scan-keys", { match: "none:*" });
      if (env.CACHE_BROWSER_DAILY_KEYS) expect(first).toMatchObject({ walked: 2000, stopped_by: "walked" });
      const { id } = await worker.create("scan-keys");
      await app.config("RESETSTAT");
      const answer = await worker.execute(id);
      expect(answer.error).toBe("DAILY_LIMIT_REACHED");
      expect(answer.opened).toMatchObject({ ok: false, error: { message: expect.stringContaining("2026-12-29T00:00:00") } });
      expect(await app.info("stats")).toContain("total_connections_received:0");
      expect(worker.standIn.actions.get(id)!.status).toBe("pending");
      clock = Date.parse("2026-12-29T00:00:01Z");
      expect((await worker.execute(id)).error).toBeUndefined();
    }
  });

  test("a metered cache has one without any setting; the one in the cluster has none", async () => {
    const { dailyLimitsFor } = await import("../src/daily");
    expect(dailyLimitsFor(true, {})).toEqual({ keys: 10_000_000, bytes: 2 * 1024 ** 3 });
    expect(dailyLimitsFor(true, { dailyKeys: 5 })).toEqual({ keys: 5, bytes: 2 * 1024 ** 3 });
    expect(dailyLimitsFor(false, {})).toEqual({ keys: Infinity, bytes: Infinity });
  });
});
