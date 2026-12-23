/**
 * Multi-Tenant Enterprise IMS — Domain Layer
 *
 * HIERARCHY ENFORCEMENT:
 *   Super Admin       → sees everything, manages all enterprises
 *   Enterprise Admin  → scoped to their enterpriseId
 *   Branch Admin      → scoped to their branchId (and its warehouses)
 *   Warehouse Admin   → scoped to their warehouseId
 *
 * All findMany/findById/create/update/remove operations accept an
 * AuthContext that enforces tenant boundaries. API routes call
 * `db.<domain>.<method>(ctx, ...)` and never touch the MySQL client directly.
 *
 * LOT TRACKING (Change 2):
 *   Every stock-in path creates a Lot:
 *     - db.stock.stockIn()        → Lot source='adjustment'
 *     - db.stockIn.addItem()      → Lot source='stock_in'
 *     - db.registerItem()         → Lot source='register_item'
 *     - db.registerItems()        → Lot source='register_item' per item
 *     - db.stock.adjust()         → Lot source='adjustment' (for increase delta)
 *   FIFO deduction on stock-out via deductLotsFIFO().
 *   Lot reversal on stock-in delete via reverseLot().
 *
 * NO Batch / BatchEntry — replaced entirely by Lot + StockInRecorder (Change 1).
 */

import { orm } from './orm'
import { all as dbAll } from './mysql'
import { ETHIOPIAN_TAXES } from './constants'

// ─── Core Types ─────────────────────────────────────────────

export type Role = 'super_admin' | 'enterprise_admin' | 'branch_admin' | 'warehouse_admin'

export interface AuthContext {
  userId: number
  role: Role
  enterpriseId: number | null
  branchId: number | null
  warehouseId: number | null
}

export interface Enterprise {
  id: number; name: string; code: string
  contactEmail: string; contactPhone: string; address: string
  isActive: boolean; maxBranches: number; maxWarehouses: number; maxUsers: number
  createdAt: string; updatedAt: string
}

export interface Branch {
  id: number; enterpriseId: number; name: string; code: string
  location: string; managerName: string; managerEmail: string; isActive: boolean
  createdAt: string; updatedAt: string
}

export interface Warehouse {
  id: number; enterpriseId: number; branchId: number; name: string; code: string
  location: string; capacity: number; managerName: string; isActive: boolean
  createdAt: string; updatedAt: string
}

export interface User {
  id: number; enterpriseId: number | null; branchId: number | null; warehouseId: number | null
  username: string; email: string; fullName: string; role: Role
  isActive: boolean; mustResetPassword: boolean
  createdAt: string; updatedAt: string
}

export interface Category {
  id: number; enterpriseId: number; name: string; description: string
  createdAt: string; updatedAt: string
}

export interface Condition {
  id: number; enterpriseId: number; name: string; description: string
  createdAt: string; updatedAt: string
}

export interface Supplier {
  id: number; enterpriseId: number; name: string; contactPerson: string; email: string
  phone: string; address: string
  createdAt: string; updatedAt: string
}

export interface Product {
  id: number; enterpriseId: number; name: string; sku: string; description: string
  categoryId: number | null; price: number; cost: number; unit: string
  reorderLevel: number; isActive: boolean
  createdAt: string; updatedAt: string
}

export interface Stock {
  id: number; productId: number; warehouseId: number; quantity: number
  createdAt: string; updatedAt: string
}

export interface Lot {
  id: number; lotNumber: string; productId: number; warehouseId: number; enterpriseId: number
  quantity: number; remainingQty: number; unit: string; costPerUnit: number
  supplierName: string | null; source: 'stock_in' | 'register_item' | 'adjustment'
  sourceRef: string | null; notes: string | null
  conditionId?: number | null
  condition?: { id: number; name: string; description: string } | null
  receivedDate: string; closedAt: string | null
  expiryDate: number | null  // epoch ms — raw BIGINT passthrough (unlike receivedDate it stays a number; NULL = no expiry)
  createdAt: string; updatedAt: string
  status?: 'open' | 'closed'  // derived
}

export interface Order {
  id: number; enterpriseId: number; type: 'purchase' | 'sales'
  supplierId: number | null; warehouseId: number | null
  status: 'pending' | 'approved' | 'shipped' | 'received' | 'cancelled'
  totalAmount: number; notes: string; createdBy: number | null
  createdAt: string; updatedAt: string
}

export interface OrderItem {
  id: number; orderId: number; productId: number; warehouseId: number
  quantity: number; unitPrice: number
  createdAt: string; updatedAt: string
}

export interface StockInRecorder {
  id: number; enterpriseId: number; warehouseId: number; recorderCode: string
  personName: string; personPhone: string; personEmail: string; personAddress: string
  personUserId?: number | null
  personUser?: { id: number; username: string; fullName: string; role: string } | null
  notes: string; status: 'pending' | 'submitted'
  createdAt: string; updatedAt: string
}

export interface StockInItem {
  id: number; recorderId: number; productId: number; warehouseId: number
  quantity: number; unit: string; costPerUnit: number; notes: string
  conditionId?: number | null
  condition?: { id: number; name: string; description: string } | null
  createdAt: string; updatedAt: string
}

export interface StockOutRecorder {
  id: number; enterpriseId: number; warehouseId: number; recorderCode: string
  personName: string; personPhone: string; personEmail: string; personAddress: string
  personUserId?: number | null
  personUser?: { id: number; username: string; fullName: string; role: string } | null
  notes: string; status: 'pending' | 'partial_return' | 'returned'
  createdAt: string; updatedAt: string
}

export interface StockOutItem {
  id: number; recorderId: number; productId: number; warehouseId: number
  quantity: number; unit: string; isReturnable: boolean; returnDeadline: string | null
  notes: string
  conditionId?: number | null
  condition?: { id: number; name: string; description: string } | null
  createdAt: string; updatedAt: string
}

export interface ReturnRecord {
  id: number; stockOutItemId: number; returnRecorderId: number | null; quantity: number; unit: string; notes: string
  returnedAt: string; createdAt: string; updatedAt: string
}

export interface ReturnRecorder {
  id: number; enterpriseId: number; recorderCode: string
  personName: string; personPhone: string; personEmail: string; personAddress: string
  personUserId?: number | null
  personUser?: { id: number; username: string; fullName: string; role: string } | null
  notes: string; status: string; itemCount: number; totalQty: number
  createdAt: string; updatedAt: string
  returns?: ReturnRecord[]
}

export interface NonReturnable {
  id: number; stockOutItemId: number; nonReturnableRecorderId: number | null
  quantity: number; unit: string; reason: string; reasonDetail: string; notes: string
  decidedAt: string; createdAt: string; updatedAt: string
  stockOutItem?: { id: number; productId: number; warehouseId: number; quantity: number; unit: string; product?: Product }
}

export interface NonReturnableRecorder {
  id: number; enterpriseId: number; recorderCode: string
  personName: string; personPhone: string; personEmail: string; personAddress: string
  personUserId?: number | null
  personUser?: { id: number; username: string; fullName: string; role: string } | null
  notes: string; status: string; itemCount: number; totalQty: number
  createdAt: string; updatedAt: string
  nonReturnables?: (NonReturnable & { stockOutItem?: { product: Product } })[]
}

export interface ReturnableItem extends StockOutItem {
  returnedQty: number
  remainingQty: number
  nonReturnableQty: number
  product: Product
  recorder: StockOutRecorder
  returns: ReturnRecord[]
  nonReturnables?: NonReturnable[]
}

export interface AuditLog {
  id: number; userId: number | null; enterpriseId: number | null
  action: string; entity: string; entityId: number | null
  details: string; createdAt: string
  userName?: string | null
}

export interface Feature {
  id: number; enterpriseId: number; feature: string; enabled: boolean
  createdAt: string; updatedAt: string
}

export interface DashboardStats {
  enterpriseCount: number; branchCount: number; warehouseCount: number; userCount: number
  productCount: number; orderCount: number; pendingOrderCount: number
  totalStockValue: number
  lowStockProducts: { id: number; name: string; sku: string; reorderLevel: number; totalQty: number }[]
  totalLots: number; openLots: number
  stockInCount: number; stockOutCount: number
}

export interface AnalyticsData {
  stockByWarehouse: { name: string; value: number }[]
  stockByCategory: { name: string; value: number }[]
  topProducts: { name: string; quantity: number; value: number }[]
  recentActivity: { id: number; action: string; entity: string; entityId: number | null; details: string; createdAt: string; userName: string | null }[]
}

// ─── Measurements ──────────────────────────────────────────

export const MEASUREMENTS = [
  'piece', 'kg', 'g', 'liter', 'ml', 'box', 'pack', 'meter', 'cm', 'roll', 'bottle', 'carton',
] as const

export type Measurement = typeof MEASUREMENTS[number]

// ─── Tenant Scoping Helpers ────────────────────────────────

type Tx = typeof orm

function canAccessEnterprise(ctx: AuthContext, eid: number | null): boolean {
  if (eid === null) return false
  if (ctx.role === 'super_admin') return true
  return ctx.enterpriseId === eid
}

function canAccessBranch(ctx: AuthContext, eid: number | null, bid: number | null): boolean {
  if (!canAccessEnterprise(ctx, eid)) return false
  if (ctx.role === 'super_admin' || ctx.role === 'enterprise_admin') return true
  return ctx.branchId === bid
}

function canAccessWarehouse(ctx: AuthContext, eid: number | null, bid: number | null, wid: number | null): boolean {
  if (!canAccessBranch(ctx, eid, bid)) return false
  if (ctx.role === 'warehouse_admin') return ctx.warehouseId === wid
  return true
}

function canManageUser(ctx: AuthContext, target: { role: string; enterpriseId: number | null; branchId: number | null }): boolean {
  const targetRole = target.role as Role
  if (ctx.role === 'super_admin') return true
  const roleOrder: Record<Role, number> = { super_admin: 0, enterprise_admin: 1, branch_admin: 2, warehouse_admin: 3 }
  if (ctx.role === 'enterprise_admin') {
    if (target.enterpriseId !== ctx.enterpriseId) return false
    return roleOrder[ctx.role] < roleOrder[targetRole]
  }
  if (ctx.role === 'branch_admin') {
    if (target.branchId !== ctx.branchId) return false
    return targetRole === 'warehouse_admin'
  }
  return false
}

/** Build where-filter for enterprises */
function enterpriseWhere(ctx: AuthContext, eid?: number): any {
  if (eid) return { id: eid }
  if (ctx.role === 'super_admin') return {}
  if (!ctx.enterpriseId) return { id: -1 }
  return { id: ctx.enterpriseId }
}

/** Build where-filter for branches */
function branchWhere(ctx: AuthContext, eid?: number, bid?: number): any {
  const w: any = {}
  if (eid) w.enterpriseId = eid
  if (bid) w.id = bid
  if (ctx.role === 'super_admin') return w
  if (ctx.role === 'enterprise_admin') {
    if (!ctx.enterpriseId) return { id: -1 }
    w.enterpriseId = ctx.enterpriseId
    return w
  }
  // branch_admin / warehouse_admin: only their branch
  if (!ctx.branchId) return { id: -1 }
  w.id = ctx.branchId
  return w
}

/** Build where-filter for warehouses */
function warehouseWhere(ctx: AuthContext, eid?: number, bid?: number): any {
  const w: any = {}
  if (eid) w.enterpriseId = eid
  if (bid) w.branchId = bid
  if (ctx.role === 'super_admin') return w
  if (ctx.role === 'enterprise_admin') {
    if (!ctx.enterpriseId) return { id: -1 }
    w.enterpriseId = ctx.enterpriseId
    return w
  }
  if (ctx.role === 'branch_admin') {
    if (!ctx.branchId) return { id: -1 }
    w.branchId = ctx.branchId
    return w
  }
  // warehouse_admin
  if (!ctx.warehouseId) return { id: -1 }
  w.id = ctx.warehouseId
  return w
}

/** Build where-filter for users */
function userWhere(ctx: AuthContext, eid?: number, bid?: number): any {
  const w: any = {}
  if (eid) w.enterpriseId = eid
  if (bid) w.branchId = bid
  if (ctx.role === 'super_admin') return w
  if (ctx.role === 'enterprise_admin') {
    if (!ctx.enterpriseId) return { id: -1 }
    w.enterpriseId = ctx.enterpriseId
    return w
  }
  if (ctx.role === 'branch_admin') {
    if (!ctx.branchId) return { id: -1 }
    w.branchId = ctx.branchId
    return w
  }
  // warehouse_admin: only self
  w.id = ctx.userId
  return w
}

/** Build where-filter for enterprise-scoped entities (categories, suppliers, products).
 *  Returns a generic shape compatible with any *WhereInput that has enterpriseId. */
function enterpriseScopedWhere(ctx: AuthContext, eid?: number): { enterpriseId?: number } {
  if (eid) return { enterpriseId: eid }
  if (ctx.role === 'super_admin') return {}
  if (!ctx.enterpriseId) return { enterpriseId: -1 }
  return { enterpriseId: ctx.enterpriseId }
}

/** Return list of warehouse IDs accessible to ctx */
async function getAccessibleWarehouseIds(ctx: AuthContext, tx?: Tx): Promise<number[]> {
  const client = tx ?? orm
  if (ctx.role === 'super_admin') {
    const ws = await client.warehouse.findMany({ select: { id: true } })
    return ws.map(w => w.id)
  }
  if (ctx.role === 'enterprise_admin') {
    if (!ctx.enterpriseId) return []
    const ws = await client.warehouse.findMany({ where: { enterpriseId: ctx.enterpriseId }, select: { id: true } })
    return ws.map(w => w.id)
  }
  if (ctx.role === 'branch_admin') {
    if (!ctx.branchId) return []
    const ws = await client.warehouse.findMany({ where: { branchId: ctx.branchId }, select: { id: true } })
    return ws.map(w => w.id)
  }
  return ctx.warehouseId ? [ctx.warehouseId] : []
}

// ─── Serialization Helpers ─────────────────────────────────

/** Convert model rows to plain serializable objects (Date → ISO string).
 *  Returns `unknown` so callers MUST cast to their target type — TypeScript
 *  cannot verify the Date→string conversion structurally. */
function ser(row: unknown): unknown {
  if (row === null || row === undefined) return row
  if (Array.isArray(row)) return row.map(ser)
  if (row instanceof Date) return row.toISOString()
  if (typeof row === 'object') {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(row as Record<string, unknown>)) {
      const v = (row as Record<string, unknown>)[k]
      out[k] = v instanceof Date ? v.toISOString() : (v && typeof v === 'object' ? ser(v) : v)
    }
    return out
  }
  return row
}

// ─── Lot Helpers ───────────────────────────────────────────

async function generateLotNumber(tx: Tx): Promise<string> {
  const year = new Date().getFullYear()
  const prefix = `LOT-${year}-`
  const count = await tx.lot.count({ where: { lotNumber: { startsWith: prefix } } })
  return `${prefix}${String(count + 1).padStart(4, '0')}`
}

interface CreateLotParams {
  productId: number
  warehouseId: number
  enterpriseId: number
  quantity: number
  unit?: string
  costPerUnit?: number
  supplierName?: string | null
  source: 'stock_in' | 'register_item' | 'adjustment'
  sourceRef?: string | null
  notes?: string | null
  conditionId?: number | null
  receivedDate?: Date
  expiryDate?: number | null
}

async function createLot(tx: Tx, ctx: AuthContext, p: CreateLotParams) {
  const lotNumber = await generateLotNumber(tx)
  const lot = await tx.lot.create({
    data: {
      lotNumber,
      productId: p.productId,
      warehouseId: p.warehouseId,
      enterpriseId: p.enterpriseId,
      quantity: p.quantity,
      remainingQty: p.quantity,
      unit: p.unit || 'piece',
      costPerUnit: p.costPerUnit ?? 0,
      supplierName: p.supplierName ?? null,
      source: p.source,
      sourceRef: p.sourceRef ?? null,
      notes: p.notes ?? null,
      conditionId: p.conditionId ?? null,
      expiryDate: p.expiryDate ?? null,
      receivedDate: p.receivedDate ?? new Date(),
      closedAt: null,
    },
  })
  await tx.auditLog.create({
    data: {
      userId: ctx.userId,
      enterpriseId: p.enterpriseId,
      action: 'lot.create',
      entity: 'Lot',
      entityId: lot.id,
      details: `Created lot ${lotNumber} for product #${p.productId} / warehouse #${p.warehouseId} (qty=${p.quantity}, source=${p.source})`,
    },
  })
  return lot
}

/**
 * Deduct `quantity` from open lots of (productId, warehouseId) using FIFO.
 * Sets closedAt when a lot's remainingQty hits 0.
 * Throws if total open remainingQty < quantity.
 */
async function deductLotsFIFO(
  tx: Tx,
  ctx: AuthContext,
  productId: number,
  warehouseId: number,
  quantity: number,
): Promise<void> {
  if (quantity <= 0) return
  const openLots = await tx.lot.findMany({
    where: {
      productId,
      warehouseId,
      remainingQty: { gt: 0 },
      closedAt: null,
    },
    orderBy: { receivedDate: 'asc' },
  })
  const totalOpen = openLots.reduce((s, l) => s + l.remainingQty, 0)
  if (totalOpen < quantity) {
    throw new Error(
      `Insufficient open lot quantity for FIFO deduction (product #${productId}, warehouse #${warehouseId}): needed ${quantity}, available ${totalOpen}`,
    )
  }
  let remaining = quantity
  for (const lot of openLots) {
    if (remaining <= 0) break
    const take = Math.min(lot.remainingQty, remaining)
    const newRemaining = lot.remainingQty - take
    await tx.lot.update({
      where: { id: lot.id },
      data: {
        remainingQty: newRemaining,
        closedAt: newRemaining === 0 ? new Date() : null,
      },
    })
    remaining -= take
  }
  await tx.auditLog.create({
    data: {
      userId: ctx.userId,
      enterpriseId: ctx.enterpriseId,
      action: 'lot.deduct_fifo',
      entity: 'Lot',
      entityId: null,
      details: `FIFO-deducted ${quantity} from product #${productId} / warehouse #${warehouseId}`,
    },
  })
}

/**
 * Reverse a lot by sourceRef:
 *   - If remainingQty === quantity (untouched), delete the lot.
 *   - Else, reduce both quantity and remainingQty by `quantity`.
 *
 * If the lot was partially consumed (remainingQty < quantity), we can only
 * restore what's still on the lot (the rest has been shipped out). Caller
 * must adjust stock independently.
 */
async function reverseLot(
  tx: Tx,
  ctx: AuthContext,
  sourceRef: string,
  quantity: number,
): Promise<void> {
  const lot = await tx.lot.findFirst({ where: { sourceRef } })
  if (!lot) {
    // No lot to reverse — silent no-op (defensive).
    return
  }
  if (lot.remainingQty === lot.quantity && lot.quantity === quantity) {
    // Untouched: delete entirely.
    await tx.lot.delete({ where: { id: lot.id } })
    await tx.auditLog.create({
      data: {
        userId: ctx.userId,
        enterpriseId: lot.enterpriseId,
        action: 'lot.reverse_delete',
        entity: 'Lot',
        entityId: lot.id,
        details: `Deleted untouched lot ${lot.lotNumber} (sourceRef=${sourceRef})`,
      },
    })
    return
  }
  // Partially consumed: reduce both quantity & remainingQty by `quantity`
  // (but never below 0).
  const newQty = Math.max(0, lot.quantity - quantity)
  const newRemaining = Math.max(0, lot.remainingQty - quantity)
  await tx.lot.update({
    where: { id: lot.id },
    data: {
      quantity: newQty,
      remainingQty: newRemaining,
      closedAt: newRemaining === 0 ? (lot.closedAt ?? new Date()) : null,
    },
  })
  await tx.auditLog.create({
    data: {
      userId: ctx.userId,
      enterpriseId: lot.enterpriseId,
      action: 'lot.reverse_reduce',
      entity: 'Lot',
      entityId: lot.id,
      details: `Reduced lot ${lot.lotNumber} by ${quantity} (sourceRef=${sourceRef}); new qty=${newQty}, remaining=${newRemaining}`,
    },
  })
}

// ─── Recorder Code Generators ──────────────────────────────

async function generateRecorderCode(tx: Tx, prefix: string, field: 'recorderCode'): Promise<string> {
  const year = new Date().getFullYear()
  const fullPrefix = `${prefix}-${year}-`
  // Count existing recorders with this prefix
  const count =
    prefix === 'SIN'
      ? await tx.stockInRecorder.count({ where: { recorderCode: { startsWith: fullPrefix } } })
      : await tx.stockOutRecorder.count({ where: { recorderCode: { startsWith: fullPrefix } } })
  return `${fullPrefix}${String(count + 1).padStart(4, '0')}`
}

// ─── Sales / POS helpers ─────────────────────────────────

async function generateSaleCode(tx: Tx): Promise<string> {
  const year = new Date().getFullYear()
  const prefix = `SL-${year}-`
  const count = await tx.sale.count({ where: { saleCode: { startsWith: prefix } } })
  return `${prefix}${String(count + 1).padStart(4, '0')}`
}

/** Round to 2 decimal places (money). */
function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100
}

/**
 * FIFO-deduct `quantity` from open lots AND return the weighted-average
 * cost per unit captured from those lots (the purchase cost recorded at
 * stock-in time). Falls back to the product's cost for units without lot
 * cost data. Throws when open lots are insufficient (same contract as
 * deductLotsFIFO, used by the POS sale path).
 */
async function deductLotsFIFOWithCost(
  tx: Tx,
  ctx: AuthContext,
  productId: number,
  warehouseId: number,
  quantity: number,
  fallbackCost: number,
): Promise<number> {
  if (quantity <= 0) return 0
  const openLots = await tx.lot.findMany({
    where: { productId, warehouseId, remainingQty: { gt: 0 }, closedAt: null },
    orderBy: { receivedDate: 'asc' },
  })
  const totalOpen = openLots.reduce((s, l) => s + l.remainingQty, 0)
  if (totalOpen < quantity) {
    throw new Error(
      `Validation: insufficient stock for FIFO deduction (product #${productId}, warehouse #${warehouseId}): needed ${quantity}, available ${totalOpen}`,
    )
  }
  let remaining = quantity
  let costTotal = 0
  for (const lot of openLots) {
    if (remaining <= 0) break
    const take = Math.min(lot.remainingQty, remaining)
    const newRemaining = lot.remainingQty - take
    await tx.lot.update({
      where: { id: lot.id },
      data: { remainingQty: newRemaining, closedAt: newRemaining === 0 ? new Date() : null },
    })
    costTotal += take * (lot.costPerUnit || 0)
    remaining -= take
  }
  await tx.auditLog.create({
    data: {
      userId: ctx.userId,
      enterpriseId: ctx.enterpriseId,
      action: 'sale.fifo_deduct',
      entity: 'Lot',
      entityId: null,
      details: `FIFO-deducted ${quantity} from product #${productId} / warehouse #${warehouseId} for a sale`,
    },
  })
  return quantity > 0 ? costTotal / quantity : fallbackCost
}

/**
 * Restock returned/voided sale units: increment the youngest open lot, or
 * create an adjustment Lot when no open lot exists (mirrors the
 * stock-out item restore behaviour).
 */
async function restockSaleUnits(
  tx: Tx,
  ctx: AuthContext,
  productId: number,
  warehouseId: number,
  enterpriseId: number,
  quantity: number,
  unit: string,
  costPerUnit: number,
  note: string,
): Promise<void> {
  const openLots = await tx.lot.findMany({
    where: { productId, warehouseId, remainingQty: { gt: 0 }, closedAt: null },
    orderBy: { receivedDate: 'desc' },
  })
  if (openLots.length > 0) {
    await tx.lot.update({
      where: { id: openLots[0].id },
      data: { remainingQty: { increment: quantity }, closedAt: null },
    })
  } else {
    await createLot(tx, ctx, {
      productId, warehouseId, enterpriseId,
      quantity, unit, costPerUnit,
      source: 'adjustment',
      sourceRef: `SALE-RESTOCK-${Date.now()}`,
      notes: note,
    })
  }
  const s = await tx.stock.findUnique({
    where: { productId_warehouseId: { productId, warehouseId } },
  })
  if (s) {
    await tx.stock.update({ where: { id: s.id }, data: { quantity: { increment: quantity } } })
  } else {
    await tx.stock.create({ data: { productId, warehouseId, quantity } })
  }
}

/** Build the SQL scope fragment for raw sale-report queries.
 *  Returns { sql, params } to AND into the WHERE clause. `alias` is the
 *  Sale table alias used in the query (e.g. 'S'). */
async function saleScopeSql(ctx: AuthContext, alias = 'S'): Promise<{ sql: string; params: unknown[] }> {
  if (ctx.role === 'super_admin') return { sql: '1=1', params: [] }
  if (!ctx.enterpriseId) return { sql: '1=0', params: [] }
  const parts = [`${alias}.enterpriseId = ?`]
  const params: unknown[] = [ctx.enterpriseId]
  const whIds = await getAccessibleWarehouseIds(ctx)
  if (whIds.length === 0) return { sql: '1=0', params: [] }
  parts.push(`${alias}.warehouseId IN (${whIds.map(() => '?').join(', ')})`)
  params.push(...whIds)
  return { sql: `(${parts.join(' AND ')})`, params }
}

/** Same enterprise + accessible-warehouse scoping pattern as saleScopeSql,
 *  adapted for tables whose warehouseId is NULLABLE (Expense): an expense
 *  with no warehouse is enterprise-wide, so it stays visible to every role
 *  inside the enterprise (matches db.expenses.findMany). */
async function expenseScopeSql(ctx: AuthContext, alias = 'E'): Promise<{ sql: string; params: unknown[] }> {
  if (ctx.role === 'super_admin') return { sql: '1=1', params: [] }
  if (!ctx.enterpriseId) return { sql: '1=0', params: [] }
  const parts = [`${alias}.enterpriseId = ?`]
  const params: unknown[] = [ctx.enterpriseId]
  const whIds = await getAccessibleWarehouseIds(ctx)
  if (whIds.length === 0) return { sql: '1=0', params: [] }
  parts.push(`(${alias}.warehouseId IN (${whIds.map(() => '?').join(', ')}) OR ${alias}.warehouseId IS NULL)`)
  params.push(...whIds)
  return { sql: `(${parts.join(' AND ')})`, params }
}

/** Time-bucket granularities accepted by the reports suite (summary, profit,
 *  purchases, expenses). day is the default everywhere. */
type ReportGranularity = 'day' | 'week' | 'month' | 'quarter' | 'year'

/** Date-bucket SQL expression for grouping epoch-ms BIGINT timestamps. */
function bucketExpr(alias: string, col: string, granularity: ReportGranularity): string {
  const ts = `FROM_UNIXTIME(${alias}.${col} / 1000)`
  if (granularity === 'year') return `DATE_FORMAT(${ts}, '%Y')`
  if (granularity === 'quarter') return `CONCAT(YEAR(${ts}), '-Q', QUARTER(${ts}))`
  if (granularity === 'month') return `DATE_FORMAT(${ts}, '%Y-%m')`
  if (granularity === 'week') return `DATE_FORMAT(${ts}, '%x-W%v')`
  return `DATE_FORMAT(${ts}, '%Y-%m-%d')`
}

