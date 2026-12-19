/** The gateway as a process, against a node that only answers spq_getNetwork. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
const network = {
  network_id: "1", schemes: [2], tx_versions: [1], block_interval_secs: "10", funded_accounts: "6",
  max_future_timestamp_secs: "60", delay_params: { block_release_gas_limit: "30000000" },
};

for (const [what, answer, accepted] of [
  ["the node's", network, true],
  ["empty", { ...network, funded_accounts: null }, false],
  ["another network's", { ...network, network_id: "2" }, false],
] as const) {
  test(`faucet accounts that are ${what}: transactions ${accepted ? "accepted" : "refused, reads answered"}`, async () => {
    const node = createServer(async (req, res) => {
      let body = "";
      for await (const c of req) body += c;
      res.end(JSON.stringify(JSON.parse(body).map((c: { id: number; params?: { address: string } }) => ({ jsonrpc: "2.0", id: c.id, result: c.params ? { address: c.params.address, exists: answer.network_id === "1", nonce: "0", tip: { height: "0" }, config: {} } : answer }))));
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
