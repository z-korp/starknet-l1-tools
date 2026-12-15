import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { SpqClient, TX_FORMAT } from "@zkorp/spq-client";
import { initSignerSync, fundedKey } from "@zkorp/spq-wallet-core/signer";
import { createHandler } from "./gateway.ts";

const env = (k: string, d: string) => process.env[k] ?? d;
const NODE_URL = env("NODE_URL", "http://127.0.0.1:9545/v0");
const node = new SpqClient(NODE_URL);

// The funded accounts' keys are public (derived from the network id): transactions from them are the faucet.
const net = await (async () => {
  for (;;) {
    try {
      const n = await node.network();
      if (n.tx_format !== TX_FORMAT) throw new Error(`the node's tx_format is "${n.tx_format}", not "${TX_FORMAT}"`);
      return n;
    } catch (e) {
      console.error("waiting for the node:", e instanceof Error ? e.message : e);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
})();
initSignerSync({ module: readFileSync(createRequire(import.meta.url).resolve("@zkorp/spq-wallet-core/signer.wasm")) });
const funded = new Set<string>();
for (let i = 0; i < net.funded_accounts; i++) {
  const k = fundedKey(net, i);
  funded.add(k.address);
  k.free();
}

const handler = createHandler({
  nodeUrl: NODE_URL,
  indexerUrl: env("INDEXER_URL", "http://127.0.0.1:8787"),
  maxBodyBytes: Number(env("MAX_BODY_BYTES", "32768")),
  maxBatch: Number(env("MAX_BATCH", "10")),
  inFlight: { total: Number(env("IN_FLIGHT", "64")), blocks: Number(env("IN_FLIGHT_BLOCKS", "6")), blocksPerClient: Number(env("IN_FLIGHT_BLOCKS_PER_CLIENT", "2")) },
  rate: { perSec: Number(env("RATE_PER_SEC", "10")), burst: Number(env("RATE_BURST", "40")) },
  submit: { perMin: Number(env("SUBMIT_PER_MIN", "6")), burst: Number(env("SUBMIT_BURST", "3")) },
  faucet: {
    perHour: Number(env("FAUCET_PER_HOUR", "6")),
    globalPerMin: Number(env("FAUCET_GLOBAL_PER_MIN", "30")),
    maxAmount: BigInt(env("FAUCET_MAX_AMOUNT", "1000000000")),
    maxPriority: BigInt(env("FAUCET_MAX_PRIORITY", "10")),
  },
  fundedAccounts: funded,
  allowOrigin: env("ALLOW_ORIGIN", "*"),
}, fetch, Date.now, () => node.tip());

const server = createServer((req, res) => {
  handler(req, res).catch(() => {
    if (!res.headersSent) res.writeHead(500).end();
  });
});
server.headersTimeout = 5_000;
server.requestTimeout = 10_000;
server.maxConnections = 512;
const port = Number(env("PORT", "8080"));
server.listen(port, () => console.log(`gateway on :${port} -> ${NODE_URL} (network ${net.network_id}, ${funded.size} faucet accounts)`));