/** Parse a YYYY-MM-DD / ISO date string to epoch ms (null → null). */
function parseDateMs(v: unknown): number | null {
  if (v === undefined || v === null || v === '') return null
  const t = typeof v === 'number' ? v : Date.parse(String(v))
  return Number.isNaN(t) ? null : t
}

/** Loosely validate an optional lot expiry timestamp (migration 005): a
 *  positive epoch-ms integer passes through as a number, null/undefined →
 *  null (no expiry — fully backward compatible), anything else fails with
 *  the shared Validation error format. */
function parseExpiryMs(v: unknown): number | null {
  if (v === undefined || v === null) return null
  const n = typeof v === 'number' ? v : Number(v)
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error('Validation: expiryDate must be a positive epoch-milliseconds integer or null')
  }
  return n
}

// ─── Domain Objects ────────────────────────────────────────

// ─── Sales / POS types ───────────────────────────────────

export type PaymentMethod =
  | 'cash'
  | 'card'
  | 'bank_transfer'
  | 'mobile_money'
  | 'other'

export const PAYMENT_METHODS: PaymentMethod[] = ['cash', 'card', 'bank_transfer', 'mobile_money', 'other']

export const PAYMENT_METHOD_LABELS: Record<string, string> = {
  cash: 'Cash',
  card: 'Card',
  bank_transfer: 'Bank Transfer',
  mobile_money: 'Mobile Money',
  other: 'Other',
}

export interface Customer {
  id: number; enterpriseId: number; name: string; phone: string; email: string
  address: string; notes: string; isActive: boolean
  createdAt: string; updatedAt: string
  // Aggregates (present in list responses)
  saleCount?: number
  totalSpent?: number
  debt?: number
  lastSaleAt?: string | null
}

/** Recognized expense categories (Expense.category — migration 005). */
export const EXPENSE_CATEGORIES = [
  'rent', 'utilities', 'salaries', 'transport', 'supplies',
  'maintenance', 'marketing', 'tax_fees', 'other',
] as const

export type ExpenseCategory = typeof EXPENSE_CATEGORIES[number]

/** One operating-cost entry (rent, utilities, salaries, …). warehouseId is
 *  NULL for enterprise-wide expenses; spentAt is the BUSINESS date the cost
 *  was incurred on (expense reports bucket on it, not on createdAt). */
export interface Expense {
  id: number; enterpriseId: number; warehouseId: number | null
  category: ExpenseCategory | string; description: string; amount: number
  spentAt: string; createdById: number | null
  createdAt: string; updatedAt: string
}

export type SaleStatus = 'completed' | 'partial' | 'unpaid' | 'voided'

export interface Sale {
  id: number; enterpriseId: number; warehouseId: number; saleCode: string
  cashierId: number | null; customerId: number | null; customerName: string
  subtotal: number; discountAmount: number; taxRate: number; taxAmount: number; total: number
  amountPaid: number; balanceDue: number; refundedAmount: number
  status: SaleStatus | string; notes: string; voidedAt: string | null
  createdAt: string; updatedAt: string
  warehouse?: { id: number; name: string } | null
  cashier?: { id: number; fullName: string; username: string } | null
  customer?: { id: number; name: string; phone: string } | null
  items?: SaleItem[]
  payments?: SalePayment[]
  returns?: SaleReturn[]
  taxes?: SaleTaxRow[]
}

export interface SaleItem {
  id: number; saleId: number; productId: number; warehouseId: number
  quantity: number; unit: string; unitPrice: number
  unitCost: number; discount: number; lineTotal: number; notes: string
  createdAt: string; updatedAt: string
  product?: { id: number; name: string; sku: string; unit: string } | null
  returnedQty?: number
}

export interface SalePayment {
  id: number; saleId: number; method: string; amount: number
  reference: string | null; receivedById: number | null
  paidAt: string; createdAt: string; updatedAt: string
}

export interface SaleReturn {
  id: number; saleId: number; saleItemId: number; quantity: number
  unitPrice: number; refundAmount: number; restock: boolean
  reason: string; refundMethod: string; appliedToBalance: number
  notes: string; returnedAt: string; createdAt: string; updatedAt: string
}

/** One configured Ethiopian tax type for an enterprise (Ethiopian tax module,
 *  migrations/004_tax_module.sql). Seeded from ETHIOPIAN_TAXES and then
 *  editable per enterprise (names, description, rate, toggles, bands). */
export interface TaxConfig {
  id: number; enterpriseId: number; taxKey: string
  nameEn: string; nameAm: string
  category: 'direct' | 'indirect' | string
  description: string
  rate: number; rateMode: 'flat' | 'progressive' | string
  bandsJson: string | null
  appliesToSale: boolean; sortOrder: number; isEnabled: boolean
  createdAt: string; updatedAt: string
}

/** Per-sale tax breakdown snapshot — one row per sale + taxKey, captured at
 *  POS sale time from the enterprise's enabled, sale-applicable TaxConfigs. */
export interface SaleTaxRow {
  id: number; saleId: number; taxKey: string
  nameEn: string; nameAm: string; category: string
  rate: number; base: number; amount: number
}

export interface SaleInput {
  warehouseId: number
  items: Array<{
    productId: number
    quantity: number
    unit?: string
    unitPrice?: number
    discount?: number
    notes?: string
  }>
  customerId?: number | null
  customerName?: string
  discountAmount?: number
  taxRate?: number
  /** Ethiopian tax module: when given (non-empty), the per-sale tax breakdown
   *  is computed from the enterprise's TaxConfig rows and body.taxRate is
   *  ignored. Absent/empty keeps the legacy single-rate path. */
  taxes?: Array<{ taxKey: string; rate?: number }>
  payments?: Array<{ method: string; amount: number; reference?: string | null }>
  notes?: string
}

