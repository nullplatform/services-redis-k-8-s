import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import net from "node:net";
import type { Redis } from "ioredis";
import { type ActionSpecification, actionSpecifications, linkOf } from "../dev/nullplatform";
import { PASSWORDS } from "../dev/service";
import { CLAIM_READS_MS } from "../src/delete";
import type { ReadAnswer } from "../src/protocol";
import { ANSWER_MARGIN_MS, CHECKS_TIMEOUT_MS, CLAIM_TIMEOUT_MS, CLOSE_TIMEOUT_MS } from "../src/syncAction";
import { LINK, application, serviceAttributes, setup } from "./support";

// What happens to an action: who may run it, the claim and the close, the approval, and what is left behind.
// Against nullplatform's stand-in (dev/nullplatform.ts) and the Redis the service creates.

let app: Redis;
beforeAll(async () => void (app = await application()));
beforeEach(async () => {
  await app.flushall();
  await app.set("user:1", "Ana");
  await app.set("session:3f9a1c7e88aa4b21", "secret-session-value");
  await app.config("RESETSTAT");
});
afterAll(async () => {
  await app.flushall();
  app.disconnect();
});
const connections = async () => Number(/total_connections_received:(\d+)/.exec(await app.info("stats"))![1]);
const OTHER = "0a6f2c1e-58c3-4f0b-9d57-1b1f6f3a4c02";
const patches = (env: ReturnType<typeof setup>) => env.calls.filter(({ method }) => method === "PATCH").map(({ body }) => body);
const http = (status: number) => Response.json({ message: "topsecret" }, { status });

