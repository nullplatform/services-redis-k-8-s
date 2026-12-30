/**
 * `delete-key`: the browser's one write, a durable link action. service-api creates it (an approval configured
 * on `service:action:create` may hold it first); once it is `pending`, the notification reaches this worker:
 *
 *   `{ id, action: "service:action:create" | "service:action:update", specification: { id, slug: "delete-key" },
 *      link: { id, ... }, parameters, ... }`
 *
 * It only says WHICH action this is: the action, its specification and its parameters are read back from
 * service-api. The action shows a masked name, sent by the page; the worker opens the reference, masks the name
 * itself and compares, so an approver never accepts one key and deletes another.
 *
 * An action runs once. service-api adds each message to the ones the action has, so the claim is a message with this
 * run's name: read `pending`, PATCH `in_progress` with it, and read back: only the run whose claim is the first goes on.
 * A claim with no clear answer is looked for until it shows (CLAIM_READS_MS), and nothing is deleted before it does, nor
 * after the action was seen cancelled or ended meanwhile.
 */
import { randomUUID } from "node:crypto";
import type { Browser } from "./browser";
import type { ResolveConnection } from "./connection";
import { codeOf, describeError, logText } from "./errors";
import { checkPermission } from "./permission";
import { type Link, type LinkAction, type LinkActionReport, type Platform, REPORT_RETRY_MS, isRefusal } from "./platform";
import { CommandError, DELETE_ACTION, type DeleteRequest, ID, isSyncSpecification, parseDeleteRequest, record } from "./protocol";
import type { Permissions } from "./settings";

/**
 * How long to wait before each time a claim is read back: the first lets it settle, the others are for one that is not
 * stored yet. A minute in all, since a request may still be at work in service-api after its caller gave up.
 */
export const CLAIM_READS_MS: readonly number[] = [1_000, 2_000, 3_000, ...Array<number>(11).fill(5_000)];

/** By its specification's slug alone: a notification without a valid action or link is the handler's to refuse. */
export const isDeletePayload = (payload: Record<string, unknown>): boolean => record(payload.specification)?.slug === DELETE_ACTION;

export interface DeleteOutcome {
  action_id: string;
  status: "success" | "failed" | "ignored";
  code?: string;
  message: string;
}
export type DeleteHandler = (payload: Record<string, unknown>) => Promise<DeleteOutcome>;

export interface DeleteOptions {
  platform: Platform;
  browser: Browser;
  resolveConnection: ResolveConnection;
  permissions: Permissions;
  log?: (text: string) => void;
  claimReadsMs?: readonly number[];
  reportRetryMs?: readonly number[];
}

const message = (level: "info" | "error", text: string) => ({ level, message: text, timestamp: Date.now() });

/** The message that claims an action for a run. */
const CLAIM = "deleting the key, run ";

const DONE = { deleted: "the key was deleted", already_gone: "the key was not in the cache any more" };

/** The cache stopped answering: the delete may have been done. */
const UNSURE = new Set(["CACHE_TIMEOUT", "CACHE_UNREACHABLE"]);

function failed(error: unknown): LinkActionReport {
  const { code, message: words } = describeError(error);
  const text = UNSURE.has(code) ? `${words}; the key may or may not have been deleted: search for it` : words;
  return { status: "failed", results: { status: "failed", message: text, error: { code } }, messages: [message("error", `${code}: ${text}`)] };
}

