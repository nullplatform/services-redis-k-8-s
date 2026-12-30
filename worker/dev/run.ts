/**
 * DEVELOPMENT ONLY: one action, all the way: created and executed as the page does, run by the worker process
 * against the local Redis (dev/caches.ts up), and its sealed answer opened. Prints the answer as JSON.
 *
 *   bun dev/run.ts cache-info
 *   bun dev/run.ts scan-keys '{"match":"user:*","limit":5}'
 *   bun dev/run.ts read-key user:1                      by name: it scans for the reference first
 *   CACHE_BROWSER_DEV_WORKER=dist/worker bun dev/run.ts cache-info        the compiled worker
 */
import type { ReadActionSlug, ScanAnswer } from "../src/protocol";
import { type Sealed, type SealedPayload, createReplyKey, openSealed } from "../src/seal";
import { serve } from "./serve";

const LINK = "0a6f2c1e-58c3-4f0b-9d57-1b1f6f3a4c01";

/** One read through a stand-in's URL, as the page does it. */
export async function roundTrip(url: string, slug: ReadActionSlug, input: Record<string, unknown> = {}, parameters: Record<string, unknown> = {}): Promise<SealedPayload> {
  const call = async (path: string, body?: unknown) => {
    const response = await fetch(`${url}${path}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const answer = (await response.json()) as Record<string, unknown>;
    if (!response.ok) throw new Error(`${path} answered HTTP ${response.status}: ${String(answer.message)}`);
    return answer;
  };
  const link = await call(`/link/${LINK}`);
  const { results } = (await call(`/link_specification/${String(link.specification_id)}/action_specification`)) as { results: Array<{ id: string; slug: string }> };
  const { id } = (await call(`/link/${LINK}/action`, { specification_id: results.find((spec) => spec.slug === slug)?.id, parameters })) as { id: string };
  const { privateKey, replyKey } = createReplyKey();
  const answer = (await call(`/link/${LINK}/action/${id}/execute`, { execution_input: { reply_key: replyKey, ...input } })).results as { sealed?: Sealed; error?: { code: string } };
  if (!answer.sealed) throw new Error(`no sealed answer: ${answer.error?.code}`);
  return openSealed(answer.sealed, privateKey, id);
}

if (import.meta.main) {
  const [slug, argument = "{}"] = process.argv.slice(2) as [ReadActionSlug, string?];
  const serving = await serve({ binary: process.env.CACHE_BROWSER_DEV_WORKER });
  try {
    let answer: SealedPayload;
    if (argument.startsWith("{")) answer = await roundTrip(serving.url, slug, JSON.parse(argument) as Record<string, unknown>);
    else {
      const found = await roundTrip(serving.url, "scan-keys", { match: argument.replace(/[*?[\]\\]/g, "\\$&") });
      const key = found.ok ? (found.data as ScanAnswer).keys[0] : undefined;
      if (!key?.key_ref) throw new Error("no key has that name");
      answer = await roundTrip(serving.url, slug, { key_ref: key.key_ref }, slug === "reveal-key" ? { key_label: key.label } : {});
    }
    console.log(JSON.stringify(answer, null, 2));
  } finally {
    serving.stop();
  }
}