describe("a read", () => {
  test("claimed once, closed with its status alone: nothing of the search or the answer stays on the action", async () => {
    const env = setup();
    const { id } = await env.create("scan-keys");
    expect(env.calls.filter(({ worker }) => worker)).toEqual([]);
    const { opened, action } = await env.execute(id, { match: "user:*" });
    expect(opened).toMatchObject({ ok: true, data: { keys: [{ label: "user:1" }] } });
    expect(patches(env)).toEqual([{ status: "in_progress" }, { status: "success" }]);
    expect(env.standIn.actions.get(id)).toMatchObject({ status: "success", results: {}, parameters: {}, messages: [] });
    expect(Object.keys(action.results as object)).toEqual(["sealed"]);
    expect((await env.execute(id)).status).toBe(409);
  });

  test("the claim comes before the connection: refused, the cache is never asked", async () => {
    const env = setup({ intercept: ({ method }) => (method === "PATCH" ? http(409) : undefined) });
    const { id } = await env.create("cache-info");
    expect(await env.execute(id)).toMatchObject({ error: "CLAIM_LOST", opened: undefined });
    expect(await connections()).toBe(0);
  });

  test("a claim that was stored and whose answer was lost is this execution's: it runs once", async () => {
    let lost = false;
    const env = setup({
      intercept: ({ method, path }) => {
        if (method !== "PATCH" || lost) return;
        lost = true;
        env.standIn.actions.get(path.split("/")[4]!)!.status = "in_progress";
        return http(502);
      },
    });
    const { id } = await env.create("cache-info");
    expect((await env.execute(id)).opened).toMatchObject({ ok: true });
    expect(await connections()).toBe(1);
    expect(env.standIn.actions.get(id)!.status).toBe("success");
  });

  test("a close that fails is tried again, and the read is not", async () => {
    let failures = 2;
    const env = setup({ intercept: ({ method, body }) => (method === "PATCH" && (body as { status: string }).status === "success" && failures-- > 0 ? http(503) : undefined) });
    const { id } = await env.create("cache-info");
    expect((await env.execute(id)).opened).toMatchObject({ ok: true });
    expect(env.standIn.actions.get(id)!.status).toBe("success");
    expect(await connections()).toBe(1);
  });

  test("without the permission: refused before the service's secrets are read, and the action ends", async () => {
    for (const [slug, input, parameters, missing, code] of [["cache-info", {}, {}, "service:link:read", "LINK_ACCESS_DENIED"], ["reveal-key", { key_ref: "A".repeat(40) }, { key_label: "k" }, "service:link:read-secrets", "REVEAL_ACCESS_DENIED"]] as const) {
      const env = setup();
      env.standIn.grants.delete(missing);
      const { id } = await env.create(slug, parameters);
      expect((await env.execute(id, input)).error).toBe(code);
      expect(env.standIn.actions.get(id)).toMatchObject({ status: "failed", results: { error: { code } } });
      expect(env.calls.filter(({ path }) => path.includes("include_secret_attributes"))).toEqual([]);
    }
    expect(await connections()).toBe(0);
  });

  test("a bad execution_input leaves the action pending: the next execution brings another", async () => {
    const env = setup();
    const { id } = await env.create("scan-keys");
    expect((await env.execute(id, { limit: 5_000 })).error).toBe("BAD_EXECUTION_INPUT");
    expect(env.standIn.actions.get(id)!.status).toBe("pending");
    expect((await env.execute(id, { limit: 5 })).error).toBeUndefined();
  });

  test("a service the browser does not open: SERVICE_NOT_SUPPORTED, and the action ends", async () => {
    for (const specificationSlug of ["serverless-valkey", "azure-managed-redis"]) {
      const env = setup({ service: { id: "svc-redis", attributes: serviceAttributes(), specificationSlug } });
      const { id } = await env.create("cache-info");
      expect((await env.execute(id)).error).toBe("SERVICE_NOT_SUPPORTED");
      expect(env.standIn.actions.get(id)!.status).toBe("failed");
    }
  });

  test("an instance without the browser's users: EXPLORER_USER_MISSING, still pending for after they are created", async () => {
    const { explorer_auth: _read, explorer_delete_auth: _delete, ...attributes } = serviceAttributes();
    const env = setup({ service: { id: "svc-redis", attributes } });
    const { id } = await env.create("cache-info");
    expect((await env.execute(id)).error).toBe("EXPLORER_USER_MISSING");
    expect(env.standIn.actions.get(id)!.status).toBe("pending");
  });

  test("a specification that would store the answer, or is not synchronous, is refused", async () => {
    const changed = (annotations: Record<string, unknown>) => actionSpecifications().map((spec): ActionSpecification => (spec.slug === "cache-info" ? { ...spec, annotations } : spec));
    const env = setup({ specifications: changed({ execution: "sync", persist_result: true, timeout_ms: 20_000 }) });
    const { id } = await env.create("cache-info");
    expect((await env.execute(id)).error).toBe("ACTION_NOT_SYNC");
    expect(await connections()).toBe(0);
  });

  test("a delivery that names another user, link or read than the action's is refused", async () => {
    const env = setup({ links: [linkOf(LINK, "one"), linkOf(OTHER, "two")] });
    const { id } = await env.create("cache-info");
    const good = { action: "service:action:execute", id, requested_by: "7", execution_expires_at: "x", specification: { slug: "cache-info" }, link: { id: LINK } };
    const answer = async (changes: object) => (JSON.parse((await env.deliver({ notification: { ...good, ...changes } }))!) as { error: { code: string } }).error.code;
    expect(await answer({ requested_by: "8" })).toBe("NOT_ACTION_CREATOR");
    expect(await answer({ specification: { slug: "reveal-key" } })).toBe("NOT_A_READ_ACTION");
    expect(await answer({})).toBe("EXECUTION_EXPIRED");
    expect(await answer({ id: "../x" })).toBe("BAD_REQUEST");
    expect(await answer({ link: { id: OTHER } })).toBe("NOT_FOUND");
    expect(patches(env)).toEqual([]);
  });

  test("a reference made on one link does not open on another", async () => {
    const env = setup({ links: [linkOf(LINK, "one"), linkOf(OTHER, "two")] });
    const { key_ref } = await env.find("user:1");
    expect(await env.read<ReadAnswer>("read-key", { key_ref })).toMatchObject({ length: 3 });
    await expect(env.read("read-key", { key_ref }, {}, OTHER)).rejects.toThrow("KEY_REF_INVALID");
  });

  test("a reveal says the name it was asked with: another key's reference is refused, without its value", async () => {
    const env = setup();
    const { key_ref } = await env.find("session:3f9a1c7e88aa4b21");
    await expect(env.read("reveal-key", { key_ref }, { key_label: "user:1" })).rejects.toThrow("KEY_LABEL_MISMATCH");
  });
});