export const db = {
  // ── Enterprises ─────────────────────────────────────────
  enterprises: {
    findMany: async (ctx: AuthContext, eid?: number): Promise<Enterprise[]> => {
      const rows = await orm.enterprise.findMany({ where: enterpriseWhere(ctx, eid), orderBy: { id: 'asc' } })
      return ser(rows) as Enterprise[]
    },
    findById: async (ctx: AuthContext, id: number): Promise<Enterprise | null> => {
      const e = await orm.enterprise.findUnique({ where: { id } })
      if (!e) return null
      if (!canAccessEnterprise(ctx, e.id)) return null
      return ser(e) as Enterprise
    },
    create: async (ctx: AuthContext, d: Partial<Enterprise>): Promise<Enterprise> => {
      if (ctx.role !== 'super_admin') throw new Error('FORBIDDEN: Only super_admin can create enterprises')
      const created = await orm.$transaction(async (tx) => {
        const e = await tx.enterprise.create({
          data: {
            name: d.name!,
            code: d.code!,
            contactEmail: d.contactEmail || '',
            contactPhone: d.contactPhone || '',
            address: d.address || '',
            isActive: d.isActive ?? true,
            maxBranches: d.maxBranches ?? 10,
            maxWarehouses: d.maxWarehouses ?? 50,
            maxUsers: d.maxUsers ?? 100,
          },
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: e.id,
            action: 'enterprise.create', entity: 'Enterprise', entityId: e.id,
            details: `Created enterprise: ${e.name} (${e.code})`,
          },
        })
        return e
      })
      return ser(created) as Enterprise
    },
    update: async (ctx: AuthContext, id: number, d: Partial<Enterprise>): Promise<Enterprise> => {
      const existing = await orm.enterprise.findUnique({ where: { id } })
      if (!existing) throw new Error('Not found')
      if (!canAccessEnterprise(ctx, existing.id)) throw new Error('FORBIDDEN: Cannot access this enterprise')
      const updated = await orm.$transaction(async (tx) => {
        const e = await tx.enterprise.update({
          where: { id },
          data: {
            ...(d.name !== undefined ? { name: d.name } : {}),
            ...(d.code !== undefined ? { code: d.code } : {}),
            ...(d.contactEmail !== undefined ? { contactEmail: d.contactEmail } : {}),
            ...(d.contactPhone !== undefined ? { contactPhone: d.contactPhone } : {}),
            ...(d.address !== undefined ? { address: d.address } : {}),
            ...(d.isActive !== undefined ? { isActive: d.isActive } : {}),
            ...(ctx.role === 'super_admin' && d.maxBranches !== undefined ? { maxBranches: d.maxBranches } : {}),
            ...(ctx.role === 'super_admin' && d.maxWarehouses !== undefined ? { maxWarehouses: d.maxWarehouses } : {}),
            ...(ctx.role === 'super_admin' && d.maxUsers !== undefined ? { maxUsers: d.maxUsers } : {}),
          },
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: e.id,
            action: 'enterprise.update', entity: 'Enterprise', entityId: e.id,
            details: `Updated enterprise: ${e.name} (${e.code})`,
          },
        })
        return e
      })
      return ser(updated) as Enterprise
    },
    remove: async (ctx: AuthContext, id: number): Promise<void> => {
      if (ctx.role !== 'super_admin') throw new Error('FORBIDDEN: Only super_admin can delete enterprises')
      const existing = await orm.enterprise.findUnique({ where: { id } })
      if (!existing) throw new Error('Not found')
      await orm.$transaction(async (tx) => {
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: null,
            action: 'enterprise.delete', entity: 'Enterprise', entityId: id,
            details: `Deleted enterprise: ${existing.name} (${existing.code})`,
          },
        })
        await tx.enterprise.delete({ where: { id } })
      })
    },
  },

  // ── Branches ────────────────────────────────────────────
  branches: {
    findMany: async (ctx: AuthContext, eid?: number, bid?: number): Promise<Branch[]> => {
      const rows = await orm.branch.findMany({ where: branchWhere(ctx, eid, bid), orderBy: { id: 'asc' } })
      return ser(rows) as Branch[]
    },
    findById: async (ctx: AuthContext, id: number): Promise<Branch | null> => {
      const b = await orm.branch.findUnique({ where: { id } })
      if (!b) return null
      if (!canAccessBranch(ctx, b.enterpriseId, b.id)) return null
      return ser(b) as Branch
    },
    create: async (ctx: AuthContext, d: Partial<Branch>): Promise<Branch> => {
      if (ctx.role !== 'super_admin' && ctx.role !== 'enterprise_admin') {
        throw new Error('FORBIDDEN: Only super_admin or enterprise_admin can create branches')
      }
      if (ctx.role === 'enterprise_admin' && d.enterpriseId !== ctx.enterpriseId) {
        throw new Error('FORBIDDEN: Cannot create branch in another enterprise')
      }
      const created = await orm.$transaction(async (tx) => {
        const b = await tx.branch.create({
          data: {
            enterpriseId: d.enterpriseId!,
            name: d.name!,
            code: d.code!,
            location: d.location || '',
            managerName: d.managerName || '',
            managerEmail: d.managerEmail || '',
            isActive: d.isActive ?? true,
          },
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: b.enterpriseId,
            action: 'branch.create', entity: 'Branch', entityId: b.id,
            details: `Created branch: ${b.name} (${b.code})`,
          },
        })
        return b
      })
      return ser(created) as Branch
    },
    update: async (ctx: AuthContext, id: number, d: Partial<Branch>): Promise<Branch> => {
      const existing = await orm.branch.findUnique({ where: { id } })
      if (!existing) throw new Error('Not found')
      if (!canAccessBranch(ctx, existing.enterpriseId, existing.id)) throw new Error('FORBIDDEN')
      const updated = await orm.$transaction(async (tx) => {
        const b = await tx.branch.update({
          where: { id },
          data: {
            ...(d.name !== undefined ? { name: d.name } : {}),
            ...(d.code !== undefined ? { code: d.code } : {}),
            ...(d.location !== undefined ? { location: d.location } : {}),
            ...(d.managerName !== undefined ? { managerName: d.managerName } : {}),
            ...(d.managerEmail !== undefined ? { managerEmail: d.managerEmail } : {}),
            ...(d.isActive !== undefined ? { isActive: d.isActive } : {}),
          },
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: b.enterpriseId,
            action: 'branch.update', entity: 'Branch', entityId: b.id,
            details: `Updated branch: ${b.name} (${b.code})`,
          },
        })
        return b
      })
      return ser(updated) as Branch
    },
    remove: async (ctx: AuthContext, id: number): Promise<void> => {
      const existing = await orm.branch.findUnique({ where: { id } })
      if (!existing) throw new Error('Not found')
      if (ctx.role !== 'super_admin' && ctx.role !== 'enterprise_admin') throw new Error('FORBIDDEN')
      if (!canAccessBranch(ctx, existing.enterpriseId, existing.id)) throw new Error('FORBIDDEN')
      await orm.$transaction(async (tx) => {
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: existing.enterpriseId,
            action: 'branch.delete', entity: 'Branch', entityId: id,
            details: `Deleted branch: ${existing.name} (${existing.code})`,
          },
        })
        await tx.branch.delete({ where: { id } })
      })
    },
  },

  // ── Warehouses ──────────────────────────────────────────
  warehouses: {
    findMany: async (ctx: AuthContext, eid?: number, bid?: number): Promise<Warehouse[]> => {
      const rows = await orm.warehouse.findMany({ where: warehouseWhere(ctx, eid, bid), orderBy: { id: 'asc' } })
      return ser(rows) as Warehouse[]
    },
    findById: async (ctx: AuthContext, id: number): Promise<Warehouse | null> => {
      const w = await orm.warehouse.findUnique({ where: { id } })
      if (!w) return null
      if (!canAccessWarehouse(ctx, w.enterpriseId, w.branchId, w.id)) return null
      return ser(w) as Warehouse
    },
    create: async (ctx: AuthContext, d: Partial<Warehouse>): Promise<Warehouse> => {
      if (ctx.role === 'warehouse_admin') throw new Error('FORBIDDEN: warehouse_admin cannot create warehouses')
      if (ctx.role === 'branch_admin' && d.branchId !== ctx.branchId) {
        throw new Error('FORBIDDEN: Cannot create warehouse in another branch')
      }
      if (ctx.role === 'enterprise_admin' && d.enterpriseId !== ctx.enterpriseId) {
        throw new Error('FORBIDDEN: Cannot create warehouse in another enterprise')
      }
      const created = await orm.$transaction(async (tx) => {
        const w = await tx.warehouse.create({
          data: {
            enterpriseId: d.enterpriseId!,
            branchId: d.branchId!,
            name: d.name!,
            code: d.code!,
            location: d.location || '',
            capacity: d.capacity ?? 1000,
            managerName: d.managerName || '',
            isActive: d.isActive ?? true,
          },
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: w.enterpriseId,
            action: 'warehouse.create', entity: 'Warehouse', entityId: w.id,
            details: `Created warehouse: ${w.name} (${w.code})`,
          },
        })
        return w
      })
      return ser(created) as Warehouse
    },
    update: async (ctx: AuthContext, id: number, d: Partial<Warehouse>): Promise<Warehouse> => {
      const existing = await orm.warehouse.findUnique({ where: { id } })
      if (!existing) throw new Error('Not found')
      if (!canAccessWarehouse(ctx, existing.enterpriseId, existing.branchId, existing.id)) throw new Error('FORBIDDEN')
      const updated = await orm.$transaction(async (tx) => {
        const w = await tx.warehouse.update({
          where: { id },
          data: {
            ...(d.name !== undefined ? { name: d.name } : {}),
            ...(d.code !== undefined ? { code: d.code } : {}),
            ...(d.location !== undefined ? { location: d.location } : {}),
            ...(d.capacity !== undefined ? { capacity: d.capacity } : {}),
            ...(d.managerName !== undefined ? { managerName: d.managerName } : {}),
            ...(d.isActive !== undefined ? { isActive: d.isActive } : {}),
          },
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: w.enterpriseId,
            action: 'warehouse.update', entity: 'Warehouse', entityId: w.id,
            details: `Updated warehouse: ${w.name} (${w.code})`,
          },
        })
        return w
      })
      return ser(updated) as Warehouse
    },
    remove: async (ctx: AuthContext, id: number): Promise<void> => {
      const existing = await orm.warehouse.findUnique({ where: { id } })
      if (!existing) throw new Error('Not found')
      if (ctx.role === 'warehouse_admin') throw new Error('FORBIDDEN')
      if (!canAccessWarehouse(ctx, existing.enterpriseId, existing.branchId, existing.id)) throw new Error('FORBIDDEN')
      await orm.$transaction(async (tx) => {
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: existing.enterpriseId,
            action: 'warehouse.delete', entity: 'Warehouse', entityId: id,
            details: `Deleted warehouse: ${existing.name} (${existing.code})`,
          },
        })
        await tx.warehouse.delete({ where: { id } })
      })
    },
  },

  // ── Users ───────────────────────────────────────────────
  users: {
    findMany: async (ctx: AuthContext, eid?: number, bid?: number): Promise<User[]> => {
      const rows = await orm.user.findMany({
        where: userWhere(ctx, eid, bid),
        orderBy: { id: 'asc' },
        select: {
          id: true, enterpriseId: true, branchId: true, warehouseId: true,
          username: true, email: true, fullName: true, role: true, isActive: true, mustResetPassword: true,
          createdAt: true, updatedAt: true,
          // NOTE: passwordHash intentionally omitted from list view
        },
      })
      return ser(rows) as User[]
    },
    findById: async (ctx: AuthContext, id: number): Promise<User | null> => {
      const u = await orm.user.findUnique({
        where: { id },
        select: {
          id: true, enterpriseId: true, branchId: true, warehouseId: true,
          username: true, email: true, fullName: true, role: true, isActive: true, mustResetPassword: true,
          createdAt: true, updatedAt: true,
        },
      })
      if (!u) return null
      if (u.id === ctx.userId) return ser(u) as User
      if (ctx.role === 'super_admin') return ser(u) as User
      if (ctx.role === 'enterprise_admin' && u.enterpriseId === ctx.enterpriseId) return ser(u) as User
      if (ctx.role === 'branch_admin' && u.branchId === ctx.branchId) return ser(u) as User
      if (ctx.role === 'warehouse_admin' && u.id === ctx.userId) return ser(u) as User
      return null
    },
    /** Authenticate by username + plaintext password (uses bcrypt.compare) */
    authenticate: async (username: string, password: string): Promise<User | null> => {
      const bcrypt = await import('bcryptjs')
      const u = await orm.user.findUnique({ where: { username } })
      if (!u || !u.isActive) return null
      const ok = await bcrypt.compare(password, u.passwordHash)
      if (!ok) return null
      const { passwordHash: _ph, ...safe } = u
      return ser(safe) as User
    },
    create: async (ctx: AuthContext, d: Partial<User> & { password?: string }): Promise<User> => {
      if (ctx.role === 'warehouse_admin') throw new Error('FORBIDDEN: warehouse_admin cannot create users')
      if (ctx.role === 'branch_admin') {
        if (d.role !== 'warehouse_admin') throw new Error('FORBIDDEN: branch_admin can only create warehouse_admin users')
        if (d.branchId !== ctx.branchId) throw new Error('FORBIDDEN: Cannot create user in another branch')
        if (d.enterpriseId !== ctx.enterpriseId) throw new Error('FORBIDDEN: Cannot create user in another enterprise')
      }
      if (ctx.role === 'enterprise_admin') {
        if (d.role === 'super_admin') throw new Error('FORBIDDEN: Cannot create super_admin')
        if (d.role === 'enterprise_admin') throw new Error('FORBIDDEN: Cannot create peer enterprise_admin')
        if (d.enterpriseId !== ctx.enterpriseId) throw new Error('FORBIDDEN: Cannot create user in another enterprise')
      }
      // ENFORCE SINGLE SUPER_ADMIN: no one can create a super_admin via this endpoint.
      // The only super_admin is the seeded one.
      if (d.role === 'super_admin') throw new Error('FORBIDDEN: Cannot create super_admin (single super admin policy)')
      const bcrypt = await import('bcryptjs')
      const passwordHash = d.password
        ? await bcrypt.hash(d.password, 10)
        : await bcrypt.hash('admin123', 10)
      const created = await orm.$transaction(async (tx) => {
        const u = await tx.user.create({
          data: {
            enterpriseId: d.enterpriseId ?? null,
            branchId: d.branchId ?? null,
            warehouseId: d.warehouseId ?? null,
            username: d.username!,
            email: d.email || '',
            fullName: d.fullName!,
            role: d.role as Role,
            isActive: d.isActive ?? true,
            passwordHash,
          },
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: u.enterpriseId,
            action: 'user.create', entity: 'User', entityId: u.id,
            details: `Created user: ${u.username} (${u.fullName}, role=${u.role})`,
          },
        })
        return u
      })
      // Seed default permissions for the new user (skips super_admin internally)
      const { seedDefaultPermissions } = await import('./permissions')
      await seedDefaultPermissions(created.id, created.role, ctx.userId || undefined)
      const { passwordHash: _ph, ...safe } = created
      return ser(safe) as User
    },
    update: async (ctx: AuthContext, id: number, d: Partial<User> & { password?: string }): Promise<User> => {
      const existing = await orm.user.findUnique({ where: { id } })
      if (!existing) throw new Error('Not found')
      // Self-update is allowed for non-role changes
      if (id !== ctx.userId) {
        if (!canManageUser(ctx, existing)) throw new Error('FORBIDDEN: Cannot manage this user')
      }
      const bcrypt = await import('bcryptjs')
      const passwordHash = d.password ? await bcrypt.hash(d.password, 10) : undefined
      const updated = await orm.$transaction(async (tx) => {
        const u = await tx.user.update({
          where: { id },
          data: {
            ...(d.username !== undefined ? { username: d.username } : {}),
            ...(d.email !== undefined ? { email: d.email } : {}),
            ...(d.fullName !== undefined ? { fullName: d.fullName } : {}),
            ...(d.isActive !== undefined ? { isActive: d.isActive } : {}),
            ...(d.enterpriseId !== undefined ? { enterpriseId: d.enterpriseId } : {}),
            ...(d.branchId !== undefined ? { branchId: d.branchId } : {}),
            ...(d.warehouseId !== undefined ? { warehouseId: d.warehouseId } : {}),
            ...(d.role !== undefined && id !== ctx.userId ? { role: d.role as Role } : {}),
            ...(d.mustResetPassword !== undefined ? { mustResetPassword: d.mustResetPassword } : {}),
            ...(passwordHash !== undefined ? { passwordHash, mustResetPassword: false } : {}),
          },
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: u.enterpriseId,
            action: 'user.update', entity: 'User', entityId: u.id,
            details: `Updated user: ${u.username} (${u.fullName})`,
          },
        })
        return u
      })
      const { passwordHash: _ph, ...safe } = updated
      return ser(safe) as User
    },
    remove: async (ctx: AuthContext, id: number): Promise<void> => {
      const existing = await orm.user.findUnique({ where: { id } })
      if (!existing) throw new Error('Not found')
      if (id === ctx.userId) throw new Error('FORBIDDEN: Cannot delete your own account')
      if (!canManageUser(ctx, existing)) throw new Error('FORBIDDEN: Cannot delete this user')
      await orm.$transaction(async (tx) => {
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: existing.enterpriseId,
            action: 'user.delete', entity: 'User', entityId: id,
            details: `Deleted user: ${existing.username} (${existing.fullName})`,
          },
        })
        await tx.user.delete({ where: { id } })
      })
    },
  },

  // ── Categories ──────────────────────────────────────────
  categories: {
    findMany: async (ctx: AuthContext, eid?: number): Promise<Category[]> => {
      const where: any = eid ? { enterpriseId: eid } : enterpriseScopedWhere(ctx)
      const rows = await orm.category.findMany({ where, orderBy: { id: 'asc' } })
      return ser(rows) as Category[]
    },
    findById: async (ctx: AuthContext, id: number): Promise<Category | null> => {
      const c = await orm.category.findUnique({ where: { id } })
      if (!c) return null
      if (!canAccessEnterprise(ctx, c.enterpriseId)) return null
      return ser(c) as Category
    },
    create: async (ctx: AuthContext, d: Partial<Category>): Promise<Category> => {
      if (ctx.role === 'warehouse_admin') throw new Error('FORBIDDEN')
      if (ctx.role !== 'super_admin' && d.enterpriseId !== ctx.enterpriseId) throw new Error('FORBIDDEN')
      const created = await orm.$transaction(async (tx) => {
        const c = await tx.category.create({
          data: {
            enterpriseId: d.enterpriseId!,
            name: d.name!,
            description: d.description || '',
          },
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: c.enterpriseId,
            action: 'category.create', entity: 'Category', entityId: c.id,
            details: `Created category: ${c.name}`,
          },
        })
        return c
      })
      return ser(created) as Category
    },
    update: async (ctx: AuthContext, id: number, d: Partial<Category>): Promise<Category> => {
      const existing = await orm.category.findUnique({ where: { id } })
      if (!existing) throw new Error('Not found')
      if (!canAccessEnterprise(ctx, existing.enterpriseId)) throw new Error('FORBIDDEN')
      if (ctx.role === 'warehouse_admin' || ctx.role === 'branch_admin') throw new Error('FORBIDDEN')
      const updated = await orm.$transaction(async (tx) => {
        const c = await tx.category.update({
          where: { id },
          data: {
            ...(d.name !== undefined ? { name: d.name } : {}),
            ...(d.description !== undefined ? { description: d.description } : {}),
          },
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: c.enterpriseId,
            action: 'category.update', entity: 'Category', entityId: c.id,
            details: `Updated category: ${c.name}`,
          },
        })
        return c
      })
      return ser(updated) as Category
    },
    remove: async (ctx: AuthContext, id: number): Promise<void> => {
      const existing = await orm.category.findUnique({ where: { id } })
      if (!existing) throw new Error('Not found')
      if (!canAccessEnterprise(ctx, existing.enterpriseId)) throw new Error('FORBIDDEN')
      if (ctx.role === 'warehouse_admin' || ctx.role === 'branch_admin') throw new Error('FORBIDDEN')
      await orm.$transaction(async (tx) => {
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: existing.enterpriseId,
            action: 'category.delete', entity: 'Category', entityId: id,
            details: `Deleted category: ${existing.name}`,
          },
        })
        await tx.category.delete({ where: { id } })
      })
    },
  },

  // ── Conditions ──────────────────────────────────────────
  conditions: {
    findMany: async (ctx: AuthContext, eid?: number): Promise<Condition[]> => {
      const where: any = eid ? { enterpriseId: eid } : enterpriseScopedWhere(ctx)
      const rows = await orm.condition.findMany({ where, orderBy: { id: 'asc' } })
      return ser(rows) as Condition[]
    },
    findById: async (ctx: AuthContext, id: number): Promise<Condition | null> => {
      const c = await orm.condition.findUnique({ where: { id } })
      if (!c) return null
      if (!canAccessEnterprise(ctx, c.enterpriseId)) return null
      return ser(c) as Condition
    },
    create: async (ctx: AuthContext, d: Partial<Condition>): Promise<Condition> => {
      if (ctx.role === 'warehouse_admin') throw new Error('FORBIDDEN')
      if (ctx.role !== 'super_admin' && d.enterpriseId !== ctx.enterpriseId) throw new Error('FORBIDDEN')
      const created = await orm.$transaction(async (tx) => {
        const c = await tx.condition.create({
          data: {
            enterpriseId: d.enterpriseId!,
            name: d.name!,
            description: d.description || '',
          },
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: c.enterpriseId,
            action: 'condition.create', entity: 'Condition', entityId: c.id,
            details: `Created condition: ${c.name}`,
          },
        })
        return c
      })
      return ser(created) as Condition
    },
    update: async (ctx: AuthContext, id: number, d: Partial<Condition>): Promise<Condition> => {
      const existing = await orm.condition.findUnique({ where: { id } })
      if (!existing) throw new Error('Not found')
      if (!canAccessEnterprise(ctx, existing.enterpriseId)) throw new Error('FORBIDDEN')
      if (ctx.role === 'warehouse_admin' || ctx.role === 'branch_admin') throw new Error('FORBIDDEN')
      const updated = await orm.$transaction(async (tx) => {
        const c = await tx.condition.update({
          where: { id },
          data: {
            ...(d.name !== undefined ? { name: d.name } : {}),
            ...(d.description !== undefined ? { description: d.description } : {}),
          },
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: c.enterpriseId,
            action: 'condition.update', entity: 'Condition', entityId: c.id,
            details: `Updated condition: ${c.name}`,
          },
        })
        return c
      })
      return ser(updated) as Condition
    },
    remove: async (ctx: AuthContext, id: number): Promise<void> => {
      const existing = await orm.condition.findUnique({ where: { id } })
      if (!existing) throw new Error('Not found')
      if (!canAccessEnterprise(ctx, existing.enterpriseId)) throw new Error('FORBIDDEN')
      if (ctx.role === 'warehouse_admin' || ctx.role === 'branch_admin') throw new Error('FORBIDDEN')
      await orm.$transaction(async (tx) => {
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: existing.enterpriseId,
            action: 'condition.delete', entity: 'Condition', entityId: id,
            details: `Deleted condition: ${existing.name}`,
          },
        })
        await tx.condition.delete({ where: { id } })
      })
    },
  },

  // ── Suppliers ───────────────────────────────────────────
  suppliers: {
    findMany: async (ctx: AuthContext, eid?: number): Promise<Supplier[]> => {
      const where: any = eid ? { enterpriseId: eid } : enterpriseScopedWhere(ctx)
      const rows = await orm.supplier.findMany({ where, orderBy: { id: 'asc' } })
      return ser(rows) as Supplier[]
    },
    findById: async (ctx: AuthContext, id: number): Promise<Supplier | null> => {
      const s = await orm.supplier.findUnique({ where: { id } })
      if (!s) return null
      if (!canAccessEnterprise(ctx, s.enterpriseId)) return null
      return ser(s) as Supplier
    },
    create: async (ctx: AuthContext, d: Partial<Supplier>): Promise<Supplier> => {
      if (ctx.role === 'warehouse_admin' || ctx.role === 'branch_admin') throw new Error('FORBIDDEN')
      if (ctx.role !== 'super_admin' && d.enterpriseId !== ctx.enterpriseId) throw new Error('FORBIDDEN')
      const created = await orm.$transaction(async (tx) => {
        const s = await tx.supplier.create({
          data: {
            enterpriseId: d.enterpriseId!,
            name: d.name!,
            contactPerson: d.contactPerson || '',
            email: d.email || '',
            phone: d.phone || '',
            address: d.address || '',
          },
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: s.enterpriseId,
            action: 'supplier.create', entity: 'Supplier', entityId: s.id,
            details: `Created supplier: ${s.name}`,
          },
        })
        return s
      })
      return ser(created) as Supplier
    },
    update: async (ctx: AuthContext, id: number, d: Partial<Supplier>): Promise<Supplier> => {
      const existing = await orm.supplier.findUnique({ where: { id } })
      if (!existing) throw new Error('Not found')
      if (!canAccessEnterprise(ctx, existing.enterpriseId)) throw new Error('FORBIDDEN')
      if (ctx.role === 'warehouse_admin' || ctx.role === 'branch_admin') throw new Error('FORBIDDEN')
      const updated = await orm.$transaction(async (tx) => {
        const s = await tx.supplier.update({
          where: { id },
          data: {
            ...(d.name !== undefined ? { name: d.name } : {}),
            ...(d.contactPerson !== undefined ? { contactPerson: d.contactPerson } : {}),
            ...(d.email !== undefined ? { email: d.email } : {}),
            ...(d.phone !== undefined ? { phone: d.phone } : {}),
            ...(d.address !== undefined ? { address: d.address } : {}),
          },
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: s.enterpriseId,
            action: 'supplier.update', entity: 'Supplier', entityId: s.id,
            details: `Updated supplier: ${s.name}`,
          },
        })
        return s
      })
      return ser(updated) as Supplier
    },
    remove: async (ctx: AuthContext, id: number): Promise<void> => {
      const existing = await orm.supplier.findUnique({ where: { id } })
      if (!existing) throw new Error('Not found')
      if (!canAccessEnterprise(ctx, existing.enterpriseId)) throw new Error('FORBIDDEN')
      if (ctx.role === 'warehouse_admin' || ctx.role === 'branch_admin') throw new Error('FORBIDDEN')
      await orm.$transaction(async (tx) => {
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: existing.enterpriseId,
            action: 'supplier.delete', entity: 'Supplier', entityId: id,
            details: `Deleted supplier: ${existing.name}`,
          },
        })
        await tx.supplier.delete({ where: { id } })
      })
    },
  },

  // ── Products ────────────────────────────────────────────
  products: {
    findMany: async (ctx: AuthContext, eid?: number): Promise<Product[]> => {
      const where: any = eid ? { enterpriseId: eid } : enterpriseScopedWhere(ctx)
      const rows = await orm.product.findMany({ where, orderBy: { id: 'asc' } })
      return ser(rows) as Product[]
    },
    findById: async (ctx: AuthContext, id: number): Promise<Product | null> => {
      const p = await orm.product.findUnique({ where: { id } })
      if (!p) return null
      if (!canAccessEnterprise(ctx, p.enterpriseId)) return null
      return ser(p) as Product
    },
    create: async (ctx: AuthContext, d: Partial<Product>): Promise<Product> => {
      if (ctx.role === 'warehouse_admin') throw new Error('FORBIDDEN')
      if (ctx.role !== 'super_admin' && d.enterpriseId !== ctx.enterpriseId) throw new Error('FORBIDDEN')
      const created = await orm.$transaction(async (tx) => {
        const p = await tx.product.create({
          data: {
            enterpriseId: d.enterpriseId!,
            name: d.name!,
            sku: d.sku!,
            description: d.description || '',
            categoryId: d.categoryId ?? null,
            price: d.price ?? 0,
            cost: d.cost ?? 0,
            unit: d.unit || 'piece',
            reorderLevel: d.reorderLevel ?? 10,
            isActive: d.isActive ?? true,
          },
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: p.enterpriseId,
            action: 'product.create', entity: 'Product', entityId: p.id,
            details: `Created product: ${p.name} (${p.sku})`,
          },
        })
        return p
      })
      return ser(created) as Product
    },
    update: async (ctx: AuthContext, id: number, d: Partial<Product>): Promise<Product> => {
      const existing = await orm.product.findUnique({ where: { id } })
      if (!existing) throw new Error('Not found')
      if (!canAccessEnterprise(ctx, existing.enterpriseId)) throw new Error('FORBIDDEN')
      if (ctx.role === 'warehouse_admin') throw new Error('FORBIDDEN')
      const updated = await orm.$transaction(async (tx) => {
        const p = await tx.product.update({
          where: { id },
          data: {
            ...(d.name !== undefined ? { name: d.name } : {}),
            ...(d.sku !== undefined ? { sku: d.sku } : {}),
            ...(d.description !== undefined ? { description: d.description } : {}),
            ...(d.categoryId !== undefined ? { categoryId: d.categoryId } : {}),
            ...(d.price !== undefined ? { price: d.price } : {}),
            ...(d.cost !== undefined ? { cost: d.cost } : {}),
            ...(d.unit !== undefined ? { unit: d.unit } : {}),
            ...(d.reorderLevel !== undefined ? { reorderLevel: d.reorderLevel } : {}),
            ...(d.isActive !== undefined ? { isActive: d.isActive } : {}),
          },
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: p.enterpriseId,
            action: 'product.update', entity: 'Product', entityId: p.id,
            details: `Updated product: ${p.name} (${p.sku})`,
          },
        })
        return p
      })
      return ser(updated) as Product
    },
    remove: async (ctx: AuthContext, id: number): Promise<void> => {
      const existing = await orm.product.findUnique({ where: { id } })
      if (!existing) throw new Error('Not found')
      if (!canAccessEnterprise(ctx, existing.enterpriseId)) throw new Error('FORBIDDEN')
      if (ctx.role === 'warehouse_admin') throw new Error('FORBIDDEN')
      await orm.$transaction(async (tx) => {
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: existing.enterpriseId,
            action: 'product.delete', entity: 'Product', entityId: id,
            details: `Deleted product: ${existing.name} (${existing.sku})`,
          },
        })
        await tx.product.delete({ where: { id } })
      })
    },
  },

  // ── Stock ───────────────────────────────────────────────
  stock: {
    findMany: async (ctx: AuthContext): Promise<Stock[]> => {
      const whIds = await getAccessibleWarehouseIds(ctx)
      if (whIds.length === 0) return []
      const rows = await orm.stock.findMany({
        where: { warehouseId: { in: whIds } },
        orderBy: { id: 'asc' },
      })
      return ser(rows) as Stock[]
    },
    findById: async (ctx: AuthContext, id: number): Promise<Stock | null> => {
      const s = await orm.stock.findUnique({ where: { id } })
      if (!s) return null
      const w = await orm.warehouse.findUnique({ where: { id: s.warehouseId } })
      if (!w) return null
      if (!canAccessWarehouse(ctx, w.enterpriseId, w.branchId, w.id)) return null
      return ser(s) as Stock
    },
    /** Quick stock-in: upsert Stock + create Lot (source='adjustment') */
    stockIn: async (
      ctx: AuthContext,
      d: {
        productId: number; warehouseId: number; quantity: number
        unit?: string; costPerUnit?: number; supplierName?: string | null; notes?: string | null
        conditionId?: number | null
      },
    ): Promise<Stock> => {
      if (d.quantity <= 0) throw new Error('Validation: quantity must be positive')
      const wh = await orm.warehouse.findUnique({ where: { id: d.warehouseId } })
      if (!wh) throw new Error(`Warehouse #${d.warehouseId} not found`)
      const prod = await orm.product.findUnique({ where: { id: d.productId } })
      if (!prod) throw new Error(`Product #${d.productId} not found. Register the product first before adding stock.`)
      if (!canAccessWarehouse(ctx, wh.enterpriseId, wh.branchId, wh.id)) throw new Error('FORBIDDEN: Cannot add stock in this warehouse')
      const result = await orm.$transaction(async (tx) => {
        const s = await tx.stock.upsert({
          where: { productId_warehouseId: { productId: d.productId, warehouseId: d.warehouseId } },
          update: { quantity: { increment: d.quantity } },
          create: { productId: d.productId, warehouseId: d.warehouseId, quantity: d.quantity },
        })
        await createLot(tx, ctx, {
          productId: d.productId,
          warehouseId: d.warehouseId,
          enterpriseId: wh.enterpriseId,
          quantity: d.quantity,
          unit: d.unit || prod.unit,
          costPerUnit: d.costPerUnit ?? prod.cost,
          supplierName: d.supplierName ?? null,
          source: 'adjustment',
          sourceRef: null,
          notes: d.notes ?? null,
          conditionId: d.conditionId ?? null,
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: wh.enterpriseId,
            action: 'stock_in', entity: 'Stock', entityId: s.id,
            details: `Stock in: +${d.quantity} ${d.unit || prod.unit} of ${prod.name} to ${wh.name}. New total: ${s.quantity}`,
          },
        })
        return s
      })
      return ser(result) as Stock
    },
    /** Adjust stock to a new quantity; if increasing, creates a Lot for the diff */
    adjust: async (
      ctx: AuthContext,
      d: { productId: number; warehouseId: number; newQuantity: number; unit?: string; costPerUnit?: number; notes?: string | null },
    ): Promise<Stock> => {
      if (d.newQuantity < 0) throw new Error('Validation: newQuantity cannot be negative')
      const wh = await orm.warehouse.findUnique({ where: { id: d.warehouseId } })
      if (!wh) throw new Error('Warehouse not found')
      const prod = await orm.product.findUnique({ where: { id: d.productId } })
      if (!prod) throw new Error('Product not found')
      if (!canAccessWarehouse(ctx, wh.enterpriseId, wh.branchId, wh.id)) throw new Error('FORBIDDEN')
      const result = await orm.$transaction(async (tx) => {
        const existing = await tx.stock.findUnique({
          where: { productId_warehouseId: { productId: d.productId, warehouseId: d.warehouseId } },
        })
        const currentQty = existing?.quantity ?? 0
        const diff = d.newQuantity - currentQty
        const s = await tx.stock.upsert({
          where: { productId_warehouseId: { productId: d.productId, warehouseId: d.warehouseId } },
          update: { quantity: d.newQuantity },
          create: { productId: d.productId, warehouseId: d.warehouseId, quantity: d.newQuantity },
        })
        if (diff > 0) {
          await createLot(tx, ctx, {
            productId: d.productId,
            warehouseId: d.warehouseId,
            enterpriseId: wh.enterpriseId,
            quantity: diff,
            unit: d.unit || prod.unit,
            costPerUnit: d.costPerUnit ?? prod.cost,
            source: 'adjustment',
            sourceRef: null,
            notes: d.notes ?? `Manual adjust from ${currentQty} to ${d.newQuantity}`,
          })
        }
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: wh.enterpriseId,
            action: 'stock_adjust', entity: 'Stock', entityId: s.id,
            details: `Stock adjust: ${prod.name} in ${wh.name} from ${currentQty} to ${d.newQuantity} (diff ${diff > 0 ? '+' : ''}${diff})`,
          },
        })
        return s
      })
      return ser(result) as Stock
    },
    remove: async (ctx: AuthContext, id: number): Promise<void> => {
      const existing = await orm.stock.findUnique({ where: { id } })
      if (!existing) throw new Error('Not found')
      const w = await orm.warehouse.findUnique({ where: { id: existing.warehouseId } })
      if (!w) throw new Error('Not found')
      if (!canAccessWarehouse(ctx, w.enterpriseId, w.branchId, w.id)) throw new Error('FORBIDDEN')
      await orm.$transaction(async (tx) => {
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: w.enterpriseId,
            action: 'stock.delete', entity: 'Stock', entityId: id,
            details: `Deleted stock row #${id} (product #${existing.productId}, warehouse #${existing.warehouseId}, qty was ${existing.quantity})`,
          },
        })
        await tx.stock.delete({ where: { id } })
      })
    },
  },

  // ── Lots (Change 2) ─────────────────────────────────────
  lots: {
    findByProductWarehouse: async (ctx: AuthContext, productId: number, warehouseId: number): Promise<Lot[]> => {
      const w = await orm.warehouse.findUnique({ where: { id: warehouseId } })
      if (!w) return []
      if (!canAccessWarehouse(ctx, w.enterpriseId, w.branchId, w.id)) return []
      const rows = await orm.lot.findMany({
        where: { productId, warehouseId },
        include: { condition: true },
        orderBy: { receivedDate: 'asc' },
      })
      const serialized = ser(rows) as Lot[]
      return serialized.map(l => ({ ...l, status: (l.remainingQty > 0 && !l.closedAt) ? 'open' : 'closed' as const }))
    },
    findByProduct: async (ctx: AuthContext, productId: number): Promise<Lot[]> => {
      const p = await orm.product.findUnique({ where: { id: productId } })
      if (!p) return []
      if (!canAccessEnterprise(ctx, p.enterpriseId)) return []
      const whIds = await getAccessibleWarehouseIds(ctx)
      const rows = await orm.lot.findMany({
        where: { productId, warehouseId: whIds.length ? { in: whIds } : undefined },
        include: { condition: true },
        orderBy: { receivedDate: 'asc' },
      })
      const serialized = ser(rows) as Lot[]
      return serialized.map(l => ({ ...l, status: (l.remainingQty > 0 && !l.closedAt) ? 'open' : 'closed' as const }))
    },
    findMany: async (ctx: AuthContext, filters?: { productId?: number; warehouseId?: number; openOnly?: boolean }): Promise<Lot[]> => {
      const whIds = await getAccessibleWarehouseIds(ctx)
      if (whIds.length === 0) return []
      const where: any = { warehouseId: { in: whIds } }
      if (filters?.productId) where.productId = filters.productId
      if (filters?.warehouseId) where.warehouseId = filters.warehouseId
      if (filters?.openOnly) {
        where.remainingQty = { gt: 0 }
        where.closedAt = null
      }
      const rows = await orm.lot.findMany({ where, include: { condition: true }, orderBy: { receivedDate: 'asc' } })
      const serialized = ser(rows) as Lot[]
      return serialized.map(l => ({ ...l, status: (l.remainingQty > 0 && !l.closedAt) ? 'open' : 'closed' as const }))
    },
  },

  // ── Stock In Recorders ──────────────────────────────────
  stockIn: {
    findMany: async (ctx: AuthContext, eid?: number, wid?: number): Promise<StockInRecorder[]> => {
      const whIds = await getAccessibleWarehouseIds(ctx)
      if (whIds.length === 0) return []
      const where: any = { warehouseId: { in: whIds } }
      if (eid) where.enterpriseId = eid
      if (wid) where.warehouseId = wid
      const rows = await orm.stockInRecorder.findMany({
        where,
        orderBy: { id: 'desc' },
        include: { items: { include: { condition: true } }, personUser: { select: { id: true, username: true, fullName: true, role: true } } },
      })
      return ser(rows) as StockInRecorder[]
    },
    findById: async (ctx: AuthContext, id: number): Promise<StockInRecorder | null> => {
      const r = await orm.stockInRecorder.findUnique({
        where: { id },
        include: { items: { include: { condition: true } }, personUser: { select: { id: true, username: true, fullName: true, role: true } } },
      })
      if (!r) return null
      if (!canAccessWarehouse(ctx, r.enterpriseId, null, r.warehouseId) && ctx.role !== 'super_admin' && r.enterpriseId !== ctx.enterpriseId) return null
      return ser(r) as StockInRecorder
    },
    create: async (ctx: AuthContext, d: Partial<StockInRecorder>): Promise<StockInRecorder> => {
      if (ctx.role !== 'super_admin' && d.enterpriseId !== ctx.enterpriseId) throw new Error('FORBIDDEN')
      const wh = await orm.warehouse.findUnique({ where: { id: d.warehouseId! } })
      if (!wh) throw new Error('Warehouse not found')
      if (!canAccessWarehouse(ctx, wh.enterpriseId, wh.branchId, wh.id)) throw new Error('FORBIDDEN')
      const created = await orm.$transaction(async (tx) => {
        const recorderCode = await generateRecorderCode(tx, 'SIN', 'recorderCode')
        const r = await tx.stockInRecorder.create({
          data: {
            enterpriseId: d.enterpriseId!,
            warehouseId: d.warehouseId!,
            recorderCode,
            personName: d.personName || '',
            personPhone: d.personPhone || '',
            personEmail: d.personEmail || '',
            personAddress: d.personAddress || '',
            personUserId: (d as any).personUserId ?? null,
            notes: d.notes || '',
            status: (d.status as 'pending' | 'submitted') || 'pending',
          },
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: r.enterpriseId,
            action: 'stock_in.create', entity: 'StockInRecorder', entityId: r.id,
            details: `Created stock-in recorder ${r.recorderCode}`,
          },
        })
        return r
      })
      return ser(created) as StockInRecorder
    },
    update: async (ctx: AuthContext, id: number, d: Partial<StockInRecorder>): Promise<StockInRecorder> => {
      const existing = await orm.stockInRecorder.findUnique({ where: { id } })
      if (!existing) throw new Error('Not found')
      if (ctx.role !== 'super_admin' && existing.enterpriseId !== ctx.enterpriseId) throw new Error('FORBIDDEN')
      const updated = await orm.$transaction(async (tx) => {
        const r = await tx.stockInRecorder.update({
          where: { id },
          data: {
            ...(d.personName !== undefined ? { personName: d.personName } : {}),
            ...(d.personPhone !== undefined ? { personPhone: d.personPhone } : {}),
            ...(d.personEmail !== undefined ? { personEmail: d.personEmail } : {}),
            ...(d.personAddress !== undefined ? { personAddress: d.personAddress } : {}),
            ...((d as any).personUserId !== undefined ? { personUserId: (d as any).personUserId } : {}),
            ...(d.notes !== undefined ? { notes: d.notes } : {}),
            ...(d.status !== undefined ? { status: d.status } : {}),
          },
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: r.enterpriseId,
            action: 'stock_in.update', entity: 'StockInRecorder', entityId: r.id,
            details: `Updated stock-in recorder ${r.recorderCode}`,
          },
        })
        return r
      })
      return ser(updated) as StockInRecorder
    },
    /** Add item to a stock-in recorder: increment stock + create Lot (source='stock_in') */
    addItem: async (
      ctx: AuthContext,
      recorderId: number,
      d: Partial<StockInItem> & { expiryDate?: number | null },
    ): Promise<StockInItem> => {
      const r = await orm.stockInRecorder.findUnique({ where: { id: recorderId } })
      if (!r) throw new Error(`Stock-in recorder #${recorderId} not found`)
      if (ctx.role !== 'super_admin' && r.enterpriseId !== ctx.enterpriseId) throw new Error('FORBIDDEN')
      const qty = d.quantity ?? 0
      if (qty <= 0) throw new Error('Validation: quantity must be positive')
      if (!d.productId) throw new Error('Validation: productId is required')
      if (!d.warehouseId) throw new Error('Validation: warehouseId is required')
      const prod = await orm.product.findUnique({ where: { id: d.productId } })
      if (!prod) throw new Error(`Product #${d.productId} not found`)
      const wh = await orm.warehouse.findUnique({ where: { id: d.warehouseId } })
      if (!wh) throw new Error(`Warehouse #${d.warehouseId} not found`)
      if (!canAccessWarehouse(ctx, wh.enterpriseId, wh.branchId, wh.id)) throw new Error('FORBIDDEN')
      const expiryDate = parseExpiryMs(d.expiryDate)
      const result = await orm.$transaction(async (tx) => {
        const item = await tx.stockInItem.create({
          data: {
            recorderId,
            productId: d.productId!,
            warehouseId: d.warehouseId!,
            quantity: qty,
            unit: d.unit || prod.unit,
            costPerUnit: d.costPerUnit ?? prod.cost,
            notes: d.notes || '',
            conditionId: d.conditionId ?? null,
          },
        })
        const s = await tx.stock.upsert({
          where: { productId_warehouseId: { productId: d.productId!, warehouseId: d.warehouseId! } },
          update: { quantity: { increment: qty } },
          create: { productId: d.productId!, warehouseId: d.warehouseId!, quantity: qty },
        })
        await createLot(tx, ctx, {
          productId: d.productId!,
          warehouseId: d.warehouseId!,
          enterpriseId: r.enterpriseId,
          quantity: qty,
          unit: d.unit || prod.unit,
          costPerUnit: d.costPerUnit ?? prod.cost,
          supplierName: r.personName || null,
          source: 'stock_in',
          sourceRef: `${r.recorderCode}-${item.id}`,
          notes: d.notes || null,
          conditionId: d.conditionId ?? null,
          expiryDate,
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: r.enterpriseId,
            action: 'stock_in_add_item', entity: 'StockInItem', entityId: item.id,
            details: `Stock in ${qty} ${d.unit || prod.unit} of ${prod.name} to ${wh.name} (recorder ${r.recorderCode}). Stock now ${s.quantity}`,
          },
        })
        return item
      })
      return ser(result) as StockInItem
    },
    /** Remove a stock-in item: reverse Lot + decrement stock + delete item */
    removeItem: async (ctx: AuthContext, recorderId: number, itemId: number): Promise<void> => {
      const r = await orm.stockInRecorder.findUnique({ where: { id: recorderId } })
      if (!r) throw new Error(`Stock-in recorder #${recorderId} not found`)
      if (ctx.role !== 'super_admin' && r.enterpriseId !== ctx.enterpriseId) throw new Error('FORBIDDEN')
      const item = await orm.stockInItem.findUnique({ where: { id: itemId } })
      if (!item || item.recorderId !== recorderId) throw new Error(`Item #${itemId} not found in recorder #${recorderId}`)
      const prod = await orm.product.findUnique({ where: { id: item.productId } })
      await orm.$transaction(async (tx) => {
        // Reverse the lot (delete if untouched, reduce if partially consumed)
        await reverseLot(tx, ctx, `${r.recorderCode}-${itemId}`, item.quantity)
        // Decrement stock (never below 0)
        const existing = await tx.stock.findUnique({
          where: { productId_warehouseId: { productId: item.productId, warehouseId: item.warehouseId } },
        })
        if (existing) {
          await tx.stock.update({
            where: { id: existing.id },
            data: { quantity: Math.max(0, existing.quantity - item.quantity) },
          })
        }
        await tx.stockInItem.delete({ where: { id: itemId } })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: r.enterpriseId,
            action: 'stock_in_remove_item', entity: 'StockInItem', entityId: itemId,
            details: `Removed stock-in item: -${item.quantity} ${item.unit} of ${prod?.name || `Product #${item.productId}`} (recorder ${r.recorderCode}). Lot reversed, stock decremented.`,
          },
        })
      })
    },
    remove: async (ctx: AuthContext, id: number): Promise<void> => {
      const existing = await orm.stockInRecorder.findUnique({
        where: { id },
        include: { items: true },
      })
      if (!existing) throw new Error(`Stock-in recorder #${id} not found`)
      if (ctx.role !== 'super_admin' && existing.enterpriseId !== ctx.enterpriseId) throw new Error('FORBIDDEN')
      await orm.$transaction(async (tx) => {
        // Reverse lots & decrement stock for every item
        for (const item of existing.items) {
          await reverseLot(tx, ctx, `${existing.recorderCode}-${item.id}`, item.quantity)
          const s = await tx.stock.findUnique({
            where: { productId_warehouseId: { productId: item.productId, warehouseId: item.warehouseId } },
          })
          if (s) {
            await tx.stock.update({
              where: { id: s.id },
              data: { quantity: Math.max(0, s.quantity - item.quantity) },
            })
          }
          await tx.stockInItem.delete({ where: { id: item.id } })
        }
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: existing.enterpriseId,
            action: 'stock_in_delete_recorder', entity: 'StockInRecorder', entityId: id,
            details: `Deleted recorder ${existing.recorderCode} and reversed ${existing.items.length} item(s)`,
          },
        })
        await tx.stockInRecorder.delete({ where: { id } })
      })
    },
  },

  // ── Stock Out Recorders ─────────────────────────────────
  stockOut: {
    findMany: async (ctx: AuthContext, eid?: number, wid?: number): Promise<StockOutRecorder[]> => {
      const whIds = await getAccessibleWarehouseIds(ctx)
      if (whIds.length === 0) return []
      const where: any = { warehouseId: { in: whIds } }
      if (eid) where.enterpriseId = eid
      if (wid) where.warehouseId = wid
      const rows = await orm.stockOutRecorder.findMany({
        where,
        orderBy: { id: 'desc' },
        include: { items: { include: { condition: true } }, personUser: { select: { id: true, username: true, fullName: true, role: true } } },
      })
      return ser(rows) as StockOutRecorder[]
    },
    findById: async (ctx: AuthContext, id: number): Promise<StockOutRecorder | null> => {
      const r = await orm.stockOutRecorder.findUnique({
        where: { id },
        include: { items: { include: { condition: true } }, personUser: { select: { id: true, username: true, fullName: true, role: true } } },
      })
      if (!r) return null
      if (ctx.role !== 'super_admin' && r.enterpriseId !== ctx.enterpriseId) return null
      return ser(r) as StockOutRecorder
    },
    create: async (ctx: AuthContext, d: Partial<StockOutRecorder>): Promise<StockOutRecorder> => {
      if (ctx.role !== 'super_admin' && d.enterpriseId !== ctx.enterpriseId) throw new Error('FORBIDDEN')
      const wh = await orm.warehouse.findUnique({ where: { id: d.warehouseId! } })
      if (!wh) throw new Error('Warehouse not found')
      if (!canAccessWarehouse(ctx, wh.enterpriseId, wh.branchId, wh.id)) throw new Error('FORBIDDEN')
      const created = await orm.$transaction(async (tx) => {
        const recorderCode = await generateRecorderCode(tx, 'SOUT', 'recorderCode')
        const r = await tx.stockOutRecorder.create({
          data: {
            enterpriseId: d.enterpriseId!,
            warehouseId: d.warehouseId!,
            recorderCode,
            personName: d.personName || '',
            personPhone: d.personPhone || '',
            personEmail: d.personEmail || '',
            personAddress: d.personAddress || '',
            personUserId: (d as any).personUserId ?? null,
            notes: d.notes || '',
            status: (d.status as 'pending' | 'partial_return' | 'returned') || 'pending',
          },
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: r.enterpriseId,
            action: 'stock_out.create', entity: 'StockOutRecorder', entityId: r.id,
            details: `Created stock-out recorder ${r.recorderCode}`,
          },
        })
        return r
      })
      return ser(created) as StockOutRecorder
    },
    update: async (ctx: AuthContext, id: number, d: Partial<StockOutRecorder>): Promise<StockOutRecorder> => {
      const existing = await orm.stockOutRecorder.findUnique({ where: { id } })
      if (!existing) throw new Error('Not found')
      if (ctx.role !== 'super_admin' && existing.enterpriseId !== ctx.enterpriseId) throw new Error('FORBIDDEN')
      const updated = await orm.$transaction(async (tx) => {
        const r = await tx.stockOutRecorder.update({
          where: { id },
          data: {
            ...(d.personName !== undefined ? { personName: d.personName } : {}),
            ...(d.personPhone !== undefined ? { personPhone: d.personPhone } : {}),
            ...(d.personEmail !== undefined ? { personEmail: d.personEmail } : {}),
            ...(d.personAddress !== undefined ? { personAddress: d.personAddress } : {}),
            ...((d as any).personUserId !== undefined ? { personUserId: (d as any).personUserId } : {}),
            ...(d.notes !== undefined ? { notes: d.notes } : {}),
            ...(d.status !== undefined ? { status: d.status } : {}),
          },
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: r.enterpriseId,
            action: 'stock_out.update', entity: 'StockOutRecorder', entityId: r.id,
            details: `Updated stock-out recorder ${r.recorderCode}`,
          },
        })
        return r
      })
      return ser(updated) as StockOutRecorder
    },
    /** Add item: deduct stock via FIFO lots */
    addItem: async (
      ctx: AuthContext,
      recorderId: number,
      d: Partial<StockOutItem>,
    ): Promise<StockOutItem> => {
      const r = await orm.stockOutRecorder.findUnique({ where: { id: recorderId } })
      if (!r) throw new Error(`Stock-out recorder #${recorderId} not found`)
      if (ctx.role !== 'super_admin' && r.enterpriseId !== ctx.enterpriseId) throw new Error('FORBIDDEN')
      const qty = d.quantity ?? 0
      if (qty <= 0) throw new Error('Validation: quantity must be positive')
      if (!d.productId) throw new Error('Validation: productId is required')
      if (!d.warehouseId) throw new Error('Validation: warehouseId is required')
      const prod = await orm.product.findUnique({ where: { id: d.productId } })
      if (!prod) throw new Error(`Product #${d.productId} not found`)
      const wh = await orm.warehouse.findUnique({ where: { id: d.warehouseId } })
      if (!wh) throw new Error(`Warehouse #${d.warehouseId} not found`)
      if (!canAccessWarehouse(ctx, wh.enterpriseId, wh.branchId, wh.id)) throw new Error('FORBIDDEN')
      const result = await orm.$transaction(async (tx) => {
        // Check current stock
        const existing = await tx.stock.findUnique({
          where: { productId_warehouseId: { productId: d.productId!, warehouseId: d.warehouseId! } },
        })
        const currentQty = existing?.quantity ?? 0
        if (currentQty < qty) {
          throw new Error(`Insufficient stock: only ${currentQty} available for ${prod.name}, requested ${qty}`)
        }
        // FIFO deduct lots (throws if insufficient open lots)
        await deductLotsFIFO(tx, ctx, d.productId!, d.warehouseId!, qty)
        // Decrement stock
        const s = await tx.stock.update({
          where: { id: existing!.id },
          data: { quantity: { decrement: qty } },
        })
        // Create stock-out item
        const item = await tx.stockOutItem.create({
          data: {
            recorderId,
            productId: d.productId!,
            warehouseId: d.warehouseId!,
            quantity: qty,
            unit: d.unit || prod.unit,
            isReturnable: d.isReturnable ?? false,
            returnDeadline: d.returnDeadline ? new Date(d.returnDeadline as unknown as string) : null,
            notes: d.notes || '',
            conditionId: d.conditionId ?? null,
          },
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: r.enterpriseId,
            action: 'stock_out_add_item', entity: 'StockOutItem', entityId: item.id,
            details: `Stock out ${qty} ${d.unit || prod.unit} of ${prod.name} from ${wh.name} (recorder ${r.recorderCode}). Stock was ${currentQty}, now ${s.quantity}.`,
          },
        })
        return item
      })
      return ser(result) as StockOutItem
    },
    /** Remove a stock-out item: restore stock + restore lot remainingQty */
    removeItem: async (ctx: AuthContext, recorderId: number, itemId: number): Promise<void> => {
      const r = await orm.stockOutRecorder.findUnique({ where: { id: recorderId } })
      if (!r) throw new Error(`Stock-out recorder #${recorderId} not found`)
      if (ctx.role !== 'super_admin' && r.enterpriseId !== ctx.enterpriseId) throw new Error('FORBIDDEN')
      const item = await orm.stockOutItem.findUnique({ where: { id: itemId } })
      if (!item || item.recorderId !== recorderId) throw new Error(`Item #${itemId} not found in recorder #${recorderId}`)
      const prod = await orm.product.findUnique({ where: { id: item.productId } })
      await orm.$transaction(async (tx) => {
        // Restore lot remainingQty: increment the youngest open lot, or create a reversal Lot
        const openLots = await tx.lot.findMany({
          where: { productId: item.productId, warehouseId: item.warehouseId, remainingQty: { gt: 0 }, closedAt: null },
          orderBy: { receivedDate: 'desc' },
        })
        if (openLots.length > 0) {
          const lot = openLots[0]
          await tx.lot.update({
            where: { id: lot.id },
            data: {
              remainingQty: { increment: item.quantity },
              closedAt: null,  // reopen if was closed (it wasn't since we filtered)
            },
          })
        } else {
          // No open lot — create a reversal Lot with source='adjustment'
          await createLot(tx, ctx, {
            productId: item.productId,
            warehouseId: item.warehouseId,
            enterpriseId: r.enterpriseId,
            quantity: item.quantity,
            unit: item.unit,
            costPerUnit: prod?.cost ?? 0,
            source: 'adjustment',
            sourceRef: `REVERSE-OUT-${r.recorderCode}-${itemId}`,
            notes: `Reversal of stock-out item #${itemId} from recorder ${r.recorderCode}`,
          })
        }
        // Increment stock
        const s = await tx.stock.findUnique({
          where: { productId_warehouseId: { productId: item.productId, warehouseId: item.warehouseId } },
        })
        if (s) {
          await tx.stock.update({ where: { id: s.id }, data: { quantity: { increment: item.quantity } } })
        } else {
          await tx.stock.create({
            data: { productId: item.productId, warehouseId: item.warehouseId, quantity: item.quantity },
          })
        }
        await tx.stockOutItem.delete({ where: { id: itemId } })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: r.enterpriseId,
            action: 'stock_out_remove_item', entity: 'StockOutItem', entityId: itemId,
            details: `Removed stock-out item: restored ${item.quantity} ${item.unit} of ${prod?.name || `Product #${item.productId}`} (recorder ${r.recorderCode}). Stock restored, lot adjusted.`,
          },
        })
      })
    },
    remove: async (ctx: AuthContext, id: number): Promise<void> => {
      const existing = await orm.stockOutRecorder.findUnique({
        where: { id },
        include: { items: true },
      })
      if (!existing) throw new Error(`Stock-out recorder #${id} not found`)
      if (ctx.role !== 'super_admin' && existing.enterpriseId !== ctx.enterpriseId) throw new Error('FORBIDDEN')
      await orm.$transaction(async (tx) => {
        for (const item of existing.items) {
          // Restore lot (find youngest open, else create reversal lot)
          const openLots = await tx.lot.findMany({
            where: { productId: item.productId, warehouseId: item.warehouseId, remainingQty: { gt: 0 }, closedAt: null },
            orderBy: { receivedDate: 'desc' },
          })
          if (openLots.length > 0) {
            await tx.lot.update({
              where: { id: openLots[0].id },
              data: { remainingQty: { increment: item.quantity }, closedAt: null },
            })
          } else {
            await createLot(tx, ctx, {
              productId: item.productId,
              warehouseId: item.warehouseId,
              enterpriseId: existing.enterpriseId,
              quantity: item.quantity,
              unit: item.unit,
              source: 'adjustment',
              sourceRef: `REVERSE-OUT-${existing.recorderCode}-${item.id}`,
              notes: `Reversal of stock-out on recorder deletion`,
            })
          }
          // Restore stock
          const s = await tx.stock.findUnique({
            where: { productId_warehouseId: { productId: item.productId, warehouseId: item.warehouseId } },
          })
          if (s) {
            await tx.stock.update({ where: { id: s.id }, data: { quantity: { increment: item.quantity } } })
          } else {
            await tx.stock.create({
              data: { productId: item.productId, warehouseId: item.warehouseId, quantity: item.quantity },
            })
          }
          await tx.stockOutItem.delete({ where: { id: item.id } })
        }
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: existing.enterpriseId,
            action: 'stock_out_delete_recorder', entity: 'StockOutRecorder', entityId: id,
            details: `Deleted recorder ${existing.recorderCode} and restored ${existing.items.length} item(s) to stock`,
          },
        })
        await tx.stockOutRecorder.delete({ where: { id } })
      })
    },
  },

  // ── Orders ──────────────────────────────────────────────
  orders: {
    findMany: async (ctx: AuthContext, eid?: number): Promise<Order[]> => {
      const where: any = {}
      if (eid) where.enterpriseId = eid
      if (ctx.role === 'super_admin') {
        // all
      } else if (ctx.role === 'enterprise_admin') {
        where.enterpriseId = ctx.enterpriseId!
      } else if (ctx.role === 'branch_admin') {
        const whIds = await getAccessibleWarehouseIds(ctx)
        where.enterpriseId = ctx.enterpriseId!
        where.warehouseId = { in: whIds }
      } else {
        // warehouse_admin
        where.warehouseId = ctx.warehouseId!
      }
      const rows = await orm.order.findMany({ where, orderBy: { id: 'desc' } })
      return ser(rows) as Order[]
    },
    findById: async (ctx: AuthContext, id: number): Promise<Order | null> => {
      const o = await orm.order.findUnique({ where: { id }, include: { items: true } })
      if (!o) return null
      if (ctx.role === 'super_admin') return ser(o) as Order
      if (o.enterpriseId !== ctx.enterpriseId) return null
      if (ctx.role === 'branch_admin') {
        const whIds = await getAccessibleWarehouseIds(ctx)
        if (!o.warehouseId || !whIds.includes(o.warehouseId)) return null
      }
      if (ctx.role === 'warehouse_admin' && o.warehouseId !== ctx.warehouseId) return null
      return ser(o) as Order
    },
    create: async (ctx: AuthContext, d: Partial<Order>): Promise<Order> => {
      if (ctx.role === 'warehouse_admin') throw new Error('FORBIDDEN: warehouse_admin cannot create orders')
      if (ctx.role !== 'super_admin' && d.enterpriseId !== ctx.enterpriseId) throw new Error('FORBIDDEN')
      const created = await orm.$transaction(async (tx) => {
        const o = await tx.order.create({
          data: {
            enterpriseId: d.enterpriseId!,
            type: d.type as 'purchase' | 'sales',
            supplierId: d.supplierId ?? null,
            warehouseId: d.warehouseId ?? null,
            status: 'pending',
            totalAmount: d.totalAmount ?? 0,
            notes: d.notes || '',
            createdBy: ctx.userId,
          },
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: o.enterpriseId,
            action: 'order.create', entity: 'Order', entityId: o.id,
            details: `Created ${o.type} order #${o.id}`,
          },
        })
        return o
      })
      return ser(created) as Order
    },
    update: async (ctx: AuthContext, id: number, d: Partial<Order>): Promise<Order> => {
      const existing = await orm.order.findUnique({ where: { id } })
      if (!existing) throw new Error('Not found')
      if (ctx.role !== 'super_admin' && existing.enterpriseId !== ctx.enterpriseId) throw new Error('FORBIDDEN')
      const updated = await orm.$transaction(async (tx) => {
        const o = await tx.order.update({
          where: { id },
          data: {
            ...(d.type !== undefined ? { type: d.type } : {}),
            ...(d.supplierId !== undefined ? { supplierId: d.supplierId } : {}),
            ...(d.warehouseId !== undefined ? { warehouseId: d.warehouseId } : {}),
            ...(d.status !== undefined ? { status: d.status } : {}),
            ...(d.totalAmount !== undefined ? { totalAmount: d.totalAmount } : {}),
            ...(d.notes !== undefined ? { notes: d.notes } : {}),
          },
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: o.enterpriseId,
            action: 'order.update', entity: 'Order', entityId: o.id,
            details: `Updated order #${o.id} (status=${o.status})`,
          },
        })
        return o
      })
      return ser(updated) as Order
    },
    remove: async (ctx: AuthContext, id: number): Promise<void> => {
      const existing = await orm.order.findUnique({ where: { id } })
      if (!existing) throw new Error('Not found')
      if (ctx.role !== 'super_admin' && existing.enterpriseId !== ctx.enterpriseId) throw new Error('FORBIDDEN')
      await orm.$transaction(async (tx) => {
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: existing.enterpriseId,
            action: 'order.delete', entity: 'Order', entityId: id,
            details: `Deleted order #${id}`,
          },
        })
        await tx.order.delete({ where: { id } })
      })
    },
  },

  // ── Audit ───────────────────────────────────────────────
  audit: {
    findMany: async (ctx: AuthContext, limit = 100): Promise<AuditLog[]> => {
      const where: any = {}
      if (ctx.role !== 'super_admin') {
        if (!ctx.enterpriseId) return []
        where.enterpriseId = ctx.enterpriseId
      }
      const rows = await orm.auditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        include: { user: { select: { fullName: true } } },
      })
      return ser(rows.map(r => ({ ...r, userName: r.user?.fullName ?? null }))) as AuditLog[]
    },
    log: async (ctx: AuthContext, d: { action: string; entity: string; entityId?: number | null; details?: string; enterpriseId?: number | null }): Promise<AuditLog> => {
      const created = await orm.auditLog.create({
        data: {
          userId: ctx.userId,
          enterpriseId: d.enterpriseId ?? ctx.enterpriseId,
          action: d.action,
          entity: d.entity,
          entityId: d.entityId ?? null,
          details: d.details || '',
        },
      })
      return ser(created) as AuditLog
    },
  },

  // ── Features ────────────────────────────────────────────
  features: {
    findMany: async (ctx: AuthContext, eid?: number): Promise<Feature[]> => {
      const where: any = {}
      if (eid) where.enterpriseId = eid
      else if (ctx.role !== 'super_admin') {
        if (!ctx.enterpriseId) return []
        where.enterpriseId = ctx.enterpriseId
      }
      const rows = await orm.feature.findMany({ where, orderBy: { id: 'asc' } })
      return ser(rows) as Feature[]
    },
    update: async (ctx: AuthContext, enterpriseId: number, feature: string, enabled: boolean): Promise<Feature> => {
      if (ctx.role !== 'super_admin') throw new Error('FORBIDDEN: Only super_admin can toggle features')
      const result = await orm.$transaction(async (tx) => {
        const existing = await tx.feature.findUnique({
          where: { enterpriseId_feature: { enterpriseId, feature } },
        })
        let f: { id: number; enterpriseId: number; feature: string; enabled: boolean; createdAt: Date; updatedAt: Date }
        if (existing) {
          f = await tx.feature.update({ where: { id: existing.id }, data: { enabled } })
        } else {
          f = await tx.feature.create({ data: { enterpriseId, feature, enabled } })
        }
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId,
            action: 'feature.update', entity: 'Feature', entityId: f.id,
            details: `Set feature '${feature}' = ${enabled} for enterprise #${enterpriseId}`,
          },
        })
        return f
      })
      return ser(result) as Feature
    },
  },

  // ── Dashboard ───────────────────────────────────────────
  dashboard: {
    stats: async (ctx: AuthContext): Promise<DashboardStats> => {
      const eid = ctx.role === 'super_admin' ? undefined : ctx.enterpriseId ?? undefined
      const entWhere = eid ? { enterpriseId: eid } : {}
      const whIds = await getAccessibleWarehouseIds(ctx)

      const [enterprises, branches, warehouses, users, products, orders, stockRows, totalLots, openLots, stockInCount, stockOutCount] = await Promise.all([
        orm.enterprise.count(),
        orm.branch.count({ where: entWhere }),
        orm.warehouse.count({ where: entWhere }),
        orm.user.count({ where: ctx.role === 'super_admin' ? {} : { enterpriseId: ctx.enterpriseId ?? -1 } }),
        orm.product.count({ where: entWhere }),
        orm.order.findMany({ where: entWhere }),
        whIds.length ? orm.stock.findMany({ where: { warehouseId: { in: whIds } }, include: { product: true } }) : [],
        orm.lot.count({ where: entWhere }),
        orm.lot.count({ where: { ...entWhere, remainingQty: { gt: 0 }, closedAt: null } }),
        orm.stockInRecorder.count({ where: entWhere }),
        orm.stockOutRecorder.count({ where: entWhere }),
      ])

      const totalStockValue = stockRows.reduce((s, r) => s + r.quantity * (r.product?.price ?? 0), 0)
      const pendingOrderCount = orders.filter(o => o.status === 'pending').length

      const allProducts = eid ? await orm.product.findMany({ where: { enterpriseId: eid } }) : await orm.product.findMany()
      const stockByProduct = new Map<number, number>()
      for (const s of stockRows) {
        stockByProduct.set(s.productId, (stockByProduct.get(s.productId) ?? 0) + s.quantity)
      }
      const lowStockProducts = allProducts
        .filter(p => p.isActive && (stockByProduct.get(p.id) ?? 0) <= p.reorderLevel)
        .map(p => ({
          id: p.id, name: p.name, sku: p.sku, reorderLevel: p.reorderLevel,
          totalQty: stockByProduct.get(p.id) ?? 0,
        }))

      return {
        enterpriseCount: enterprises,
        branchCount: branches,
        warehouseCount: warehouses,
        userCount: users,
        productCount: products,
        orderCount: orders.length,
        pendingOrderCount,
        totalStockValue,
        lowStockProducts,
        totalLots,
        openLots,
        stockInCount,
        stockOutCount,
      }
    },
  },

  // ── Analytics (Task 1) ──────────────────────────────────
  analytics: {
    chartData: async (ctx: AuthContext): Promise<AnalyticsData> => {
      const whIds = await getAccessibleWarehouseIds(ctx)
      if (whIds.length === 0) {
        return { stockByWarehouse: [], stockByCategory: [], topProducts: [], recentActivity: [] }
      }
      const eid = ctx.role === 'super_admin' ? undefined : ctx.enterpriseId ?? undefined

      // Stock by warehouse
      const warehouses = await orm.warehouse.findMany({
        where: { id: { in: whIds } },
        include: { stock: true },
      })
      const stockByWarehouse = warehouses.map(w => ({
        name: w.name,
        value: w.stock.reduce((s, st) => s + st.quantity, 0),
      }))

      // Stock by category
      const products = eid ? await orm.product.findMany({ where: { enterpriseId: eid }, include: { stock: true, category: true } }) : await orm.product.findMany({ include: { stock: true, category: true } })
      const byCat = new Map<string, number>()
      for (const p of products) {
        // Only count stock rows in accessible warehouses
        const accessibleStock = p.stock.filter(s => whIds.includes(s.warehouseId))
        const total = accessibleStock.reduce((s, st) => s + st.quantity, 0)
        const catName = p.category?.name || 'Uncategorized'
        byCat.set(catName, (byCat.get(catName) ?? 0) + total)
      }
      const stockByCategory = Array.from(byCat.entries()).map(([name, value]) => ({ name, value }))

      // Top products by total stock quantity
      const topProducts = products
        .map(p => {
          const accessibleStock = p.stock.filter(s => whIds.includes(s.warehouseId))
          const quantity = accessibleStock.reduce((s, st) => s + st.quantity, 0)
          return { name: p.name, quantity, value: quantity * p.price }
        })
        .sort((a, b) => b.quantity - a.quantity)
        .slice(0, 5)

      // Recent activity (last 10 audit logs with userName)
      const where: any = {}
      if (ctx.role !== 'super_admin') {
        if (!ctx.enterpriseId) return { stockByWarehouse, stockByCategory, topProducts, recentActivity: [] }
        where.enterpriseId = ctx.enterpriseId
      }
      const logs = await orm.auditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: 10,
        include: { user: { select: { fullName: true } } },
      })
      const recentActivity = logs.map(l => ({
        id: l.id, action: l.action, entity: l.entity, entityId: l.entityId,
        details: l.details, createdAt: l.createdAt.toISOString(),
        userName: l.user?.fullName ?? null,
      }))

      return { stockByWarehouse, stockByCategory, topProducts, recentActivity }
    },
  },

  // ── Returns (process returns against StockOutItems) ────
  returns: {
    /**
     * List stock-out items eligible for return, split by tab.
     *  - tab='flagged'     → isReturnable=true  AND remaining > 0
     *  - tab='not_flagged' → isReturnable=false AND remaining > 0
     * Each item carries: product, recorder, returnedQty, remainingQty, returns[].
     * Items with remaining=0 are excluded (fully returned).
     */
    findReturnable: async (
      ctx: AuthContext,
      opts: { tab: 'flagged' | 'not_flagged'; warehouseId?: number },
    ): Promise<ReturnableItem[]> => {
      const whIds = await getAccessibleWarehouseIds(ctx)
      if (whIds.length === 0) return []
      const where: any = {
        warehouseId: { in: whIds },
        isReturnable: opts.tab === 'flagged',
      }
      if (opts.warehouseId) where.warehouseId = opts.warehouseId
      const rows = await orm.stockOutItem.findMany({
        where,
        include: {
          product: true,
          recorder: true,
          condition: true,
          returns: { orderBy: { id: 'desc' } },
          nonReturnables: { orderBy: { id: 'desc' } },
        },
        orderBy: { id: 'desc' },
      })
      // Compute returnedQty & nonReturnableQty; remaining = qty - returned - nonReturnable.
      // Drop items fully resolved (remaining <= 0).
      const out: ReturnableItem[] = []
      for (const it of rows) {
        const returnedQty = it.returns.reduce((s, r) => s + r.quantity, 0)
        const nonReturnableQty = (it.nonReturnables || []).reduce((s, n) => s + n.quantity, 0)
        const remainingQty = it.quantity - returnedQty - nonReturnableQty
        if (remainingQty <= 0) continue
        out.push({
          id: it.id,
          recorderId: it.recorderId,
          productId: it.productId,
          warehouseId: it.warehouseId,
          quantity: it.quantity,
          unit: it.unit,
          isReturnable: it.isReturnable,
          returnDeadline: it.returnDeadline ? it.returnDeadline.toISOString() : null,
          notes: it.notes,
          conditionId: it.conditionId ?? null,
          condition: it.condition ? { id: it.condition.id, name: it.condition.name, description: it.condition.description } : null,
          createdAt: it.createdAt.toISOString(),
          updatedAt: it.updatedAt.toISOString(),
          returnedQty,
          nonReturnableQty,
          remainingQty,
          product: {
            id: it.product.id, enterpriseId: it.product.enterpriseId, name: it.product.name,
            sku: it.product.sku, description: it.product.description, categoryId: it.product.categoryId,
            price: it.product.price, cost: it.product.cost, unit: it.product.unit,
            reorderLevel: it.product.reorderLevel, isActive: it.product.isActive,
            createdAt: it.product.createdAt.toISOString(), updatedAt: it.product.updatedAt.toISOString(),
          } as Product,
          recorder: {
            id: it.recorder.id, enterpriseId: it.recorder.enterpriseId, warehouseId: it.recorder.warehouseId,
            recorderCode: it.recorder.recorderCode, personName: it.recorder.personName,
            personPhone: it.recorder.personPhone, personEmail: it.recorder.personEmail,
            personAddress: it.recorder.personAddress, notes: it.recorder.notes, status: it.recorder.status,
            createdAt: it.recorder.createdAt.toISOString(), updatedAt: it.recorder.updatedAt.toISOString(),
          } as StockOutRecorder,
          returns: it.returns.map(r => ({
            id: r.id, stockOutItemId: r.stockOutItemId, returnRecorderId: r.returnRecorderId,
            quantity: r.quantity, unit: r.unit, notes: r.notes,
            returnedAt: r.returnedAt.toISOString(), createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(),
          })) as ReturnRecord[],
          nonReturnables: (it.nonReturnables || []).map(n => ({
            id: n.id, stockOutItemId: n.stockOutItemId, nonReturnableRecorderId: n.nonReturnableRecorderId,
            quantity: n.quantity, unit: n.unit, reason: n.reason, reasonDetail: n.reasonDetail, notes: n.notes,
            decidedAt: n.decidedAt.toISOString(), createdAt: n.createdAt.toISOString(), updatedAt: n.updatedAt.toISOString(),
          })) as NonReturnable[],
        })
      }
      return out
    },

    /** Find one stock-out item by id, with product + recorder + returns[] (for source-record dialog). */
    findItemById: async (ctx: AuthContext, stockOutItemId: number): Promise<ReturnableItem | null> => {
      const it = await orm.stockOutItem.findUnique({
        where: { id: stockOutItemId },
        include: {
          product: true,
          recorder: { include: { items: { include: { product: true, condition: true } } } },
          condition: true,
          returns: { orderBy: { id: 'desc' } },
          nonReturnables: { orderBy: { id: 'desc' } },
        },
      })
      if (!it) return null
      if (ctx.role !== 'super_admin' && it.recorder.enterpriseId !== ctx.enterpriseId) return null
      const returnedQty = it.returns.reduce((s, r) => s + r.quantity, 0)
      const nonReturnableQty = (it.nonReturnables || []).reduce((s, n) => s + n.quantity, 0)
      return {
        id: it.id, recorderId: it.recorderId, productId: it.productId, warehouseId: it.warehouseId,
        quantity: it.quantity, unit: it.unit, isReturnable: it.isReturnable,
        returnDeadline: it.returnDeadline ? it.returnDeadline.toISOString() : null,
        notes: it.notes,
        conditionId: it.conditionId ?? null,
        condition: it.condition ? { id: it.condition.id, name: it.condition.name, description: it.condition.description } : null,
        createdAt: it.createdAt.toISOString(), updatedAt: it.updatedAt.toISOString(),
        returnedQty, nonReturnableQty, remainingQty: it.quantity - returnedQty - nonReturnableQty,
        product: {
          id: it.product.id, enterpriseId: it.product.enterpriseId, name: it.product.name,
          sku: it.product.sku, description: it.product.description, categoryId: it.product.categoryId,
          price: it.product.price, cost: it.product.cost, unit: it.product.unit,
          reorderLevel: it.product.reorderLevel, isActive: it.product.isActive,
          createdAt: it.product.createdAt.toISOString(), updatedAt: it.product.updatedAt.toISOString(),
        } as Product,
        recorder: {
          id: it.recorder.id, enterpriseId: it.recorder.enterpriseId, warehouseId: it.recorder.warehouseId,
          recorderCode: it.recorder.recorderCode, personName: it.recorder.personName,
          personPhone: it.recorder.personPhone, personEmail: it.recorder.personEmail,
          personAddress: it.recorder.personAddress, notes: it.recorder.notes, status: it.recorder.status,
          createdAt: it.recorder.createdAt.toISOString(), updatedAt: it.recorder.updatedAt.toISOString(),
          items: (it.recorder as any).items ? (it.recorder as any).items.map((si: any) => ({
            id: si.id, recorderId: si.recorderId, productId: si.productId, warehouseId: si.warehouseId,
            quantity: si.quantity, unit: si.unit, isReturnable: si.isReturnable,
            returnDeadline: si.returnDeadline ? si.returnDeadline.toISOString() : null, notes: si.notes,
            conditionId: si.conditionId ?? null,
            condition: si.condition ? { id: si.condition.id, name: si.condition.name, description: si.condition.description } : null,
            createdAt: si.createdAt.toISOString(), updatedAt: si.updatedAt.toISOString(),
            product: si.product ? { id: si.product.id, name: si.product.name, sku: si.product.sku, unit: si.product.unit } as any : undefined,
          })) : [],
        } as StockOutRecorder,
        returns: it.returns.map(r => ({
          id: r.id, stockOutItemId: r.stockOutItemId, returnRecorderId: r.returnRecorderId,
          quantity: r.quantity, unit: r.unit, notes: r.notes,
          returnedAt: r.returnedAt.toISOString(), createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(),
        })) as ReturnRecord[],
        nonReturnables: (it.nonReturnables || []).map(n => ({
          id: n.id, stockOutItemId: n.stockOutItemId, nonReturnableRecorderId: n.nonReturnableRecorderId,
          quantity: n.quantity, unit: n.unit, reason: n.reason, reasonDetail: n.reasonDetail, notes: n.notes,
          decidedAt: n.decidedAt.toISOString(), createdAt: n.createdAt.toISOString(), updatedAt: n.updatedAt.toISOString(),
        })) as NonReturnable[],
      }
    },

    /**
     * Process a single return: create a Return record, increment stock (via Lot source='adjustment'),
     * and update the StockOutRecorder status ('partial_return' if any item still has remaining > 0,
     * 'returned' if ALL items are now fully returned).
     */
    processReturn: async (
      ctx: AuthContext,
      d: { stockOutItemId: number; quantity: number; notes?: string; returnRecorderId?: number },
    ): Promise<ReturnRecord> => {
      if (!d.stockOutItemId) throw new Error('Validation: stockOutItemId is required')
      if (!d.quantity || d.quantity <= 0) throw new Error('Validation: quantity must be positive')
      const it = await orm.stockOutItem.findUnique({
        where: { id: d.stockOutItemId },
        include: { recorder: true, product: true, returns: true, nonReturnables: true },
      })
      if (!it) throw new Error('StockOutItem not found')
      if (ctx.role !== 'super_admin' && it.recorder.enterpriseId !== ctx.enterpriseId) throw new Error('FORBIDDEN')
      const returnedQty = it.returns.reduce((s, r) => s + r.quantity, 0)
      const nonReturnableQty = (it.nonReturnables || []).reduce((s, n) => s + n.quantity, 0)
      const remaining = it.quantity - returnedQty - nonReturnableQty
      if (remaining <= 0) throw new Error('Validation: this item is fully resolved (returned + non-returnable)')
      if (d.quantity > remaining) throw new Error(`Validation: only ${remaining} remaining to return`)

      const result = await orm.$transaction(async (tx) => {
        // Create the Return record (optionally linked to a ReturnRecorder for group returns)
        const ret = await tx.return.create({
          data: {
            stockOutItemId: d.stockOutItemId,
            returnRecorderId: d.returnRecorderId ?? null,
            quantity: d.quantity,
            unit: it.unit,
            notes: d.notes || '',
          },
        })
        // Increment stock (this is a stock-in via return path)
        const existing = await tx.stock.findUnique({
          where: { productId_warehouseId: { productId: it.productId, warehouseId: it.warehouseId } },
        })
        if (existing) {
          await tx.stock.update({ where: { id: existing.id }, data: { quantity: { increment: d.quantity } } })
        } else {
          await tx.stock.create({ data: { productId: it.productId, warehouseId: it.warehouseId, quantity: d.quantity } })
        }
        // Create a Lot with source='adjustment' to record the return as a stock-in batch
        await createLot(tx, ctx, {
          productId: it.productId,
          warehouseId: it.warehouseId,
          enterpriseId: it.recorder.enterpriseId,
          quantity: d.quantity,
          unit: it.unit,
          costPerUnit: it.product.cost,
          supplierName: it.recorder.personName || null,
          source: 'adjustment',
          sourceRef: `RETURN-${it.recorder.recorderCode}-${it.id}-${ret.id}`,
          notes: `Return of stock-out item #${it.id} from recorder ${it.recorder.recorderCode}${d.notes ? ` — ${d.notes}` : ''}`,
          conditionId: it.conditionId ?? null,
        })
        // Update StockOutRecorder status: 'returned' if all items fully returned, else 'partial_return'
        // Use select (not include) to avoid materializing full Return relation objects
        const allItems = await tx.stockOutItem.findMany({
          where: { recorderId: it.recorderId },
          select: { id: true, quantity: true, returns: { select: { quantity: true } } },
        })
        const allReturned = allItems.every(i => {
          const rq = i.returns.reduce((s, r) => s + r.quantity, 0)
          return rq >= i.quantity
        })
        const anyReturned = allItems.some(i => {
          const rq = i.returns.reduce((s, r) => s + r.quantity, 0)
          return rq > 0
        })
        const newStatus = allReturned ? 'returned' : (anyReturned ? 'partial_return' : 'pending')
        await tx.stockOutRecorder.update({
          where: { id: it.recorderId },
          data: { status: newStatus },
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: it.recorder.enterpriseId,
            action: 'return.process', entity: 'Return', entityId: ret.id,
            details: `Returned ${d.quantity} ${it.unit} of ${it.product.name} (stock-out item #${it.id}, recorder ${it.recorder.recorderCode}). Stock increased, lot created. Recorder status: ${newStatus}.`,
          },
        })
        return ret
      })
      return {
        id: result.id, stockOutItemId: result.stockOutItemId, returnRecorderId: result.returnRecorderId,
        quantity: result.quantity, unit: result.unit, notes: result.notes,
        returnedAt: result.returnedAt.toISOString(), createdAt: result.createdAt.toISOString(), updatedAt: result.updatedAt.toISOString(),
      } as ReturnRecord
    },

    /**
     * Process a group return: creates a NEW ReturnRecorder record (with person info — mirrors
     * the StockInRecorder flow), then processes each stock-out item return linked to it.
     * Stops on first error (e.g. insufficient remaining). The ReturnRecorder persists even if
     * some items fail, so the user has a first-class record of the group return attempt.
     */
    processGroupReturn: async (
      ctx: AuthContext,
      opts: {
        personName: string
        personPhone?: string
        personEmail?: string
        personAddress?: string
        notes?: string
        items: { stockOutItemId: number; quantity: number; notes?: string }[]
      },
    ): Promise<{ recorder: ReturnRecorder; processed: number; lastError: string | null }> => {
      if (!Array.isArray(opts.items) || opts.items.length === 0) throw new Error('Validation: no items to return')
      // Derive enterpriseId from the first item's recorder (works for super_admin too)
      const firstItem = await orm.stockOutItem.findUnique({
        where: { id: opts.items[0].stockOutItemId },
        include: { recorder: true },
      })
      if (!firstItem) throw new Error('StockOutItem not found')
      const enterpriseId = firstItem.recorder.enterpriseId
      // 1. Create the ReturnRecorder record (RET-YYYY-NNNN)
      const recorder = await orm.$transaction(async (tx) => {
        const year = new Date().getFullYear()
        const fullPrefix = `RET-${year}-`
        const count = await tx.returnRecorder.count({ where: { recorderCode: { startsWith: fullPrefix } } })
        const recorderCode = `${fullPrefix}${String(count + 1).padStart(4, '0')}`
        return tx.returnRecorder.create({
          data: {
            enterpriseId,
            recorderCode,
            personUserId: (opts as any).personUserId ?? null,
            personName: opts.personName || '',
            personPhone: opts.personPhone || '',
            personEmail: opts.personEmail || '',
            personAddress: opts.personAddress || '',
            notes: opts.notes || '',
            status: 'completed',
            itemCount: 0,
            totalQty: 0,
          },
        })
      })
      // 2. Process each return, linking to the new ReturnRecorder
      const processed: ReturnRecord[] = []
      let lastError: string | null = null
      for (const it of opts.items) {
        try {
          const r = await db.returns.processReturn(ctx, { ...it, returnRecorderId: recorder.id })
          processed.push(r)
        } catch (e: any) {
          lastError = e.message || String(e)
          break
        }
      }
      // 3. Update the recorder with final counts + status
      const updated = await orm.returnRecorder.update({
        where: { id: recorder.id },
        data: {
          itemCount: processed.length,
          totalQty: processed.reduce((s, r) => s + r.quantity, 0),
          status: processed.length === opts.items.length ? 'completed' : (processed.length > 0 ? 'partial' : 'failed'),
        },
      })
      await orm.auditLog.create({
        data: {
          userId: ctx.userId, enterpriseId,
          action: 'return.group', entity: 'ReturnRecorder', entityId: recorder.id,
          details: `Created group return ${recorder.recorderCode} for ${opts.personName || '(no person)'}: ${processed.length}/${opts.items.length} item(s) processed, total qty ${processed.reduce((s, r) => s + r.quantity, 0)}${lastError ? `. Stopped: ${lastError}` : ''}`,
        },
      })
      return {
        recorder: {
          id: updated.id, enterpriseId: updated.enterpriseId, recorderCode: updated.recorderCode,
          personName: updated.personName, personPhone: updated.personPhone, personEmail: updated.personEmail,
          personAddress: updated.personAddress, notes: updated.notes, status: updated.status,
          itemCount: updated.itemCount, totalQty: updated.totalQty,
          createdAt: updated.createdAt.toISOString(), updatedAt: updated.updatedAt.toISOString(),
        } as ReturnRecorder,
        processed: processed.length,
        lastError,
      }
    },

    /** List all ReturnRecorder records for the user's accessible enterprise (newest first). */
    findRecorders: async (ctx: AuthContext): Promise<ReturnRecorder[]> => {
      const where: any = {}
      if (ctx.role !== 'super_admin' && ctx.enterpriseId) where.enterpriseId = ctx.enterpriseId
      const rows = await orm.returnRecorder.findMany({
        where,
        include: { returns: { include: { stockOutItem: { include: { product: true, condition: true } } } }, personUser: { select: { id: true, username: true, fullName: true, role: true } } },
        orderBy: { id: 'desc' },
      })
      return rows.map(r => ({
        id: r.id, enterpriseId: r.enterpriseId, recorderCode: r.recorderCode,
        personName: r.personName, personPhone: r.personPhone, personEmail: r.personEmail,
        personAddress: r.personAddress, personUserId: (r as any).personUserId ?? null, personUser: (r as any).personUser ?? null,
        notes: r.notes, status: r.status,
        itemCount: r.itemCount, totalQty: r.totalQty,
        createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(),
        returns: r.returns.map(rt => ({
          id: rt.id, stockOutItemId: rt.stockOutItemId, returnRecorderId: rt.returnRecorderId,
          quantity: rt.quantity, unit: rt.unit, notes: rt.notes,
          returnedAt: rt.returnedAt.toISOString(), createdAt: rt.createdAt.toISOString(), updatedAt: rt.updatedAt.toISOString(),
          stockOutItem: rt.stockOutItem ? {
            id: rt.stockOutItem.id, recorderId: rt.stockOutItem.recorderId, productId: rt.stockOutItem.productId,
            warehouseId: rt.stockOutItem.warehouseId, quantity: rt.stockOutItem.quantity, unit: rt.stockOutItem.unit,
            isReturnable: rt.stockOutItem.isReturnable,
            returnDeadline: rt.stockOutItem.returnDeadline ? rt.stockOutItem.returnDeadline.toISOString() : null,
            notes: rt.stockOutItem.notes,
            conditionId: rt.stockOutItem.conditionId ?? null,
            condition: (rt.stockOutItem as any).condition ? { id: (rt.stockOutItem as any).condition.id, name: (rt.stockOutItem as any).condition.name, description: (rt.stockOutItem as any).condition.description } : null,
            createdAt: rt.stockOutItem.createdAt.toISOString(), updatedAt: rt.stockOutItem.updatedAt.toISOString(),
            product: rt.stockOutItem.product ? {
              id: rt.stockOutItem.product.id, name: rt.stockOutItem.product.name, sku: rt.stockOutItem.product.sku, unit: rt.stockOutItem.product.unit,
            } as any : undefined,
          } as any : undefined,
        })),
      })) as ReturnRecorder[]
    },
  },

  // ── Non-Returnables (mark "should-be-returned" items as non-returnable, with a reason).
  //    Mirrors the Returns domain exactly so the UX is parallel. The Non-Returnable decision
  //    does NOT restock inventory — it just records that N units of a flagged stock-out item
  //    cannot be returned, with a reason chosen from NON_RETURNABLE_REASONS.
  //    The data source for the "items to mark" list is db.returns.findReturnable(tab='flagged')
  //    — that function already returns nonReturnableQty + remainingQty for each flagged item.
  nonReturnables: {
    /**
     * Process a single "mark as non-returnable" decision:
     *  - validates that the stock-out item exists, is in the user's enterprise, and has enough remaining
     *  - creates a NonReturnable record (no stock change)
     *  - optionally links to a NonReturnableRecorder for group decisions
     */
    processNonReturnable: async (
      ctx: AuthContext,
      d: {
        stockOutItemId: number
        quantity: number
        reason: string
        reasonDetail?: string
        notes?: string
        nonReturnableRecorderId?: number
      },
    ): Promise<NonReturnable> => {
      if (!d.stockOutItemId) throw new Error('Validation: stockOutItemId is required')
      if (!d.quantity || d.quantity <= 0) throw new Error('Validation: quantity must be positive')
      if (!d.reason) throw new Error('Validation: reason is required')
      const it = await orm.stockOutItem.findUnique({
        where: { id: d.stockOutItemId },
        include: { recorder: true, product: true, returns: true, nonReturnables: true },
      })
      if (!it) throw new Error('StockOutItem not found')
      if (ctx.role !== 'super_admin' && it.recorder.enterpriseId !== ctx.enterpriseId) throw new Error('FORBIDDEN')
      const returnedQty = it.returns.reduce((s, r) => s + r.quantity, 0)
      const nonReturnableQty = (it.nonReturnables || []).reduce((s, n) => s + n.quantity, 0)
      const remaining = it.quantity - returnedQty - nonReturnableQty
      if (remaining <= 0) throw new Error('Validation: this item is fully resolved (returned + non-returnable)')
      if (d.quantity > remaining) throw new Error(`Validation: only ${remaining} remaining to mark non-returnable`)

      const result = await orm.$transaction(async (tx) => {
        const nr = await tx.nonReturnable.create({
          data: {
            stockOutItemId: d.stockOutItemId,
            nonReturnableRecorderId: d.nonReturnableRecorderId ?? null,
            quantity: d.quantity,
            unit: it.unit,
            reason: d.reason,
            reasonDetail: d.reasonDetail || '',
            notes: d.notes || '',
          },
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: it.recorder.enterpriseId,
            action: 'non_returnable.process', entity: 'NonReturnable', entityId: nr.id,
            details: `Marked ${d.quantity} ${it.unit} of ${it.product.name} (stock-out item #${it.id}, recorder ${it.recorder.recorderCode}) as non-returnable. Reason: ${d.reason}${d.reasonDetail ? ` — ${d.reasonDetail}` : ''}.${d.notes ? ` Notes: ${d.notes}.` : ''}`,
          },
        })
        return nr
      })
      return {
        id: result.id, stockOutItemId: result.stockOutItemId, nonReturnableRecorderId: result.nonReturnableRecorderId,
        quantity: result.quantity, unit: result.unit, reason: result.reason, reasonDetail: result.reasonDetail, notes: result.notes,
        decidedAt: result.decidedAt.toISOString(), createdAt: result.createdAt.toISOString(), updatedAt: result.updatedAt.toISOString(),
      } as NonReturnable
    },

    /**
     * Process a group "mark as non-returnable" decision: creates a NEW NonReturnableRecorder
     * record (NR-YYYY-NNNN) — mirrors processGroupReturn — then processes each stock-out item
     * linked to it. Stops on first error. The recorder persists even if some items fail.
     */
    processGroupNonReturnable: async (
      ctx: AuthContext,
      opts: {
        personName: string
        personPhone?: string
        personEmail?: string
        personAddress?: string
        notes?: string
        items: { stockOutItemId: number; quantity: number; reason: string; reasonDetail?: string; notes?: string }[]
      },
    ): Promise<{ recorder: NonReturnableRecorder; processed: number; lastError: string | null }> => {
      if (!Array.isArray(opts.items) || opts.items.length === 0) throw new Error('Validation: no items to mark')
      const firstItem = await orm.stockOutItem.findUnique({
        where: { id: opts.items[0].stockOutItemId },
        include: { recorder: true },
      })
      if (!firstItem) throw new Error('StockOutItem not found')
      const enterpriseId = firstItem.recorder.enterpriseId
      // 1. Create the NonReturnableRecorder record (NR-YYYY-NNNN)
      const recorder = await orm.$transaction(async (tx) => {
        const year = new Date().getFullYear()
        const fullPrefix = `NR-${year}-`
        const count = await tx.nonReturnableRecorder.count({ where: { recorderCode: { startsWith: fullPrefix } } })
        const recorderCode = `${fullPrefix}${String(count + 1).padStart(4, '0')}`
        return tx.nonReturnableRecorder.create({
          data: {
            enterpriseId,
            recorderCode,
            personUserId: (opts as any).personUserId ?? null,
            personName: opts.personName || '',
            personPhone: opts.personPhone || '',
            personEmail: opts.personEmail || '',
            personAddress: opts.personAddress || '',
            notes: opts.notes || '',
            status: 'completed',
            itemCount: 0,
            totalQty: 0,
          },
        })
      })
      // 2. Process each decision, linking to the new recorder
      const processed: NonReturnable[] = []
      let lastError: string | null = null
      for (const it of opts.items) {
        try {
          const r = await db.nonReturnables.processNonReturnable(ctx, { ...it, nonReturnableRecorderId: recorder.id })
          processed.push(r)
        } catch (e: any) {
          lastError = e.message || String(e)
          break
        }
      }
      // 3. Update the recorder with final counts + status
      const updated = await orm.nonReturnableRecorder.update({
        where: { id: recorder.id },
        data: {
          itemCount: processed.length,
          totalQty: processed.reduce((s, r) => s + r.quantity, 0),
          status: processed.length === opts.items.length ? 'completed' : (processed.length > 0 ? 'partial' : 'failed'),
        },
      })
      await orm.auditLog.create({
        data: {
          userId: ctx.userId, enterpriseId,
          action: 'non_returnable.group', entity: 'NonReturnableRecorder', entityId: recorder.id,
          details: `Created group non-returnable decision ${recorder.recorderCode} for ${opts.personName || '(no person)'}: ${processed.length}/${opts.items.length} item(s) processed, total qty ${processed.reduce((s, r) => s + r.quantity, 0)}${lastError ? `. Stopped: ${lastError}` : ''}`,
        },
      })
      return {
        recorder: {
          id: updated.id, enterpriseId: updated.enterpriseId, recorderCode: updated.recorderCode,
          personName: updated.personName, personPhone: updated.personPhone, personEmail: updated.personEmail,
          personAddress: updated.personAddress, notes: updated.notes, status: updated.status,
          itemCount: updated.itemCount, totalQty: updated.totalQty,
          createdAt: updated.createdAt.toISOString(), updatedAt: updated.updatedAt.toISOString(),
        } as NonReturnableRecorder,
        processed: processed.length,
        lastError,
      }
    },

    /** List all NonReturnableRecorder records for the user's accessible enterprise (newest first). */
    findRecorders: async (ctx: AuthContext): Promise<NonReturnableRecorder[]> => {
      const where: any = {}
      if (ctx.role !== 'super_admin' && ctx.enterpriseId) where.enterpriseId = ctx.enterpriseId
      const rows = await orm.nonReturnableRecorder.findMany({
        where,
        include: { nonReturnables: { include: { stockOutItem: { include: { product: true, condition: true } } } }, personUser: { select: { id: true, username: true, fullName: true, role: true } } },
        orderBy: { id: 'desc' },
      })
      return rows.map(r => ({
        id: r.id, enterpriseId: r.enterpriseId, recorderCode: r.recorderCode,
        personName: r.personName, personPhone: r.personPhone, personEmail: r.personEmail,
        personAddress: r.personAddress, personUserId: (r as any).personUserId ?? null, personUser: (r as any).personUser ?? null,
        notes: r.notes, status: r.status,
        itemCount: r.itemCount, totalQty: r.totalQty,
        createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(),
        nonReturnables: r.nonReturnables.map(nr => ({
          id: nr.id, stockOutItemId: nr.stockOutItemId, nonReturnableRecorderId: nr.nonReturnableRecorderId,
          quantity: nr.quantity, unit: nr.unit, reason: nr.reason, reasonDetail: nr.reasonDetail, notes: nr.notes,
          decidedAt: nr.decidedAt.toISOString(), createdAt: nr.createdAt.toISOString(), updatedAt: nr.updatedAt.toISOString(),
          stockOutItem: nr.stockOutItem ? {
            id: nr.stockOutItem.id, productId: nr.stockOutItem.productId, warehouseId: nr.stockOutItem.warehouseId,
            quantity: nr.stockOutItem.quantity, unit: nr.stockOutItem.unit,
            conditionId: nr.stockOutItem.conditionId ?? null,
            condition: (nr.stockOutItem as any).condition ? { id: (nr.stockOutItem as any).condition.id, name: (nr.stockOutItem as any).condition.name, description: (nr.stockOutItem as any).condition.description } : null,
            product: nr.stockOutItem.product ? {
              id: nr.stockOutItem.product.id, name: nr.stockOutItem.product.name, sku: nr.stockOutItem.product.sku, unit: nr.stockOutItem.product.unit,
            } as any : undefined,
          } as any : undefined,
        })),
      })) as NonReturnableRecorder[]
    },
  },

  // ── Customers ───────────────────────────────────────────
  customers: {
    findMany: async (ctx: AuthContext, eid?: number, includeInactive = true): Promise<Customer[]> => {
      const where: any = enterpriseScopedWhere(ctx, eid)
      if (!includeInactive) where.isActive = true
      const rows = await orm.customer.findMany({
        where,
        orderBy: { name: 'asc' },
      })
      if (rows.length === 0) return []
      const ids = rows.map(r => r.id)
      // Aggregates: sales count / spent / outstanding debt per customer
      const agg = await orm.sale.groupBy({
        by: ['customerId'],
        where: { customerId: { in: ids }, status: { not: 'voided' } },
        _count: { id: true },
        _sum: { total: true, balanceDue: true },
      })
      const lastRows = await dbAll<{ customerId: number; lastAt: number }>(
        `SELECT customerId, MAX(createdAt) AS lastAt FROM Sale WHERE status != 'voided' AND customerId IN (${ids.map(() => '?').join(', ')}) GROUP BY customerId`,
        ids,
      )
      const lastMap = new Map(lastRows.map(r => [Number(r.customerId), Number(r.lastAt)]))
      const aggMap = new Map(agg.map(a => [Number(a.customerId), a as unknown as { _count?: { id?: number }; _sum?: { total?: number; balanceDue?: number } }]))
      return ser(rows.map(r => {
        const a = aggMap.get(r.id)
        const lastAt = lastMap.get(r.id)
        return {
          ...(r as unknown as Customer),
          saleCount: Number(a?._count?.id ?? 0),
          totalSpent: round2(Number(a?._sum?.total ?? 0)),
          debt: round2(Number(a?._sum?.balanceDue ?? 0)),
          lastSaleAt: lastAt ? new Date(lastAt).toISOString() : null,
        }
      })) as Customer[]
    },
    findById: async (ctx: AuthContext, id: number): Promise<Customer | null> => {
      const r = await orm.customer.findUnique({ where: { id } })
      if (!r) return null
      if (!canAccessEnterprise(ctx, r.enterpriseId)) return null
      const agg = await orm.sale.groupBy({
        by: ['customerId'],
        where: { customerId: id, status: { not: 'voided' } },
        _count: { id: true },
        _sum: { total: true, balanceDue: true },
      })
      return ser({
        ...(r as unknown as Customer),
        saleCount: Number((agg[0] as unknown as { _count?: { id?: number } })?._count?.id ?? 0),
        totalSpent: round2(Number((agg[0] as unknown as { _sum?: { total?: number } })?._sum?.total ?? 0)),
        debt: round2(Number((agg[0] as unknown as { _sum?: { balanceDue?: number } })?._sum?.balanceDue ?? 0)),
      }) as Customer
    },
    create: async (ctx: AuthContext, d: Partial<Customer>): Promise<Customer> => {
      const eid = d.enterpriseId ?? ctx.enterpriseId
      if (!eid) throw new Error('Validation: enterpriseId is required')
      if (ctx.role !== 'super_admin' && eid !== ctx.enterpriseId) throw new Error('FORBIDDEN')
      if (!d.name?.trim()) throw new Error('Validation: name is required')
      const r = await orm.customer.create({
        data: {
          enterpriseId: eid,
          name: d.name.trim(),
          phone: d.phone || '',
          email: d.email || '',
          address: d.address || '',
          notes: d.notes || '',
          isActive: d.isActive ?? true,
        },
      })
      await orm.auditLog.create({
        data: {
          userId: ctx.userId, enterpriseId: eid,
          action: 'customer.create', entity: 'Customer', entityId: r.id,
          details: `Created customer "${r.name}"`,
        },
      })
      return ser({ ...(r as unknown as Customer), saleCount: 0, totalSpent: 0, debt: 0 }) as Customer
    },
    update: async (ctx: AuthContext, id: number, d: Partial<Customer>): Promise<Customer> => {
      const existing = await orm.customer.findUnique({ where: { id } })
      if (!existing) throw new Error('Not found')
      if (!canAccessEnterprise(ctx, existing.enterpriseId)) throw new Error('FORBIDDEN')
      const r = await orm.customer.update({
        where: { id },
        data: {
          ...(d.name !== undefined && d.name !== '' ? { name: d.name } : {}),
          ...(d.phone !== undefined ? { phone: d.phone } : {}),
          ...(d.email !== undefined ? { email: d.email } : {}),
          ...(d.address !== undefined ? { address: d.address } : {}),
          ...(d.notes !== undefined ? { notes: d.notes } : {}),
          ...(d.isActive !== undefined ? { isActive: d.isActive } : {}),
        },
      })
      await orm.auditLog.create({
        data: {
          userId: ctx.userId, enterpriseId: existing.enterpriseId,
          action: 'customer.update', entity: 'Customer', entityId: id,
          details: `Updated customer "${existing.name}"`,
        },
      })
      return ser(r) as Customer
    },
    remove: async (ctx: AuthContext, id: number): Promise<void> => {
      const existing = await orm.customer.findUnique({ where: { id } })
      if (!existing) throw new Error('Not found')
      if (!canAccessEnterprise(ctx, existing.enterpriseId)) throw new Error('FORBIDDEN')
      const saleCount = await orm.sale.count({ where: { customerId: id } })
      if (saleCount > 0) {
        throw new Error(`Validation: customer "${existing.name}" has ${saleCount} sale(s) on record — deactivate instead of deleting`)
      }
      await orm.customer.delete({ where: { id } })
      await orm.auditLog.create({
        data: {
          userId: ctx.userId, enterpriseId: existing.enterpriseId,
          action: 'customer.delete', entity: 'Customer', entityId: id,
          details: `Deleted customer "${existing.name}"`,
        },
      })
    },
  },

  // ── Expenses (operating costs — migration 005) ──────────
  expenses: {
    /** List expenses, newest business date first. Scoping mirrors customers
     *  (super_admin sees all, everyone else is locked to their enterprise)
     *  plus the sales-style warehouse restriction for branch/warehouse
     *  admins: they see expenses tied to their accessible warehouses and
     *  enterprise-wide (warehouseId NULL) entries. */
    findMany: async (
      ctx: AuthContext,
      filters?: { from?: unknown; to?: unknown; category?: string; search?: string; limit?: number },
    ): Promise<Expense[]> => {
      const where: any = {}
      const fromMs = parseDateMs(filters?.from)
      const toMs = parseDateMs(filters?.to)
      if (fromMs !== null || toMs !== null) {
        where.spentAt = {
          ...(fromMs !== null ? { gte: fromMs } : {}),
          ...(toMs !== null ? { lte: toMs } : {}),
        }
      }
      if (filters?.category) where.category = filters.category
      if (filters?.search) {
        where.OR = [
          { description: { containsInsensitive: filters.search } },
          { category: { containsInsensitive: filters.search } },
        ]
      }
      if (ctx.role !== 'super_admin') {
        if (!ctx.enterpriseId) return []
        const scope: any = { enterpriseId: ctx.enterpriseId }
        if (ctx.role !== 'enterprise_admin') {
          const whIds = await getAccessibleWarehouseIds(ctx)
          if (whIds.length === 0) return []
          // Warehouse-scoped roles: their warehouses + enterprise-wide rows
          scope.OR = [{ warehouseId: { in: whIds } }, { warehouseId: null }]
        }
        where.AND = [scope]
      }
      const rows = await orm.expense.findMany({
        where,
        orderBy: [{ spentAt: 'desc' }, { id: 'desc' }],
        take: filters?.limit ?? 500,
      })
      return ser(rows) as Expense[]
    },
    findById: async (ctx: AuthContext, id: number): Promise<Expense | null> => {
      const r = await orm.expense.findUnique({ where: { id } })
      if (!r) return null
      if (!canAccessEnterprise(ctx, r.enterpriseId)) return null
      if (ctx.role !== 'super_admin' && ctx.role !== 'enterprise_admin' && r.warehouseId !== null) {
        const whIds = await getAccessibleWarehouseIds(ctx)
        if (!whIds.includes(r.warehouseId)) return null
      }
      return ser(r) as Expense
    },
    create: async (ctx: AuthContext, d: Partial<Expense>): Promise<Expense> => {
      const eid = d.enterpriseId ?? ctx.enterpriseId
      if (!eid) throw new Error('Validation: enterpriseId is required')
      if (ctx.role !== 'super_admin' && eid !== ctx.enterpriseId) throw new Error('FORBIDDEN')
      const amount = Number(d.amount)
      if (!Number.isFinite(amount) || amount <= 0) throw new Error('Validation: amount must be a positive number')
      const category = d.category === undefined || d.category === null || d.category === ''
        ? 'other'
        : String(d.category)
      if (!(EXPENSE_CATEGORIES as readonly string[]).includes(category)) {
        throw new Error(`Validation: unknown expense category "${category}" (expected one of: ${EXPENSE_CATEGORIES.join(', ')})`)
      }
      let warehouseId: number | null = null
      if (d.warehouseId !== undefined && d.warehouseId !== null) {
        const wh = await orm.warehouse.findUnique({ where: { id: d.warehouseId } })
        if (!wh) throw new Error(`Validation: warehouse #${d.warehouseId} not found`)
        if (wh.enterpriseId !== eid) throw new Error('Validation: warehouse belongs to a different enterprise')
        if (!canAccessWarehouse(ctx, wh.enterpriseId, wh.branchId, wh.id)) throw new Error('FORBIDDEN')
        warehouseId = wh.id
      } else if (ctx.warehouseId) {
        // Warehouse-scoped creators default the entry to their own warehouse.
        warehouseId = ctx.warehouseId
      }
      const spentAt = parseDateMs(d.spentAt) ?? Date.now()
      const r = await orm.expense.create({
        data: {
          enterpriseId: eid,
          warehouseId,
          category,
          description: d.description || '',
          amount: round2(amount),
          spentAt,
          createdById: ctx.userId || null,
        },
      })
      await orm.auditLog.create({
        data: {
          userId: ctx.userId, enterpriseId: eid,
          action: 'expense.create', entity: 'Expense', entityId: r.id,
          details: `Recorded ${category} expense of ${round2(amount)} — ${d.description || 'no description'}`,
        },
      })
      return ser(r) as Expense
    },
    update: async (ctx: AuthContext, id: number, d: Partial<Expense>): Promise<Expense> => {
      const existing = await orm.expense.findUnique({ where: { id } })
      if (!existing) throw new Error('Not found')
      if (!canAccessEnterprise(ctx, existing.enterpriseId)) throw new Error('FORBIDDEN')
      if (ctx.role !== 'super_admin' && ctx.role !== 'enterprise_admin' && existing.warehouseId !== null) {
        const whIds = await getAccessibleWarehouseIds(ctx)
        if (!whIds.includes(existing.warehouseId)) throw new Error('Not found')
      }
      const data: Record<string, unknown> = {}
      if (d.category !== undefined) {
        const category = String(d.category)
        if (!(EXPENSE_CATEGORIES as readonly string[]).includes(category)) {
          throw new Error(`Validation: unknown expense category "${category}" (expected one of: ${EXPENSE_CATEGORIES.join(', ')})`)
        }
        data.category = category
      }
      if (d.description !== undefined) data.description = String(d.description)
      if (d.amount !== undefined) {
        const amount = Number(d.amount)
        if (!Number.isFinite(amount) || amount <= 0) throw new Error('Validation: amount must be a positive number')
        data.amount = round2(amount)
      }
      if (d.spentAt !== undefined) {
        const spentAt = parseDateMs(d.spentAt)
        if (spentAt === null) throw new Error('Validation: spentAt must be a valid date')
        data.spentAt = spentAt
      }
      if (d.warehouseId !== undefined) {
        if (d.warehouseId === null) {
          data.warehouseId = null
        } else {
          const wh = await orm.warehouse.findUnique({ where: { id: d.warehouseId } })
          if (!wh) throw new Error(`Validation: warehouse #${d.warehouseId} not found`)
          if (wh.enterpriseId !== existing.enterpriseId) throw new Error('Validation: warehouse belongs to a different enterprise')
          if (!canAccessWarehouse(ctx, wh.enterpriseId, wh.branchId, wh.id)) throw new Error('FORBIDDEN')
          data.warehouseId = wh.id
        }
      }
      const r = await orm.expense.update({ where: { id }, data })
      await orm.auditLog.create({
        data: {
          userId: ctx.userId, enterpriseId: existing.enterpriseId,
          action: 'expense.update', entity: 'Expense', entityId: id,
          details: `Updated expense #${id}: ${Object.keys(data).join(', ') || 'no changes'}`,
        },
      })
      return ser(r) as Expense
    },
    remove: async (ctx: AuthContext, id: number): Promise<void> => {
      const existing = await orm.expense.findUnique({ where: { id } })
      if (!existing) throw new Error('Not found')
      if (!canAccessEnterprise(ctx, existing.enterpriseId)) throw new Error('FORBIDDEN')
      if (ctx.role !== 'super_admin' && ctx.role !== 'enterprise_admin' && existing.warehouseId !== null) {
        const whIds = await getAccessibleWarehouseIds(ctx)
        if (!whIds.includes(existing.warehouseId)) throw new Error('Not found')
      }
      await orm.expense.delete({ where: { id } })
      await orm.auditLog.create({
        data: {
          userId: ctx.userId, enterpriseId: existing.enterpriseId,
          action: 'expense.delete', entity: 'Expense', entityId: id,
          details: `Deleted ${existing.category} expense #${id} (${existing.amount})`,
        },
      })
    },
  },

  // ── Taxes (Ethiopian tax module — ታክስ) ───────────────
  taxes: {
    /** Ensure every ETHIOPIAN_TAXES default exists for the enterprise.
     *  Idempotent — only missing (enterpriseId, taxKey) rows are inserted.
     *  Used by list() and the demo seed (never seeds for a missing enterprise). */
    ensureDefaults: async (ctx: AuthContext, enterpriseId: number): Promise<void> => {
      const ent = await orm.enterprise.findUnique({ where: { id: enterpriseId } })
      if (!ent) return
      const existing = await orm.taxConfig.findMany({
        where: { enterpriseId },
        select: { taxKey: true },
      })
      const have = new Set((existing as unknown as Array<{ taxKey: string }>).map(r => String(r.taxKey)))
      const missing = ETHIOPIAN_TAXES.filter(t => !have.has(t.taxKey))
      if (missing.length === 0) return
      await orm.taxConfig.createMany({
        data: missing.map(t => ({
          enterpriseId,
          taxKey: t.taxKey,
          nameEn: t.nameEn,
          nameAm: t.nameAm,
          category: t.category,
          description: t.description,
          rate: t.rate,
          rateMode: t.rateMode,
          bandsJson: t.bandsJson,
          appliesToSale: t.appliesToSale,
          sortOrder: t.sortOrder,
          isEnabled: t.isEnabled,
        })),
        skipDuplicates: true,
      })
      await orm.auditLog.create({
        data: {
          userId: ctx.userId, enterpriseId,
          action: 'tax.defaults', entity: 'TaxConfig', entityId: null,
          details: `Seeded ${missing.length} Ethiopian tax config default(s): ${missing.map(t => t.taxKey).join(', ')}`,
        },
      })
    },

    /** All tax configurations for an enterprise, ordered by sortOrder.
     *  super_admin may pass any eid (defaults to the first enterprise);
     *  every other role is locked to its own enterprise. */
    list: async (ctx: AuthContext, eid?: number): Promise<TaxConfig[]> => {
      let enterpriseId = eid
      if (ctx.role !== 'super_admin') enterpriseId = ctx.enterpriseId ?? 0
      if (!enterpriseId) {
        const first = await orm.enterprise.findFirst({ orderBy: { id: 'asc' } })
        if (!first) return []
        enterpriseId = Number((first as { id: number }).id)
      }
      await db.taxes.ensureDefaults(ctx, enterpriseId)
      const rows = await orm.taxConfig.findMany({
        where: { enterpriseId },
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      })
      return ser(rows) as TaxConfig[]
    },

    /** Edit a tax configuration: names, description, rate (0..100), the
     *  POS applicability / enabled toggles and the progressive bands JSON.
     *  taxKey, category and rateMode stay fixed. */
    update: async (
      ctx: AuthContext,
      id: number,
      patch: {
        nameEn?: string; nameAm?: string; description?: string
        rate?: number; appliesToSale?: boolean; isEnabled?: boolean
        bandsJson?: string | null
      },
    ): Promise<TaxConfig> => {
      const existing = await orm.taxConfig.findUnique({ where: { id } })
      if (!existing) throw new Error('Not found')
      if (ctx.role !== 'super_admin' && existing.enterpriseId !== ctx.enterpriseId) throw new Error('FORBIDDEN')
      const data: Record<string, unknown> = {}
      if (patch.nameEn !== undefined) data.nameEn = String(patch.nameEn).trim()
      if (patch.nameAm !== undefined) data.nameAm = String(patch.nameAm)
      if (patch.description !== undefined) data.description = String(patch.description)
      if (patch.rate !== undefined) {
        const rate = Number(patch.rate)
        if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
          throw new Error('Validation: tax rate must be a number between 0 and 100')
        }
        data.rate = rate
      }
      if (patch.appliesToSale !== undefined) data.appliesToSale = !!patch.appliesToSale
      if (patch.isEnabled !== undefined) data.isEnabled = !!patch.isEnabled
      if (patch.bandsJson !== undefined) data.bandsJson = patch.bandsJson === null ? null : String(patch.bandsJson)
      const r = await orm.taxConfig.update({ where: { id }, data })
      await orm.auditLog.create({
        data: {
          userId: ctx.userId, enterpriseId: existing.enterpriseId,
          action: 'tax.update', entity: 'TaxConfig', entityId: id,
          details: `Updated tax config "${existing.taxKey}": ${Object.keys(data).join(', ') || 'no changes'}`,
        },
      })
      return ser(r) as TaxConfig
    },
  },

  // ── Sales (POS) ─────────────────────────────────────────
  sales: {
    findMany: async (
      ctx: AuthContext,
      filters?: {
        from?: unknown; to?: unknown
        status?: string
        cashierId?: number
        customerId?: number
        warehouseId?: number
        search?: string
        limit?: number
      },
    ): Promise<Sale[]> => {
      const where: any = {}
      const fromMs = parseDateMs(filters?.from)
      const toMs = parseDateMs(filters?.to)
      if (fromMs !== null || toMs !== null) {
        where.createdAt = {
          ...(fromMs !== null ? { gte: fromMs } : {}),
          ...(toMs !== null ? { lte: toMs } : {}),
        }
      }
      if (filters?.status) where.status = filters.status
      if (filters?.cashierId) where.cashierId = filters.cashierId
      if (filters?.customerId) where.customerId = filters.customerId
      if (filters?.warehouseId) where.warehouseId = filters.warehouseId
      if (filters?.search) {
        where.OR = [
          { saleCode: { containsInsensitive: filters.search } },
          { customerName: { containsInsensitive: filters.search } },
        ]
      }
      const scope = await saleScopeSql(ctx)
      if (scope.sql === '1=0') return []
      if (ctx.role !== 'super_admin') {
        where.enterpriseId = ctx.enterpriseId
        const whIds = await getAccessibleWarehouseIds(ctx)
        if (whIds.length === 0) return []
        if (filters?.warehouseId) {
          if (!whIds.includes(filters.warehouseId)) return []
          where.warehouseId = filters.warehouseId
        } else {
          where.warehouseId = { in: whIds }
        }
      }
      const rows = await orm.sale.findMany({
        where,
        orderBy: { id: 'desc' },
        take: filters?.limit ?? 500,
        include: {
          warehouse: { select: { id: true, name: true } },
          cashier: { select: { id: true, fullName: true, username: true } },
          customer: { select: { id: true, name: true, phone: true } },
          items: { include: { product: { select: { id: true, name: true, sku: true, unit: true } } } },
          payments: true,
          returns: true,
          taxes: true,
        },
      })
      const withReturnedQty = rows.map(r => ({
        ...r,
        items: (r.items as unknown as SaleItem[]).map(it => ({
          ...it,
          returnedQty: (r.returns as unknown as SaleReturn[])
            .filter(ret => ret.saleItemId === it.id)
            .reduce((s, ret) => s + ret.quantity, 0),
        })),
      }))
      return ser(withReturnedQty) as Sale[]
    },

    findById: async (ctx: AuthContext, id: number): Promise<Sale | null> => {
      const r = await orm.sale.findUnique({
        where: { id },
        include: {
          warehouse: { select: { id: true, name: true } },
          cashier: { select: { id: true, fullName: true, username: true } },
          customer: { select: { id: true, name: true, phone: true } },
          items: { include: { product: { select: { id: true, name: true, sku: true, unit: true } } } },
          payments: { include: { receivedBy: { select: { fullName: true } } } },
          returns: true,
          taxes: true,
        },
      })
      if (!r) return null
      const scope = await saleScopeSql(ctx)
      if (scope.sql === '1=0') return null
      if (ctx.role !== 'super_admin' && r.enterpriseId !== ctx.enterpriseId) return null
      const withReturnedQty = {
        ...r,
        items: (r.items as unknown as SaleItem[]).map(it => ({
          ...it,
          returnedQty: (r.returns as unknown as SaleReturn[])
            .filter(ret => ret.saleItemId === it.id)
            .reduce((s, ret) => s + ret.quantity, 0),
        })),
      }
      return ser(withReturnedQty) as Sale
    },

    /** Create a complete POS sale in ONE transaction: FIFO lot deduction with
     *  cost capture, stock decrement, line items, payments, balance due. */
    create: async (ctx: AuthContext, d: SaleInput): Promise<Sale> => {
      // ── Validation (outside the transaction) ─────────────
      if (!d.warehouseId) throw new Error('Validation: warehouseId is required')
      const items = d.items ?? []
      if (!Array.isArray(items) || items.length === 0) throw new Error('Validation: a sale needs at least one item')
      const wh = await orm.warehouse.findUnique({ where: { id: d.warehouseId } })
      if (!wh) throw new Error(`Validation: warehouse #${d.warehouseId} not found`)
      if (!canAccessWarehouse(ctx, wh.enterpriseId, wh.branchId, wh.id)) throw new Error('FORBIDDEN')
      const enterpriseId = wh.enterpriseId

      let customer: { id: number; name: string; enterpriseId: number } | null = null
      if (d.customerId) {
        customer = await orm.customer.findUnique({ where: { id: d.customerId } })
        if (!customer) throw new Error(`Validation: customer #${d.customerId} not found`)
        if (customer.enterpriseId !== enterpriseId) throw new Error('Validation: customer belongs to a different enterprise')
      }

      // Validate items + compute totals
      let subtotal = 0
      const validated: Array<{
        productId: number; quantity: number; unit: string; unitPrice: number
        discount: number; lineTotal: number; cost: number; notes: string
      }> = []
      const productCache = new Map<number, { id: number; name: string; unit: string; price: number; cost: number }>()
      for (const it of items) {
        const qty = Number(it.quantity)
        if (!Number.isInteger(qty) || qty <= 0) throw new Error('Validation: every line item needs a positive whole quantity')
        const prod = productCache.get(it.productId) ?? await orm.product.findUnique({ where: { id: it.productId } })
        if (!prod) throw new Error(`Validation: product #${it.productId} not found`)
        productCache.set(it.productId, prod)
        if (prod.enterpriseId !== enterpriseId) throw new Error(`Validation: product "${prod.name}" belongs to a different enterprise`)
        const unitPrice = round2(Number(it.unitPrice ?? prod.price))
        if (unitPrice < 0) throw new Error(`Validation: unit price cannot be negative for "${prod.name}"`)
        const gross = round2(unitPrice * qty)
        const discount = round2(Number(it.discount ?? 0))
        if (discount < 0 || discount > gross) throw new Error(`Validation: line discount for "${prod.name}" must be between 0 and ${gross}`)
        const lineTotal = round2(gross - discount)
        subtotal = round2(subtotal + lineTotal)
        validated.push({
          productId: it.productId, quantity: qty, unit: it.unit || prod.unit,
          unitPrice, discount, lineTotal, cost: prod.cost,
          notes: it.notes || '',
        })
      }

      const discountAmount = round2(Math.max(0, Math.min(Number(d.discountAmount ?? 0), subtotal)))
      // ── Ethiopian tax module (004): body.taxes = [{ taxKey, rate? }] ──
      // When given (non-empty), the per-sale tax breakdown is computed from the
      // enterprise's enabled + sale-applicable TaxConfig rows (base = subtotal
      // − discount) and the legacy single-rate body.taxRate is IGNORED.
      // Absent/empty → the legacy path below keeps the exact previous behaviour.
      const taxBase = round2(Math.max(0, subtotal - discountAmount))
      const taxRequest = Array.isArray(d.taxes)
        ? d.taxes.filter(t => t && typeof t.taxKey === 'string' && t.taxKey !== '')
        : []
      const saleTaxRows: Array<{
        taxKey: string; nameEn: string; nameAm: string; category: string
        rate: number; base: number; amount: number
      }> = []
      let taxRate: number
      let taxAmount: number
      if (taxRequest.length > 0) {
        const configs = (await orm.taxConfig.findMany({ where: { enterpriseId } })) as unknown as Array<{
          taxKey: string; nameEn: string; nameAm: string; category: string
          rate: number; isEnabled: boolean; appliesToSale: boolean
        }>
        const seenKeys = new Set<string>()
        for (const t of taxRequest) {
          if (seenKeys.has(t.taxKey)) continue
          seenKeys.add(t.taxKey)
          const cfg = configs.find(c => c.taxKey === t.taxKey)
          if (!cfg || !cfg.isEnabled || !cfg.appliesToSale) continue
          const override = Number(t.rate)
          const rate = Number.isFinite(override) && override >= 0
            ? Math.min(round2(override), 100)
            : Number(cfg.rate)
          const amount = round2(taxBase * rate / 100)
          if (!(amount > 0)) continue
          saleTaxRows.push({
            taxKey: cfg.taxKey, nameEn: cfg.nameEn, nameAm: cfg.nameAm,
            category: cfg.category, rate, base: taxBase, amount,
          })
        }
        taxAmount = round2(saleTaxRows.reduce((s, r) => s + r.amount, 0))
        // aggregate effective rate — keeps Sale.taxRate meaningful for old UIs
        taxRate = taxBase > 0 ? round2(taxAmount / taxBase * 100) : 0
      } else {
        taxRate = Math.max(0, Number(d.taxRate ?? 0))
        if (taxRate > 100) throw new Error('Validation: tax rate cannot exceed 100%')
        taxAmount = round2((subtotal - discountAmount) * taxRate / 100)
      }
      const total = round2(subtotal - discountAmount + taxAmount)

      const payments = (d.payments ?? []).map(p => ({
        method: p.method,
        amount: round2(Number(p.amount)),
        reference: p.reference ?? null,
      }))
      for (const p of payments) {
        if (!PAYMENT_METHODS.includes(p.method as PaymentMethod)) {
          throw new Error(`Validation: unknown payment method "${p.method}"`)
        }
        if (!(p.amount > 0)) throw new Error('Validation: every payment needs a positive amount')
      }
      const amountPaid = round2(payments.reduce((s, p) => s + p.amount, 0))
      const balanceDue = round2(Math.max(0, total - amountPaid))
      if (balanceDue > 0.005 && !d.customerId) {
        throw new Error('Validation: credit sales (unpaid balance) require a customer')
      }
      if (amountPaid > total + 0.005) {
        throw new Error(`Validation: payments (${amountPaid.toFixed(2)}) exceed the sale total (${total.toFixed(2)}) — give the change to the customer instead of recording it`)
      }
      const status: SaleStatus = balanceDue <= 0.005 ? 'completed' : (amountPaid > 0 ? 'partial' : 'unpaid')

      // ── Create (single transaction) ──────────────────────
      const created = await orm.$transaction(async (tx) => {
        // Stock availability check first (fast, clear error)
        for (const v of validated) {
          const s = await tx.stock.findUnique({
            where: { productId_warehouseId: { productId: v.productId, warehouseId: d.warehouseId! } },
          })
          const currentQty = s?.quantity ?? 0
          if (currentQty < v.quantity) {
            throw new Error(`Validation: insufficient stock for "${productCache.get(v.productId)!.name}" — only ${currentQty} available in ${wh.name}`)
          }
        }
        const saleCode = await generateSaleCode(tx)
        const sale = await tx.sale.create({
          data: {
            enterpriseId,
            warehouseId: d.warehouseId!,
            saleCode,
            cashierId: ctx.userId || null,
            customerId: d.customerId ?? null,
            customerName: customer?.name ?? d.customerName ?? 'Walk-in',
            subtotal,
            discountAmount,
            taxRate,
            taxAmount,
            total,
            amountPaid,
            balanceDue,
            refundedAmount: 0,
            status,
            notes: d.notes || '',
            voidedAt: null,
          },
        })
        for (const v of validated) {
          const unitCost = await deductLotsFIFOWithCost(tx, ctx, v.productId, d.warehouseId!, v.quantity, v.cost)
          const s = await tx.stock.findUnique({
            where: { productId_warehouseId: { productId: v.productId, warehouseId: d.warehouseId! } },
          })
          if (s) {
            await tx.stock.update({ where: { id: s.id }, data: { quantity: { decrement: v.quantity } } })
          }
          await tx.saleItem.create({
            data: {
              saleId: sale.id,
              productId: v.productId,
              warehouseId: d.warehouseId!,
              quantity: v.quantity,
              unit: v.unit,
              unitPrice: v.unitPrice,
              unitCost: round2(unitCost),
              discount: v.discount,
              lineTotal: v.lineTotal,
              notes: v.notes,
            },
          })
        }
        for (const p of payments) {
          await tx.salePayment.create({
            data: {
              saleId: sale.id,
              method: p.method,
              amount: p.amount,
              reference: p.reference,
              receivedById: ctx.userId || null,
              paidAt: new Date(),
            },
          })
        }
        // Per-sale tax breakdown snapshot (Ethiopian tax module)
        for (const st of saleTaxRows) {
          await tx.saleTax.create({
            data: {
              saleId: sale.id,
              taxKey: st.taxKey,
              nameEn: st.nameEn,
              nameAm: st.nameAm,
              category: st.category,
              rate: st.rate,
              base: st.base,
              amount: st.amount,
            },
          })
        }
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId,
            action: 'sale.create', entity: 'Sale', entityId: sale.id,
            details: `Sale ${saleCode}: ${validated.length} line(s), total ${total.toFixed(2)} (subtotal ${subtotal.toFixed(2)}, discount ${discountAmount.toFixed(2)}, tax ${taxAmount.toFixed(2)}), paid ${amountPaid.toFixed(2)}, balance ${balanceDue.toFixed(2)}, status ${status}`,
          },
        })
        return sale
      })
      return (await db.sales.findById(ctx, created.id))!
    },

    /** Add a payment to an existing (partial/unpaid) sale — paying off debt. */
    addPayment: async (
      ctx: AuthContext,
      id: number,
      p: { method: string; amount: number; reference?: string | null },
    ): Promise<Sale> => {
      const sale = await orm.sale.findUnique({ where: { id } })
      if (!sale) throw new Error('Not found')
      if (ctx.role !== 'super_admin' && sale.enterpriseId !== ctx.enterpriseId) throw new Error('FORBIDDEN')
      if (sale.status === 'voided') throw new Error('Validation: cannot add payments to a voided sale')
      const amount = round2(Number(p.amount))
      if (!PAYMENT_METHODS.includes(p.method as PaymentMethod)) throw new Error(`Validation: unknown payment method "${p.method}"`)
      if (!(amount > 0)) throw new Error('Validation: payment amount must be positive')
      if (sale.balanceDue <= 0.005) throw new Error('Validation: this sale is already fully paid')
      if (amount > sale.balanceDue + 0.005) throw new Error(`Validation: payment exceeds the outstanding balance of ${sale.balanceDue.toFixed(2)}`)
      await orm.$transaction(async (tx) => {
        await tx.salePayment.create({
          data: {
            saleId: id, method: p.method, amount,
            reference: p.reference ?? null,
            receivedById: ctx.userId || null,
            paidAt: new Date(),
          },
        })
        const newBalance = round2(sale.balanceDue - amount)
        await tx.sale.update({
          where: { id },
          data: {
            amountPaid: round2(sale.amountPaid + amount),
            balanceDue: newBalance,
            status: newBalance <= 0.005 ? 'completed' : 'partial',
          },
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: sale.enterpriseId,
            action: 'sale.payment', entity: 'Sale', entityId: id,
            details: `Payment of ${amount.toFixed(2)} via ${p.method} on sale ${sale.saleCode}; balance now ${newBalance.toFixed(2)}`,
          },
        })
      })
      return (await db.sales.findById(ctx, id))!
    },

    /** Return items from a sale: refund (cash/method or debt reduction) + optional restock. */
    createReturn: async (
      ctx: AuthContext,
      id: number,
      d: {
        items: Array<{ saleItemId: number; quantity: number; refundAmount?: number; restock?: boolean; reason?: string; notes?: string }>
        refundMethod?: string
        notes?: string
      },
    ): Promise<Sale> => {
      const sale = await orm.sale.findUnique({ where: { id }, include: { items: true, returns: true } })
      if (!sale) throw new Error('Not found')
      if (ctx.role !== 'super_admin' && sale.enterpriseId !== ctx.enterpriseId) throw new Error('FORBIDDEN')
      if (sale.status === 'voided') throw new Error('Validation: cannot return items from a voided sale')
      const refundMethod = d.refundMethod ?? 'cash'
      if (!PAYMENT_METHODS.includes(refundMethod as PaymentMethod)) throw new Error(`Validation: unknown refund method "${refundMethod}"`)
      const lines = d.items ?? []
      if (!Array.isArray(lines) || lines.length === 0) throw new Error('Validation: a return needs at least one item')

      const returnedByItem = new Map<number, number>()
      for (const r of sale.returns) returnedByItem.set(r.saleItemId, (returnedByItem.get(r.saleItemId) ?? 0) + r.quantity)

      const validatedReturns: Array<{
        saleItemId: number; quantity: number; unitPrice: number; refundAmount: number
        restock: boolean; reason: string; notes: string
        productId: number; warehouseId: number; unit: string; unitCost: number
      }> = []
      let totalRefund = 0
      for (const line of lines) {
        const item = (sale.items as unknown as SaleItem[]).find(i => i.id === line.saleItemId)
        if (!item) throw new Error(`Validation: sale item #${line.saleItemId} is not part of sale ${sale.saleCode}`)
        const qty = Number(line.quantity)
        if (!Number.isInteger(qty) || qty <= 0) throw new Error('Validation: return quantity must be a positive whole number')
        const already = returnedByItem.get(item.id) ?? 0
        if (already + qty > item.quantity) {
          throw new Error(`Validation: cannot return ${already + qty} of an item whose sold quantity is ${item.quantity}`)
        }
        const netPerUnit = item.quantity > 0 ? item.unitPrice - item.discount / item.quantity : item.unitPrice
        const defaultRefund = round2(netPerUnit * qty)
        const refund = round2(Number(line.refundAmount ?? defaultRefund))
        if (refund < 0) throw new Error('Validation: refund amount cannot be negative')
        totalRefund = round2(totalRefund + refund)
        validatedReturns.push({
          saleItemId: item.id, quantity: qty, unitPrice: item.unitPrice,
          refundAmount: refund, restock: line.restock ?? true,
          reason: line.reason || 'customer_return', notes: line.notes || '',
          productId: item.productId, warehouseId: item.warehouseId,
          unit: item.unit, unitCost: item.unitCost,
        })
        returnedByItem.set(item.id, already + qty)
      }

      await orm.$transaction(async (tx) => {
        let appliedToBalance = 0
        for (const v of validatedReturns) {
          if (v.restock) {
            await restockSaleUnits(
              tx, ctx, v.productId, v.warehouseId, sale.enterpriseId,
              v.quantity, v.unit, v.unitCost,
              `Restock of returned sale item #${v.saleItemId} (sale ${sale.saleCode})`,
            )
          }
          await tx.saleReturn.create({
            data: {
              saleId: id, saleItemId: v.saleItemId,
              quantity: v.quantity, unitPrice: v.unitPrice,
              refundAmount: v.refundAmount, restock: v.restock,
              reason: v.reason, refundMethod,
              appliedToBalance: 0, // fixed below
              notes: v.notes,
              returnedAt: new Date(),
            },
          })
        }
        // Debt reduction first: if the sale still has a balance, refunds pay it down
        if (sale.balanceDue > 0.005) {
          appliedToBalance = round2(Math.min(sale.balanceDue, totalRefund))
          const newBalance = round2(sale.balanceDue - appliedToBalance)
          const newStatus: string = newBalance <= 0.005 ? 'completed' : 'partial'
          await tx.sale.update({
            where: { id },
            data: {
              balanceDue: newBalance,
              status: newStatus,
              refundedAmount: round2(sale.refundedAmount + totalRefund),
            },
          })
        } else {
          await tx.sale.update({
            where: { id },
            data: { refundedAmount: round2(sale.refundedAmount + totalRefund) },
          })
        }
        if (appliedToBalance > 0) {
          // Stamp the balance-applied amount onto the just-created return rows
          const rets = await tx.saleReturn.findMany({ where: { saleId: id }, orderBy: { id: 'desc' }, take: validatedReturns.length })
          for (let i = 0; i < rets.length; i++) {
            await tx.saleReturn.update({
              where: { id: rets[i].id },
              data: { appliedToBalance: validatedReturns[i]?.refundAmount ?? 0 },
            })
          }
        }
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: sale.enterpriseId,
            action: 'sale.return', entity: 'Sale', entityId: id,
            details: `Returned ${validatedReturns.reduce((s, v) => s + v.quantity, 0)} unit(s) on sale ${sale.saleCode}: refund ${totalRefund.toFixed(2)} via ${refundMethod} (debt reduced by ${appliedToBalance.toFixed(2)})`,
          },
        })
      })
      return (await db.sales.findById(ctx, id))!
    },

    /** Void a sale: full reversal (restore stock via lots) — keeps the record for audit. */
    voidSale: async (ctx: AuthContext, id: number): Promise<Sale> => {
      const sale = await orm.sale.findUnique({ where: { id }, include: { items: true, returns: true } })
      if (!sale) throw new Error('Not found')
      if (ctx.role !== 'super_admin' && sale.enterpriseId !== ctx.enterpriseId) throw new Error('FORBIDDEN')
      if (sale.status === 'voided') throw new Error('Validation: this sale is already voided')
      if (sale.returns.length > 0) throw new Error('Validation: a sale with returns cannot be voided — record a full return instead')
      await orm.$transaction(async (tx) => {
        for (const item of sale.items as unknown as SaleItem[]) {
          await restockSaleUnits(
            tx, ctx, item.productId, item.warehouseId, sale.enterpriseId,
            item.quantity, item.unit, item.unitCost,
            `Reversal of voided sale ${sale.saleCode} (item #${item.id})`,
          )
        }
        await tx.sale.update({
          where: { id },
          data: { status: 'voided', voidedAt: new Date(), balanceDue: 0 },
        })
        await tx.auditLog.create({
          data: {
            userId: ctx.userId, enterpriseId: sale.enterpriseId,
            action: 'sale.void', entity: 'Sale', entityId: id,
            details: `Voided sale ${sale.saleCode}: restored ${(sale.items as unknown as SaleItem[]).length} line(s) to stock`,
          },
        })
      })
      return (await db.sales.findById(ctx, id))!
    },
  },

  // ── Sales Reports ────────────────────────────────────────
  reports: {
    /** Sales summary: revenue / count / avg sale by day|week|month + totals + profit. */
    summary: async (
      ctx: AuthContext,
      opts: { from?: unknown; to?: unknown; granularity?: string },
    ): Promise<Record<string, unknown>> => {
      const granularity = (['day', 'week', 'month', 'quarter', 'year'].includes(String(opts.granularity)) ? opts.granularity : 'day') as ReportGranularity
      const from = parseDateMs(opts.from) ?? Date.now() - 29 * 86400000
      const to = parseDateMs(opts.to) ?? Date.now() + 86400000
      const scope = await saleScopeSql(ctx)
      if (scope.sql === '1=0') {
        return { granularity, from, to, buckets: [], totals: { revenue: 0, saleCount: 0, avgSale: 0, discountTotal: 0, taxTotal: 0, collected: 0, outstanding: 0, refunds: 0, profit: 0 }, taxBreakdown: [] }
      }
      const bucket = bucketExpr('S', 'createdAt', granularity)
      const rows = await dbAll<Record<string, unknown>>(
        `SELECT ${bucket} AS bucket, COUNT(*) AS saleCount,
          COALESCE(SUM(S.subtotal),0) AS grossSubtotal,
          COALESCE(SUM(S.discountAmount),0) AS discountTotal,
          COALESCE(SUM(S.taxAmount),0) AS taxTotal,
          COALESCE(SUM(S.total),0) AS revenue,
          COALESCE(SUM(S.amountPaid),0) AS collected,
          COALESCE(SUM(S.balanceDue),0) AS outstanding,
          COALESCE(AVG(S.total),0) AS avgSale
        FROM Sale S
        WHERE S.status != 'voided' AND S.createdAt >= ? AND S.createdAt < ? AND ${scope.sql}
        GROUP BY bucket ORDER BY bucket ASC`,
        [from, to, ...scope.params],
      )
      const lineProfit = await dbAll<{ bucket: string; lineProfit: number }>(
        `SELECT ${bucket} AS bucket, COALESCE(SUM(I.lineTotal - I.unitCost * I.quantity),0) AS lineProfit
        FROM SaleItem I JOIN Sale S ON S.id = I.saleId
        WHERE S.status != 'voided' AND S.createdAt >= ? AND S.createdAt < ? AND ${scope.sql}
        GROUP BY bucket ORDER BY bucket ASC`,
        [from, to, ...scope.params],
      )
      const profitByBucket = new Map(lineProfit.map(r => [String(r.bucket), Number(r.lineProfit)]))
      const buckets = rows.map(r => ({
        bucket: String(r.bucket),
        saleCount: Number(r.saleCount),
        grossSubtotal: round2(Number(r.grossSubtotal)),
        discountTotal: round2(Number(r.discountTotal)),
        taxTotal: round2(Number(r.taxTotal)),
        revenue: round2(Number(r.revenue)),
        collected: round2(Number(r.collected)),
        outstanding: round2(Number(r.outstanding)),
        avgSale: round2(Number(r.avgSale)),
        profit: round2(Number(profitByBucket.get(String(r.bucket)) ?? 0) - Number(r.discountTotal)),
      }))
      const revenue = round2(buckets.reduce((s, b) => s + b.revenue, 0))
      const saleCount = buckets.reduce((s, b) => s + b.saleCount, 0)
      const totals = {
        revenue,
        saleCount,
        avgSale: saleCount > 0 ? round2(revenue / saleCount) : 0,
        discountTotal: round2(buckets.reduce((s, b) => s + b.discountTotal, 0)),
        taxTotal: round2(buckets.reduce((s, b) => s + b.taxTotal, 0)),
        collected: round2(buckets.reduce((s, b) => s + b.collected, 0)),
        outstanding: round2(buckets.reduce((s, b) => s + b.outstanding, 0)),
        profit: round2(buckets.reduce((s, b) => s + b.profit, 0)),
      }
      // Ethiopian tax module: per-tax aggregation over the period + scope
      const taxRows = await dbAll<Record<string, unknown>>(
        `SELECT ST.taxKey AS taxKey,
          MAX(ST.nameEn) AS nameEn, MAX(ST.nameAm) AS nameAm,
          AVG(ST.rate) AS rate,
          SUM(ST.base) AS totalBase, SUM(ST.amount) AS totalAmount
        FROM SaleTax ST
        JOIN Sale S ON S.id = ST.saleId
        WHERE S.status != 'voided' AND S.createdAt >= ? AND S.createdAt < ? AND ${scope.sql}
        GROUP BY ST.taxKey
        ORDER BY totalAmount DESC`,
        [from, to, ...scope.params],
      )
      const taxBreakdown = taxRows.map(r => ({
        taxKey: String(r.taxKey),
        nameEn: String(r.nameEn ?? ''),
        nameAm: String(r.nameAm ?? ''),
        rate: r.rate === null || r.rate === undefined ? null : round2(Number(r.rate)),
        totalBase: round2(Number(r.totalBase ?? 0)),
        totalAmount: round2(Number(r.totalAmount ?? 0)),
      }))
      return { granularity, from, to, buckets, totals, taxBreakdown }
    },

    /** Profit by product AND by period — both from the same date-ranged query set. */
    profit: async (
      ctx: AuthContext,
      opts: { from?: unknown; to?: unknown; granularity?: string },
    ): Promise<Record<string, unknown>> => {
      const granularity = (['day', 'week', 'month', 'quarter', 'year'].includes(String(opts.granularity)) ? opts.granularity : 'day') as ReportGranularity
      const from = parseDateMs(opts.from) ?? Date.now() - 29 * 86400000
      const to = parseDateMs(opts.to) ?? Date.now() + 86400000
      const scope = await saleScopeSql(ctx)
      const empty = { from, to, granularity, byProduct: [], byPeriod: [], totals: { revenue: 0, cost: 0, profit: 0, margin: 0 } }
      if (scope.sql === '1=0') return empty
      const rows = await dbAll<Record<string, unknown>>(
        `SELECT I.productId, P.name, P.sku, P.unit,
          SUM(I.quantity) AS qtySold,
          COALESCE(MAX(RT.returnedQty), 0) AS returnedQty,
          SUM(I.lineTotal) AS grossRevenue,
          COALESCE(MAX(RT.refunded), 0) AS refunded,
          SUM(I.unitCost * I.quantity) AS cost
        FROM SaleItem I
        JOIN Sale S ON S.id = I.saleId
        JOIN Product P ON P.id = I.productId
        LEFT JOIN (
          SELECT saleItemId, SUM(quantity) AS returnedQty, SUM(refundAmount) AS refunded,
            SUM(CASE WHEN restock = 1 THEN 1 ELSE 0 END) AS restockCount
          FROM SaleReturn GROUP BY saleItemId
        ) RT ON RT.saleItemId = I.id
        WHERE S.status != 'voided' AND S.createdAt >= ? AND S.createdAt < ? AND ${scope.sql}
        GROUP BY I.productId, P.name, P.sku, P.unit
        ORDER BY grossRevenue DESC`,
        [from, to, ...scope.params],
      )
      const byProduct = rows.map(r => {
        const qtySold = Number(r.qtySold)
        const returnedQty = Number(r.returnedQty)
        const grossRevenue = round2(Number(r.grossRevenue))
        const refunded = round2(Number(r.refunded))
        const netRevenue = round2(grossRevenue - refunded)
        const cost = round2(Number(r.cost))
        const profit = round2(netRevenue - cost)
        return {
          productId: Number(r.productId), name: String(r.name), sku: String(r.sku), unit: String(r.unit),
          qtySold, returnedQty, netQtySold: qtySold - returnedQty,
          grossRevenue, refunded, netRevenue, cost, profit,
          margin: netRevenue > 0 ? round2(profit / netRevenue * 100) : 0,
        }
      })
      const bucket = bucketExpr('S', 'createdAt', granularity)
      const periodRows = await dbAll<{ bucket: string; revenue: number; cost: number }>(
        `SELECT ${bucket} AS bucket,
          COALESCE(SUM(I.lineTotal),0) AS revenue,
          COALESCE(SUM(I.unitCost * I.quantity),0) AS cost
        FROM SaleItem I JOIN Sale S ON S.id = I.saleId
        WHERE S.status != 'voided' AND S.createdAt >= ? AND S.createdAt < ? AND ${scope.sql}
        GROUP BY bucket ORDER BY bucket ASC`,
        [from, to, ...scope.params],
      )
      const byPeriod = periodRows.map(r => {
        const revenue = round2(Number(r.revenue))
        const cost = round2(Number(r.cost))
        const profit = round2(revenue - cost)
        return { bucket: String(r.bucket), revenue, cost, profit, margin: revenue > 0 ? round2(profit / revenue * 100) : 0 }
      })
      const revenue = round2(byProduct.reduce((s, p) => s + p.netRevenue, 0))
      const cost = round2(byProduct.reduce((s, p) => s + p.cost, 0))
      const profit = round2(revenue - cost)
      return {
        from, to, granularity, byProduct, byPeriod,
        totals: { revenue, cost, profit, margin: revenue > 0 ? round2(profit / revenue * 100) : 0 },
      }
    },

    /** Best sellers (by qty and by revenue) + slow movers/dead stock in one report. */
    bestSellers: async (
      ctx: AuthContext,
      opts: { from?: unknown; to?: unknown; limit?: number },
    ): Promise<Record<string, unknown>> => {
      const from = parseDateMs(opts.from) ?? Date.now() - 29 * 86400000
      const to = parseDateMs(opts.to) ?? Date.now() + 86400000
      const limit = Math.max(1, Math.min(Number(opts.limit ?? 10), 100))
      const scope = await saleScopeSql(ctx)
      if (scope.sql === '1=0') return { from, to, byQty: [], byRevenue: [] }
      const rows = await dbAll<Record<string, unknown>>(
        `SELECT I.productId, P.name, P.sku, P.unit,
          SUM(I.quantity) AS qtySold,
          COALESCE(MAX(RT.returnedQty), 0) AS returnedQty,
          SUM(I.lineTotal) AS grossRevenue,
          COALESCE(MAX(RT.refunded), 0) AS refunded
        FROM SaleItem I
        JOIN Sale S ON S.id = I.saleId
        JOIN Product P ON P.id = I.productId
        LEFT JOIN (
          SELECT saleItemId, SUM(quantity) AS returnedQty, SUM(refundAmount) AS refunded
          FROM SaleReturn GROUP BY saleItemId
        ) RT ON RT.saleItemId = I.id
        WHERE S.status != 'voided' AND S.createdAt >= ? AND S.createdAt < ? AND ${scope.sql}
        GROUP BY I.productId, P.name, P.sku, P.unit
        ORDER BY qtySold DESC
        LIMIT 100`,
        [from, to, ...scope.params],
      )
      const mapped = rows.map(r => ({
        productId: Number(r.productId), name: String(r.name), sku: String(r.sku), unit: String(r.unit),
        qtySold: Number(r.qtySold), returnedQty: Number(r.returnedQty),
        netQty: Number(r.qtySold) - Number(r.returnedQty),
        netRevenue: round2(Number(r.grossRevenue) - Number(r.refunded)),
      }))
      const byQty = [...mapped].sort((a, b) => b.netQty - a.netQty || b.netRevenue - a.netRevenue).slice(0, limit)
      const byRevenue = [...mapped].sort((a, b) => b.netRevenue - a.netRevenue || b.netQty - a.netQty).slice(0, limit)
      return { from, to, byQty, byRevenue }
    },

    /** Slow movers & dead stock: in-stock products with no (or stale) sales. */
    slowMovers: async (
      ctx: AuthContext,
      opts: { days?: number },
    ): Promise<Record<string, unknown>> => {
      const days = Math.max(1, Math.min(Number(opts.days ?? 30), 3650))
      const cutoff = Date.now() - days * 86400000
      const scope = await saleScopeSql(ctx)
      if (scope.sql === '1=0') return { days, cutoff, slowMovers: [], deadStock: [] }
      const entWhere = ctx.role === 'super_admin' ? '1=1' : 'P.enterpriseId = ?'
      const entParams = ctx.role === 'super_admin' ? [] : [ctx.enterpriseId]
      const whIds = ctx.role === 'super_admin'
        ? (await orm.warehouse.findMany({ select: { id: true } })).map(w => w.id)
        : await getAccessibleWarehouseIds(ctx)
      if (whIds.length === 0) return { days, cutoff, slowMovers: [], deadStock: [] }
      const rows = await dbAll<Record<string, unknown>>(
        `SELECT P.id, P.name, P.sku, P.unit,
          COALESCE(ST.totalQty, 0) AS totalQty,
          LS.lastSaleAt
        FROM Product P
        LEFT JOIN (
          SELECT productId, SUM(quantity) AS totalQty FROM Stock
          WHERE warehouseId IN (${whIds.map(() => '?').join(', ')})
          GROUP BY productId
        ) ST ON ST.productId = P.id
        LEFT JOIN (
          SELECT I.productId, MAX(S.createdAt) AS lastSaleAt
          FROM SaleItem I JOIN Sale S ON S.id = I.saleId
          WHERE S.status != 'voided' AND ${scope.sql}
          GROUP BY I.productId
        ) LS ON LS.productId = P.id
        WHERE P.isActive = 1 AND COALESCE(ST.totalQty, 0) > 0 AND (LS.lastSaleAt IS NULL OR LS.lastSaleAt < ?) AND ${entWhere}
        ORDER BY LS.lastSaleAt ASC
        LIMIT 500`,
        [...whIds, ...scope.params, cutoff, ...entParams],
      )
      const mapped = rows.map(r => ({
        productId: Number(r.id), name: String(r.name), sku: String(r.sku), unit: String(r.unit),
        totalQty: Number(r.totalQty),
        lastSaleAt: r.lastSaleAt ? new Date(Number(r.lastSaleAt)).toISOString() : null,
      }))
      return {
        days, cutoff,
        deadStock: mapped.filter(m => m.lastSaleAt === null),
        slowMovers: mapped.filter(m => m.lastSaleAt !== null),
      }
    },

    /** Daily cash closing: payments + refunds by method, expected cash, sale list. */
    dailyClosing: async (
      ctx: AuthContext,
      opts: { date?: unknown; cashierId?: number },
    ): Promise<Record<string, unknown>> => {
      const dateStr = typeof opts.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.date) ? opts.date : new Date().toISOString().slice(0, 10)
      const dayStart = new Date(`${dateStr}T00:00:00`).getTime()
      const dayEnd = dayStart + 86400000
      const scope = await saleScopeSql(ctx)
      const emptyDate = {
        date: dateStr,
        paymentsByMethod: [], refundsByMethod: [], expectedCash: 0,
        sales: [], refunds: [], totals: { saleCount: 0, revenue: 0, avgSale: 0, discountTotal: 0, taxTotal: 0, collected: 0, outstanding: 0, refunds: 0 },
      }
      if (scope.sql === '1=0') return emptyDate
      const cashierSql = opts.cashierId ? 'AND S.cashierId = ?' : ''
      const cashierParams = opts.cashierId ? [Number(opts.cashierId)] : []
      const payRows = await dbAll<Record<string, unknown>>(
        `SELECT SP.method, COUNT(*) AS cnt, COALESCE(SUM(SP.amount),0) AS total
        FROM SalePayment SP JOIN Sale S ON S.id = SP.saleId
        WHERE SP.paidAt >= ? AND SP.paidAt < ? AND S.status != 'voided' AND ${scope.sql} ${cashierSql}
        GROUP BY SP.method ORDER BY SP.method`,
        [dayStart, dayEnd, ...scope.params, ...cashierParams],
      )
      const retRows = await dbAll<Record<string, unknown>>(
        `SELECT R.refundMethod, COUNT(*) AS cnt,
          COALESCE(SUM(R.refundAmount),0) AS refunded,
          COALESCE(SUM(R.refundAmount - R.appliedToBalance),0) AS cashOut
        FROM SaleReturn R JOIN Sale S ON S.id = R.saleId
        WHERE R.returnedAt >= ? AND R.returnedAt < ? AND S.status != 'voided' AND ${scope.sql} ${cashierSql}
        GROUP BY R.refundMethod ORDER BY R.refundMethod`,
        [dayStart, dayEnd, ...scope.params, ...cashierParams],
      )
      const saleRows = await dbAll<Record<string, unknown>>(
        `SELECT S.id, S.saleCode, S.total, S.amountPaid, S.balanceDue, S.discountAmount, S.taxAmount, S.subtotal, S.status, S.customerName, S.createdAt,
          U.fullName AS cashierName, W.name AS warehouseName
        FROM Sale S
        LEFT JOIN User U ON U.id = S.cashierId
        LEFT JOIN Warehouse W ON W.id = S.warehouseId
        WHERE S.createdAt >= ? AND S.createdAt < ? AND ${scope.sql} ${cashierSql}
        ORDER BY S.id ASC`,
        [dayStart, dayEnd, ...scope.params, ...cashierParams],
      )
      const refundsList = await dbAll<Record<string, unknown>>(
        `SELECT R.id, R.quantity, R.refundAmount, R.refundMethod, R.reason, R.restock, R.returnedAt,
          P.name AS productName, S.saleCode, U.fullName AS cashierName
        FROM SaleReturn R
        JOIN SaleItem I ON I.id = R.saleItemId
        JOIN Product P ON P.id = I.productId
        JOIN Sale S ON S.id = R.saleId
        LEFT JOIN User U ON U.id = S.cashierId
        WHERE R.returnedAt >= ? AND R.returnedAt < ? AND S.status != 'voided' AND ${scope.sql} ${cashierSql}
        ORDER BY R.id ASC LIMIT 500`,
        [dayStart, dayEnd, ...scope.params, ...cashierParams],
      )
      const paymentsByMethod = payRows.map(r => ({ method: String(r.method), count: Number(r.cnt), total: round2(Number(r.total)) }))
      const refundsByMethod = retRows.map(r => ({ method: String(r.refundMethod), count: Number(r.cnt), refunded: round2(Number(r.refunded)), cashOut: round2(Number(r.cashOut)) }))
      const cashIn = paymentsByMethod.find(p => p.method === 'cash')?.total ?? 0
      const cashOut = refundsByMethod.find(p => p.method === 'cash')?.cashOut ?? 0
      const revenue = round2(saleRows.filter(r => r.status !== 'voided').reduce((s, r) => s + Number(r.total), 0))
      const activeSales = saleRows.filter(r => r.status !== 'voided')
      const saleCount = activeSales.length
      return {
        date: dateStr,
        paymentsByMethod, refundsByMethod,
        expectedCash: round2(cashIn - cashOut),
        sales: saleRows.map(r => ({
          id: Number(r.id), saleCode: String(r.saleCode),
          subtotal: round2(Number(r.subtotal)), discountAmount: round2(Number(r.discountAmount)),
          taxAmount: round2(Number(r.taxAmount)), total: round2(Number(r.total)),
          amountPaid: round2(Number(r.amountPaid)), balanceDue: round2(Number(r.balanceDue)),
          status: String(r.status), customerName: String(r.customerName ?? ''),
          cashierName: r.cashierName ? String(r.cashierName) : null,
          warehouseName: r.warehouseName ? String(r.warehouseName) : null,
          createdAt: new Date(Number(r.createdAt)).toISOString(),
        })),
        refunds: refundsList.map(r => ({
          id: Number(r.id), saleCode: String(r.saleCode), productName: String(r.productName),
          quantity: Number(r.quantity), refundAmount: round2(Number(r.refundAmount)),
          refundMethod: String(r.refundMethod), reason: String(r.reason ?? ''),
          restock: !!r.restock,
          cashierName: r.cashierName ? String(r.cashierName) : null,
          returnedAt: new Date(Number(r.returnedAt)).toISOString(),
        })),
        totals: {
          saleCount,
          revenue,
          avgSale: saleCount > 0 ? round2(revenue / saleCount) : 0,
          discountTotal: round2(activeSales.reduce((s, r) => s + Number(r.discountAmount), 0)),
          taxTotal: round2(activeSales.reduce((s, r) => s + Number(r.taxAmount), 0)),
          collected: round2(activeSales.reduce((s, r) => s + Number(r.amountPaid), 0)),
          outstanding: round2(activeSales.reduce((s, r) => s + Number(r.balanceDue), 0)),
          refunds: round2(refundsList.reduce((s, r) => s + Number(r.refundAmount), 0)),
        },
      }
    },

    /** Payments by method over a range (with per-day matrix for charts). */
    payments: async (
      ctx: AuthContext,
      opts: { from?: unknown; to?: unknown },
    ): Promise<Record<string, unknown>> => {
      const from = parseDateMs(opts.from) ?? Date.now() - 29 * 86400000
      const to = parseDateMs(opts.to) ?? Date.now() + 86400000
      const scope = await saleScopeSql(ctx)
      if (scope.sql === '1=0') return { from, to, byMethod: [], byDay: [], totals: { collected: 0, refunds: 0, net: 0 } }
      const payRows = await dbAll<Record<string, unknown>>(
        `SELECT SP.method, COUNT(*) AS cnt, COALESCE(SUM(SP.amount),0) AS total
        FROM SalePayment SP JOIN Sale S ON S.id = SP.saleId
        WHERE SP.paidAt >= ? AND SP.paidAt < ? AND S.status != 'voided' AND ${scope.sql}
        GROUP BY SP.method ORDER BY SP.method`,
        [from, to, ...scope.params],
      )
      const retRows = await dbAll<Record<string, unknown>>(
        `SELECT R.refundMethod AS method, COUNT(*) AS cnt,
          COALESCE(SUM(R.refundAmount - R.appliedToBalance),0) AS cashOut
        FROM SaleReturn R JOIN Sale S ON S.id = R.saleId
        WHERE R.returnedAt >= ? AND R.returnedAt < ? AND S.status != 'voided' AND ${scope.sql}
        GROUP BY R.refundMethod ORDER BY R.refundMethod`,
        [from, to, ...scope.params],
      )
      const payMap = new Map(payRows.map(r => [String(r.method), { count: Number(r.cnt), total: round2(Number(r.total)) }]))
      for (const r of retRows) {
        const m = String(r.method)
        const cur = payMap.get(m) ?? { count: 0, total: 0 }
        cur.count += Number(r.cnt)
        payMap.set(m, cur)
      }
      const byMethod = Array.from(payMap.entries()).map(([method, v]) => ({ method, ...v }))
      const dayRows = await dbAll<Record<string, unknown>>(
        `SELECT DATE_FORMAT(FROM_UNIXTIME(SP.paidAt / 1000), '%Y-%m-%d') AS day, SP.method,
          COALESCE(SUM(SP.amount),0) AS total
        FROM SalePayment SP JOIN Sale S ON S.id = SP.saleId
        WHERE SP.paidAt >= ? AND SP.paidAt < ? AND S.status != 'voided' AND ${scope.sql}
        GROUP BY day, SP.method ORDER BY day ASC`,
        [from, to, ...scope.params],
      )
      const collected = round2(byMethod.reduce((s, m) => s + m.total, 0))
      const refunds = round2(retRows.reduce((s, r) => s + Number(r.cashOut), 0))
      return {
        from, to, byMethod,
        byDay: dayRows.map(r => ({ day: String(r.day), method: String(r.method), total: round2(Number(r.total)) })),
        totals: { collected, refunds, net: round2(collected - refunds) },
      }
    },

    /** Customer debts (outstanding balances on credit sales). */
    customerDebts: async (ctx: AuthContext): Promise<Record<string, unknown>> => {
      const scope = await saleScopeSql(ctx)
      if (scope.sql === '1=0') return { customers: [], totalOutstanding: 0 }
      const rows = await dbAll<Record<string, unknown>>(
        `SELECT C.id, C.name, C.phone, C.email,
          COUNT(S.id) AS creditSaleCount,
          COALESCE(SUM(S.balanceDue),0) AS debt,
          MAX(S.createdAt) AS newestDebtAt
        FROM Customer C
        JOIN Sale S ON S.customerId = C.id
        WHERE S.status IN ('partial','unpaid') AND S.balanceDue > 0 AND ${scope.sql}
        GROUP BY C.id, C.name, C.phone, C.email
        ORDER BY debt DESC`,
        scope.params,
      )
      const customers = rows.map(r => ({
        customerId: Number(r.id), name: String(r.name), phone: String(r.phone ?? ''), email: String(r.email ?? ''),
        creditSaleCount: Number(r.creditSaleCount), debt: round2(Number(r.debt)),
        newestDebtAt: r.newestDebtAt ? new Date(Number(r.newestDebtAt)).toISOString() : null,
      }))
      return {
        customers,
        totalOutstanding: round2(customers.reduce((s, c) => s + c.debt, 0)),
      }
    },

    /** Returns report: list + aggregates by reason/method over a range. */
    returns: async (
      ctx: AuthContext,
      opts: { from?: unknown; to?: unknown },
    ): Promise<Record<string, unknown>> => {
      const from = parseDateMs(opts.from) ?? Date.now() - 29 * 86400000
      const to = parseDateMs(opts.to) ?? Date.now() + 86400000
      const scope = await saleScopeSql(ctx)
      if (scope.sql === '1=0') return { from, to, list: [], byReason: [], byMethod: [], totals: { count: 0, refunded: 0, qtyReturned: 0, restockedQty: 0 } }
      const rows = await dbAll<Record<string, unknown>>(
        `SELECT R.id, R.saleId, R.quantity, R.unitPrice, R.refundAmount, R.restock, R.reason, R.refundMethod,
          R.appliedToBalance, R.returnedAt, R.notes,
          P.name AS productName, P.sku AS productSku, S.saleCode, S.customerName,
          U.fullName AS cashierName
        FROM SaleReturn R
        JOIN SaleItem I ON I.id = R.saleItemId
        JOIN Product P ON P.id = I.productId
        JOIN Sale S ON S.id = R.saleId
        LEFT JOIN User U ON U.id = S.cashierId
        WHERE R.returnedAt >= ? AND R.returnedAt < ? AND S.status != 'voided' AND ${scope.sql}
        ORDER BY R.returnedAt DESC LIMIT 1000`,
        [from, to, ...scope.params],
      )
      const list = rows.map(r => ({
        id: Number(r.id), saleId: Number(r.saleId), saleCode: String(r.saleCode),
        productName: String(r.productName), productSku: String(r.productSku),
        quantity: Number(r.quantity), unitPrice: round2(Number(r.unitPrice)),
        refundAmount: round2(Number(r.refundAmount)), restock: !!r.restock,
        reason: String(r.reason ?? ''), refundMethod: String(r.refundMethod),
        appliedToBalance: round2(Number(r.appliedToBalance)),
        customerName: String(r.customerName ?? ''),
        cashierName: r.cashierName ? String(r.cashierName) : null,
        notes: String(r.notes ?? ''),
        returnedAt: new Date(Number(r.returnedAt)).toISOString(),
      }))
      const byReason = new Map<string, { count: number; refunded: number; qty: number }>()
      const byMethod = new Map<string, { count: number; refunded: number }>()
      for (const r of list) {
        const reason = byReason.get(r.reason) ?? { count: 0, refunded: 0, qty: 0 }
        reason.count++; reason.refunded = round2(reason.refunded + r.refundAmount); reason.qty += r.quantity
        byReason.set(r.reason, reason)
        const method = byMethod.get(r.refundMethod) ?? { count: 0, refunded: 0 }
        method.count++; method.refunded = round2(method.refunded + r.refundAmount)
        byMethod.set(r.refundMethod, method)
      }
      return {
        from, to, list,
        byReason: Array.from(byReason.entries()).map(([reason, v]) => ({ reason, ...v })),
        byMethod: Array.from(byMethod.entries()).map(([method, v]) => ({ method, ...v })),
        totals: {
          count: list.length,
          refunded: round2(list.reduce((s, r) => s + r.refundAmount, 0)),
          qtyReturned: list.reduce((s, r) => s + r.quantity, 0),
          restockedQty: list.filter(r => r.restock).reduce((s, r) => s + r.quantity, 0),
        },
      }
    },

    /** Sales by cashier over a range. */
    byCashier: async (
      ctx: AuthContext,
      opts: { from?: unknown; to?: unknown },
    ): Promise<Record<string, unknown>> => {
      const from = parseDateMs(opts.from) ?? Date.now() - 29 * 86400000
      const to = parseDateMs(opts.to) ?? Date.now() + 86400000
      const scope = await saleScopeSql(ctx)
      if (scope.sql === '1=0') return { from, to, rows: [] }
      const rows = await dbAll<Record<string, unknown>>(
        `SELECT S.cashierId, U.fullName AS cashierName, U.username AS cashierUsername,
          COUNT(*) AS saleCount,
          COALESCE(SUM(S.total),0) AS revenue,
          COALESCE(AVG(S.total),0) AS avgSale,
          COALESCE(SUM(S.discountAmount),0) AS discounts,
          COALESCE(SUM(S.balanceDue),0) AS outstanding,
          COALESCE(SUM(S.refundedAmount),0) AS refunded
        FROM Sale S
        LEFT JOIN User U ON U.id = S.cashierId
        WHERE S.status != 'voided' AND S.createdAt >= ? AND S.createdAt < ? AND ${scope.sql}
        GROUP BY S.cashierId, U.fullName, U.username
        ORDER BY revenue DESC`,
        [from, to, ...scope.params],
      )
      return {
        from, to,
        rows: rows.map(r => ({
          cashierId: r.cashierId === null ? null : Number(r.cashierId),
          cashierName: r.cashierName ? String(r.cashierName) : 'Unknown',
          cashierUsername: r.cashierUsername ? String(r.cashierUsername) : null,
          saleCount: Number(r.saleCount), revenue: round2(Number(r.revenue)),
          avgSale: round2(Number(r.avgSale)), discounts: round2(Number(r.discounts)),
          outstanding: round2(Number(r.outstanding)), refunded: round2(Number(r.refunded)),
        })),
      }
    },

    /** Sales by customer over a range. */
    byCustomer: async (
      ctx: AuthContext,
      opts: { from?: unknown; to?: unknown },
    ): Promise<Record<string, unknown>> => {
      const from = parseDateMs(opts.from) ?? Date.now() - 29 * 86400000
      const to = parseDateMs(opts.to) ?? Date.now() + 86400000
      const scope = await saleScopeSql(ctx)
      if (scope.sql === '1=0') return { from, to, rows: [] }
      const rows = await dbAll<Record<string, unknown>>(
        `SELECT S.customerId, C.name AS customerName, C.phone AS customerPhone,
          COUNT(*) AS saleCount,
          COALESCE(SUM(S.total),0) AS revenue,
          COALESCE(AVG(S.total),0) AS avgSale,
          COALESCE(SUM(S.balanceDue),0) AS outstanding,
          COALESCE(SUM(S.refundedAmount),0) AS refunded
        FROM Sale S
        LEFT JOIN Customer C ON C.id = S.customerId
        WHERE S.status != 'voided' AND S.createdAt >= ? AND S.createdAt < ? AND ${scope.sql}
        GROUP BY S.customerId, C.name, C.phone
        ORDER BY revenue DESC
        LIMIT 500`,
        [from, to, ...scope.params],
      )
      return {
        from, to,
        rows: rows.map(r => ({
          customerId: r.customerId === null ? null : Number(r.customerId),
          customerName: r.customerName ? String(r.customerName) : String(r.customerPhone ?? ''),
          customerPhone: r.customerPhone ? String(r.customerPhone) : null,
          saleCount: Number(r.saleCount), revenue: round2(Number(r.revenue)),
          avgSale: round2(Number(r.avgSale)), outstanding: round2(Number(r.outstanding)),
          refunded: round2(Number(r.refunded)),
        })),
      }
    },

    /** Purchase spend grouped by time bucket (day by default): Order rows
     *  with type='purchase'. Role-scoped like summary — the same enterprise +
     *  warehouse scoping fragment, aliased to the Order table. */
    purchases: async (
      ctx: AuthContext,
      opts: { from?: unknown; to?: unknown; granularity?: string },
    ): Promise<Record<string, unknown>> => {
      const granularity = (['day', 'week', 'month', 'quarter', 'year'].includes(String(opts.granularity)) ? opts.granularity : 'day') as ReportGranularity
      const from = parseDateMs(opts.from) ?? Date.now() - 29 * 86400000
      const to = parseDateMs(opts.to) ?? Date.now() + 86400000
      const scope = await saleScopeSql(ctx, 'O')
      if (scope.sql === '1=0') return { from, to, granularity, buckets: [], totals: { orderCount: 0, totalAmount: 0 } }
      const bucket = bucketExpr('O', 'createdAt', granularity)
      const rows = await dbAll<Record<string, unknown>>(
        `SELECT ${bucket} AS bucket,
          COUNT(*) AS orderCount,
          COALESCE(SUM(O.totalAmount),0) AS totalAmount
        FROM \`Order\` O
        WHERE O.type = 'purchase' AND O.createdAt >= ? AND O.createdAt < ? AND ${scope.sql}
        GROUP BY bucket ORDER BY bucket ASC`,
        [from, to, ...scope.params],
      )
      const buckets = rows.map(r => ({
        bucket: String(r.bucket),
        orderCount: Number(r.orderCount),
        totalAmount: round2(Number(r.totalAmount)),
      }))
      return {
        from, to, granularity, buckets,
        totals: {
          orderCount: buckets.reduce((s, b) => s + b.orderCount, 0),
          totalAmount: round2(buckets.reduce((s, b) => s + b.totalAmount, 0)),
        },
      }
    },

    /** Expenses grouped by time bucket (day by default) over the Expense
     *  table, with a per-category roll-up. Buckets on spentAt (the business
     *  date). Scoping follows db.expenses.findMany (expenseScopeSql). */
    expenses: async (
      ctx: AuthContext,
      opts: { from?: unknown; to?: unknown; granularity?: string },
    ): Promise<Record<string, unknown>> => {
      const granularity = (['day', 'week', 'month', 'quarter', 'year'].includes(String(opts.granularity)) ? opts.granularity : 'day') as ReportGranularity
      const from = parseDateMs(opts.from) ?? Date.now() - 29 * 86400000
      const to = parseDateMs(opts.to) ?? Date.now() + 86400000
      const scope = await expenseScopeSql(ctx, 'E')
      if (scope.sql === '1=0') {
        return { from, to, granularity, buckets: [], byCategory: [], totals: { expenseCount: 0, totalAmount: 0 } }
      }
      const bucket = bucketExpr('E', 'spentAt', granularity)
      const rows = await dbAll<Record<string, unknown>>(
        `SELECT ${bucket} AS bucket,
          COUNT(*) AS expenseCount,
          COALESCE(SUM(E.amount),0) AS totalAmount
        FROM Expense E
        WHERE E.spentAt >= ? AND E.spentAt < ? AND ${scope.sql}
        GROUP BY bucket ORDER BY bucket ASC`,
        [from, to, ...scope.params],
      )
      const catRows = await dbAll<Record<string, unknown>>(
        `SELECT E.category AS category,
          COUNT(*) AS cnt,
          COALESCE(SUM(E.amount),0) AS totalAmount
        FROM Expense E
        WHERE E.spentAt >= ? AND E.spentAt < ? AND ${scope.sql}
        GROUP BY E.category
        ORDER BY totalAmount DESC`,
        [from, to, ...scope.params],
      )
      const buckets = rows.map(r => ({
        bucket: String(r.bucket),
        expenseCount: Number(r.expenseCount),
        totalAmount: round2(Number(r.totalAmount)),
      }))
      const byCategory = catRows.map(r => ({
        category: String(r.category),
        count: Number(r.cnt),
        totalAmount: round2(Number(r.totalAmount)),
      }))
      return {
        from, to, granularity, buckets, byCategory,
        totals: {
          expenseCount: buckets.reduce((s, b) => s + b.expenseCount, 0),
          totalAmount: round2(byCategory.reduce((s, c) => s + c.totalAmount, 0)),
        },
      }
    },
  },
}

