import type { Link, Platform } from "./platform";
import { PlatformError } from "./platform";
import { CommandError } from "./protocol";

/**
 * The user who created the action holds a permission at the link's own NRN. service-api does not check it:
 * anyone with `service:action:create` on the link can create the action. A check that cannot be made refuses.
 */
export async function checkPermission(platform: Platform, { link, linkId, userId, permission, refusal }: { link: Link; linkId: string; userId: string; permission: string; refusal: string }): Promise<void> {
  if (typeof link.entity_nrn !== "string" || !link.entity_nrn) throw new CommandError(`link ${linkId} has no NRN to check permissions at`, 403, refusal);
  let granted: boolean;
  try {
    granted = await platform.isActionGranted(userId, permission, link.entity_nrn);
  } catch (error) {
    if (error instanceof PlatformError && error.code === "NO_CREDENTIALS") throw error;
    throw new PlatformError(`the permissions on link ${linkId} could not be checked`, 502, "PERMISSION_CHECK_FAILED");
  }
  if (!granted) throw new CommandError(`this needs ${permission} on the link`, 403, refusal);
}