describe("nullplatform that does not answer", () => {
  test("a read gives up on whichever check hangs, runs nothing and stays pending", async () => {
    for (const [name, hangs] of [
      ["token", ({ path }) => path === "/token"], ["action", ({ method, path }) => method === "GET" && /^\/link\/[^/]+\/action\/[^/]+$/.test(path)], ["link", ({ path }) => path === `/link/${LINK}`],
      ["specifications", ({ path }) => path.startsWith("/link_specification")], ["authz", ({ path }) => path.startsWith("/authz")], ["service", ({ path }) => path === "/service/svc-redis"],
      ["service specification", ({ path }) => path.startsWith("/service_specification")], ["secrets", ({ path }) => path.includes("include_secret_attributes")],
    ] as Array<[string, (call: { method: string; path: string }) => boolean]>) {
      const env = setup({ hangs, callTimeoutMs: 40 });
      const { id } = await env.create("cache-info");
      expect([name, (await env.execute(id)).error]).toEqual([name, name === "authz" ? "PERMISSION_CHECK_FAILED" : "PLATFORM"]);
      expect(env.standIn.actions.get(id)!.status).toBe("pending");
    }
    expect(await connections()).toBe(0);
  });

  test("the checks before a read share one limit, however many are slow", async () => {
    const env = setup({ hangs: ({ path }) => path.startsWith("/authz"), callTimeoutMs: 60_000, checksTimeoutMs: 60 });
    const { id } = await env.create("cache-info");
    const started = Date.now();
    expect((await env.execute(id)).error).toBe("PERMISSION_CHECK_FAILED");
    expect(Date.now() - started).toBeLessThan(1_000);
    // With what the turn, the claim and the close may take, the checks fit in the action's own time.
    expect(CHECKS_TIMEOUT_MS + CLAIM_TIMEOUT_MS + CLOSE_TIMEOUT_MS + ANSWER_MARGIN_MS).toBeLessThan(20_000);
  });

  test("a delete gives up too: before its claim nothing runs", async () => {
    let hanging = false;
    const env = setup({ hangs: ({ path }) => hanging && path === `/link/${LINK}`, callTimeoutMs: 40 });
    const { key_ref, label: key_label, type } = await env.find("user:1");
    hanging = true;
    expect(await env.remove({ key_ref, key_label, type })).toMatchObject({ status: "pending" });
    expect(await app.exists("user:1")).toBe(1);
  });

  test("a delete whose claim was stored without an answer goes on; one that was not stored does not run", async () => {
    for (const stored of [true, false]) {
      let lost = false;
      const env = setup({
        intercept: ({ method, path, body }) => {
          if (method !== "PATCH" || lost || !(body as { results?: { claim?: string } }).results?.claim) return;
          lost = true;
          if (stored) Object.assign(env.standIn.actions.get(path.split("/")[4]!)!, body);
          return http(502);
        },
      });
      await app.set("user:1", "Ana");
      const { key_ref, label: key_label, type } = await env.find("user:1");
      expect(await env.remove({ key_ref, key_label, type })).toMatchObject({ status: stored ? "success" : "pending" });
      expect(await app.exists("user:1")).toBe(stored ? 0 : 1);
    }
  });
});