// ─── Register Item (single) ────────────────────────────────

/** Register a single product + initial stock + Lot (source='register_item') in one tx */
export async function registerItem(
  ctx: AuthContext,
  params: {
    enterpriseId: number
    name: string
    sku: string
    description?: string
    categoryId?: number | null
    price?: number
    cost?: number
    unit?: string
    reorderLevel?: number
    isActive?: boolean
    warehouseId: number
    initialStock?: number
    costPerUnit?: number
    supplierName?: string | null
    notes?: string | null
    conditionId?: number | null
    expiryDate?: number | null
  },
): Promise<{ product: Product; stock: Stock | null }> {
  if (ctx.role === 'warehouse_admin') throw new Error('FORBIDDEN')
  if (ctx.role !== 'super_admin' && params.enterpriseId !== ctx.enterpriseId) throw new Error('FORBIDDEN')
  const wh = await orm.warehouse.findUnique({ where: { id: params.warehouseId } })
  if (!wh) throw new Error(`Warehouse #${params.warehouseId} not found`)
  if (!canAccessWarehouse(ctx, wh.enterpriseId, wh.branchId, wh.id)) throw new Error('FORBIDDEN')
  const initialStock = params.initialStock ?? 0

  const result = await orm.$transaction(async (tx) => {
    const p = await tx.product.create({
      data: {
        enterpriseId: params.enterpriseId,
        name: params.name,
        sku: params.sku,
        description: params.description || '',
        categoryId: params.categoryId ?? null,
        price: params.price ?? 0,
        cost: params.cost ?? 0,
        unit: params.unit || 'piece',
        reorderLevel: params.reorderLevel ?? 10,
        isActive: params.isActive ?? true,
      },
    })
    let s: { id: number; productId: number; warehouseId: number; quantity: number; createdAt: Date; updatedAt: Date } | null = null
    if (initialStock > 0) {
      s = await tx.stock.create({
        data: { productId: p.id, warehouseId: params.warehouseId, quantity: initialStock },
      })
      await createLot(tx, ctx, {
        productId: p.id,
        warehouseId: params.warehouseId,
        enterpriseId: params.enterpriseId,
        quantity: initialStock,
        unit: params.unit || p.unit,
        costPerUnit: params.costPerUnit ?? p.cost,
        supplierName: params.supplierName ?? null,
        source: 'register_item',
        sourceRef: `REGISTER-${p.id}`,
        notes: params.notes ?? null,
        conditionId: params.conditionId ?? null,
        expiryDate: parseExpiryMs(params.expiryDate),
      })
    }
    await tx.auditLog.create({
      data: {
        userId: ctx.userId, enterpriseId: params.enterpriseId,
        action: 'register_item', entity: 'Product', entityId: p.id,
        details: `Registered product ${p.name} (${p.sku}) with initial stock ${initialStock} in warehouse #${params.warehouseId}`,
      },
    })
    return { product: p, stock: s }
  })
  return { product: ser(result.product) as Product, stock: result.stock ? ser(result.stock) as Stock : null }
}

