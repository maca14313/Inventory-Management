/**
 * Dev-only MySQL server — boots a real MySQL instance (in-memory storage)
 * on 127.0.0.1:3306 for environments that have no system MySQL (e.g. the
 * sandbox). Uses mysql-memory-server, which downloads MySQL binaries on
 * first run (~/.cache/mysql_memory_server).
 *
 * Prerequisite on systems missing libaio (extract locally — no root needed):
 *   mkdir -p ~/libs/extracted
 *   curl -sL -o ~/libs/libaio.deb \
 *     http://deb.debian.org/debian/pool/main/liba/libaio/libaio1t64_0.3.113-10_amd64.deb
 *   dpkg-deb -x ~/libs/libaio.deb ~/libs/extracted
 *   ln -sf ~/libs/extracted/usr/lib/x86_64-linux-gnu/libaio.so.1t64.0.2 \
 *           ~/libs/extracted/usr/lib/x86_64-linux-gnu/libaio.so.1
 *
 * Run (keep LD_LIBRARY_PATH):
 *   LD_LIBRARY_PATH=~/libs/extracted/usr/lib/x86_64-linux-gnu \
 *     setsid nohup node scripts/dev-mysql.mjs > /tmp/dev-mysql.log 2>&1 &
 *
 * Then create the database once:
 *   node -e "const m=require('mysql2/promise');(async()=>{const c=await
 *     m.createConnection({host:'127.0.0.1',port:3306,user:'root'});
 *     await c.query('CREATE DATABASE IF NOT EXISTS \`inventory\` CHARACTER SET
 *     utf8mb4 COLLATE utf8mb4_unicode_ci');await c.end();})()"
 *
 * .env for the Next.js dev server:
 *   PROD_DATABASE_URL=mysql://root:@127.0.0.1:3306/inventory
 *   MYSQL_ALLOW_PUBLIC_KEY=true
 */

import { createDB } from 'mysql-memory-server'

const db = await createDB({ port: 3306 })
console.log(`[dev-mysql] READY — MySQL on 127.0.0.1:${db.port} (user: ${db.username || 'root'}, empty password)`)

process.on('SIGINT', () => process.exit(0))
process.on('SIGTERM', () => process.exit(0))

// Keep the process alive
setInterval(() => {}, 1 << 30)
