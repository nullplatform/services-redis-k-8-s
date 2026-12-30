/**
 * From a verified link to the cache behind it. The rest of the worker knows only `resolve(link)`; what
 * differs between services (where the address is, which credentials there are, TLS, whether use is billed)
 * is in the resolver of each one.
 *
 * `redis-k8s` is the one there is: the Redis this repository creates, with two users of the browser's own.
 * Their passwords are attributes of the service and not of the link: a link's attributes are what its
 * application receives.
 *
 * An address in the service's attributes is what somebody wrote there, and the passwords go to whatever answers at
 * it. So they are used only with the name that the service's scripts give this instance
 * (redis-k8s/scripts/prepare_service), made of the service's own id and of a namespace of this worker's settings.
 */
import { readFileSync } from "node:fs";
import type { ConnectionOptions } from "node:tls";
import { PlatformError, type Link, type Platform, type Service } from "./platform";
import type { CacheUser } from "./cache";
import { CommandError } from "./protocol";
import { SettingError, type Env } from "./settings";

export interface CacheConnection {
  host: string;
  port: number;
  tls?: ConnectionOptions;
  /** One user that only reads and one that only deletes. Without a username, the default user. */
  users: Record<CacheUser, { username?: string; password: string }>;
  /** False when they are the application's own credential. */
  ownUser: boolean;
  /** Whether the provider bills the cache by use: it gets a daily limit. */
  metered: boolean;
}

/** `platform`: the caller's own, with the time it has left; otherwise the worker's. */
export type ResolveConnection = (link: Link, platform?: ResolverPlatform) => Promise<CacheConnection>;
export type ResolverPlatform = Pick<Platform, "getService" | "getServiceWithSecrets" | "getSpecification">;

export const RESOLVERS = "CACHE_BROWSER_RESOLVERS";
/** The namespaces instances may be in: a comma-separated list. */
export const NAMESPACES = "CACHE_BROWSER_NAMESPACES";
/** Development only: `127.0.0.1:<port>`, one more address that is taken, on the worker's own machine. */
export const DEV_ADDRESS = "CACHE_BROWSER_DEV_ADDRESS";

/** The users redis-k8s/scripts/apply_redis gives an instance. */
export const READ_USER = "cache-browser";
export const DELETE_USER = "cache-browser-delete";

interface Resolver {
  /** The slugs of the service's specification: as registered from its repository, and as the published package. */
  specifications: readonly string[];
  /** Takes the service's id: which attributes it needs, and whether with secrets, is the resolver's. */
  connect(platform: ResolverPlatform, serviceId: string, isOwn: AddressCheck): Promise<CacheConnection>;
}

/** Whether an address is the one that this service's instance has. */
type AddressCheck = (serviceId: string, host: string, port: number) => boolean;

/** A label of DNS, which is what a namespace is. */
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** Where the scripts create instances: their own setting, or their values.yaml, which the image has beside them. */
function namespaceOfScripts(env: Env): string {
  if (env.REDIS_K8S_NAMESPACE?.trim()) return env.REDIS_K8S_NAMESPACE.trim();
  try {
    return /^namespace:\s*["']?([^\s"'#]+)/m.exec(readFileSync(`${env.NP_SERVICE_PATH}/values.yaml`, "utf8"))?.[1] ?? "redis";
  } catch {
    return "redis";
  }
}

function addressCheckOf(env: Env): AddressCheck {
  const listed = (env[NAMESPACES] ?? "").split(",").map((name) => name.trim()).filter(Boolean);
  const namespaces = listed.length ? listed : [namespaceOfScripts(env)];
  if (!namespaces.every((name) => LABEL.test(name))) throw new SettingError(`${NAMESPACES} must be a list of Kubernetes namespaces, separated by commas`);
  const dev = env[DEV_ADDRESS]?.trim();
  if (dev && !/^127\.0\.0\.1:\d{1,5}$/.test(dev)) throw new SettingError(`${DEV_ADDRESS} must be 127.0.0.1:<port>: it is for development only`);
  return (serviceId, host, port) => {
    if (dev && `${host}:${port}` === dev) return true;
    // `redis-<the service's slug>-<the first 8 letters and digits of its id>`. The slug is not checked: the id says whose it is.
    const [name = "", namespace = "", ...domain] = host.split(".");
    const id = serviceId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8);
    return id.length === 8 && LABEL.test(name) && name.startsWith("redis-") && name.endsWith(`-${id}`) && namespaces.includes(namespace) && domain.join(".") === "svc.cluster.local";
  };
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);

