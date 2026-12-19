/**
 * The demonstration, against a local devnet and the indexer (README.md): an account names the watchtower,
 * pays a shop, then sends most of its balance to a stranger; the watchtower raises an alert, the transfer is
 * pushed back, and the owner cancels it. Exits with an error if the chain does not do exactly that.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { DELAYS, SpqClient, idleAccount, schemeNames, type Hex, type TxStatus } from "@zkorp/spq-client";
import { WalletKey, fundedKey, initSignerSync } from "@zkorp/spq-wallet-core/signer";

const EXPLORER = process.env.EXPLORER_URL ?? "http://localhost:3000";
const node = new SpqClient(process.env.SPQ_RPC_URL ?? "http://127.0.0.1:9545/v0");
const random = (bytes: number) => ("0x" + Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("hex")) as Hex;
const say = (text: string) => console.log(`\n=== ${text}`);

async function until<T>(what: string, read: () => Promise<T | null | undefined | false>, secs = 60): Promise<T> {
  for (const end = Date.now() + secs * 1000; Date.now() < end; await new Promise((r) => setTimeout(r, 1000))) {
    const v = await read();
    if (v) return v;
  }
  throw new Error(`timed out after ${secs} s: ${what}`);
}

initSignerSync({ module: readFileSync(new URL(import.meta.resolve("@zkorp/spq-wallet-core/signer.wasm"))) });
const net = await node.network();
const delay = DELAYS[1];

/** Signs and sends `action`, and waits for its block. */
async function send(key: WalletKey, action: object) {
  const [{ nonce }, tip] = await Promise.all([node.account(key.address as Hex), node.tip()]);
  const price = String(BigInt(tip.next_base_price) * 2n + 1n);
  const { raw } = JSON.parse(key.signAction(JSON.stringify({ network: net.network_id, nonce, price, priority: "1", signingMode: "owner", action })));
  const { hash } = await node.submitTransaction(raw);
  await until(`${hash} in a block`, async () => (await node.transactionStatus(hash)).status === "included", 180);
  return hash;
}
const pay = (recipient: Hex, amount: string) => ({ kind: "transfers", tripletIndex: 0, transfers: [{ recipient, amount }] });
const delayed = async (hash: Hex) => ((await node.transactionStatus(hash)) as Extract<TxStatus, { status: "included" }>).delayed;

// An alert left by an earlier run would hold this one's first transfer: take a watchtower that has none.
const { timestamp } = await node.tip();
const keys = [248, 250, 252].map(i => fundedKey(net, i));
const towers = await Promise.all(keys.map(k => node.account(k.address as Hex)));
const index = towers.findIndex(a => !a.alert);
if (index < 0) throw new Error("Every demo watcher already has a persistent alert");
const tower = towers[index].address;
if (towers[index].config.in_force.threshold_as_watcher !== 1) {
  const proposedConfig = { ...JSON.parse(keys[index].setupChange()), thresholdAsWatcher: 1 };
  await send(keys[index], { kind: "changeConfig", tripletIndex: 0, proposedConfig });
}


say(`The watchtower service starts, live: ${EXPLORER}/account/${tower}`);
const service = spawn(process.execPath, [join(import.meta.dirname, "main.ts"), "--live"], {
  env: { ...process.env, WATCHTOWER_ADDRESS: tower },
  stdio: "inherit",
});
process.on("exit", () => service.kill());

const owner = WalletKey.fromSeed(schemeNames(net)[0], random(48));
const address = owner.address as Hex;
const payers = [254, 246, 244, 242].map((i) => fundedKey(net, i));
const payer = await until("an idle funded account", () => idleAccount(node, payers.map((k) => k.address as Hex)));
await send(payers.find((k) => k.address === payer.address)!, pay(address, "1000000000"));
const proposedConfig = JSON.parse(owner.setupChange());
proposedConfig.transferTriplets[0].delay = 1;
proposedConfig.watchers = [tower];
const change = { kind: "changeConfig", tripletIndex: 0, proposedConfig };
await send(owner, change);
say(`1. An account with a transfer delay of ${delay} s names the watchtower: ${EXPLORER}/account/${address}`);

const shop = random(32);
const normal = await send(owner, pay(shop, "10000000"));
const asked = (await delayed(normal))!.release_time;
say(`2. It sends 1% of its balance. No rule fires: it is paid after its delay, in about ${delay} s: ${EXPLORER}/tx/${normal}`);
const paid = await until("the normal transfer paid", async () => {
  const d = await delayed(normal);
  return d?.state === "released" && d;
}, delay + 300);
assert.equal(paid.release_time, asked, "no alert moved the normal transfer");
assert.equal((await node.account(shop)).balance, "10000000");

const stranger = random(32);
const suspicious = await send(owner, pay(stranger, "600000000"));
const first = (await delayed(suspicious))!.release_time;
say(`3. It sends 60% of its balance to an address it never paid: ${EXPLORER}/tx/${suspicious}`);
const alert = await until("the alert", async () => {
  const { alert } = await node.account(tower);
  return alert && alert.raised_at >= timestamp && alert;
});
say(`4. Alert level ${alert.level}, may lower from ${new Date(alert.lowering_allowed_at * 1000).toISOString()}. The node pushes the transfer back when it comes due, in about ${delay} s`);
const moved = await until("the transfer pushed back", async () => {
  const d = await delayed(suspicious);
  assert.equal(d?.state, "waiting");
  return d!.release_time > first && d;
}, delay + 300);
// It waits the alert's step from its own request (ledger_core `transfer_wait_seconds`), so a little less than the alert.
assert.equal(moved!.release_time, first - delay + DELAYS[alert.level]);

const held = moved!.release_time - first;
say(`5. Pushed back by ${held} s. The owner cancels, with a config change that changes nothing else`);
await send(owner, change);
assert.equal((await node.account(stranger)).balance, "0");
say("6. Cancellation included. The final rejection is recorded only at the extended deadline.");
process.exit();
