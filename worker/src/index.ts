/**
 * The worker of the redis-k8s image. The controlplane agent spawns the image and hands it every command over
 * gRPC (or execs it with one document). With CACHE_BROWSER_RESOLVERS it runs the Cache browser's link actions
 * and nothing else; without it, it runs the service's bash entrypoint as worker-bridge does (plugin.ts).
 * Nothing is exposed inbound.
 */
import { main } from "@nullplatform/plugin";
import { type Mirror, bridgeConfigOf } from "./bridge";
import { createBrowser } from "./browser";
import { createTurns } from "./cache";
import { configuredResolver } from "./connection";
import { createDailyUse } from "./daily";
import { createDeleteHandler } from "./delete";
import { KEY_SECRET, createKeyRefs } from "./keyRef";
import { createPlatform } from "./platform";
import { type WorkerOptions, createWorker } from "./plugin";
import { SettingError, cacheSettingsOf, permissionsOf } from "./settings";
import { createSyncActionHandler } from "./syncAction";

// bash runs with the environment the worker started with, as worker-bridge's does.
const startEnv = { ...process.env };
const env = process.env;

const list = (value: string | undefined, fallback: string) =>
  (value ?? fallback)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

// Serving the agent's gRPC protocol, the bash streams are mirrored as the bridge does; answering an
// exec'd document (a local run), stdout is the answer, so both go to stderr.
const serving = env.NP_AGENT_PLUGIN?.trim() === "np-agent-v1" || Boolean(env.NP_GRPC_LISTEN?.trim());
const stderrOnly: Mirror = { stdout: (text) => void process.stderr.write(text), stderr: (text) => void process.stderr.write(text) };

function browserOf(): WorkerOptions["browser"] {
  const platform = createPlatform({ apiUrl: env.NP_API_URL, apiKey: env.NP_API_KEY });
  const resolveConnection = configuredResolver(env, platform);
  if (!resolveConnection) return undefined;
  const settings = cacheSettingsOf(env);
  const permissions = permissionsOf(env);
  const browser = createBrowser({ settings, keyRefs: createKeyRefs(env[KEY_SECRET]), turns: createTurns(settings), daily: createDailyUse() });
  return { read: createSyncActionHandler({ platform, browser, resolveConnection, permissions }), remove: createDeleteHandler({ platform, browser, resolveConnection, permissions }) };
}

// A setting this worker cannot use stops it here, before it takes a command.
let browser: WorkerOptions["browser"];
try {
  browser = browserOf();
} catch (error) {
  if (!(error instanceof SettingError)) throw error;
  console.error(`[cache-browser] refusing to start: ${error.message}`);
  process.exit(1);
}

await main(
  createWorker({
    package: { name: env.NP_PACKAGE_NAME ?? "worker", version: env.NP_PACKAGE_VERSION ?? "0.0.0" },
    sources: list(env.NP_AGENT_SOURCES, "service,telemetry"),
    commandTypes: list(env.NP_COMMAND_TYPES, "scope,service,action"),
    browser,
    bridge: { ...bridgeConfigOf(startEnv), ...(serving ? {} : { mirror: stderrOnly }) },
  }),
);
