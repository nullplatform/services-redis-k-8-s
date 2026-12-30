import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import Ajv from "ajv";
import { actionSpecifications } from "../dev/nullplatform";
import { configuredResolver } from "../src/connection";
import { cacheErrorOf, describeError, logText } from "../src/errors";
import { KEY_NAME_MAX_BYTES, createKeyRefs } from "../src/keyRef";
import { isMeasure, isSensitiveField, isShortNumber, maskName, maskText } from "../src/masking";
import { createMatcher, keyNameOf } from "../src/names";
import type { ResolverPlatform } from "../src/connection";
import { DELETE_ACTION, EXECUTION_INPUT, KEY_REF, LABEL_MAX, PARAMETERS, READ_ACTIONS, isSyncReadSpecification, isSyncSpecification, parseDeleteRequest, parseReadRequest, syncTimeoutMs } from "../src/protocol";
import { DAILY_BYTES_MAX, DAILY_KEYS_MAX, cacheSettingsOf, permissionsOf } from "../src/settings";
import { keyspaceOf, otherKeysOf } from "../src/scan";
import { decode } from "../src/value";

// What needs no engine.

const SECRET = Buffer.alloc(32, 1).toString("base64");
const code = (work: () => unknown): string => {
  try {
    work();
  } catch (error) {
    return (error as { code?: string }).code ?? "none";
  }
  return "ok";
};
const REF = "A".repeat(40);

describe("the action specifications", () => {
  const ajv = new Ajv({ strict: false });
  const specs = Object.fromEntries(actionSpecifications().map((spec) => [spec.slug, spec as typeof spec & { retryable: boolean; parallelize: boolean }]));
  const properties = (slug: string) => (specs[slug]!.parameters.schema as { properties: object }).properties;

  test("six, with the parameters the worker takes, and nothing else", () => {
    expect(Object.keys(specs).sort()).toEqual([...READ_ACTIONS, DELETE_ACTION].sort());
    for (const [slug, spec] of Object.entries(specs)) {
      expect([slug, spec.type, spec.retryable, spec.parallelize]).toEqual([slug, "custom", false, true]);
      expect([slug, Object.keys(properties(slug)).sort()]).toEqual([slug, [...PARAMETERS[slug as keyof typeof PARAMETERS]].sort()]);
      expect((spec.parameters.schema as { additionalProperties: boolean }).additionalProperties).toBe(false);
    }
  });

  test("the reads are synchronous and not persisted; the delete is neither", () => {
    for (const slug of READ_ACTIONS) expect([slug, isSyncReadSpecification(specs[slug]), syncTimeoutMs(specs[slug])]).toEqual([slug, true, 20_000]);
    expect(isSyncSpecification(specs[DELETE_ACTION])).toBe(false);
  });

  test("what a read looks for is not a parameter: a search or a reference there is refused by both", () => {
    for (const slug of READ_ACTIONS) {
      for (const field of [...EXECUTION_INPUT[slug], "reply_key"]) {
        const parameters = { ...(slug === "reveal-key" ? { key_label: "k" } : {}), [field]: "x" };
        expect([slug, field, ajv.validate(specs[slug]!.parameters.schema, parameters)]).toEqual([slug, field, false]);
        expect([slug, field, code(() => parseReadRequest(slug, parameters, {}))]).toEqual([slug, field, "BAD_REQUEST"]);
      }
    }
  });

  test("the delete's schema and the worker accept and refuse the same", () => {
    const good = { key_ref: REF, key_label: "user:1", type: "hash" };
    for (const [parameters, ok] of [[good, true], [{ ...good, key_ref: "short" }, false], [{ ...good, key_ref: undefined }, false], [{ ...good, key_label: "" }, false], [{ ...good, key_label: "x".repeat(LABEL_MAX + 1) }, false], [{ ...good, type: "" }, false], [{ ...good, pattern: "*" }, false]] as const) {
      expect(ajv.validate(specs[DELETE_ACTION]!.parameters.schema, JSON.parse(JSON.stringify(parameters)))).toBe(ok);
      expect(code(() => parseDeleteRequest(parameters)) === "ok").toBe(ok);
    }
  });
});

describe("the request of a read", () => {
  test("its defaults, and its limits; a refusal belongs to the execution and quotes nothing", () => {
    expect(parseReadRequest("scan-keys", {}, { reply_key: "k" })).toEqual({ action: "scan-keys", match: "*", type: null, cursor: "0", limit: 50 });
    expect(parseReadRequest("read-key", null, { key_ref: REF, part: "12.50" })).toEqual({ action: "read-key", keyRef: REF, part: "12.50" });
    for (const input of [{ match: "ñ".repeat(513) }, { match: "" }, { match: 3 }, { type: "blob" }, { limit: 0 }, { limit: 101 }, { limit: 1.5 }, { cursor: "-1" }, { cursor: 5 }, { cursor: "01" }, { cursor: "18446744073709551616" }, { count: 1000 }]) {
      expect([input, code(() => parseReadRequest("scan-keys", {}, input))]).toEqual([input, "BAD_EXECUTION_INPUT"]);
    }
    for (const input of [{}, { key_ref: "no" }, { key_ref: REF, part: "; DROP" }, { key_ref: REF, part: "1.2.3" }]) expect(code(() => parseReadRequest("read-key", {}, input))).toBe("BAD_EXECUTION_INPUT");
    try {
      parseReadRequest("scan-keys", {}, { match: "ok", topsecret: "topsecret" });
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain("topsecret");
    }
  });

  test("a pattern has at most 20 stars: each one multiplies what the engine compares per key", () => {
    expect(code(() => parseReadRequest("scan-keys", {}, { match: "a*".repeat(20) }))).toBe("ok");
    expect(code(() => parseReadRequest("scan-keys", {}, { match: "a*".repeat(21) }))).toBe("BAD_EXECUTION_INPUT");
  });
});

