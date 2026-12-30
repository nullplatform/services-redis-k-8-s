/**
 * What the worker shows of a value to someone who may read the link and not its secrets.
 *
 * The default is to mask. No list of formats holds every way to write a secret, so nothing here looks for
 * secrets by their shape: a piece of text is shown only when it is plainly harmless (words, short numbers,
 * dates, and what is made of them, as a path), and only if nothing around it is named like a secret. All else
 * is `[masked]`: a token, an address, an id, a hash, a format this file does not know, and the last piece of a text
 * that was cut, which could be the start of any of them. So is a value of 4 to 8 digits that stands alone, as a one-time
 * code does. What a value looks like stays: its fields, its types and its sizes. A reveal shows the rest.
 *
 * What still goes through is a secret made only of ordinary words, or of a few digits among other data, where nothing
 * says that it is one.
 *
 * The expressions run over up to 64 KB of whatever the cache holds: each one reads a run of characters once.
 */
export interface Masked<T> {
  value: T;
  /** How many parts were masked. */
  masked: number;
}

export const MASK = '[masked]';

/** In a name, however it is joined to other words (`accesstoken`, `user_password_hash`). */
const CREDENTIAL_STEMS = 'password passwd passphrase passcode secret token credential session cookie authoriz bearer apikey privatekey accesskey encryptionkey signingkey contrasen contraseñ senha';
/** Only as a word of their own (`sid`, not `inside`). */
const CREDENTIAL_WORDS = 'pwd pass auth oauth jwt otp sid csrf xsrf';
/** What a one-time code is called, or the short token of a link that signs someone in: as a word of its own. */
const CODE_WORDS = 'otp totp hotp otc ott mfa twofactor twostep multifactor pin code codigo código reset forgot recover recovery verif verify verification verificacion verificación confirm confirmation activate activation unlock invite invitation invitacion invitación convite magic magiclink onetime captcha';
/** The same as one word with others: `otpcode`, `smsotp`, `logincode`, `resetlink`. */
const CODE_JOINED = /^(?:t?otp|mfa)|(?:otp|mfa)$|^(?:auth|log(?:in|on)|sign(?:in|on|up)|sms|e?mail|phone|access|security|backup|device|pairing|unlock|reset|magic|onetime|(?:verif|invit|confirm|activat|recover)\p{L}*)(?:code|link|pin)s?$/u;
/** The same in several: `one-time`, `two_factor`, `login link`. */
const CODE_PHRASE = / (?:one time|(?:two|multi) (?:factor|step)|(?:log|sign) ?(?:in|on|up) link) /;
/** With its digit, which the words of a name leave out: `2fa`, `2faCode`, `user_2fa`; not the `2fa` inside a hash. */
const TWO_FACTOR = /(?<![a-z\d])[a-z]*2(?:fa|step|factor)[a-z]*(?![a-z\d])/;
/** The codes of a name that are not one: `country_code`, `statusCode`. */
export const OTHER_CODES = 'country currency language lang locale status error err exit http response promo zip postal product source';
/** What holds a code when it is what a field is called, or ends in: `sms`, `last_digits`; not `sms_sent`, nor in a sentence. */
const CODE_FIELD = / (?:sms|challenge|digit)(?: (?:value|text|body|answer|response))? $/;
/** Of the words above, the ones a value says of what is being done, and not of what is beside it: `reset`, `email verification`. */
const DOING_WORDS = new Set('reset forgot recover recovery verif verify verification verificacion verificación confirm confirmation activate activation unlock invite invitation invitacion invitación'.split(' '));
/** In a value, also what is personal, and words too common in the name of a key to say something of it there. */
const PERSONAL_STEMS = 'email cardnumber';
const PERSONAL_WORDS = 'mail phone mobile ssn iban cvv cvc key clave passport dni cpf cnpj cuit cuil';

