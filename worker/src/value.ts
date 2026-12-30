/**
 * Reads one key: what it is, and one part of its value.
 *
 * A string comes whole up to 64 KB, a collection 50 elements at a time and each element's first 4 KB. The
 * cache's memory says how large the elements are, so that fewer are asked for when they are large; the limit
 * on received bytes (cache.ts) covers the rest. What a person may not see is masked or left out here, so it
 * never leaves the worker; bytes that are not text cannot be masked, so only their format and size are told.
 * A reveal gets the value as it is.
 */
import type { Argument, CacheSession } from "./cache";
import { CacheError } from "./errors";
import { type Beside, MASK, besideOf, hidesBeside, isMeasure, isNameless, isSecretField, isShortNumber, maskName, maskText } from "./masking";
import { type BinaryFormat, CommandError, type KeySummary, type KeyType, type Piece, type ReadAnswer, type Value, isKeyType } from "./protocol";

export const STRING_BYTES = 64 * 1024;
export const ELEMENTS = 50;
export const ELEMENT_BYTES = 4 * 1024;
/** A revealed value that is not text: its first bytes, in hexadecimal. */
export const HEX_BYTES = 4 * 1024;
const ELEMENT_HEX_BYTES = 256;
/** A hash field larger than this is not asked for: HMGET has no way to bring only its start. */
export const FIELD_BYTES = 32 * 1024;
/** What the elements of one part may take from the engine, by its own account of the key's memory. */
const PART_BYTES = 1024 * 1024;
/** What they may take in the answer: well under the 512 KB it is sealed in. */
const ANSWER_BYTES = 400 * 1024;
const STREAM_FIELDS = 50;
/** In one step of a walk, for a hash of 50 fields or fewer: all of them, whatever its form in memory. */
const WHOLE_HASH = 1000;

const asText = (reply: unknown): string => (Buffer.isBuffer(reply) ? reply.toString("latin1") : String(reply));
const isRefused = (reply: unknown): boolean => reply instanceof CacheError;
/** A number, or null when the engine did not give one. */
export const numberOf = (reply: unknown): number | null => (typeof reply === "number" ? reply : null);

/** What the engine tells of a key besides its name. Null: the key is not there any more. */
export async function describeKeys(session: CacheSession, names: Buffer[]): Promise<Array<Pick<KeySummary, "type" | "ttl" | "size" | "idle"> | null>> {
  const replies = await session.callAll(names.flatMap((name) => [["TYPE", name], ["PTTL", name], ["MEMORY USAGE", name], ["OBJECT IDLETIME", name]] satisfies Array<[string, Buffer]>));
  return names.map((_name, index) => {
    const [type, ttl, size, idle] = replies.slice(index * 4, index * 4 + 4);
    // Every cache answers these two: without them there is nothing to say of any key.
    if (isRefused(type)) throw type;
    if (isRefused(ttl)) throw ttl;
    if (asText(type) === "none" || ttl === -2) return null;
    return { type: asText(type), ttl: (ttl as number) < 0 ? null : Math.ceil((ttl as number) / 1000), size: numberOf(size), idle: numberOf(idle) };
  });
}

const FORMATS: Array<[BinaryFormat, number[]]> = [["gzip", [0x1f, 0x8b]], ["zstd", [0x28, 0xb5, 0x2f, 0xfd]], ["java", [0xac, 0xed, 0x00, 0x05]]];

/** The bytes as text, without a last character that was cut in half; null when they are not text. */
export function decode(bytes: Buffer, cut: boolean): { text: string; used: number } | null {
  let end = bytes.length;
  if (cut) {
    // A character is 4 bytes at most: back to where the last one starts, and out if it is not whole.
    for (let back = 1; back <= Math.min(4, bytes.length); back += 1) {
      const byte = bytes[bytes.length - back]!;
      if ((byte & 0xc0) === 0x80) continue;
      const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
      if (length > back) end = bytes.length - back;
      break;
    }
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, end));
    // eslint-disable-next-line no-control-regex
    return /[\u0000-\u0008\u000e-\u001a\u001c-\u001f]/.test(text) ? null : { text, used: end };
  } catch {
    return null;
  }
}

