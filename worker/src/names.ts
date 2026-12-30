/**
 * A key's name: how it may be shown, and which searches may find it.
 *
 * In a session or a token key the name often holds the credential itself, so only the first characters of that
 * part are shown, and none of a short one: of a code, two are a good part. Searching is a way to guess what is not:
 * `session:3f*` answering something says the id starts with 3f. So a hidden part is matched only whole, by a `*` that
 * takes all of it or by its exact text, and a key left out for that reason is not counted anywhere in an answer.
 */
import { KEY_NAME_MAX_BYTES } from './keyRef';
import { OTHER_CODES, isCredentialName, isShort } from './masking';

/** What gives a credential or a person away in any name. The value of such a key stays masked whole, as a session's. */
const TELLING: Array<[RegExp, string]> = [
  // The credentials of a connection string: `postgres://user:password@host`.
  [/(?<=\b[a-z][a-z\d+.-]*:\/\/)[^\s/@:"]*:[^\s/@"]+(?=@)/gi, '[masked]'],
  [/\beyJ[\w-]{5,1024}\.[\w-]+(?:\.[\w-]*)?/g, '[masked token]'],
  [/(?<![\w.%+-])[\w.%+-]+@[a-z\d-]+(?:\.[a-z\d-]+)+/gi, '[masked email]'],
];
/** Between two parts of a name. */
const PART = /[^:/.|]+/g;
const PIECE = /[^_-]+/g;
/** What a name may say after `session:` and not be the id itself. */
const STRUCTURE = new Set('active all api app attempts by client clients count counts data email expirations expires id ids index info link links list lock locks meta pending phone requests sent set sets sms user users web'.split(' '));

export interface KeyName {
  /** As it may be shown. */
  label: string;
  sensitive: boolean;
  /** The name in bytes (as latin1 characters), its hidden parts apart. */
  parts: Array<{ text: string; hidden: boolean }>;
}

/** `country-code:AR`. */
const NOT_A_CODE = new Set(OTHER_CODES.split(' '));

/** What a name says before a short token that signs nobody in by its name alone: `link:Xy7kQ2`. */
const HOLDERS = new Set('link links url short shortlink share ticket challenge nonce grant'.split(' '));

const LABEL_CUT = 200;
/** A hidden part this long shows its first characters. */
const LONG = 12;
const FIRST = 4;
/** A character that is not seen, changes the text around it, or looks like the common space. */
const UNSEEN = /(?! )[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}]/u;
/** One that looks like another written in one piece or in two: an accent on its own, the Kelvin sign. */
const isTwin = (char: string, composed: boolean): boolean => char.normalize('NFC') !== char || (!composed && /\p{M}/u.test(char));

const escapeBytes = (bytes: string): string => Array.from(bytes, (byte) => `\\x${byte.charCodeAt(0).toString(16).padStart(2, '0')}`).join('');

/** The name in units: what each one shows, and its bytes. A character of UTF-8 text; a byte (as redis-cli writes it) of anything else. */
function unitsOf(name: Buffer): Array<{ shown: string; bytes: string }> {
  const text = name.toString('utf8');
  if (Buffer.from(text, 'utf8').equals(name)) {
    const composed = text.normalize('NFC') === text;
    const chars = Array.from(text);
    // A page draws several spaces as one, and none at the ends.
    const isLostSpace = (index: number) => chars[index] === ' ' && (index === 0 || index === chars.length - 1 || chars[index - 1] === ' ');
    return chars.map((char, index) => {
      const bytes = Buffer.from(char, 'utf8').toString('latin1');
      return { shown: UNSEEN.test(char) || isLostSpace(index) || isTwin(char, composed) ? escapeBytes(bytes) : char, bytes };
    });
  }
  return Array.from(name.toString('latin1'), (bytes) => ({ shown: /[\x20-\x7e]/.test(bytes) ? bytes : escapeBytes(bytes), bytes }));
}

const ADDRESS = /(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])/g;

/** Letters, or a number, between `_` and `-`: `order_items_2026`, and not a hash or a UUID. */
const isWords = (part: string): boolean => (part.match(PIECE) ?? []).every((piece) => /^(?:\p{L}{1,24}|\d+)$/u.test(piece));

