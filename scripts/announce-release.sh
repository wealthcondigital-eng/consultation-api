#!/usr/bin/env bash
#
# Tell every app user that a new version is on Google Play.
#
# The API's Play watcher does this by itself once it can read the Play Console
# (see DEPLOYMENT.md, "New-version notifications"). This is the manual way, for
# before that is set up or for a release it missed. Run it only once the
# release is at 100% on Play — before that, most phones told about it cannot
# get it yet.
#
#   bash scripts/announce-release.sh 18 1.0.18 "Faster booking
#   New colours"
#
# Arguments: build number (the 18 in 1.0.18+18), version name, optional
# "What's new" text, one point per line, and optional update mode:
# `immediate` blocks the app until it is updated, `flexible` (the default)
# can be put off. Change it later with scripts/set-update-mode.sh. Sending the same build twice is
# harmless: the second run answers already_announced and sends nothing.
set -euo pipefail

HOST="${DEPLOY_HOST:-root@103.127.31.153}"
KEY="${DEPLOY_KEY:-$HOME/.ssh/consultation_deploy}"

CODE="${1:?build number, e.g. 18}"
NAME="${2:?version name, e.g. 1.0.18}"
NOTES="${3:-}"
MODE="${4:-flexible}"

# JSON-encoded here so quotes and new lines in the notes survive the trip.
BODY=$(node -e 'console.log(JSON.stringify({versionCode: Number(process.argv[1]), versionName: process.argv[2], releaseNotes: process.argv[3], updateMode: process.argv[4]}))' "$CODE" "$NAME" "$NOTES" "$MODE")

# Base64 across the ssh hop, so no quoting in the notes can break the command.
BODY64=$(printf '%s' "$BODY" | base64 | tr -d '\n')

ssh -i "$KEY" -o BatchMode=yes "$HOST" "BODY64=$BODY64 bash -s" <<'REMOTE'
set -euo pipefail
BODY=$(printf '%s' "$BODY64" | base64 -d)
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

curl -s -X POST "$BASE/admin/app-updates/announce" \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d "$BODY"
echo
REMOTE
