# Deploying Inventory Management on cPanel — Terminal Method (MySQL)

> Use this when cPanel **lacks the "Setup Node.js App" (Passenger) extension**.
> Everything runs through **cPanel Terminal + File Manager**: a local Node.js in
> `~/nodejs`, a MySQL database from the cPanel wizard, a `nohup` background
> process, and an `.htaccess` reverse proxy.
>
> (If your host later adds the Passenger extension, the same archive works
> as-is via `app.js` — see `DEPLOYMENT-GUIDE (1) (1).md` §9.)

---

## 0. What you receive

`inventory-management-<timestamp>.tar.gz` containing:

```
app.js              server entry (defaults to internal port 3001)
package.json        runtime deps only (mysql2 — NO node_modules shipped)
next.config.mjs     plain-JS Next.js config
.env.example        env var template
.next/              pre-built app (build happens on the build machine)
public/             static assets
migrations/         idempotent MySQL DDL — applied automatically at app start
scripts/            migrate.js / seed.js CLIs (optional manual runs)
logs/               runtime log dir
htaccess.txt        reverse proxy rules → copy to public_html as `.htaccess`
```

The app **never compiles anything on the server** — it arrives pre-built.

---

## 1. Create the MySQL database (BEFORE first start)

cPanel → **MySQL Database Wizard** (guide §7):

1. **Database name**: `inventory` (cPanel prefixes your username → `cpuser_inventory`)
2. **User**: `appuser` + a strong password (avoid `@ : / # ? &` if you can —
   otherwise you must URL-encode them in the connection URL, see below)
3. **Privileges**: check **ALL PRIVILEGES** on this one database
4. Note the three values and build the connection URL:

```
mysql://cpuser_appuser:PASSWORD@localhost:3306/cpuser_inventory
```

The DB host on cPanel is **always `localhost`** — never your public domain.
The tables are created automatically at first app start (migrations, guide §5.5).

**URL-encode special characters in the password** (guide §10):

| char | encode | | char | encode |
|---|---|---|---|---|
| `@` | `%40` | | `#` | `%23` |
| `:` | `%3A` | | `?` | `%3F` |
| `/` | `%2F` | | `&` | `%26` |

Example: password `P@ss:w0rd` → `mysql://cpuser_appuser:P%40ss%3Aw0rd@localhost:3306/cpuser_inventory`

---

## 2. Install Node.js v22 locally in your account (one-time)

Open **cPanel → Terminal** and run:

```bash
# Remove any previous versions or temporary tarballs
rm -rf ~/nodejs

# Download the Node.js v22.23.3 linux-x64 release
curl -O https://nodejs.org/dist/v22.23.3/node-v22.23.3-linux-x64.tar.gz

# Extract and place it in your home folder
tar -xzf node-v22.23.3-linux-x64.tar.gz
mv node-v22.23.3-linux-x64 ~/nodejs
rm node-v22.23.3-linux-x64.tar.gz

# Make node/npm visible in every future session
echo 'export PATH=$HOME/nodejs/bin:$PATH' >> ~/.bashrc
source ~/.bashrc

# Verify
node -v   # v22.23.3
npm -v
```

---

## 3. Upload & extract the app

In **File Manager**, upload the `.tar.gz` to `~/apps/` (create it first), then in Terminal:

```bash
mkdir -p ~/apps/inventory-management
tar -xzf ~/apps/inventory-management-*.tar.gz -C ~/apps/inventory-management
cd ~/apps/inventory-management
ls    # must show: app.js  package.json  next.config.mjs  .next/  public/  migrations/  htaccess.txt …
```

Keep the app **outside public_html** — only the proxy rule exposes it.

---

## 4. Install dependencies (EMFILE-safe)

Shared hosts cap concurrent file opens (`ulimit`). Always use the isolated
cache flags:

```bash
mkdir -p /tmp/npm-cache
cd ~/apps/inventory-management
npm install --cache /tmp/npm-cache --prefer-offline --no-audit
```

~70 pure-JavaScript packages (mysql2 included), a few seconds, **no native
compilation** and no build step runs (rule: migrations happen at app
**start**, never at install).

---

## 5. Start the app (env vars first!)

```bash
cd ~/apps/inventory-management

# Required (guide §10) — use YOUR values from step 1:
export PROD_DATABASE_URL='mysql://cpuser_appuser:P%40ssw0rd@localhost:3306/cpuser_inventory'
export APP_SECRET="$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"
export MYSQL_POOL_SIZE=5

nohup node app.js > app.log 2>&1 &
```

Watch it come up (migrations + first-run demo seed happen automatically):

```bash
tail -n 30 app.log
# [startup] migrations applied: 001_initial_schema, 002_recorder_person_user
# [startup] empty database detected — seeding demo data…
# App ready on http://127.0.0.1:3001
# [startup] server ready (mysql)
```

The app listens on **127.0.0.1:3001 only** — the outside world reaches it
through the proxy (step 6). Override with `export PORT=…` if you ever need to.

