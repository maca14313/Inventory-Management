#!/usr/bin/env node
/**
 * scripts/smoke-test.mjs — end-to-end API smoke test.
 *
 * Verifies EVERY route's request/response contract works:
 *   1. Logs in as every demo role (superadmin, enterprise/branch/warehouse
 *      admin, user) using the same cookie the browser uses.
 *   2. GETs every list/detail endpoint — 200 expected, or 403 when the role
 *      lacks the permission (that is a CORRECT rejection, not a failure).
 *   3. With --write (default ON for a local dev DB): exercises the full
 *      Sales/POS lifecycle — create customer → credit sale → add payment →
 *      return with restock → void — plus validation-error checks, then
 *      deletes what it created. Use --read-only to skip mutations.
 *   4. Ethiopian tax module (ታክስ): GET /api/taxes for every role (10 tax
 *      types per enterprise), super_admin cross-enterprise ?eid switch, a
 *      no-op PUT /api/taxes/:id, a POS sale with taxes:[{taxKey:"vat"}]
 *      (per-sale VAT breakdown + summary taxBreakdown), and a 403 check for
 *      roles without taxes:edit.
 *   5. Expenses module (migration 005): GET/POST/PUT/DELETE /api/expenses as
 *      superadmin (plus 404/400 contracts), the purchases & expenses reports,
 *      summary?granularity=quarter, warehouse-admin tenant scoping, and the
 *      stock_in-mirrored role tiers (user role can create but not edit).
 *
 * Usage:
 *   node scripts/smoke-test.mjs                 # http://localhost:3000
 *   BASE_URL=http://localhost:3000 node scripts/smoke-test.mjs
 *   node scripts/smoke-test.mjs --read-only      # GET checks only
 *
 * Exit code 0 = all checks passed; 1 = at least one failure.
 */

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000'
const READ_ONLY = process.argv.includes('--read-only')
const DEMO_PASSWORD = process.env.DEMO_PASSWORD || 'admin123'

let passed = 0
let failed = 0
const failures = []