/** `newCheckoutFlow`, `HTTPServerError`: long letters as words are written. */
const CASED = /^\p{Ll}*(?:\p{Lu}\p{Ll}{2,}|(?:As|At|By|Db|Id|In|Is|Of|On|Or|To|Up)(?!\p{Ll})|\p{Lu}{2,}(?=\p{Lu}\p{Ll}|$))*$/u;
/** A piece of a name of 10 characters or more that mixes letters and digits, or upper and lower case, as a token does. */
const isMixed = (piece: string): boolean => piece.length >= 10 && !/^\d+$/.test(piece) && (/\d/.test(piece) || (/\p{Lu}/u.test(piece) && !CASED.test(piece)));
/** The same with `_` and `-` among its characters: `Xy7-kQ2_mN9p`, and not `new-checkout-v2`. */
const isToken = (part: string): boolean => {
  // `\xff` stands for one byte.
  const bare = part.replace(/\\x[\da-f]{2}/g, '');
  const pieces = bare.match(PIECE) ?? [];
  return pieces.some(isMixed) || (bare.length >= 10 && pieces.filter((piece) => /\d\p{L}|\p{Ll}\p{Lu}+\d/u.test(piece) && !/^\d+[a-z]{1,2}$/.test(piece)).length > 1);
};

/** A shorter one with upper case, lower case and digits in no order words have: `Xy7kQ2`, and not `iPhone15` nor `SKU10401`. */
const isShortToken = (piece: string): boolean => piece.length >= 6 && /\p{Ll}/u.test(piece) && /\p{Lu}/u.test(piece) && /\d/.test(piece) && !CASED.test(piece.replace(/^v\d+|\d+$/g, ''));
/** After a name that holds one, any mix of letters and digits, or of upper and lower case, and capitals: not `v2`. */
const isHeld = (piece: string): boolean => piece.length >= 4 && (/^\p{Lu}+$/u.test(piece) || (/\d/.test(piece) && /\p{L}/u.test(piece)) || !CASED.test(piece.replace(/\d+$/, '')));

/**
 * Where a name that names no credential holds something that could be one, or a person's: an address (of mail or of a
 * connection), more digits than an id has, or a part that is not words. That is a hash more often than a token, and nothing says which.
 */
function unknownIn(text: string): Array<[number, number]> {
  const found = Array.from(text.matchAll(ADDRESS), (match): [number, number] => [match.index, match.index + match[0].length]);
  let held = false;
  for (const { 0: part, index } of text.matchAll(PART)) {
    const pieces = part.replace(/\\x[\da-f]{2}/g, '').match(PIECE) ?? [];
    if (/.@./.test(part) || !isShort(part) || (part.length >= 16 && !isWords(part)) || isToken(part) || pieces.some(isShortToken) || (held && pieces.some(isHeld))) found.push([index, index + part.length]);
    held ||= pieces.some((piece) => HOLDERS.has(piece.toLowerCase()));
  }
  return found;
}

/**
 * Where a name that names a credential holds its id: every part after the word that says it, whatever the part looks like,
 * and before it what has digits. The words that say what the key is stay. Null when the name says nothing of the kind.
 */
function idsIn(text: string): Array<[number, number]> | null {
  const found: Array<[number, number]> = [];
  let credential = false;
  let before = '';
  for (const { 0: part, index } of text.matchAll(PART)) {
    let from: number | undefined;
    let beside = '';
    for (const { 0: piece, index: at } of part.matchAll(PIECE)) {
      // `api` and `key` say it together. A word that says it alone is not joined to what follows: that is the id.
      const isOther = /^codes?$/i.test(piece) && NOT_A_CODE.has(beside);
      const says = !isOther && (isCredentialName(piece) || (before !== '' && isCredentialName(before + piece)));
      const isWord = /^\p{L}{0,20}(?:2(?:fa|step|factor))?\p{L}{0,20}$/iu.test(piece);
      if (from === undefined && !(says && isWord) && (credential ? !STRUCTURE.has(piece.toLowerCase()) : piece.length >= 16 || (piece.length >= 4 && /\d/.test(piece)))) from = index + at;
      credential ||= says;
      before = says || isOther ? '' : piece;
      beside = piece.toLowerCase();
    }
    if (from !== undefined) found.push([from, index + part.length]);
  }
  return credential ? found : null;
}