// ─── Register Items (bulk — Change 3) ──────────────────────

interface RegisterItemInput {
  name: string
  sku: string
  description?: string
  categoryId?: number | null
  price?: number
  cost?: number
  unit?: string
  reorderLevel?: number
  isActive?: boolean
  quantity: number  // initial stock for this product in the warehouse
  costPerUnit?: number
  supplierName?: string | null
  notes?: string | null
  conditionId?: number | null
  expiryDate?: number | null  // optional lot expiry (epoch ms) — NULL when absent
}

/**
 * Optional top-level supplier/person info for a bulk registration batch.
 * Mirrors the StockInRecorder / StockOutRecorder "person" header — the whole
 * batch is attributed to ONE supplier/person name. `personName` is applied to
 * every Lot's `supplierName` (overriding per-item supplierName when the item
 * does not specify its own). Contact details are folded into the Lot notes.
 */
interface RegisterSupplierInfo {
  personName?: string | null
  personPhone?: string | null
  personEmail?: string | null
  personAddress?: string | null
  notes?: string | null
}

/** Bulk-register products + initial stock + Lots in ONE transaction (Change 3) */
export async function registerItems(
  ctx: AuthContext,
  warehouseId: number,
  items: RegisterItemInput[],
  supplierInfo?: RegisterSupplierInfo,
): Promise<{ products: Product[]; lotsCreated: number }> {
  if (ctx.role === 'warehouse_admin') throw new Error('FORBIDDEN')
  if (items.length === 0) throw new Error('Validation: no items to register')
  const wh = await orm.warehouse.findUnique({ where: { id: warehouseId } })
  if (!wh) throw new Error(`Warehouse #${warehouseId} not found`)
  if (!canAccessWarehouse(ctx, wh.enterpriseId, wh.branchId, wh.id)) throw new Error('FORBIDDEN')
  const enterpriseId = wh.enterpriseId

  // Build a single contact-notes string from the top-level supplier info so
  // every Lot in this batch carries the supplier's contact details.
  const contactBits: string[] = []
  if (supplierInfo?.personPhone) contactBits.push(`Phone: ${supplierInfo.personPhone}`)
  if (supplierInfo?.personEmail) contactBits.push(`Email: ${supplierInfo.personEmail}`)
  if (supplierInfo?.personAddress) contactBits.push(`Address: ${supplierInfo.personAddress}`)
  const contactNotes = contactBits.join(' · ')

  const result = await orm.$transaction(async (tx) => {
    const created: Product[] = []
    let lotsCreated = 0
    for (const item of items) {
      const p = await tx.product.create({
        data: {
          enterpriseId,
          name: item.name,
          sku: item.sku,
          description: item.description || '',
          categoryId: item.categoryId ?? null,
          price: item.price ?? 0,
          cost: item.cost ?? 0,
          unit: item.unit || 'piece',
          reorderLevel: item.reorderLevel ?? 10,
          isActive: item.isActive ?? true,
        },
      })
      if (item.quantity > 0) {
        // Top-level supplier name wins unless the item specifies its own.
        const lotSupplierName = item.supplierName || supplierInfo?.personName || null
        const lotNotesParts: string[] = []
        if (item.notes) lotNotesParts.push(item.notes)
        if (contactNotes) lotNotesParts.push(contactNotes)
        if (supplierInfo?.notes) lotNotesParts.push(supplierInfo.notes)
        await tx.stock.create({
          data: { productId: p.id, warehouseId, quantity: item.quantity },
        })
        await createLot(tx, ctx, {
          productId: p.id,
          warehouseId,
          enterpriseId,
          quantity: item.quantity,
          unit: item.unit || p.unit,
          costPerUnit: item.costPerUnit ?? p.cost,
          supplierName: lotSupplierName,
          source: 'register_item',
          sourceRef: `REGISTER-${p.id}`,
          notes: lotNotesParts.length ? lotNotesParts.join(' | ') : null,
          conditionId: item.conditionId ?? null,
          expiryDate: parseExpiryMs(item.expiryDate),
        })
        lotsCreated++
      }
      created.push(ser(p) as unknown as Product)
    }
    await tx.auditLog.create({
      data: {
        userId: ctx.userId, enterpriseId,
        action: 'register_items', entity: 'Product', entityId: null,
        details: `Bulk-registered ${items.length} product(s) in warehouse #${warehouseId}${supplierInfo?.personName ? ` from ${supplierInfo.personName}` : ''}; ${lotsCreated} lot(s) created`,
      },
    })
    return { products: created, lotsCreated }
  })
  return { products: ser(result.products) as Product[], lotsCreated: result.lotsCreated }
}

// Re-export scoping helpers for use in API routes
export { canAccessEnterprise, canAccessBranch, canAccessWarehouse, canManageUser }
