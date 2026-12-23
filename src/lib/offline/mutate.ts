/**
 * LOCAL CACHE MIRROR — applies queued offline mutations to the IndexedDB
 * cached GET responses so the UI reflects every change immediately, exactly
 * as the server would. Mirrors server semantics precisely:
 *
 *   • sales create        → subtotal/discount/tax/total math (incl. the
 *                           Ethiopian tax breakdown from cached TaxConfigs),
 *                           FIFO lot deduction, stock decrement
 *   • sale payments/returns/void → balanceDue, status, returnedQty updates
 *   • stock-in item        → stock increment + Lot creation (with expiry)
 *   • stock-out item       → FIFO deduction + stock decrement
 *   • stock-out item/recorder delete → stock + lot restoration
 *   • register bulk        → products + lots + stock in one shot
 *   • generic CRUD         → create / patch / delete across collection caches
 *
 * Returns an optional synthetic response override (for endpoints whose
 * response shape differs from the request body, e.g. /products/register).
 */

import { useAuthStore } from '@/lib/auth-store'
import { cacheGetByKeyPrefix, cachePut, kvGet, kvSet } from './idb'

/* ── temp ids (same convention as the shim; local to avoid a cycle) ── */
let seq = 0
function localTempId(): number {
  seq = (seq + 1) % 1000
  return -(Date.now() * 1000 + seq)
}

function round2(n: number): number {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100
}

function nowIso(): string {
  return new Date().toISOString()
}

function currentUserId(): number {
  return useAuthStore.getState().userId || 0
}

/* ── pending synthetic records (tempId → record) ─────────── */

interface PendingMap { [tempId: string]: { record: unknown; collection: string } }

async function withPending(fn: (map: PendingMap) => PendingMap | void): Promise<PendingMap> {
  const map = (await kvGet<PendingMap>('pendingRecords')) || {}
  const out = fn(map) || map
  await kvSet('pendingRecords', out)
  return out
}

/* ── list cache helpers ──────────────────────────────────── */

/** Mutate EVERY cached list whose pathname (ignoring query) equals `pathname`. */
async function updateLists(uid: number, pathname: string, mutator: (list: unknown[]) => unknown[]): Promise<void> {
  const entries = await cacheGetByKeyPrefix(`u${uid}:${pathname}`)
  for (const e of entries) {
    const pathOnly = e.key.split('?')[0]
    if (pathOnly !== `u${uid}:${pathname}`) continue
    if (!Array.isArray(e.body)) continue
    await cachePut(e.key, mutator(e.body as unknown[]))
  }
}

async function getList<T = unknown>(uid: number, pathname: string): Promise<T[] | null> {
  const entries = await cacheGetByKeyPrefix(`u${uid}:${pathname}`)
  for (const e of entries) {
    const pathOnly = e.key.split('?')[0]
    if (pathOnly === `u${uid}:${pathname}` && Array.isArray(e.body)) return e.body as T[]
  }
  return null
}

async function markStale(uid: number): Promise<void> {
  await kvSet(`stale:${uid}`, Date.now())
}

/* ── stock + lot mirrors ─────────────────────────────────── */

async function adjustStock(uid: number, productId: number, warehouseId: number, delta: number, setTo?: number): Promise<void> {
  await updateLists(uid, '/stock', (list) => {
    const row = list.find((s: any) => s.productId === productId && s.warehouseId === warehouseId) as any
    if (row) {
      row.quantity = setTo !== undefined ? setTo : Math.max(0, Number(row.quantity || 0) + delta)
    } else if (setTo === undefined && delta > 0) {
      list.unshift({ id: localTempId(), productId, warehouseId, quantity: delta, createdAt: nowIso(), updatedAt: nowIso() })
    } else if (setTo !== undefined) {
      list.unshift({ id: localTempId(), productId, warehouseId, quantity: setTo, createdAt: nowIso(), updatedAt: nowIso() })
    }
    return list
  })
}

/** FIFO deduct lots (mirror of server deductLotsFIFO). Returns true if enough open lots existed. */
async function fifoDeduct(uid: number, productId: number, warehouseId: number, qty: number): Promise<boolean> {
  const lots = await getList<any>(uid, '/lots')
  if (!lots) return true // no lots cached — proceed optimistically
  const open = lots
    .filter((l: any) => l.productId === productId && l.warehouseId === warehouseId && Number(l.remainingQty) > 0)
    .sort((a: any, b: any) => String(a.receivedDate || '').localeCompare(String(b.receivedDate || '')))
  let need = qty
  for (const l of open) {
    if (need <= 0) break
    const take = Math.min(need, Number(l.remainingQty))
    l.remainingQty = Number(l.remainingQty) - take
    need -= take
  }
  await updateLists(uid, '/lots', (list) => list)
  return need <= 0
}

