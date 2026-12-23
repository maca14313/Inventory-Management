#!/usr/bin/env node
/**
 * scripts/seed.js — factory-reset the MySQL database to fresh demo data.
 * Plain Node + mysql2 only. No TypeScript, no ORM.
 *
 * The actual demo data is seeded automatically at app startup
 * (src/instrumentation.ts) whenever the User table is empty — this is the
 * deployment guide's "first-run setup" pattern (§12). This CLI just performs
 * the reset: drop all tables → re-apply migrations → next app start re-seeds
 * demo data.
 *
 * Usage:
 *   PROD_DATABASE_URL=mysql://user:pass@localhost:3306/dbname node scripts/seed.js
 *   node scripts/seed.js --force        reset without asking
 */

const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')
const mysql = require('mysql2/promise')

const raw = process.env.PROD_DATABASE_URL
if (!raw || !/^mysql2?:\/\//.test(raw)) {
  console.error('PROD_DATABASE_URL is not set (or does not start with mysql://).')
  console.error('Usage: PROD_DATABASE_URL=mysql://user:pass@localhost:3306/dbname node scripts/seed.js [--force]')
  process.exit(1)
}
let u
try { u = new URL(raw) } catch {
  console.error('PROD_DATABASE_URL is not a valid URL — URL-encode special characters in the password (guide §10).')
  process.exit(1)
}
const database = decodeURIComponent(u.pathname.replace(/^\//, ''))
const force = process.argv.includes('--force')

console.log(`Database: ${u.hostname || 'localhost'}:${u.port || 3306}/${database}`)

if (!force) {
  console.log('\nWARNING: this DELETES all data and restores the demo dataset on next app start.')
  process.stdout.write('Type "reset" to confirm: ')
  const answer = fs.readFileSync(0, 'utf-8').trim()
  if (answer !== 'reset') { console.log('Aborted.'); process.exit(0) }
}

async function dropAll() {
  const conn = await mysql.createConnection({
    host: u.hostname || 'localhost',
    port: u.port ? Number(u.port) : 3306,
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database,
    multipleStatements: false,
  })
  const tables = [
    // Sales module first (children before parents)
    'SaleReturn', 'SalePayment', 'SaleItem', 'SaleTax', 'Sale', 'Customer',
    'TaxConfig',
    'Expense',
    'AttachmentMeta', 'Attachment', 'Feature', 'AuditLog', 'NonReturnable',
    'NonReturnableRecorder', 'Return', 'ReturnRecorder', 'StockOutItem',
    'StockOutRecorder', 'StockInItem', 'StockInRecorder', 'OrderItem', 'Order',
    'Stock', 'Lot', 'Product', 'Supplier', 'Condition', 'Category',
    'UserPermission', 'User', 'Warehouse', 'Branch', 'Enterprise', 'schema_migrations',
  ]
  // FK checks off for the drop pass (children may go before parents)
  await conn.query('SET FOREIGN_KEY_CHECKS=0')
  for (const t of tables) {
    await conn.query(`DROP TABLE IF EXISTS \`${t}\``)
  }
  await conn.query('SET FOREIGN_KEY_CHECKS=1')
  await conn.end()
}

dropAll()
  .then(() => {
    console.log('Dropped all tables (foreign key checks paused).')
    // Re-apply schema
    console.log('\nRe-applying migrations…')
    const migrate = path.join(__dirname, 'migrate.js')
    execFileSync(process.execPath, [migrate], { stdio: 'inherit' })
    console.log('\nOK — next app start will auto-seed demo data:')
    console.log('  superadmin / acme_admin / acme_hq_admin / acme_wh1_admin / acme_wh1_user …')
    console.log('  (all demo passwords: admin123)')
  })
  .catch(err => {
    console.error(`Database error: ${err.message}`)
    process.exit(1)
  })
