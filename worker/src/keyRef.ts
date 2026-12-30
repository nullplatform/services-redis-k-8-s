/**
 * `key_ref`: a key's name, encrypted. The name of a session key can be the credential itself, so the page,
 * the action's parameters and an approval name a key by this reference and never by its name.
 *
 *   key_ref = base64url(iv | ciphertext | tag), AES-256-GCM, with the link's id as authenticated data
 *
 * A reference opens only on the link it was made for. The IV is an HMAC of the link and the name, so one key
 * always has the same reference on a link, and two names never share an IV. The keys come from
 * CACHE_BROWSER_KEY_SECRET, the same in every replica; changing it makes every earlier reference
 * KEY_REF_INVALID.
 *
 * `label`: the name as a person sees it, in the list, in the page's dialog and in an approval. Two names can hide
 * different things and look the same (`user:[masked email]`), so one that does not say everything ends in a mark of
 * its own, ` #3f9a1c7e`: an HMAC of the link and the name, which tells two keys apart and cannot be worked back.
 */
import { createCipheriv, createDecipheriv, createHmac, hkdfSync } from "node:crypto";
import type { KeyName } from "./names";
import { CommandError } from "./protocol";
import { SettingError } from "./settings";

export const KEY_SECRET = "CACHE_BROWSER_KEY_SECRET";
/** A longer name gets no reference: it would not fit in the 4,096 bytes an execution's input may hold. */
export const KEY_NAME_MAX_BYTES = 2_048;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface KeyRefs {
  /** The reference, or null for a name too long to have one. */
  make(linkId: string, name: Buffer): string | null;
  /** The name; KEY_REF_INVALID for anything not made with this secret for this link. */
  open(linkId: string, ref: string): Buffer;
  /** The name as it is shown, with its mark when it hides something. */
  label(linkId: string, name: Buffer, known: KeyName): string;
}

/** What a mark looks like: a key whose own name ends like one gets another, so that no name can pass for a marked one. */
const MARK = / #[0-9a-f]{8}$/;

export function createKeyRefs(secret: string | undefined): KeyRefs {
  const text = secret?.trim() ?? "";
  // 32 bytes, in base64 (either alphabet) or hex, as `openssl rand -base64 32` and `-hex 32` print them.
  const root = /^[0-9a-f]{64}$/i.test(text) ? Buffer.from(text, "hex") : Buffer.from(text, "base64");
  if (root.length !== 32) throw new SettingError(`${KEY_SECRET} must be 32 random bytes in base64 or hex (openssl rand -base64 32)`);
  const derive = (use: string) => Buffer.from(hkdfSync("sha256", root, Buffer.alloc(0), `np-cache-browser/${use}/v1`, 32));
  const macKey = derive("iv");
  const encryptionKey = derive("key-ref");
  const markKey = derive("mark");
  const invalid = () => new CommandError("key_ref is not a reference to a key of this link", 400, "KEY_REF_INVALID");
  return {
    make(linkId, name) {
      if (name.length > KEY_NAME_MAX_BYTES) return null;
      const iv = createHmac("sha256", macKey).update(linkId).update("\0").update(name).digest().subarray(0, IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", encryptionKey, iv);
      cipher.setAAD(Buffer.from(linkId));
      return Buffer.concat([iv, cipher.update(name), cipher.final(), cipher.getAuthTag()]).toString("base64url");
    },
    open(linkId, ref) {
      const bytes = Buffer.from(ref, "base64url");
      if (bytes.length < IV_BYTES + TAG_BYTES || bytes.toString("base64url") !== ref) throw invalid();
      const decipher = createDecipheriv("aes-256-gcm", encryptionKey, bytes.subarray(0, IV_BYTES));
      decipher.setAAD(Buffer.from(linkId));
      decipher.setAuthTag(bytes.subarray(-TAG_BYTES));
      try {
        return Buffer.concat([decipher.update(bytes.subarray(IV_BYTES, -TAG_BYTES)), decipher.final()]);
      } catch {
        throw invalid();
      }
    },
    label(linkId, name, { label }) {
      if (name.equals(Buffer.from(label)) && !MARK.test(label)) return label;
      return `${label} #${createHmac("sha256", markKey).update(linkId).update("\0").update(name).digest("hex").slice(0, 8)}`;
    },
  };
}
