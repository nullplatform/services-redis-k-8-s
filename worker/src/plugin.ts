/**
 * The image's worker: one plugin, three routes, tried in order.
 *
 *   1. sync-action: every `service:action:execute` delivery, the synchronous execution of one of the Cache
 *      browser's reads (syncAction.ts), answered on stdout in the same call; never another route.
 *   2. delete-key: the link action of that name (delete.ts), once service-api and any approval let it through.
 *   3. execute: everything else (the redis-k8s service's own service and link actions, and any command this
 *      worker does not know).
 *
 * The same image runs as two pins of the agent, each with only its own commands:
 *
 *   - the service's (no CACHE_BROWSER_RESOLVERS) runs the bash entrypoint for the third route, as
 *     worker-bridge does (bridge.ts), and leaves the browser's actions as they are, without a request;
 *   - the Cache browser's (with it) runs no bash at all: the third route answers `ignored`.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { definePlugin, execute, type Plugin, type Route } from "@nullplatform/plugin";
import { type BridgeConfig, type Mirror, type Spawn, runEntrypoint } from "./bridge";
import { type DeleteHandler, isDeletePayload } from "./delete";
import { type SyncActionHandler, isSyncPayload } from "./syncAction";

export interface WorkerOptions {
  /** NP_PACKAGE_NAME (default `worker`) and NP_PACKAGE_VERSION (default `0.0.0`), as the bridge names itself. */
  package: { name: string; version: string };
  /** NP_AGENT_SOURCES: the notification sources the bridge's manifest declares for the package's channel. */
  sources: string[];
  /** NP_COMMAND_TYPES: the command types the bridge's manifest and Capabilities declare. */
  commandTypes: string[];
  /** The Cache browser, on the pin that runs it. */
  browser?: { read: SyncActionHandler; remove: DeleteHandler };
  bridge: BridgeConfig & { spawn?: Spawn; mirror?: Mirror };
}

/** What the service's pin answers the browser's actions with. */
export const NOT_CONFIGURED = "CACHE_BROWSER_NOT_CONFIGURED";
/** What the browser's pin answers every other command with. */
export const CACHE_BROWSER_ONLY = "CACHE_BROWSER_ONLY";

const leftAlone = (payload: Record<string, unknown>, code: string, message: string) => ({ action_id: typeof payload.id === "string" ? payload.id : "", status: "ignored" as const, code, message });

/** The document a transport delivered, for the bash route: the SDK hands routes only the payload it unwraps from it. */
const delivered = new AsyncLocalStorage<Record<string, unknown>>();

function routesOf({ browser, bridge }: WorkerOptions): Route[] {
  const read: SyncActionHandler = browser?.read ?? (async () => ({ error: { code: NOT_CONFIGURED } }));
  const remove: DeleteHandler = browser?.remove ?? (async (payload) => leftAlone(payload, NOT_CONFIGURED, "this worker does not run the Cache browser's actions (no CACHE_BROWSER_RESOLVERS)"));
  return [
    // The answer itself, as text: a refusal's `error` is the answer's, never a failed command.
    { name: "sync-action", match: (payload) => isSyncPayload(payload), handler: async (payload) => ({ stdout: JSON.stringify(await read(payload)) }) },
    // The outcome is on the action; the agent only gets a summary.
    { name: "delete-key", match: (payload) => isDeletePayload(payload), handler: async (payload) => ({ stdout: JSON.stringify(await remove(payload)) }) },
    execute(async (payload, context) => {
      if (browser) return { stdout: JSON.stringify(leftAlone(payload, CACHE_BROWSER_ONLY, "this worker runs only the Cache browser's actions (CACHE_BROWSER_RESOLVERS is set); the service's worker runs this command")) };
      // NP_ACTION_CONTEXT is the whole document the agent delivered, `{ notification }` wrapper and all, as the bridge passes it.
      const document = delivered.getStore();
      if (!document) throw new Error("the bash route runs only inside createWorker's plugin");
      return runEntrypoint(JSON.stringify(document), context, bridge, bridge.spawn, bridge.mirror);
    }),
  ];
}

export function createWorker(options: WorkerOptions): Plugin {
  const agent = { selector: { package: options.package.name }, sources: options.sources };
  const plugin = definePlugin({
    package: options.package,
    agent,
    routes: routesOf(options),
    // The bridge's manifest fields, which the SDK's describe has no place for: printed beside it, as the bridge does.
    tooling: { command_types: options.commandTypes, agent },
  });
  // Every transport answers through `answer` with the parsed document: keep it for the bash route.
  return { ...plugin, answer: (document, ports) => delivered.run(document, () => plugin.answer(document, ports)) };
}
