#!/usr/bin/env bash
# One-shot Cloudflare setup for the GODZILLA mods backend (Worker + D1 + R2).
# Run on YOUR computer (needs Node 18+ and a Cloudflare account):
#     cd worker && bash setup.sh
# Safe to re-run: existing D1 database / R2 bucket are reused.
set -euo pipefail
cd "$(dirname "$0")"

W="npx --yes wrangler"
DB_NAME="godzilla-mods"
BUCKET="godzilla-mods-files"

echo "==> 1/6 Logging in to Cloudflare (a browser window opens)"
if ! $W whoami >/dev/null 2>&1; then $W login; fi

echo "==> 2/6 D1 database '$DB_NAME'"
OUT="$($W d1 create "$DB_NAME" 2>&1 || true)"
echo "$OUT"
DB_ID="$(echo "$OUT" | grep -Eo '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -n1 || true)"
if [ -z "$DB_ID" ]; then
  # Already exists -> look it up
  DB_ID="$($W d1 list --json 2>/dev/null | node -e '
    let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
      try{const r=JSON.parse(s).find(d=>d.name==="'"$DB_NAME"'");if(r)console.log(r.uuid||r.id)}catch(e){}})' || true)"
fi
[ -n "$DB_ID" ] || { echo "Could not determine the D1 database_id. Copy it from the Cloudflare dashboard into wrangler.toml and re-run."; exit 1; }
echo "database_id = $DB_ID"
sed -i.bak -E "s/^database_id *=.*/database_id = \"$DB_ID\"/" wrangler.toml && rm -f wrangler.toml.bak

echo "==> 3/6 R2 bucket '$BUCKET'"
$W r2 bucket create "$BUCKET" || echo "(bucket probably exists already - continuing)"

echo "==> 4/6 Creating tables"
$W d1 execute "$DB_NAME" --remote --file=schema.sql

echo "==> 5/6 Admin login secrets (stored in Cloudflare, never in the repo)"
read -r -p "Admin username [Administrator]: " ADMIN_USER; ADMIN_USER="${ADMIN_USER:-Administrator}"
read -r -s -p "Admin password: " ADMIN_PASS; echo
[ ${#ADMIN_PASS} -ge 12 ] || { echo "Use a password of at least 12 characters."; exit 1; }
printf '%s' "$ADMIN_USER" | $W secret put ADMIN_USER
printf '%s' "$ADMIN_PASS" | $W secret put ADMIN_PASS
openssl rand -hex 32 | tr -d '\n' | $W secret put SESSION_SECRET

echo "==> 6/6 Deploying the Worker"
$W deploy

cat <<'EOF'

DONE. Next:
  1. Copy the https://godzilla-mods.<you>.workers.dev URL printed above into ../mods-config.js
  2. git add -A && git commit -m "Configure mods backend" && git push
  3. Open <your-site>/admin and log in.
If your site domain is not xbox360godzilla.com, edit ALLOWED_ORIGIN in wrangler.toml and run:  npx wrangler deploy
EOF
