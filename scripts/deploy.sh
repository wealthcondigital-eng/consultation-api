#!/usr/bin/env bash
#
# Ship the current source to the production VM.
#
# The manual tar/scp/ssh sequence from DEPLOYMENT.md, written down so a redeploy
# is one command and cannot be got half right. Run it from the repository root:
#
#   bash scripts/deploy.sh
#
# Authenticates with ~/.ssh/consultation_deploy. If that key is not on the
# server yet, install it once from a terminal that can type the root password:
#
#   ssh-copy-id -i ~/.ssh/consultation_deploy.pub root@103.127.31.153
#
set -euo pipefail

HOST="${DEPLOY_HOST:-root@103.127.31.153}"
KEY="${DEPLOY_KEY:-$HOME/.ssh/consultation_deploy}"
ARCHIVE="$(mktemp -t consultation_api.XXXXXX).tar.gz"

ssh_() { ssh -i "$KEY" -o BatchMode=yes -o ConnectTimeout=15 "$HOST" "$@"; }

cd "$(dirname "$0")/.."

echo "==> packaging"
# Same exclusions as DEPLOYMENT.md: dependencies and build output are produced
# on the server, and .mongo-data is a local scratch database that must never
# travel. The .env files are held back by redeploy.sh on the far side.
tar -czf "$ARCHIVE" \
  --exclude=node_modules --exclude=dist --exclude=.mongo-data \
  api server docs README.md
echo "    $(du -h "$ARCHIVE" | cut -f1)"

echo "==> uploading"
scp -i "$KEY" -o BatchMode=yes "$ARCHIVE" "$HOST:/tmp/consultation_api.tar.gz"

echo "==> redeploying"
# redeploy.sh backs up the previous release and both .env files, reinstalls,
# rebuilds NestJS, and refuses to restart if dist/main.js did not appear.
ssh_ '/srv/consultation/redeploy.sh /tmp/consultation_api.tar.gz'

echo "==> push credential"
# The key itself travels in the tarball — it lives in api/ — but the .env line
# that points at it does not: redeploy.sh restores the server's own .env after
# extracting, which is what keeps production secrets out of a laptop's copy. So
# the variable has to be written on the far side, once, idempotently.
#
# Getting this wrong is silent, which is why it is a deploy step and not a note
# in a document. The API starts, every route answers, bookings are stored,
# appointments appear on both diaries — and no phone ever makes a sound, because
# PushService found no credential and returned early on every send.
ssh_ 'bash -s' <<'REMOTE'
set -euo pipefail
cd /srv/consultation/api

if [ ! -f firebase-service-account.json ]; then
  echo "    MISSING firebase-service-account.json — push will stay off"
  exit 1
fi

# It signs as the whole Firebase project: it can push to every handset the app
# has ever been installed on. Readable by its owner and nobody else.
chmod 600 firebase-service-account.json

if grep -q '^FIREBASE_SERVICE_ACCOUNT=' .env; then
  echo "    .env already points at a credential"
else
  printf '\n# Added by scripts/deploy.sh — see DEPLOYMENT.md\nFIREBASE_SERVICE_ACCOUNT=/srv/consultation/api/firebase-service-account.json\n' >> .env
  echo "    FIREBASE_SERVICE_ACCOUNT added to .env"

  # redeploy.sh has already restarted the API by this point, so the process
  # running right now was started before that line existed and has no credential
  # in its environment. Without this restart the deploy "succeeds" and push
  # stays off until something else happens to bounce it — which is the exact
  # shape of the original bug, reintroduced by the fix for it.
  pm2 restart consultation-api --update-env >/dev/null
  echo "    restarted consultation-api to pick it up"
fi

# Which project the key signs as, so a mismatch with the app is visible here
# rather than as messaging/mismatched-credential on every send later.
node -e "console.log('    key is for project', require('./firebase-service-account.json').project_id)"
REMOTE

echo "==> play integrity credential"
# The login service (consultation-auth) records Play Integrity verdicts too and
# needs a Google key to decode them. It reuses the Firebase key the API already
# has: the Firebase project is the Cloud project linked in Play Console. Same
# idempotent shape as the push credential above.
ssh_ 'bash -s' <<'REMOTE'
set -euo pipefail
env_file=/srv/consultation/server/.env
if grep -q '^PLAY_INTEGRITY_SERVICE_ACCOUNT=' "$env_file"; then
  echo "    server/.env already points at a credential"
else
  printf '\n# Added by scripts/deploy.sh: Play Integrity decode key (see api/src/integrity)\nPLAY_INTEGRITY_SERVICE_ACCOUNT=/srv/consultation/api/firebase-service-account.json\n' >> "$env_file"
  pm2 restart consultation-auth --update-env >/dev/null
  echo "    PLAY_INTEGRITY_SERVICE_ACCOUNT added; restarted consultation-auth"
fi
REMOTE

echo "==> nginx upload ceiling"
# A certificate may be up to 10 MB (DocumentStorageService.maxBytes) but nginx
# defaults to 1 MB and answers a larger upload with a 413 that never reaches
# Node — so the app would show a generic failure with nothing in the API log.
# Idempotent: adds the directive only when the vhost has not got one.
ssh_ 'bash -s' <<'REMOTE'
set -euo pipefail
vhost=$(grep -rl 'consult.nesliferesearch.com' /etc/nginx/sites-available/ | head -1)
if [ -z "$vhost" ]; then
  echo "    no vhost found — skipped"
elif grep -q 'client_max_body_size' "$vhost"; then
  echo "    already set: $(grep -h 'client_max_body_size' "$vhost" | tr -s ' ')"
else
  cp "$vhost" "$vhost.bak.$(date +%Y%m%d%H%M%S)"
  # Inside the server block, before the first location, so it applies to every
  # proxied route rather than just one.
  sed -i '0,/^\s*server\s*{/s//&\n    client_max_body_size 12m;/' "$vhost"
  nginx -t && systemctl reload nginx
  echo "    client_max_body_size 12m added to $vhost"
fi
REMOTE

echo "==> verifying"
ssh_ 'pm2 list --no-color | sed -n "1,12p"'

# Past DNS, which is not pointed at this server yet. Proves the route is mounted:
# 401 is the app guard rejecting an unauthenticated call, which is the right
# answer and means the handler exists. A 404 here means a stale build.
code=$(curl -s -o /dev/null -w '%{http_code}' -k \
  --resolve consult.nesliferesearch.com:443:"${HOST#*@}" \
  -X POST https://consult.nesliferesearch.com/doctors/me/certificate)

echo "    POST /doctors/me/certificate -> $code"

# Push is the other half of "deployed properly", and the only half whose failure
# mode is silence rather than an error. `false` here means the running process
# has no credential — check `pm2 logs consultation-api` for the PushService line
# at boot, which says whether the file was missing or would not parse.
push=$(curl -s -k --resolve consult.nesliferesearch.com:443:"${HOST#*@}" https://consult.nesliferesearch.com/health | grep -o '"configured":[a-z]*' | cut -d: -f2)

echo "    /health push.configured -> ${push:-unknown}"
if [ "$push" != "true" ]; then
  echo "    WARNING: push is OFF — nothing will ring, confirm or remind."
fi
rm -f "$ARCHIVE"

case "$code" in
  401) echo "OK — route is mounted and guarded." ;;
  404) echo "FAILED — route not mounted; the build did not take." ; exit 1 ;;
  *)   echo "Unexpected status $code — check pm2 logs consultation-api." ; exit 1 ;;
esac