/** Restore qty to the youngest open lot (mirror of server stock-out restore). */
async function restoreLot(uid: number, productId: number, warehouseId: number, qty: number): Promise<void> {
  const lots = await getList<any>(uid, '/lots')
  if (!lots) return
  const open = lots
    .filter((l: any) => l.productId === productId && l.warehouseId === warehouseId && Number(l.remainingQty) > 0)
    .sort((a: any, b: any) => String(b.receivedDate || '').localeCompare(String(a.receivedDate || '')))
  if (open.length > 0) open[0].remainingQty = Number(open[0].remainingQty) + qty
  await updateLists(uid, '/lots', (list) => list)
}

async function createLotMirror(uid: number, data: Record<string, unknown>): Promise<void> {
  await updateLists(uid, '/lots', (list) => {
    list.unshift({
      id: localTempId(),
      lotNumber: `OFF-${Date.now().toString(36).toUpperCase()}`,
      quantity: data.quantity, remainingQty: data.quantity,
      unit: data.unit || 'piece', costPerUnit: data.costPerUnit ?? 0,
      supplierName: data.supplierName ?? null, source: data.source || 'adjustment',
      sourceRef: data.sourceRef ?? null, notes: data.notes ?? null,
      conditionId: data.conditionId ?? null,
      expiryDate: data.expiryDate ?? null,
      receivedDate: nowIso(), closedAt: null,
      createdAt: nowIso(), updatedAt: nowIso(),
      ...data,
    })
    return list
  })
}

/* ── product lookup helper ───────────────────────────────── */

async function findProduct(uid: number, productId: number): Promise<any | null> {
  const list = await getList<any>(uid, '/products')
  if (!list) return null
  return list.find((p: any) => p.id === productId) || null
}

/* ── sale math (mirror of db.sales.create) ───────────────── */

async function buildOfflineSale(uid: number, body: any, tempId: number): Promise<any> {
  const products = (await getList<any>(uid, '/products')) || []
  const prod = (id: number) => products.find((p: any) => p.id === id) || null

  let subtotal = 0
  const items = (body.items || []).map((it: any) => {
    const p = prod(it.productId)
    const unitPrice = round2(Number(it.unitPrice ?? p?.price ?? 0))
    const gross = round2(unitPrice * Number(it.quantity))
    const discount = round2(Number(it.discount ?? 0))
    const lineTotal = round2(gross - discount)
    subtotal = round2(subtotal + lineTotal)
    return {
      id: localTempId(), saleId: tempId,
      productId: it.productId, warehouseId: body.warehouseId,
      quantity: it.quantity, unit: it.unit || p?.unit || 'piece',
      unitPrice, unitCost: p?.cost ?? 0, discount, lineTotal,
      notes: it.notes || '',
      product: { id: it.productId, name: p?.name || `Product #${it.productId}`, sku: p?.sku || '', unit: p?.unit || 'piece' },
      returnedQty: 0,
    }
  })

  const discountAmount = round2(Math.max(0, Math.min(Number(body.discountAmount ?? 0), subtotal)))
  const taxBase = round2(Math.max(0, subtotal - discountAmount))

  const saleTaxRows: any[] = []
  let taxRate = 0
  let taxAmount = 0
  if (Array.isArray(body.taxes) && body.taxes.length > 0) {
    const configs = (await getList<any>(uid, '/taxes')) || []
    const seen = new Set<string>()
    for (const t of body.taxes) {
      if (!t || typeof t.taxKey !== 'string' || !t.taxKey || seen.has(t.taxKey)) continue
      seen.add(t.taxKey)
      const cfg = configs.find((c: any) => c.taxKey === t.taxKey)
      if (!cfg || !cfg.isEnabled || !cfg.appliesToSale) continue
      const override = Number(t.rate)
      const rate = Number.isFinite(override) && override >= 0 ? Math.min(round2(override), 100) : Number(cfg.rate)
      const amount = round2((taxBase * rate) / 100)
      if (!(amount > 0)) continue
      saleTaxRows.push({ taxKey: cfg.taxKey, nameEn: cfg.nameEn, nameAm: cfg.nameAm, category: cfg.category, rate, base: taxBase, amount })
    }
    taxAmount = round2(saleTaxRows.reduce((s, r) => s + r.amount, 0))
    taxRate = taxBase > 0 ? round2((taxAmount / taxBase) * 100) : 0
  } else {
    taxRate = Math.max(0, Number(body.taxRate ?? 0))
    taxAmount = round2(taxBase * (taxRate / 100))
  }

  const total = round2(subtotal - discountAmount + taxAmount)
  const payments = (body.payments || []).map((p: any, i: number) => ({
    id: localTempId(), saleId: tempId, method: p.method || 'cash',
    amount: round2(Number(p.amount)), reference: p.reference ?? null,
    paidAt: nowIso(), createdAt: nowIso(), updatedAt: nowIso(), _ord: i,
  }))
  const amountPaid = round2(payments.reduce((s, p) => s + p.amount, 0))
  const balanceDue = round2(Math.max(0, total - amountPaid))
  const status = balanceDue <= 0.005 ? 'completed' : amountPaid > 0 ? 'partial' : 'unpaid'

  let customerName = body.customerName || ''
  if (!customerName && body.customerId) {
    const customers = (await getList<any>(uid, '/customers')) || []
    const c = customers.find((x: any) => Number(x.id) === Number(body.customerId))
    customerName = c?.name || 'Customer'
  }
  if (!customerName) customerName = 'Walk-in'

  return {
    id: tempId,
    enterpriseId: body.enterpriseId ?? null,
    warehouseId: body.warehouseId,
    saleCode: `OFF-${Date.now().toString(36).toUpperCase()}`,
    cashierId: currentUserId() || null,
    customerId: body.customerId ?? null,
    customerName,
    subtotal, discountAmount, taxRate, taxAmount, total,
    amountPaid, balanceDue, refundedAmount: 0,
    status, notes: body.notes || '',
    voidedAt: null,
    items, payments, returns: [], taxes: saleTaxRows,
    createdAt: nowIso(), updatedAt: nowIso(),
    __offline: true,
  }
}

