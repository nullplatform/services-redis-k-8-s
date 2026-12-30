/**
 * The Cache browser's six link actions and what each one takes, as their specifications declare them
 * (redis-k8s/specs/links/connect/actions/*.json.tpl), and the types of what the reads answer.
 *
 * Five reads are synchronous actions (syncAction.ts). What they look for comes with the execute call, in
 * `execution_input` beside the reply key, and not in `parameters`: service-api keeps those in clear on the
 * action, and a pattern or a key's name can be a credential. `delete-key` is a durable action (delete.ts):
 * whoever approves it must see something, so it names the key by an encrypted reference and its masked name.
 */
export const READ_ACTIONS = ["cache-info", "scan-keys", "sample-keys", "read-key", "reveal-key"] as const;
export type ReadActionSlug = (typeof READ_ACTIONS)[number];
export const DELETE_ACTION = "delete-key";

export const isReadSlug = (slug: unknown): slug is ReadActionSlug => (READ_ACTIONS as readonly unknown[]).includes(slug);

/** A reply key: an X25519 public key (32 bytes) in base64url without padding (seal.ts). */
export const REPLY_KEY = /^[A-Za-z0-9_-]{43}$/;
export const ID = /^[A-Za-z0-9-]{1,64}$/;
export const record = (x: unknown): Record<string, unknown> | undefined => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : undefined);

/** A refusal the caller can act on; `status` follows HTTP semantics for the plugin's messages. */
export class CommandError extends Error {
  constructor(message: string, readonly status: number, readonly code = "BAD_REQUEST") {
    super(message);
    this.name = "CommandError";
  }
}

/** The types with a preview. A module's own type (`ReJSON-RL`) is listed as the engine names it, without one. */
export const KEY_TYPES = ["string", "hash", "list", "set", "zset", "stream"] as const;
export type KeyType = (typeof KEY_TYPES)[number];
export const isKeyType = (type: unknown): type is KeyType => (KEY_TYPES as readonly unknown[]).includes(type);

export const MATCH_MAX_BYTES = 1_024;
/** Each `*` multiplies the work of comparing a pattern with one name, in the engine and here. */
export const STARS_MAX = 20;
export const LIMIT_MAX = 100;
export const DEFAULT_LIMIT = 50;
/** A reference to the longest name that has one. */
export const KEY_REF = /^[A-Za-z0-9_-]{38,2768}$/;
/** Longer than any label of a name that has a reference: a binary byte is shown as 4 characters, and the mark is 10 (keyRef.ts). */
export const LABEL_MAX = 8_256;

export interface CacheInfoAnswer {
  engine: "redis" | "valkey";
  version: string | null;
  /** In every answer null is "not known", never zero. */
  used_memory: number | null;
  max_memory: number | null;
  /** In database 0, the only one the browser looks into. */
  keys: number;
  /** In the other databases (`SELECT 1`): counted and not shown. */
  other_keys: number | null;
  expires: number | null;
  eviction_policy: string | null;
  /** What this cache can say about a key. */
  can: { size: boolean; idle: boolean; frequency: boolean; encoding: boolean };
  /** False: connected with the application's own credential. */
  own_user: boolean;
  /** False: the engine counts what the browser reads as use of the key. */
  no_touch: boolean;
}

export interface KeySummary {
  key_ref: string | null;
  label: string;
  type: string;
  /** Seconds left; null when the key never expires. */
  ttl: number | null;
  sensitive: boolean;
  size: number | null;
  idle: number | null;
  /** Whether read-key can show something of it. */
  readable: boolean;
}

export interface ScanAnswer {
  keys: KeySummary[];
  /** "0" when the walk reached the end. */
  cursor: string;
  walked: number;
  /** Keys in database 0. */
  total: number;
  /** As in cache-info: with it null or over 0, no keys here is not an empty cache. */
  other_keys: number | null;
  stopped_by: "end" | "limit" | "walked" | "time";
}