const stems = (...lists: string[]) => new RegExp(lists.join(' ').split(' ').join('|'));
const FIELD_STEMS = stems(CREDENTIAL_STEMS, PERSONAL_STEMS);
const KEY_STEMS = stems(CREDENTIAL_STEMS);
const FIELD_WORDS = new Set(`${CREDENTIAL_WORDS} ${CODE_WORDS} ${PERSONAL_WORDS}`.split(' '));
const KEY_WORDS = new Set(`${CREDENTIAL_WORDS} ${CODE_WORDS} sess refresh`.split(' '));

const singular = (word: string): string => (word.length > 3 ? word.replace(/([^s])s$/, '$1') : word);
const OTHER_CODE = new RegExp(` (?:${OTHER_CODES.split(' ').map(singular).join('|')}) code(?= )`, 'g');

/** `customerEmail`, `api_key` and `x-api-key` as lowercase words, singular. */
function wordsOf(name: string): string[] {
  return name
    .replace(/([\p{Ll}\d])(\p{Lu})/gu, '$1 $2')
    // `OTPCode`, and not `JWTs`.
    .replace(/(\p{Lu})(\p{Lu}\p{Ll}{2})/gu, '$1 $2')
    .toLowerCase()
    .split(/[^\p{L}]+/u)
    .filter(Boolean)
    .map(singular);
}

const NAME_MAX = 64;

function says(text: string, inside: RegExp, words: ReadonlySet<string>): boolean {
  const isOne = (word: string) => words.has(word) || CODE_JOINED.test(word);
  // One word, as most parts of a key's name are.
  if (/^[a-z]{1,24}$/.test(text)) return inside.test(text) || isOne(text) || words.has(text.replace(/s$/, ''));
  if (TWO_FACTOR.test(text.toLowerCase())) return true;
  const isName = text.length <= NAME_MAX;
  // In a name only: in a sentence, `status code 1234` may be about any of the two.
  const found = isName && !/\s/.test(text) ? ` ${wordsOf(text).join(' ')} `.replace(OTHER_CODE, ' ').split(' ').filter(Boolean) : wordsOf(text);
  // Joined, so that `api_key`, `Api Key` and `apikey` are one; a long text is not a name.
  return inside.test(isName ? found.join('') : text.toLowerCase()) || found.some(isOne) || CODE_PHRASE.test(` ${found.join(' ')} `);
}

/** Whether a name, or any word of a text, says that what comes with it is a credential or personal data. */
export const isSensitiveField = (text: string): boolean => says(text, FIELD_STEMS, FIELD_WORDS);
/** The same of a key's name: credentials, one-time codes, and what stands for a signed-in person. */
export const isCredentialName = (text: string): boolean => says(text, KEY_STEMS, KEY_WORDS);
/** The same of a field's name, whose value may be a code sent to someone: `sms`. */
export const isSecretField = (field: string): boolean => isSensitiveField(field) || CODE_FIELD.test(` ${wordsOf(field).join(' ')} `);

/** What a value says of the ones beside it: that one is a secret, or only that a code may be among them. */
export type Beside = 'secret' | 'code' | null;
/** `{"name":"password","value":"..."}` names a secret; `{"type":"reset","city":"..."}` says what is being done. */
export function besideOf(values: Iterable<string>): Beside {
  let beside: Beside = null;
  for (const value of values) {
    if (value.length > NAME_MAX || !isCredentialName(value)) continue;
    const words = wordsOf(value);
    const isDoing = words.some((word) => DOING_WORDS.has(word));
    // `password reset`: the password is what is reset. `reset token` is a token.
    if (!isDoing || isCredentialName(words.filter((word) => !DOING_WORDS.has(word) && word !== 'password').join(' '))) return 'secret';
    beside = 'code';
  }
  return beside;
}