const formatOf = (bytes: Buffer): BinaryFormat => FORMATS.find(([, magic]) => magic.every((byte, index) => bytes[index] === byte))?.[0] ?? "binary";

/** Counts what it masks; a reveal masks nothing. */
class Pieces {
  masked = 0;
  /** `counts`: the key's name says that it holds a figure, so a few digits alone are not taken for a code. */
  constructor(private readonly reveal: boolean, private readonly counts = false) {}

  /** `bytes`: what was read, from the start of something `length` long. */
  of(bytes: Buffer, { length = bytes.length, max = ELEMENT_BYTES, hex = ELEMENT_HEX_BYTES, secret = false, name = false, alone = !this.counts } = {}): Piece {
    const shown = bytes.subarray(0, max);
    const cut = shown.length < length;
    const decoded = decode(shown, cut);
    if (!decoded) return { text: this.reveal ? shown.subarray(0, hex).toString("hex") : null, bytes: length, cut: this.reveal && length > hex, format: formatOf(bytes) };
    if (this.reveal) return { text: decoded.text, bytes: length, cut, format: null };
    if (secret && decoded.text && !/^(true|false)$/.test(decoded.text)) {
      this.masked += 1;
      return { text: MASK, bytes: length, cut: false, format: null };
    }
    const { value, masked } = name ? maskName(decoded.text) : maskText(decoded.text, cut, alone);
    this.masked += masked;
    return { text: value, bytes: length, cut, format: null };
  }

  /** `beside`: what another value of the record says of this one. */
  pair(name: Buffer, value: Buffer, beside: Beside = null): { name: Piece; value: Piece } {
    const field = name.toString("utf8");
    return { name: this.of(name, { name: true }), value: this.of(value, { secret: isSecretField(field) || hidesBeside(beside, field, value.toString("utf8")), alone: isNameless(field) }) };
  }

  /** A sorted set's score, which can be a phone or an id as well as a rank. */
  score(score: string): string {
    if (this.reveal || /^-?(?:inf|nan)$/i.test(score) || isShortNumber(score)) return score;
    this.masked += 1;
    return MASK;
  }
}

/** `name = smtp_password, value = ...`: what the values of a record say of one another. */
const besideIn = (values: Buffer[]): Beside => besideOf(values.map((value) => value.toString("utf8")));

/** As many of the elements as fit in one answer, never none: where the next part starts counts from here. */
function fitting<T>(elements: T[]): T[] {
  let bytes = 0;
  const taken = elements.findIndex((element, index) => (bytes += Buffer.byteLength(JSON.stringify(element))) > ANSWER_BYTES && index > 0);
  return taken === -1 ? elements : elements.slice(0, taken);
}

interface Part {
  value: Value;
  next: string | null;
  hidden?: "binary";
}

/** The part does not fit the type: it came from what the key held before. */
const changed = () => new CacheError("the key holds another type now", 409, "KEY_CHANGED");
const indexOf = (part: string | null): number => {
  if (part === null) return 0;
  const index = Number(part);
  if (!Number.isSafeInteger(index)) throw changed();
  return index;
};
const buffers = (reply: unknown): Buffer[] => reply as Buffer[];
const pairs = <T>(flat: T[]): Array<[T, T]> => Array.from({ length: Math.floor(flat.length / 2) }, (_, index) => [flat[index * 2]!, flat[index * 2 + 1]!]);

