#!/usr/bin/env node
/**
 * scripts/migrate.js — standalone migration CLI (deployment-guide §5.5).
 * Plain Node + mysql2 only. No TypeScript, no ORM.
 *
 * Usage:
 *   PROD_DATABASE_URL=mysql://user:pass@localhost:3306/dbname node scripts/migrate.js
 */

const fs = require('fs')
const path = require('path')
const mysql = require('mysql2/promise')

// ─── parse + validate PROD_DATABASE_URL (guide §10) ────────
const raw = process.env.PROD_DATABASE_URL
if (!raw) {
  console.error('PROD_DATABASE_URL is not set.')
  console.error('Create a MySQL database in cPanel (guide §7), then run with:')
  console.error('  PROD_DATABASE_URL=mysql://cpuser_appuser:password@localhost:3306/cpuser_yourapp node scripts/migrate.js')
  process.exit(1)
}
if (!/^mysql2?:\/\//.test(raw)) {
  console.error(`PROD_DATABASE_URL must start with mysql:// (got: "${raw.slice(0, 24)}…")`)
  process.exit(1)
}
let u
try {
  u = new URL(raw)
} catch {
  console.error('PROD_DATABASE_URL is not a valid URL — remember to URL-encode special characters in the password (guide §10).')
  process.exit(1)
}
const database = decodeURIComponent(u.pathname.replace(/^\//, ''))
if (!u.username || !database) {
  console.error('PROD_DATABASE_URL is incomplete — it needs user, password and database name.')
  process.exit(1)
}

const MIGRATIONS_DIR = path.join(process.cwd(), 'migrations')
if (!fs.existsSync(MIGRATIONS_DIR)) {
  console.error(`No migrations folder at ${MIGRATIONS_DIR}`)
  process.exit(1)
}

// §16 pool discipline + §17 safety, §5.4: multipleStatements stays OFF.
const pool = mysql.createPool({
  host: u.hostname || 'localhost',
  port: u.port ? Number(u.port) : 3306,
  user: decodeURIComponent(u.username),
  password: decodeURIComponent(u.password),
  database,
  connectionLimit: Math.max(1, Number(process.env.MYSQL_POOL_SIZE || 5)),
  waitForConnections: true,
  queueLimit: 0,
  enableKeepAlive: true,
  idleTimeout: 60000,
  multipleStatements: false,
  decimalNumbers: true,
  charset: 'utf8mb4',
})

async function main() {
  // ─── tracking table (guide §5.5 exact DDL) ───────────────
  await pool.query(
    'CREATE TABLE IF NOT EXISTS `schema_migrations` (' +
    '`version` VARCHAR(255) NOT NULL PRIMARY KEY, ' +
    '`applied_at` DATETIME(3) NOT NULL' +
    ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci'
  )
  const [rows] = await pool.query('SELECT `version` FROM `schema_migrations`')
  const applied = new Set(rows.map(r => String(r.version)))

  const files = fs.readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith('.sql')).sort()
  if (files.length === 0) {
    console.log('No migration files found.')
    await pool.end()
    process.exit(0)
  }

  console.log(`Database  : ${u.hostname || 'localhost'}:${u.port || 3306}/${database}`)
  console.log(`Migrations: ${files.length} file(s), ${applied.size} already applied\n`)

  // MySQL error numbers that mean "already applied" (idempotent re-runs):
  // 1060 Duplicate column name · 1061 Duplicate key name · 1050 Table exists
  const OK_ERRNOS = [1060, 1061, 1050]
  const isTolerated = err => OK_ERRNOS.includes(Number(err && err.errno)) ||
    /duplicate column name|duplicate key name|already exists/i.test(String(err && err.message || ''))

  for (const file of files) {
    const version = file.replace(/\.sql$/, '')
    if (applied.has(version)) {
      console.log(`  = ${version} (already applied)`)
      continue
    }
    const statements = fs
      .readFileSync(path.join(MIGRATIONS_DIR, file), 'utf-8')
      .split(/;\s*\n/)
      .map(s => s.replace(/^--[^\n]*\n?/gm, '').trim())
      .filter(s => s.length > 0)
    const conn = await pool.getConnection()
    try {
      await conn.beginTransaction()
      for (const stmt of statements) {
        try {
          await conn.query(stmt)
        } catch (err) {
          if (!isTolerated(err)) throw err
        }
      }
      await conn.query('INSERT INTO `schema_migrations` (`version`, `applied_at`) VALUES (?, NOW(3))', [version])
      await conn.commit()
      console.log(`  + ${version} (${statements.length} statements) — applied`)
    } catch (err) {
      try { await conn.rollback() } catch { /* nothing to roll back */ }
      console.error(`  ✗ ${version} FAILED: ${err.message}`)
      console.error('    (transaction rolled back; fix the SQL and re-run)')
      conn.release()
      await pool.end()
      process.exit(1)
    }
    conn.release()
  }

  const [tables] = await pool.query(
    'SELECT COUNT(*) AS c FROM information_schema.tables WHERE table_schema = DATABASE()'
  )
  console.log(`\nOK — database has ${tables[0].c} tables. Migrations complete.`)
  await pool.end()
}

main().catch(err => {
  console.error(`Database error: ${err.message}`)
  process.exit(1)
})