/** `keys`: the largest that match. `bytes`: what every key walked holds, matching or not. */
export interface SampleAnswer extends ScanAnswer {
  bytes: number | null;
}

export type BinaryFormat = "gzip" | "zstd" | "java" | "binary";

/** A string, a field or an element. */
export interface Piece {
  /** Null when it is not shown: `format` says why, or it is too large to bring. Hexadecimal when `format` is set. */
  text: string | null;
  /** Its whole length. */
  bytes: number;
  /** Whether `text` is only its start (or one part of a string). */
  cut: boolean;
  format: BinaryFormat | null;
}

export type Value =
  | { type: "string"; piece: Piece }
  | { type: "hash"; fields: Array<{ name: Piece; value: Piece }> }
  | { type: "list"; first: number; items: Piece[] }
  | { type: "set"; members: Piece[] }
  | { type: "zset"; members: Array<{ member: Piece; score: string }> }
  | { type: "stream"; entries: Array<{ id: string; fields: Array<{ name: Piece; value: Piece }>; /** Fields of the entry left out. */ more: number }> };

export interface ReadAnswer {
  summary: KeySummary;
  encoding: string | null;
  /** OBJECT FREQ, only under an LFU eviction policy. */
  frequency: number | null;
  length: number | null;
  value: Value | null;
  /** How many parts of the value were masked. */
  masked: number;
  /** The `part` that brings what follows; null when there is nothing else to bring. */
  next: string | null;
  hidden: "sensitive" | "binary" | "type" | null;
}

export type ReadRequest =
  | { action: "cache-info" }
  | { action: "scan-keys"; match: string; type: KeyType | null; cursor: string; limit: number }
  | { action: "sample-keys"; match: string; type: KeyType | null; cursor: string }
  | { action: "read-key"; keyRef: string; part: string | null }
  | { action: "reveal-key"; keyRef: string; part: string | null; label: string };

/** The fields each action declares in `parameters`, and in `execution_input` beside `reply_key`. */
export const PARAMETERS: Record<ReadActionSlug | typeof DELETE_ACTION, string[]> = {
  "cache-info": [],
  "scan-keys": [],
  "sample-keys": [],
  "read-key": [],
  "reveal-key": ["key_label"],
  "delete-key": ["key_ref", "key_label", "type"],
};
export const EXECUTION_INPUT: Record<ReadActionSlug, string[]> = {
  "cache-info": [],
  "scan-keys": ["match", "type", "cursor", "limit"],
  "sample-keys": ["match", "type", "cursor"],
  "read-key": ["key_ref", "part"],
  "reveal-key": ["key_ref", "part"],
};

/** `BAD_EXECUTION_INPUT` belongs to one execution, and another can bring a good one; `BAD_REQUEST` is the action's own. No message quotes a value. */
type Refusal = "BAD_REQUEST" | "BAD_EXECUTION_INPUT";

function fieldsOf(raw: unknown, declared: string[], where: string, code: Refusal): Record<string, unknown> {
  const fields = raw === undefined || raw === null ? {} : record(raw);
  if (!fields) throw new CommandError(`${where} must be an object`, 400, code);
  if (Object.keys(fields).some((field) => !declared.includes(field))) throw new CommandError(`${where} takes only ${declared.join(", ") || "no field"}`, 400, code);
  return fields;
}

const keyRefOf = (value: unknown, code: Refusal): string => {
  if (typeof value !== "string" || !KEY_REF.test(value)) throw new CommandError("key_ref is required (as a listing gave it)", 400, code);
  return value;
};

const labelOf = (value: unknown): string => {
  if (typeof value !== "string" || !value || value.length > LABEL_MAX) throw new CommandError("key_label is required (as a listing gave it)", 400);
  return value;
};

/** A cursor is an unsigned 64-bit number, over what a JavaScript number holds: text, always. */
const cursorOf = (value: unknown): string => {
  if (value === undefined) return "0";
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,19})$/.test(value) || BigInt(value) > 0xffffffffffffffffn) throw new CommandError("cursor must be the one the last answer gave", 400, "BAD_EXECUTION_INPUT");
  return value;
};