describe("references", () => {
  const refs = createKeyRefs(SECRET);
  const name = Buffer.from("session:3f9a1c7e");

  test("one key, one reference; it opens on its link and nowhere else", () => {
    const ref = refs.make("lnk-1", name)!;
    expect(refs.make("lnk-1", name)).toBe(ref);
    expect(createKeyRefs(SECRET).open("lnk-1", ref)).toEqual(name);
    expect(ref).not.toContain(name.toString("base64url").slice(0, 8));
    expect(code(() => refs.open("lnk-2", ref))).toBe("KEY_REF_INVALID");
    expect(code(() => createKeyRefs(Buffer.alloc(32, 2).toString("hex")).open("lnk-1", ref))).toBe("KEY_REF_INVALID");
    expect(refs.make("lnk-2", name)).not.toBe(ref);
  });

  test("a changed character anywhere does not open", () => {
    const ref = refs.make("lnk-1", name)!;
    for (let index = 0; index < ref.length; index += 1) {
      const changed = ref.slice(0, index) + (ref[index] === "A" ? "B" : "A") + ref.slice(index + 1);
      expect(code(() => refs.open("lnk-1", changed))).toBe("KEY_REF_INVALID");
    }
  });

  test("the longest name that has one fits in an execution's input", () => {
    const ref = refs.make("lnk-1", Buffer.alloc(KEY_NAME_MAX_BYTES, 0xff))!;
    expect(ref).toMatch(KEY_REF);
    expect(Buffer.byteLength(JSON.stringify({ reply_key: "k".repeat(43), key_ref: ref, part: `${"9".repeat(20)}.${"9".repeat(20)}` }))).toBeLessThan(4096);
    expect(refs.make("lnk-1", Buffer.alloc(KEY_NAME_MAX_BYTES + 1))).toBeNull();
  });

  test("the secret is 32 bytes or the worker does not start", () => {
    for (const secret of [undefined, "", "short", Buffer.alloc(31).toString("base64"), Buffer.alloc(33).toString("base64")]) expect(() => createKeyRefs(secret)).toThrow("CACHE_BROWSER_KEY_SECRET");
  });
});

