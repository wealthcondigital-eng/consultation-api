#!/usr/bin/env bash
#
# Finish the consult.nesliferesearch.com cutover: issue TLS, retire the dead
# consult.aaryad.com certificate, verify.
#
# Safe to run repeatedly. It does nothing at all unless DNS is actually correct,
# because Let's Encrypt allows only 5 failed validations per hostname per hour
# and a premature run spends one for no reason.
#
# Deploy to the server as /srv/consultation/finish-tls.sh, then:
#   bash /srv/consultation/finish-tls.sh
#
set -euo pipefail

DOMAIN="consult.nesliferesearch.com"
OLD_CERT="consult.aaryad.com"
EXPECT_IP="103.127.31.153"
# Ask the zone's own nameserver, never a cache: a stale recursive answer would
# let a premature certbot run through, which is the thing this guard exists to
# prevent.
AUTH_NS="ns1.dns-parking.com"

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
die() { printf '\n\033[31mABORT:\033[0m %s\n' "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "run as root (needs certbot and nginx)."
command -v dig >/dev/null || die "dig not found. Install it: apt-get install -y dnsutils"

# --- Guard: DNS must point here, with no AAAA ------------------------------
say "1/5  Checking DNS at ${AUTH_NS} (authoritative, no cache)"

a_records=$(dig +short +time=5 +tries=2 "@${AUTH_NS}" "$DOMAIN" A    | sort -u || true)
aaaa_records=$(dig +short +time=5 +tries=2 "@${AUTH_NS}" "$DOMAIN" AAAA | sort -u || true)

printf '     A    : %s\n' "${a_records:-(none)}"
printf '     AAAA : %s\n' "${aaaa_records:-(none)}"

if [[ -n "$aaaa_records" ]]; then
  die "$DOMAIN still has AAAA record(s).

  This host has no IPv6 route, and Let's Encrypt prefers AAAA over A. It will
  reach whatever answers on IPv6, get the wrong content, and fail hard without
  retrying the A record. Delete the AAAA records in the Hostinger DNS panel
  first. See 'Domain and TLS' in DEPLOYMENT.md."
fi

if [[ "$a_records" != "$EXPECT_IP" ]]; then
  die "$DOMAIN does not resolve to this server.

  expected exactly: $EXPECT_IP
  got             : ${a_records:-(none)}

  Rotating addresses on a 60s TTL mean the subdomain is still attached to a
  Hostinger hosting plan. It must be detached (hPanel -> Hosting -> Subdomains)
  before a manual A record will hold. See 'Domain and TLS' in DEPLOYMENT.md."
fi

say "     DNS is correct."

# --- Guard: nginx must already be serving this name ------------------------
say "2/5  Checking nginx is configured for $DOMAIN"
grep -q "server_name ${DOMAIN};" /etc/nginx/sites-available/consultation \
  || die "nginx server_name is not $DOMAIN. Fix the vhost before issuing a cert."
nginx -t

# --- Issue the certificate -------------------------------------------------
say "3/5  Issuing certificate"
if certbot certificates 2>/dev/null | grep -q "Certificate Name: ${DOMAIN}$"; then
  echo "     Certificate already exists; renewing/reinstalling."
fi
# Reuses the existing Let's Encrypt account, so no -m/--agree-tos needed.
certbot --nginx -d "$DOMAIN" --redirect --non-interactive

# --- Retire the dead certificate -------------------------------------------
# Only now that the new cert exists and nginx has been rewritten to use it. The
# reverse order leaves nginx pointing at files that are gone, and it will not
# start.
say "4/5  Retiring the old $OLD_CERT certificate"
if certbot certificates 2>/dev/null | grep -q "Certificate Name: ${OLD_CERT}$"; then
  if grep -q "$OLD_CERT" /etc/nginx/sites-available/consultation; then
    die "nginx still references $OLD_CERT. Not deleting it — that would stop
  nginx from starting. Check the vhost, then re-run."
  fi
  certbot delete --cert-name "$OLD_CERT" --non-interactive
  echo "     Deleted."
else
  echo "     Already gone, nothing to do."
fi

nginx -t && systemctl reload nginx

# --- Verify ----------------------------------------------------------------
say "5/5  Verifying over HTTPS on the real hostname"

printf '     cert: '
echo | openssl s_client -connect "${DOMAIN}:443" -servername "$DOMAIN" 2>/dev/null \
  | openssl x509 -noout -subject -enddate 2>/dev/null | tr '\n' ' '
echo

for probe in "/health:200" "/auth/health:200" "/admin/auth/login:400"; do
  path="${probe%:*}"; want="${probe##*:}"
  if [[ "$path" == "/admin/auth/login" ]]; then
    code=$(curl -s -o /dev/null -w '%{http_code}' -m 15 -X POST \
      -H 'Content-Type: application/json' -d '{}' "https://${DOMAIN}${path}")
  else
    code=$(curl -s -o /dev/null -w '%{http_code}' -m 15 "https://${DOMAIN}${path}")
  fi
  [[ "$code" == "$want" ]] && status="OK" || status="UNEXPECTED (wanted $want)"
  printf '     %-22s -> %s  %s\n' "$path" "$code" "$status"
done

printf '\n     http -> https redirect: '
curl -s -o /dev/null -w '%{http_code} -> %{redirect_url}\n' -m 15 "http://${DOMAIN}/health"

if [[ -x /srv/consultation/verify.sh ]]; then
  say "Full endpoint sweep"
  BASE="https://${DOMAIN}" bash /srv/consultation/verify.sh || true
fi

say "Done. Base URL is now https://${DOMAIN}"
cat <<EOF

Next, on a machine with the source:

  flutter build apk --dart-define=API_BASE_URL=https://${DOMAIN}

The admin console already defaults to this URL; set API_BASE_URL in its .env
only if you need to override it.
EOF