/** What a read was asked, from the action's parameters and its execution's input. */
export function parseReadRequest(action: ReadActionSlug, rawParameters: unknown, rawInput: unknown): ReadRequest {
  const parameters = fieldsOf(rawParameters, PARAMETERS[action], "parameters", "BAD_REQUEST");
  const label = action === "reveal-key" ? labelOf(parameters.key_label) : "";
  const { reply_key: _replyKey, ...rest } = record(rawInput) ?? {};
  const input = fieldsOf(rest, EXECUTION_INPUT[action], "execution_input", "BAD_EXECUTION_INPUT");
  const refuse = (message: string) => new CommandError(message, 400, "BAD_EXECUTION_INPUT");
  switch (action) {
    case "cache-info":
      return { action };
    case "scan-keys":
    case "sample-keys": {
      const { match = "*", type = null, limit = DEFAULT_LIMIT } = input;
      if (typeof match !== "string" || !match || Buffer.byteLength(match) > MATCH_MAX_BYTES) throw refuse(`match must be a pattern of up to ${MATCH_MAX_BYTES} bytes`);
      if (match.split("*").length > STARS_MAX + 1) throw refuse(`match may have at most ${STARS_MAX} *`);
      if (type !== null && !isKeyType(type)) throw refuse(`type must be one of ${KEY_TYPES.join(", ")}`);
      const search = { match, type, cursor: cursorOf(input.cursor) };
      if (action === "sample-keys") return { action, ...search };
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > LIMIT_MAX) throw refuse(`limit must be a whole number between 1 and ${LIMIT_MAX}`);
      return { action, ...search, limit };
    }
    case "read-key":
    case "reveal-key": {
      const { part = null } = input;
      if (part !== null && (typeof part !== "string" || !/^\d{1,20}([.-]\d{1,20})?$/.test(part))) throw refuse("part must be the one the last answer gave");
      const key = { keyRef: keyRefOf(input.key_ref, "BAD_EXECUTION_INPUT"), part };
      return action === "read-key" ? { action, ...key } : { action, ...key, label };
    }
  }
}

export interface DeleteRequest {
  keyRef: string;
  label: string;
  type: string;
}

export function parseDeleteRequest(raw: unknown): DeleteRequest {
  const parameters = fieldsOf(raw, PARAMETERS[DELETE_ACTION], "parameters", "BAD_REQUEST");
  const { type } = parameters;
  if (typeof type !== "string" || !type || type.length > 64) throw new CommandError("type is required (as a listing gave it)", 400);
  return { keyRef: keyRefOf(parameters.key_ref, "BAD_REQUEST"), label: labelOf(parameters.key_label), type };
}

/** The most `timeout_ms` service-api accepts on a sync specification: the limit of one synchronous call. */
export const SYNC_TIMEOUT_MAX_MS = 22_000;
/** How long service-api waits for the answer when a sync specification names no `timeout_ms`. */
export const SYNC_TIMEOUT_DEFAULT_MS = 15_000;

type Annotated = { annotations?: unknown } | undefined;
const annotationsOf = (specification: Annotated) => record(specification?.annotations) ?? {};

/** Whether an action specification declares `annotations.execution: "sync"`: its actions run only through the execute call, never from a notification. */
export const isSyncSpecification = (specification: Annotated): boolean => annotationsOf(specification).execution === "sync";

/** Whether it is one the execute route answers (syncAction.ts): sync, and its result not persisted. */
export const isSyncReadSpecification = (specification: Annotated): boolean => isSyncSpecification(specification) && annotationsOf(specification).persist_result === false;

/** How long service-api waits for a sync action's answer: its `annotations.timeout_ms`, never more than the most it accepts, or service-api's default. */
export function syncTimeoutMs(specification: Annotated): number {
  const value = annotationsOf(specification).timeout_ms;
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? Math.min(value, SYNC_TIMEOUT_MAX_MS) : SYNC_TIMEOUT_DEFAULT_MS;
}
