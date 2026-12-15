# Vendored signer

`devtools/demo-wallet/signer` of https://github.com/starkware-libs/starknet-l1 (Apache-2.0), at commit
`e3c2130` ("feat(devtools): the demo wallet co-signs with the guardian and follows delayed transfers (#385)"), built with `wasm-pack 0.13.1 --target web --release`
on Rust 1.99.1 (the toolchain upstream pins). Files are wasm-pack's output, unmodified.

| File | SHA-256 |
|---|---|
| `demo_wallet_signer_bg.wasm` | `68b26399a87cba142996035cb4a465fce2517572cd2739c283b2f5dedc397cff` |

CI checks it against `SHA256SUMS`.

Rebuild (Docker, no local Rust): `sh packages/wallet-core/scripts/build-signer.sh ../starknet-l1`, with the
upstream checkout at the commit above. Bumping the commit means rebuilding, updating this file, and checking
that the derivation tests still give the same addresses.
