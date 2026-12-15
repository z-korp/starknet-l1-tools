import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { newMnemonic, checkMnemonic, deriveSeed, encode, SEED_BYTES, REAL_PHRASE_REFUSED } from "./derive.ts";
import { generateMnemonic, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { sealVault, openVault, WrongPassword } from "./vault.ts";
import { txGas, type NetworkInfo } from "@zkorp/spq-client";
import { initSignerSync, WalletKey, fundedKey, signTransfer, preview, decode } from "./signer.ts";

// The devnet phrase of entropy 0x01…01 (32 bytes). (Zero entropy happens to share its checksum word with
// standard BIP-39, the 1-in-256 case: that phrase is refused like any standard one.)
const PHRASE = encode(new Uint8Array(32).fill(1));
const NET1 = { genesisHash: "0x" + "11".repeat(32), scheme: "SLH-BLAKE2s-128s", index: 0 };

// spq_getNetwork.delay_params.watchtowers of a local devnet (network 1, 256 funded accounts).
const WATCHTOWERS = [
  "0x0fbb7dfa5f25a80f201401f757802a14bdaacf1f4b087c1e1ec0d8c1443c6457",
  "0xa2c87e2935bec277fe451f6e67fa2948ee650054aa86904751b0b679dd94f32e",
  "0xecaec290079535fcf85ebab68db059bbe92713313ec9b9789a9a97fc735ac605",
];

initSignerSync({ module: readFileSync(new URL("../signer/demo_wallet_signer_bg.wasm", import.meta.url)) });

test("phrases: 24 words, checksum checked, normalised", () => {
  const phrase = newMnemonic();
  assert.equal(phrase.split(" ").length, 24);
  assert.equal(checkMnemonic(`  ${phrase.toUpperCase()}  `), phrase);
  assert.match(String(checkMnemonic("abandon ".repeat(24).trim())), /checksum/);
  assert.equal(validateMnemonic(phrase, wordlist), false); // never also a real-wallet phrase
  assert.match(String(checkMnemonic("abandon abandon")), /24 words/);
});

test("derivation is deterministic and pinned", async () => {
  const seed = await deriveSeed(PHRASE, NET1);
  assert.equal(seed.length, 2 + 2 * SEED_BYTES);
  assert.equal(seed, await deriveSeed(PHRASE, { ...NET1, genesisHash: NET1.genesisHash.toUpperCase().replace("0X", "0x") }));
  // Pinned: a change here moves every user's address.
  assert.equal(
    seed,
    // Checked against node:crypto hkdfSync(sha256, 32 bytes of 0x01, salt, info, 48).
    "0x31cb52570dec39d651b56fae468af945650e0fc776c9f03390b2b60eab10506b9b62985c45ac528b8c1c7c638d152b48",
  );
});

test("each network, scheme and index gets its own seed", async () => {
  const seeds = await Promise.all([
    deriveSeed(PHRASE, NET1),
    deriveSeed(PHRASE, { ...NET1, genesisHash: "0x" + "22".repeat(32) }),
    deriveSeed(PHRASE, { ...NET1, scheme: "SLH-DSA-SHA2-128s" }),
    deriveSeed(PHRASE, { ...NET1, index: 1 }),
  ]);
  assert.equal(new Set(seeds).size, 4);
});

test("the seed gives a signer key whose address is stable", async () => {
  const key = WalletKey.fromSeed(NET1.scheme, await deriveSeed(PHRASE, NET1));
  assert.match(key.address, /^0x[0-9a-f]{64}$/);
  const again = WalletKey.fromSeed(NET1.scheme, await deriveSeed(PHRASE, NET1));
  assert.equal(key.address, again.address);
  const recipient = "0x" + "ab".repeat(32);
  const request = { network: 1, nonce: 1, price: "10", priority: "2", transfers: [{ recipient, amount: "5" }] };
  const signed = signTransfer(key, request);
  const view = decode(signed.raw);
  assert.equal(view.sender, key.address);
  assert.equal(view.signaturesVerify, true);
  assert.equal(view.declaration, null);
  assert.deepEqual(view.transfers, request.transfers);
  // The kind byte, the 136-byte body, the signer set's byte, then the scheme, the key and the signature.
  assert.equal(signed.transactionBytes, 1 + 136 + 1 + 1 + 32 + 7856);
  // The first transaction declares the account, and only that one; our gas schedule is the signer's.
  const first = { ...request, nonce: 0 };
  assert.equal(decode(signTransfer(key, first).raw).declaration!.address, key.address);
  const gas = { action: "transfers" as const, transfers: 1, signatures: 1, delayed: false };
  assert.equal(preview(key, request, [], "1", "1000000").gas, txGas({ ...gas, definitionBytes: 0 }));
  assert.equal(preview(key, first, [recipient], "1", "1000000").gas, txGas({ ...gas, definitionBytes: 59 }, 1));
});

test("funded accounts are the devnet's: checked against the whitelist a node answers", () => {
  const net = {
    network_id: 1, scheme: "SLH-BLAKE2s-128s", block_interval_secs: 10,
    delay_params: { min_transfer_delay_seconds: 180, max_transfer_delay_seconds: 172_800 },
  } as NetworkInfo;
  // Of 256 funded accounts, the watchtowers spq_getNetwork lists are 248, 250 and 252.
  assert.equal(WATCHTOWERS.includes(fundedKey(net, 248).address), true);
  assert.equal(fundedKey(net, 254).guardian, undefined);
  assert.equal(fundedKey(net, 255).guardian, fundedKey(net, 0).address);
});

test("vault: round trip, wrong password, tampering, weak password", async () => {
  const file = await sealVault(PHRASE, "correct horse battery", 1_000);
  assert.ok(!JSON.stringify(file).includes(PHRASE.split(" ")[0]));
  assert.equal(await openVault(file, "correct horse battery"), PHRASE);
  await assert.rejects(openVault(file, "correct horse batterz"), WrongPassword);
  const flipped = file.ciphertext.slice(0, -1) + (file.ciphertext.endsWith("0") ? "1" : "0");
  await assert.rejects(openVault({ ...file, ciphertext: flipped }, "correct horse battery"), WrongPassword);
  await assert.rejects(sealVault(PHRASE, "short"), /at least/);
  // A fresh salt and IV each time.
  const other = await sealVault(PHRASE, "correct horse battery", 1_000);
  assert.notEqual(other.ciphertext, file.ciphertext);
});

test("vault uses 600k iterations by default", async () => {
  const file = await sealVault("x", "correct horse battery");
  assert.equal(file.iterations, 600_000);
});

test("regression: a real wallet's BIP-39 phrase is refused, a devnet phrase opens no real wallet", () => {
  for (let i = 0; i < 20; i++) {
    const real = generateMnemonic(wordlist, 256);
    const r = checkMnemonic(real);
    assert.ok(r instanceof Error && r.message === REAL_PHRASE_REFUSED, real);
  }
  assert.equal((checkMnemonic("abandon ".repeat(23) + "art") as Error).message, REAL_PHRASE_REFUSED);
  assert.equal(validateMnemonic(PHRASE, wordlist), false);
  assert.equal(checkMnemonic(PHRASE), PHRASE);
  for (let i = 0; i < 50; i++) assert.equal(validateMnemonic(newMnemonic(), wordlist), false);
});
