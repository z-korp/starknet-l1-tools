# A user wallet for Starknet L1: design notes

Starting point: the upstream demo wallet's signer (`devtools/demo-wallet/signer`, `ledger_core` compiled to
WebAssembly with wasm-bindgen) and its API client (`devtools/demo-wallet/lib/nodeApi.ts`). The demo wallet is a
devnet tool: seeds in plain `localStorage`, devnet keys. This document lists what a user wallet needs on top of
it, with measurements taken on 2026-12-10 at upstream commit `3de81e7`. Our devnet-only v0.1 (`packages/wallet-core`,
`apps/wallet`) implements section 5.

## 1. What the upstream signer already provides

| Function (JS) | Role |
|---|---|
| `WalletKey.fromSeed(scheme, seedHex)` | key from a seed drawn by the browser (`crypto.getRandomValues`) |
| `WalletKey.funded(network, index, scheme)` | keys of a devnet's funded accounts (devnet faucet only, never in a product) |
| `key.address`, `key.publicKey` | address = hash of the public key (default definition, one key) |
| `key.signTransfer(json)` | builds, signs and encodes a transaction of 1 to 16 transfers: `{hash, raw, bodyBytes, transactionBytes, signingMs}` |
| `previewTransfer(...)` | gas, max fee, fee at the base price, balance after |
| `decodeTransaction(raw)` | decodes and verifies a transaction (useful for a confirmation screen) |

The signer reuses `ledger_core` as is: encoding, hashes, gas and signatures are the node's own. We keep it that
way rather than re-implementing the cryptography in TypeScript.

## 2. Measurements

Upstream signer compiled to WebAssembly (`wasm-pack --release`, Rust 1.99.1), run in Node 24 (V8, one thread)
on a development machine (Windows 11, x86-64). Five signatures per scheme, one-recipient transfer.

| Scheme | Seed | Public key | Key generation | Signing (median, min–max) | Signed transaction |
|---|---|---|---|---|---|
| SLH-BLAKE2s-128s (devnet) | 48 B | 32 B | 34 ms | **259 ms** (240–305) | **8,017 B** |
| SLH-DSA-SHA2-128s (FIPS 205) | 48 B | 32 B | 51 ms | **433 ms** (402–452) | **8,017 B** |

- A one-transfer transaction: 128 B body + 32 B public key + 7,856 B signature (SLH-DSA "s") + 1 B scheme tag.
  Each extra transfer adds 48 B to the body; the signature does not change.
- Signing is slow for a UI (¼ to ½ s per transaction), so it runs in a Web Worker (as the demo wallet does,
  `lib/signer/signer.worker.ts`). In the browser (headless Edge, worker) our wallet takes about 0.5 s from the
  click to the node accepting the transaction. Not measured on mobile yet; a mid-range phone will be slower.
- The final scheme is not chosen upstream: the wallet reads `scheme` from `spq_getNetwork` and refuses a network
  whose scheme it does not know.
- SLH-DSA is stateless: signing twice with one key is fine (unlike XMSS/LMS), so there is no counter to keep in
  sync across devices.

## 3. Keys: generation and storage

- **Generation.** A 48-byte seed (`seedLength(scheme)`), key derived by `fromSeed`. Today an address is
  H(public key): nothing to register on chain, the first transfer received creates the account (and costs the
  sender 20,000 gas).
- **Backup.** A 48-byte seed does not fit a 24-word BIP-39 phrase (32 bytes). v0.1: a 24-word phrase (32 bytes
  of entropy) stretched to 48 bytes by HKDF-SHA-256, salt `zkorp/spq/seed/v0`, info
  `<genesis_hash>/<scheme>/<index>`, so keys are kept separate per network, per scheme and per account index.
  No derivation scheme is defined upstream, so another wallet will not find the same accounts until there is a
  shared standard; we would happily follow one.
- **At rest.** The phrase is encrypted (AES-256-GCM, key from the password by PBKDF2-SHA-256, 600,000
  iterations), never stored in plain text. The seed lives only in the signing worker and is dropped on lock.
  v0.1 keeps the encrypted vault in `localStorage`; IndexedDB or Argon2id are possible next steps.
- **Extension.** The same in `chrome.storage.local`, the signing worker in the offscreen document or the service
  worker, so the web page never sees the seed.
- **Later (k-of-n multisig).** The account format plans several keys, a guardian, delays and watchtowers. The
  wallet's data model should hold a list of keys per account, not a single key, from the start.

## 4. What the API is missing for a wallet

1. **Account history**: no method. It takes our indexer (`apps/indexer`, `GET /api/account/:addr`) or a
   node-side `spq_getAccountTransactions`.
2. **Actual fee of an included transaction**: the wallet displays `receipt.gas`, `receipt.burned`, and
   `receipt.priority_fee` when the node supplies them in `spq_getTransactionStatus`. A status change after
   a reorg clears the old receipt. Nodes exposing only the block gas still support the pre-send fee preview.
3. **Notifications**: no subscription (WebSocket/SSE) to new blocks or to a transaction's status; the wallet
   polls every few seconds.
4. **Fee estimation**: only `next_base_price`. Nothing on usual priorities or pool fill; a `spq_getFeeHistory`
   (base price and priorities of the last N blocks) would be enough.
5. **Account rules**: an account's config (keys, threshold, guardian, delays, watchtowers), pending delayed
   transfers and alerts are not readable. The node does not run them yet, but a wallet will need to show "this
   transfer executes in 24 h, cancellable", so a read method should come with the feature.
6. **Reads at a past height**: `at` only accepts the tip; there is no balance at a given block.
7. **Public nodes**: the API is not authenticated and has no rate limiting; a public deployment needs a gateway
   (TLS, rate limits, method allow-list) in front of a `ROLE=api` node.

## 5. v0.1 scope (devnet only)

A **web** wallet first (Next.js, like the explorer and the demo wallet), an extension later on the same core.

- **Shared core** `packages/wallet-core`: the upstream signer in WebAssembly (vendored unmodified, pinned to the
  node's commit, see `signer/SOURCE.md`), encrypted vault, 24-word phrase to 48-byte seed, transfer building
  and preview, `@zkorp/spq-client`.
- **Screens**: create/import (24 words), lock/unlock with auto-lock, balance and nonce (`spq_getAccount`),
  history (indexer), send with gas and fee preview, tracking until inclusion and then `depth ≥ 6` (reorgs are
  frequent), links to the explorer, and a devnet faucet.
- **Differences from the plan**: one recipient per send in the UI (the signer accepts 16); the vault is in
  `localStorage` (encrypted) rather than IndexedDB.
- **Out of scope for v0.1**: multisig, guardian, delays and watchtowers (the node does not run them), hardware
  wallets (no firmware signs SLH-DSA today), mainnet, and anything of value: the vault and the derivation need an
  external security review first.