async function readString(session: CacheSession, name: Buffer, part: string | null, length: number, reveal: boolean, pieces: Pieces): Promise<Part> {
  // Only a reveal goes past the start: a secret that begins in one part and ends in the next would not be masked.
  if (part !== null && !reveal) throw new CommandError("only a reveal reads more of a string", 400, "BAD_EXECUTION_INPUT");
  const from = indexOf(part);
  const bytes = (await session.call("GETRANGE", name, from, from + STRING_BYTES - 1)) as Buffer;
  const piece = pieces.of(bytes, { length: Math.max(length - from, bytes.length), max: STRING_BYTES, hex: HEX_BYTES });
  const value: Value = { type: "string", piece: { ...piece, bytes: length } };
  if (piece.format) return { value, next: null, ...(reveal ? {} : { hidden: "binary" as const }) };
  const end = from + (decode(bytes, piece.cut)?.used ?? bytes.length);
  return { value, next: reveal && end < length ? String(end) : null };
}

/**
 * Hashes and sets are walked with a cursor. A small one answers whole whatever COUNT says, so a part is
 * `<cursor>.<how many of its answer were already given>`.
 */
async function walk(session: CacheSession, command: "HSCAN" | "SSCAN", name: Buffer, part: string | null, count: number, options: Argument[] = [], width = 1) {
  let [cursor, skip] = (part ?? "0.0").split(".") as [string, string];
  if (skip === undefined) throw changed();
  for (;;) {
    const [next, reply] = (await session.call(command, name, cursor, "COUNT", count, ...options)) as [Buffer, Buffer[]];
    const elements = Array.from({ length: Math.floor(reply.length / width) }, (_, index) => reply.slice(index * width, (index + 1) * width));
    const after = indexOf(skip);
    const taken = elements.slice(after, after + ELEMENTS);
    // A step can come back empty before the end; the time an action has bounds how many do.
    if (taken.length || asText(next) === "0") {
      return {
        taken,
        nextAfter: (given: number) => (after + given < elements.length ? `${cursor}.${after + given}` : asText(next) === "0" ? null : `${asText(next)}.0`),
      };
    }
    [cursor, skip] = [asText(next), "0"];
  }
}

async function readHash(session: CacheSession, name: Buffer, part: string | null, count: number, length: number, pieces: Pieces): Promise<Part> {
  // A few fields are a record, where one can name the others; many are a table, where none does.
  const isRecord = length <= ELEMENTS;
  const step = isRecord && count === ELEMENTS ? WHOLE_HASH : count;
  // A record that comes in parts may have that one in another: nothing of it is shown then.
  const besideOne = (values: Buffer[]): Beside => (!isRecord ? null : part !== null || read.nextAfter(values.length) !== null ? "secret" : besideIn(values));
  let read: Awaited<ReturnType<typeof walk>>;
  let fields: Array<{ name: Piece; value: Piece }>;
  try {
    // Redis 7.4, Valkey 8: the names alone, and then only the values that are not large.
    read = await walk(session, "HSCAN", name, part, step, ["NOVALUES"]);
    const names = read.taken.map(([field]) => field!);
    const lengths = (await session.callAll(names.map((field) => ["HSTRLEN", name, field]))).map((reply) => {
      if (isRefused(reply)) throw reply;
      return reply as number;
    });
    const small = names.filter((_field, index) => lengths[index]! <= FIELD_BYTES);
    const values = small.length ? (await session.call("HMGET", name, ...small)) as Array<Buffer | null> : [];
    const valueOf = new Map(small.map((field, index) => [field, values[index]]));
    const beside = besideOne(names.map((field) => valueOf.get(field) ?? Buffer.alloc(0)));
    fields = names.map((field, index) => {
      const value = valueOf.get(field);
      return value ? pieces.pair(field, value, beside) : { name: pieces.of(field, { name: true }), value: { text: null, bytes: lengths[index]!, cut: true, format: null } };
    });
  } catch (error) {
    // An older engine does not know NOVALUES.
    if (!(error instanceof CacheError) || error.code !== "CACHE_ERROR") throw error;
    read = await walk(session, "HSCAN", name, part, step, [], 2);
    const beside = besideOne(read.taken.map(([, value]) => value!));
    fields = read.taken.map(([field, value]) => pieces.pair(field!, value!, beside));
  }
  const given = fitting(fields);
  return { value: { type: "hash", fields: given }, next: read.nextAfter(given.length) };
}

