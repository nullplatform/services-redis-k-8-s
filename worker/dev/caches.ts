/**
 * The caches the integration tests and the local stand-in use, in Docker:
 *
 *   bun dev/caches.ts up      start them (each on 127.0.0.1)
 *   bun dev/caches.ts down    remove them
 *
 * `redis` runs the command the service's manifest renders (dev/service.ts). The two Valkeys run the same
 * command with their own binary, and `tls` is that Redis behind a certificate made here.
 *
 * CACHE_BROWSER_DEV_PORT: the first of the four ports (15600). CACHE_BROWSER_DEV_PREFIX: of the containers' names.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { INSTANCE, redisContainer } from "./service";

const FIRST_PORT = Number(process.env.CACHE_BROWSER_DEV_PORT ?? 15600);
const PREFIX = process.env.CACHE_BROWSER_DEV_PREFIX ?? "cache-browser-dev";
const TLS_DIR = resolve(import.meta.dir, "../dist/tls");

export const CACHES = {
  redis: { image: INSTANCE.REDIS_IMAGE!, port: FIRST_PORT },
  valkey8: { image: "valkey/valkey:8-alpine", port: FIRST_PORT + 1 },
  valkey9: { image: "valkey/valkey:9-alpine", port: FIRST_PORT + 2 },
  tls: { image: INSTANCE.REDIS_IMAGE!, port: FIRST_PORT + 3 },
} as const;
export type CacheName = keyof typeof CACHES;

/** The certificate authority of the `tls` cache. */
export const tlsAuthority = (): string => readFileSync(resolve(TLS_DIR, "cert.pem"), "utf8");

function run(command: string[]): string {
  const { exitCode, stdout, stderr } = Bun.spawnSync(command);
  if (exitCode !== 0) throw new Error(`${command.slice(0, 3).join(" ")} failed: ${stderr}`);
  return String(stdout).trim();
}

const containerOf = (name: CacheName) => `${PREFIX}-${name}`;

export async function up(): Promise<void> {
  const { container, env } = redisContainer(INSTANCE);
  mkdirSync(TLS_DIR, { recursive: true });
  run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "30", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", `${TLS_DIR}/key.pem`, "-out", `${TLS_DIR}/cert.pem`]);
  run(["chmod", "644", `${TLS_DIR}/key.pem`]);
  for (const [name, { image, port }] of Object.entries(CACHES) as Array<[CacheName, { image: string; port: number }]>) {
    const binary = name.startsWith("valkey") ? "valkey-server" : "redis-server";
    const tls = name === "tls";
    const script = container.args[0]!.trim().replace("redis-server", binary).replace("--port 6379", tls ? "--port 0 --tls-port 6379 --tls-cert-file /tls/cert.pem --tls-key-file /tls/key.pem --tls-ca-cert-file /tls/cert.pem --tls-auth-clients no" : "--port 6379");
    run([
      "docker", "run", "-d", "--name", containerOf(name), "-p", `127.0.0.1:${port}:6379`,
      // As the manifest's securityContext.
      "--read-only", "--cap-drop", "ALL", "--tmpfs", "/data",
      ...(tls ? ["-v", `${TLS_DIR}:/tls:ro`] : []),
      ...Object.entries(env).flatMap(([variable, value]) => ["-e", `${variable}=${value}`]),
      "--user", "999:999", "--entrypoint", container.command[0]!, image, ...container.command.slice(1), script,
    ]);
  }
  for (const name of Object.keys(CACHES) as CacheName[]) {
    for (let attempt = 0; !run(["docker", "logs", containerOf(name)]).includes("Ready to accept connections"); attempt += 1) {
      if (attempt > 50) throw new Error(`${containerOf(name)} did not start: ${run(["docker", "logs", containerOf(name)])}`);
      await Bun.sleep(200);
    }
  }
}

export function down(): void {
  for (const name of Object.keys(CACHES) as CacheName[]) Bun.spawnSync(["docker", "rm", "-f", "-v", containerOf(name)]);
}

if (import.meta.main) {
  const command = process.argv[2];
  if (command === "up") await up();
  else if (command === "down") down();
  else {
    console.error("usage: bun dev/caches.ts up|down");
    process.exit(2);
  }
}
