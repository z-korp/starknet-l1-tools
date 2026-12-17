/** The gateway as a process, against a node that only answers spq_getNetwork. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { NetworkInfo } from "@zkorp/spq-client";
import { fundedKey, initSignerSync } from "@zkorp/spq-wallet-core/signer";

initSignerSync({ module: readFileSync(new URL(import.meta.resolve("@zkorp/spq-wallet-core/signer.wasm"))) });
const network = {
  network_id: 1, schemes: ["SLH-BLAKE2s-128s"], tx_format: "action_v1", block_interval_secs: 10, funded_accounts: 6 as number | undefined,
  delay_params: { min_transfer_delay_seconds: 180, max_transfer_delay_seconds: 172_800, watchtowers: [] as string[] },
};
const tower = fundedKey(network as NetworkInfo, 2).address;
const withTowers = (watchtowers: string[]) => ({ ...network, delay_params: { ...network.delay_params, watchtowers } });

for (const [what, answer, accepted] of [
  ["the node's", withTowers([tower]), true],
  ["empty", { ...withTowers([tower]), funded_accounts: undefined }, false],
  ["another network's", { ...withTowers([tower]), network_id: 2 }, false],
  ["impossible to check", withTowers([]), false],
] as const) {
  test(`faucet accounts that are ${what}: transactions ${accepted ? "accepted" : "refused, reads answered"}`, async () => {
    const node = createServer(async (req, res) => {
      let body = "";
      for await (const c of req) body += c;
      res.end(JSON.stringify(JSON.parse(body).map((c: { id: number }) => ({ jsonrpc: "2.0", id: c.id, result: answer }))));
    }).listen(0, "127.0.0.1");
    const free = createServer().listen(0, "127.0.0.1");
    await Promise.all([once(node, "listening"), once(free, "listening")]);
    const port = (free.address() as AddressInfo).port;
    free.close();
    const child = spawn(process.execPath, [join(import.meta.dirname, "main.ts")], {
      env: { ...process.env, PORT: String(port), NODE_URL: `http://127.0.0.1:${(node.address() as AddressInfo).port}` },
    });
    let out = "";
    for (const s of [child.stdout, child.stderr]) s.on("data", (d) => (out += d));
    for (let i = 0; i < 300 && !/transactions accepted|no transaction is accepted/.test(out) && child.exitCode === null; i++) await new Promise((r) => setTimeout(r, 100));
    const health = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json(), () => null);
    child.kill();
    node.close();
    assert.deepEqual(health, { status: "ok", submissions: accepted }, out);
  });
}
