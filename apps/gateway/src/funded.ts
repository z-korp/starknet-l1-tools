/** The addresses of a devnet's funded accounts, derived in a worker thread: minutes on a tenth of a core. */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { parentPort, workerData } from "node:worker_threads";
import type { NetworkInfo } from "@zkorp/spq-client";
import { initSignerSync, fundedKey } from "@zkorp/spq-wallet-core/signer";

const net = workerData as NetworkInfo;
initSignerSync({ module: readFileSync(createRequire(import.meta.url).resolve("@zkorp/spq-wallet-core/signer.wasm")) });
const funded = new Set<string>();
for (let i = 0; i < net.funded_accounts; i++) {
  const k = fundedKey(net, i);
  funded.add(k.address);
  k.free();
}
parentPort!.postMessage(funded);