export function keyNameOf(name: Buffer): KeyName {
  // Too long to be opened: only listed, by its start, and found only by a `*` that takes all of it.
  const whole = name.length <= KEY_NAME_MAX_BYTES;
  const units = unitsOf(whole ? name : name.subarray(0, KEY_NAME_MAX_BYTES));
  const text = units.map(({ shown }) => shown).join('');
  const ids = idsIn(whole ? text : name.toString('latin1'));
  let sensitive = ids !== null;

  const hidden: Array<{ start: number; end: number; label: string | null }> = [];
  const hide = (start: number, end: number, label: string | null) => {
    const touching = hidden.filter((other) => other.start < end && start < other.end);
    for (const other of touching) hidden.splice(hidden.indexOf(other), 1);
    // Two that touch are one, shown as an id.
    if (touching.length) hidden.push({ start: Math.min(start, ...touching.map((other) => other.start)), end: Math.max(end, ...touching.map((other) => other.end)), label: null });
    else hidden.push({ start, end, label });
  };
  for (const [pattern, label] of TELLING) {
    for (const match of text.matchAll(pattern)) {
      if (!match[0]) continue;
      hide(match.index, match.index + match[0].length, label);
      sensitive = true;
    }
  }
  const covered = (start: number, end: number) => hidden.some((other) => other.start <= start && end <= other.end);
  for (const [start, end] of ids ?? unknownIn(text)) if (start < text.length && !covered(start, end)) hide(start, end, null);
  hidden.sort((a, b) => a.start - b.start);

  let label = '';
  let from = 0;
  for (const { start, end, label: replacement } of hidden) {
    label += text.slice(from, start) + (replacement ?? `${end - start >= LONG ? text.slice(start, start + FIRST) : ''}••••`);
    from = end;
  }
  label += text.slice(from);
  if (!whole) return { label: `${Array.from(label).slice(0, LABEL_CUT).join('')}…`, sensitive, parts: [{ text: name.toString('latin1'), hidden: true }] };

  const parts: KeyName['parts'] = [];
  let position = 0;
  let next = 0;
  for (const { shown, bytes } of units) {
    while (next < hidden.length && hidden[next]!.end <= position) next += 1;
    const isHidden = next < hidden.length && hidden[next]!.start < position + shown.length;
    const last = parts.at(-1);
    // Two hidden parts side by side are matched as one: stricter, never looser.
    if (last && last.hidden === isHidden) last.text += bytes;
    else parts.push({ text: bytes, hidden: isHidden });
    position += shown.length;
  }
  return { label, sensitive, parts };
}

type Element = { kind: 'star' } | { kind: 'any' } | { kind: 'literal'; char: string } | { kind: 'class'; not: boolean; ranges: Array<[string, string]> };

/** A `MATCH` pattern as the engine reads it (`stringmatchlen`), in bytes. */
function parsePattern(pattern: string): Element[] {
  const text = Buffer.from(pattern, 'utf8').toString('latin1');
  const elements: Element[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === '*') {
      if (elements.at(-1)?.kind !== 'star') elements.push({ kind: 'star' });
    } else if (char === '?') elements.push({ kind: 'any' });
    else if (char === '\\' && index + 1 < text.length) elements.push({ kind: 'literal', char: text[(index += 1)]! });
    else if (char === '[') {
      index += 1;
      const not = text[index] === '^';
      if (not) index += 1;
      const ranges: Array<[string, string]> = [];
      for (; index < text.length && text[index] !== ']'; index += 1) {
        if (text[index] === '\\' && index + 1 < text.length) {
          index += 1;
          ranges.push([text[index]!, text[index]!]);
        } else if (text[index + 1] === '-' && index + 2 < text.length) {
          const [a, b] = [text[index]!, text[index + 2]!];
          ranges.push(a <= b ? [a, b] : [b, a]);
          index += 2;
        } else ranges.push([text[index]!, text[index]!]);
      }
      elements.push({ kind: 'class', not, ranges });
    } else elements.push({ kind: 'literal', char });
  }
  return elements;
}

const accepts = (element: Element, char: string): boolean =>
  element.kind === 'any' || (element.kind === 'literal' && element.char === char) || (element.kind === 'class' && element.ranges.some(([from, to]) => from <= char && char <= to) !== element.not);

/** Whether a search may find a name: the engine's own match, with each hidden part taken whole or not at all. */
export function createMatcher(pattern: string): (name: KeyName) => boolean {
  const elements = parsePattern(pattern);
  /** Position `at` of the pattern was reached; past a star is reached too, since it may take nothing. */
  const reach = (reached: Uint8Array, at: number) => {
    reached[at] = 1;
    if (elements[at]?.kind === 'star') reached[at + 1] = 1;
  };
  const isRun = (at: number, text: string) => {
    if (at + text.length > elements.length) return false;
    for (let index = 0; index < text.length; index += 1) {
      const element = elements[at + index]!;
      if (element.kind !== 'literal' || element.char !== text[index]) return false;
    }
    return true;
  };
  return ({ parts }) => {
    let reached = new Uint8Array(elements.length + 2);
    reach(reached, 0);
    const step = (advance: (at: number) => number | null) => {
      const next = new Uint8Array(elements.length + 2);
      for (let at = 0; at < elements.length; at += 1) {
        if (!reached[at]) continue;
        if (elements[at]!.kind === 'star') reach(next, at);
        else {
          const to = advance(at);
          if (to !== null) reach(next, to);
        }
      }
      reached = next;
    };
    for (const { text, hidden } of parts) {
      if (hidden) step((at) => (isRun(at, text) ? at + text.length : null));
      else for (const char of text) step((at) => (accepts(elements[at]!, char) ? at + 1 : null));
    }
    return reached[elements.length] === 1;
  };
}