export function createDeleteHandler({ platform, browser, resolveConnection, permissions, log = (text: string) => console.error(text), claimReadsMs = CLAIM_READS_MS, reportRetryMs = REPORT_RETRY_MS }: DeleteOptions): DeleteHandler {
  // Taken before the first await: a second delivery while this process works on the first is turned away.
  const running = new Set<string>();
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  async function verify(linkId: string, actionId: string): Promise<{ link: Link; request: DeleteRequest; createdBy: string }> {
    const action = await platform.getLinkAction(linkId, actionId);
    if (action.status !== "pending") throw new CommandError(`action ${actionId} is not pending`, 409, "ACTION_NOT_PENDING");
    // service-api reads an action by its id alone: the link in the path only authorizes the read.
    if (String(action.link_id ?? "") !== linkId) throw new CommandError(`action ${actionId} is not an action of link ${linkId}`, 403, "NOT_A_DELETE_ACTION");
    const link = await platform.getLink(linkId);
    if (!link.specification_id) throw new CommandError(`link ${linkId} names no specification`, 409, "LINK_NOT_READY");
    const specification = (await platform.listLinkActionSpecifications(link.specification_id)).find((spec) => spec.id === action.specification_id);
    if (specification?.slug !== DELETE_ACTION) throw new CommandError(`action ${actionId} is not the link's ${DELETE_ACTION} action`, 403, "NOT_A_DELETE_ACTION");
    if (isSyncSpecification(specification)) throw new CommandError(`action ${actionId} is synchronous: it runs only through its execute call`, 409, "ACTION_IS_SYNC");
    if (link.status !== "active" && link.status !== "updating") throw new CommandError(`link ${linkId} is not active`, 409, "LINK_NOT_READY");
    // A run leaves its claim or a refusal in `results`, and service-api merges results: no PATCH removes them.
    // A pending action with results already ran.
    if (Object.keys(record(action.results) ?? {}).length) throw new CommandError(`action ${actionId} already ran`, 409, "ACTION_ALREADY_RUN");
    if (typeof action.created_by !== "string" || !action.created_by) throw new CommandError(`action ${actionId} names no user who created it`, 403, "DELETE_ACCESS_DENIED");
    return { link, request: parseDeleteRequest(action.parameters), createdBy: action.created_by };
  }

  async function claim(linkId: string, actionId: string, token: string): Promise<boolean> {
    if ((await platform.getLinkAction(linkId, actionId)).status !== "pending") return false;
    const claimed = `${CLAIM}${token}`;
    try {
      await platform.updateLinkAction(linkId, actionId, { status: "in_progress", results: { claim: token }, messages: [message("info", claimed)] });
    } catch (error) {
      // With no clear answer it may have been stored, or be stored later: what is read back says so. It is not sent
      // again: the first one could then arrive when the run is over, and open the action again.
      if (isRefusal(error)) throw error;
    }
    let unread: unknown;
    // How the action was ended while the claim was on its way: nothing is deleted from then on.
    let endedAs: "success" | "failed" | "cancelled" | undefined;
    for (const pause of claimReadsMs) {
      await wait(pause);
      let after: LinkAction;
      try {
        after = await platform.getLinkActionWithMessages(linkId, actionId);
        unread = undefined;
      } catch (error) {
        if (isRefusal(error)) throw error;
        unread = error;
        continue;
      }
      const claims = (after.messages ?? []).map(({ message: text }) => text).filter((text) => text?.startsWith(CLAIM));
      if (!claims.includes(claimed)) {
        if (after.status !== "pending" && after.status !== "in_progress") endedAs = after.status === "success" || after.status === "failed" ? after.status : "cancelled";
        continue;
      }
      const ended = record(after.results)?.status;
      if (endedAs !== undefined && ended === undefined) {
        // The late claim opened the action again: it goes back to how it was.
        if (after.status === "in_progress") await platform.updateLinkAction(linkId, actionId, { status: endedAs });
        return false;
      }
      if (claims[0] === claimed && ended === undefined) return after.status === "in_progress";
      // Another run was first. If it is over, this claim opened the action again: it goes back to how that one ended.
      if (after.status === "in_progress" && typeof ended === "string") await platform.updateLinkAction(linkId, actionId, { status: ended === "failed" ? "failed" : "success" });
      return false;
    }
    if (unread) throw unread;
    return false;
  }

  /** Tried again after a passing error: this report is the only thing that tells the requester. */
  async function report(linkId: string, actionId: string, outcome: LinkActionReport): Promise<DeleteOutcome> {
    const { status, message: text, error } = outcome.results as { status: string; message: string; error?: { code: string } };
    const code = error?.code;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await platform.updateLinkAction(linkId, actionId, outcome);
        log(`[cache-browser] ${DELETE_ACTION} ${actionId} ${code ?? status}`);
        return { action_id: actionId, status: outcome.status as "success" | "failed", ...(code ? { code } : {}), message: text };
      } catch (raised) {
        const pause = reportRetryMs[attempt];
        if (pause === undefined) {
          log(`[cache-browser] ${DELETE_ACTION} ${actionId} ${code ?? status}, but it could not be reported: ${logText(raised)}`);
          return { action_id: actionId, status: outcome.status as "success" | "failed", code: "REPORT_FAILED", message: `${text}, but the action could not be updated` };
        }
        await wait(pause);
      }
    }
  }

  async function run(linkId: string, actionId: string): Promise<DeleteOutcome> {
    const ignored = (code: string): DeleteOutcome => {
      log(`[cache-browser] ${DELETE_ACTION} ${actionId} left alone: ${code}`);
      return { action_id: actionId, status: "ignored", code, message: `left alone: ${code}` };
    };
    let verified: Awaited<ReturnType<typeof verify>>;
    try {
      verified = await verify(linkId, actionId);
    } catch (error) {
      const code = codeOf(error);
      // Any run would refuse these the same way: reported, without a claim. The rest is not provably this worker's to end.
      return code === "BAD_REQUEST" || code === "DELETE_ACCESS_DENIED" ? report(linkId, actionId, failed(error)) : ignored(code);
    }
    try {
      if (!(await claim(linkId, actionId, randomUUID()))) return ignored("CLAIM_LOST");
    } catch (error) {
      return ignored(codeOf(error));
    }
    let outcome: LinkActionReport;
    try {
      const { link, request, createdBy } = verified;
      // After the claim, so that only the run that holds the action reports a refusal.
      await checkPermission(platform, { link, linkId, userId: createdBy, permission: permissions.delete, refusal: "DELETE_ACCESS_DENIED" });
      const done = await browser.remove(await resolveConnection(link), linkId, request, actionId);
      outcome = { status: "success", results: { status: done, message: DONE[done] }, messages: [message("info", DONE[done])] };
    } catch (error) {
      outcome = failed(error);
    }
    return report(linkId, actionId, outcome);
  }

  return async (payload) => {
    const actionId = typeof payload.id === "string" && ID.test(payload.id) ? payload.id : "";
    const linkId = record(payload.link)?.id;
    if (!actionId || typeof linkId !== "string" || !ID.test(linkId)) return { action_id: actionId, status: "ignored", code: "BAD_REQUEST", message: "the notification names no valid action or link" };
    if (running.has(actionId)) return { action_id: actionId, status: "ignored", code: "ALREADY_TAKEN", message: "this worker is already running the action" };
    running.add(actionId);
    try {
      return await run(linkId, actionId);
    } finally {
      running.delete(actionId);
    }
  };
}
