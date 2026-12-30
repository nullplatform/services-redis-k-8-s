/**
 * DEVELOPMENT ONLY: nullplatform's side of the Cache browser on this machine, so that its page runs through the
 * real worker against a real Redis with no organization involved.
 *
 *   bun dev/caches.ts up                              the caches (Docker)
 *   bun dev/seed.ts                                   sample keys
 *   bun dev/serve.ts                                  http://127.0.0.1:15610
 *   bun run build && CACHE_BROWSER_DEV_WORKER=dist/worker bun dev/serve.ts      the compiled worker
 *
 * It is dev/nullplatform.ts over HTTP plus one worker process, driven over the agent's gRPC protocol and started
 * with the settings it has in an organization: the `redis-k8s` resolver reads the address and the passwords from
 * the service this server pretends to have. With `--approvals`, `delete-key` waits for one:
 * `POST /dev/approve/<action id>` and `POST /dev/deny/<action id>` decide it.
 *
 * CACHE_BROWSER_DEV_API_PORT: the port (15610). Any other CACHE_BROWSER_* setting reaches the worker.
 */
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { type PluginTestClient, type Spawn, startPluginProcess } from "@nullplatform/plugin/testing";
import { CACHES } from "./caches";
import { type StandIn, type StandInOptions, createStandIn, linkOf } from "./nullplatform";
import { PASSWORDS } from "./service";

const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

export interface Serving {
  url: string;
  standIn: StandIn;
  /** The worker as the agent has it, for what the stand-in does not deliver. */
  worker: PluginTestClient;
  /** What the worker logged. */
  output: () => string;
  stop: () => void;
}

/** Starts both. `binary`: the compiled worker; otherwise src/index.ts. */
export async function serve({ port = 0, binary, env = {}, ...options }: { port?: number; binary?: string; env?: Record<string, string> } & Partial<Omit<StandInOptions, "deliver">> = {}): Promise<Serving> {
  let worker: PluginTestClient | undefined;
  const standIn = createStandIn({
    links: [linkOf("0a6f2c1e-58c3-4f0b-9d57-1b1f6f3a4c01", "checkout-cache")],
    service: { id: "svc-redis", attributes: { redis_host: "127.0.0.1", redis_port: CACHES.redis.port, redis_auth: PASSWORDS.app, explorer_auth: PASSWORDS.read, explorer_delete_auth: PASSWORDS.delete } },
    ...options,
    deliver: async (document) => {
      const { result } = await worker!.execute(document);
      return result?.success ? (result.data as { stdout?: string }).stdout : undefined;
    },
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 60,
    async fetch(request) {
      const origin = request.headers.get("origin") ?? "";
      const cors: Record<string, string> = LOCAL_ORIGIN.test(origin) ? { "access-control-allow-origin": origin, "access-control-allow-headers": "content-type, authorization", "access-control-allow-methods": "GET, POST", vary: "origin" } : {};
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
      const decision = request.method === "POST" ? /^\/dev\/(approve|deny)\/([^/]+)$/.exec(new URL(request.url).pathname) : null;
      const response = decision ? Response.json(standIn.decide(decision[2]!, decision[1] === "approve")) : await standIn.fetch(request);
      for (const [name, value] of Object.entries(cors)) response.headers.set(name, value);
      return response;
    },
  });
  const settings: Record<string, string> = { CACHE_BROWSER_RESOLVERS: "redis-k8s", CACHE_BROWSER_DEV_ADDRESS: `127.0.0.1:${CACHES.redis.port}`, CACHE_BROWSER_KEY_SECRET: randomBytes(32).toString("base64"), NP_PACKAGE_NAME: "redis-k8s", ...env, NP_API_URL: `http://127.0.0.1:${server.port}`, NP_API_KEY: standIn.apiKey };
  let output = "";
  const spawn: Spawn = (command, { cwd, env: given }) => {
    // Only its own settings, PATH and what the agent's protocol adds: nothing else of this process reaches it.
    const own = Object.fromEntries(Object.entries(given).filter(([name, value]) => name === "PATH" || name in settings || process.env[name] !== value));
    const child = Bun.spawn(binary ? [resolve(binary)] : command, { cwd, env: own, stdout: "pipe", stderr: "pipe" });
    // The SDK copies the worker's log to this process's; `output` keeps it too.
    const [mine, theirs] = child.stderr.tee();
    void (async () => {
      for await (const chunk of mine) output += Buffer.from(chunk).toString();
    })();
    return { ...child, pid: child.pid, stdout: child.stdout, stderr: theirs, exited: child.exited, kill: (signal?: number | NodeJS.Signals) => child.kill(signal) } as ReturnType<Spawn>;
  };
  try {
    worker = await startPluginProcess(resolve(import.meta.dir, "../src/index.ts"), { env: settings }, spawn);
  } catch (error) {
    server.stop(true);
    throw error;
  }
  const started = worker;
  return { url: `http://127.0.0.1:${server.port}`, standIn, worker: started, output: () => output, stop: () => (started.stop(), void server.stop(true)) };
}

if (import.meta.main) {
  const own = ["CACHE_BROWSER_DEV_API_PORT", "CACHE_BROWSER_DEV_WORKER", "CACHE_BROWSER_DEV_PORT", "CACHE_BROWSER_DEV_PREFIX"];
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[0].startsWith("CACHE_BROWSER_") && !own.includes(entry[0]) && entry[1] !== undefined));
  const { url } = await serve({
    port: Number(process.env.CACHE_BROWSER_DEV_API_PORT ?? 15610),
    binary: process.env.CACHE_BROWSER_DEV_WORKER,
    env,
    approvals: process.argv.includes("--approvals") ? ["delete-key"] : [],
    // The id of the one service the plugin harness has in its context.
    service: { id: "svc-shop-db", attributes: { redis_host: "127.0.0.1", redis_port: CACHES.redis.port, redis_auth: PASSWORDS.app, explorer_auth: PASSWORDS.read, explorer_delete_auth: PASSWORDS.delete } },
    links: [
      linkOf("0a6f2c1e-58c3-4f0b-9d57-1b1f6f3a4c01", "checkout-cache", { service_id: "svc-shop-db", dimensions: { environment: "development" } }),
      linkOf("0a6f2c1e-58c3-4f0b-9d57-1b1f6f3a4c02", "billing-cache", { service_id: "svc-shop-db", status: "creating" }),
    ],
  });
  console.log(`nullplatform's stand-in and the worker: ${url}`);
}
