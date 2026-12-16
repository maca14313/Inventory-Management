#!/usr/bin/env bash
# scripts/build-and-package.sh — build the app and create the deploy archive
# (deployment-guide §6 — MySQL edition per §1/§7/§10).
#
# Produces: deploy/inventory-management-<timestamp>.tar.gz
# Usage:    bash scripts/build-and-package.sh          (root deploy)
#           BASE_PATH=/sub bash scripts/build-and-package.sh
set -e

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DEPLOY_DIR="$PROJECT_DIR/deploy"
BASE_PATH="${BASE_PATH:-}"
ARCHIVE_NAME="inventory-management-$(date +%Y%m%d-%H%M%S).tar.gz"
STAGE_DIR="$PROJECT_DIR/.deploy-stage"

cd "$PROJECT_DIR"

# ── Hide local env from the build ─────────────────────────────────
# Next.js bakes env values (BOTH the .env FILE and exported shell vars)
# into the compiled server bundle at build time. A dev PROD_DATABASE_URL on
# the build machine would leak its password into the shipped archive and the
# app would try to open THAT database on the host.
# 1) move every .env* file away for the duration of the build
# 2) strip PROD_DATABASE_URL (and legacy DB vars) from the build process env
# The trap restores the files even if the build fails.
ENV_HIDE_DIR="$PROJECT_DIR/.env-hidden-during-build"
restore_env_files() {
  if [ -d "$ENV_HIDE_DIR" ]; then
    # dotglob: the glob * must also match dotfiles (.env)
    shopt -s dotglob nullglob
    for f in "$ENV_HIDE_DIR"/*; do
      [ -f "$f" ] && mv -f "$f" "$PROJECT_DIR/$(basename "$f")"
    done
    shopt -u dotglob nullglob
    rmdir "$ENV_HIDE_DIR" 2>/dev/null || true
  fi
}
# Self-healing: restore leftovers from a previous interrupted run first
restore_env_files
rm -rf "$ENV_HIDE_DIR"; mkdir -p "$ENV_HIDE_DIR"
trap restore_env_files EXIT
for f in .env .env.local .env.production .env.production.local; do
  [ -f "$PROJECT_DIR/$f" ] && mv "$PROJECT_DIR/$f" "$ENV_HIDE_DIR/"
done

echo "── [1/4] Building (NEXT_BUILD=true · .env hidden · DB URL stripped) …"
env -u PROD_DATABASE_URL -u DATABASE_URL -u DB_PATH \
  NEXT_BUILD=true NODE_ENV=production BASE_PATH="$BASE_PATH" npx next build
restore_env_files

echo "── [2/4] Staging runtime files (rule 2: NO node_modules) …"
rm -rf "$STAGE_DIR"; mkdir -p "$STAGE_DIR"
cp app.js                 "$STAGE_DIR/"                # Passenger entry (§5.1)
cp deploy-package.json    "$STAGE_DIR/package.json"    # runtime deps only (§5.2)
cp next.config.mjs        "$STAGE_DIR/"                # plain-JS config (§5.3)
cp .env.example           "$STAGE_DIR/"                # env var template (§10)
cp htaccess.txt           "$STAGE_DIR/"                # → public_html/.htaccess (terminal method)
cp DEPLOY-TERMINAL.md     "$STAGE_DIR/"                # terminal-method deploy guide
mkdir -p "$STAGE_DIR/logs"; touch "$STAGE_DIR/logs/.gitkeep"
cp -a public              "$STAGE_DIR/public"          # static assets
cp -a migrations          "$STAGE_DIR/migrations"      # idempotent schema (§5.5)
mkdir -p "$STAGE_DIR/scripts"
cp scripts/migrate.js     "$STAGE_DIR/scripts/"        # manual migration CLI
cp scripts/seed.js        "$STAGE_DIR/scripts/"         # factory-reset CLI
cp scripts/smoke-test.mjs "$STAGE_DIR/scripts/"         # post-deploy API smoke test (all endpoints × all roles)

# compiled output, minus build caches:
mkdir -p "$STAGE_DIR/.next"
for item in .next/*; do
  base=$(basename "$item")
  [ "$base" != "cache" ] && [ "$base" != "dev" ] && cp -a "$item" "$STAGE_DIR/.next/"
done
rm -rf "$STAGE_DIR/.next/types" "$STAGE_DIR/.next/diagnostics"

# No REAL build-machine DB URL may be baked into the compiled server bundle
# (a dev PROD_DATABASE_URL password would leak). Static placeholder strings
# from our own fail-fast error messages / .env.example are expected — the
# check below whitelists them and only fails on actual credential-shaped URLs.
BAD_LEAK=$(grep -rhoE "mysql2?://[^\"' ]+:[^\"' ]+@" "$STAGE_DIR/.next" 2>/dev/null \
  | grep -vE "mysql2?://(USER:PASSWORD|user:pass(word)?|cpuser_appuser:(p%40ssword|password))@" \
  | sort -u || true)
if [ -n "$BAD_LEAK" ]; then
  echo "FAIL: build-machine DB URL leaked into .next:"
  echo "$BAD_LEAK" | sed -E 's/:[^:@]+@/:***@/' | head -5
  rm -rf "$STAGE_DIR"; exit 1
fi

echo "── [3/4] Creating archive (tar preserves symlinks — rule 7) …"
cd "$STAGE_DIR"
tar -czf "$DEPLOY_DIR/$ARCHIVE_NAME" \
  app.js package.json next.config.mjs .env.example htaccess.txt DEPLOY-TERMINAL.md logs/ .next/ public/ scripts/ migrations/
cd "$PROJECT_DIR"; rm -rf "$STAGE_DIR"

echo "── [4/4] Verifying archive …"
mkdir -p "$DEPLOY_DIR"
BAD_NM=$(tar -tzf "$DEPLOY_DIR/$ARCHIVE_NAME" | grep -E "(^|/)node_modules(/|$)" \
         | grep -vE "^(\./)?\.next/node_modules/" || true)
[ -n "$BAD_NM" ] && { echo "FAIL: real node_modules in archive"; exit 1; }
tar -tzf "$DEPLOY_DIR/$ARCHIVE_NAME" | grep -q "BUILD_ID" || { echo "FAIL: no BUILD_ID"; exit 1; }
tar -tzf "$DEPLOY_DIR/$ARCHIVE_NAME" | grep -q "migrations/001" || { echo "FAIL: no migrations"; exit 1; }
grep -q '"mysql2"' "$PROJECT_DIR/deploy-package.json" || { echo "FAIL: mysql2 missing from runtime package.json"; exit 1; }
! grep -q better-sqlite3 "$PROJECT_DIR/deploy-package.json" || { echo "FAIL: better-sqlite3 in runtime package.json (§5.2 ban)"; exit 1; }
echo ""
echo "OK → $DEPLOY_DIR/$ARCHIVE_NAME"
echo ""
echo "Next steps — MySQL + TERMINAL method (no Setup Node.js App extension):"
echo "  See DEPLOY-TERMINAL.md (shipped in the archive). Summary:"
echo "  1. cPanel → MySQL Database Wizard: create db + user + ALL PRIVILEGES (guide §7)"
echo "  2. ~/nodejs — local Node v22 (curl nodejs.org/dist → tar → PATH in ~/.bashrc)"
echo "  3. File Manager: upload .tar.gz → extract to ~/apps/inventory-management/"
echo "  4. Terminal: npm install --cache /tmp/npm-cache --prefer-offline --no-audit"
echo "  5. Terminal: export PROD_DATABASE_URL='mysql://…' (URL-encoded password, guide §10)"
echo "     export APP_SECRET=\$(node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\")"
echo "     nohup node app.js > app.log 2>&1 &   → migrations + demo seed run at first start"
echo "     (app listens on 127.0.0.1:3001 — PORT env var to change)"
echo "  6. Copy htaccess.txt → public_html/.htaccess (reverse proxy → 127.0.0.1:3001)"
echo "  7. https://yourdomain/api/health must return {\"ok\":true,\"backend\":\"mysql\"}"
echo ""
echo "  (If the Passenger extension exists on the host instead, use DEPLOYMENT-GUIDE (1) (1).md — same archive.)"
