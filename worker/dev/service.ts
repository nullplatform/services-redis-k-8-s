/**
 * The service's own bash scripts, run with a stand-in for kubectl and np (test/fixtures/bin): what they
 * would apply to the cluster and store on the service. The tests check it, and the local Redis is started
 * with it, so that the users the worker connects with are the ones the service really creates.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseAllDocuments } from "yaml";

export const SERVICE_DIR = resolve(import.meta.dir, "../../redis-k8s");
export const PASSWORDS = { app: "applicationapplicationapplication", read: "readreadreadreadreadreadreadread", delete: "deletedeletedeletedeletedelete12" };

/** The environment build_context leaves for the steps after it, for an instance with everything. */
export const INSTANCE: Record<string, string> = {
  K8S_NAME: "np-redis-demo", K8S_NAMESPACE: "np-services", SERVICE_ID: "svc-redis", REDIS_IMAGE: "redis:8.10.0-alpine3.23", REDIS_PORT: "6379",
  MAXMEMORY: "870mb", MAXMEMORY_POLICY: "allkeys-lru", CPU_REQUEST: "50m", CPU_LIMIT: "1000m", MEMORY_REQUEST: "64Mi", MEMORY_LIMIT: "1024Mi",
  SIZE: "L", REQUIRE_AUTH: "true", REDIS_AUTH: PASSWORDS.app, REDIS_HOST: "np-redis-demo.np-services.svc.cluster.local",
  EXPLORER_USERS: "true", EXPLORER_AUTH: PASSWORDS.read, EXPLORER_DELETE_AUTH: PASSWORDS.delete,
};

export interface ScriptRun {
  exitCode: number;
  output: string;
  /** The variables of `print`, as the script left them. */
  variables: Record<string, string>;
  /** What was applied, by file: secret.yaml, redis.yaml. */
  applied: Record<string, string>;
  kubectl: string;
  np: string;
  /** The files the np CLI was given, and who may read their directories. */
  bodies: string;
  /** Every argument of kubectl, np and jq. */
  arguments: string;
  modes: string;
  /** The cluster as the scripts left it, for the next run. */
  cluster: Cluster;
}

/** What the stand-in for kubectl keeps, and how it behaves (test/fixtures/bin/kubectl). */
export interface Cluster {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a Deployment, as kubectl gives it
  deployment?: any;
  secret?: Record<string, string>;
  secretLabels?: Record<string, string>;
  serviceLabels?: Record<string, string>;
  /** Times the pod was replaced. */
  restarts?: number;
  /** Of the Redis that runs. */
  version?: string;
  /** Calls that fail: "patch deployment", "apply Deployment". */
  fails?: string[];
  /** The call at which the script is stopped, as when its machine goes away. */
  dies?: string;
  /** The pod does not start with the users; with anything. */
  usersFail?: boolean;
  down?: boolean;
}

export function runScripts(scripts: string[], env: Record<string, string>, print: string[] = [], serviceDir = SERVICE_DIR, cluster: Cluster = {}): ScriptRun {
  const dir = mkdtempSync(join(tmpdir(), "redis-k8s-"));
  try {
    writeFileSync(join(dir, "cluster.json"), JSON.stringify(cluster));
    // Sourced one after the other: a workflow hands each step the variables the one before left.
    const code = `set -euo pipefail\n${scripts.map((script) => `source "$SERVICE_PATH/scripts/${script}"`).join("\n")}\nfor name in ${print.join(" ")}; do printf '%s=%s\\n' "$name" "\${!name:-}" >>"$KUBECTL_LOG/variables"; done`;
    const run = Bun.spawnSync(["bash", "-c", code], { env: { PATH: `${resolve(import.meta.dir, "../test/fixtures/bin")}:${dirname(process.execPath)}:${process.env.PATH}`, KUBECTL_LOG: dir, OUTPUT_DIR: join(dir, "out"), SERVICE_PATH: serviceDir, ...env } });
    const file = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "");
    const applied = Object.fromEntries(["secret.yaml", "redis.yaml"].filter((name) => file(name)).map((name) => [name, file(name)]));
    const variables = Object.fromEntries(file("variables").trimEnd().split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
    return { exitCode: run.exitCode ?? 1, output: `${run.stdout}${run.stderr}`, variables, applied, kubectl: file("calls"), np: file("np"), bodies: file("bodies"), arguments: `${file("calls")}${file("np")}${file("jq")}`, modes: file("modes"), cluster: JSON.parse(file("cluster.json")) as Cluster };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

interface Container {
  image: string;
  command: string[];
  args: string[];
  env?: Array<{ name: string; valueFrom: { secretKeyRef: { name: string; key: string } } }>;
}

/** The container the service would run, and its environment with the Secret's values in place. */
export function redisContainer(env: Record<string, string>, serviceDir = SERVICE_DIR): { container: Container; env: Record<string, string> } {
  const run = runScripts(["apply_redis"], env, [], serviceDir);
  if (run.exitCode !== 0) throw new Error(run.output);
  const deployment = parseAllDocuments(run.applied["redis.yaml"]!).map((document) => document.toJS()).find((document) => document?.kind === "Deployment");
  const container = deployment.spec.template.spec.containers[0] as Container;
  return { container, env: Object.fromEntries((container.env ?? []).map(({ name, valueFrom }) => [name, run.cluster.secret![valueFrom.secretKeyRef.key]!])) };
}
