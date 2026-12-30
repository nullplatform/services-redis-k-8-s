/**
 * A local stand-in for nullplatform's API, for the tests and dev/serve.ts: the calls the Cache browser's page
 * and the worker make, with service-api's rules for a link's actions.
 *
 * - A durable action is notified when it reaches `pending`: at once, or once approved (`approvals`).
 * - A sync action notifies nobody. `POST …/execute`, by its creator, reserves it, storing
 *   `results: { execution_input, execution_expires_at }` and leaving it `pending`; delivers identifiers only;
 *   and answers 200 with the action as the worker left it and the worker's answer as `results`, which are
 *   stored nowhere. The worker claims it (`in_progress`, once, while the reservation lasts) and closes it.
 *
 * It is written from service-api's documented behavior and is no proof of it: the first run against the real
 * one is. `GET /authz` and the bodies of errors other than service-api's are assumed.
 */
import Ajv from "ajv";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isSyncSpecification, record, syncTimeoutMs } from "../src/protocol";
import { SERVICE_DIR } from "./service";

export interface ActionSpecification {
  id: string;
  name: string;
  slug: string;
  type: string;
  annotations: Record<string, unknown>;
  parameters: { schema: object };
  results: { schema: object };
}
export interface StoredLink {
  id: string;
  name: string;
  slug: string;
  status: string;
  service_id: string;
  specification_id: string;
  entity_nrn: string;
  dimensions: Record<string, string>;
  attributes: Record<string, unknown>;
  selectors: Record<string, unknown>;
}
export interface StoredAction {
  id: string;
  name: string;
  slug: string;
  status: string;
  type: string;
  specification_id: string;
  link_id: string;
  parameters: Record<string, unknown>;
  results: Record<string, unknown>;
  messages: unknown[];
  created_by: string;
  created_at: string;
  updated_at: string;
}

const ACTIONS_DIR = join(SERVICE_DIR, "specs/links/connect/actions");
/** The action specifications of this repository, each with a fixed id. */
export const actionSpecifications = (): ActionSpecification[] =>
  readdirSync(ACTIONS_DIR)
    .sort()
    .map((file, index) => ({ ...(JSON.parse(readFileSync(join(ACTIONS_DIR, file), "utf8")) as Omit<ActionSpecification, "id">), id: `9d1c5e60-0000-4000-8000-00000000c00${index + 1}` }));

export const LINK_SPECIFICATION_ID = "5a872c9a-9a16-4a6d-a000-d0e7404a16aa";
export const SERVICE_SPECIFICATION_ID = "5a872c9a-9a16-4a6d-a000-d0e7404a16bb";
export const NRN = "organization=1:account=2:namespace=3:application=42";

export const linkOf = (id: string, name: string, changes: Partial<StoredLink> = {}): StoredLink => ({
  id, name, slug: name, status: "active", service_id: "svc-redis", specification_id: LINK_SPECIFICATION_ID, entity_nrn: NRN, dimensions: {}, attributes: {}, selectors: {}, ...changes,
});

export interface StandInOptions {
  links: StoredLink[];
  /** The service's attributes, secrets included; `secrets` names the ones a plain read masks. */
  service: { id: string; attributes: Record<string, unknown>; secrets?: string[]; specificationSlug?: string };
  applications?: Record<string, string>;
  /** The permissions the user holds, everywhere. */
  granted?: string[];
  /** Slugs whose actions an approval holds (`pending_create`) until `decide`; no rule announces them. */
  approvals?: string[];
  /** Hands the worker a document and answers its stdout; undefined: it could not be delivered. */
  deliver: (document: Record<string, unknown>) => Promise<string | undefined>;
  userId?: string;
  specifications?: ActionSpecification[];
  /** Sees every call before it is answered; a Response takes its place. */
  intercept?: (request: { method: string; path: string; body: unknown; worker: boolean }) => Response | undefined | void;
}

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}
const ajv = new Ajv({ strict: false });
const EXECUTION_INPUT_MAX_BYTES = 4_096;
const failedWith = (code: string): Record<string, unknown> => ({ error: { code } });

/** Objects deep, the rest replaced, as service-api merges a durable action's results. */
function merge(into: Record<string, unknown>, from: Record<string, unknown>): Record<string, unknown> {
  for (const [key, value] of Object.entries(from)) into[key] = record(value) && record(into[key]) ? merge(record(into[key])!, record(value)!) : structuredClone(value);
  return into;
}

