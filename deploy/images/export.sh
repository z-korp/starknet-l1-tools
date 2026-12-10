#!/bin/sh
# On an administration machine that can read the ghcr.io packages: pull the five images pinned in
# an env file, and export them for a server that has no registry access (no GitHub token there).
#   sh deploy/images/export.sh <env file with ghcr.io/...@sha256:... references> <output dir>
# Writes <output dir>/spq-images.tar and <output dir>/images.lock. Each lock line is
#   VAR=<local name> <image id> <registry reference>
# The local name embeds the image id; the image id is the digest of the image's configuration,
# which `docker save` / `docker load` keep unchanged: deploy/preflight.sh checks it on the server.
set -eu
env=$1
out=$2
mkdir -p "$out"
: > "$out/images.lock"
names=""
for var in SPQ_NODE_IMAGE SPQ_INDEXER_IMAGE SPQ_GATEWAY_IMAGE SPQ_EXPLORER_IMAGE SPQ_WALLET_IMAGE; do
  ref=$(sed -n "s/^$var=//p" "$env" | tail -n 1)
  echo "$ref" | grep -Eq '@sha256:[0-9a-f]{64}$' || { echo "$var must be pinned by digest, got '$ref'" >&2; exit 1; }
  docker pull -q "$ref" >/dev/null
  id=$(docker image inspect -f '{{.Id}}' "$ref")
  repo=${ref%@*}
  local="spq-local/${repo##*/}:$(echo "$id" | tr ':' '-')"
  docker tag "$ref" "$local"
  echo "$var=$local $id $ref" >> "$out/images.lock"
  names="$names $local"
done
# shellcheck disable=SC2086 # one argument per image
docker save -o "$out/spq-images.tar" $names
echo "Exported to $out/spq-images.tar. Lines for the server's deploy/.env (with SPQ_PULL_POLICY=never):"
cut -d' ' -f1 "$out/images.lock"
