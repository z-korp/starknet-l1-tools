import { createServer } from "node:http";
import { SpqClient, TX_FORMAT } from "@zkorp/spq-client";
import { openDb } from "./db.ts";
import { syncOnce, ChainMoved, BATCH } from "./sync.ts";
import { route } from "./api.ts";

const RPC_URL = process.env.SPQ_RPC_URL ?? "http://127.0.0.1:9545/v0";
const DB_PATH = process.env.INDEXER_DB ?? "indexer.db";
const PORT = Number(process.env.INDEXER_PORT ?? 8787);
const HOST = process.env.INDEXER_HOST ?? "127.0.0.1";
const START_HEIGHT = Number(process.env.START_HEIGHT ?? 0);
const POLL_MS = Number(process.env.POLL_MS ?? 1000);

const db = openDb(DB_PATH);
const node = new SpqClient(RPC_URL);
let formatChecked = false;

// shortcut: polls spq_getTip, since the API has no block stream; switch to a subscription once the node offers one.
async function loop() {
  for (;;) {
    try {
      if (!formatChecked) {
        const { tx_format } = await node.network();
        if (tx_format !== TX_FORMAT) throw new Error(`the node's tx_format is "${tx_format}", not "${TX_FORMAT}"`);
        formatChecked = true;
      }
      const r = await syncOnce(db, node, START_HEIGHT);
      if (r.dropped) console.log(`reorg: dropped ${r.dropped}, added ${r.added}, tip ${r.tip?.height}`);
      else if (r.added) console.log(`+${r.added} block(s), tip ${r.tip?.height}`);
      if (r.added >= BATCH) continue; // catching up
    } catch (e) {
      if (!(e instanceof ChainMoved)) console.error("sync:", e instanceof Error ? e.message : e);
    }
    await new Promise((res) => setTimeout(res, POLL_MS));
  }
}

const server = createServer((req, res) => {
  let r: { status: number; body: unknown };
  try {
    r = route(db, req.method ?? "GET", new URL(req.url ?? "/", "http://x"));
  } catch {
    r = { status: 400, body: { error: "bad request" } };
  }
  res.writeHead(r.status, {
    "content-type": "application/json",
    "access-control-allow-origin": "*",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(r.body ?? null));
});
server.headersTimeout = 5_000;
server.requestTimeout = 10_000;
server.listen(PORT, HOST, () => console.log(`indexer: ${RPC_URL} -> ${DB_PATH}, API on http://${HOST}:${PORT}/api`));

loop();
