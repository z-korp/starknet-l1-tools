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
  network_id: "1", schemes: [2], tx_versions: [1], block_interval_secs: "5", funded_accounts: "256",
  max_future_timestamp_secs: "60", delay_params: { block_release_gas_limit: "30000000" },
};
const TOWER = fundedKey(network as unknown as NetworkInfo, 248).address;

interface Chain { transfers?: number; delay?: number; indexer?: (hash: string) => number; env?: Record<string, string> }

/**
 * Runs the service with `args` on a chain where ACCOUNT, which names TOWER, has sent 60% of its balance to a stranger,
 * `transfers` times, each waiting `delay` seconds. `indexer` gives the HTTP status it answers for a transfer.
 */
async function run(args: string[], until: (out: string, sent: string[]) => boolean, { transfers = 1, delay = 180, indexer = () => 200, env = {} }: Chain = {}) {
  const sent: string[] = []; // raw transactions
  const asked = new Set<string>();
  const followed = new Map<string, number>(); // how many times each transfer's status was asked
  const now = Math.floor(Date.now() / 1000) + 60; // after the start
  const txs = Array.from({ length: transfers }, (_, i) => ({ hash: h(0xf00 + i), sender: ACCOUNT, action: "transfers", effect: "delayed", transfers: [{ recipient: h(0xb), amount: "600" }] }));
  const answer: Record<string, (p: any) => unknown> = {
    spq_getNetwork: () => network,
    spq_getTip: () => ({ hash: h(1), height: "0", timestamp: String(now), next_base_price: "1" }),
    spq_getBlock: () => ({ hash: h(1), height: "0", parent_hash: h(0), timestamp: String(now), gas_used: "73000", tx_entries: txs.map(t => ({ tx_hash: t.hash, body: { ...t, action: "transfer", nonce: "0" }, sender_signers: [{}], guardian_signers: [], effect: "delayed" })) }),
    spq_getTransactionStatus: ({ hash }) => (followed.set(hash, (followed.get(hash) ?? 0) + 1), { tip: { height: "0" }, inclusion: { height: "0", depth: "1" }, delayed: { outcome: null, release_time: String(now + delay) } }),
    spq_getAccount: ({ address }) => ({ address, balance: "1000", nonce: "0", tip: { height: "0" }, alert: null, config: { in_force: { threshold_as_watcher: 1, watchers: address === ACCOUNT ? [TOWER] : [] } } }),
    spq_submitTransaction: ({ transaction }) => (sent.push(transaction), { hash: h(2), status: "pool" }),
  };
  const server = createServer(async (req, res) => {
    if (req.method === "GET") { // the indexer: a recipient never paid
      const status = indexer(req.url!.split("/").at(-1)!);
      return void res.writeHead(status).end(JSON.stringify(status === 200 ? [h(0xb)] : null));
    }
    let body = "";
    for await (const c of req) body += c;
    res.end(JSON.stringify(JSON.parse(body).map((c: { id: number; method: string; params: unknown }) => (asked.add(c.method), { jsonrpc: "2.0", id: c.id, result: answer[c.method](c.params) }))));
  }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const child = spawn(process.execPath, [join(import.meta.dirname, "main.ts"), ...args], { env: { ...process.env, SPQ_RPC_URL: url, INDEXER_URL: url, POLL_MS: "20", ...env } });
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
  return { out, sent, asked, followed, exitCode };
}

for (const args of [[], ["--dry-run"]]) {
  test(`a dry run decides, says it once, and sends nothing (${args[0] ?? "by default"})`, async () => {
    const { out, sent, asked } = await run(args, (out) => out.includes("WOULD RAISE"));
    assert.match(out, /SUSPICIOUS .*rule large-amount/);
    assert.equal(out.match(/WOULD RAISE \| level 4/g)?.length, 1, out);
    assert.deepEqual(sent, []);
    assert.ok(!asked.has("spq_submitTransaction"));
  });
}

test("the same chain makes the live mode send an alert: the test above would see one", async () => {
  const { out, sent } = await run(["--live"], (_, sent) => sent.length > 0);
  assert.match(out, /RAISED \| level 4/);
  const alert = decode(sent[0], 1);
  assert.deepEqual([alert.action, alert.sender], ["alert", TOWER]);
});

test("a transfer the indexer never answers for is decided on without it, and does not hold the next one", async () => {
  const { out } = await run([], (out) => out.includes("WOULD RAISE"), { transfers: 2, indexer: (hash) => (hash === h(0xf00) ? 500 : 200), env: { INDEXER_WAIT_SECS: "1" } });
  const of = (n: number) => out.split("\n").filter((l) => l.includes(h(n)) && !l.includes("in a row")).map((l) => l.split(" | ").slice(1).join(" | "));
  assert.match(of(0xf00)[0], /^ERROR .*without the new-recipient rule/);
  assert.match(of(0xf00)[1], /^SUSPICIOUS .*rule large-amount/);
  assert.ok(!of(0xf00).some((l) => l.includes("| rule new-recipient")), out);
  assert.ok(of(0xf01).some((l) => l.includes("| rule new-recipient")), out);
});

test("while the indexer is away, only the first transfer waits for it", async () => {
  const { out } = await run([], (out) => out.includes("WOULD RAISE"), { transfers: 5, indexer: () => 500, env: { INDEXER_WAIT_SECS: "2" } });
  const at = out.split("\n").filter((l) => l.includes("without the new-recipient rule")).map((l) => Date.parse(l.split(" | ")[0]));
  assert.equal(at.length, 5, out);
  assert.ok(at[4] - at[0] < 2000, `${at[4] - at[0]} ms`);
});

test("an indexer that is back, but a block behind, is waited for", async () => {
  let behind = 3;
  const indexer = (hash: string) => (hash === h(0xf00) ? 500 : behind-- > 0 ? 404 : 200);
  const { out } = await run([], (out) => out.includes("WOULD RAISE"), { transfers: 2, indexer, env: { INDEXER_WAIT_SECS: "2" } });
  assert.match(out, new RegExp(`${h(0xf00)} .*without the new-recipient rule`));
  assert.match(out, new RegExp(`${h(0xf01)} .*rule new-recipient `));
  assert.doesNotMatch(out, new RegExp(`${h(0xf01)} .*without`));
});

test("a transfer that waits long enough by itself is not followed", async () => {
  const { out, followed } = await run([], (out) => out.includes("NO ALERT"), { delay: 172_800 });
  assert.match(out, /SUSPICIOUS .*rule large-amount/);
  assert.equal(out.match(/NO ALERT/g)?.length, 1);
  assert.doesNotMatch(out, /WOULD RAISE/);
  assert.equal(followed.get(h(0xf00)), 1); // read once, then left alone over some fifty polls
});

test("it follows no more than MAX_FLAGGED suspicious transfers", async () => {
  // Live, since a dry run forgets them once said. This chain never shows the alert: each poll asks about all it follows.
  const { followed } = await run(["--live"], (_, sent) => sent.length > 0, { transfers: 5, env: { MAX_FLAGGED: "2" } });
  const again = [...followed].filter(([, n]) => n > 1).map(([hash]) => hash);
  assert.deepEqual(again, [h(0xf03), h(0xf04)]);
});

test("an unknown mode stops the service", async () => {
  const { out, exitCode } = await run(["--Live"], () => false);
  assert.match(out, /unknown mode/);
  assert.equal(exitCode, 1);
});
