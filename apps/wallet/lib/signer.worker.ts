/// <reference lib="webworker" />
/**
 * Holds the account's signing key off the main thread: the page sends the seed once on unlock
 * and gets back only addresses, previews and signed transactions. Terminating the worker is the lock.
 */
import type { NetworkInfo } from "@zkorp/spq-client";
import { initSigner, WalletKey, fundedKey, signTransfer, preview, type TransferRequest } from "@zkorp/spq-wallet-core/signer";

export type Request =
  | { op: "load"; scheme: string; seed: string }
  | { op: "sign"; request: TransferRequest }
  | { op: "preview"; request: TransferRequest; newRecipients: string[]; basePrice: string; balance: string }
  | { op: "faucetAddress"; net: NetworkInfo; index: number }
  | { op: "faucet"; net: NetworkInfo; index: number; request: TransferRequest };

let key: WalletKey | undefined;
const ready = initSigner({ module_or_path: "/signer.wasm" });

self.onmessage = async (e: MessageEvent<{ id: number; req: Request }>) => {
  const { id, req } = e.data;
  try {
    await ready;
    let result: unknown;
    if (req.op === "load") {
      key?.free();
      key = WalletKey.fromSeed(req.scheme, req.seed);
      result = { address: key.address };
    } else if (req.op === "sign") {
      if (!key) throw new Error("locked");
      result = signTransfer(key, req.request);
    } else if (req.op === "preview") {
      if (!key) throw new Error("locked");
      result = preview(key, req.request, req.newRecipients, req.basePrice, req.balance);
    } else {
      // Devnet only: the funded accounts' keys are public by design.
      const faucet = fundedKey(req.net, req.index);
      result = req.op === "faucetAddress" ? faucet.address : signTransfer(faucet, req.request);
      faucet.free();
    }
    self.postMessage({ id, result });
  } catch (err) {
    self.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
  }
};