describe("a key's name", () => {
  const label = (name: string) => keyNameOf(Buffer.from(name)).label;

  test("the id of a session or a token is masked, whatever separates it; other names stay", () => {
    expect(label("session:3f9a1c7e88aa")).toBe("session:3f9a••••");
    expect(label("sess_3f9a1c7e88aa")).toBe("sess_3f9a••••");
    expect(label("shop:sess:abcdefghijklmnopqrstuvwx:data")).toBe("shop:sess:abcd••••:data");
    expect(label("api-key:12345")).toBe("api-key:••••");
    expect(label("spring:session:sessions:expires:3f9a1c7e-88aa")).toBe("spring:session:sessions:expires:3f9a••••");
    expect(label("user:1042:cart")).toBe("user:1042:cart");
    expect(label("mail:ana@example.com:sent")).toBe("mail:[masked email]:sent");
    expect(label("token:eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456")).not.toContain("zdWIi");
    expect(label("a\nb")).toBe("a\\x0ab");
  });

  test("a name that says it is a credential's hides all that follows, and its value", () => {
    for (const name of ["authtoken:9f3a1c", "sessionid:9f3a1c", "csrf:9f3a1c", "sid:9f3a1c", "sess:swordfish", "authToken:swordfish", "api_key:swordfish", "api:key:swordfish", "x:refresh:swordfish", "PHPREDIS_SESSION:swordfish", "session3f9a1c", "session:swordfish:data"]) {
      const { label: shown, sensitive } = keyNameOf(Buffer.from(name));
      expect([name, sensitive, /9f3a|sword|3f9a/.test(shown)]).toEqual([name, true, false]);
    }
  });

  test("in any other name, what could be a token, a person or a card is hidden; its value is masked as any", () => {
    for (const [name, shown] of [["query:5f4dcc3b5aa765d61d8327deb882cf99", "query:5f4d••••"], ["order:8f14e45f-ceea-467f-a1b2-0c9d8e7f6a5b:items", "order:8f14••••:items"], ["phone:5491155551234", "phone:5491••••"], ["order_items_2026_12_28", "order_items_2026_12_28"], ["product:SKU-1234", "product:SKU-1234"], ["compass:north", "compass:north"], ["rate:ip:10.0.0.7", "rate:ip:••••"]]) {
      expect(keyNameOf(Buffer.from(name!))).toMatchObject({ label: shown, sensitive: false });
    }
  });

  test("a one-time code or a short token of a link: the name that says it hides what follows, however short, and its value", () => {
    for (const name of ["2fa:ana", "user_2fa:ana", "2faCode:ana", "mfa:ana", "totp:ana", "smsotp:ana", "OTPCode:ana", "code:ana", "codes:ana", "verification_code:ana", "login-code:ana", "pin:4821", "reset:Xy7kQ2mN9pLz", "reset:abcdefghijklmnopqrst", "password-reset:ana", "verify:email:ana", "confirm:ana", "activation:ana", "invite:XKPQRT", "magic-link:ana", "magiclink:ana", "one-time:ana", "one:time:ana", "two-factor:ana", "recovery:ana", "código:ana", "ratelimit:reset:ana"]) {
      const { label: shown, sensitive } = keyNameOf(Buffer.from(name));
      expect([name, sensitive, /ana|4821|7kQ2|abcde|XKPQ/.test(shown)]).toEqual([name, true, false]);
    }
  });

  test("ordinary names stay whole, and their values are looked at", () => {
    for (const name of ["product:482913", "feature-flags", "cart", "user:1042:cart", "country-code:AR", "status-code:200", "zipcode:1425", "barcode:779123", "preset:warm", "spinning", "pinned-posts", "codec:h264", "encoder", "opinion:12", "verified:users", "new-checkout-v2", "s3-eu-west-1a", "build:2026.12.28", "newCheckoutFlow:on", "HTTPServerError:count", "getUserByID:9", "promo:WINTER10", "catalog:v2:eu-west-1:storefront:product:SKU-10401:pricing:rendered", "a\\b", "un año más"]) expect(keyNameOf(Buffer.from(name))).toMatchObject({ label: name, sensitive: false });
  });

  test("in any name, a part of 10 characters that mixes letters and digits, or cases, is hidden", () => {
    for (const [name, shown] of [["login:Xy7kQ2mN9p", "login:••••"], ["a:bcDEfgHIjkLM", "a:bcDE••••"], ["x:Xy7-kQ2_mN9p", "x:Xy7-••••"], ["cache:3f9a1c7e88:data", "cache:••••:data"]]) expect(keyNameOf(Buffer.from(name!))).toMatchObject({ label: shown, sensitive: false });
  });

  test("two names a page would draw the same are told apart", () => {
    const refs = createKeyRefs(SECRET);
    const shown = (name: string) => refs.label("lnk-1", Buffer.from(name), keyNameOf(Buffer.from(name)));
    // Spaces a page drops, characters that are not seen, and one letter written in two ways.
    for (const [one, other] of [["cart", "cart "], ["cart", " cart"], ["a b", "a  b"], ["a b", "a\u00a0b"], ["cart", "ca\u200brt"], ["cart", "cart\u2060"], ["cart", "cart\ufe0f"], ["cart", "cart\u3164"], ["ca\u00f1a", "can\u0303a"], ["K", "\u212a"], ["a\nb", "a\\x0ab"]]) {
      const drawn = [one!, other!].map((name) => shown(name).replace(/[^\S\n]+/g, " ").trim().normalize("NFC"));
      expect([other, drawn[0] === drawn[1]]).toEqual([other, false]);
      for (const char of "\u00a0\u200b\u2060\ufe0f\u3164\u0303\u212a") expect(drawn.join("")).not.toContain(char);
    }
  });

  test("with an address or a JWT in it, its value stays masked whole", () => {
    for (const name of ["user:ana@example.com", "cache:eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456"]) expect([name, keyNameOf(Buffer.from(name)).sensitive]).toEqual([name, true]);
  });

  test("a label that hides something ends in a mark of its own; one that says everything has none", () => {
    const refs = createKeyRefs(SECRET);
    const shown = (name: string, link = "lnk-1") => refs.label(link, Buffer.from(name), keyNameOf(Buffer.from(name)));
    const [ana, bob] = [shown("user:ana@example.com"), shown("user:bob@example.com")];
    expect(ana).toMatch(/^user:\[masked email\] #[0-9a-f]{8}$/);
    expect(ana).not.toBe(bob);
    expect(shown("user:ana@example.com")).toBe(ana);
    // Nothing to compare across links, nor to guess a name with: it takes the worker's secret.
    expect(shown("user:ana@example.com", "lnk-2")).not.toBe(ana);
    expect(createKeyRefs(Buffer.alloc(32, 2).toString("hex")).label("lnk-1", Buffer.from("user:ana@example.com"), keyNameOf(Buffer.from("user:ana@example.com")))).not.toBe(ana);
    expect(shown("user:1042:cart")).toBe("user:1042:cart");
    // A key named as a marked one does not pass for it.
    expect(shown(ana)).not.toBe(ana);
    const longest = Buffer.alloc(KEY_NAME_MAX_BYTES, 0xff);
    expect(refs.label("lnk-1", longest, keyNameOf(longest)).length).toBeLessThanOrEqual(LABEL_MAX);
  });

  test("a name too long to open is listed by its start, its parts masked, and no pattern but * finds it by what is hidden", () => {
    const long = keyNameOf(Buffer.from(`session:${"9".repeat(3000)}`));
    expect(long.label).toBe("session:9999••••…");
    expect(createMatcher("*")(long)).toBe(true);
    expect(createMatcher("session:99*")(long)).toBe(false);
  });
});

describe("a search does not tell what a name hides", () => {
  const id = "3f9a1c7e88aa4b21";
  const session = keyNameOf(Buffer.from(`session:${id}`));
  const finds = (pattern: string, name = session) => createMatcher(pattern)(name);

  test("found by its visible part, or by its whole id", () => {
    for (const pattern of ["*", "session:*", "s*", "*ession*", `session:${id}`, `*${id}`, `*${id}*`, "[s]ession:*", "?ession:*"]) expect([pattern, finds(pattern)]).toEqual([pattern, true]);
  });

  test("never by a part of it, however the pattern says it", () => {
    const partial = Array.from({ length: id.length - 1 }, (_, index) => id.slice(0, index + 1)).flatMap((start) => [`session:${start}*`, `*${start}*`, `session:${start}${"?".repeat(id.length - start.length)}`]);
    for (const pattern of [...partial, `*${id.slice(3)}`, `session:[3]${id.slice(1)}`, `session:?${id.slice(1)}`, `session:${"?".repeat(16)}`, "session:[0-9]*", "session:?*", `session:3*${id.slice(-1)}`, `*${id.slice(4, 9)}*`]) expect([pattern, finds(pattern)]).toEqual([pattern, false]);
  });

  test("the same for an address in any name", () => {
    const mail = keyNameOf(Buffer.from("mail:ana@example.com:sent"));
    expect([finds("mail:*", mail), finds("*ana@example.com*", mail), finds("*:sent", mail), finds("mail:a*", mail), finds("*example*", mail)]).toEqual([true, true, true, false, false]);
  });

  test("other names match as the engine says", () => {
    const name = (text: string) => keyNameOf(Buffer.from(text));
    for (const [pattern, text, found] of [["h?llo", "hello", true], ["h[^e]llo", "hello", false], ["h[a-f]llo", "hello", true], ["h[f-a]llo", "hello", true], ["a\\*b", "a*b", true], ["a\\*b", "axb", false], ["*año*", "un año más", true], ["a??o", "año", true], ["**", "", true], ["abc", "abcd", false], ["[abc", "b", true]] as const) expect([pattern, text, finds(pattern, name(text))]).toEqual([pattern, text, found]);
  });
});

describe("masking", () => {
  const masked = (text: string, cut = false) => maskText(text, cut).value;
  // Each holds one of these, however it is written: none may come out, whole or in part.
  const SECRETS = ["hunter2pass", "3f9a1c7e52d04b8e", "Tr0ub4dor&3", "dXNlcjpwYXNzd29yZA==", "sk_live_51Hx9QabcDEF", "4111111111111111", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N", "ana@example.com", "P@ssw0rd!", "+54 9 11 5555-1234", "8f14e45f-ceea-467f-a1b2-0c9d8e7f6a5b"];
  const FORMATS: Array<(secret: string) => string> = [
    (secret) => secret,
    (secret) => `s:8:"password";s:${secret.length}:"${secret}";`,
    (secret) => `Authorization: Basic ${secret}`,
    (secret) => `Cookie: theme=dark; sid=${secret}`,
    (secret) => `<password>${secret}</password>`,
    (secret) => `<x>${secret}</x>`,
    (secret) => `postgres://app:${secret}@db/x`,
    (secret) => `one ${secret} two`,
    (secret) => `id,name\n1,${secret}\n`,
    (secret) => `token:\n  - ${secret}\n`,
    (secret) => JSON.stringify({ note: secret, plan: "pro" }),
    (secret) => JSON.stringify({ [secret]: 1 }),
    (secret) => JSON.stringify([{ deep: JSON.stringify({ x: [secret] }) }]),
    (secret) => `{"password":"${secret}","password":null}`,
    (secret) => `{'note': '${secret}'}`,
  ];

  test("what is not recognized is masked: a secret in any format, and with the text cut at any point of it", () => {
    for (const secret of SECRETS) {
      for (const format of FORMATS) {
        const text = format(secret);
        expect([text, masked(text).includes(secret)]).toEqual([text, false]);
        const start = text.indexOf(secret);
        if (start < 0) continue;
        for (let end = start + 3; end <= text.length; end += 1) {
          const value = masked(text.slice(0, end), true);
          expect([text.slice(0, end), value.includes(secret.slice(0, 3))]).toEqual([text.slice(0, end), false]);
        }
      }
    }
  });

  test("a card, a phone or a document is as masked as a number as in a text", () => {
    expect(masked('{"number":4111111111111111,"tel":5491155551234,"ts":1798452000000,"n":1042,"r":0.25,"big":12345678901234567890}')).toBe('{"number":"[masked]","tel":"[masked]","ts":1798452000000,"n":1042,"r":0.25,"big":"[masked]"}');
    expect(masked("card 4111 1111 1111 1111 ok")).toBe("card [masked] ok");
    expect(masked("from 10.0.0.7, build 1.2.3")).toBe("from [masked] build 1.2.3");
  });

  test("a plain word is masked when something beside it is named like a secret", () => {
    for (const name of ["password", "accesstoken", "clientSecret", "userpassword", "passphrase", "encryption_key", "session", "sessionid", "session-id", "sid", "x-api-key", "apiKey", "csrf", "PIN", "customerEmail", "contraseña"]) {
      expect([name, masked(JSON.stringify({ [name]: "swordfish", n: { [name]: ["swordfish", 1234] } }))]).toEqual([name, JSON.stringify({ [name]: "[masked]", n: { [name]: ["[masked]", "[masked]"] } })]);
      expect([name, isSensitiveField(name), masked(`${name}: swordfish`)]).toEqual([name, true, "[masked]"]);
    }
    expect(masked('{"name":"password","value":"swordfish"}')).not.toContain("swordfish");
    for (const name of ["compass", "inside", "monkey", "author", "spinning"]) expect([name, isSensitiveField(name)]).toEqual([name, false]);
  });

  test("a short token after a name that holds one, or that no word looks like, is hidden; ordinary names are not", () => {
    for (const [name, shown, sensitive] of [["ott:Xy7kQ2", "ott:••••", true], ["ott:ana", "ott:••••", true], ["verif:ana", "verif:••••", true], ["link:Xy7kQ2", "link:••••", false], ["link:x7k2q9", "link:••••", false], ["share:kqz482", "share:••••", false], ["short_link:XKPQRT", "short_link:••••", false], ["challenge:ab12", "challenge:••••", false], ["doc:Xy7kQ2", "doc:••••", false]] as Array<[string, string, boolean]>) {
      const { label, sensitive: isSensitive } = keyNameOf(Buffer.from(name));
      expect([name, label.replace(/ #\S+$/, ""), isSensitive]).toEqual([name, shown, sensitive]);
    }
    for (const name of ["link:home", "links:user:1042", "share:whatsapp", "challenge:weekly", "device:iPhone15", "product:SKU-10401", "product:SKU10401", "job:v2Beta", "video:h264", "build:3f9a1c7", "promo:WINTER10", "api:v2:users", "report:2026Q4"]) expect(keyNameOf(Buffer.from(name))).toMatchObject({ label: name, sensitive: false });
  });

  test("a promotion's, a postal or a product's code is not a one-time one", () => {
    for (const name of ["promo_code:WINTER10", "promo-codes:active", "zip_code:1425", "postal-codes", "product_code:482913", "source_code:main"]) expect(keyNameOf(Buffer.from(name))).toMatchObject({ label: name, sensitive: false });
    expect(masked('{"promo_code":"SUMMER","zipCode":1425,"product_code":482913}')).toBe('{"promo_code":"SUMMER","zipCode":1425,"product_code":482913}');
    for (const name of ["promo:code:ana", "user_code:ana", "code_promo:ana", "promo_login_code:ana"]) expect([name, keyNameOf(Buffer.from(name)).sensitive]).toEqual([name, true]);
  });

  test("a field that a code is sent in is masked by its name; what only speaks of it is not", () => {
    for (const name of ["sms", "last_sms", "smsText", "challenge", "loginChallenge", "challenge_response", "verif", "digits", "last_digits", "ott"]) {
      for (const value of [482913, "ana"]) expect([name, masked(JSON.stringify({ [name]: value, plan: "pro" }))]).toEqual([name, JSON.stringify({ [name]: "[masked]", plan: "pro" })]);
      expect(maskName(name).value).toBe(name);
    }
    for (const text of ['{"channel":"sms","sms_sent":12,"sms_opt_in":true}', '{"challenge_id":7,"digitsCount":6}', "sent by sms", "the weekly challenge"]) expect(masked(text)).toBe(text);
  });

  test("a value that says what is being done hides what could be its code, and not the rest of the record", () => {
    expect(masked('{"type":"reset","city":"Rosario","total":129900,"plan":"pro","status":"PENDING","attempts":3}')).toBe('{"type":"[masked]","city":"Rosario","total":129900,"plan":"pro","status":"PENDING","attempts":3}');
    expect(JSON.parse(masked('{"template":"password-reset","city":"Rosario","subject":"email verification","sent":true}'))).toMatchObject({ city: "Rosario", sent: true });
    for (const said of ["reset", "email verification", "password-reset", "invite", "confirm"]) {
      for (const [field, value] of [["value", "swordfish"], ["ref", "swordfish"], ["x", 482913], ["x", "482913"], ["x", "XKPQRT"], ["x", "K7QX"], ["x", "Xy7kQ2"], ["x", "G-482913"]] as Array<[string, string | number]>) expect([said, field, value, JSON.parse(masked(JSON.stringify({ name: said, [field]: value })))[field]]).toEqual([said, field, value, "[masked]"]);
    }
    // What names a secret hides all, as before.
    for (const said of ["password", "smtp_password", "api key", "otp", "2fa", "pin", "reset token", "reset_code", "magic link", "password_reset_token", "verification code"]) expect([said, JSON.parse(masked(JSON.stringify({ name: said, city: "Rosario" }))).city]).toEqual([said, "[masked]"]);
  });

  test("a one-time code is masked by what names it, and alone by its looks", () => {
    for (const name of ["code", "2fa", "2faCode", "mfa", "totp", "otpCode", "pin", "verificationCode", "reset", "resetLink", "invite_code", "magic", "one_time", "twoFactor", "código"]) {
      expect([name, masked(JSON.stringify({ [name]: 482913, attempts: 0 }))]).toEqual([name, JSON.stringify({ [name]: "[masked]", attempts: 0 })]);
      expect([name, maskName(name).value]).toEqual([name, name]);
    }
    for (const text of ["Your code is 482913", "482913 is your verification code", "code=482913", "2fa: 482913"]) expect([text, masked(text)]).toEqual([text, "[masked]"]);
    for (const text of ["482913", "4821", "0042", "123 456", "123-456", '"482913"', 's:6:"482913";', "i:482913;", "G-482913", "482913:3", "482913|1798452000", '["482913"]', "[482913]", '{"value":"482913"}']) expect([text, /\d{3}/.test(maskText(text, false, true).value.replace("1798452000", ""))]).toEqual([text, false]);
    // Among other data, and in what no code looks like, digits stay.
    for (const text of ['{"product":482913}', "order 482913"]) expect(maskText(text)).toEqual({ value: text, masked: 0 });
    for (const text of ["42", "12.5", "1042.5", "2026-12-28", "10:30", "1798452000", "job-12", "SKU-1234", "v2.1.0", "-34.6037,-58.3816", '{"price":129900}', "[1042,1043]"]) expect(maskText(text, false, true)).toEqual({ value: text, masked: 0 });
    expect(masked('{"countryCode":"AR","status_code":200,"zipcode":1425}')).toBe('{"countryCode":"AR","status_code":200,"zipcode":1425}');
    for (const name of ["views:home", "visit_count", "rate-limit:ana", "stockTotal", "retries"]) expect([name, isMeasure(name)]).toEqual([name, true]);
    for (const name of ["user:ana", "discount", "login:ana"]) expect([name, isMeasure(name)]).toEqual([name, false]);
  });

  test("a number of ten digits is a time only in the years of one, and an exponent hides no digits", () => {
    expect(masked('{"at":1155551234,"to":2025551234,"ts":1798452000,"f":1798452000.123456}')).toBe('{"at":"[masked]","to":"[masked]","ts":1798452000,"f":1798452000.123456}');
    expect(masked("1155551234")).toBe("[masked]");
    expect(masked('{"n":4.1111111111111e+15,"big":1e21,"small":1.23456789012e-7}')).toBe('{"n":"[masked]","big":1e21,"small":1.23456789012e-7}');
    for (const [number, short] of [["99", true], ["-1.5", true], ["1798452000", true], ["5491155551234", false], ["-1155551234", false], ["4.1111111111111111e+15", false]] as const) expect([number, isShortNumber(number)]).toEqual([number, short]);
  });

  test("what is plainly harmless is shown as it is", () => {
    for (const text of ["on", "a,b,c", "42", "job-12", "v1.2.3", "2026-12-28T10:00:00.123Z", "Hello, the order 1042 ships on 2026-12-28 10:30!", "https://cdn.shop.com/img/shoes.png", "Zapatilla «Runner» 42 — $1,200.50", "¿Qué tal, señora?", "año 😀", '<div class="x">50% off</div>', "", "  \n", "order_created", "orderCreated"]) expect(maskText(text)).toEqual({ value: text, masked: 0 });
    expect(maskText('{"items":3, "plan":"pro","ok":true,"none":null,"line_1":"x"}')).toEqual({ value: '{"items":3,"plan":"pro","ok":true,"none":null,"line_1":"x"}', masked: 0 });
  });

  test("the fields of a value stay, whatever is masked in them", () => {
    expect(maskText('{"id":"8f14e45f-ceea","plan":"pro","ana@example.com":1,"bob@example.com":2}')).toEqual({ value: '{"id":"[masked]","plan":"pro","[masked]":1,"[masked] 2":2}', masked: 3 });
    for (const [name, shown] of [["password", true], ["user:1042", true], ["address2", true], ["@timestamp", true], ["token:abc", false], ["ana@example.com", false], ["3f9a1c7e52d04b8e", false], ["4111111111111111", false]] as const) expect([name, maskName(name).value]).toEqual([name, shown ? name : "[masked]"]);
  });

  test("text cut in the middle: its last piece is masked, and what is whole stays", () => {
    const text = JSON.stringify({ plan: "pro", credentials: { user: "root-user", value: "hunter2hunter2" }, note: 'say "hi" \\', list: [1, { token: "abc-def-ghi" }] });
    for (let end = 1; end < text.length; end += 1) {
      const value = masked(text.slice(0, end), true);
      for (const secret of ["root", "hunter", "abc-d"]) expect([end, value.includes(secret)]).toEqual([end, false]);
    }
    expect(masked('{"a":1,"b":"hello wor', true)).toBe('{"a":1,"b":"hello [masked]"}');
    expect(masked('{"a":1,"b":41111111', true)).toBe('{"a":1}');
    expect(masked("hello wor", true)).toBe("hello [masked]");
  });

  test("64 KB made to be slow to read is not", () => {
    for (const text of ["a".repeat(65_536), `Bearer${" ".repeat(65_536)}`, "eyJ-".repeat(16_384), '\\"'.repeat(32_768), "a:".repeat(32_768), "a@".repeat(32_768), "[".repeat(65_536), '{"a":'.repeat(13_000), 'token:"'.repeat(9_000), "-----BEGIN PRIVATE KEY-----".repeat(2_400), "x://a:".repeat(10_000), `${"!".repeat(65_535)}a`, "1 ".repeat(32_768), "1   ".repeat(16_384), "2026-12-28 ".repeat(5_900), "aA".repeat(32_768), "a!".repeat(32_768), "- ".repeat(32_768)]) {
      const started = performance.now();
      maskText(text, true);
      maskText(text);
      expect([text.slice(0, 8), performance.now() - started < 500]).toEqual([text.slice(0, 8), true]);
    }
  });

  test("bytes: text, text cut inside a character, and what is not text", () => {
    const text = Buffer.from("añ€😀");
    for (let end = 0; end <= text.length; end += 1) expect("añ€😀".startsWith(decode(text.subarray(0, end), true)!.text)).toBe(true);
    expect(decode(text.subarray(0, 2), false)).toBeNull();
    expect(decode(Buffer.from([0x61, 0x00]), false)).toBeNull();
    expect(decode(Buffer.from([0xff, 0xfe]), true)).toBeNull();
  });
});

describe("the databases of a cache", () => {
  const info = (keyspace: string) => otherKeysOf(Buffer.from(`# Server\r\nredis_version:8.0.0\r\n\r\n${keyspace}`));
  test("keys outside database 0 are counted; null when the cache does not say", () => {
    expect(info("# Keyspace\r\ndb0:keys=5,expires=1,avg_ttl=0\r\n")).toBe(0);
    expect(info("# Keyspace\r\ndb1:keys=40,expires=1,avg_ttl=0\r\ndb12:keys=2,expires=0,avg_ttl=0\r\n")).toBe(42);
    expect(info("# Keyspace\r\n")).toBe(0);
    expect(info("")).toBeNull();
  });

  test("the keys of database 0 and the ones that expire come from one line; in doubt, how many expire is not known", () => {
    const of = (keyspace: string) => keyspaceOf(Buffer.from(`# Server\r\nredis_version:8.0.0\r\n\r\n${keyspace}`));
    expect(of("# Keyspace\r\ndb0:keys=5,expires=4,avg_ttl=0,subexpiry=0\r\n")).toEqual({ keys: 5, expires: 4 });
    expect(of("# Keyspace\r\ndb1:keys=5,expires=4\r\n")).toEqual({ keys: 0, expires: 0 });
    expect(of("# Keyspace\r\ndb0:keys=5,expires=6\r\n")).toEqual({ keys: 5, expires: null });
    expect(of("# Keyspace\r\ndb0:keys=5\r\n")).toEqual({ keys: 5, expires: null });
    expect(of("# Keyspace\r\ndb0:something\r\n")).toBeNull();
    expect(of("")).toBeNull();
  });
});

describe("settings", () => {
  test("defaults, and a maximum for each one: a setting only lowers what the browser asks for", () => {
    expect(cacheSettingsOf({})).toEqual({ maxConcurrent: 8, maxPerCache: 2, maxKeysWalked: 100_000, dailyKeys: undefined, dailyBytes: undefined });
    const most = { CACHE_BROWSER_MAX_CONCURRENT: 16, CACHE_BROWSER_MAX_PER_CACHE: 4, CACHE_BROWSER_MAX_KEYS_WALKED: 100_000, CACHE_BROWSER_DAILY_KEYS: DAILY_KEYS_MAX, CACHE_BROWSER_DAILY_BYTES: DAILY_BYTES_MAX };
    for (const [name, max] of Object.entries(most)) {
      expect(() => cacheSettingsOf({ [name]: String(max) })).not.toThrow();
      for (const bad of [String(max + 1), "0", "-1", "1.5", "lots", "1e3"]) expect(() => cacheSettingsOf({ [name]: bad })).toThrow(name);
    }
  });

  test("the permissions come from the environment, and are platform actions", () => {
    expect(permissionsOf({})).toEqual({ read: "service:link:read", reveal: "service:link:read-secrets", delete: "service:link:write" });
    expect(permissionsOf({ CACHE_BROWSER_PERMISSION_DELETE: "service:cache-browser:delete" }).delete).toBe("service:cache-browser:delete");
    expect(() => permissionsOf({ CACHE_BROWSER_PERMISSION_READ: "*" })).toThrow("CACHE_BROWSER_PERMISSION_READ");
  });
});

describe("the cache of a link", () => {
  const ID = "8F14E45F-ceea-467f-a1b2-0c9d8e7f6a5b";
  const LINK = { id: "lnk-1", service_id: ID };
  const HOST = "redis-checkout-cache-8f14e45f.redis.svc.cluster.local";
  const FULL = { redis_host: HOST, redis_port: 6379, explorer_auth: "r", explorer_delete_auth: "d" };
  const platform = (slug: string, attributes: Record<string, unknown> = FULL) => {
    const reads: string[] = [];
    const service = { id: ID, specification_id: "spec-1" };
    return { reads, platform: { getService: async () => (reads.push("service"), service), getServiceWithSecrets: async () => (reads.push("secrets"), { ...service, attributes }), getSpecification: async () => ({ id: "spec-1", slug }) } satisfies ResolverPlatform };
  };
  const resolve = (slug: string, attributes?: Record<string, unknown>, env: Record<string, string> = {}) => configuredResolver({ CACHE_BROWSER_RESOLVERS: "redis-k8s", ...env }, platform(slug, attributes).platform)!(LINK);

  test("redis-k8s, copied or as a package: the browser's own users, never the application's password", async () => {
    for (const slug of ["redis-k8s", "np-redis-k8s"]) expect(await resolve(slug, { ...FULL, redis_auth: "app" })).toEqual({ host: HOST, port: 6379, users: { read: { username: "cache-browser", password: "r" }, delete: { username: "cache-browser-delete", password: "d" } }, ownUser: true, metered: false });
  });

  test("another service is refused before its secrets are read", async () => {
    for (const slug of ["serverless-valkey", "azure-managed-redis", "postgres-db"]) {
      const { platform: other, reads } = platform(slug);
      await expect(configuredResolver({ CACHE_BROWSER_RESOLVERS: "redis-k8s" }, other)!(LINK)).rejects.toMatchObject({ code: "SERVICE_NOT_SUPPORTED" });
      expect(reads).toEqual(["service"]);
    }
  });

  test("a service without the users, without an address, or with its secrets masked", async () => {
    await expect(resolve("redis-k8s", { redis_host: HOST, redis_port: 6379, redis_auth: "app" })).rejects.toMatchObject({ code: "EXPLORER_USER_MISSING" });
    await expect(resolve("redis-k8s", { ...FULL, redis_host: undefined })).rejects.toMatchObject({ code: "LINK_NOT_READY" });
    await expect(resolve("redis-k8s", { ...FULL, explorer_auth: null })).rejects.toMatchObject({ code: "WORKER_KEY_NOT_ALLOWED" });
  });

  test("only the address that the service's scripts give this instance is used, whatever its attributes say", async () => {
    const at = (redis_host: string, env?: Record<string, string>, redis_port = 6379) => resolve("redis-k8s", { ...FULL, redis_host, redis_port }, env).then(({ host }) => host, (error: { code: string }) => error.code);
    // The slug may have changed since the instance was created, or be none.
    for (const host of [HOST, "redis-8f14e45f.redis.svc.cluster.local", "redis-old-name-8f14e45f.redis.svc.cluster.local"]) expect(await at(host)).toBe(host);
    for (const host of [
      "10.0.0.7", "127.0.0.1", "example.com", "app.shop.svc.cluster.local", "redis-checkout-cache-8f14e45f", "redis-checkout-cache-8f14e45f.redis", "redis-checkout-cache-8f14e45f.redis.svc.cluster.local.example.com",
      "redis-checkout-cache-8f14e45f.shop.svc.cluster.local", "redis-checkout-cache-8f14e45f.redis.svc.other.local", "redis-checkout-cache-0a6f2c1e.redis.svc.cluster.local", "redis-8f14e45f-0a6f2c1e.redis.svc.cluster.local", "app-8f14e45f.redis.svc.cluster.local",
      "x.redis-8f14e45f.redis.svc.cluster.local", "redis-8f14e45f.redis.svc.cluster.local.", "redis-8f14e45f.redis.svc.cluster.local:6380", "redis-a@b-8f14e45f.redis.svc.cluster.local", " redis-8f14e45f.redis.svc.cluster.local", "redis-8f14e45f.redis.svc.cluster.local\n",
    ]) expect([host, await at(host)]).toEqual([host, "CACHE_ADDRESS_REFUSED"]);
    for (const port of [0, -1, 70_000]) expect(await at(HOST, {}, port)).toBe("CACHE_ADDRESS_REFUSED");
    await expect(resolve("redis-k8s", { ...FULL, redis_host: "10.0.0.7" })).rejects.toThrow("CACHE_BROWSER_NAMESPACES");
  });

  test("the namespaces are of the worker's settings, by default the one the scripts create instances in", async () => {
    const inside = (namespace: string, env?: Record<string, string>) => resolve("redis-k8s", { ...FULL, redis_host: HOST.replace(".redis.", `.${namespace}.`), resource_namespace: namespace }, env).then(() => true, () => false);
    expect([await inside("redis"), await inside("caches")]).toEqual([true, false]);
    expect([await inside("redis", { REDIS_K8S_NAMESPACE: "caches" }), await inside("caches", { REDIS_K8S_NAMESPACE: "caches" })]).toEqual([false, true]);
    const both = { REDIS_K8S_NAMESPACE: "new", CACHE_BROWSER_NAMESPACES: "caches, redis" };
    expect([await inside("redis", both), await inside("caches", both), await inside("new", both)]).toEqual([true, true, false]);
    const values = mkdtempSync(join(tmpdir(), "values-"));
    try {
      writeFileSync(join(values, "values.yaml"), '# namespace: "no"\nnamespace: "caches" # where they run\nredis_port: 6379\n');
      expect([await inside("caches", { NP_SERVICE_PATH: values }), await inside("redis", { NP_SERVICE_PATH: values })]).toEqual([true, false]);
    } finally {
      rmSync(values, { recursive: true });
    }
    expect(await inside("redis", { NP_SERVICE_PATH: resolvePath(import.meta.dir, "../../redis-k8s") })).toBe(true);
  });

  test("a setting of addresses it cannot use stops the worker; the development one is of this machine only", async () => {
    const { platform: any } = platform("redis-k8s");
    for (const [name, value] of [["CACHE_BROWSER_NAMESPACES", "redis,*"], ["CACHE_BROWSER_NAMESPACES", "a.b"], ["CACHE_BROWSER_DEV_ADDRESS", "10.0.0.7:6379"], ["CACHE_BROWSER_DEV_ADDRESS", "127.0.0.1"]] as const) expect(() => configuredResolver({ CACHE_BROWSER_RESOLVERS: "redis-k8s", [name]: value }, any)).toThrow(name);
    const dev = { CACHE_BROWSER_DEV_ADDRESS: "127.0.0.1:6400" };
    expect(await resolve("redis-k8s", { ...FULL, redis_host: "127.0.0.1", redis_port: 6400 }, dev)).toMatchObject({ host: "127.0.0.1", port: 6400 });
    await expect(resolve("redis-k8s", { ...FULL, redis_host: "127.0.0.1", redis_port: 6401 }, dev)).rejects.toMatchObject({ code: "CACHE_ADDRESS_REFUSED" });
  });

  test("off without the setting; a name it does not have stops the worker", () => {
    const { platform: any } = platform("redis-k8s");
    for (const value of [undefined, "", " , "]) expect(configuredResolver({ CACHE_BROWSER_RESOLVERS: value }, any)).toBeUndefined();
    for (const value of ["serverless-valkey", "redis-k8s,azure-managed-redis", "toString"]) expect(() => configuredResolver({ CACHE_BROWSER_RESOLVERS: value }, any)).toThrow("no resolver");
  });
});

describe("an engine's error", () => {
  test("is a code; its words, which repeat the arguments, are in nothing that leaves", () => {
    const cases: Array<[string, string]> = [
      ["WRONGPASS invalid username-password pair", "CACHE_AUTH_FAILED"], ["NOAUTH Authentication required.", "CACHE_AUTH_FAILED"],
      ["NOPERM User x has no permissions to run the 'topsecret' command", "COMMAND_NOT_ALLOWED"], ["ERR unknown command 'GET', with args beginning with: 'topsecret'", "COMMAND_NOT_ALLOWED"],
      ["ERR unknown subcommand 'topsecret'. Try MEMORY HELP.", "COMMAND_NOT_ALLOWED"], ["MOVED 3999 topsecret:6381", "CLUSTER_NOT_SUPPORTED"], ["CROSSSLOT Keys in request", "CLUSTER_NOT_SUPPORTED"],
      ["WRONGTYPE Operation against a key", "KEY_CHANGED"], ["Command timed out", "CACHE_TIMEOUT"], ["Connection is closed.", "CACHE_UNREACHABLE"], ["LOADING topsecret", "CACHE_ERROR"],
    ];
    for (const [message, expected] of cases) {
      const raised = Object.assign(new Error(message), { command: { name: "get", args: ["topsecret"] } });
      const error = cacheErrorOf(raised);
      expect([message, (error as { code?: string }).code]).toEqual([message, expected]);
      expect(`${JSON.stringify(error)}${error.message}${String(error.stack)}${logText(error)}${JSON.stringify(describeError(error))}`).not.toContain("topsecret");
    }
    expect(describeError(new Error("topsecret"))).toEqual({ status: 500, code: "WORKER", message: "the worker failed while running the action" });
    expect(logText(new Error("topsecret"))).toBe("WORKER");
  });
});

test("KEYS is in no list of commands", () => {
  const source = ["cache", "browser", "scan", "value"].map((name) => readFileSync(`${import.meta.dir}/../src/${name}.ts`, "utf8")).join("\n");
  expect(source).not.toMatch(/["']KEYS["']/);
});