describe("a delete whose claim is stored late", () => {
  type Env = ReturnType<typeof setup>;
  const isClaim = (method: string, body: unknown) => method === "PATCH" && Boolean((body as { results?: { claim?: string } }).results?.claim);
  /** service-api's own update, `afterMs` after it was asked for, whoever asked still there or not. */
  const late = (env: Env, path: string, body: unknown, afterMs: number) =>
    setTimeout(() => {
      const action = env.standIn.actions.get(path.split("/")[4]!)!;
      const { status, results, messages } = body as { status: string; results: object; messages: unknown[] };
      Object.assign(action, { status, results: { ...action.results, ...results }, messages: [...action.messages, ...messages] });
    }, afterMs);
  const parametersOf = async (env: Env) => {
    const { key_ref, label: key_label, type } = await env.find("user:1");
    return { key_ref, key_label, type };
  };
  const document = (id: string) => ({ notification: { id, action: "service:action:create", specification: { slug: "delete-key" }, link: { id: LINK } } });
  const deliver = async (env: Env, id: string) => JSON.parse((await env.deliver(document(id)))!) as { status: string; code?: string };
  const unlinks = async () => Number(/cmdstat_unlink:calls=(\d+)/.exec(await app.info("commandstats"))?.[1] ?? 0);

  test("it runs once the claim shows, and ends", async () => {
    let claims = 0;
    const env: Env = setup({
      callTimeoutMs: 40,
      claimReadsMs: [20, 40, 40, 40, 40, 40],
      intercept: ({ method, path, body }) => {
        if (!isClaim(method, body)) return undefined;
        claims += 1;
        late(env, path, body, 120);
        return http(504);
      },
    });
    expect(await env.remove(await parametersOf(env))).toMatchObject({ status: "success", results: { status: "deleted" } });
    expect([claims, await app.exists("user:1")]).toEqual([1, 0]);
  });

  test("until it shows nothing is deleted; it is looked for longer than a request can last in service-api", async () => {
    const env: Env = setup({ claimReadsMs: [0, 0, 0], intercept: ({ method, body }) => (isClaim(method, body) ? http(504) : undefined) });
    expect(await env.remove(await parametersOf(env))).toMatchObject({ status: "pending", results: {} });
    expect(await app.exists("user:1")).toBe(1);
    expect(CLAIM_READS_MS.reduce((sum, pause) => sum + pause, 0)).toBeGreaterThanOrEqual(60_000);
  });

  test("a claim that was answered and cannot be read back at first runs too", async () => {
    let failures = 2;
    const env: Env = setup({ intercept: ({ method, path }) => (method === "GET" && path.includes("include_messages") && failures-- > 0 ? http(503) : undefined) });
    expect(await env.remove(await parametersOf(env))).toMatchObject({ status: "success" });
    expect(failures).toBe(-1);
  });

  test("cancelled before the claim shows, the key stays and the action ends cancelled", async () => {
    const env: Env = setup({
      claimReadsMs: [20, 40, 40, 40, 40, 40],
      intercept: ({ method, path, body }) => {
        if (!isClaim(method, body)) return undefined;
        const action = env.standIn.actions.get(path.split("/")[4]!)!;
        setTimeout(() => Object.assign(action, { status: "cancelled" }), 5);
        late(env, path, body, 120);
        return http(504);
      },
    });
    expect((await env.remove(await parametersOf(env))).status).toBe("cancelled");
    expect(await app.exists("user:1")).toBe(1);
  });

  test("another run that took it first deletes, and the late one never does: not while it runs, nor when it is over", async () => {
    for (const other of ["running", "over"]) {
      await app.set("user:1", "Ana");
      const before = await unlinks();
      let first = true;
      const env: Env = setup({
        claimReadsMs: [0, 60, 60, 60, 60],
        intercept: ({ method, path, body }) => {
          if (!isClaim(method, body) || !first) return undefined;
          first = false;
          late(env, path, body, 100);
          return http(504);
        },
      });
      // A second worker, on the same platform and cache.
      const { id } = await env.create("delete-key", await parametersOf(env));
      const action = env.standIn.actions.get(id)!;
      if (other === "over") {
        const second = env.another();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(await second(document(id))).toMatchObject({ status: "success" });
        await app.set("user:1", "someone new");
      } else {
        await new Promise((resolve) => setTimeout(resolve, 20));
        Object.assign(action, { status: "in_progress", results: { claim: "x" }, messages: [{ level: "info", message: "deleting the key, run x" }] });
      }
      await env.standIn.settled();
      expect([other, action.status, (await unlinks()) - before, await app.exists("user:1")]).toEqual([other, other === "over" ? "success" : "in_progress", other === "over" ? 1 : 0, 1]);
    }
  });

  test("of two that claim at once, one runs", async () => {
    for (let round = 0; round < 5; round += 1) {
      await app.set("user:1", "Ana");
      const before = await unlinks();
      const env: Env = setup({ claimReadsMs: [10, 10, 10] });
      const parameters = await parametersOf(env);
      const { id } = await env.create("delete-key", parameters);
      const outcomes = await Promise.all([env.another()(document(id)), env.another()(document(id)), deliver(env, id)]);
      await env.standIn.settled();
      expect([outcomes.filter(({ status }) => status === "success").length <= 1, (await unlinks()) - before, env.standIn.actions.get(id)!.status]).toEqual([true, 1, "success"]);
    }
  });
});

describe("a service whose address is not its own", () => {
  test("nothing is sent there: a read stays pending, and a delete fails", async () => {
    let received = "";
    const listener = net.createServer((socket) => void socket.on("data", (data) => (received += data.toString())).on("error", () => {}));
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    try {
      const attributes = serviceAttributes();
      const env = setup({ service: { id: "svc-redis", attributes } });
      const { key_ref, label: key_label, type } = await env.find("user:1");
      attributes.redis_port = (listener.address() as net.AddressInfo).port;
      const { id } = await env.create("cache-info");
      expect((await env.execute(id)).error).toBe("CACHE_ADDRESS_REFUSED");
      expect(env.standIn.actions.get(id)!.status).toBe("pending");
      expect(await env.remove({ key_ref, key_label, type })).toMatchObject({ status: "failed", results: { error: { code: "CACHE_ADDRESS_REFUSED" } } });
      expect(received).toBe("");
      expect(await app.exists("user:1")).toBe(1);
    } finally {
      listener.close();
    }
  });
});

