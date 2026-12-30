// From nullplatform/services-postgresql-k-8-s@0670939, worker/src/platform.ts: reads a service's secrets instead of a
// link's, and leaves service-api's words out of every error.
/**
 * The little the worker reads from and writes to nullplatform: the link action it was given (read, then
 * reported on), the link and its action specifications, whether the user who created the action holds a
 * permission on the link, and the link's service, with the passwords of the Cache browser's users. Reads use
 * the agent's API key (NP_API_KEY, injected at spawn), so the worker can only ever see its own
 * organization: that is the tenancy check.
 *
 * An error here says the path and the HTTP status, never the body service-api answered: a refusal can quote
 * the request, and the request can hold a key's name.
 */
export class PlatformError extends Error {
  constructor(message: string, readonly status = 502, readonly code = "PLATFORM") {
    super(message);
    this.name = "PlatformError";
  }
}

/** Whether service-api refused a call (4xx): it did nothing, and would refuse it again. After any other error it may have done it. */
export const isRefusal = (error: unknown): error is PlatformError => error instanceof PlatformError && error.status < 500;

export interface Service {
  id: string;
  slug?: string;
  status?: string;
  specification_id?: string;
  entity_nrn?: string;
  attributes?: Record<string, unknown>;
}

/** A service link: the cache the browser opens is the one of the service this link belongs to (connection.ts). */
export interface Link {
  id: string | number;
  status?: string;
  service_id?: string | number;
  specification_id?: string;
  entity_nrn?: string;
  attributes?: Record<string, unknown>;
}

/** A link's custom action as service-api serializes it (`GET /link/{id}/action/{id}`). */
export interface LinkAction {
  id: string;
  /** The link the action belongs to: the action is read by its id, and the link in the path only authorizes the read. */
  link_id?: string;
  status?: string;
  specification_id?: string;
  parameters?: Record<string, unknown> | null;
  results?: Record<string, unknown> | null;
  /** The user whose token created the action. */
  created_by?: string | null;
  /** Everything reported on it, in the order service-api stored it. Only when it is asked for. */
  messages?: Array<{ message?: string }> | null;
}

/**
 * What a worker reports on a link action (`PATCH /link/{id}/action/{id}`); `results` is merged deep into
 * what is stored, so a key once set is never removed by a later report; the report that ends a sync action
 * replaces it.
 */
export interface LinkActionReport {
  status?: "in_progress" | "success" | "failed" | "cancelled";
  results?: Record<string, unknown>;
  messages?: Array<{ level: "info" | "error"; message: string; timestamp: number }>;
}

export interface Specification {
  id: string;
  slug?: string;
  name?: string;
  /** An action specification's annotations: `execution`, `persist_result` and `timeout_ms` say how its actions run (protocol.ts). */
  annotations?: Record<string, unknown> | null;
}

export interface Platform {
  /** The same, with its caches: every call is given up when the signal says so, or at its own limit if that is sooner. */
  within(signal: AbortSignal): Platform;
  getService(id: string): Promise<Service>;
  getSpecification(id: string): Promise<Specification>;
  /** The same service with its secret attributes, never cached: they must not outlive the request. */
  getServiceWithSecrets(id: string): Promise<Service>;
  /** Reads a link, its secret attributes masked: the worker needs none of them. Never cached. */
  getLink(id: string): Promise<Link>;
  /** Whether a user holds a platform action at an NRN (`GET /authz?nrn=&action=&user_id=`). Never cached. */
  isActionGranted(userId: string, action: string, nrn: string): Promise<boolean>;
  /** A link action, never cached: it decides whether the request is genuine. Given up after `timeoutMs`. */
  getLinkAction(linkId: string, actionId: string, timeoutMs?: number): Promise<LinkAction>;
  /** The same, with its messages. */
  getLinkActionWithMessages(linkId: string, actionId: string): Promise<LinkAction>;
  /** The action specifications of a link specification: cached like a specification, unless `fresh`. */
  listLinkActionSpecifications(linkSpecificationId: string, options?: { fresh?: boolean }): Promise<Specification[]>;
  /** Reports status, results and messages of a link action. */
  updateLinkAction(linkId: string, actionId: string, report: LinkActionReport): Promise<void>;
  /**
   * The same report, given up after `timeoutMs`, and the action as it left it. One service-api refuses
   * is a PlatformError with the HTTP status it answered (409: the action may not make that move now).
   */
  moveLinkAction(linkId: string, actionId: string, report: LinkActionReport, timeoutMs: number): Promise<LinkAction>;
}

