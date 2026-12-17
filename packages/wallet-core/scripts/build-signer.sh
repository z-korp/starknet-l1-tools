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
    curl -sSfLo /tmp/wasm-pack.tgz https://github.com/rustwasm/wasm-pack/releases/download/v0.13.1/wasm-pack-v0.13.1-x86_64-unknown-linux-musl.tar.gz
    echo "c539d91ccab2591a7e975bcf82c82e1911b03335c80aa83d67ad25ed2ad06539  /tmp/wasm-pack.tgz" | sha256sum -c -
    tar xzf /tmp/wasm-pack.tgz -C /tmp
    /tmp/wasm-pack-v0.13.1-x86_64-unknown-linux-musl/wasm-pack build signer --target web --release --out-dir /tmp/pkg --no-pack
    cp /tmp/pkg/demo_wallet_signer.js /tmp/pkg/demo_wallet_signer.d.ts /tmp/pkg/demo_wallet_signer_bg.wasm /tmp/pkg/demo_wallet_signer_bg.wasm.d.ts /out/'
cd "$out" && sha256sum demo_wallet_signer* | tee SHA256SUMS
