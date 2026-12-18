/**
 * End to end against a running devnet (README, "Run it against a devnet"): starts the indexer, the
 * gateway and the explorer, pays a new account from the faucet through the gateway, sends a
 * transfer from it, and reads both back in the explorer's pages.
 *   npm run build -w apps/explorer && npm run e2e
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SpqClient, idleAccount, schemeNames, unsupported, type Hex } from "@zkorp/spq-client";
import { WalletKey, fundedKey, initSignerSync, signTransfer } from "@zkorp/spq-wallet-core/signer";

const RPC = process.env.SPQ_RPC_URL ?? "http://127.0.0.1:9545/v0";
const [INDEXER_PORT, GATEWAY_PORT, EXPLORER_PORT] = ["18787", "18080", "13000"];
const INDEXER = `http://127.0.0.1:${INDEXER_PORT}`;
const EXPLORER = `http://127.0.0.1:${EXPLORER_PORT}`;
const root = join(import.meta.dirname, "..");
const client = new SpqClient(`http://127.0.0.1:${GATEWAY_PORT}/v0`); // everything below goes through the gateway
const children: ChildProcess[] = [];

function start(args: string[], cwd: string, env: Record<string, string>) {
  children.push(spawn(process.execPath, args, { cwd: join(root, cwd), env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "inherit"] }));
}

/** Polls `read` until it gives a value; a failed read counts as none. */
async function until<T>(what: string, read: () => Promise<T | null | undefined | false>, secs = 180): Promise<T> {
  for (const end = Date.now() + secs * 1000; Date.now() < end; ) {
    const v = await read().catch(() => null);
    if (v) return v;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`timed out after ${secs} s: ${what}`);
}

const page = async (path: string) => {
  const r = await fetch(EXPLORER + path);
  assert.equal(r.status, 200, path);
  return (await r.text()).replace(/<script.*?<\/script>/gs, "").replace(/<!--.*?-->/g, "");
};
const included = (hash: Hex) => until(`${hash} in a block`, async () => {
  const s = await client.transactionStatus(hash);
  return s.status === "included" && s;
});
const indexed = (hash: Hex) => until(`${hash} in the index`, async () => (await fetch(`${INDEXER}/api/tx/${hash}`)).ok);

before(async () => {
  initSignerSync({ module: readFileSync(join(root, "packages/wallet-core/signer/demo_wallet_signer_bg.wasm")) });
  const db = join(mkdtempSync(join(tmpdir(), "spq-e2e-")), "indexer.db");
  start(["src/main.ts"], "apps/indexer", { SPQ_RPC_URL: RPC, INDEXER_DB: db, INDEXER_PORT });
  start(["src/main.ts"], "apps/gateway", { NODE_URL: RPC, INDEXER_URL: INDEXER, PORT: GATEWAY_PORT });
  start([join(root, "node_modules/next/dist/bin/next"), "start", "-p", EXPLORER_PORT], "apps/explorer", { SPQ_RPC_URL: RPC, INDEXER_URL: INDEXER });
  // It answers reads at once, and takes transactions once it has derived the funded accounts.
  await until("the gateway", async () => ((await (await fetch(`http://127.0.0.1:${GATEWAY_PORT}/health`)).json()) as { submissions: boolean }).submissions);
  await until("the explorer", async () => (await fetch(`${EXPLORER}/reorgs`)).ok);
});
after(() => children.forEach((c) => c.kill()));

test("faucet, transfer, and both in the explorer", async () => {
  const net = await client.network();
  assert.equal(unsupported(net), null);
  const user = WalletKey.fromSeed(schemeNames(net)[0], "0x" + Buffer.from(crypto.getRandomValues(new Uint8Array(48))).toString("hex"));
  const address = user.address as Hex;

  // The faucet, as the wallet calls it: an idle funded account with no guardian.
  const payers = [254, 246, 244, 242].map((i) => fundedKey(net, i));
  const payer = await idleAccount(client, payers.map((k) => k.address as Hex));
  assert.ok(payer, "every faucet account is busy");
  const price = async () => String(BigInt((await client.tip()).next_base_price) * 2n);
  const funding = await client.submitTransaction(signTransfer(payers.find((k) => k.address === payer.address)!, {
    network: net.network_id, nonce: payer.nonce, price: await price(), priority: "1", transfers: [{ recipient: address, amount: "900000000" }],
  }).raw as Hex);
  assert.equal((await included(funding.hash)).delayed, null);
  assert.equal((await client.account(address)).balance, "900000000");

  const recipient = `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex")}` as Hex;
  const metadata = "0x" + "e2".repeat(32);
  const sent = await client.submitTransaction(signTransfer(user, {
    network: net.network_id, nonce: 0, price: await price(), priority: "1", transfers: [{ recipient, amount: "123456789" }], metadata,
  }).raw as Hex);
  const { height } = await included(sent.hash);
  assert.equal((await client.account(recipient)).balance, "123456789");
  await indexed(sent.hash);

  const tx = await page(`/tx/${sent.hash}`);
  for (const text of [`/account/${address}`, "123,456,789", "included · depth", "paid in its block", metadata, "<dt>Version</dt><dd>1</dd>"]) assert.ok(tx.includes(text), `tx page: ${text}`);
  const sender = await page(`/account/${address}`);
  for (const text of ["1 of 1", "No active alert", "900,000,000", "123,456,789"]) assert.ok(sender.includes(text), `account page: ${text}`);
  assert.ok((await page(`/account/${recipient}`)).includes("1 of 1"), "recipient's page");
  assert.ok((await page(`/block/${height}`)).includes(sent.hash.slice(0, 8)), "block page");
  assert.ok((await page(`/search?q=${sent.hash}`)).includes("123,456,789"), "search");
});

test("the gateway refuses an alert signed with a watchtower's public key", async () => {
  const net = await client.network();
  const tower = fundedKey(net, 248);
  assert.ok(net.delay_params.watchtowers.includes(tower.address as Hex));
  const { raw } = JSON.parse(tower.signAction(JSON.stringify({ network: net.network_id, nonce: 0, price: "2", priority: "1", signerSet: "owner", action: { kind: "alert", level: 1 } })));
  await assert.rejects(client.submitTransaction(raw), /faucet: one transfer/);
});
