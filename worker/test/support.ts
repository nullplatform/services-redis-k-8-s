import { createBrowser, type BrowserOptions } from "../src/browser";
import { createTurns } from "../src/cache";
import { configuredResolver, type CacheConnection } from "../src/connection";
import { createDailyUse } from "../src/daily";
import { createDeleteHandler } from "../src/delete";
import { createKeyRefs } from "../src/keyRef";
import { createPlatform } from "../src/platform";
import { createWorker } from "../src/plugin";
import { type Logger, handle, noopTracing, recordingPlatform } from "@nullplatform/plugin";
import type { ReadActionSlug, ReadAnswer, ScanAnswer } from "../src/protocol";
import { createReplyKey, openSealed, type SealedPayload } from "../src/seal";
import { cacheSettingsOf, permissionsOf } from "../src/settings";
import { createSyncActionHandler } from "../src/syncAction";
import { CACHES, type CacheName } from "../dev/caches";
import { type StandInOptions, createStandIn, linkOf } from "../dev/nullplatform";
import { PASSWORDS } from "../dev/service";
import { Redis } from "ioredis";

export const KEY_SECRET = Buffer.alloc(32, 7).toString("base64");
export const LINK = "0a6f2c1e-58c3-4f0b-9d57-1b1f6f3a4c01";

export const serviceAttributes = (cache: CacheName = "redis"): Record<string, unknown> => ({ redis_host: "127.0.0.1", redis_port: CACHES[cache].port, redis_auth: PASSWORDS.app, explorer_auth: PASSWORDS.read, explorer_delete_auth: PASSWORDS.delete });

const quiet: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

/** The application's own connection. Fails at once when the caches are not running (bun dev/caches.ts up). */
export async function application(cache: CacheName = "redis"): Promise<Redis> {
  const redis = new Redis({ host: "127.0.0.1", port: CACHES[cache].port, password: PASSWORDS.app, lazyConnect: true, retryStrategy: () => null });
  redis.on("error", () => {});
  await redis.connect().catch(() => {
    throw new Error("the caches are not running: bun dev/caches.ts up");
  });
  return redis;
}

export interface EnvOptions extends Partial<Omit<StandInOptions, "deliver">> {
  cache?: CacheName;
  env?: Record<string, string>;
  limits?: BrowserOptions["limits"];
  now?: () => number;
  /** Calls nullplatform never answers. */
  hangs?: (call: { method: string; path: string }) => boolean;
  callTimeoutMs?: number;
  checksTimeoutMs?: number;
  claimReadsMs?: readonly number[];
  /** In place of the resolver of CACHE_BROWSER_RESOLVERS. */
  connection?: CacheConnection;
}

