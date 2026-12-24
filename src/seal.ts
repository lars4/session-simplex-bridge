import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

// AES-256-GCM. The key is derived from the SimpleX database passphrase, which is in the Keychain.

const MAGIC = Buffer.from("SSB1");

export function stateKey(secret: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, "", "session-simplex-bridge state", 32));
}

export function seal(text: string, key: Buffer): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), data]);
}

export function open(sealed: Buffer, key: Buffer): string {
  if (sealed.length < 32 || !sealed.subarray(0, 4).equals(MAGIC)) throw new Error("not a bridge state file");
  const d = createDecipheriv("aes-256-gcm", key, sealed.subarray(4, 16));
  d.setAuthTag(sealed.subarray(16, 32));
  try {
    return Buffer.concat([d.update(sealed.subarray(32)), d.final()]).toString("utf8");
  } catch {
    throw new Error("wrong key or damaged file");
  }
}
