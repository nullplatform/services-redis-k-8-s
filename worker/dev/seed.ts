/** Sample keys for the local stand-in: `bun dev/seed.ts` empties the dev Redis (dev/caches.ts) and fills it. */
import { gzipSync } from "node:zlib";
import { Redis } from "ioredis";
import { CACHES } from "./caches";
import { PASSWORDS } from "./service";

export async function seed(): Promise<number> {
  const redis = new Redis({ host: "127.0.0.1", port: CACHES.redis.port, password: PASSWORDS.app });
  await redis.flushall();
  const pipeline = redis.pipeline();
  for (let user = 1; user <= 400; user += 1) {
    pipeline.hset(`user:${user}`, { name: `User ${user}`, email: `user${user}@example.com`, plan: user % 3 ? "free" : "pro" });
    pipeline.set(`user:${user}:cart`, JSON.stringify({ items: user % 7, total: user * 3.5, coupon: null }), "EX", 3600 + user);
    pipeline.set(`shop:session:${Bun.hash(`session ${user}`).toString(16).padStart(16, "0")}`, JSON.stringify({ user, csrf: "do-not-show" }), "EX", 1800);
  }
  for (let page = 1; page <= 150; page += 1) pipeline.set(`page:/products/${page}`, `<html>${"<p>product</p>".repeat(page * 20)}</html>`, "EX", 300);
  pipeline.rpush("queue:emails", ...Array.from({ length: 230 }, (_, index) => JSON.stringify({ job: index, to: `user${index}@example.com` })));
  pipeline.zadd("ranking:weekly", ...Array.from({ length: 120 }, (_, index) => [index * 7, `user:${index}`]).flat());
  pipeline.sadd("features:enabled", "new-checkout", "dark-mode", "fast-search");
  for (let index = 1; index <= 60; index += 1) pipeline.xadd("events:login", `${index}-1`, "user", `${index}`, "result", index % 9 ? "ok" : "denied");
  pipeline.set("report:compressed", gzipSync("not shown as text"));
  pipeline.set("export:large", "row,of,data\n".repeat(20_000));
  pipeline.set("config:big-forgotten", "x".repeat(2_000_000));
  await pipeline.exec();
  const keys = await redis.dbsize();
  redis.disconnect();
  return keys;
}

if (import.meta.main) console.log(`${await seed()} keys`);