interface Options {
  apiUrl?: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  cacheTtlMs?: number;
  specificationTtlMs?: number;
  now?: () => number;
  callTimeoutMs?: number;
}

/** How long one call may take, its token and the reading of its answer included: one that hangs would hold its action open. */
export const CALL_TIMEOUT_MS = 5_000;

/**
 * The waits before each new try of a run's last calls to service-api (reading the action back,
 * reporting on it). By then the key may be deleted, and those calls are the only thing that tells the
 * requester: one lost to a passing error would leave the action in_progress.
 */
export const REPORT_RETRY_MS: readonly number[] = [1_000, 3_000, 9_000];

export function createPlatform({ apiUrl = "https://api.nullplatform.com", apiKey, fetchImpl = fetch, cacheTtlMs = 60_000, specificationTtlMs = 3_600_000, now = Date.now, callTimeoutMs = CALL_TIMEOUT_MS }: Options): Platform {
  const base = apiUrl.replace(/\/$/, "");
  let session: { token: string; expiresAt: number } | null = null;
  const cache = new Map<string, { value: unknown; expiresAt: number }>();

  async function token(signal: AbortSignal): Promise<string> {
    if (!apiKey) throw new PlatformError("NP_API_KEY is not set on this worker; the agent injects it at spawn", 500, "NO_CREDENTIALS");
    if (session && session.expiresAt > now() + 60_000) return session.token;
    const response = await fetchImpl(`${base}/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ apikey: apiKey }), signal });
    if (!response.ok) throw new PlatformError(`token exchange failed: HTTP ${response.status}`);
    const body = (await response.json()) as { access_token?: string; token?: string; expires_in?: number };
    const value = body.access_token ?? body.token;
    if (!value) throw new PlatformError("token exchange returned no access token");
    session = { token: value, expiresAt: now() + Number(body.expires_in ?? 3600) * 1000 };
    return value;
  }

  /** `outer`: what limits every call besides its own time. */
  function platformOf(outer?: AbortSignal): Platform {
    /** One call, from its token to the end of its answer, with a limit. */
    async function limited<T>(call: (signal: AbortSignal) => Promise<T>, timeoutMs = callTimeoutMs): Promise<T> {
      const own = AbortSignal.timeout(Math.max(0, Math.ceil(timeoutMs)));
      const signal = outer ? AbortSignal.any([outer, own]) : own;
      try {
        signal.throwIfAborted();
        return await call(signal);
      } catch (error) {
        if (signal.aborted && !(error instanceof PlatformError)) throw new PlatformError("nullplatform did not answer in time", 504);
        throw error;
      }
    }

    /** A read that is never cached: it decides whether this request is genuine. */
    const fresh = <T>(path: string, timeoutMs?: number): Promise<T> =>
      limited(async (signal) => {
        const response = await fetchImpl(`${base}${path}`, { signal, headers: { authorization: `Bearer ${await token(signal)}`, accept: "application/json" } });
        if (response.status === 404) throw new PlatformError(`${path} not found`, 404, "NOT_FOUND");
        if (response.status === 403) throw new PlatformError(`${path} is not visible to this worker`, 403, "FORBIDDEN");
        if (!response.ok) throw new PlatformError(`${path} answered HTTP ${response.status}`);
        return (await response.json()) as T;
      }, timeoutMs);

    async function get<T>(path: string, ttlMs: number): Promise<T> {
      const cached = cache.get(path);
      if (cached && cached.expiresAt > now()) return cached.value as T;
      const value = await fresh<T>(path);
      cache.set(path, { value, expiresAt: now() + ttlMs });
      return value;
    }

    /** A link read, never cached: 404 is LINK_NOT_FOUND. */
    async function getLink(id: string): Promise<Link> {
      try {
        return await fresh<Link>(`/link/${encodeURIComponent(id)}`);
      } catch (error) {
        if (error instanceof PlatformError && error.status === 404) throw new PlatformError(`link ${id} not found`, 404, "LINK_NOT_FOUND");
        throw error;
      }
    }

    /** 403 here is the worker's API key without `service:read-secrets`, which no retry fixes: a code of its own. */
    async function getServiceWithSecrets(id: string): Promise<Service> {
      try {
        return await fresh<Service>(`/service/${encodeURIComponent(id)}?include_secret_attributes=true`);
      } catch (error) {
        if (error instanceof PlatformError && error.status === 403) throw new PlatformError(`service ${id} may not be read with its secrets: the worker's API key needs service:read-secrets`, 500, "WORKER_KEY_NOT_ALLOWED");
        throw error;
      }
    }

    /** Answers what `read` takes from the response. */
    const patch = <T>(path: string, body: unknown, read: (response: Response) => Promise<T>, timeoutMs?: number): Promise<T> =>
      limited(async (signal) => {
        const response = await fetchImpl(`${base}${path}`, { method: "PATCH", signal, headers: { authorization: `Bearer ${await token(signal)}`, "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body) });
        if (response.status === 403) throw new PlatformError(`${path} may not be updated by this worker`, 403, "FORBIDDEN");
        if (!response.ok) throw new PlatformError(`PATCH ${path} answered HTTP ${response.status}`, response.status);
        return await read(response);
      }, timeoutMs);

    const linkActionPath = (linkId: string, actionId: string) => `/link/${encodeURIComponent(linkId)}/action/${encodeURIComponent(actionId)}`;

    return {
      within: (signal) => platformOf(outer ? AbortSignal.any([outer, signal]) : signal),
      getLinkAction: (linkId, actionId, timeoutMs) => fresh<LinkAction>(linkActionPath(linkId, actionId), timeoutMs),
      getLinkActionWithMessages: (linkId, actionId) => fresh<LinkAction>(`${linkActionPath(linkId, actionId)}?include_messages=true`),
      listLinkActionSpecifications: async (id, { fresh: uncached = false } = {}) => {
        const path = `/link_specification/${encodeURIComponent(id)}/action_specification?limit=100`;
        const page = uncached ? await fresh<{ results?: Specification[] }>(path) : await get<{ results?: Specification[] }>(path, specificationTtlMs);
        if (uncached) cache.set(path, { value: page, expiresAt: now() + specificationTtlMs });
        return page.results ?? [];
      },
      updateLinkAction: (linkId, actionId, report) => patch(linkActionPath(linkId, actionId), report, async () => {}),
      moveLinkAction: (linkId, actionId, report, timeoutMs) => patch(linkActionPath(linkId, actionId), report, async (response) => (await response.json()) as LinkAction, timeoutMs),
      getService: (id) => get<Service>(`/service/${encodeURIComponent(id)}`, cacheTtlMs),
      getSpecification: (id) => get<Specification>(`/service_specification/${encodeURIComponent(id)}`, specificationTtlMs),
      getServiceWithSecrets,
      getLink,
      // authz answers `{ granted }` with a 200 either way; only an explicit true is a yes.
      isActionGranted: async (userId, action, nrn) =>
        (await fresh<{ granted?: unknown }>(`/authz?nrn=${encodeURIComponent(nrn)}&action=${encodeURIComponent(action)}&user_id=${encodeURIComponent(userId)}`)).granted === true,
    };
  }

  return platformOf();
}