/* ── find a record across a collection's cached lists ────── */

async function findInLists(uid: number, pathname: string, id: number): Promise<any | null> {
  const entries = await cacheGetByKeyPrefix(`u${uid}:${pathname}`)
  for (const e of entries) {
    if (!Array.isArray(e.body)) continue
    if (e.key.split('?')[0] !== `u${uid}:${pathname}`) continue
    const hit = (e.body as any[]).find((r: any) => Number(r.id) === Number(id))
    if (hit) return hit
  }
  return null
}

/* ── the main entry point ────────────────────────────────── */

/** Collections whose POST create pushes a new record into the primary list. */
const CREATE_COLLECTIONS = new Set([
  'products', 'categories', 'conditions', 'suppliers', 'customers',
  'warehouses', 'branches', 'users', 'enterprises', 'expenses', 'orders', 'taxes',
])

const PATCH_COLLECTIONS = new Set([
  'products', 'categories', 'conditions', 'suppliers', 'customers',
  'warehouses', 'branches', 'users', 'enterprises', 'expenses', 'orders', 'taxes',
  'non-returnables',
])

export async function applyLocalMutation(
  method: string,
  apiPath: string,
  search: string,
  body: unknown,
  tempId?: number,
): Promise<unknown | undefined> {
  try {
    const uid = currentUserId()
    const b = (typeof body === 'object' && body !== null ? body : {}) as any
    const parts = apiPath.split('/').filter(Boolean) // e.g. ["sales", "5", "payments"]
    const head = parts[0] || ''
    const idAt = parts.length > 1 && /^-?\d+$/.test(parts[1]) ? Number(parts[1]) : undefined
    const sub = parts.length > 2 ? parts[2] : undefined

    /* ── POS sale create ── */
    if (head === 'sales' && method === 'POST' && !idAt) {
      const sale = await buildOfflineSale(uid, b, tempId!)
      // FIFO + stock mirror
      for (const it of sale.items) {
        await fifoDeduct(uid, it.productId, it.warehouseId, it.quantity)
        await adjustStock(uid, it.productId, it.warehouseId, -it.quantity)
      }
      await updateLists(uid, '/sales', (list) => { list.unshift(sale); return list })
      await withPending((map) => { map[String(tempId)] = { record: sale, collection: 'sales' } })
      return sale
    }

    /* ── sale sub-resources ── */
    if (head === 'sales' && idAt !== undefined) {
      const sale = (await findInLists(uid, '/sales', idAt))
        || ((await kvGet<PendingMap>('pendingRecords'))?.[String(idAt)]?.record as any)
      if (sale) {
        if (sub === 'payments' && method === 'POST') {
          const amount = round2(Number(b.amount))
          sale.payments = sale.payments || []
          sale.payments.push({ id: tempId, saleId: sale.id, method: b.method || 'cash', amount, reference: b.reference ?? null, paidAt: nowIso() })
          sale.amountPaid = round2(Number(sale.amountPaid || 0) + amount)
          sale.balanceDue = round2(Math.max(0, Number(sale.total) - sale.amountPaid))
          sale.status = sale.balanceDue <= 0.005 ? 'completed' : sale.amountPaid > 0 ? 'partial' : 'unpaid'
        } else if (sub === 'return' && method === 'POST') {
          for (const r of b.items || []) {
            const it = (sale.items || []).find((x: any) => Number(x.id) === Number(r.saleItemId))
            if (it) {
              it.returnedQty = Number(it.returnedQty || 0) + Number(r.quantity)
              await adjustStock(uid, it.productId, it.warehouseId, Number(r.quantity))
              await restoreLot(uid, it.productId, it.warehouseId, Number(r.quantity))
            }
          }
          sale.refundedAmount = round2(Number(sale.refundedAmount || 0) + Number(b.refundAmount || 0))
        } else if (method === 'DELETE') {
          sale.status = 'voided'
          sale.voidedAt = nowIso()
          for (const it of sale.items || []) {
            if (!Number(it.returnedQty)) {
              await adjustStock(uid, it.productId, it.warehouseId, Number(it.quantity))
              await restoreLot(uid, it.productId, it.warehouseId, Number(it.quantity))
            }
          }
        }
        await updateLists(uid, '/sales', (list) => list)
        await withPending((map) => { if (map[String(idAt)]) map[String(idAt)] = { record: sale, collection: 'sales' } })
      } else {
        await markStale(uid)
      }
      return undefined
    }

    /* ── stock actions ── */
    if (head === 'stock' && method === 'POST') {
      if (b.action === 'stockIn') {
        await adjustStock(uid, b.productId, b.warehouseId, Number(b.quantity))
        await createLotMirror(uid, {
          productId: b.productId, warehouseId: b.warehouseId, quantity: b.quantity,
          unit: b.unit, costPerUnit: b.costPerUnit, supplierName: b.supplierName,
          source: 'adjustment', notes: b.notes, conditionId: b.conditionId, expiryDate: b.expiryDate,
        })
      } else if (b.action === 'adjust') {
        await adjustStock(uid, b.productId, b.warehouseId, 0, Number(b.newQuantity))
      }
      return undefined
    }

    /* ── bulk item registration ── */
    if (head === 'products' && parts[1] === 'register' && method === 'POST') {
      const createdProducts: any[] = []
      let lotsCreated = 0
      for (const it of b.items || []) {
        const pid = localTempId()
        const prod = {
          id: pid, name: it.name, sku: it.sku, description: it.description || '',
          categoryId: it.categoryId ?? null, price: it.price, cost: it.cost,
          unit: it.unit || 'piece', reorderLevel: it.reorderLevel ?? 10,
          isActive: true, createdAt: nowIso(), updatedAt: nowIso(), __offline: true,
        }
        createdProducts.push(prod)
        await updateLists(uid, '/products', (list) => { list.unshift(prod); return list })
        await withPending((map) => { map[String(pid)] = { record: prod, collection: 'products' } })
        if (Number(it.quantity) > 0) {
          await adjustStock(uid, pid, b.warehouseId, Number(it.quantity))
          await createLotMirror(uid, {
            productId: pid, warehouseId: b.warehouseId, quantity: it.quantity,
            unit: it.unit, costPerUnit: it.costPerUnit, source: 'register_item',
            notes: it.notes, conditionId: it.conditionId, expiryDate: it.expiryDate,
          })
          lotsCreated++
        }
      }
      return { products: createdProducts, lotsCreated }
    }

    /* ── stock-in recorders ── */
    if (head === 'stock-in' && method === 'POST' && !idAt) {
      const rec = {
        id: tempId, ...b, recorderCode: `OFF-SI-${Date.now().toString(36).toUpperCase()}`,
        status: b.status || 'pending', items: [], createdAt: nowIso(), updatedAt: nowIso(), __offline: true,
      }
      await updateLists(uid, '/stock-in', (list) => { list.unshift(rec); return list })
      await withPending((map) => { map[String(tempId)] = { record: rec, collection: 'stock-in' } })
      return rec
    }
    if (head === 'stock-in' && idAt !== undefined && sub === 'item' && method === 'POST') {
      const rec = (await findInLists(uid, '/stock-in', idAt))
        || ((await kvGet<PendingMap>('pendingRecords'))?.[String(idAt)]?.record as any)
      if (rec) {
        const item = { id: tempId, recorderId: idAt, ...b, createdAt: nowIso(), updatedAt: nowIso() }
        rec.items = rec.items || []
        rec.items.push(item)
        await adjustStock(uid, b.productId, b.warehouseId, Number(b.quantity))
        await createLotMirror(uid, {
          productId: b.productId, warehouseId: b.warehouseId, quantity: b.quantity,
          unit: b.unit, costPerUnit: b.costPerUnit, supplierName: rec.personName,
          source: 'stock_in', notes: b.notes, conditionId: b.conditionId, expiryDate: b.expiryDate,
        })
        await updateLists(uid, '/stock-in', (list) => list)
        await withPending((map) => { if (map[String(idAt)]) map[String(idAt)] = { record: rec, collection: 'stock-in' } })
        return item
      }
      await markStale(uid)
      return undefined
    }
    if (head === 'stock-in' && idAt !== undefined && method === 'DELETE') {
      const rec = (await findInLists(uid, '/stock-in', idAt))
        || ((await kvGet<PendingMap>('pendingRecords'))?.[String(idAt)]?.record as any)
      for (const it of rec?.items || []) {
        await adjustStock(uid, it.productId, it.warehouseId, -Number(it.quantity))
      }
      await updateLists(uid, '/stock-in', (list) => list.filter((r: any) => Number(r.id) !== Number(idAt)))
      await withPending((map) => { delete map[String(idAt)] })
      return undefined
    }
    if (head === 'stock-in' && idAt !== undefined && sub === 'item' && parts[3] && method === 'DELETE') {
      // DELETE /stock-in/:id/item/:itemId — remove item + reverse its stock/lot effect
      const itemId = Number(parts[3])
      const rec = (await findInLists(uid, '/stock-in', idAt))
        || ((await kvGet<PendingMap>('pendingRecords'))?.[String(idAt)]?.record as any)
      if (rec) {
        const it = (rec.items || []).find((x: any) => Number(x.id) === itemId)
        if (it) {
          rec.items = (rec.items || []).filter((x: any) => Number(x.id) !== itemId)
          await adjustStock(uid, it.productId, it.warehouseId, -Number(it.quantity))
        }
        await updateLists(uid, '/stock-in', (list) => list)
        await withPending((map) => { if (map[String(idAt)]) map[String(idAt)] = { record: rec, collection: 'stock-in' } })
      }
      return undefined
    }

    /* ── stock-out recorders ── */
    if (head === 'stock-out' && method === 'POST' && !idAt) {
      const rec = {
        id: tempId, ...b, recorderCode: `OFF-SO-${Date.now().toString(36).toUpperCase()}`,
        status: b.status || 'pending', items: [], createdAt: nowIso(), updatedAt: nowIso(), __offline: true,
      }
      await updateLists(uid, '/stock-out', (list) => { list.unshift(rec); return list })
      await withPending((map) => { map[String(tempId)] = { record: rec, collection: 'stock-out' } })
      return rec
    }
    if (head === 'stock-out' && idAt !== undefined && sub === 'item' && method === 'POST') {
      const rec = (await findInLists(uid, '/stock-out', idAt))
        || ((await kvGet<PendingMap>('pendingRecords'))?.[String(idAt)]?.record as any)
      if (rec) {
        const prod = await findProduct(uid, b.productId)
        const item = {
          id: tempId, recorderId: idAt, ...b,
          unit: b.unit || prod?.unit || 'piece',
          createdAt: nowIso(), updatedAt: nowIso(),
          product: { id: b.productId, name: prod?.name || `Product #${b.productId}`, sku: prod?.sku || '', unit: prod?.unit || 'piece' },
        }
        rec.items = rec.items || []
        rec.items.push(item)
        await fifoDeduct(uid, b.productId, b.warehouseId, Number(b.quantity))
        await adjustStock(uid, b.productId, b.warehouseId, -Number(b.quantity))
        await updateLists(uid, '/stock-out', (list) => list)
        await withPending((map) => { if (map[String(idAt)]) map[String(idAt)] = { record: rec, collection: 'stock-out' } })
        return item
      }
      await markStale(uid)
      return undefined
    }
    if (head === 'stock-out' && idAt !== undefined && sub === 'item' && parts[3] && method === 'DELETE') {
      const itemId = Number(parts[3])
      const rec = (await findInLists(uid, '/stock-out', idAt))
        || ((await kvGet<PendingMap>('pendingRecords'))?.[String(idAt)]?.record as any)
      if (rec) {
        const it = (rec.items || []).find((x: any) => Number(x.id) === itemId)
        if (it) {
          rec.items = (rec.items || []).filter((x: any) => Number(x.id) !== itemId)
          await adjustStock(uid, it.productId, it.warehouseId, Number(it.quantity))
          await restoreLot(uid, it.productId, it.warehouseId, Number(it.quantity))
        }
        await updateLists(uid, '/stock-out', (list) => list)
        await withPending((map) => { if (map[String(idAt)]) map[String(idAt)] = { record: rec, collection: 'stock-out' } })
      }
      return undefined
    }
    if (head === 'stock-out' && idAt !== undefined && method === 'DELETE') {
      const rec = (await findInLists(uid, '/stock-out', idAt))
        || ((await kvGet<PendingMap>('pendingRecords'))?.[String(idAt)]?.record as any)
      for (const it of rec?.items || []) {
        await adjustStock(uid, it.productId, it.warehouseId, Number(it.quantity))
        await restoreLot(uid, it.productId, it.warehouseId, Number(it.quantity))
      }
      await updateLists(uid, '/stock-out', (list) => list.filter((r: any) => Number(r.id) !== Number(idAt)))
      await withPending((map) => { delete map[String(idAt)] })
      return undefined
    }

    /* ── features upsert (POST /features) ── */
    if (head === 'features' && method === 'POST') {
      await updateLists(uid, '/features', (list) => {
        const hit = list.find((f: any) => f.feature === b.feature && Number(f.enterpriseId) === Number(b.enterpriseId))
        if (hit) { hit.enabled = !!b.enabled; hit.updatedAt = nowIso(); return list }
        list.unshift({ id: localTempId(), ...b, createdAt: nowIso(), updatedAt: nowIso() })
        return list
      })
      return undefined
    }

    /* ── returns / non-returnables / permissions / admin ops ── */
    if (head === 'returns' || head === 'non-returnables' || head === 'permissions' || parts.includes('create-admin') || parts.includes('reset-admin')) {
      await markStale(uid)
      return undefined
    }

    /* ── generic create ── */
    if (method === 'POST' && CREATE_COLLECTIONS.has(head) && !idAt) {
      const record = {
        ...b, id: tempId,
        createdAt: b.createdAt || nowIso(), updatedAt: nowIso(), __offline: true,
      }
      await updateLists(uid, `/${head}`, (list) => { list.unshift(record); return list })
      await withPending((map) => { map[String(tempId)] = { record, collection: head } })
      return record
    }

    /* ── generic patch (PUT /collection/:id) ── */
    if (method === 'PUT' && idAt !== undefined && PATCH_COLLECTIONS.has(head) && !sub) {
      let updated = false
      await updateLists(uid, `/${head}`, (list) => {
        const hit = list.find((r: any) => Number(r.id) === Number(idAt))
        if (hit) { Object.assign(hit, b, { updatedAt: nowIso() }); updated = true }
        return list
      })
      await withPending((map) => {
        const p = map[String(idAt)]
        if (p) { p.record = { ...(p.record as any), ...b, updatedAt: nowIso() }; updated = true }
      })
      if (!updated) await markStale(uid)
      return undefined
    }

    /* ── generic delete (DELETE /collection/:id) ── */
    if (method === 'DELETE' && idAt !== undefined && PATCH_COLLECTIONS.has(head) && !sub) {
      await updateLists(uid, `/${head}`, (list) => list.filter((r: any) => Number(r.id) !== Number(idAt)))
      await withPending((map) => { delete map[String(idAt)] })
      return undefined
    }

    /* ── everything else: mark stale ── */
    await markStale(uid)
    return undefined
  } catch (e) {
    // The mirror must never break the UX — a failed mirror only means the
    // change will appear after the next sync.
    console.warn('[offline] local mirror failed:', e)
    return undefined
  }
}