async function readPart(session: CacheSession, type: KeyType, name: Buffer, part: string | null, length: number, size: number | null, reveal: boolean, pieces: Pieces): Promise<Part> {
  const each = size && length ? size / length : 0;
  const count = each ? Math.min(ELEMENTS, Math.max(1, Math.floor(PART_BYTES / each))) : ELEMENTS;
  const nextIndex = (index: number) => (index < length ? String(index) : null);
  switch (type) {
    case "string":
      return readString(session, name, part, length, reveal, pieces);
    case "hash":
      return readHash(session, name, part, count, length, pieces);
    case "set": {
      const { taken, nextAfter } = await walk(session, "SSCAN", name, part, count);
      const members = fitting(taken.map(([member]) => pieces.of(member!)));
      return { value: { type, members }, next: nextAfter(members.length) };
    }
    case "list": {
      const first = indexOf(part);
      const items = fitting(buffers(await session.call("LRANGE", name, first, first + count - 1)).map((item) => pieces.of(item)));
      return { value: { type, first, items }, next: items.length ? nextIndex(first + items.length) : null };
    }
    case "zset": {
      const first = indexOf(part);
      const reply = pairs(buffers(await session.call("ZRANGE", name, first, first + count - 1, "REV", "WITHSCORES")));
      const members = fitting(reply.map(([member, score]) => ({ member: pieces.of(member), score: pieces.score(asText(score)) })));
      return { value: { type, members }, next: members.length ? nextIndex(first + members.length) : null };
    }
    case "stream": {
      if (part !== null && !part.includes("-")) throw changed();
      const reply = (await session.call("XRANGE", name, part === null ? "-" : `(${part}`, "+", "COUNT", count)) as Array<[Buffer, Buffer[]]>;
      const entries = fitting(
        reply.map(([id, flat]) => {
          const all = pairs(flat);
          const beside = besideIn(all.map(([, value]) => value));
          return { id: asText(id), fields: all.slice(0, STREAM_FIELDS).map(([field, value]) => pieces.pair(field, value, beside)), more: Math.max(0, all.length - STREAM_FIELDS) };
        }),
      );
      const whole = reply.length < count && entries.length === reply.length;
      return { value: { type, entries }, next: whole ? null : entries.at(-1)!.id };
    }
  }
}

const LENGTH: Record<KeyType, string> = { string: "STRLEN", hash: "HLEN", list: "LLEN", set: "SCARD", zset: "ZCARD", stream: "XLEN" };

export interface ReadKey {
  name: Buffer;
  /** The part of the value to read; null for the first. */
  part: string | null;
  reveal: boolean;
  /** What is known of the key by its name alone. */
  known: Pick<KeySummary, "key_ref" | "label" | "sensitive">;
}

export async function readKey(session: CacheSession, { name, part, reveal, known }: ReadKey): Promise<ReadAnswer> {
  const [found] = await describeKeys(session, [name]);
  if (!found) throw new CacheError("the key is not in the cache any more: it expired, was evicted or was deleted", 404, "KEY_NOT_FOUND");
  const { type } = found;
  const [encoding, frequency] = await session.callAll([["OBJECT ENCODING", name], ["OBJECT FREQ", name]]);
  const answer: ReadAnswer = {
    summary: { ...known, ...found, readable: isKeyType(type) },
    encoding: Buffer.isBuffer(encoding) ? asText(encoding) : null,
    frequency: numberOf(frequency),
    length: null,
    value: null,
    masked: 0,
    next: null,
    hidden: null,
  };
  if (!isKeyType(type)) return { ...answer, hidden: "type" };
  const length = (await session.call(LENGTH[type], name)) as number;
  if (known.sensitive && !reveal) return { ...answer, length, hidden: "sensitive" };
  const pieces = new Pieces(reveal, isMeasure(name.toString("utf8")));
  const { value, next, hidden = null } = await readPart(session, type, name, part, length, found.size, reveal, pieces);
  return { ...answer, length, value, next, hidden, masked: pieces.masked };
}