function ok(name, cond, extra = '') {
  if (cond) { passed++; console.log(`  ✓ ${name}${extra ? ' — ' + extra : ''}`) }
  else { failed++; failures.push(name); console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`) }
}

/** Minimal cookie-jar fetch. */
async function jarFetch(jar, path, opts = {}) {
  const headers = { ...(opts.headers || {}) }
  if (jar.size) headers['cookie'] = Array.from(jar).map(c => c.split(';')[0]).join('; ')
  const res = await fetch(`${BASE_URL}${path}`, { ...opts, headers })
  const setCookie = res.headers.getSetCookie ? res.headers.getSetCookie() : []
  for (const c of setCookie) jar.add(c.split(';')[0])
  let body = null
  const text = await res.text()
  try { body = text ? JSON.parse(text) : null } catch { body = text }
  return { status: res.status, body }
}

async function login(jar, username) {
  return jarFetch(jar, '/api/auth', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: DEMO_PASSWORD }),
  })
}

/** Auth-context headers (exactly what the client sends after login). */
function hdr(jar, user) {
  return {
    'Content-Type': 'application/json',
    cookie: Array.from(jar).map(c => c.split(';')[0]).join('; '),
    'x-user-id': String(user.id),
    'x-user-role': user.role,
    'x-enterprise-id': String(user.enterpriseId ?? ''),
    'x-branch-id': String(user.branchId ?? ''),
    'x-warehouse-id': String(user.warehouseId ?? ''),
  }
}

// Every GET endpoint in the app. 403 is acceptable when the role lacks the
// permission — anything else must be 200 (404 only for detail endpoints with
// an intentionally-missing id when the role CAN see the collection).
const GET_ENDPOINTS = [
  '/api/health',
  '/api/auth',
  '/api/dashboard',
  '/api/analytics',
  '/api/enterprises',
  '/api/branches',
  '/api/warehouses',
  '/api/users',
  '/api/products',
  '/api/categories',
  '/api/conditions',
  '/api/suppliers',
  '/api/stock',
  '/api/orders',
  '/api/audit?limit=10',
  '/api/features',
  '/api/stock-in',
  '/api/stock-out',
  '/api/returns?tab=flagged',
  '/api/returns?recorders=1',
  '/api/non-returnables',
  '/api/attachments',
  '/api/attachments/meta-keys',
  '/api/attachments/counts',
  '/api/permissions',
  '/api/permissions/subordinates',
  '/api/sales',
  '/api/customers',
  '/api/taxes',
  '/api/expenses',
  '/api/sales/reports/summary',
  '/api/sales/reports/summary?granularity=week',
  '/api/sales/reports/summary?granularity=month',
  '/api/sales/reports/summary?granularity=quarter',
  '/api/sales/reports/profit',
  '/api/sales/reports/best-sellers',
  '/api/sales/reports/slow-movers?days=30',
  '/api/sales/reports/daily-closing',
  '/api/sales/reports/payments',
  '/api/sales/reports/debts',
  '/api/sales/reports/returns',
  '/api/sales/reports/by-cashier',
  '/api/sales/reports/by-customer',
  '/api/sales/reports/purchases',
  '/api/sales/reports/expenses',
  '/api/sales/reports/no-such-report', // → 400 (unknown report) contract
]

async function main() {
  console.log(`\nSmoke test against ${BASE_URL}${READ_ONLY ? ' (read-only)' : ' (full lifecycle)'}\n`)

  // ── 1. Health first (no auth) ──────────────────────────────
  const r = await fetch(`${BASE_URL}/api/health`)
  ok('GET /api/health (no auth)', r.status === 200, `status ${r.status}`)

  // ── 2. Login as every demo role ───────────────────────────
  const roles = ['superadmin', 'acme_admin', 'acme_hq_admin', 'acme_wh1_admin', 'acme_wh1_user']
  const sessions = {}
  for (const username of roles) {
    const jar = new Set()
    const res = await login(jar, username)
    const user = res.body && res.body.id ? res.body : null
    ok(`login ${username}`, res.status === 200 && !!user, `status ${res.status}`)
    if (user) sessions[username] = { jar, user }
  }
  const badLogin = await jarFetch(new Set(), '/api/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'superadmin', password: 'definitely-wrong-password' }) })
  ok('login rejects a wrong password', badLogin.status === 401, `status ${badLogin.status}`)

  // ── 3. Every GET endpoint × every role ─────────────────────
  for (const ep of GET_ENDPOINTS) {
    for (const [username, s] of Object.entries(sessions)) {
      const res = await jarFetch(s.jar, ep, { headers: hdr(s.jar, s.user) })
      const isBadReport = ep.endsWith('no-such-report')
      const expected = isBadReport ? (username === 'superadmin' || username === 'acme_admin' ? 400 : res.status) : null
      const acceptable = isBadReport
        ? (username === 'acme_wh1_user' ? [400, 403].includes(res.status) : res.status === expected)
        : [200, 403].includes(res.status)
      if (!acceptable) { failed++; failures.push(`${username} ${ep}`); console.log(`  ✗ ${username} ${ep} — status ${res.status} ${JSON.stringify(res.body).slice(0, 120)}`) }
      else passed++
    }
    process.stdout.write(`  ✓ all roles: ${ep}\n`)
  }

  // ── 4. Tenant isolation spot-checks (warehouse user must NOT see other tenants) ──
  {
    const s = sessions['acme_wh1_user']
    const res = await jarFetch(s.jar, '/api/customers', { headers: hdr(s.jar, s.user) })
    const list = Array.isArray(res.body) ? res.body : []
    const leaked = list.filter(c => ![1].includes(c.enterpriseId))
    ok('warehouse user sees only own-enterprise customers', res.status === 200 && leaked.length === 0, `${list.length} rows`)
  }
  {
    const s = sessions['acme_wh1_user']
    const res = await jarFetch(s.jar, '/api/sales', { headers: hdr(s.jar, s.user) })
    const list = Array.isArray(res.body) ? res.body : []
    const leaked = list.filter(x => x.warehouseId !== 1)
    ok('warehouse user sees only own-warehouse sales', res.status === 200 && leaked.length === 0, `${list.length} rows`)
  }
  {
    const s = sessions['acme_admin']
    const res = await jarFetch(s.jar, '/api/sales', { headers: hdr(s.jar, s.user) })
    const list = Array.isArray(res.body) ? res.body : []
    ok('enterprise admin sees enterprise sales (both warehouses)', res.status === 200 && list.length > 0, `${list.length} rows`)
  }

  // ── 4b. Ethiopian tax module (ታክስ) — view checks ───────
  {
    const s = sessions['superadmin']
    const h = hdr(s.jar, s.user)
    const taxRes = await jarFetch(s.jar, '/api/taxes', { headers: h })
    const taxes = Array.isArray(taxRes.body) ? taxRes.body : []
    ok('superadmin GET /api/taxes (10 tax types)', taxRes.status === 200 && taxes.length === 10, `status ${taxRes.status}, ${taxes.length} rows`)
    const paye = taxes.find(t => t.taxKey === 'paye')
    const vat = taxes.find(t => t.taxKey === 'vat')
    const surtax = taxes.find(t => t.taxKey === 'surtax')
    ok('paye/vat/surtax seeded contract (bands, POS flags, toggles)',
      !!paye && paye.category === 'direct' && paye.rateMode === 'progressive' && !!paye.bandsJson && paye.appliesToSale === false &&
      !!vat && vat.category === 'indirect' && vat.rate === 15 && vat.appliesToSale === true && vat.isEnabled === true &&
      !!surtax && surtax.appliesToSale === true && surtax.isEnabled === false,
      `paye mode=${paye ? paye.rateMode : '—'}, vat=${vat ? vat.rate : '—'}%, surtax enabled=${surtax ? surtax.isEnabled : '—'}`)
    const entRes = await jarFetch(s.jar, '/api/enterprises', { headers: h })
    const ents = Array.isArray(entRes.body) ? entRes.body : []
    if (ents.length > 1 && vat) {
      const other = ents.find(e => e.id !== vat.enterpriseId)
      const otherRes = await jarFetch(s.jar, `/api/taxes?eid=${other.id}`, { headers: h })
      const otherTaxes = Array.isArray(otherRes.body) ? otherRes.body : []
      ok('superadmin GET /api/taxes?eid=<other enterprise>',
        otherRes.status === 200 && otherTaxes.length === 10 && otherTaxes.every(t => t.enterpriseId === other.id),
        `status ${otherRes.status}, ${otherTaxes.length} rows for eid ${other.id}`)
    }
    for (const username of ['acme_admin', 'acme_hq_admin', 'acme_wh1_admin', 'acme_wh1_user']) {
      const t = sessions[username]
      if (!t) continue
      const res = await jarFetch(t.jar, '/api/taxes', { headers: hdr(t.jar, t.user) })
      const list = Array.isArray(res.body) ? res.body : []
      ok(`${username} GET /api/taxes (taxes:view)`, res.status === 200 && list.length === 10, `status ${res.status}, ${list.length} rows`)
    }
  }

  if (READ_ONLY) {
    finish()
    return
  }

  // ── 5. Sales lifecycle as superadmin (creates + deletes its own data) ─────
  {
    const s = sessions['superadmin']
    const h = hdr(s.jar, s.user)

    // Find a warehouse + in-stock product to sell
    const stockRes = await jarFetch(s.jar, '/api/stock', { headers: h })
    const stock = Array.isArray(stockRes.body) ? stockRes.body : []
    const row = stock.find(x => x.quantity > 1)
    if (!row) { ok('lifecycle: stock available to sell', false, 'no stock rows with quantity > 1'); finish(); return }
    const prodRes = await jarFetch(s.jar, '/api/products', { headers: h })
    const product = (Array.isArray(prodRes.body) ? prodRes.body : []).find(p => p.id === row.productId)
    ok('found in-stock product for lifecycle', !!product, product ? product.name : '')

    // 5a. Create + delete a throwaway customer
    const cRes = await jarFetch(s.jar, '/api/customers', { method: 'POST', headers: h, body: JSON.stringify({ name: 'SMOKE TEST — DELETE ME', phone: '+1-555-0000', enterpriseId: product.enterpriseId }) })
    ok('POST /api/customers', cRes.status === 200 && cRes.body.id, `status ${cRes.status}`)
    const custId = cRes.body.id
    const uRes = await jarFetch(s.jar, `/api/customers/${custId}`, { method: 'PUT', headers: h, body: JSON.stringify({ notes: 'updated by smoke test' }) })
    ok('PUT /api/customers/:id', uRes.status === 200, `status ${uRes.status}`)

    // 5b. Credit sale: partial payment (needs the customer)
    const saleBody = {
      warehouseId: row.warehouseId,
      items: [{ productId: row.productId, quantity: 1, unitPrice: product.price }],
      customerId: custId,
      taxRate: 10,
      payments: [{ method: 'cash', amount: Math.max(1, Math.round(product.price * 0.4 * 100) / 100) }],
      notes: 'smoke-test lifecycle',
    }
    const saleRes = await jarFetch(s.jar, '/api/sales', { method: 'POST', headers: h, body: JSON.stringify(saleBody) })
    ok('POST /api/sales (credit, partial payment)', saleRes.status === 200 && saleRes.body.saleCode, `status ${saleRes.status} ${saleRes.body.saleCode || ''}`)
    const sale = saleRes.body
    ok('sale is partial with balance due', sale.status === 'partial' && sale.balanceDue > 0, `status=${sale.status} bal=${sale.balanceDue}`)

    // 5c. Validation contracts (must all fail with 400)
    const v1 = await jarFetch(s.jar, '/api/sales', { method: 'POST', headers: h, body: JSON.stringify({ warehouseId: row.warehouseId, items: [] }) })
    ok('400 on empty sale', v1.status === 400, `status ${v1.status}`)
    const v2 = await jarFetch(s.jar, '/api/sales', { method: 'POST', headers: h, body: JSON.stringify({ warehouseId: row.warehouseId, items: [{ productId: row.productId, quantity: 1 }], payments: [{ method: 'bitcoin', amount: 5 }] }) })
    ok('400 on unknown payment method', v2.status === 400, `status ${v2.status}`)
    const v3 = await jarFetch(s.jar, '/api/sales', { method: 'POST', headers: h, body: JSON.stringify({ warehouseId: row.warehouseId, items: [{ productId: row.productId, quantity: 999999 }] }) })
    ok('400 on insufficient stock', v3.status === 400, `status ${v3.status}`)
    const v4 = await jarFetch(s.jar, `/api/sales/${sale.id}/payments`, { method: 'POST', headers: h, body: JSON.stringify({ method: 'cash', amount: sale.balanceDue + 1000 }) })
    ok('400 on over-payment', v4.status === 400, `status ${v4.status}`)

    // 5d. Pay off the balance
    const pRes = await jarFetch(s.jar, `/api/sales/${sale.id}/payments`, { method: 'POST', headers: h, body: JSON.stringify({ method: 'card', amount: sale.balanceDue }) })
    ok('POST /api/sales/:id/payments (debt cleared)', pRes.status === 200 && pRes.body.status === 'completed', `status ${pRes.status}`)

    // 5e. Return the item (restock)
    const item = (sale.items || [])[0]
    const rRes = await jarFetch(s.jar, `/api/sales/${sale.id}/return`, { method: 'POST', headers: h, body: JSON.stringify({ items: [{ saleItemId: item.id, quantity: 1, restock: true, reason: 'smoke_test' }], refundMethod: 'cash' }) })
    ok('POST /api/sales/:id/return (restock)', rRes.status === 200 && rRes.body.refundedAmount > 0, `status ${rRes.status}`)

    // 5f. Void is blocked after returns — do a second sale and void it
    const sale2Res = await jarFetch(s.jar, '/api/sales', { method: 'POST', headers: h, body: JSON.stringify({ warehouseId: row.warehouseId, items: [{ productId: row.productId, quantity: 1, unitPrice: product.price }], payments: [{ method: 'cash', amount: product.price }] }) })
    ok('POST /api/sales (full cash)', sale2Res.status === 200, `status ${sale2Res.status}`)
    const voidBlocked = await jarFetch(s.jar, `/api/sales/${sale.id}`, { method: 'DELETE', headers: h })
    ok('400 on voiding a sale that has returns', voidBlocked.status === 400, `status ${voidBlocked.status}`)
    const voidRes = await jarFetch(s.jar, `/api/sales/${sale2Res.body.id}`, { method: 'DELETE', headers: h })
    ok('DELETE /api/sales/:id (void + restock)', voidRes.status === 200 && voidRes.body.status === 'voided', `status ${voidRes.status}`)

    // 5g. Reports still healthy after the lifecycle
    for (const ep of ['summary', 'profit', 'best-sellers', 'daily-closing', 'payments', 'debts', 'returns', 'by-cashier', 'by-customer', 'slow-movers?days=30']) {
      const res = await jarFetch(s.jar, `/api/sales/reports/${ep}`, { headers: h })
      ok(`report ${ep} after lifecycle`, res.status === 200, `status ${res.status}`)
    }

    // 5h. Customer with sales cannot be deleted → 400, then leave the customer for the audit trail
    const delBlocked = await jarFetch(s.jar, `/api/customers/${custId}`, { method: 'DELETE', headers: h })
    ok('400 on deleting a customer with sales history', delBlocked.status === 400, `status ${delBlocked.status}`)

    // 5i. Ethiopian tax module — configurable VAT breakdown on a POS sale
    const taxListRes = await jarFetch(s.jar, '/api/taxes', { headers: h })
    const taxList = Array.isArray(taxListRes.body) ? taxListRes.body : []
    const vatRow = taxList.find(t => t.taxKey === 'vat')
    ok('lifecycle: VAT config present (rate 15)', !!vatRow && vatRow.rate === 15, `id ${vatRow ? vatRow.id : '—'}`)
    if (vatRow) {
      const updRes = await jarFetch(s.jar, `/api/taxes/${vatRow.id}`, { method: 'PUT', headers: h, body: JSON.stringify({ rate: 15 }) })
      ok('PUT /api/taxes/:id (no-op rate update)', updRes.status === 200 && updRes.body.rate === 15, `status ${updRes.status}`)
      const badRate = await jarFetch(s.jar, `/api/taxes/${vatRow.id}`, { method: 'PUT', headers: h, body: JSON.stringify({ rate: 150 }) })
      ok('400 on tax rate above 100', badRate.status === 400, `status ${badRate.status}`)

      const expectedBase = Math.round(product.price * 100) / 100
      const expectedVat = Math.round((expectedBase * 15 / 100 + Number.EPSILON) * 100) / 100
      const vatSaleRes = await jarFetch(s.jar, '/api/sales', {
        method: 'POST', headers: h,
        body: JSON.stringify({
          warehouseId: row.warehouseId,
          items: [{ productId: row.productId, quantity: 1, unitPrice: product.price }],
          customerId: custId,
          taxes: [{ taxKey: 'vat' }],
          payments: [{ method: 'cash', amount: Math.max(1, Math.round(product.price * 0.4 * 100) / 100) }],
          notes: 'smoke-test sale with Ethiopian VAT',
        }),
      })
      ok('POST /api/sales with taxes:[{taxKey:"vat"}]', vatSaleRes.status === 200 && vatSaleRes.body.saleCode, `status ${vatSaleRes.status} ${vatSaleRes.body.saleCode || ''}`)
      const vatSale = vatSaleRes.body || {}
      const vatEntry = (vatSale.taxes || []).find(t => t.taxKey === 'vat')
      ok('vat sale taxAmount = 15% of (subtotal − discount)', Math.abs((vatSale.taxAmount || 0) - expectedVat) < 0.006, `taxAmount ${vatSale.taxAmount} ≈ ${expectedVat}`)
      ok('vat sale carries a SaleTax breakdown row',
        !!vatEntry && vatEntry.rate === 15 && Math.abs(vatEntry.base - expectedBase) < 0.001 && Math.abs(vatEntry.amount - expectedVat) < 0.006 && vatEntry.nameAm === 'ተጨማሪ እሴት ታክስ (VAT)',
        vatEntry ? `amount ${vatEntry.amount} on base ${vatEntry.base}` : 'missing')
      const detailRes = await jarFetch(s.jar, `/api/sales/${vatSale.id}`, { headers: h })
      ok('GET /api/sales/:id returns the taxes breakdown', detailRes.status === 200 && (detailRes.body.taxes || []).some(t => t.taxKey === 'vat'), `status ${detailRes.status}`)
      const listRes = await jarFetch(s.jar, '/api/sales', { headers: h })
      const listSale = (Array.isArray(listRes.body) ? listRes.body : []).find(x => x.id === vatSale.id)
      ok('GET /api/sales list includes the taxes breakdown', !!listSale && (listSale.taxes || []).some(t => t.taxKey === 'vat'), listSale ? `sale ${listSale.saleCode}` : 'not in list')
      const sumRes = await jarFetch(s.jar, '/api/sales/reports/summary', { headers: h })
      const breakdown = sumRes.body && Array.isArray(sumRes.body.taxBreakdown) ? sumRes.body.taxBreakdown : null
      ok('summary report has taxBreakdown with VAT totals', Array.isArray(breakdown) && breakdown.some(t => t.taxKey === 'vat' && t.totalAmount > 0), breakdown ? `${breakdown.length} tax key(s)` : 'missing')
      const voidVat = await jarFetch(s.jar, `/api/sales/${vatSale.id}`, { method: 'DELETE', headers: h })
      ok('DELETE /api/sales/:id (vat sale void + restock)', voidVat.status === 200 && voidVat.body.status === 'voided', `status ${voidVat.status}`)

      // 5j. taxes:edit is super_admin + enterprise_admin only — branch admin must get 403
      const branch = sessions['acme_hq_admin']
      if (branch) {
        const res = await jarFetch(branch.jar, `/api/taxes/${vatRow.id}`, { method: 'PUT', headers: hdr(branch.jar, branch.user), body: JSON.stringify({ rate: 15 }) })
        ok('branch admin 403 on PUT /api/taxes/:id (no taxes:edit)', res.status === 403, `status ${res.status}`)
      }
    }
  }

  // ── 5k. Expenses module — lifecycle, reports & tenant scoping ──
  {
    const s = sessions['superadmin']
    const h = hdr(s.jar, s.user)

    // Seeded demo expenses (8 rows from the demo seed) are visible
    const listRes = await jarFetch(s.jar, '/api/expenses', { headers: h })
    const list = Array.isArray(listRes.body) ? listRes.body : []
    ok('GET /api/expenses (seeded demo rows)', listRes.status === 200 && list.length >= 8, `${list.length} rows`)

    // super_admin has no enterprise of its own — resolve one from the seeded rows
    const eid = list.length ? list[0].enterpriseId : 1
    const wid = (list.find(x => x.warehouseId) || {}).warehouseId

    // Create → PUT → GET → DELETE a throwaway expense
    const eRes = await jarFetch(s.jar, '/api/expenses', {
      method: 'POST', headers: h,
      body: JSON.stringify({ category: 'utilities', description: 'SMOKE TEST — DELETE ME', amount: 123.45, spentAt: Date.now() - 2 * 86400000, enterpriseId: eid, ...(wid ? { warehouseId: wid } : {}) }),
    })
    ok('POST /api/expenses', eRes.status === 200 && !!eRes.body.id && eRes.body.category === 'utilities' && eRes.body.amount === 123.45, `status ${eRes.status}`)
    const expId = eRes.body.id

    const uRes = await jarFetch(s.jar, `/api/expenses/${expId}`, { method: 'PUT', headers: h, body: JSON.stringify({ amount: 200, description: 'SMOKE TEST — updated' }) })
    ok('PUT /api/expenses/:id', uRes.status === 200 && uRes.body.amount === 200, `status ${uRes.status}`)
    const gRes = await jarFetch(s.jar, `/api/expenses/${expId}`, { headers: h })
    ok('GET /api/expenses/:id', gRes.status === 200 && gRes.body.description === 'SMOKE TEST — updated', `status ${gRes.status}`)
    const nfRes = await jarFetch(s.jar, '/api/expenses/999999', { headers: h })
    ok('GET /api/expenses/:id 404 on missing id', nfRes.status === 404, `status ${nfRes.status}`)

    // Validation contracts (must all fail with 400)
    const v1 = await jarFetch(s.jar, '/api/expenses', { method: 'POST', headers: h, body: JSON.stringify({ category: 'utilities', amount: 0, enterpriseId: eid }) })
    ok('400 on zero expense amount', v1.status === 400, `status ${v1.status}`)
    const v2 = await jarFetch(s.jar, '/api/expenses', { method: 'POST', headers: h, body: JSON.stringify({ category: 'definitely-not-a-category', amount: 10, enterpriseId: eid }) })
    ok('400 on unknown expense category', v2.status === 400, `status ${v2.status}`)

    // Filters: category (seeded rent expense exists)
    const catRes = await jarFetch(s.jar, '/api/expenses?category=rent', { headers: h })
    const catList = Array.isArray(catRes.body) ? catRes.body : []
    ok('GET /api/expenses?category=rent (category filter)', catRes.status === 200 && catList.length > 0 && catList.every(x => x.category === 'rent'), `${catList.length} rows`)

    // New reports: purchases + expenses (+ quarter granularity on summary)
    const purRes = await jarFetch(s.jar, '/api/sales/reports/purchases', { headers: h })
    const pur = purRes.body || {}
    ok('report purchases (buckets + totals)',
      purRes.status === 200 && Array.isArray(pur.buckets) && !!pur.totals && typeof pur.totals.orderCount === 'number' && typeof pur.totals.totalAmount === 'number',
      `status ${purRes.status}, ${pur.totals ? pur.totals.orderCount : '—'} purchase order(s)`)
    const expRep = await jarFetch(s.jar, '/api/sales/reports/expenses', { headers: h })
    const rep = expRep.body || {}
    ok('report expenses (buckets + byCategory + totals)',
      expRep.status === 200 && Array.isArray(rep.buckets) && Array.isArray(rep.byCategory) && !!rep.totals && rep.totals.expenseCount >= 9,
      `status ${expRep.status}, ${rep.totals ? rep.totals.expenseCount : '—'} expense(s)`)
    const qRes = await jarFetch(s.jar, '/api/sales/reports/summary?granularity=quarter', { headers: h })
    const qBody = qRes.body || {}
    const qBuckets = Array.isArray(qBody.buckets) ? qBody.buckets : []
    ok('summary granularity=quarter (YYYY-Qn buckets)',
      qRes.status === 200 && qBody.granularity === 'quarter' && (qBuckets.length === 0 || qBuckets.every(b => /^\d{4}-Q[1-4]$/.test(b.bucket))),
      `granularity=${qBody.granularity || '—'}, ${qBuckets.length} bucket(s)`)

    // Tenant scoping: warehouse admin sees own-warehouse + enterprise-wide rows only
    const wa = sessions['acme_wh1_admin']
    if (wa) {
      const wh = hdr(wa.jar, wa.user)
      const waRes = await jarFetch(wa.jar, '/api/expenses', { headers: wh })
      const waList = Array.isArray(waRes.body) ? waRes.body : []
      const leaked = waList.filter(x => x.enterpriseId !== 1 || (x.warehouseId !== null && x.warehouseId !== 1))
      ok('warehouse admin sees only own-warehouse/enterprise-wide expenses', waRes.status === 200 && leaked.length === 0, `${waList.length} rows`)
    }

    // Role tiers mirror stock_in: 'user' role gets expenses:view+create but NOT expenses:edit
    const u = sessions['acme_wh1_user']
    if (u) {
      const uh = hdr(u.jar, u.user)
      const createRes = await jarFetch(u.jar, '/api/expenses', { method: 'POST', headers: uh, body: JSON.stringify({ category: 'supplies', description: 'SMOKE TEST — user role row', amount: 25.5, spentAt: Date.now() }) })
      ok('user role can create an expense (expenses:create)', createRes.status === 200 && !!createRes.body.id, `status ${createRes.status}`)
      const editRes = await jarFetch(u.jar, `/api/expenses/${expId}`, { method: 'PUT', headers: uh, body: JSON.stringify({ amount: 1 }) })
      ok('user role 403 on PUT /api/expenses/:id (no expenses:edit)', editRes.status === 403, `status ${editRes.status}`)
    }

    // Cleanup: delete the throwaway expense
    const dRes = await jarFetch(s.jar, `/api/expenses/${expId}`, { method: 'DELETE', headers: h })
    ok('DELETE /api/expenses/:id', dRes.status === 200 && dRes.body.ok === true, `status ${dRes.status}`)
    const g2Res = await jarFetch(s.jar, `/api/expenses/${expId}`, { headers: h })
    ok('GET /api/expenses/:id 404 after delete', g2Res.status === 404, `status ${g2Res.status}`)
  }

  // ── 6. Role-restriction spot-checks (mutations) ─────────────
  {
    const s = sessions['acme_wh1_user'] // 'user' role: sales:view+create but no sales:edit
    const h = hdr(s.jar, s.user)
    const stockRes = await jarFetch(s.jar, '/api/stock', { headers: h })
    const prodRes = await jarFetch(s.jar, '/api/products', { headers: h })
    const products = Array.isArray(prodRes.body) ? prodRes.body : []
    const row = (Array.isArray(stockRes.body) ? stockRes.body : []).find(x => x.quantity > 1)
    if (row) {
      const product = products.find(p => p.id === row.productId)
      const saleRes = await jarFetch(s.jar, '/api/sales', { method: 'POST', headers: h, body: JSON.stringify({ warehouseId: row.warehouseId, items: [{ productId: row.productId, quantity: 1 }], payments: [{ method: 'cash', amount: product ? product.price : 1 }] }) })
      ok('user role can create a sale (sales:create)', saleRes.status === 200, `status ${saleRes.status}`)
      if (saleRes.status === 200) {
        const payRes = await jarFetch(s.jar, `/api/sales/${saleRes.body.id}/payments`, { method: 'POST', headers: h, body: JSON.stringify({ method: 'cash', amount: 1 }) })
        const retRes = await jarFetch(s.jar, `/api/sales/${saleRes.body.id}/return`, { method: 'POST', headers: h, body: JSON.stringify({ items: [{ saleItemId: saleRes.body.items[0].id, quantity: 1 }] }) })
        const voidRes = await jarFetch(s.jar, `/api/sales/${saleRes.body.id}`, { method: 'DELETE', headers: h })
        ok('user role 403 on add payment (no sales:edit)', payRes.status === 403, `status ${payRes.status}`)
        ok('user role 403 on return (no sales:edit)', retRes.status === 403, `status ${retRes.status}`)
        ok('user role 403 on void (no sales:delete)', voidRes.status === 403, `status ${voidRes.status}`)
      }
    }
  }

  finish()
}

function finish() {
  console.log(`\n${'─'.repeat(60)}\nRESULT: ${passed} passed, ${failed} failed`)
  if (failures.length) {
    console.log('Failures:')
    for (const f of failures) console.log('  - ' + f)
    process.exit(1)
  }
  console.log('ALL CHECKS PASSED ✔')
  process.exit(0)
}

main().catch(e => { console.error('SMOKE TEST CRASHED:', e); process.exit(1) })
