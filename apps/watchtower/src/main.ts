import { readFileSync, writeFileSync } from "node:fs";
import { SpqClient, TX_FORMAT, type Hex, type TxBody } from "@zkorp/spq-client";
import { examine, levelToRaise, type Limits } from "./rules.ts";

const env = (name: string, d: number) => {
  const n = Number(process.env[name] ?? d);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a whole number, 0 or more`);
  return n;
};
const INDEXER = process.env.INDEXER_URL ?? "http://127.0.0.1:8787";
const POLL_MS = env("POLL_MS", 1000);
const mode = process.argv[2] ?? "--dry-run";
if (mode !== "--dry-run" && mode !== "--live") throw new Error(`unknown mode "${mode}": --dry-run or --live`);
const limits: Limits = {
  largePct: env("LARGE_PCT", 50),
  newRecipientPct: env("NEW_RECIPIENT_PCT", 10),
  burstCount: env("BURST_COUNT", 5),
  burstSecs: env("BURST_SECS", 600),
};
/** How far back it reads when it starts or after a reorg, to find the transfers already waiting. */
const LOOK_BACK = env("LOOK_BACK_BLOCKS", 100);
/** How long one transfer waits for the indexer's answer before it is decided on without it. */
const INDEXER_WAIT_SECS = env("INDEXER_WAIT_SECS", 60);
/** How many suspicious transfers it follows: each is a call to the node at every poll. */
const MAX_FLAGGED = env("MAX_FLAGGED", 1000);

const node = new SpqClient(process.env.SPQ_RPC_URL ?? "http://127.0.0.1:9545/v0");
const log = (...parts: string[]) => console.log([new Date().toISOString(), ...parts].join(" | "));

const net = await node.network();
if (net.tx_format !== TX_FORMAT) throw new Error(`the node's tx_format is "${net.tx_format}", not "${TX_FORMAT}"`);
const me = (process.env.WATCHTOWER_ADDRESS ?? net.delay_params.watchtowers[0]) as Hex;
if (!net.delay_params.watchtowers.includes(me)) throw new Error(`${me} is not on the network's watchtower list`);

/** The watchtower's key. A dry run never loads the signer: it has nothing to sign an alert with. */
async function liveKey() {
  const { fundedKey, initSignerSync } = await import("@zkorp/spq-wallet-core/signer");
  initSignerSync({ module: readFileSync(new URL(import.meta.resolve("@zkorp/spq-wallet-core/signer.wasm"))) });
  // A devnet's watchtowers are three of its funded accounts: their keys are public.
  const key = [248, 250, 252].map((i) => fundedKey(net, i)).find((k) => k.address === me);
  if (!key) throw new Error(`no key for ${me}: only a devnet's funded watchtowers have a public one`);
  return key;
}
const key = mode === "--live" ? await liveKey() : null;
const delays = net.delay_params.alert_delays_seconds;
log(key ? "LIVE: alerts are sent" : "DRY RUN: nothing is sent (--live to send)", `watchtower ${me}`);

/** The delayed transactions read so far, of the accounts that name this watchtower. */
const seen = new Map<Hex, { sender: Hex; at: number }>();
/** Those a rule fired on, until they no longer wait; `held` once an alert holds them long enough. */
const flagged = new Map<Hex, { sender: Hex; at: number; level: number; rules: string; held: boolean }>();

const started = Date.now() / 1000;
/** A dry run leaves no trace on the chain: after a restart, it decides again on what still waits, and says so. */
const describe = (hash: Hex, t: { sender: Hex; at: number }) =>
  [`account ${t.sender}`, `transfer ${hash}`, ...(t.at < started ? ["requested before this start"] : [])];

/** When the indexer first failed to answer for the transfer being read, and when one was last decided on without it, in ms. */
let silentSince: number | null = null;
let gaveUpAt = 0;

/**
 * The recipients its sender had never paid; null when the indexer has not answered for INDEXER_WAIT_SECS, or
 * not even once when the transfer before met the same silence: an outage does not cost that wait for each.
 */
async function newRecipientsOf(hash: Hex): Promise<string[] | null> {
  try {
    const r = await fetch(`${INDEXER}/api/new-recipients/${hash}`, { signal: AbortSignal.timeout(10_000) });
    if (r.status === 404) gaveUpAt = 0; // it answers, and is only behind: worth the whole wait again
    if (!r.ok) throw new Error(`the indexer does not have ${hash} yet (HTTP ${r.status})`);
    const list = (await r.json()) as string[];
    silentSince = null;
    gaveUpAt = 0;
    return list;
  } catch (e) {
    const now = Date.now();
    silentSince ??= now;
    if (now - silentSince < INDEXER_WAIT_SECS * 1000 && now - gaveUpAt >= INDEXER_WAIT_SECS * 1000) throw e; // read again at the next poll
    silentSince = null;
    gaveUpAt = now;
    log("ERROR", `transfer ${hash}`, "decided on without the new-recipient rule", e instanceof Error ? e.message : String(e));
    return null;
  }
}

async function read(tx: TxBody, at: number) {
  if (tx.effect !== "delayed" || seen.has(tx.hash)) return;
  const sender = await node.account(tx.sender);
  if (!sender.config?.in_force.watchtowers.includes(me)) return;
  const s = await node.transactionStatus(tx.hash);
  if (s.status !== "included") return; // a reorg under way: read again with the new blocks
  // Read back, and settled since: it only counts for a burst.
  if (s.delayed?.state !== "waiting") return void seen.set(tx.hash, { sender: tx.sender, at });
  const newRecipients = (await newRecipientsOf(tx.hash)) ?? [];
  seen.set(tx.hash, { sender: tx.sender, at });
  if (seen.size > 10_000) seen.delete(seen.keys().next().value!); // the oldest: anyone can name a watchtower
  const recent = [...seen.values()].filter((s) => s.sender === tx.sender && s.at > at - limits.burstSecs && s.at <= at).length;
  const found = examine({ transfers: tx.transfers, balance: sender.balance, newRecipients, recent }, limits);
  const what = describe(tx.hash, { sender: tx.sender, at });
  if (!found.length) return log("OK", ...what, "no rule fired");
  for (const f of found) log("SUSPICIOUS", ...what, `rule ${f.rule}`, f.why, `asks for level ${f.level}`);
  const level = Math.max(...found.map((f) => f.level));
  if (!levelToRaise(null, at, level, s.delayed.release_time, delays)) return log("NO ALERT", ...what, "it already waits that long by itself");
  flagged.set(tx.hash, { sender: tx.sender, at, level, rules: found.map((f) => f.rule).join(", "), held: false });
  if (flagged.size > MAX_FLAGGED) flagged.delete(flagged.keys().next().value!); // the oldest: the likeliest to be held already
}

/** Raises at most one alert: the highest level a waiting flagged transfer still needs. */
async function raise() {
  const [own, tip] = await Promise.all([node.account(me), node.tip()]);
  if (own.pool_tx) return; // an alert of ours waits for its block
  const active = own.alert && tip.timestamp < own.alert.expires_at ? own.alert : null;
  let level = 0;
  let because = "";
  for (const [hash, f] of flagged) {
    const s = await node.transactionStatus(hash);
    if (s.status !== "included" || !s.delayed) continue; // a reorg took it out: it may come back
    const what = describe(hash, f);
    if (s.delayed.state !== "waiting") {
      flagged.delete(hash);
      log("ENDED", ...what, s.delayed.reason ? `${s.delayed.state}: ${s.delayed.reason}` : s.delayed.state);
      continue;
    }
    if (f.held) continue;
    const needed = levelToRaise(active, f.at, f.level, s.delayed.release_time, delays);
    f.held = active !== null && needed === 0;
    if (needed > level) {
      level = needed;
      because = [...what, `rules ${f.rules}`].join(" | ");
    }
  }
  if (!level) return;
  const what = [`level ${level} (${delays[level - 1]} s)`, active ? `above the active level ${active.level}` : "no alert was active", because];
  if (!key) {
    flagged.clear(); // said once
    return log("WOULD RAISE", ...what);
  }
  const price = String(BigInt(tip.next_base_price) * 2n + 1n);
  const signed = JSON.parse(key.signAction(JSON.stringify({
    network: net.network_id, nonce: own.nonce, price, priority: "1", signerSet: "owner", action: { kind: "alert", level },
  })));
  await node.submitTransaction(signed.raw);
  log("RAISED", ...what, `alert ${signed.hash}`);
}

let next = Math.max(0, (await node.tip()).height - LOOK_BACK);
let last: Hex | null = null; // the last block read
let failures = 0;
// shortcut: polls block by block, since the API has no stream and no list of an account's waiting transfers.
for (;;) {
  try {
    for (const { height } = await node.tip(); next <= height; next++) {
      const block = await node.block(next, true);
      if (!block?.transactions) throw new Error(`no block at height ${next}`);
      if (last && block.parent_hash !== last) {
        last = null;
        next = Math.max(0, next - LOOK_BACK) - 1; // reorg: what it moved may not have been read
        continue;
      }
      for (const tx of block.transactions) await read(tx, block.timestamp);
      last = block.hash;
    }
    if (flagged.size) await raise();
    failures = 0;
    // For a container's health check: everything up to the tip has been read and decided on.
    if (process.env.HEALTH_FILE) writeFileSync(process.env.HEALTH_FILE, "");
  } catch (e) {
    // One or two in a row are normal: the indexer reads a block a moment after the node has it.
    if (++failures % 10 === 3) log("ERROR", `${failures} in a row`, e instanceof Error ? e.message : String(e));
  }
  await new Promise((r) => setTimeout(r, POLL_MS));
}