async function connectRedisK8s(platform: ResolverPlatform, serviceId: string, isOwn: AddressCheck): Promise<CacheConnection> {
  const { attributes = {} }: Service = await platform.getServiceWithSecrets(serviceId);
  const { redis_host, redis_port, explorer_auth, explorer_delete_auth } = attributes;
  const host = text(redis_host);
  if (!host || typeof redis_port !== "number" || !Number.isInteger(redis_port)) throw new CommandError(`service ${serviceId} has no address yet`, 409, "LINK_NOT_READY");
  if (redis_port < 1 || redis_port > 65_535 || !isOwn(serviceId, host, redis_port)) throw new CommandError(`the address of service ${serviceId} is not one its scripts give it in a namespace this worker opens, so it was not used. If the instance is in another namespace, add it to ${NAMESPACES}`, 409, "CACHE_ADDRESS_REFUSED");
  // A masked secret reads null: the key may not read it. One that was never set is not there at all.
  if (explorer_auth === null || explorer_delete_auth === null) throw new PlatformError(`service ${serviceId} came back with its secrets masked: the worker's API key needs service:read-secrets`, 500, "WORKER_KEY_NOT_ALLOWED");
  const read = text(explorer_auth);
  const remove = text(explorer_delete_auth);
  if (!read || !remove) throw new CommandError(`service ${serviceId} does not have the Cache browser's users yet: run its Enable Cache Browser action`, 409, "EXPLORER_USER_MISSING");
  return { host, port: redis_port, users: { read: { username: READ_USER, password: read }, delete: { username: DELETE_USER, password: remove } }, ownUser: true, metered: false };
}

const KNOWN: Record<string, Resolver> = {
  "redis-k8s": { specifications: ["redis-k8s", "np-redis-k8s"], connect: connectRedisK8s },
};

/**
 * The resolvers CACHE_BROWSER_RESOLVERS turns on (a comma-separated list), as one `resolve`. A name this
 * worker does not have stops it at startup. Without the setting there is none: the worker is then the
 * service's own and leaves the browser's actions alone. Taking a service out of the list turns it off.
 */
export function configuredResolver(env: Env, workerPlatform: ResolverPlatform): ResolveConnection | undefined {
  const names = (env[RESOLVERS] ?? "").split(",").map((name) => name.trim()).filter(Boolean);
  if (!names.length) return undefined;
  const unknown = names.filter((name) => !Object.hasOwn(KNOWN, name));
  if (unknown.length) throw new SettingError(`${RESOLVERS}: this worker has no resolver ${unknown.join(", ")} (it has ${Object.keys(KNOWN).join(", ")})`);
  const isOwn = addressCheckOf(env);
  const enabled = names.map((name) => KNOWN[name]!);
  return async (link, platform = workerPlatform) => {
    if (link.service_id === undefined || link.service_id === null) throw new CommandError(`link ${link.id} names no service`, 409, "LINK_NOT_READY");
    const serviceId = String(link.service_id);
    // The service without its secrets first: they are read only for a service that is known to be this worker's.
    const service = await platform.getService(serviceId);
    const slug = service.specification_id ? (await platform.getSpecification(service.specification_id)).slug : undefined;
    const resolver = enabled.find(({ specifications }) => specifications.includes(String(slug)));
    if (!resolver) throw new CommandError(`the Cache browser does not open ${slug ?? "unknown"} services`, 422, "SERVICE_NOT_SUPPORTED");
    return resolver.connect(platform, serviceId, isOwn);
  };
}