export function createStandIn({ links, service, applications = { "42": "checkout-api" }, granted = ["service:link:read", "service:link:read-secrets", "service:link:write"], approvals = [], deliver, userId = "7", specifications = actionSpecifications(), intercept }: StandInOptions) {
  const actions = new Map<string, StoredAction>();
  const apiKey = `dev-key-${randomUUID()}`;
  const token = `dev-token-${randomUUID()}`;
  const grants = new Set(granted);
  const held = new Set(approvals);
  const background = new Set<Promise<unknown>>();
  const specOf = (id: unknown) => specifications.find((spec) => spec.id === id);
  const isReserved = (action: StoredAction) => action.status === "pending" && Date.parse(String(action.results.execution_expires_at)) > Date.now();
  const touch = (action: StoredAction) => {
    action.updated_at = new Date().toISOString();
    return Response.json(action);
  };
  const findLink = (id: string) => {
    const link = links.find((candidate) => candidate.id === id);
    if (!link) throw new HttpError(404, "FST_ERR_NOT_FOUND", "link not found");
    return link;
  };
  const findAction = (linkId: string, id: string) => {
    const action = actions.get(id);
    if (!action || action.link_id !== linkId) throw new HttpError(404, "FST_ERR_NOT_FOUND", "action not found");
    return action;
  };
  const documentOf = (action: StoredAction, spec: ActionSpecification, name: string, more: Record<string, unknown>) => {
    const link = findLink(action.link_id);
    return { notification: { id: action.id, action: name, type: action.type, entity_nrn: link.entity_nrn, created_by: action.created_by, specification: { id: spec.id, slug: spec.slug }, link: { id: link.id, entity_nrn: link.entity_nrn, specification: { id: LINK_SPECIFICATION_ID, slug: "connect" } }, service: { id: service.id }, ...more } };
  };
  const notify = (action: StoredAction, event: string) => {
    const sent = deliver(documentOf(action, specOf(action.specification_id)!, event, { name: action.name, slug: action.slug, status: action.status, parameters: action.parameters, results: action.results })).catch(() => undefined);
    background.add(sent);
    void sent.finally(() => background.delete(sent));
  };

  function create(linkId: string, body: Record<string, unknown>): Response {
    const link = findLink(linkId);
    const spec = specOf(body.specification_id);
    if (!spec) throw new HttpError(404, "FST_ERR_NOT_FOUND", "action specification not found");
    const parameters = record(body.parameters ?? {});
    if (!parameters || !ajv.validate(spec.parameters.schema, parameters)) throw new HttpError(400, "FST_ERR_VALIDATION", `body/parameters ${ajv.errorsText()}`);
    if (link.status !== "active") throw new HttpError(400, "FST_ERR_VALIDATION", "Only active links can execute custom actions");
    const now = new Date().toISOString();
    const action: StoredAction = { id: randomUUID(), name: spec.name, slug: spec.slug, status: held.has(spec.slug) ? "pending_create" : "pending", type: spec.type, specification_id: spec.id, link_id: link.id, parameters, results: {}, messages: [], created_by: userId, created_at: now, updated_at: now };
    actions.set(action.id, action);
    if (action.status === "pending" && !isSyncSpecification(spec)) notify(action, "service:action:create");
    return Response.json(action);
  }

  async function execute(linkId: string, actionId: string, body: Record<string, unknown>): Promise<Response> {
    const input = record(body.execution_input ?? {});
    if (!input || Buffer.byteLength(JSON.stringify(input)) > EXECUTION_INPUT_MAX_BYTES) throw new HttpError(400, "FST_ERR_VALIDATION", `body/execution_input must be an object of at most ${EXECUTION_INPUT_MAX_BYTES} bytes`);
    const action = findAction(linkId, actionId);
    const spec = specOf(action.specification_id)!;
    if (!isSyncSpecification(spec)) throw new HttpError(409, "ACTION_NOT_SYNC", "the action is not synchronous");
    if (action.status !== "pending") throw new HttpError(409, "ACTION_NOT_PENDING", `the action is ${action.status}`);
    if (isReserved(action)) throw new HttpError(409, "EXECUTION_IN_PROGRESS", "the action is being executed");
    const timeoutMs = syncTimeoutMs(spec);
    const reservation = { execution_input: input, execution_expires_at: new Date(Date.now() + timeoutMs).toISOString() };
    action.results = reservation;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answer = await Promise.race([
      deliver(documentOf(action, spec, "service:action:execute", { requested_by: userId, execution_expires_at: reservation.execution_expires_at })).catch(() => undefined),
      new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), timeoutMs))),
    ]);
    clearTimeout(timer);
    // Never claimed, and still this execution's: free to be executed again at once.
    if (action.status === "pending" && action.results === reservation) action.results = {};
    return Response.json({ ...action, results: answer === null ? failedWith("timeout") : answer === undefined ? failedWith("dispatch_error") : answered(answer, spec) });
  }

  /** The worker's answer as service-api reads it: a top-level `error` is a failure; the rest must satisfy the results schema. */
  function answered(stdout: string, spec: ActionSpecification): Record<string, unknown> {
    let answer: Record<string, unknown> | undefined;
    try {
      answer = record(JSON.parse(stdout));
    } catch {
      // Not JSON: an invalid output, below.
    }
    if (!answer) return failedWith("invalid_output");
    const { error, ...rest } = answer;
    const valid = ajv.validate(spec.results.schema, rest);
    if (error !== undefined) return valid ? { error, ...rest } : { error };
    return valid ? rest : failedWith("invalid_output");
  }

  function update(action: StoredAction, body: Record<string, unknown>): Response {
    const results = record(body.results) ?? {};
    if (isSyncSpecification(specOf(action.specification_id))) {
      const closing = (body.status === "success" || body.status === "failed") && action.status === "in_progress";
      if (!closing && !(body.status === "in_progress" && isReserved(action))) throw new HttpError(409, "INVALID_STATUS_TRANSITION", `the action is ${action.status}`);
      action.status = body.status as string;
      // The close leaves no result behind, nor what was asked.
      if (closing) action.results = results;
      return touch(action);
    }
    if (body.status !== undefined) action.status = String(body.status);
    merge(action.results, results);
    if (Array.isArray(body.messages)) action.messages.push(...body.messages);
    if (!ajv.validate(specOf(action.specification_id)!.results.schema, action.results)) throw new HttpError(400, "FST_ERR_VALIDATION", `body/results ${ajv.errorsText()}`);
    return touch(action);
  }

  const page = (results: unknown[]) => Response.json({ paging: { offset: 0, limit: 100 }, results });

  async function route(request: Request): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    const worker = request.headers.get("authorization") === `Bearer ${token}`;
    const body = request.method === "GET" ? undefined : ((await request.json().catch(() => undefined)) as unknown);
    const instead = intercept?.({ method: request.method, path: `${pathname}${new URL(request.url).search}`, body, worker });
    if (instead) return instead;
    const fields = record(body) ?? {};
    const [first, id, second, subId, third] = pathname.split("/").slice(1).map(decodeURIComponent) as Array<string | undefined>;
    const call = `${request.method} /${first}${id === undefined ? "" : "/:id"}${second ? `/${second}` : ""}${subId === undefined ? "" : "/:id"}${third ? `/${third}` : ""}`;
    switch (call) {
      case "POST /token":
        if (fields.apikey !== apiKey) throw new HttpError(401, "UNAUTHORIZED", "unknown API key");
        return Response.json({ access_token: token, expires_in: 3600 });
      case "GET /link":
        return page(links.filter((link) => link.service_id === searchParams.get("service_id")));
      case "GET /link/:id":
        return Response.json(findLink(id!));
      case "GET /application/:id":
        if (!applications[id!]) throw new HttpError(403, "FORBIDDEN", "the application is not accessible");
        return Response.json({ id: Number(id), name: applications[id!], slug: applications[id!], status: "active" });
      case "GET /link_specification/:id/action_specification":
        return page(id === LINK_SPECIFICATION_ID ? specifications : []);
      case "GET /service/:id": {
        const secrets = service.secrets ?? ["redis_auth", "explorer_auth", "explorer_delete_auth"];
        const shown = worker && searchParams.get("include_secret_attributes") === "true";
        return Response.json({ id, entity_nrn: NRN, linkable_to: [], specification_id: SERVICE_SPECIFICATION_ID, status: "active", attributes: Object.fromEntries(Object.entries(service.attributes).map(([name, value]) => [name, secrets.includes(name) && !shown ? null : value])) });
      }
      case "GET /service_specification/:id":
        return Response.json({ id, slug: service.specificationSlug ?? "redis-k8s" });
      case "GET /authz":
        return Response.json({ granted: grants.has(searchParams.get("action") ?? "") && searchParams.get("user_id") === userId });
      case "POST /link/:id/action":
        return create(id!, fields);
      case "GET /link/:id/action":
        return page([...actions.values()].filter((action) => action.link_id === id && ["status", "created_by", "specification_id"].every((field) => !searchParams.has(field) || action[field as "status"] === searchParams.get(field))).reverse());
      case "GET /approval/action":
        return page([]);
      case "GET /approval":
        // The approval of an action, by the action's own id.
        return page(actions.get(searchParams.get("entity_id") ?? "")?.status === "pending_create" ? [{ id: searchParams.get("entity_id"), status: "pending" }] : []);
      case "GET /link/:id/action/:id":
        // Its messages only when they are asked for.
        return Response.json({ ...findAction(id!, subId!), ...(searchParams.get("include_messages") === "true" ? {} : { messages: undefined }) });
      case "PATCH /link/:id/action/:id":
        if (!worker) throw new HttpError(401, "UNAUTHORIZED", "only the worker updates an action here");
        return update(findAction(id!, subId!), fields);
      case "POST /link/:id/action/:id/execute":
        return execute(id!, subId!, fields);
      default:
        throw new HttpError(404, "NOT_FOUND", `${request.method} ${pathname} is not one of this stand-in's calls`);
    }
  }

  return {
    apiKey,
    actions,
    grants,
    async fetch(request: Request): Promise<Response> {
      try {
        return await route(request);
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        return Response.json({ statusCode: error.status, code: error.code, message: error.message }, { status: error.status });
      }
    },
    /** What an approval does to an action it holds. */
    decide(actionId: string, approved: boolean): StoredAction {
      const action = actions.get(actionId);
      if (action?.status !== "pending_create") throw new Error("no approval holds that action");
      action.status = approved ? "pending" : "cancelled";
      if (approved && !isSyncSpecification(specOf(action.specification_id))) notify(action, "service:action:update");
      return action;
    },
    /** Until every notification sent so far was answered. */
    async settled(): Promise<void> {
      while (background.size) await Promise.all(background);
    },
  };
}
export type StandIn = ReturnType<typeof createStandIn>;
