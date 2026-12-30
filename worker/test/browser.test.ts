import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import type { Redis } from "ioredis";
import type { CacheName } from "../dev/caches";
import type { CacheInfoAnswer, SampleAnswer, ScanAnswer } from "../src/protocol";
import { application, setup } from "./support";

// The reads and the delete through the whole worker, against each engine: created and executed as the page does,
// with the users the service's manifest creates (bun dev/caches.ts up).

for (const cache of ["redis", "valkey8", "valkey9"] satisfies CacheName[]) {
  describe(cache, () => {
    let app: Redis;
    const env = setup({ cache });
    beforeAll(async () => {
      app = await application(cache);
      await app.flushall();
      await app.set("user:1042:cart", JSON.stringify({ items: 3, email: "ana@example.com" }), "EX", 600);
      await app.set("feature:new-checkout", "on");
      await app.set("session:3f9a1c7e88aa4b21", "a-secret-session");
      await app.hset("user:1042", { name: "Ana", password: "hunter2", plan: "pro" });
      await app.rpush("queue:emails", ...Array.from({ length: 120 }, (_, index) => `job-${index}`));
      await app.sadd("tags", "a", "b", "c");
      await app.zadd("ranking", 1.5, "low", 99, "high", "+inf", "top");
      await app.xadd("events", "1-1", "kind", "login", "token", "abc123");
      await app.xadd("events", "2-1", "kind", "logout");
    });
    afterAll(() => app.disconnect());

    test("cache-info: exact figures, and what this cache can say", async () => {
      const info = await env.read<CacheInfoAnswer>("cache-info");
      expect(info).toMatchObject({ engine: cache === "redis" ? "redis" : "valkey", keys: 8, expires: 1, max_memory: 870 * 1024 * 1024, eviction_policy: "allkeys-lru", can: { size: true, idle: true, frequency: false, encoding: true }, own_user: true, no_touch: true });
      expect(info.version).toMatch(cache === "redis" ? /^8\.10/ : cache === "valkey8" ? /^8\./ : /^9\./);
      expect(info.used_memory).toBeGreaterThan(0);
    });

    test("cache-info: the keys and the ones that expire are of one moment", async () => {
      await app.config("RESETSTAT");
      await env.read("cache-info");
      const stats = await app.info("commandstats");
      expect([stats.includes("cmdstat_info:calls=1,"), stats.includes("cmdstat_dbsize")]).toEqual([true, false]);
    });

    test("scan-keys: every key with what is known of it, and the id of a session masked", async () => {
      const answer = await env.read<ScanAnswer>("scan-keys");
      expect(answer).toMatchObject({ cursor: "0", stopped_by: "end", total: 8, walked: 8 });
      const byLabel = Object.fromEntries(answer.keys.map((key) => [key.label, key]));
      const session = answer.keys.find((key) => key.sensitive)!.label;
      expect(session).toMatch(/^session:3f9a•••• #[0-9a-f]{8}$/);
      expect(Object.keys(byLabel).sort()).toEqual(["events", "feature:new-checkout", "queue:emails", "ranking", session, "tags", "user:1042", "user:1042:cart"]);
      expect(byLabel["user:1042:cart"]).toMatchObject({ type: "string", sensitive: false, readable: true, size: expect.any(Number), idle: expect.any(Number) });
      expect(byLabel["user:1042:cart"]!.ttl).toBeWithin(500, 601);
      expect(byLabel["feature:new-checkout"]!.ttl).toBeNull();
      expect(JSON.stringify(answer)).not.toContain("3f9a1c7e");
    });

    test("scan-keys: a pattern and a type", async () => {
      expect((await env.read<ScanAnswer>("scan-keys", { match: "user:*" })).keys.map((key) => key.label).sort()).toEqual(["user:1042", "user:1042:cart"]);
      expect((await env.read<ScanAnswer>("scan-keys", { match: "user:*", type: "hash" })).keys.map((key) => key.label)).toEqual(["user:1042"]);
    });

    test("read-key: each type, with its sensitive parts masked", async () => {
      expect(await env.readKey("user:1042:cart")).toMatchObject({ length: 37, masked: 1, next: null, hidden: null, value: { type: "string", piece: { text: '{"items":3,"email":"[masked]"}', cut: false, format: null } } });
      const hash = await env.readKey("user:1042");
      expect(hash).toMatchObject({ length: 3, masked: 1, encoding: "listpack" });
      expect(Object.fromEntries((hash.value as { fields: Array<{ name: { text: string }; value: { text: string } }> }).fields.map(({ name, value }) => [name.text, value.text]))).toEqual({ name: "Ana", password: "[masked]", plan: "pro" });
      expect(await env.readKey("ranking")).toMatchObject({ length: 3, value: { type: "zset", members: [{ member: { text: "top" }, score: "inf" }, { member: { text: "high" }, score: "99" }, { member: { text: "low" }, score: "1.5" }] } });
      expect(await env.readKey("tags")).toMatchObject({ length: 3, next: null, value: { type: "set" } });
      expect(await env.readKey("events")).toMatchObject({ length: 2, next: null, masked: 1, value: { type: "stream", entries: [{ id: "1-1", fields: [{ name: { text: "kind" }, value: { text: "login" } }, { name: { text: "token" }, value: { text: "[masked]" } }], more: 0 }, { id: "2-1" }] } });
    });

    test("read-key: a list, one part after the other", async () => {
      const items: string[] = [];
      let part: string | undefined;
      do {
        const answer = await env.readKey("queue:emails", part);
        const value = answer.value as { first: number; items: Array<{ text: string }> };
        expect(value.first).toBe(items.length);
        items.push(...value.items.map(({ text }) => text));
        part = answer.next ?? undefined;
      } while (part);
      expect(items).toEqual(Array.from({ length: 120 }, (_, index) => `job-${index}`));
    });

    test("a sensitive key: read-key gives no value, reveal-key gives it whole", async () => {
      expect(await env.readKey("session:3f9a1c7e88aa4b21")).toMatchObject({ value: null, hidden: "sensitive", length: 16 });
      expect(await env.reveal("session:3f9a1c7e88aa4b21")).toMatchObject({ value: { type: "string", piece: { text: "a-secret-session" } }, hidden: null, masked: 0 });
    });

    test("a hash of 400 fields, small enough to answer whole, comes in parts, each field once", async () => {
      await app.hset("big:hash", Object.fromEntries(Array.from({ length: 400 }, (_, index) => [`f${index}`, `v${index}`])));
      const names: string[] = [];
      let part: string | undefined;
      let parts = 0;
      do {
        const answer = await env.readKey("big:hash", part);
        names.push(...(answer.value as { fields: Array<{ name: { text: string } }> }).fields.map(({ name }) => name.text));
        part = answer.next ?? undefined;
        parts += 1;
      } while (part);
      expect([parts, names.length, new Set(names).size]).toEqual([8, 400, 400]);
      await app.del("big:hash");
    });

    test("large hashes and sets, walked with the engine's own cursor, give every element", async () => {
      await app.hset("huge:hash", Object.fromEntries(Array.from({ length: 1500 }, (_, index) => [`f${index}`, "v"])));
      await app.sadd("huge:set", ...Array.from({ length: 1500 }, (_, index) => `member-${index}`));
      for (const [name, key] of [["huge:hash", "fields"], ["huge:set", "members"]] as const) {
        const seen = new Set<string>();
        const { key_ref } = await env.find(name);
        let part: string | null = null;
        do {
          const answer: { value: Record<string, Array<{ text?: string; name?: { text: string } }>>; next: string | null } = await env.read("read-key", { key_ref, ...(part ? { part } : {}) });
          const elements = answer.value[key]!;
          expect(elements.length).toBeLessThanOrEqual(50);
          for (const element of elements) seen.add(element.name?.text ?? element.text!);
          part = answer.next;
        } while (part);
        expect([name, seen.size]).toEqual([name, 1500]);
      }
      await app.del("huge:hash", "huge:set");
    });

    test("looking does not change the idle time, nor what the engine counts as hits", async () => {
      await Bun.sleep(2100);
      const before = Number(await app.object("IDLETIME", "feature:new-checkout"));
      expect(before).toBeGreaterThanOrEqual(2);
      await env.readKey("feature:new-checkout");
      await env.readKey("feature:new-checkout");
      await env.read("sample-keys");
      expect(Number(await app.object("IDLETIME", "feature:new-checkout"))).toBeGreaterThanOrEqual(before);
    });

    test("names and values that are not text", async () => {
      const name = Buffer.from([0x62, 0x69, 0x6e, 0x3a, 0xff, 0x00, 0x01]);
      await app.set(name, Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00]));
      await app.set("page:gz", gzipSync("password=hunter2 and more"));
      await app.set("page:java", Buffer.from([0xac, 0xed, 0x00, 0x05, 0x74]));
      const { keys } = await env.read<ScanAnswer>("scan-keys", { match: "bin:*" });
      expect(keys.map((key) => key.label)).toEqual([expect.stringMatching(/^bin:\\xff\\x00\\x01 #[0-9a-f]{8}$/)]);
      expect(await env.read("read-key", { key_ref: keys[0]!.key_ref })).toMatchObject({ hidden: "binary", length: 5, value: { type: "string", piece: { text: null, bytes: 5, format: "binary" } } });
      expect(await env.read("reveal-key", { key_ref: keys[0]!.key_ref }, { key_label: keys[0]!.label })).toMatchObject({ hidden: null, value: { piece: { text: "deadbeef00", format: "binary" } } });
      expect(await env.readKey("page:gz")).toMatchObject({ hidden: "binary", value: { piece: { text: null, format: "gzip" } } });
      expect(await env.readKey("page:java")).toMatchObject({ value: { piece: { text: null, format: "java" } } });
      await app.del(name, "page:gz", "page:java");
    });

    test("a long string: its first 64 KB, and the rest only to a reveal, no character cut in half", async () => {
      const text = "año ".repeat(40_000);
      await app.set("long:text", text);
      const answer = await env.readKey("long:text");
      expect(answer).toMatchObject({ length: Buffer.byteLength(text), next: null, value: { piece: { cut: true } } });
      let revealed = "";
      let part: string | undefined;
      do {
        const { value, next } = await env.reveal("long:text", part);
        revealed += (value as { piece: { text: string } }).piece.text;
        part = next ?? undefined;
      } while (part);
      expect(revealed === text).toBe(true);
      await app.del("long:text");
    });

    test("fifty elements of 1 MB: as many as fit, never the 50 MB", async () => {
      const pipeline = app.pipeline();
      for (let index = 0; index < 50; index += 1) pipeline.rpush("heavy:list", "x".repeat(1024 * 1024));
      for (let index = 0; index < 20; index += 1) pipeline.hset("heavy:hash", `field${index}`, "x".repeat(1024 * 1024));
      await pipeline.exec();
      const list = await env.readKey("heavy:list");
      const { items } = list.value as { items: Array<{ text: string; bytes: number; cut: boolean }> };
      expect([items.length, list.next]).toEqual([1, "1"]);
      expect(items[0]).toMatchObject({ bytes: 1024 * 1024, cut: true });
      // Cut, and all of it one piece: nothing of it can be told harmless.
      expect(items[0]!.text).toBe("[masked]");
      expect(((await env.reveal("heavy:list")).value as { items: Array<{ text: string }> }).items[0]!.text.length).toBe(4096);
      // A hash says the size of each value before it is asked for.
      const hash = await env.readKey("heavy:hash");
      for (const { name, value } of (hash.value as { fields: Array<{ name: { text: string }; value: object }> }).fields) {
        expect(name.text).toMatch(/^field/);
        expect(value).toEqual({ text: null, bytes: 1024 * 1024, cut: true, format: null });
      }
      expect(Math.max(...env.logged.join("\n").matchAll(/(\d+) bytes received/g).map((match) => Number(match[1])))).toBeLessThan(3 * 1024 * 1024);
      await app.del("heavy:list", "heavy:hash");
    });

    test("sample-keys: what each key holds, the largest first", async () => {
      await app.set("large", "x".repeat(50_000));
      const sample = await env.read<SampleAnswer>("sample-keys");
      expect(sample.keys[0]).toMatchObject({ label: "large" });
      expect(sample).toMatchObject({ cursor: "0", stopped_by: "end", walked: await app.dbsize() });
      // Of every key it went through, whatever the search.
      const searched = await env.read<SampleAnswer>("sample-keys", { match: "tags" });
      expect(searched.keys.map((key) => key.label)).toEqual(["tags"]);
      expect(searched.bytes).toBe(sample.bytes!);
      expect((await env.read<SampleAnswer>("sample-keys", { type: "zset" })).keys.map((key) => key.label)).toEqual(["ranking"]);
      await app.del("large");
    });

    test("delete-key: deleted, already gone, and another type now", async () => {
      await app.set("temp:1", "x");
      const { key_ref, label: key_label, type } = await env.find("temp:1");
      const parameters = { key_ref, key_label, type };
      expect(await env.remove(parameters)).toMatchObject({ status: "success", results: { status: "deleted" } });
      expect(await app.exists("temp:1")).toBe(0);
      expect(await env.remove(parameters)).toMatchObject({ status: "success", results: { status: "already_gone" } });
      await app.rpush("temp:1", "now a list");
      expect(await env.remove(parameters)).toMatchObject({ status: "failed", results: { status: "failed", error: { code: "KEY_CHANGED" } } });
      expect(await app.exists("temp:1")).toBe(1);
      await app.del("temp:1");
    });

    test("keys in another database are counted, so that none in this one is not an empty cache", async () => {
      expect(await env.read<ScanAnswer>("scan-keys")).toMatchObject({ other_keys: 0 });
      const other = app.duplicate({ db: 1 });
      await other.mset("a", "1", "b", "2");
      expect(await env.read<CacheInfoAnswer>("cache-info")).toMatchObject({ keys: 8, other_keys: 2 });
      for (const slug of ["scan-keys", "sample-keys"] as const) expect(await env.read<ScanAnswer>(slug)).toMatchObject({ total: 8, other_keys: 2 });
      await other.flushdb();
      other.disconnect();
    });

    test("two keys that hide different things have different names, and a delete asked with the other's is refused", async () => {
      await app.mset("user:ana@example.com", "a", "user:bob@example.com", "b");
      const [ana, bob] = [await env.find("user:ana@example.com"), await env.find("user:bob@example.com")];
      expect(ana.label).toMatch(/^user:\[masked email\] #[0-9a-f]{8}$/);
      expect(ana.label).not.toBe(bob.label);
      expect((await env.readKey("user:ana@example.com")).summary.label).toBe(ana.label);
      expect(await env.remove({ key_ref: ana.key_ref, key_label: bob.label, type: "string" })).toMatchObject({ status: "failed", results: { error: { code: "KEY_LABEL_MISMATCH" } } });
      expect(await app.exists("user:ana@example.com", "user:bob@example.com")).toBe(2);
      expect(await env.remove({ key_ref: ana.key_ref, key_label: ana.label, type: "string" })).toMatchObject({ status: "success" });
      expect(await app.exists("user:bob@example.com")).toBe(1);
      await app.del("user:bob@example.com");
    });

    test("what a person without the secrets reads, of ordinary cache contents", async () => {
      const secret = "3f9a1c7e52d04b8e";
      await app.set("php:user", `a:1:{s:8:"password";s:16:"${secret}";}`);
      await app.set("http:last", `Authorization: Basic ${secret}`);
      await app.sadd("online", `session:${secret}`, "swordfish-club");
      await app.hset("login", { session: "swordfish", card: "4111111111111111", [`k${secret}`]: "x" });
      await app.rpush("jobs", `${"word ".repeat(818)}${secret}`);
      await app.set("json:card", '{"number":4111111111111111,"plan":"pro"}');
      await app.set("authtoken:swordfish", "swordfish");
      for (const name of ["php:user", "http:last", "online", "login", "jobs", "json:card", "authtoken:swordfish"]) {
        const answer = await env.readKey(name);
        // The start is enough: the list's element is cut inside the secret.
        expect([name, JSON.stringify(answer.value).match(/3f9a|4111|swordfish"/)]).toEqual([name, null]);
        expect(JSON.stringify((await env.reveal(name)).value)).toMatch(/3f9a|4111|swordfish/);
      }
      expect((await env.readKey("json:card")).value).toMatchObject({ piece: { text: '{"number":"[masked]","plan":"pro"}' } });
      await app.del("php:user", "http:last", "online", "login", "jobs", "json:card", "authtoken:swordfish");
    });

    test("codes, scores and records without the secrets: what names a value hides it, wherever it is", async () => {
      await app.mset("2fa:ana", "482913", "verification_code:ana", '{"code":482913,"attempts":0}', "login:ana", "482913", "views:home", "482913");
      await app.hset("mfa:ana", { code: "482913" });
      await app.hset("setting:1", { name: "smtp_password", value: "correcthorse", owner: "correcthorse" });
      await app.hset("setting:2", { name: "Ana", code: "482913", value: "482913", product: "1042" });
      await app.hset("job:1", { type: "reset", city: "Rosario", total: "129900", sms: "482913", note: "482913", value: "swordfish" });
      await app.xadd("job:log", "1-1", "type", "reset", "city", "Rosario", "value", "swordfish");
      await app.xadd("setting:log", "1-1", "name", "smtp_password", "value", "correcthorse");
      await app.zadd("callers", 5491155551234, "ana", 1155551234, "bob", 1798452000, "eva", 42, "leo");
      try {
        for (const name of ["2fa:ana", "verification_code:ana", "mfa:ana"]) expect(await env.readKey(name)).toMatchObject({ value: null, hidden: "sensitive", summary: { sensitive: true } });
        for (const name of ["login:ana", "setting:1", "setting:2", "setting:log"]) expect([name, JSON.stringify((await env.readKey(name)).value).match(/482913|correcthorse/)]).toEqual([name, null]);
        const fields = ((await env.readKey("setting:2")).value as { fields: Array<{ name: { text: string }; value: { text: string } }> }).fields;
        expect(Object.fromEntries(fields.map(({ name, value }) => [name.text, value.text]))).toEqual({ name: "Ana", code: "[masked]", value: "[masked]", product: "1042" });
        // What says only that something is reset hides what could be its code, and not the rest.
        expect((await env.readKey("job:1")).value).toMatchObject({ fields: expect.arrayContaining([["city", "Rosario"], ["total", "129900"], ["sms", "[masked]"], ["note", "[masked]"], ["value", "[masked]"]].map(([name, value]) => ({ name: expect.objectContaining({ text: name }), value: expect.objectContaining({ text: value }) }))) });
        expect(JSON.stringify((await env.readKey("job:log")).value)).toMatch(/^(?!.*swordfish).*Rosario/);
        // Its name says that it is a count.
        expect((await env.readKey("views:home")).value).toMatchObject({ piece: { text: "482913" } });
        const scores = async (read: Promise<{ value: unknown }>) => Object.fromEntries(((await read).value as { members: Array<{ member: { text: string }; score: string }> }).members.map(({ member, score }) => [member.text, score]));
        expect(await scores(env.readKey("callers"))).toEqual({ ana: "[masked]", bob: "[masked]", eva: "1798452000", leo: "42" });
        expect((await env.readKey("callers")).masked).toBe(2);
        expect(await scores(env.reveal("callers"))).toEqual({ ana: "5491155551234", bob: "1155551234", eva: "1798452000", leo: "42" });
      } finally {
        await app.del("2fa:ana", "verification_code:ana", "login:ana", "views:home", "mfa:ana", "setting:1", "setting:2", "setting:log", "job:1", "job:log", "callers");
      }
    });

    test("a record of large values comes whole, or shows nothing where another part could name it", async () => {
      const long = "word ".repeat(400);
      await app.hset("record:long", { ...Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`note${"x".repeat(index % 9)}_${index}`, long])), name: "smtp_password", value: "correcthorse" });
      await app.hset("record:heavy", { ...Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`note_${index}`, "word ".repeat(12_000)])), name: "smtp_password", value: "correcthorse" });
      try {
        for (const name of ["record:long", "record:heavy"]) {
          const seen: string[] = [];
          let part: string | undefined;
          do {
            const answer = await env.readKey(name, part);
            seen.push(JSON.stringify(answer.value));
            part = answer.next ?? undefined;
          } while (part);
          expect([name, seen.join("").includes("correcthorse"), seen.join("").includes('"text":"value"')]).toEqual([name, false, true]);
        }
      } finally {
        await app.del("record:long", "record:heavy");
      }
    });

    test("a key that is gone is KEY_NOT_FOUND", async () => {
      await app.set("temp:2", "x");
      const { key_ref } = await env.find("temp:2");
      await app.del("temp:2");
      await expect(env.read("read-key", { key_ref })).rejects.toThrow("KEY_NOT_FOUND");
    });
  });
}
