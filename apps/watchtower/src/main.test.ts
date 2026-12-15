/** The service as a process, against a node and an indexer that only answer and record what they are asked. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { NetworkInfo } from "@zkorp/spq-client";
import { decode, fundedKey, initSignerSync } from "@zkorp/spq-wallet-core/signer";

initSignerSync({ module: readFileSync(new URL(import.meta.resolve("@zkorp/spq-wallet-core/signer.wasm"))) });
const h = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const ACCOUNT = h(0xa);
const network = {
  network_id: 1, scheme: "SLH-BLAKE2s-128s", tx_format: "action", block_interval_secs: 5,
  delay_params: { min_transfer_delay_seconds: 180, max_transfer_delay_seconds: 172_800, alert_delays_seconds: [300, 600, 1200], watchtowers: [] as string[] },
};
const TOWER = fundedKey(network as unknown as NetworkInfo, 248).address;
network.delay_params.watchtowers = [TOWER];

/** Runs the service with `args` on a chain where ACCOUNT, which names TOWER, has sent 60% of its balance to a stranger. */
async function run(args: string[], until: (out: string, sent: string[]) => boolean) {
  const sent: string[] = []; // raw transactions
  const asked = new Set<string>();
  const now = Math.floor(Date.now() / 1000) + 60; // after the start
  const tx = { hash: h(0xf), sender: ACCOUNT, action: "transfers", effect: "delayed", transfers: [{ recipient: h(0xb), amount: "600" }] };
  const answer: Record<string, (p: any) => unknown> = {
    spq_getNetwork: () => network,
    spq_getTip: () => ({ hash: h(1), height: 0, timestamp: now, next_base_price: "1" }),
    spq_getBlock: () => ({ hash: h(1), height: 0, parent_hash: h(0), timestamp: now, transactions: [tx] }),
    spq_getTransactionStatus: () => ({ status: "included", delayed: { state: "waiting", release_time: now + 180 } }),
    spq_getAccount: ({ address }) => ({ address, balance: "1000", nonce: 0, pool_tx: null, alert: null, config: { in_force: { watchtowers: address === ACCOUNT ? [TOWER] : [] } } }),
    spq_submitTransaction: ({ transaction }) => (sent.push(transaction), { hash: h(2), status: "pool" }),
  };
  const server = createServer(async (req, res) => {
    if (req.method === "GET") return void res.end(JSON.stringify([h(0xb)])); // the indexer: a recipient never paid
    let body = "";
    for await (const c of req) body += c;
    res.end(JSON.stringify(JSON.parse(body).map((c: { id: number; method: string; params: unknown }) => (asked.add(c.method), { jsonrpc: "2.0", id: c.id, result: answer[c.method](c.params) }))));
  }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const child = spawn(process.execPath, [join(import.meta.dirname, "main.ts"), ...args], { env: { ...process.env, SPQ_RPC_URL: url, INDEXER_URL: url, POLL_MS: "20" } });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const exited = new Promise<void>((r) => child.once("exit", () => r()));
  for (let i = 0; i < 300 && !until(out, sent) && child.exitCode === null; i++) await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 1000)); // some fifty more polls
  const { exitCode } = child;
  child.kill();
  await exited;
  server.close();
  return { out, sent, asked, exitCode };
}

for (const args of [[], ["--dry-run"]]) {
  test(`a dry run decides, says it once, and sends nothing (${args[0] ?? "by default"})`, async () => {
    const { out, sent, asked } = await run(args, (out) => out.includes("WOULD RAISE"));
    assert.match(out, /SUSPICIOUS .*rule large-amount/);
    assert.equal(out.match(/WOULD RAISE \| level 2/g)?.length, 1, out);
    assert.deepEqual(sent, []);
    assert.ok(!asked.has("spq_submitTransaction"));
  });
}

test("the same chain makes the live mode send an alert: the test above would see one", async () => {
  const { out, sent } = await run(["--live"], (_, sent) => sent.length > 0);
  assert.match(out, /RAISED \| level 2/);
  const alert = decode(sent[0]);
  assert.deepEqual([alert.action, alert.sender], ["alert", TOWER]);
});

test("an unknown mode stops the service", async () => {
  const { out, exitCode } = await run(["--Live"], () => false);
  assert.match(out, /unknown mode/);
  assert.equal(exitCode, 1);
});
