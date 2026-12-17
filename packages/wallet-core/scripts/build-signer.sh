#!/bin/sh
# Rebuilds the vendored signer from an upstream checkout, in Docker.
#   sh packages/wallet-core/scripts/build-signer.sh <path to starknet-l1 checkout>
set -eu
# The image upstream's Dockerfile builds with; rustup takes the toolchain upstream pins.
rust=rust:slim-bookworm@sha256:e7e97f5b70b6b2ddad4aa07a235d2cf56863618ea254483aebf9e93fbac6f3bc
upstream=$(cd "$1" && pwd)
out=$(cd "$(dirname "$0")/../signer" && pwd)
docker run --rm --entrypoint sh -e CARGO_BUILD_JOBS=4 -v "$upstream:/src" -v "$out:/out" \
  -w /src/devtools/demo-wallet "$rust" -c '
    set -e
    apt-get -qq update >/dev/null && apt-get -qq install -y curl >/dev/null
    rustup target add wasm32-unknown-unknown >/dev/null
    curl -sSfL https://github.com/rustwasm/wasm-pack/releases/download/v0.13.1/wasm-pack-v0.13.1-x86_64-unknown-linux-musl.tar.gz | tar xz -C /tmp
    /tmp/wasm-pack-v0.13.1-x86_64-unknown-linux-musl/wasm-pack build signer --target web --release --out-dir /tmp/pkg --no-pack
    cp /tmp/pkg/demo_wallet_signer.js /tmp/pkg/demo_wallet_signer.d.ts /tmp/pkg/demo_wallet_signer_bg.wasm /tmp/pkg/demo_wallet_signer_bg.wasm.d.ts /out/'
sha256sum "$out/demo_wallet_signer_bg.wasm"
