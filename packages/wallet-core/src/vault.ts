import { fromHex, toHex } from "./hex.ts";

/**
 * What the wallet stores: the 24-word phrase, encrypted with AES-256-GCM under a key derived from
 * the password by PBKDF2-SHA-256. Everything else (seeds, keys) is re-derived on unlock.
 */
export interface VaultFile {
  v: 1;
  kdf: "PBKDF2-SHA256";
  iterations: number;
  salt: string;
  iv: string;
  ciphertext: string;
}

/** OWASP's 2023 floor for PBKDF2-SHA-256. */
export const ITERATIONS = 600_000;
const MIN_PASSWORD = 10;

export class WrongPassword extends Error {
  constructor() {
    super("wrong password");
    this.name = "WrongPassword";
  }
}

async function keyFrom(password: string, salt: Uint8Array<ArrayBuffer>, iterations: number) {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function sealVault(secret: string, password: string, iterations = ITERATIONS): Promise<VaultFile> {
  if (password.length < MIN_PASSWORD) throw new Error(`the password needs at least ${MIN_PASSWORD} characters`);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await keyFrom(password, salt, iterations);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(secret));
  return { v: 1, kdf: "PBKDF2-SHA256", iterations, salt: toHex(salt), iv: toHex(iv), ciphertext: toHex(new Uint8Array(ct)) };
}

/** The secret, or WrongPassword: GCM's tag fails for a wrong password and for a tampered file alike. */
export async function openVault(file: VaultFile, password: string): Promise<string> {
  if (file.v !== 1 || file.kdf !== "PBKDF2-SHA256") throw new Error("unknown vault format");
  const key = await keyFrom(password, fromHex(file.salt), file.iterations);
  try {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromHex(file.iv) }, key, fromHex(file.ciphertext));
    return new TextDecoder().decode(pt);
  } catch {
    throw new WrongPassword();
  }
}
