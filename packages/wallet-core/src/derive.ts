import { mnemonicToSeedWebcrypto, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256, sha512 } from "@noble/hashes/sha2.js";
import { toHex } from "./hex.ts";

/**
 * Devnet phrases: 24 words of the BIP-39 English list over 256 bits of entropy, but the 8-bit
 * checksum is SHA-256 over "spq-devnet" and the entropy instead of over the entropy alone. A real
 * wallet's BIP-39 phrase therefore never validates here (we refuse it explicitly), and a devnet
 * phrase does not open a real wallet.
 */
const TAG = new TextEncoder().encode("spq-devnet");

function checksum(entropy: Uint8Array): number {
  const m = new Uint8Array(TAG.length + entropy.length);
  m.set(TAG);
  m.set(entropy, TAG.length);
  return sha256(m)[0];
}

/** The devnet phrase of 32 bytes of entropy. */
export function encode(entropy: Uint8Array): string {
  let bits = 0n;
  for (const b of entropy) bits = (bits << 8n) | BigInt(b);
  bits = (bits << 8n) | BigInt(checksum(entropy));
  const words: string[] = [];
  for (let i = 23; i >= 0; i--) words.push(wordlist[Number((bits >> BigInt(11 * i)) & 2047n)]);
  return words.join(" ");
}

/** The 32 bytes of entropy of a devnet phrase, or null if a word or the checksum is wrong. */
function decode(words: string[]): Uint8Array | null {
  let bits = 0n;
  for (const w of words) {
    const i = wordlist.indexOf(w);
    if (i < 0) return null;
    bits = (bits << 11n) | BigInt(i);
  }
  const entropy = new Uint8Array(32);
  for (let i = 0; i < 32; i++) entropy[i] = Number((bits >> BigInt(8 * (32 - i))) & 255n);
  return Number(bits & 255n) === checksum(entropy) ? entropy : null;
}

/** A new devnet phrase: 24 words, never one that is also a valid standard BIP-39 phrase. */
export function newMnemonic(): string {
  for (;;) {
    const phrase = encode(crypto.getRandomValues(new Uint8Array(32)));
    if (!validateMnemonic(phrase, wordlist)) return phrase; // 1 in 256 would pass both checksums
  }
}

export const REAL_PHRASE_REFUSED =
  "this is a standard BIP-39 recovery phrase, the kind real wallets use: never type one here. This devnet wallet only takes the phrases it creates";

/** The phrase normalised (lower case, single spaces), or an Error saying why it is not one. */
export function checkMnemonic(phrase: string): string | Error {
  const words = phrase.trim().toLowerCase().split(/\s+/);
  if (words.length !== 24) return new Error(`expected 24 words, got ${words.length}`);
  const normalised = words.join(" ");
  if (validateMnemonic(normalised, wordlist)) return new Error(REAL_PHRASE_REFUSED);
  return decode(words) ? normalised : new Error("not a devnet phrase (unknown word or bad checksum)");
}

export interface KeyPath {
  /** The signature scheme's name (spq_getNetwork), so two schemes never share a seed. */
  scheme: string;
  /** Account index under the phrase and the scheme, from 0 to 2^31 - 1. */
  index: number;
}

/** SLH-DSA-*-128 seeds are 48 bytes (three n=16 values). */
export const SEED_BYTES = 48;

const ascii = (s: string) => new TextEncoder().encode(s);

/**
 * The signer seed (0x + 96 hex) of an account of the 64-byte BIP-39 seed `bip39Seed`, as upstream's
 * docs/WALLET_KEY_DERIVATION.md defines it: the key of the SLIP-0021 node
 * m/"Starknet L1 account"/<scheme>/u32be(index), then HMAC-SHA512 of "<scheme> keygen" under it.
 * Every Starknet L1 wallet derives the same one, and no network is in it. It must not change.
 */
export function accountSeed(bip39Seed: Uint8Array, { scheme, index }: KeyPath): string {
  if (bip39Seed.length !== 64) throw new Error("a BIP-39 seed is 64 bytes");
  if (!Number.isInteger(index) || index < 0 || index > 0x7fff_ffff) throw new Error("account index: from 0 to 2^31 - 1");
  const indexLabel = new Uint8Array(4);
  new DataView(indexLabel.buffer).setUint32(0, index);
  let node = hmac(sha512, ascii("Symmetric key seed"), bip39Seed);
  for (const label of [ascii("Starknet L1 account"), ascii(scheme), indexLabel]) {
    node = hmac(sha512, node.subarray(0, 32), new Uint8Array([0, ...label]));
  }
  return toHex(hmac(sha512, node.subarray(32), ascii(`${scheme} keygen`)).subarray(0, SEED_BYTES));
}

/** The signer seed of `path` under a devnet phrase, without a passphrase. */
export async function deriveSeed(mnemonic: string, path: KeyPath): Promise<string> {
  if (!decode(mnemonic.split(" "))) throw new Error("not a devnet phrase");
  return accountSeed(await mnemonicToSeedWebcrypto(mnemonic), path);
}