/** In a name, that its value is a figure: a count is not taken for a code. */
const MEASURES = new Set('amount attempt avg balance build cost count counter cursor duration hit ids interval length limit max metric offset point price qty quantity quota rank rate retrie retry revision score seq sequence size stat stock sum timeout total ttl version view visit visitor'.split(' '));
export const isMeasure = (name: string): boolean => wordsOf(name).some((word) => MEASURES.has(word));
/** The name of a field that says nothing of its value. */
export const isNameless = (field: string): boolean => /^(?:value|val|v|data|text|content|body|message|msg|number|result)$/i.test(field);

/** The fields that say how something stands, in capitals too. */
const isState = (field: string): boolean => /^(?:status|state|type|kind)$/i.test(field);
/** A word or a number as codes are given, `XKPQRT` or `K7QX`: shown among the fields of a record, and not of one that sends a code. */
const isGiven = (text: string): boolean => /^["']?(?=.*[\p{Lu}\d])[\p{Lu}\d]{4,12}["']?$/u.test(text.trim());
/** Whether what is in a field stays masked for what is beside it. */
export const hidesBeside = (beside: Beside, field: string, text: string): boolean =>
  beside === 'secret' || (beside === 'code' && (isNameless(field) || /^(?:payload|ref|reference|extra)$/i.test(field) || (!isMeasure(field) && !isState(field) && (isGiven(text) || isLoneCode(text)))));

/** `order`, `Order`, `ORDER`, `orderCreated`: letters as words are written, and not as an encoding leaves them. */
const WORD = /^(?:\p{Lu}{1,15}|\p{Lu}?[\p{Ll}\p{Lo}\p{M}]{1,15}(?:\p{Lu}\p{Ll}{2,14}){0,3})$/u;
/** `42`, `v2`, `10ms`, `512MB`, `2nd`. */
const COUNT = /^v?\d{1,13}(?:st|nd|rd|th|x|px|ms|[smhdkgb]|min|[kmgt]b|kg|cm|mm|km)?$/i;
const DATE = /(?<![\p{L}\p{N}])\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:[.,]\d{1,9})?)?(?:Z|[+-]\d\d:?\d\d)?)?(?![\p{L}\p{N}])/gu;
/** Digits with what cards, phones and documents put between them. */
const DIGITS = /\d(?:[ ().+-]{0,3}\d)*/g;
/** Ten digits are a phone's, and more a card's: only times and decimals are as long. */
const DECIMAL = /^\d{1,9}\.\d{1,17}$/;
/** Seconds since 1970, with a fraction or as milliseconds, from 2020 to 2031: a wider range has more phones than times. */
const isTime = (digits: string): boolean => {
  const seconds = Number(/^(\d{10})(?:\d{3}|\.\d{1,9})?$/.exec(digits)?.[1]);
  return seconds >= 1_577_836_800 && seconds < 1_956_528_000;
};
/** Symbols words are joined with, and those that only come before or after one: inside, they are a password's. */
const JOINTS = /[.,:;/_=&?'"|+¿¡…·•\p{Pd}\p{Ps}\p{Pe}\p{Pi}\p{Pf}<>-]+/u;
const EDGES = /^[!%*#$\\\p{Sc}\p{So}\ufe0f]+|[!%*#$\\\p{Sc}\p{So}\ufe0f]+$/gu;

const isPlain = (piece: string): boolean =>
  piece.split(JOINTS).every((part) => {
    if (part.length > NAME_MAX) return false;
    const bare = part.replace(EDGES, '');
    return !bare || WORD.test(bare) || COUNT.test(bare);
  });
/** Where someone connects from. */
const IP = /(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])/;
/** Whether a text has no more digits than an amount or an id: more can be a card, a phone or a document. */
export const isShort = (digits: string): boolean => (digits.replace(/\D/g, '').length <= 9 && !IP.test(digits)) || DECIMAL.test(digits) || isTime(digits);
/** The same of a number as JSON or the engine writes it: `4.1111111111111e+15` has the digits of what it stands for. */
export function isShortNumber(number: string): boolean {
  const [digits, exponent] = number.replace(/^-/, '').split(/e/i) as [string, string?];
  if (exponent === undefined) return isShort(digits);
  return exponent.startsWith('-') || digits.replace(/\D/g, '').length <= 9;
}

/**
 * Whether a value that nothing names could be a one-time code: 4 to 8 digits, also in two halves, quoted, as `G-482913`, or
 * with other numbers (`482913:3`). A count or an id is no different, so it is taken for one too.
 */
function isLoneCode(text: string): boolean {
  if (text.length > 100) return false;
  // As JSON and PHP write a text or a number.
  const bare = text.trim().replace(/^(?:s:\d+:|i:)?["']?/, '').replace(/["']?;?$/, '');
  if (/^[a-z]-\d{4,8}$/i.test(bare)) return true;
  return !/\p{L}/u.test(bare.replace(DATE, '')) && /(?<![\d.])(?:\d{4,8}|\d{3}[ -]\d{3})(?!\.?\d)/.test(bare.replace(DATE, ' '));
}

/** Private use characters, which no text of a cache is expected to hold; one that does is masked where it has them. */
const DATED = '\ue000';
const HIDDEN = '\ue001';
/** Where closeJson closed a string that was cut. */
const CUT = '\ue002';

/** Text that is not JSON. `cut`: only its start is here. */
function maskPlain(text: string, cut: boolean, alone: boolean): Masked<string> {
  if (!text.trim()) return { value: text, masked: 0 };
  // Next to a name like that, any word may be the secret, before it or after it and however far.
  if ((alone && isLoneCode(text)) || isSensitiveField(text) || /[\ue000-\ue002]/.test(text)) return { value: MASK, masked: 1 };
  const dates: string[] = [];
  // Digits that reach the cut may go on after it.
  const goesOn = (from: number, all: string) => cut && all.length - from <= 3 && /^[ ().+-]*$/.test(all.slice(from));
  const read = text
    .replace(DATE, (date) => (dates.push(date), DATED))
    .replace(DIGITS, (digits, at: number, all: string) => (isShort(digits) && !goesOn(at + digits.length, all) ? digits : HIDDEN));
  const pieces = read.split(/(\s+)/);
  const last = cut ? pieces.length - 1 : -1;
  let masked = 0;
  const shown = pieces.map((piece, index) => {
    // Every second one is the space between two.
    if (index % 2 || !piece) return piece;
    const whole = piece.replaceAll(DATED, () => dates.shift()!);
    if (index !== last && isPlain(piece.replaceAll(DATED, ''))) return whole;
    masked += 1;
    return MASK;
  });
  return { value: shown.join(''), masked };
}

/** The name of a field: shown when it is made of words, for what its value is; masked when it holds data itself. */
export function maskName(name: string): Masked<string> {
  // `2fa` is a word of the name, and not data in it.
  const words = name.replace(/2(?=fa|step|factor)/gi, '');
  const plain = name.length <= NAME_MAX && /^[$@]?[\p{L}\p{N}_. /:-]*$/u.test(name) && isShort(name)
    && words.split(/[$@_. /:-]+/).every((part) => !part || WORD.test(part.replace(/\d{1,6}$/, '')) || /^\d{1,9}$/.test(part))
    // `password` is a name; `token:abc` is a name and its value.
    && !(isSensitiveField(name) && /[\d/:]/.test(words));
  return plain ? { value: name, masked: 0 } : { value: MASK, masked: 1 };
}

/** A number JavaScript would round (an id over 2^53) stays as it was written. */
function parseJson(text: string): unknown {
  return JSON.parse(text, (_name, value: unknown, context?: { source?: string }) => (typeof value === 'number' && context?.source !== undefined && String(value) !== context.source ? rawJson(context.source) : value));
}
const { rawJSON: rawJson, isRawJSON: isRawJson } = JSON as unknown as { rawJSON(text: string): object; isRawJSON(value: unknown): boolean };

/**
 * JSON cut at any point, closed again: a long value arrives cut, and field by field is the only way to show the
 * fields of it that are harmless. Closed where it was cut, when that gives JSON (inside a string, which gets the mark
 * CUT, or after a bracket), and otherwise after the last comma or bracket: a number cut in two is not a number.
 */
export function closeJson(text: string): string[] {
  const open: string[] = [];
  let whole: { end: number; open: string[] } | undefined;
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (inString) {
      if (char === '\\') index += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === '{' || char === '[') {
      open.push(char === '{' ? '}' : ']');
      // Copying the stack at every level of something deeply nested would be quadratic.
      if (open.length < 100) whole = { end: index + 1, open: [...open] };
    } else if (char === '}' || char === ']') open.pop();
    else if (char === ',' && open.length < 100) whole = { end: index, open: [...open] };
  }
  const close = (start: string, brackets: string[]) => start + [...brackets].reverse().join('');
  const here = inString ? [close(`${text.replace(/(?<!\\)((?:\\\\)*)\\(?:u[\da-f]{0,3})?$/i, '$1')}${CUT}"`, open)] : /["}\]]\s*$/.test(text) ? [close(text, open)] : [];
  return [...here, ...(whole ? [close(text.slice(0, whole.end), whole.open)] : [])];
}

/**
 * A text as it may be shown: field by field when it is JSON, piece by piece otherwise. `cut`: only its start is here.
 * `alone`: it is all there is, and nothing says what.
 */
export function maskText(text: string, cut = false, alone = false): Masked<string> {
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    for (const json of cut ? closeJson(trimmed) : [trimmed]) {
      try {
        const { value, masked } = maskJson(parseJson(json), false, alone);
        // Always written again from what was looked at: the text may repeat a field, and only the last one was.
        return { value: JSON.stringify(value), masked };
      } catch {
        // Not JSON, or nested past what can be walked: read as text below.
      }
    }
  }
  return maskPlain(text, cut, alone);
}

const isNumber = (value: unknown): boolean => typeof value === 'number' || isRawJson(value);

/** `named`: a field above it says everything under it is sensitive. */
function maskJson(value: unknown, named: boolean, alone: boolean): Masked<unknown> {
  if (typeof value === 'string') {
    if (named && value) return { value: MASK, masked: 1 };
    return value.endsWith(CUT) ? maskText(value.slice(0, -1), true, alone) : maskText(value, false, alone);
  }
  if (isNumber(value)) {
    const digits = JSON.stringify(value);
    return named || !isShortNumber(digits) || (alone && isLoneCode(digits)) ? { value: MASK, masked: 1 } : { value, masked: 0 };
  }
  if (value === null || typeof value !== 'object') return { value, masked: 0 };
  let masked = 0;
  const take = (part: unknown, sensitive: boolean, nameless: boolean) => {
    const result = maskJson(part, sensitive, nameless);
    masked += result.masked;
    return result.value;
  };
  if (Array.isArray(value)) return { value: value.map((item) => take(item, named, alone && value.length === 1)), masked };
  const parts = Object.entries(value);
  const beside = besideOf(parts.flatMap(([, part]) => (typeof part === 'string' ? [part] : [])));
  const names = new Map<string, number>();
  const entries = parts.map(([name, part]) => {
    const inName = maskName(name);
    masked += inName.masked;
    // Two names that are masked stay two fields.
    const seen = (names.get(inName.value) ?? 0) + 1;
    names.set(inName.value, seen);
    const shown = seen > 1 ? `${inName.value} ${seen}` : inName.value;
    return [shown, take(part, named || isSecretField(name) || ((typeof part === 'string' || isNumber(part)) && hidesBeside(beside, name, typeof part === 'string' ? part : JSON.stringify(part))), isNameless(name))] as const;
  });
  return { value: Object.fromEntries(entries), masked };
}
