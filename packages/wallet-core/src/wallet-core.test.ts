import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { newMnemonic, checkMnemonic, accountSeed, deriveSeed, encode, SEED_BYTES, REAL_PHRASE_REFUSED } from "./derive.ts";
import { generateMnemonic, mnemonicToSeedWebcrypto, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { sealVault, openVault, WrongPassword } from "./vault.ts";
import { txGas, type NetworkInfo } from "@zkorp/spq-client";
import { initSignerSync, WalletKey, fundedKey, signTransfer, preview, decode } from "./signer.ts";

// The devnet phrase of entropy 0x01…01 (32 bytes). (Zero entropy happens to share its checksum word with
// standard BIP-39, the 1-in-256 case: that phrase is refused like any standard one.)
const PHRASE = encode(new Uint8Array(32).fill(1));
const FIRST = { scheme: "SLH-BLAKE2s-128s", index: 0 };
// Upstream's docs/wallet_key_derivation_vectors.json, at the commit in ../signer/SOURCE.md.
const VECTORS = JSON.parse(readFileSync(new URL("./wallet_key_derivation_vectors.json", import.meta.url), "utf8"));

// Regression addresses from the previous devnet.
const WATCHTOWERS = [
  "0x9c4dd3359587adf706e60c3b69ac81883c1541ea81f530372d4953d8cc3c08c1",
  "0xbfc46a55d74668a2ac93821f3286804a74353d84b2c8f3a66a8ae9193fbb4027",
  "0xc2d4c0b0ab67375548b3d6f18dfbc82e38109340770109a90e7cdf0d1e4d8641",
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

test("upstream's derivation vectors give their seeds, public keys and addresses", async () => {
  assert.equal(VECTORS.length, 16);
  for (const v of VECTORS) {
    const name = `${v.scheme}/${v.account_index}/${v.passphrase}`;
    const bip39Seed = await mnemonicToSeedWebcrypto(v.mnemonic, v.passphrase);
    assert.equal("0x" + Buffer.from(bip39Seed).toString("hex"), v.bip39_seed, name);
    const seed = accountSeed(bip39Seed, { scheme: v.scheme, index: v.account_index });
    assert.equal(seed, v.keygen_seed, name);
    const key = WalletKey.fromSeed(v.scheme, seed);
    assert.deepEqual([key.publicKey, key.address], [v.public_key, v.address], name);
  }
});

test("a devnet phrase goes through the same derivation, pinned", async () => {
  const seed = await deriveSeed(PHRASE, FIRST);
  assert.equal(seed.length, 2 + 2 * SEED_BYTES);
  assert.equal(seed, accountSeed(await mnemonicToSeedWebcrypto(PHRASE), FIRST));
  // Checked against node:crypto pbkdf2Sync and createHmac. A change here moves every user's address.
  assert.equal(seed, "0x3a1d4f9871f92f9247ba3cab5a29499201acd5c5ca4ce37fa9de0267390be6ff0a260a5e93497f7ce791255a2e298dc2");
  await assert.rejects(deriveSeed("abandon ".repeat(11) + "about", FIRST), /not a devnet phrase/);
  for (const index of [-1, 0.5, 2 ** 31]) await assert.rejects(deriveSeed(PHRASE, { ...FIRST, index }), /2\^31/);
});

test("the seed gives a signer key whose address is stable", async () => {
  const key = WalletKey.fromSeed(FIRST.scheme, await deriveSeed(PHRASE, FIRST));
  assert.match(key.address, /^0x[0-9a-f]{64}$/);
  const again = WalletKey.fromSeed(FIRST.scheme, await deriveSeed(PHRASE, FIRST));
  assert.equal(key.address, again.address);
  const recipient = "0x" + "ab".repeat(32);
  const request = { network: 1, nonce: 1, price: "10", priority: "2", transfers: [{ recipient, amount: "5" }] };
  const signed = signTransfer(key, request);
  const view = decode(signed.raw, 1);
  assert.equal(decode(signed.raw, 2).signaturesVerify, false);
  assert.equal(view.sender, key.address);
  const lower = "0x" + "11".repeat(32);
  const multi = signTransfer(key, { ...request, transfers: [...request.transfers, { recipient: lower, amount: "3" }, ...request.transfers] });
  assert.deepEqual(decode(multi.raw, 1).transfers, [{ recipient: lower, amount: "3" }, { recipient, amount: "10" }]);
  assert.throws(() => signTransfer(key, { ...request, transfers: [{ recipient: key.address, amount: "1" }] }));
  assert.equal(view.signaturesVerify, true);
  assert.deepEqual(view.transfers, request.transfers);
  // The 125-byte body (no metadata), two signer counts, then the scheme, the key and the signature.
  assert.equal(signed.transactionBytes, 125 + 2 + 1 + 32 + 7856);
  assert.equal(view.metadata, null);
  // Our gas schedule is the signer's, and a first transaction costs what a later one does.
  const first = { ...request, nonce: 0 };
  const gas = { action: "transfers" as const, transfers: 1, signatures: 1, delayed: false };
  assert.equal(preview(key, request, [], "1", "1000000").gas, txGas(gas));
  assert.equal(preview(key, first, [recipient], "1", "1000000").gas, txGas(gas, 1));
  // Metadata is signed with the body and charged as its 32 bytes.
  const metadata = "0x" + "5a".repeat(32);
  assert.equal(decode(signTransfer(key, { ...request, metadata }).raw, 1).metadata, metadata);
  assert.equal(preview(key, { ...request, metadata }, [], "1", "1000000").gas, txGas({ ...gas, metadata: true }));
});

test("funded accounts are the devnet's: checked against pinned addresses", () => {
  const net = {
    network_id: 1, schemes: [2], block_interval_secs: 10,
  } as NetworkInfo;
  assert.equal(WATCHTOWERS.includes(fundedKey(net, 248).address), true);
  assert.equal(fundedKey(net, 254).guardian, undefined);
  assert.equal(fundedKey(net, 255).guardian, fundedKey(net, 0).address);
  // Two schemes take the indices in turn.
  const two = { ...net, schemes: [1, 2] };
  assert.equal(fundedKey(two, 9).address, fundedKey(net, 4).address);
  assert.equal(fundedKey(two, 8).scheme, "SLH-DSA-SHA2-128s");
});

test("the watcher policy costs the same as the WASM preview", () => {
  const key = WalletKey.funded(1n, 248, ["SLH-BLAKE2s-128s"]);
  const proposedConfig = { ...JSON.parse(key.setupChange()), thresholdAsWatcher: 1 };
  const request = { network: 1, nonce: 0, price: "1", priority: "1", signingMode: "owner",
    action: { kind: "changeConfig", tripletIndex: 0, proposedConfig } };
  const context = { newRecipients: [], basePrice: "1", balance: "200000" };
  const gas = JSON.parse(key.previewAction(JSON.stringify(request), JSON.stringify(context))).gas;
  const policy = { keys: proposedConfig.keys, guardian: null, watchers: [], threshold_as_guardian: 1,
    threshold_as_watcher: 1, transfer_triplets: proposedConfig.transferTriplets, change_config_triplets: proposedConfig.changeConfigTriplets };
  assert.equal(txGas({ action: "change_definition", transfers: 0, signatures: 1, delayed: false, policy }), gas);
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
