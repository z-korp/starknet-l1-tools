#!/bin/sh
# Checks deploy/.env against the rest of the deployment before `docker compose up`. Read only.
# Run from the repository root, as the account that runs the stack:
#   sh deploy/preflight.sh deploy/.env                         # images pulled from ghcr.io
#   sh deploy/preflight.sh deploy/.env deploy/images.lock      # images loaded by hand (deploy/images)
# Exits with the number of failed checks.
set -u
env=$1
lock=${2:-}
fails=0
get() { sed -n "s/^$1=//p" "$env" | tail -n 1; }
ok() { echo "ok    $1"; }
ko() { echo "FAIL  $1"; fails=$((fails + 1)); }

echo "== hostnames"
for var in SPQ_EXPLORER_HOST SPQ_WALLET_HOST SPQ_RPC_HOST; do
  h=$(get "$var")
  grep -Eq "^[[:space:]]*- hostname: $h[[:space:]]*$" deploy/cloudflared/config.yml \
    && ok "$var=$h is routed by deploy/cloudflared/config.yml" || ko "$var='$h' is not a hostname in deploy/cloudflared/config.yml"
done

echo "== tunnel"
uid=$(get SPQ_TUNNEL_UID)
gid=$(get SPQ_TUNNEL_GID)
case "$uid:$gid" in
  0:*|*:0|:*|*:) ko "SPQ_TUNNEL_UID and SPQ_TUNNEL_GID must be set and not 0 (cloudflared would run as root)";;
  *) ok "cloudflared runs as $uid:$gid";;
esac
cred=$(get SPQ_TUNNEL_CREDENTIALS_FILE)
if [ -f "$cred" ]; then
  [ "$(stat -c '%a %u' "$cred")" = "600 $uid" ] && ok "credentials file is mode 600, owned by $uid" \
    || ko "credentials file is $(stat -c '%a, owner %u' "$cred"), expected 600, owner $uid"
  id=$(get SPQ_TUNNEL_ID)
  grep -Eq "\"TunnelID\"[[:space:]]*:[[:space:]]*\"$id\"" "$cred" && ok "credentials file is the tunnel $id's" || ko "credentials file does not belong to SPQ_TUNNEL_ID=$id"
  for c in "$(dirname "$cred")/cert.pem" "$HOME/.cloudflared/cert.pem"; do
    [ -e "$c" ] && ko "$c is on this server: the account certificate belongs on the administration machine only"
  done
else
  ko "credentials file '$cred' not found"
fi

echo "== images"
policy=$(get SPQ_PULL_POLICY)
for var in SPQ_NODE_IMAGE SPQ_INDEXER_IMAGE SPQ_GATEWAY_IMAGE SPQ_EXPLORER_IMAGE SPQ_WALLET_IMAGE; do
  ref=$(get "$var")
  if [ "$policy" = never ]; then
    [ -n "$lock" ] || { ko "SPQ_PULL_POLICY=never needs the images.lock written by deploy/images/export.sh"; break; }
    line=$(grep "^$var=" "$lock" | tail -n 1)
    want_ref=$(echo "$line" | cut -d' ' -f1 | cut -d= -f2-)
    want_id=$(echo "$line" | cut -d' ' -f2)
    have_id=$(docker image inspect -f '{{.Id}}' "$ref" 2>/dev/null)
    if [ "$ref" != "$want_ref" ]; then ko "$var=$ref, but the lock says $want_ref"
    elif [ -z "$have_id" ]; then ko "$var: $ref is not loaded (docker load)"
    elif [ "$have_id" != "$want_id" ]; then ko "$var: loaded image is $have_id, expected $want_id"
    else ok "$var: $ref is image $want_id"
    fi
  else
    echo "$ref" | grep -Eq '@sha256:[0-9a-f]{64}$' && ok "$var pinned by digest" || ko "$var='$ref' is not pinned by digest"
  fi
done

echo "== $fails failed check(s)"
exit "$fails"
