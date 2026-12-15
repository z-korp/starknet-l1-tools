#!/bin/sh
# On an administration machine that can read the ghcr.io packages: pull the six images pinned in
# an env file, and export them for a server that has no registry access (no GitHub token there).
#   sh deploy/images/export.sh <env file with ghcr.io/...@sha256:... references> <output dir>
# Writes <output dir>/spq-images.tar and <output dir>/images.lock, then prints their SHA-256 sums:
# compare those on the server, from this screen, before `docker load` (deploy/README.md, "Images").
#
# Local names use the reserved `.invalid` domain (RFC 2606): no registry can ever serve them, so a
# missing image fails at once instead of being looked up on Docker Hub. Each lock line is
#   VAR=<local name> <image id> <config digest> <registry reference>
# A containerd image store reports the image id (the registry index digest) after `docker load`;
# the classic store reports the config digest. deploy/preflight.sh accepts either, nothing else.
set -eu
env=$1
out=$2
mkdir -p "$out"
: > "$out/images.lock"
names=""
for var in SPQ_NODE_IMAGE SPQ_INDEXER_IMAGE SPQ_WATCHTOWER_IMAGE SPQ_GATEWAY_IMAGE SPQ_EXPLORER_IMAGE SPQ_WALLET_IMAGE; do
  ref=$(sed -n "s/^$var=//p" "$env" | tail -n 1)
  echo "$ref" | grep -Eq '@sha256:[0-9a-f]{64}$' || { echo "$var must be pinned by digest, got '$ref'" >&2; exit 1; }
  docker pull -q "$ref" >/dev/null
  id=$(docker image inspect -f '{{.Id}}' "$ref")
  repo=${ref%@*}
  local="spq.invalid/${repo##*/}:$(echo "$id" | tr ':' '-')"
  docker tag "$ref" "$local"
  echo "$var=$local $id - $ref" >> "$out/images.lock"
  names="$names $local"
done
# shellcheck disable=SC2086 # one argument per image
docker save -o "$out/spq-images.tar" $names
# The config digest of each image, from the archive itself (what a classic image store calls its id).
manifest=$(tar -xOf "$out/spq-images.tar" manifest.json)
while read -r line; do
  local=$(echo "$line" | cut -d' ' -f1 | cut -d= -f2-)
  config=$(echo "$manifest" | tr '{' '\n' | grep -F "\"$local\"" | sed -n 's#.*"Config":"blobs/sha256/\([0-9a-f]\{64\}\)".*#sha256:\1#p')
  [ -n "$config" ] || { echo "no config digest for $local in the archive" >&2; exit 1; }
  echo "$line" | awk -v c="$config" '{ $3 = c; print }'
done < "$out/images.lock" > "$out/images.lock.tmp" && mv "$out/images.lock.tmp" "$out/images.lock"
# The archive must carry exactly these six tags and nothing else.
tags=$(echo "$manifest" | grep -o '"RepoTags":\[[^]]*\]' | sed 's/^"RepoTags":\[//; s/\]$//' | tr ',' '\n' | tr -d '"' | sort)
[ "$tags" = "$(cut -d' ' -f1 "$out/images.lock" | cut -d= -f2- | sort)" ] || { echo "unexpected tags in the archive: $tags" >&2; exit 1; }
echo "Exported. Lines for the server's deploy/.env:"
cut -d' ' -f1 "$out/images.lock"
echo "Registry digests (compare with the Images workflow summary):"
cut -d' ' -f4 "$out/images.lock"
echo "SHA-256, to check on the server before docker load:"
(cd "$out" && sha256sum spq-images.tar images.lock)