describe("delete-key", () => {
  const parametersOf = async (env: ReturnType<typeof setup>, name = "user:1") => {
    const { key_ref, label: key_label, type } = await env.find(name);
    return { key_ref, key_label, type };
  };

  test("an approval holds it: nothing runs until it is approved, and then once", async () => {
    const env = setup({ approvals: ["delete-key"] });
    const { id, status } = await env.create("delete-key", await parametersOf(env));
    await env.standIn.settled();
    expect([status, await app.exists("user:1")]).toEqual(["pending_create", 1]);
    env.standIn.decide(id, true);
    await env.standIn.settled();
    expect([env.standIn.actions.get(id)!.status, await app.exists("user:1")]).toEqual(["success", 0]);
  });

  test("denied, the key stays", async () => {
    const env = setup({ approvals: ["delete-key"] });
    const { id } = await env.create("delete-key", await parametersOf(env));
    env.standIn.decide(id, false);
    await env.standIn.settled();
    expect([env.standIn.actions.get(id)!.status, await app.exists("user:1")]).toEqual(["cancelled", 1]);
  });

  test("the name an approver reads is checked: with another key's reference nothing is deleted", async () => {
    const env = setup();
    const { key_ref } = await env.find("session:3f9a1c7e88aa4b21");
    expect(await env.remove({ key_ref, key_label: "user:1", type: "string" })).toMatchObject({ status: "failed" });
    expect(await app.dbsize()).toBe(2);
  });

  test("a sensitive name is masked on the action, which is stored", async () => {
    const env = setup();
    const action = await env.remove(await parametersOf(env, "session:3f9a1c7e88aa4b21"));
    expect(action).toMatchObject({ status: "success", parameters: { key_label: expect.stringMatching(/^session:3f9a•••• #[0-9a-f]{8}$/) } });
    expect(JSON.stringify(action)).not.toContain("3f9a1c7e");
  });

  test("without the permission it fails, and the key stays", async () => {
    const env = setup();
    const parameters = await parametersOf(env);
    env.standIn.grants.delete("service:link:write");
    expect(await env.remove(parameters)).toMatchObject({ status: "failed", results: { error: { code: "DELETE_ACCESS_DENIED" } } });
    expect(await app.exists("user:1")).toBe(1);
  });

  test("delivered again, it does not run again", async () => {
    const env = setup();
    const { id } = await env.create("delete-key", await parametersOf(env));
    await env.standIn.settled();
    await app.set("user:1", "someone new");
    const document = { notification: { id, action: "service:action:create", specification: { slug: "delete-key" }, link: { id: LINK } } };
    const deliver = async () => (JSON.parse((await env.deliver(document))!) as { code: string }).code;
    expect(await deliver()).toBe("ACTION_NOT_PENDING");
    env.standIn.actions.get(id)!.status = "pending";
    expect(await deliver()).toBe("ACTION_ALREADY_RUN");
    expect(await app.get("user:1")).toBe("someone new");
  });

  test("a delete whose report fails is reported again, and the key deleted once", async () => {
    let failures = 2;
    const env = setup({ intercept: ({ method, body }) => (method === "PATCH" && (body as { status: string }).status === "success" && (body as { results?: object }).results && failures-- > 0 ? http(503) : undefined) });
    expect(await env.remove(await parametersOf(env))).toMatchObject({ status: "success", results: { status: "deleted" } });
    expect(await app.info("commandstats")).toMatch(/cmdstat_unlink:calls=1,/);
  });
});

test("the log and the stored actions hold no search, name, value, reference, password or key", async () => {
  await app.hset("user:77:profile", { nickname: "nick-logged", password: "pass-logged" });
  const env = setup();
  const profile = await env.find("user:77:profile");
  await env.readKey("user:77:profile");
  await env.reveal("session:3f9a1c7e88aa4b21");
  await env.read("sample-keys", { match: "user:77*" });
  await env.read("read-key", { key_ref: "A".repeat(40) }).catch(() => {});
  await env.read("scan-keys", { match: "bad-logged", limit: 0 }).catch(() => {});
  const { id } = await env.create("delete-key", { key_ref: profile.key_ref, key_label: profile.label, type: "hash" });
  await env.standIn.settled();
  const log = env.logged.join("\n");
  expect(env.logged.length).toBeGreaterThan(10);
  for (const secret of ["user:77", "nick-logged", "pass-logged", "secret-session-value", "3f9a", "bad-logged", profile.key_ref!, "A".repeat(40), PASSWORDS.app, PASSWORDS.read, PASSWORDS.delete, env.standIn.apiKey]) expect([secret, log.includes(secret)]).toEqual([secret, false]);
  // Of the reads, only the masked name a reveal is asked with; of the delete, what an approver needs.
  const stored = JSON.stringify([...env.standIn.actions.values()].filter((action) => action.id !== id));
  for (const secret of ["user:77", "nick-logged", "secret-session-value", "3f9a1c", "bad-logged", "reply_key", "sealed"]) expect([secret, stored.includes(secret)]).toEqual([secret, false]);
});