/** The whole worker in this process, between a stand-in for nullplatform and a real cache: called as the page calls it. */
export function setup({ cache = "redis", env = {}, limits, now, connection, hangs, callTimeoutMs, checksTimeoutMs, claimReadsMs = [0, 0, 0], ...options }: EnvOptions = {}) {
  const logged: string[] = [];
  const log = (text: string) => void logged.push(text);
  const calls: Array<{ method: string; path: string; body: unknown; worker: boolean }> = [];
  const { intercept, ...rest } = options;
  const standIn = createStandIn({
    links: [linkOf(LINK, "checkout-cache")],
    service: { id: "svc-redis", attributes: serviceAttributes(cache) },
    ...rest,
    intercept: (call) => {
      calls.push(call);
      return intercept?.(call);
    },
    deliver: (document) => deliver(document),
  });
  /** Hands the worker a document, as the agent does, and answers its stdout. */
  const deliver = async (document: Record<string, unknown>) => {
    const { output } = await handle(worker, JSON.stringify(document), { log: quiet, fetch: recordingPlatform().fetch, tracing: noopTracing });
    return (JSON.parse(output) as { data?: { stdout?: string } }).data?.stdout;
  };
  const fetchImpl = ((input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (!hangs?.({ method: init?.method ?? "GET", path: `${url.pathname}${url.search}` })) return standIn.fetch(new Request(input, init));
    return new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason as Error)));
  }) as typeof fetch;
  const platform = createPlatform({ apiUrl: "http://stand-in", apiKey: standIn.apiKey, fetchImpl, callTimeoutMs });
  const settings = cacheSettingsOf(env);
  const browser = createBrowser({ settings, keyRefs: createKeyRefs(KEY_SECRET), turns: createTurns(settings), daily: createDailyUse(now), log, limits });
  const resolveConnection = connection ? async () => connection : configuredResolver({ CACHE_BROWSER_RESOLVERS: "redis-k8s", CACHE_BROWSER_DEV_ADDRESS: `127.0.0.1:${CACHES[cache].port}` }, platform)!;
  const deps = { platform, browser, resolveConnection, permissions: permissionsOf(env), log };
  /** The delete of another worker, on the same platform and cache. */
  const another = () => {
    const remove = createDeleteHandler({ ...deps, claimReadsMs, reportRetryMs: [0, 0] });
    return (document: { notification: Record<string, unknown> }) => remove(document.notification);
  };
  const worker = createWorker({
    package: { name: "redis-k8s", version: "0.0.0" }, sources: ["service"], commandTypes: ["service"],
    browser: { read: createSyncActionHandler({ ...deps, checksTimeoutMs }), remove: createDeleteHandler({ ...deps, claimReadsMs, reportRetryMs: [0, 0] }) },
    bridge: { entrypoint: "/none", servicePath: "/none", overridesPaths: [], env: {} },
  });

  const post = async (path: string, body: unknown) => {
    const response = await standIn.fetch(new Request(`http://stand-in${path}`, { method: "POST", body: JSON.stringify(body) }));
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const specificationId = async (slug: string) => {
    const response = await standIn.fetch(new Request(`http://stand-in/link_specification/${(options.links?.[0] ?? linkOf(LINK, "x")).specification_id}/action_specification`));
    return ((await response.json()) as { results: Array<{ id: string; slug: string }> }).results.find((spec) => spec.slug === slug)!.id;
  };
  const create = async (slug: string, parameters: Record<string, unknown> = {}, link = LINK) => (await post(`/link/${link}/action`, { specification_id: await specificationId(slug), parameters })).body as unknown as { id: string; status: string };
  const execute = async (actionId: string, input: Record<string, unknown> = {}, link = LINK) => {
    const { privateKey, replyKey } = createReplyKey();
    const { status, body } = await post(`/link/${link}/action/${actionId}/execute`, { execution_input: { reply_key: replyKey, ...input } });
    const results = (body.results ?? {}) as { sealed?: Parameters<typeof openSealed>[0]; error?: { code: string } };
    return { status, action: body, error: results.error?.code, opened: results.sealed ? openSealed(results.sealed, privateKey, actionId) : undefined };
  };
  /** Creates and executes a read, and opens its answer. A failure throws its code. */
  const read = async <T>(slug: ReadActionSlug, input: Record<string, unknown> = {}, parameters: Record<string, unknown> = {}, link = LINK): Promise<T> => {
    const { id } = await create(slug, parameters, link);
    const { opened, error, status } = await execute(id, input, link);
    if (error || !opened?.ok) throw new Error(error ?? `HTTP ${status}`);
    return (opened as Extract<SealedPayload, { ok: true }>).data as T;
  };
  /** The one key a search for its whole name finds. */
  const find = async (name: string) => {
    const { keys } = await read<ScanAnswer>("scan-keys", { match: name.replace(/[*?[\]\\]/g, "\\$&") });
    if (keys.length !== 1) throw new Error(`${keys.length} keys found`);
    return keys[0]!;
  };
  return {
    standIn, logged, calls, deliver, another, create, execute, read, find,
    readKey: async (name: string, part?: string) => read<ReadAnswer>("read-key", { key_ref: (await find(name)).key_ref, ...(part ? { part } : {}) }),
    reveal: async (name: string, part?: string) => {
      const key = await find(name);
      return read<ReadAnswer>("reveal-key", { key_ref: key.key_ref, ...(part ? { part } : {}) }, { key_label: key.label });
    },
    remove: async (parameters: Record<string, unknown>) => {
      const { id } = await create("delete-key", parameters);
      await standIn.settled();
      return standIn.actions.get(id)!;
    },
  };
}
