#!/usr/bin/env bash
#
# Make an app release immediate (the app blocks until it is updated) or
# flexible (a sheet the user can put off with Later).
#
#   bash scripts/set-update-mode.sh immediate        # the newest release
#   bash scripts/set-update-mode.sh flexible 21      # build 21 (1.0.21+21)
#
# Any phone below an immediate release is blocked, even if Play offers it a
# newer flexible one. Phones pick it up on their next check: on launch, on
# coming back to the app after an hour, or at once on an update notification.
# The release must be known to the server first (the Play watcher, or
# scripts/announce-release.sh).
set -euo pipefail

HOST="${DEPLOY_HOST:-root@103.127.31.153}"
KEY="${DEPLOY_KEY:-$HOME/.ssh/consultation_deploy}"

MODE="${1:?immediate or flexible}"
CODE="${2:-}"

case "$MODE" in
  immediate|flexible) ;;
  *) echo "mode must be immediate or flexible" >&2; exit 1 ;;
esac
if [ -n "$CODE" ] && ! [[ "$CODE" =~ ^[0-9]+$ ]]; then
  echo "build number must be a number, e.g. 21" >&2
  exit 1
fi

if [ -n "$CODE" ]; then
  BODY="{\"mode\":\"$MODE\",\"versionCode\":$CODE}"
else
  BODY="{\"mode\":\"$MODE\"}"
fi

ssh -i "$KEY" -o BatchMode=yes "$HOST" "BODY='$BODY' bash -s" <<'REMOTE'
set -euo pipefail
BASE=https://api.nesliferesearch.com
ENV=/srv/consultation/api/.env
EMAIL=$(grep -E '^ADMIN_EMAIL=' "$ENV" | cut -d= -f2-)
PASSWORD=$(grep -E '^ADMIN_PASSWORD=' "$ENV" | cut -d= -f2-)

TOKEN=$(curl -s -X POST "$BASE/admin/auth/login" -H 'content-type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}" | grep -oE '"token":"[^"]+"' | cut -d'"' -f4)

if [ -z "$TOKEN" ]; then
  echo "could not sign in as the admin in $ENV" >&2
  exit 1
fi

curl -s -X POST "$BASE/admin/app-updates/mode" \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d "$BODY"
echo
REMOTE
