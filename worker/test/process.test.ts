import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type PluginTestClient, startPluginProcess } from "@nullplatform/plugin/testing";
import type { Redis } from "ioredis";
import { roundTrip } from "../dev/run";
import { serve } from "../dev/serve";
import { PASSWORDS } from "../dev/service";
import { DELETE_ACTION, READ_ACTIONS } from "../src/protocol";
import { application } from "./support";

// src/index.ts as the image starts it: what it refuses to start with, its two pins over the agent's gRPC
// protocol, and the whole way of a read through a worker process.

const ENTRY = resolve(import.meta.dir, "../src/index.ts");
const FIXTURE = resolve(import.meta.dir, "fixtures/entrypoint");
const SECRET = Buffer.alloc(32, 9).toString("base64");
const BROWSER = { CACHE_BROWSER_RESOLVERS: "redis-k8s", CACHE_BROWSER_KEY_SECRET: SECRET };
const NO_PLATFORM = { NP_API_KEY: "", NP_API_URL: "http://127.0.0.1:9" };
const linkAction = (slug: string, action = "service:action:create") => ({ notification: { id: `act-${slug}`, action, slug, status: "pending", requested_by: "7", parameters: {}, specification: { id: "as-1", slug }, link: { id: "lnk-1" } } });

async function start(env: Record<string, string>, args: string[] = ["--describe"]) {
  const proc = Bun.spawn([process.execPath, ENTRY, ...args], { env: { PATH: process.env.PATH ?? "", ...env }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, exitCode };
}

describe("startup", () => {
  test("without the browser's settings it starts as the service's worker, and says what it is", async () => {
    const { stdout, exitCode } = await start({ NP_PACKAGE_NAME: "redis-k8s", NP_PACKAGE_VERSION: "0.1.0" });
    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ name: "redis-k8s", version: "0.1.0", agent: { selector: { package: "redis-k8s" } } });
  });

  test("a setting it cannot use stops it, naming the setting and not its value", async () => {
    for (const [env, name] of [
      [{ CACHE_BROWSER_RESOLVERS: "redis-k8s" }, "CACHE_BROWSER_KEY_SECRET"],
      [{ ...BROWSER, CACHE_BROWSER_KEY_SECRET: "too-short-value" }, "CACHE_BROWSER_KEY_SECRET"],
      [{ ...BROWSER, CACHE_BROWSER_RESOLVERS: "serverless-valkey" }, "CACHE_BROWSER_RESOLVERS"],
      [{ ...BROWSER, CACHE_BROWSER_MAX_PER_CACHE: "50" }, "CACHE_BROWSER_MAX_PER_CACHE"],
      [{ ...BROWSER, CACHE_BROWSER_PERMISSION_DELETE: "everything" }, "CACHE_BROWSER_PERMISSION_DELETE"],
    ] as Array<[Record<string, string>, string]>) {
      const { stdout, stderr, exitCode } = await start(env);
      expect([name, exitCode, stdout]).toEqual([name, 1, ""]);
      expect(stderr).toContain(name);
      expect(stderr).not.toContain("too-short-value");
      expect(stderr).not.toContain(SECRET);
    }
  });
});

describe("the two pins, over the agent's gRPC protocol", () => {
  let service: PluginTestClient;
  let browser: PluginTestClient;
  let requests = 0;
  const dir = mkdtempSync(join(tmpdir(), "cache-worker-"));
  const ranLog = join(dir, "ran");
  const platform = Bun.serve({ port: 0, fetch: () => (requests++, new Response("{}", { status: 500 })) });
  const ran = () => (existsSync(ranLog) ? readFileSync(ranLog, "utf8").trim().split("\n").length : 0);
  const stdoutOf = ({ result }: Awaited<ReturnType<PluginTestClient["execute"]>>) => (result!.data as { stdout: string }).stdout;

  beforeAll(async () => {
    const bash = { NP_PACKAGE_NAME: "redis-k8s", NP_SCOPE_ENTRYPOINT: FIXTURE, NP_SERVICE_PATH: "/app/pkg/redis-k8s", FIXTURE_LOG: ranLog };
    service = await startPluginProcess(ENTRY, { env: { ...bash, NP_API_KEY: "agent-key", NP_API_URL: `http://127.0.0.1:${platform.port}`, CACHE_BROWSER_RESOLVERS: "" } });
    browser = await startPluginProcess(ENTRY, { env: { ...bash, ...BROWSER, ...NO_PLATFORM } });
  });
  afterAll(() => {
    service?.stop();
    browser?.stop();
    platform.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  test("the service's: its own actions run bash with the document as it came", async () => {
    const document = { notification: { action: "service:action:create", slug: "enable-cache-browser", service: { id: "svc-1" } } };
    const before = ran();
    const response = await service.execute(document);
    expect(response.result).toMatchObject({ success: true, exitCode: 0 });
    expect(stdoutOf(response)).toContain("args=--service-path=/app/pkg/redis-k8s\n");
    expect(stdoutOf(response)).toContain(`context=${JSON.stringify(document)}\n`);
    expect(ran()).toBe(before + 1);
  });

  test("the service's: the browser's actions are left alone, without bash or a request", async () => {
    const before = ran();
    for (const slug of [...READ_ACTIONS, DELETE_ACTION]) {
      const executed = JSON.parse(stdoutOf(await service.execute(linkAction(slug, "service:action:execute")))) as object;
      expect(executed).toEqual({ error: { code: "CACHE_BROWSER_NOT_CONFIGURED" } });
    }
    expect(JSON.parse(stdoutOf(await service.execute(linkAction(DELETE_ACTION))))).toMatchObject({ status: "ignored", code: "CACHE_BROWSER_NOT_CONFIGURED" });
    expect([ran() - before, requests]).toEqual([0, 0]);
  });

  test("the browser's: no command runs bash", async () => {
    const before = ran();
    for (const document of [{ notification: { action: "service:action:create", slug: "create" } }, { notification: { action: "link:action:create" } }, linkAction("another-action")]) expect(JSON.parse(stdoutOf(await browser.execute(document)))).toMatchObject({ status: "ignored", code: "CACHE_BROWSER_ONLY" });
    expect(JSON.parse(stdoutOf(await browser.execute(linkAction("scan-keys", "service:action:execute"))))).toEqual({ error: { code: "NO_CREDENTIALS" } });
    expect(ran()).toBe(before);
  });
});

describe("the whole way, through a worker process", () => {
  let app: Redis;
  let serving: Awaited<ReturnType<typeof serve>>;
  beforeAll(async () => {
    app = await application();
    await app.flushall();
    await app.hset("user:way", { name: "Ana", token: "swordfish-way" });
    // `bun run test:binary` runs this with the compiled worker.
    serving = await serve({ binary: process.env.CACHE_BROWSER_DEV_WORKER });
  });
  afterAll(async () => {
    serving?.stop();
    await app.flushall();
    app.disconnect();
  });

  test("a search, the key it found, and the answer opened", async () => {
    const found = await roundTrip(serving.url, "scan-keys", { match: "user:way" });
    const [key] = (found as { data: { keys: Array<{ key_ref: string }> } }).data.keys;
    const read = await roundTrip(serving.url, "read-key", { key_ref: key!.key_ref });
    expect(read).toMatchObject({ ok: true, data: { length: 2, masked: 1, summary: { label: "user:way", type: "hash" } } });
    const log = serving.output();
    expect(log).toContain("[cache-browser] sync read-key");
    for (const secret of ["user:way", "swordfish-way", key!.key_ref, PASSWORDS.read, PASSWORDS.app]) expect(log).not.toContain(secret);
  });
});
