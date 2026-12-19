/**
 * The upstream demo-wallet signer (`ledger_core` in WebAssembly), vendored in ../signer and
 * pinned: see ../signer/SOURCE.md. Signing takes 250 to 450 ms: call it from a Web Worker in a page.
 */
import { schemeNames, type NetworkInfo } from "@zkorp/spq-client";
import init, { initSync, WalletKey, seedLength, decodeTransaction } from "../signer/demo_wallet_signer.js";

export { WalletKey, seedLength };
/** Loads the module from a URL or a response (browser) or from its bytes (`initSync`, Node). */
export { init as initSigner, initSync as initSignerSync };

export interface TransferRequest {
  /** `spq_getNetwork.network_id`: part of what is signed. */
  network: number;
  nonce: number;
  price: string;
  priority: string;
  transfers: { recipient: string; amount: string }[];
  /** 32 bytes as `0x` and 64 hex digits, signed with the body and public; absent for none. */
  metadata?: string;
}

export interface SignedTransfer {
  hash: string;
  raw: string;
  bodyBytes: number;
  transactionBytes: number;
}

export interface TransferPreview {
  waits: boolean;
  bodyBytes: number;
  gas: number;
  totalAmount: string;
  maxFee: string;
  feeAtBasePrice: string | null;
  burnedAtBasePrice: string | null;
  tipAtBasePrice: string | null;
  balanceAfter: string | null;
}

/** What the gateway and the tests read of a decoded transaction (the signer's `TransactionView`). */
export interface TransactionView {
  hash: string;
  sender: string;
  nonce: number;
  price: string;
  priority: string;
  senderSigners: { keyHash: string }[];
  guardianSigners: { keyHash: string }[];
  tripletIndex: number | null;
  action: "transfer" | "change_config" | "alert";
  transfers: { recipient: string; amount: string }[];
  signaturesVerify: boolean;
  /** 32 bytes as `0x` hex, or null for none. */
  metadata: string | null;
}

/**
 * The key of funded account `index` of a devnet. Its public seed makes it a faucet, not a secret. A network's
 * schemes take the indices in turn: with k of them, `index` has scheme index mod k (the signer's `funded`).
 */
export function fundedKey(net: NetworkInfo, index: number): WalletKey {
  return WalletKey.funded(BigInt(net.network_id), index, schemeNames(net));
}

// The accounts signed for here have no guardian: the owner signs alone.
function action({ transfers, ...request }: TransferRequest) {
  const sums = new Map<string, bigint>();
  for (const { recipient, amount } of transfers) {
    if (!/^[0-9]+$/.test(amount) || !BigInt(amount)) throw new Error("Expected a positive amount");
    const address = recipient.toLowerCase();
    sums.set(address, (sums.get(address) ?? 0n) + BigInt(amount));
  }
  const lines = [...sums.keys()].sort().map(recipient => ({ recipient, amount: String(sums.get(recipient)) }));
  return JSON.stringify({ ...request, signingMode: "owner", action: { kind: "transfers", tripletIndex: 0, transfers: lines } });
}

export function signTransfer(key: WalletKey, request: TransferRequest): SignedTransfer {
  return JSON.parse(key.signAction(action(request)));
}

/** The cost of `request` for an account that never changed its config; `newRecipients` have no record yet. */
export function preview(key: WalletKey, request: TransferRequest, newRecipients: string[], basePrice: string, balance: string): TransferPreview {
  return JSON.parse(key.previewAction(action(request), JSON.stringify({ newRecipients, basePrice, balance })));
}

/** The transaction `raw` encodes; throws on anything but a canonical encoding. */
export function decode(raw: string, network: number): TransactionView {
  return JSON.parse(decodeTransaction(raw, BigInt(network)));
}
