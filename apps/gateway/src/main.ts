import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import { SpqClient, TX_FORMAT } from "@zkorp/spq-client";
import { initSignerSync } from "@zkorp/spq-wallet-core/signer";
import { createGatewayServer, createHandler, type Config } from "./gateway.ts";

const env = (k: string, d: string) => process.env[k] ?? d;
const NODE_URL = env("NODE_URL", "http://127.0.0.1:9545/v0");
const node = new SpqClient(NODE_URL);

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

const config: Config = {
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
  fundedAccounts: null,
  allowOrigin: env("ALLOW_ORIGIN", "*"),
};

const server = createGatewayServer(createHandler(config, fetch, Date.now, () => node.tip()));
const port = Number(env("PORT", "8080"));
server.listen(port, () => console.log(`gateway on :${port} -> ${NODE_URL} (network ${net.network_id}): reads only, until the faucet accounts are derived`));

// The funded accounts' keys are public (derived from the network id): transactions from them are the faucet.
// Reads do not wait for them. An error in the worker ends the process, which is then started again.
new Worker(new URL("./funded.ts", import.meta.url), { workerData: net }).on("message", (funded: Set<string>) => {
  // The network's watchtowers are funded accounts: a list without them is not the node's, and the faucet's limits would
  // not apply. A restart would derive the same one: reads go on, transactions stay refused.
  // shortcut: they all have one scheme when a network has two; check an account of each before running such a network.
  const { watchtowers } = net.delay_params;
  if (!watchtowers.length || !watchtowers.every((w) => funded.has(w))) {
    return console.error(`the ${funded.size} faucet accounts derived are not the node's: no transaction is accepted`);
  }
  config.fundedAccounts = funded;
  console.log(`${funded.size} faucet accounts after ${Math.round(performance.now() / 1000)} s: transactions accepted`);
});
