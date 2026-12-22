/**
 * The watchtower's demonstration end to end, against a running devnet with the defaults of README.md: about
 * twenty minutes. Starts the indexer and the explorer, runs the demonstration, and reads it back in the pages.
 *   npm run build -w apps/explorer && npm run e2e:watchtower
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SPQ_RPC_URL = process.env.SPQ_RPC_URL ?? "http://127.0.0.1:9545/v0";
const [INDEXER_PORT, EXPLORER_PORT] = ["18788", "13001"];
const INDEXER_URL = `http://127.0.0.1:${INDEXER_PORT}`;
const EXPLORER_URL = `http://127.0.0.1:${EXPLORER_PORT}`;
const root = join(import.meta.dirname, "..");
const children: ChildProcess[] = [];
after(() => children.forEach((c) => c.kill()));

function start(args: string[], cwd: string, env: Record<string, string>) {
  const child = spawn(process.execPath, args, { cwd: join(root, cwd), env: { ...process.env, SPQ_RPC_URL, INDEXER_URL, EXPLORER_URL, ...env }, stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  let out = "";
  child.stdout!.on("data", (d) => (out += d));
  return new Promise<{ code: number | null; out: string }>((r) => child.on("close", (code) => r({ code, out })));
}
const page = async (url: string) => {
  const r = await fetch(url);
  assert.equal(r.status, 200, url);
  return (await r.text()).replace(/<script.*?<\/script>/gs, "").replace(/<!--.*?-->/g, "");
};

test("the demonstration: an alert, a transfer pushed back, a cancellation, and all of it in the explorer", async () => {
  start(["src/main.ts"], "apps/indexer", { INDEXER_DB: join(mkdtempSync(join(tmpdir(), "spq-wt-")), "indexer.db"), INDEXER_PORT });
  start([join(root, "node_modules/next/dist/bin/next"), "start", "-p", EXPLORER_PORT], "apps/explorer", {});
  for (let i = 0; !(await fetch(`${EXPLORER_URL}/reorgs`).then((r) => r.ok, () => false)); i++) {
    assert.ok(i < 60, "the explorer did not start");
    await new Promise((r) => setTimeout(r, 1000));
  }
  const { code, out } = await start(["src/demo.ts"], "apps/watchtower", {});
  console.log(out);
  assert.equal(code, 0);

  const [tower, account] = [...out.matchAll(/=== .*(\/account\/0x\w{64})/g)].map((m) => m[1]);
  const [normal, suspicious] = [...out.matchAll(/=== .*\/tx\/(0x\w{64})/g)].map((m) => m[1]);
  const line = (tag: string, hash: string) => out.split("\n").filter((l) => l.includes(`| ${tag} |`) && l.includes(hash)).join("\n");
  assert.match(line("OK", normal), /no rule fired/);
  assert.match(line("SUSPICIOUS", suspicious), /rule large-amount[^]*rule new-recipient/);
  assert.match(line("RAISED", suspicious), /level 4 \(21600 s\)/);
  assert.equal(line("RAISED", normal) + line("SUSPICIOUS", normal), "");

  const towerPage = await page(EXPLORER_URL + tower);
  for (const text of ["alert level 4", "Accounts that name this watchtower", account]) assert.ok(towerPage.includes(text), `watchtower page: ${text}`);
  const held = await page(`${EXPLORER_URL}/tx/${suspicious}`);
  for (const text of ["Watcher history", "alert level 4 of watchtower", tower]) assert.ok(held.includes(text), `transfer page: ${text}`);
  // Cancellation is visible to the indexer only once the config transaction is indexed.
  for (let i = 0; !(await page(EXPLORER_URL + account)).includes("dropped"); i++) {
    assert.ok(i < 60, "cancellation did not reach the account history");
    await new Promise(r => setTimeout(r, 1000));
  }
  assert.ok(!(await page(`${EXPLORER_URL}/tx/${normal}`)).includes("Watcher history"), "the normal transfer was held by nothing");

  // The indexer's own record of both: the first deadline, the one the alert pushed back, the cancellation, the release.
  const history = await page(`${EXPLORER_URL}/tx/${suspicious}`);
  for (const text of ["Delayed transfer history", "first given by the node", "deadline pushed back to", "config change"]) assert.ok(history.includes(text), `transfer history: ${text}`);
  assert.ok((await page(`${EXPLORER_URL}/tx/${normal}`)).includes("released: the recipients were paid"), "the normal transfer's release");
  // The devnet's own load may list newer transfers first: walk the explorer's pages (50 a page) to each one.
  for (const [hash, state, pushed] of [[suspicious, "dropped", true], [normal, "released", false]] as const) {
    let after = "";
    for (let i = 0; ; i++) {
      assert.ok(i < 40, `${hash} is not among the ${state} transfers`);
      const p = await (await fetch(`${INDEXER_URL}/api/delayed?state=${state}&limit=50${after && `&after=${after}`}`)).json();
      const row = p.transfers.find((t: { hash: string }) => t.hash === hash);
      if (row) {
        assert.equal(row.pushed, pushed, `${hash} pushed back`);
        const list = await page(`${EXPLORER_URL}/delayed?state=${state}${after && `&after=${after}`}`);
        assert.ok(list.includes(`/tx/${hash}`) && (!pushed || list.includes("pushed back")), `delayed transfers page: ${hash}`);
        break;
      }
      assert.ok(p.next, `${hash} is not among the ${state} transfers`);
      after = p.next;
    }
  }
});