> Do NOT create a `.env` file on the server (guide §10) — the exported shell
> vars above are inherited by the `nohup` process. (If the host later adds
> the Passenger extension, set the same vars in its UI instead.)

---

## 6. Route your domain to it (reverse proxy)

1. **File Manager** → open your domain's web root (`public_html` or the
   subdomain folder).
2. Copy `~/apps/inventory-management/htaccess.txt` there and rename it to
   `.htaccess` (enable "Show Hidden Files" to see it).
3. The rules (already point at port 3001 — keep them in sync if you change PORT):

```apache
RewriteEngine On
RewriteCond %{REQUEST_URI} !^/[0-9]+\..*cpanellogos
RewriteCond %{REQUEST_URI} !^/[0-9]+\..*webmaildiskusage
RewriteCond %{REQUEST_URI} !^/[0-9]+\..*whm
RewriteRule ^(.*)$ http://127.0.0.1:3001/$1 [P,L]
```

Requires Apache `mod_proxy` (the `[P]` flag). A **500 error** on the site
usually means it's disabled — ask support to enable mod_proxy + mod_rewrite.

---

## 7. Verify

Visit `https://yourdomain.com/api/health`:

```json
{"ok":true,"status":200,"checks":{"app":"ok","backend":"mysql","database":"ok","schema":"ok"}}
```

Then open the site and log in. Demo accounts (seeded on first start only,
while the DB is still empty):

| Login | Role |
|---|---|
| `superadmin` | Super Admin — everything |
| `acme_admin` | Enterprise Admin (Acme) |
| `acme_hq_admin` | Branch Admin (Acme HQ) |
| `acme_wh1_admin` | Warehouse Admin (Acme WH1) |
| `acme_wh1_user` | Warehouse Employee (Acme WH1) |

Password for all: `admin123` — **change them before going live**.

---

## 8. Lifecycle (Terminal)

| Action | Command |
|---|---|
| **Status** | `ps aux \| grep node` |
| **Logs** | `tail -n 30 ~/apps/inventory-management/app.log` |
| **Stop** | `pkill -u $USER -f node` |
| **Restart** | `pkill -u $USER -f node` then repeat step 5 |
| **Factory reset demo data** | `PROD_DATABASE_URL='mysql://…' node scripts/seed.js --force` |

Re-deploys: upload the new `.tar.gz`, re-extract into a fresh folder (keep the
old one as rollback), re-run `npm install --cache /tmp/npm-cache
--prefer-offline --no-audit`, restart with the same exports. Migrations are
additive-only — a new version never breaks the existing DB, and the old
version keeps working against a newer schema (safe rollback).

---

## 9. Troubleshooting (terminal method + MySQL)

| Symptom | Cause → Fix |
|---|---|
| `command not found: node` | PATH not loaded → `source ~/.bashrc` |
| `EMFILE: too many open files` (npm install) | fd limit hit → use `--cache /tmp/npm-cache --prefer-offline --no-audit` |
| `EADDRINUSE` / instant crash | Port 3001 occupied by a ghost process → `pkill -u $USER -f node`, retry (app.js already avoids 3000) |
| Site shows **500** | `.htaccess` missing/wrong port or mod_proxy disabled → check rules point to `http://127.0.0.1:3001/` with `[P,L]`; ask host to enable mod_proxy |
| `Cannot find "next"` | Deps not installed → repeat step 4 |
| `TypeError: Invalid URL` (mysql2) | `PROD_DATABASE_URL` malformed → check the `mysql://` prefix and URL-encode the password (step 1) |
| `PROD_DATABASE_URL is not set` | You forgot the exports before `nohup` → repeat step 5 (stop app first) |
| `ECONNREFUSED 127.0.0.1:3306` | MySQL down or DB doesn't exist → cPanel → MySQL Databases, re-check the wizard (step 1) |
| `ER_ACCESS_DENIED_ERROR` | Wrong DB user/pass → use the DB user from step 1 with ALL PRIVILEGES, not your cPanel login |
| `Server requested authentication using caching_sha2_password…` | MySQL 8/9 host with sha2 auth over a non-TLS connection → also `export MYSQL_ALLOW_PUBLIC_KEY=true` before `nohup` (cPanel MariaDB hosts never need this) |
| `ER_BAD_DB_ERROR: Unknown database` | DB name wrong → it gets the `cpuser_` prefix automatically, re-check step 1 |
| `500s` with `ER_TOO_MANY_USER_CONNECTIONS` | Pool too big for shared hosting → keep `MYSQL_POOL_SIZE=5` (guide §16) |
| Install dies with CloudLinux `AttributeError: 'NoneType'` | A native/dev-only dep is in `package.json` → must not happen with this archive (mysql2 is pure JS); re-extract a clean copy |
| `/api/health` 503 | DB error — response body has `databaseError` + `requestId`; grep `app.log` for that ID |
| Tables never created | Migrations run at **start** (step 5), not install → check `app.log` for "migrations applied" |
