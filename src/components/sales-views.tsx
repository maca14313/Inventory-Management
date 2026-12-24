'use client'

/**
 * sales-views.tsx — the Sales (POS) / Customers / Reports section.
 *
 * Self-contained client component: it loads its own data via the API
 * (products, warehouses, stock, users, customers, sales) using the shared
 * auth headers, and implements:
 *
 *   SalesSection view="sales"     → POS (New Sale) + Sales History tabs
 *   SalesSection view="customers" → Customer management (with debt aggregates)
 *   SalesSection view="reports"   → Sales summary / profit / best sellers /
 *                                   daily cash closing / payments / debts /
 *                                   returns / by cashier / by customer /
 *                                   slow movers & dead stock
 *
 * Business flow implemented end-to-end:
 *   cart → discounts (line + sale) → tax → payments (multi-method) →
 *   balance due (credit requires a customer) → complete sale → receipt →
 *   add payment (debt collection) → returns (refund or debt reduction,
 *   optional restock) → void (full stock reversal).
 *   Purchase cost captured at stock-in flows through FIFO lots into each
 *   SaleItem.unitCost, so profit figures are accurate.
 */

import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Switch } from '@/components/ui/switch'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  ShoppingBag, Plus, Trash2, Search, Loader2, Printer, ChevronDown, Banknote, CreditCard,
  Landmark, Smartphone, Coins, Undo2, Ban, Receipt, Percent, TrendingUp, TrendingDown,
  Users as UsersIcon, Contact, AlertTriangle, CheckCircle2, Wallet, BarChart3, Package, PackageX,
  ChevronRight, FileText, Pencil, LayoutGrid, List, Truck, FileSpreadsheet,
} from 'lucide-react'
import { exportCsv } from '@/lib/csv'
import {
  BarChart, Bar, LineChart, Line, XAxis, YAxis, CartesianGrid,
  Tooltip as RTooltip, ResponsiveContainer, Legend, PieChart, Pie, Cell,
} from 'recharts'
import { toast } from '@/hooks/use-toast'
import { useAuthStore } from '@/lib/auth-store'
import { apiFetch } from '@/lib/api'
import { hasPermission, type Permission } from '@/lib/rbac'
import { FullModal, Pager, FilterPanel, FilterField, PaginatedCombobox } from '@/components/ims-shared'

// ─── Constants & helpers ─────────────────────────────────────

const BASE = process.env.NEXT_PUBLIC_BASE_PATH || ''

const PAYMENT_METHODS: Array<{ value: string; label: string; icon: React.ComponentType<any> }> = [
  { value: 'cash', label: 'Cash', icon: Banknote },
  { value: 'card', label: 'Card', icon: CreditCard },
  { value: 'bank_transfer', label: 'Bank Transfer', icon: Landmark },
  { value: 'mobile_money', label: 'Mobile Money', icon: Smartphone },
  { value: 'other', label: 'Other', icon: Coins },
]
const methodLabel = (m: string) => PAYMENT_METHODS.find(x => x.value === m)?.label || m

const money = (n: number | undefined | null) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'ETB' }).format(Number(n ?? 0))
const num = (n: number | undefined | null) => new Intl.NumberFormat('en-US').format(Number(n ?? 0))

const PIE_COLORS = ['#10b981', '#3b82f6', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#14b8a6', '#f97316']

const saleStatusBadge = (status: string) => {
  const cls: Record<string, string> = {
    completed: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-400',
    partial: 'bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-400',
    unpaid: 'bg-red-100 text-red-700 dark:bg-red-500/20 dark:text-red-400',
    voided: 'bg-slate-200 text-slate-600 dark:bg-slate-500/20 dark:text-slate-400',
  }
  return <Badge className={`${cls[status] || 'bg-slate-100 text-slate-600'} border-0 text-[11px] font-semibold`}>{status}</Badge>
}

const PER_PAGE = 10
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100

// ─── Types (mirror the API responses) ────────────────────────

interface WH { id: number; enterpriseId: number; branchId: number; name: string; code: string }
interface Ent { id: number; name: string; code: string }
interface Cat { id: number; name: string; enterpriseId: number }
interface Prod { id: number; enterpriseId: number; name: string; sku: string; categoryId: number | null; price: number; cost: number; unit: string; isActive: boolean }
interface StockRow { productId: number; warehouseId: number; quantity: number }
interface Usr { id: number; username: string; fullName: string; role: string }
interface Cust {
  id: number; enterpriseId: number; name: string; phone: string; email: string
  address: string; notes: string; isActive: boolean
  saleCount?: number; totalSpent?: number; debt?: number; lastSaleAt?: string | null
}
interface SaleItem {
  id: number; saleId: number; productId: number; warehouseId: number; quantity: number
  unit: string; unitPrice: number; unitCost: number; discount: number; lineTotal: number
  notes: string; returnedQty?: number
  product?: { id: number; name: string; sku: string; unit: string } | null
}
interface SalePay { id: number; saleId: number; method: string; amount: number; reference: string | null; receivedById: number | null; paidAt: string; receivedBy?: { fullName: string } | null }
interface SaleRet {
  id: number; saleId: number; saleItemId: number; quantity: number; unitPrice: number
  refundAmount: number; restock: boolean; reason: string; refundMethod: string
  appliedToBalance: number; notes: string; returnedAt: string
}
interface TaxCfg {
  id: number; enterpriseId: number; taxKey: string; nameEn: string; nameAm: string
  category: 'direct' | 'indirect'; description: string; rate: number
  rateMode: 'flat' | 'progressive'; bandsJson: string | null; appliesToSale: boolean
  sortOrder: number; isEnabled: boolean; createdAt: string; updatedAt: string
}
interface SaleTaxRow {
  id: number; saleId: number; taxKey: string; nameEn: string; nameAm: string
  category: string; rate: number; base: number; amount: number; createdAt?: string
}
interface Sale {
  id: number; enterpriseId: number; warehouseId: number; saleCode: string
  cashierId: number | null; customerId: number | null; customerName: string
  subtotal: number; discountAmount: number; taxRate: number; taxAmount: number; total: number
  amountPaid: number; balanceDue: number; refundedAmount: number
  status: string; notes: string; voidedAt: string | null; createdAt: string
  warehouse?: { id: number; name: string } | null
  cashier?: { id: number; fullName: string; username: string } | null
  customer?: { id: number; name: string; phone: string } | null
  items?: SaleItem[]; payments?: SalePay[]; returns?: SaleRet[]; taxes?: SaleTaxRow[]
}

// ─── Receipt printing (opens a printable window, mirrors the stock-out print) ──

function printReceipt(sale: Sale) {
  const w = window.open('', '_blank', 'width=420,height=640')
  if (!w) { toast({ title: 'Popup blocked — allow popups to print', variant: 'destructive' }); return }
  const rows = (sale.items || []).map(it => `
    <tr><td>${it.product?.name || 'Item #' + it.productId}</td>
    <td style="text-align:center">${it.quantity}</td>
    <td style="text-align:right">${money(it.unitPrice)}</td>
    <td style="text-align:right">${money(it.lineTotal)}</td></tr>`).join('')
  const pays = (sale.payments || []).map(p => `
    <tr><td>${methodLabel(p.method)}</td><td style="text-align:right">${money(p.amount)}</td></tr>`).join('')
  const rets = (sale.returns || []).map(r => `
    <tr><td>Return: ${r.quantity} × item #${r.saleItemId} (${r.reason})</td><td style="text-align:right">-${money(r.refundAmount)}</td></tr>`).join('')
  const taxRows = (sale.taxes || []).map(t => `
    <tr><td class="muted">${t.nameEn} (${t.nameAm}) — ${t.rate}%</td><td style="text-align:right">${money(t.amount)}</td></tr>`).join('')
  const legacyTaxRow = !(sale.taxes || []).length && sale.taxRate > 0
    ? `<tr><td class="muted">Tax (${sale.taxRate}%)</td><td style="text-align:right">${money(sale.taxAmount)}</td></tr>` : ''
  w.document.write(`<!doctype html><html><head><title>${sale.saleCode}</title><style>
    body{font-family:ui-monospace,monospace;font-size:12px;padding:14px;color:#111}
    h1{font-size:15px;margin:0 0 2px} .muted{color:#555;font-size:11px}
    table{width:100%;border-collapse:collapse;margin:8px 0}
    th,td{padding:3px 4px;vertical-align:top} th{border-bottom:1px solid #999;text-align:left;font-size:11px}
    .tot td{border-top:1px solid #111;padding-top:5px;font-weight:bold}
  </style></head><body>
    <h1>Inventory Management</h1>
    <div class="muted">Sale ${sale.saleCode} · ${new Date(sale.createdAt).toLocaleString()}</div>
    <div class="muted">Cashier: ${sale.cashier?.fullName || '—'} · Customer: ${sale.customerName}</div>
    <div class="muted">Warehouse: ${sale.warehouse?.name || '—'} · Status: ${sale.status}</div>
    <table><thead><tr><th>Item</th><th style="text-align:center">Qty</th><th style="text-align:right">Price</th><th style="text-align:right">Total</th></tr></thead><tbody>${rows}</tbody></table>
    <table>
      <tr><td class="muted">Subtotal</td><td style="text-align:right">${money(sale.subtotal)}</td></tr>
      <tr><td class="muted">Discount</td><td style="text-align:right">-${money(sale.discountAmount)}</td></tr>
      ${taxRows}
      ${legacyTaxRow}
      <tr class="tot"><td>TOTAL</td><td style="text-align:right">${money(sale.total)}</td></tr>
      ${pays}
      <tr><td class="muted">Paid</td><td style="text-align:right">${money(sale.amountPaid)}</td></tr>
      <tr><td class="muted">Balance due</td><td style="text-align:right">${money(sale.balanceDue)}</td></tr>
      ${rets}
      ${sale.refundedAmount > 0 ? `<tr><td class="muted">Refunded</td><td style="text-align:right">-${money(sale.refundedAmount)}</td></tr>` : ''}
    </table>
    <div class="muted" style="margin-top:10px;text-align:center">Thank you for your business!</div>
  </body></html>`)
  w.document.close()
  w.focus()
  setTimeout(() => w.print(), 250)
}

// ─── Shared data loader ──────────────────────────────────────

function useSalesData() {
  const auth = useAuthStore()
  const [warehouses, setWarehouses] = useState<WH[]>([])
  const [products, setProducts] = useState<Prod[]>([])
  const [stock, setStock] = useState<StockRow[]>([])
  const [users, setUsers] = useState<Usr[]>([])
  const [customers, setCustomers] = useState<Cust[]>([])
  const [sales, setSales] = useState<Sale[]>([])
  const [taxes, setTaxes] = useState<TaxCfg[]>([])
  // Reference data for the full-modal picker filters (warehouse → enterprise
  // chips, product → category chips).
  const [enterprises, setEnterprises] = useState<Ent[]>([])
  const [categories, setCategories] = useState<Cat[]>([])
  const [loading, setLoading] = useState(true)
  const taxEidRef = useRef<number | null>(null)

  const stockOf = useCallback((productId: number, warehouseId: number) =>
    stock.find(s => s.productId === productId && s.warehouseId === warehouseId)?.quantity ?? 0, [stock])

  /** Load the enterprise's Ethiopian tax configs (ታክስ). For super_admin an
   *  explicit eid switches the viewed enterprise (remembered for later reloads). */
  const loadTaxes = useCallback(async (eid?: number) => {
    const e = eid ?? taxEidRef.current ?? undefined
    try {
      const t = await apiFetch<TaxCfg[]>(`/taxes${e ? `?eid=${e}` : ''}`)
      setTaxes(Array.isArray(t) ? t : [])
      if (eid !== undefined) taxEidRef.current = eid
    } catch { /* keep the previously loaded list */ }
  }, [])

  const load = useCallback(async (opts?: { salesOnly?: boolean; baseOnly?: boolean }) => {
    const h = { 'Content-Type': 'application/json', ...useAuthStore.getState().getAuthHeaders() }
    const fArr = (url: string) => fetch(`${BASE}/api${url}`, { headers: h })
      .then(async r => { if (!r.ok) return [] as any[]; return r.json() })
      .catch(() => [] as any[])
    const get = async (url: string) => { try { return await apiFetch<any[]>(url) } catch { return [] as any[] } }
    if (opts?.salesOnly) {
      const [s] = await Promise.all([fArr('/sales')])
      setSales(Array.isArray(s) ? s : [])
      return
    }
    if (!opts?.baseOnly) {
      const [s] = await Promise.all([fArr('/sales')])
      setSales(Array.isArray(s) ? s : [])
    }
    const [w, p, st, u, c, e, cat] = await Promise.all([
      get('/warehouses'), get('/products'), get('/stock'), get('/users'), get('/customers'),
      get('/enterprises'), get('/categories'),
    ])
    setWarehouses(Array.isArray(w) ? w : [])
    setProducts(Array.isArray(p) ? p : [])
    setStock(Array.isArray(st) ? st : [])
    setUsers(Array.isArray(u) ? u : [])
    setCustomers(Array.isArray(c) ? c : [])
    setEnterprises(Array.isArray(e) ? e : [])
    setCategories(Array.isArray(cat) ? cat : [])
    loadTaxes()
    setLoading(false)
  }, [loadTaxes])

  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { load() }, [auth.isLoggedIn, auth.userId])

  return { auth, warehouses, products, stock, users, customers, sales, taxes, enterprises, categories, loading, load, loadTaxes, stockOf, setSales }
}

// ─── Sale detail modal (receipt + items + payments + returns + actions) ─────

function SaleDetailModal({
  sale, open, onOpenChange, onPayment, onReturn, onVoid, canEdit, canDelete, refresh,
}: {
  sale: Sale | null
  open: boolean
  onOpenChange: (o: boolean) => void
  onPayment: (s: Sale) => void
  onReturn: (s: Sale) => void
  onVoid: (s: Sale) => void
  canEdit: boolean
  canDelete: boolean
  refresh: () => void
}) {
  if (!sale) return null
  const s = sale
  const total = s.subtotal - s.discountAmount + s.taxAmount
  return (
    <FullModal
      open={open}
      onOpenChange={onOpenChange}
      title={<span className="flex items-center gap-2"><Receipt className="w-5 h-5 text-emerald-600" />{s.saleCode} — {money(s.total)}</span>}
      description={`${new Date(s.createdAt).toLocaleString()} · ${s.warehouse?.name || ''} · Cashier: ${s.cashier?.fullName || '—'} · Customer: ${s.customerName}`}
      toolbar={
        <div className="flex flex-wrap items-center gap-2">
          {saleStatusBadge(s.status)}
          <Button size="sm" variant="outline" onClick={() => printReceipt(s)}><Printer className="w-3.5 h-3.5 mr-1" />Print Receipt</Button>
          {canEdit && s.balanceDue > 0.005 && s.status !== 'voided' && (
            <Button size="sm" className="bg-emerald-600 hover:bg-emerald-700 text-white" onClick={() => onPayment(s)}><Wallet className="w-3.5 h-3.5 mr-1" />Add Payment</Button>
          )}
          {canEdit && s.status !== 'voided' && (
            <Button size="sm" variant="outline" onClick={() => onReturn(s)}><Undo2 className="w-3.5 h-3.5 mr-1" />Return Items</Button>
          )}
          {canDelete && s.status !== 'voided' && !(s.returns || []).length && (
            <Button size="sm" variant="destructive" onClick={() => onVoid(s)}><Ban className="w-3.5 h-3.5 mr-1" />Void Sale</Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => refresh()} className="ml-auto"><ChevronDown className="w-3.5 h-3.5 mr-1 rotate-180" />Refresh</Button>
        </div>
      }
    >
      <div className="grid lg:grid-cols-3 gap-4">
        <div className="lg:col-span-2 space-y-4">
          <Card>
            <CardHeader className="pb-2"><CardTitle className="text-sm">Items</CardTitle></CardHeader>
            <CardContent className="p-0">
              <Table>
                <TableHeader><TableRow>
                  <TableHead>Product</TableHead><TableHead className="text-center">Qty</TableHead>
                  <TableHead className="text-right">Price</TableHead><TableHead className="text-right">Disc</TableHead>
                  <TableHead className="text-right">Line Total</TableHead><TableHead className="text-center">Returned</TableHead>
                </TableRow></TableHeader>
                <TableBody>
                  {(s.items || []).map(it => (
                    <TableRow key={it.id}>
                      <TableCell><div className="font-medium text-xs">{it.product?.name || `Product #${it.productId}`}</div><div className="text-[10px] text-muted-foreground">{it.product?.sku}</div></TableCell>
                      <TableCell className="text-center">{it.quantity} {it.unit}</TableCell>
                      <TableCell className="text-right">{money(it.unitPrice)}</TableCell>
                      <TableCell className="text-right">{it.discount ? money(it.discount) : '—'}</TableCell>
                      <TableCell className="text-right font-medium">{money(it.lineTotal)}</TableCell>
                      <TableCell className="text-center">{it.returnedQty ? <Badge className="bg-orange-100 text-orange-700 dark:bg-orange-500/20 dark:text-orange-400 border-0 text-[10px]">{it.returnedQty}</Badge> : '—'}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
          <div className="grid sm:grid-cols-2 gap-4">
            <Card>
              <CardHeader className="pb-2"><CardTitle className="text-sm">Payments</CardTitle></CardHeader>
              <CardContent className="space-y-1.5">
                {(s.payments || []).map(p => {
                  const PmIcon = PAYMENT_METHODS.find(m => m.value === p.method)?.icon
                  return (
                    <div key={p.id} className="flex items-center justify-between text-xs">
                      <span className="flex items-center gap-1.5">{PmIcon ? <PmIcon className="w-3.5 h-3.5 text-emerald-600" /> : null}{methodLabel(p.method)}{p.reference ? <span className="text-muted-foreground">({p.reference})</span> : null}</span>
                      <span className="font-medium">{money(p.amount)}</span>
                    </div>
                  )
                })}
                {!(s.payments || []).length && <div className="text-xs text-muted-foreground">No payments recorded.</div>}
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="pb-2"><CardTitle className="text-sm">Returns</CardTitle></CardHeader>
              <CardContent className="space-y-1.5">
                {(s.returns || []).map(r => (
                  <div key={r.id} className="flex items-center justify-between text-xs">
                    <span>{r.quantity} × item #{r.saleItemId} · {methodLabel(r.refundMethod)}{r.restock ? ' · restocked' : ''}{r.appliedToBalance > 0 ? ` · ${money(r.appliedToBalance)} to debt` : ''}</span>
                    <span className="font-medium text-red-600">-{money(r.refundAmount)}</span>
                  </div>
                ))}
                {!(s.returns || []).length && <div className="text-xs text-muted-foreground">No returns.</div>}
              </CardContent>
            </Card>
          </div>
        </div>
        <Card className="h-fit">
          <CardHeader className="pb-2"><CardTitle className="text-sm">Totals</CardTitle></CardHeader>
          <CardContent className="space-y-1.5 text-xs">
            <div className="flex justify-between"><span className="text-muted-foreground">Subtotal</span><span>{money(s.subtotal)}</span></div>
            <div className="flex justify-between"><span className="text-muted-foreground">Discount</span><span className="text-red-600">-{money(s.discountAmount)}</span></div>
            {(s.taxes || []).map(t => (
              <div key={t.id} className="flex justify-between" title={t.nameAm}>
                <span className="text-muted-foreground truncate">{t.nameEn} ({t.rate}%)</span><span>{money(t.amount)}</span>
              </div>
            ))}
            {!(s.taxes || []).length && s.taxRate > 0 && (
              <div className="flex justify-between"><span className="text-muted-foreground">Tax ({s.taxRate}%)</span><span>{money(s.taxAmount)}</span></div>
            )}
            <div className="flex justify-between border-t pt-1.5 font-semibold text-sm"><span>Total</span><span>{money(s.total)}</span></div>
            <div className="flex justify-between"><span className="text-muted-foreground">Paid</span><span className="text-emerald-600">{money(s.amountPaid)}</span></div>
            <div className="flex justify-between"><span className="text-muted-foreground">Balance due</span><span className={s.balanceDue > 0 ? 'font-semibold text-amber-600' : ''}>{money(s.balanceDue)}</span></div>
            {s.refundedAmount > 0 && <div className="flex justify-between"><span className="text-muted-foreground">Refunded</span><span className="text-red-600">-{money(s.refundedAmount)}</span></div>}
            {s.notes && <div className="pt-2 text-muted-foreground border-t">Notes: {s.notes}</div>}
            <div className="pt-2 text-[10px] text-muted-foreground">Unit costs captured from FIFO lots at sale time keep the profit report accurate.</div>
          </CardContent>
        </Card>
      </div>
    </FullModal>
  )
}

// ─── Sales — unified Stock-Out-style expandable workflow ─────
//
// 100% mirror of the Stock-Out recorder page:
//   • "+ New Sale" opens a recorder modal (warehouse / customer / walk-in /
//     notes) and pins a DRAFT recorder card at the top of the list.
//   • Expanding a draft shows the same Add-Items section (Pick / Table
//     modes), pending items with remove buttons, and Checkout N / Clear.
//   • Checkout opens the payments + ታክስ (tax) modal; completing POSTs the
//     sale atomically — FIFO costs, stock deduction, taxes, payments and
//     credit balance are handled by the API in one transaction.
//   • Completed sales expand in place exactly like stock-out recorders:
//     items table (paginated), totals + tax breakdown, payments, returns
//     and the full action set (receipt, print, add payment, return, void).

interface DraftItem { tempId: number; productId: number; quantity: number; unit: string; unitPrice: number; discount: number }
interface Draft { draftId: string; seq: number; warehouseId: number; customerId: number | null; walkInName: string; notes: string; items: DraftItem[]; createdAt: number }

/** Items per page inside an expanded sale card (mirrors the stock-out list). */
const SALE_ITEMS_PER_PAGE = 5
/** Products per page in the draft "Table" add-items mode (mirrors stock-out). */
const SALE_PRODUCTS_PER_PAGE = 10
/** Return-reason options for the modal picker. */
const RETURN_REASONS = ['customer_return', 'damaged', 'wrong_item', 'warranty', 'price_adjustment'].map(r => ({ value: r, label: r.replace(/_/g, ' ') }))

function SalesView({ d }: { d: ReturnType<typeof useSalesData> }) {
  const { auth, warehouses, products, customers, users, sales, load, stockOf, taxes, loadTaxes, enterprises, categories } = d
  const canCreate = hasPermission(auth.role as any, 'sales:create' as Permission)
  const canEdit = hasPermission(auth.role as any, 'sales:edit' as Permission)
  const canDelete = hasPermission(auth.role as any, 'sales:delete' as Permission)
  const isSuper = auth.role === 'super_admin'

  // ── Draft recorders (client-side; mirror the stock-out pending model) ──
  const [drafts, setDrafts] = useState<Draft[]>([])
  const [draftSeq, setDraftSeq] = useState(1)

  // ── Expand state — one card open at a time (stock-out behaviour) ──
  const [expanded, setExpanded] = useState<string | number | null>(null)
  const [expandingId, setExpandingId] = useState<string | number | null>(null)
  const [itemsPage, setItemsPage] = useState<Record<string, number>>({})

  // ── Add-items modes (shared across drafts, exactly like stock-out) ──
  const [mode, setMode] = useState<'pic' | 'table'>('pic')
  const [pickSearch, setPickSearch] = useState('')
  const [pickSel, setPickSel] = useState<{ productId: number; qty: number; price: string; disc: string } | null>(null)
  const [rowInputs, setRowInputs] = useState<Record<number, { qty: number; price: string; disc: string }>>({})
  const [prodPage, setProdPage] = useState(1)

  // ── New / edit draft recorder modal ──
  const [draftDlg, setDraftDlg] = useState<{ open: boolean; editing: string | null; warehouseId: string; customerId: string; walkInName: string; notes: string }>({ open: false, editing: null, warehouseId: '', customerId: '', walkInName: '', notes: '' })

  // ── Checkout modal (payments + ታክስ) ──
  const [checkout, setCheckout] = useState<{ draftId: string | null; saleDiscount: string; taxSel: Record<string, { on: boolean; rate: string }>; payments: Array<{ method: string; amount: string; reference: string }>; submitting: boolean } | null>(null)

  // ── Filters (mirror the stock-out filter panel) ──
  const [fSearch, setFSearch] = useState('')
  const [fFrom, setFFrom] = useState('')
  const [fTo, setFTo] = useState('')
  const [fWh, setFWh] = useState('')
  const [fStatus, setFStatus] = useState('')
  const [fCashier, setFCashier] = useState('')
  const [fCust, setFCust] = useState('')
  const [fMethod, setFMethod] = useState('')
  const [fMin, setFMin] = useState('')
  const [fHasReturns, setFHasReturns] = useState(false)
  const [fCreditOnly, setFCreditOnly] = useState(false)
  const [page, setPage] = useState(1)

  // ── Sale detail / payment / return modals ──
  const [detail, setDetail] = useState<Sale | null>(null)
  const [payDlg, setPayDlg] = useState<{ sale: Sale | null; method: string; amount: string; reference: string; submitting: boolean }>({ sale: null, method: 'cash', amount: '', reference: '', submitting: false })
  const [retDlg, setRetDlg] = useState<{ sale: Sale | null; lines: Record<number, { qty: string; restock: boolean }>; refundMethod: string; reason: string; submitting: boolean }>({ sale: null, lines: {}, refundMethod: 'cash', reason: 'customer_return', submitting: false })

  const prodById = useMemo(() => new Map(products.map(p => [String(p.id), p])), [products])
  const activeProducts = useMemo(() => products.filter(p => p.isActive).sort((a, b) => a.name.localeCompare(b.name)), [products])

  // Taxes applicable at POS for a given warehouse: enabled + flagged for POS;
  // for super_admin the warehouse's enterprise decides which set applies.
  const applicableTaxes = useCallback((wh: WH | undefined): TaxCfg[] => {
    const list = taxes.filter(t => t.isEnabled && t.appliesToSale)
    if (isSuper && wh?.enterpriseId) return list.filter(t => t.enterpriseId === wh.enterpriseId)
    return list
  }, [taxes, isSuper])

  // ── Draft item helpers ──
  const inDraft = (dr: Draft, productId: number) => dr.items.filter(i => i.productId === productId).reduce((s, i) => s + i.quantity, 0)
  const availForDraft = (dr: Draft, productId: number) => Math.max(0, stockOf(productId, dr.warehouseId) - inDraft(dr, productId))
  const addDraftItem = (draftId: string, it: Omit<DraftItem, 'tempId'>) =>
    setDrafts(ds => ds.map(dr => dr.draftId === draftId ? { ...dr, items: [...dr.items, { ...it, tempId: Date.now() + Math.floor(Math.random() * 10000) }] } : dr))
  const updateDraftItem = (draftId: string, tempId: number, patch: Partial<DraftItem>) =>
    setDrafts(ds => ds.map(dr => dr.draftId === draftId ? { ...dr, items: dr.items.map(i => i.tempId === tempId ? { ...i, ...patch } : i) } : dr))
  const removeDraftItem = (draftId: string, tempId: number) =>
    setDrafts(ds => ds.map(dr => dr.draftId === draftId ? { ...dr, items: dr.items.filter(i => i.tempId !== tempId) } : dr))
  const clearDraftItems = (draftId: string) =>
    setDrafts(ds => ds.map(dr => dr.draftId === draftId ? { ...dr, items: [] } : dr))
  const removeDraft = (draftId: string) => {
    setDrafts(ds => ds.filter(dr => dr.draftId !== draftId))
    setCheckout(c => (c?.draftId === draftId ? null : c))
    if (expanded === draftId) setExpanded(null)
  }
  const draftSubtotal = (dr: Draft) => round2(dr.items.reduce((s, i) => s + i.unitPrice * i.quantity - i.discount, 0))

  // ── New / edit draft recorder ──
  const openNewDraft = () => {
    const defWh = (auth.warehouseId && warehouses.find(w => w.id === auth.warehouseId)) || warehouses[0]
    setDraftDlg({ open: true, editing: null, warehouseId: defWh ? String(defWh.id) : '', customerId: '', walkInName: '', notes: '' })
  }
  const openEditDraft = (dr: Draft) =>
    setDraftDlg({ open: true, editing: dr.draftId, warehouseId: String(dr.warehouseId), customerId: dr.customerId ? String(dr.customerId) : '', walkInName: dr.walkInName, notes: dr.notes })

  const submitDraftDlg = () => {
    const wid = parseInt(draftDlg.warehouseId, 10)
    if (!wid) { toast({ title: 'Select a warehouse', variant: 'destructive' }); return }
    const custId = draftDlg.customerId ? parseInt(draftDlg.customerId, 10) : null
    if (draftDlg.editing) {
      setDrafts(ds => ds.map(dr => dr.draftId === draftDlg.editing ? { ...dr, warehouseId: wid, customerId: custId, walkInName: draftDlg.walkInName, notes: draftDlg.notes } : dr))
      toast({ title: 'Draft sale updated' })
    } else {
      const seq = draftSeq
      const dr: Draft = { draftId: `draft-${seq}`, seq, warehouseId: wid, customerId: custId, walkInName: draftDlg.walkInName, notes: draftDlg.notes, items: [], createdAt: Date.now() }
      setDrafts(ds => [dr, ...ds])
      setDraftSeq(s => s + 1)
      setExpanded(dr.draftId)
      toast({ title: `Draft sale #D${seq} started`, description: 'Add items, then press Checkout.' })
    }
    setDraftDlg(s => ({ ...s, open: false }))
  }

  // ── Checkout (payments + taxes) ──
  const coDraft = checkout ? drafts.find(x => x.draftId === checkout.draftId) ?? null : null
  const coWh = coDraft ? warehouses.find(w => w.id === coDraft.warehouseId) : undefined
  const coTaxes = applicableTaxes(coWh)
  const coSubtotal = coDraft ? draftSubtotal(coDraft) : 0
  const coDisc = checkout ? Math.max(0, Math.min(round2(Number(checkout.saleDiscount) || 0), coSubtotal)) : 0
  const coBase = Math.max(0, round2(coSubtotal - coDisc))
  const coRows = coTaxes.map(cfg => {
    const sel = checkout?.taxSel[cfg.taxKey]
    const rate = Math.max(0, Math.min(100, Number(sel?.rate) || 0))
    const on = !!sel?.on && rate > 0
    return { cfg, on, rate, amount: on ? round2(coBase * rate / 100) : 0 }
  }).filter(r => r.on)
  const coTax = round2(coRows.reduce((s, r) => s + r.amount, 0))
  const coTotal = round2(coBase + coTax)
  const coPaid = round2((checkout?.payments || []).reduce((s, p) => s + (Number(p.amount) || 0), 0))
  const coChange = round2(Math.max(0, coPaid - coTotal))
  const coBalance = round2(Math.max(0, coTotal - coPaid))
  const coCust = coDraft?.customerId ? customers.find(c => c.id === coDraft.customerId) : undefined

  const openCheckout = async (dr: Draft) => {
    if (!dr.items.length) { toast({ title: 'Add at least one item first', variant: 'destructive' }); return }
    const wh = warehouses.find(w => w.id === dr.warehouseId)
    if (isSuper && wh && taxes.length && taxes[0].enterpriseId !== wh.enterpriseId) {
      await loadTaxes(wh.enterpriseId)
    }
    const list = applicableTaxes(wh)
    const init: Record<string, { on: boolean; rate: string }> = {}
    for (const t of list) init[t.taxKey] = { on: true, rate: String(t.rate) }
    setCheckout({ draftId: dr.draftId, saleDiscount: '0', taxSel: init, payments: [], submitting: false })
  }

  const completeSale = async () => {
    const dr = coDraft
    if (!dr || !checkout) return
    const body = {
      warehouseId: dr.warehouseId,
      items: dr.items.map(i => ({ productId: i.productId, quantity: i.quantity, unitPrice: i.unitPrice, discount: i.discount })),
      customerId: dr.customerId,
      customerName: dr.customerId ? undefined : (dr.walkInName || undefined),
      discountAmount: coDisc,
      taxes: coRows.map(r => ({ taxKey: r.cfg.taxKey, rate: r.rate })),
      payments: (checkout.payments || [])
        .map(p => ({ method: p.method, amount: round2(Number(p.amount) || 0), reference: p.reference || null }))
        .filter(p => p.amount > 0),
      notes: dr.notes,
    }
    setCheckout(c => c ? { ...c, submitting: true } : c)
    try {
      const sale = await apiFetch<Sale>('/sales', { method: 'POST', body: JSON.stringify(body) })
      setDrafts(ds => ds.filter(x => x.draftId !== dr.draftId))
      setCheckout(null)
      await load({ salesOnly: true })
      setDetail(sale)
      toast({ title: `Sale ${sale.saleCode} completed`, description: `Total ${money(sale.total)} · balance ${money(sale.balanceDue)}` })
    } catch (e: any) {
      toast({ title: e.message, variant: 'destructive' })
      setCheckout(c => c ? { ...c, submitting: false } : c)
    }
  }

  // ── Saved-sale filters (mirror stock-out filter semantics) ──
  const filtered = useMemo(() => {
    const q = fSearch.trim().toLowerCase()
    return sales.filter(s => {
      if (q && !s.saleCode.toLowerCase().includes(q) && !(s.customerName || '').toLowerCase().includes(q) && !(s.notes || '').toLowerCase().includes(q)) return false
      if (fStatus && s.status !== fStatus) return false
      if (fWh && String(s.warehouseId) !== fWh) return false
      if (fCashier && String(s.cashierId || '') !== fCashier) return false
      if (fCust && String(s.customerId || '') !== fCust) return false
      if (fMethod && !(s.payments || []).some(p => p.method === fMethod)) return false
      if (fMin && s.total < (Number(fMin) || 0)) return false
      if (fHasReturns && !(s.returns || []).length) return false
      if (fCreditOnly && !(s.balanceDue > 0.005)) return false
      if (fFrom && new Date(s.createdAt).getTime() < new Date(fFrom + 'T00:00:00').getTime()) return false
      if (fTo && new Date(s.createdAt).getTime() > new Date(fTo + 'T23:59:59').getTime()) return false
      return true
    })
  }, [sales, fSearch, fStatus, fWh, fCashier, fCust, fMethod, fMin, fHasReturns, fCreditOnly, fFrom, fTo])
  const totalPages = Math.max(1, Math.ceil(filtered.length / PER_PAGE))
  const safePage = Math.min(page, totalPages)
  const paged = filtered.slice((safePage - 1) * PER_PAGE, safePage * PER_PAGE)
  const activeFilters = [fSearch, fStatus, fWh, fCashier, fCust, fMethod, fMin, fFrom, fTo].filter(Boolean).length + (fHasReturns ? 1 : 0) + (fCreditOnly ? 1 : 0)

  // ── Saved-sale actions (payment / return / void) ──
  const openPay = (s: Sale) => setPayDlg({ sale: s, method: 'cash', amount: String(round2(s.balanceDue)), reference: '', submitting: false })
  const openReturn = (s: Sale) => setRetDlg({ sale: s, lines: {}, refundMethod: 'cash', reason: 'customer_return', submitting: false })

  const submitPayment = async () => {
    const s = payDlg.sale
    if (!s) return
    setPayDlg(p => ({ ...p, submitting: true }))
    try {
      await apiFetch(`/sales/${s.id}/payments`, { method: 'POST', body: JSON.stringify({ method: payDlg.method, amount: round2(Number(payDlg.amount) || 0), reference: payDlg.reference || null }) })
      toast({ title: 'Payment recorded' })
      setPayDlg(p => ({ ...p, sale: null }))
      await load({ salesOnly: true })
    } catch (e: any) { toast({ title: e.message, variant: 'destructive' }) }
    setPayDlg(p => ({ ...p, submitting: false }))
  }

  const submitReturn = async () => {
    const s = retDlg.sale
    if (!s) return
    const items = Object.entries(retDlg.lines)
      .map(([itemId, v]) => ({ saleItemId: parseInt(itemId, 10), quantity: parseInt(v.qty, 10) || 0, restock: v.restock }))
      .filter(l => l.quantity > 0)
    if (!items.length) { toast({ title: 'Set a return quantity for at least one item', variant: 'destructive' }); return }
    setRetDlg(r => ({ ...r, submitting: true }))
    try {
      await apiFetch(`/sales/${s.id}/return`, { method: 'POST', body: JSON.stringify({ items, refundMethod: retDlg.refundMethod, reason: retDlg.reason }) })
      toast({ title: 'Return recorded' })
      setRetDlg(r => ({ ...r, sale: null }))
      await load({ salesOnly: true })
    } catch (e: any) { toast({ title: e.message, variant: 'destructive' }) }
    setRetDlg(r => ({ ...r, submitting: false }))
  }

  const voidSale = async (s: Sale) => {
    if (!confirm(`Void sale ${s.saleCode}? All items are restocked. This cannot be undone.`)) return
    try {
      await apiFetch(`/sales/${s.id}`, { method: 'DELETE' })
      toast({ title: `Sale ${s.saleCode} voided — stock restored` })
      setDetail(null)
      await load({ salesOnly: true })
    } catch (e: any) { toast({ title: e.message, variant: 'destructive' }) }
  }

  const refreshDetail = (id: number) => { apiFetch<Sale>(`/sales/${id}`).then(setDetail).catch(() => {}) }

  // ── Shared picker filter definitions (full modal pickers) ──
  const whFilters = useMemo(() => (enterprises.length > 1 ? [{
    key: 'ent', label: 'Enterprise',
    options: enterprises.map(e => ({ value: String(e.id), label: e.name })),
    match: (it: { value: string }, ov: string) => warehouses.find(w => String(w.id) === it.value)?.enterpriseId === Number(ov),
  }] : []), [enterprises, warehouses])
  const methodItems = PAYMENT_METHODS.map(m => ({ value: m.value, label: m.label }))
  const custPickerItems = customers.filter(c => c.isActive).map(c => ({ value: String(c.id), label: c.name, sublabel: c.phone || undefined, badge: (c.debt ?? 0) > 0 ? `debt ${money(c.debt)}` : undefined }))

  const prodPickerFilters = useCallback((whId: number) => {
    // Scope the category chips to the warehouse's enterprise (super_admin sees
    // every enterprise's categories otherwise — chips would repeat).
    const entId = warehouses.find(w => w.id === whId)?.enterpriseId
    const cats = entId ? categories.filter(c => c.enterpriseId === entId) : categories
    return [
      ...(cats.length ? [{
        key: 'cat', label: 'Category',
        options: cats.map(c => ({ value: String(c.id), label: c.name })),
        match: (it: { value: string }, ov: string) => String(prodById.get(it.value)?.categoryId ?? '') === ov,
      }] : []),
      { key: 'instock', label: 'In stock only', match: (it: { value: string }) => stockOf(Number(it.value), whId) > 0 },
    ]
  }, [categories, prodById, stockOf, warehouses])

  const draftPickerItems = useCallback((whId: number) =>
    activeProducts.map(p => ({ value: String(p.id), label: p.name, sublabel: p.sku, badge: `(${stockOf(p.id, whId)})` })),
    [activeProducts, stockOf])

  const getRowIn = (p: Prod): { qty: number; price: string; disc: string } => rowInputs[p.id] || { qty: 1, price: String(p.price), disc: '0' }
  const updateRowIn = (productId: number, patch: Partial<{ qty: number; price: string; disc: string }>) =>
    setRowInputs(m => ({ ...m, [productId]: { ...(m[productId] || { qty: 1, price: String(prodById.get(String(productId))?.price ?? 0), disc: '0' }), ...patch } }))

  const doPickAdd = (dr: Draft) => {
    if (!pickSel?.productId) { toast({ title: 'Select a product', variant: 'destructive' }); return }
    const prod = prodById.get(String(pickSel.productId))
    if (!prod) return
    const avail = availForDraft(dr, prod.id)
    const qty = pickSel.qty || 1
    if (qty < 1) { toast({ title: 'Qty ≥ 1', variant: 'destructive' }); return }
    if (qty > avail) { toast({ title: `Only ${avail} available at this warehouse`, variant: 'destructive' }); return }
    addDraftItem(dr.draftId, {
      productId: prod.id, quantity: qty, unit: prod.unit,
      unitPrice: round2(Number(pickSel.price ?? prod.price) || prod.price),
      discount: Math.max(0, round2(Number(pickSel.disc) || 0)),
    })
    setPickSel(null)
    setPickSearch('')
  }

  const doRowAdd = (dr: Draft, p: Prod) => {
    const inp = getRowIn(p)
    const avail = availForDraft(dr, p.id)
    if (avail <= 0) { toast({ title: 'Out of stock at this warehouse', variant: 'destructive' }); return }
    if (!inp.qty || inp.qty < 1) { toast({ title: 'Qty ≥ 1', variant: 'destructive' }); return }
    if (inp.qty > avail) { toast({ title: `Only ${avail} available`, variant: 'destructive' }); return }
    addDraftItem(dr.draftId, {
      productId: p.id, quantity: inp.qty, unit: p.unit,
      unitPrice: round2(Number(inp.price) || p.price),
      discount: Math.max(0, round2(Number(inp.disc) || 0)),
    })
    updateRowIn(p.id, { qty: 1, price: String(p.price), disc: '0' })
  }

  const toggleExpand = (id: string | number) => {
    if (expanded === id) { setExpanded(null); return }
    setExpandingId(id)
    setTimeout(() => { setExpanded(id); setExpandingId(null) }, 200)
  }

  // ═══ RENDER ═══
  return (
    <div className="space-y-3">
      {/* ── Header row (stock-out style: stats + New Sale button) ── */}
      <div className="flex items-center justify-between flex-wrap gap-2">
        <span className="text-xs text-muted-foreground">
          {drafts.length > 0 && <span className="font-semibold text-emerald-600">{drafts.length} draft{drafts.length !== 1 ? 's' : ''} in progress · </span>}
          {filtered.length} completed sale{filtered.length !== 1 ? 's' : ''}
        </span>
        <Button size="sm" onClick={openNewDraft} disabled={!canCreate} className="bg-gradient-to-r from-emerald-500 to-emerald-600 text-white h-7 text-xs"><Plus className="w-3 h-3 mr-1" />New Sale</Button>
      </div>
      {!canCreate && <div className="text-[10px] text-muted-foreground">You do not have the sales:create permission — view only.</div>}

      {/* ── Filters (mirrors the stock-out filter panel) ── */}
      <FilterPanel
        activeCount={activeFilters}
        onClear={() => { setFSearch(''); setFFrom(''); setFTo(''); setFWh(''); setFStatus(''); setFCashier(''); setFCust(''); setFMethod(''); setFMin(''); setFHasReturns(false); setFCreditOnly(false); setPage(1) }}
        resultLabel={`${filtered.length} sale(s)`}
      >
        <FilterField label="Search" width="w-44"><div className="relative"><Search className="w-3 h-3 text-muted-foreground absolute left-1.5 top-1/2 -translate-y-1/2" /><Input value={fSearch} onChange={e => { setFSearch(e.target.value); setPage(1) }} placeholder="Code, customer, notes" className="h-8 text-xs pl-6 w-44" /></div></FilterField>
        <FilterField label="Date From" width="w-36"><Input type="date" value={fFrom} onChange={e => { setFFrom(e.target.value); setPage(1) }} className="h-8 text-xs w-36" /></FilterField>
        <FilterField label="Date To" width="w-36"><Input type="date" value={fTo} onChange={e => { setFTo(e.target.value); setPage(1) }} className="h-8 text-xs w-36" /></FilterField>
        <FilterField label="Warehouse" width="w-48"><PaginatedCombobox
          items={warehouses.map(w => ({ value: String(w.id), label: w.name, sublabel: w.code }))}
          value={fWh} onChange={v => { setFWh(v === '_all' ? '' : v); setPage(1) }}
          allLabel="All Warehouses" placeholder="All" modalTitle="Filter by Warehouse"
          filters={whFilters} /></FilterField>
        <FilterField label="Status" width="w-36"><PaginatedCombobox
          items={[{ value: 'completed', label: 'Completed' }, { value: 'partial', label: 'Partial' }, { value: 'unpaid', label: 'Unpaid' }, { value: 'voided', label: 'Voided' }]}
          value={fStatus} onChange={v => { setFStatus(v === '_all' ? '' : v); setPage(1) }}
          allLabel="All Statuses" placeholder="All" modalTitle="Filter by Status" /></FilterField>
        <FilterField label="Cashier" width="w-48"><PaginatedCombobox
          items={users.map(u => ({ value: String(u.id), label: u.fullName, sublabel: u.username }))}
          value={fCashier} onChange={v => { setFCashier(v === '_all' ? '' : v); setPage(1) }}
          allLabel="All Cashiers" placeholder="All" modalTitle="Filter by Cashier" /></FilterField>
        <FilterField label="Customer" width="w-48"><PaginatedCombobox
          items={customers.map(c => ({ value: String(c.id), label: c.name, sublabel: c.phone }))}
          value={fCust} onChange={v => { setFCust(v === '_all' ? '' : v); setPage(1) }}
          allLabel="All Customers" placeholder="All" modalTitle="Filter by Customer" /></FilterField>
        <FilterField label="Payment Method" width="w-40"><PaginatedCombobox
          items={methodItems}
          value={fMethod} onChange={v => { setFMethod(v === '_all' ? '' : v); setPage(1) }}
          allLabel="All Methods" placeholder="All" modalTitle="Filter by Payment Method" /></FilterField>
        <FilterField label="Min Total" width="w-28"><Input type="number" min="0" step="0.01" value={fMin} onChange={e => { setFMin(e.target.value); setPage(1) }} placeholder="0.00" className="h-8 text-xs w-28" /></FilterField>
        <FilterField label="Has Returns" width="w-32"><div className="flex items-center gap-1.5 h-8"><Switch checked={fHasReturns} onCheckedChange={v => { setFHasReturns(v); setPage(1) }} /><span className="text-xs text-muted-foreground">{fHasReturns ? 'Yes' : 'Any'}</span></div></FilterField>
        <FilterField label="Credit Only" width="w-32"><div className="flex items-center gap-1.5 h-8"><Switch checked={fCreditOnly} onCheckedChange={v => { setFCreditOnly(v); setPage(1) }} /><span className="text-xs text-muted-foreground">{fCreditOnly ? 'Yes' : 'Any'}</span></div></FilterField>
      </FilterPanel>

      {/* ── Draft recorder cards (pending sales, stock-out style) ── */}
      {drafts.map(dr => {
        const isExp = expanded === dr.draftId
        const isExpanding = expandingId === dr.draftId
        const wh = warehouses.find(w => w.id === dr.warehouseId)
        const cust = dr.customerId ? customers.find(c => c.id === dr.customerId) : null
        const subtotal = draftSubtotal(dr)
        const key = dr.draftId
        return (
          <Card key={key} className="shadow-sm border-dashed border-emerald-400 dark:border-emerald-600 bg-emerald-50/30 dark:bg-emerald-500/5"><CardContent className="p-2.5">
            <div className="flex items-center justify-between cursor-pointer" onClick={() => toggleExpand(key)}>
              <div className="flex items-center gap-1.5">
                {isExpanding ? <Loader2 className="w-3 h-3 animate-spin text-emerald-500" /> : <ChevronRight className={`w-3.5 h-3.5 text-emerald-500 transition-transform ${isExp ? 'rotate-90' : ''}`} />}
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="text-xs font-semibold">Draft Sale #D{dr.seq}</span>
                  <Badge className="bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-400 border-0 text-[9px] h-4">Draft</Badge>
                  {wh && <Badge className="bg-blue-100 text-blue-700 dark:bg-blue-500/20 dark:text-blue-400 border-0 text-[9px] h-4 gap-0.5"><Package className="w-2.5 h-2.5" />{wh.name}</Badge>}
                  {(cust || dr.walkInName) && <Badge className="bg-violet-100 text-violet-700 dark:bg-violet-500/20 dark:text-violet-400 border-0 text-[9px] h-4 gap-0.5"><UsersIcon className="w-2.5 h-2.5" />{cust?.name || dr.walkInName}</Badge>}
                  <span className="text-[10px] text-muted-foreground">{dr.items.length} item{dr.items.length !== 1 ? 's' : ''}</span>
                </div>
              </div>
              <div className="flex items-center gap-1">
                <span className="text-xs font-bold text-emerald-700 dark:text-emerald-400">{money(subtotal)}</span>
                <Button size="sm" variant="ghost" onClick={e => { e.stopPropagation(); openEditDraft(dr) }} className="h-5 w-5 p-0 text-muted-foreground" title="Edit draft (warehouse / customer / notes)"><Pencil className="w-2.5 h-2.5" /></Button>
                <Button size="sm" variant="ghost" onClick={e => { e.stopPropagation(); if (confirm(`Discard draft sale #D${dr.seq}${dr.items.length ? ` with ${dr.items.length} item(s)` : ''}?`)) removeDraft(dr.draftId) }} className="h-5 w-5 p-0 text-red-500" title="Discard draft"><Trash2 className="w-2.5 h-2.5" /></Button>
              </div>
            </div>

            {isExp && (<div className="mt-2 space-y-2 border-t pt-2">
              {/* draft meta line (mirrors stock-out person info) */}
              <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] text-muted-foreground">
                <span className="flex items-center gap-0.5"><Package className="w-2.5 h-2.5" />{wh?.name || '—'}</span>
                {cust && <span className="flex items-center gap-0.5"><UsersIcon className="w-2.5 h-2.5" />{cust.name}{cust.phone ? ` · ${cust.phone}` : ''}</span>}
                {!cust && dr.walkInName && <span className="flex items-center gap-0.5"><UsersIcon className="w-2.5 h-2.5" />Walk-in: {dr.walkInName}</span>}
                {!cust && !dr.walkInName && <span className="flex items-center gap-0.5"><UsersIcon className="w-2.5 h-2.5" />Walk-in customer</span>}
                {dr.notes && <span className="flex items-center gap-0.5"><FileText className="w-2.5 h-2.5" />{dr.notes}</span>}
              </div>

              {/* ── Draft items table (mobile cards / desktop table) ── */}
              {(() => { const all = dr.items; const tp = Math.max(1, Math.ceil(all.length / SALE_ITEMS_PER_PAGE)); const pg = Math.min(itemsPage[key] || 1, tp); const pagedItems = all.slice((pg - 1) * SALE_ITEMS_PER_PAGE, pg * SALE_ITEMS_PER_PAGE); const totalQty = all.reduce((s, i) => s + i.quantity, 0)
                return (<div>
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider">Items ({all.length}) · Total Qty: {totalQty} · Subtotal: {money(subtotal)}</span>
                    {all.length > 0 && <Button size="sm" variant="outline" onClick={() => printDraftReceipt(dr, warehouses, customers)} className="h-5 text-[10px] gap-0.5"><Printer className="w-2.5 h-2.5" />Print draft</Button>}
                  </div>
                  {all.length > 0 ? (<>
                    {/* Mobile: stacked cards */}
                    <div className="sm:hidden space-y-1.5">
                      {pagedItems.map(it => { const p = prodById.get(String(it.productId))
                        return (<div key={it.tempId} className="rounded-md border p-2 space-y-1 bg-amber-50/50 dark:bg-amber-500/5 border-dashed border-amber-300 dark:border-amber-600">
                          <div className="flex items-center justify-between gap-2"><span className="text-[11px] font-medium truncate">{p?.name || `#${it.productId}`}</span><Badge variant="outline" className="text-[9px] h-4 border-amber-300 text-amber-700 dark:border-amber-600 dark:text-amber-400 shrink-0">Pend</Badge></div>
                          <div className="grid grid-cols-3 gap-1.5">
                            <div><Label className="text-[9px] text-muted-foreground">Qty</Label><Input type="number" min={1} value={it.quantity} onChange={e => updateDraftItem(key, it.tempId, { quantity: Math.max(1, parseInt(e.target.value) || 1) })} className="h-6 text-[11px] px-1.5" /></div>
                            <div><Label className="text-[9px] text-muted-foreground">Price</Label><Input type="number" step="0.01" value={it.unitPrice} onChange={e => updateDraftItem(key, it.tempId, { unitPrice: round2(Number(e.target.value) || 0) })} className="h-6 text-[11px] px-1.5" /></div>
                            <div><Label className="text-[9px] text-muted-foreground">Disc</Label><Input type="number" step="0.01" value={it.discount} onChange={e => updateDraftItem(key, it.tempId, { discount: Math.max(0, round2(Number(e.target.value) || 0)) })} className="h-6 text-[11px] px-1.5" /></div>
                          </div>
                          <div className="flex items-center justify-between pt-0.5 border-t"><span className="text-[11px] font-semibold">{money(it.unitPrice * it.quantity - it.discount)}</span><Button size="sm" variant="ghost" onClick={() => removeDraftItem(key, it.tempId)} className="text-red-500 h-5 w-5 p-0"><Trash2 className="w-2.5 h-2.5" /></Button></div>
                        </div>) })}
                    </div>
                    {/* Desktop: table */}
                    <div className="hidden sm:block rounded-md border overflow-hidden"><Table><TableHeader><TableRow>
                      <TableHead className="h-6 text-[10px]">Product</TableHead><TableHead className="h-6 text-[10px] text-right w-16">Qty</TableHead><TableHead className="h-6 text-[10px] text-right w-24">Price</TableHead><TableHead className="h-6 text-[10px] text-right w-24">Disc</TableHead><TableHead className="h-6 text-[10px] text-right w-24">Line</TableHead><TableHead className="h-6 w-10"></TableHead>
                    </TableRow></TableHeader><TableBody>
                      {pagedItems.map(it => { const p = prodById.get(String(it.productId))
                        return (<TableRow key={it.tempId} className="bg-amber-50/50 dark:bg-amber-500/5 border-dashed">
                          <TableCell className="py-1 text-[11px] font-medium">{p?.name || `#${it.productId}`}</TableCell>
                          <TableCell className="py-1"><Input type="number" min={1} value={it.quantity} onChange={e => updateDraftItem(key, it.tempId, { quantity: Math.max(1, parseInt(e.target.value) || 1) })} className="h-5 text-[11px] w-16 text-right" /></TableCell>
                          <TableCell className="py-1"><Input type="number" step="0.01" value={it.unitPrice} onChange={e => updateDraftItem(key, it.tempId, { unitPrice: round2(Number(e.target.value) || 0) })} className="h-5 text-[11px] w-24 text-right" /></TableCell>
                          <TableCell className="py-1"><Input type="number" step="0.01" value={it.discount} onChange={e => updateDraftItem(key, it.tempId, { discount: Math.max(0, round2(Number(e.target.value) || 0)) })} className="h-5 text-[11px] w-24 text-right" /></TableCell>
                          <TableCell className="py-1 text-[11px] text-right font-medium">{money(it.unitPrice * it.quantity - it.discount)}</TableCell>
                          <TableCell className="py-1 text-right"><Button size="sm" variant="ghost" onClick={() => removeDraftItem(key, it.tempId)} className="text-red-500 h-4 w-4 p-0"><Trash2 className="w-2.5 h-2.5" /></Button></TableCell>
                        </TableRow>) })}
                    </TableBody></Table></div>
                    <Pager page={pg} totalPages={tp} onPageChange={p_ => setItemsPage(m => ({ ...m, [key]: p_ }))} />
                  </>) : <div className="text-[10px] text-muted-foreground text-center py-2">No items yet — add items below</div>}
                </div>)})()}

              {/* Checkout / Clear (mirrors stock-out Submit / Clear) */}
              {dr.items.length > 0 && (
                <div className="flex items-center gap-1.5">
                  <Button size="sm" onClick={() => openCheckout(dr)} className="bg-emerald-600 hover:bg-emerald-700 text-white h-6 text-[11px]"><Wallet className="w-2.5 h-2.5 mr-0.5" />Checkout {dr.items.length}</Button>
                  <Button size="sm" variant="ghost" onClick={() => clearDraftItems(dr.draftId)} className="h-6 text-[11px] text-muted-foreground">Clear</Button>
                </div>
              )}

              {/* ── Add Items section (mirrors stock-out, with price columns) ── */}
              <div className="bg-muted/30 rounded-md p-2">
                <div className="flex items-center justify-between mb-1.5">
                  <span className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider">Add Items</span>
                  <div className="flex items-center bg-muted rounded-md p-0.5">
                    <button onClick={() => setMode('pic')} className={`px-1.5 py-0.5 rounded text-[10px] font-medium transition ${mode === 'pic' ? 'bg-white dark:bg-slate-700 text-emerald-600 dark:text-emerald-400 shadow-sm' : 'text-muted-foreground'}`}><LayoutGrid className="w-2.5 h-2.5 inline mr-0.5" />Pick</button>
                    <button onClick={() => setMode('table')} className={`px-1.5 py-0.5 rounded text-[10px] font-medium transition ${mode === 'table' ? 'bg-white dark:bg-slate-700 text-emerald-600 dark:text-emerald-400 shadow-sm' : 'text-muted-foreground'}`}><List className="w-2.5 h-2.5 inline mr-0.5" />Table</button>
                  </div>
                </div>

                {mode === 'pic' ? (
                  (() => {
                    const sel = pickSel || { productId: 0, qty: 1, price: '', disc: '0' }
                    const selProd = sel.productId ? prodById.get(String(sel.productId)) : undefined
                    const items = draftPickerItems(dr.warehouseId)
                    return (<div className="space-y-1.5">
                      <div className="relative"><Search className="w-3 h-3 text-muted-foreground absolute left-2 top-1/2 -translate-y-1/2" /><Input placeholder="Filter products..." value={pickSearch} onChange={e => setPickSearch(e.target.value)} className="h-6 text-[11px] pl-7" /></div>
                      {/* Mobile: stacked form */}
                      <div className="sm:hidden rounded-md border border-dashed border-emerald-300 dark:border-emerald-700 p-2 space-y-1.5">
                        <PaginatedCombobox
                          items={items}
                          value={sel.productId ? String(sel.productId) : ''}
                          onChange={v => setPickSel({ productId: parseInt(v), qty: 1, price: String(prodById.get(v)?.price ?? ''), disc: '0' })}
                          placeholder="Select product..."
                          modalTitle="Select Product"
                          modalDescription="Search by name or SKU — filter by category or in-stock only."
                          filters={prodPickerFilters(dr.warehouseId)}
                          size="sm"
                        />
                        <div className="grid grid-cols-3 gap-1.5">
                          <div><Label className="text-[9px] text-muted-foreground">Qty (max {sel.productId ? availForDraft(dr, sel.productId) : '—'})</Label><Input type="number" min={1} value={sel.qty || 1} onChange={e => setPickSel({ ...sel, qty: parseInt(e.target.value) || 1 })} className="h-7 text-[11px] text-right" /></div>
                          <div><Label className="text-[9px] text-muted-foreground">Price</Label><Input type="number" step="0.01" value={sel.price} onChange={e => setPickSel({ ...sel, price: e.target.value })} placeholder={selProd ? String(selProd.price) : '0.00'} className="h-7 text-[11px] text-right" /></div>
                          <div><Label className="text-[9px] text-muted-foreground">Line disc</Label><Input type="number" step="0.01" value={sel.disc} onChange={e => setPickSel({ ...sel, disc: e.target.value })} className="h-7 text-[11px] text-right" /></div>
                        </div>
                        <Button size="sm" disabled={!sel.productId || availForDraft(dr, sel.productId) <= 0} onClick={() => doPickAdd(dr)} className="h-7 text-[11px] bg-emerald-600 text-white w-full"><Plus className="w-3 h-3 mr-1" />Add to draft</Button>
                      </div>
                      {/* Desktop: table row */}
                      <div className="hidden sm:block rounded-md border overflow-hidden"><Table><TableHeader><TableRow>
                        <TableHead className="h-5 text-[10px]">Product</TableHead><TableHead className="h-5 text-[10px] text-right w-16">In Stock</TableHead><TableHead className="h-5 text-[10px] text-right w-20">Qty</TableHead><TableHead className="h-5 text-[10px] text-right w-24">Price</TableHead><TableHead className="h-5 text-[10px] text-right w-20">Line disc</TableHead><TableHead className="h-5 w-10"></TableHead>
                      </TableRow></TableHeader><TableBody><TableRow className="border-dashed border-b-emerald-300 dark:border-b-emerald-700">
                        <TableCell className="py-0.5">
                          <PaginatedCombobox
                            items={items}
                            value={sel.productId ? String(sel.productId) : ''}
                            onChange={v => setPickSel({ productId: parseInt(v), qty: 1, price: String(prodById.get(v)?.price ?? ''), disc: '0' })}
                            placeholder="Select product..."
                            modalTitle="Select Product"
                            modalDescription="Search by name or SKU — filter by category or in-stock only."
                            filters={prodPickerFilters(dr.warehouseId)}
                            size="xs"
                          />
                        </TableCell>
                        <TableCell className="py-0.5 text-[11px] text-right font-mono">{sel.productId ? <span className={availForDraft(dr, sel.productId) > 0 ? 'text-emerald-600' : 'text-red-500'}>{availForDraft(dr, sel.productId)}</span> : '—'}</TableCell>
                        <TableCell className="py-0.5"><Input type="number" min={1} value={sel.qty || 1} onChange={e => setPickSel({ ...sel, qty: parseInt(e.target.value) || 1 })} className="h-5 text-[11px] w-20 text-right" /></TableCell>
                        <TableCell className="py-0.5"><Input type="number" step="0.01" value={sel.price} onChange={e => setPickSel({ ...sel, price: e.target.value })} placeholder={selProd ? String(selProd.price) : '0.00'} className="h-5 text-[11px] w-24 text-right" /></TableCell>
                        <TableCell className="py-0.5"><Input type="number" step="0.01" value={sel.disc} onChange={e => setPickSel({ ...sel, disc: e.target.value })} className="h-5 text-[11px] w-20 text-right" /></TableCell>
                        <TableCell className="py-0.5 text-right"><Button size="sm" disabled={!sel.productId || availForDraft(dr, sel.productId) <= 0} onClick={() => doPickAdd(dr)} className="h-5 text-[10px] bg-emerald-600 text-white px-1.5"><Plus className="w-2.5 h-2.5" /></Button></TableCell>
                      </TableRow></TableBody></Table></div>
                    </div>)
                  })()
                ) : (
                  // ── Table mode: each product = its own row, paginated ──
                  (() => {
                    const q = pickSearch.trim().toLowerCase()
                    const list = activeProducts.filter(p => !q || p.name.toLowerCase().includes(q) || p.sku.toLowerCase().includes(q))
                    const tp = Math.max(1, Math.ceil(list.length / SALE_PRODUCTS_PER_PAGE)); const sp = Math.min(prodPage, tp)
                    const pagedProds = list.slice((sp - 1) * SALE_PRODUCTS_PER_PAGE, sp * SALE_PRODUCTS_PER_PAGE)
                    return (<div>
                      <div className="relative mb-1.5"><Search className="w-3 h-3 text-muted-foreground absolute left-2 top-1/2 -translate-y-1/2" /><Input placeholder="Filter products..." value={pickSearch} onChange={e => { setPickSearch(e.target.value); setProdPage(1) }} className="h-6 text-[11px] pl-7" /></div>
                      {/* Mobile: stacked cards */}
                      <div className="sm:hidden space-y-1.5">
                        {pagedProds.map(prod => { const inp = getRowIn(prod); const stk = availForDraft(dr, prod.id)
                          return (<div key={prod.id} className="rounded-md border p-2 space-y-1.5">
                            <div className="flex items-center justify-between gap-2"><div className="text-[11px] min-w-0"><span className="font-medium">{prod.name}</span> <span className="text-muted-foreground font-mono text-[10px]">{prod.sku}</span></div><span className={`text-[11px] font-mono font-semibold shrink-0 ${stk > 0 ? 'text-emerald-600' : 'text-red-500'}`}>{stk}</span></div>
                            <div className="grid grid-cols-3 gap-1.5">
                              <div><Label className="text-[9px] text-muted-foreground">Qty</Label><Input type="number" min={1} max={stk} value={inp.qty} onChange={e => updateRowIn(prod.id, { qty: parseInt(e.target.value) || 1 })} className="h-6 text-[11px] text-right" /></div>
                              <div><Label className="text-[9px] text-muted-foreground">Price</Label><Input type="number" step="0.01" value={inp.price} onChange={e => updateRowIn(prod.id, { price: e.target.value })} className="h-6 text-[11px] text-right" /></div>
                              <div><Label className="text-[9px] text-muted-foreground">Disc</Label><Input type="number" step="0.01" value={inp.disc} onChange={e => updateRowIn(prod.id, { disc: e.target.value })} className="h-6 text-[11px] text-right" /></div>
                            </div>
                            <Button size="sm" disabled={stk <= 0} onClick={() => doRowAdd(dr, prod)} className="h-6 text-[10px] bg-emerald-600 text-white w-full"><Plus className="w-3 h-3 mr-1" />Add</Button>
                          </div>) })}
                      </div>
                      {/* Desktop: table */}
                      <div className="hidden sm:block rounded-md border overflow-hidden"><Table><TableHeader><TableRow>
                        <TableHead className="h-5 text-[10px]">Product</TableHead><TableHead className="h-5 text-[10px] text-right w-16">Avail</TableHead><TableHead className="h-5 text-[10px] text-right w-20">Qty</TableHead><TableHead className="h-5 text-[10px] text-right w-24">Price</TableHead><TableHead className="h-5 text-[10px] text-right w-20">Line disc</TableHead><TableHead className="h-5 w-10"></TableHead>
                      </TableRow></TableHeader><TableBody>
                        {pagedProds.map(prod => { const inp = getRowIn(prod); const stk = availForDraft(dr, prod.id)
                          return (<TableRow key={prod.id}>
                            <TableCell className="py-0.5 text-[11px]"><span className="font-medium">{prod.name}</span> <span className="text-muted-foreground font-mono text-[10px]">{prod.sku}</span></TableCell>
                            <TableCell className="py-0.5 text-[11px] text-right font-mono"><span className={stk > 0 ? 'text-emerald-600' : 'text-red-500'}>{stk}</span></TableCell>
                            <TableCell className="py-0.5"><Input type="number" min={1} max={stk} value={inp.qty} onChange={e => updateRowIn(prod.id, { qty: parseInt(e.target.value) || 1 })} className="h-5 text-[11px] w-20 text-right" /></TableCell>
                            <TableCell className="py-0.5"><Input type="number" step="0.01" value={inp.price} onChange={e => updateRowIn(prod.id, { price: e.target.value })} className="h-5 text-[11px] w-24 text-right" /></TableCell>
                            <TableCell className="py-0.5"><Input type="number" step="0.01" value={inp.disc} onChange={e => updateRowIn(prod.id, { disc: e.target.value })} className="h-5 text-[11px] w-20 text-right" /></TableCell>
                            <TableCell className="py-0.5 text-right"><Button size="sm" disabled={stk <= 0} onClick={() => doRowAdd(dr, prod)} className="h-5 text-[10px] bg-emerald-600 text-white px-1.5"><Plus className="w-2.5 h-2.5" /></Button></TableCell>
                          </TableRow>) })}
                      </TableBody></Table></div>
                      <Pager page={sp} totalPages={tp} onPageChange={setProdPage} />
                    </div>)
                  })()
                )}
              </div>
            </div>)}
          </CardContent></Card>
        )
      })}

      {/* ── Completed sale cards (expandable, stock-out style) ── */}
      {paged.length === 0 && drafts.length === 0 && <div className="text-center text-sm text-muted-foreground py-8">No sales match the filters.</div>}
      {paged.map(s => { const isExp = expanded === s.id; const isExpanding = expandingId === s.id; const allItems = s.items || []; const itemCount = allItems.length
        return (<Card key={s.id} className="shadow-sm"><CardContent className="p-2.5">
          <div className="flex items-center justify-between cursor-pointer" onClick={() => toggleExpand(s.id)}>
            <div className="flex items-center gap-1.5">{isExpanding ? <Loader2 className="w-3 h-3 animate-spin text-emerald-500" /> : <ChevronRight className={`w-3.5 h-3.5 text-emerald-500 transition-transform ${isExp ? 'rotate-90' : ''}`} />}
              <div className="flex items-center gap-1.5 flex-wrap"><span className="font-mono text-xs font-semibold">{s.saleCode}</span>{s.customerName && s.customerName !== s.saleCode && <span className="text-xs font-semibold">{s.customerName}</span>}{saleStatusBadge(s.status)}<span className="text-[10px] text-muted-foreground">{itemCount} item{itemCount !== 1 ? 's' : ''}</span></div>
            </div>
            <div className="flex items-center gap-1">
              <span className="text-xs font-bold">{money(s.total)}</span>
              <span className="text-[10px] text-muted-foreground">{new Date(s.createdAt).toLocaleDateString()}</span>
              <Button size="sm" variant="ghost" onClick={e => { e.stopPropagation(); setDetail(s) }} className="h-5 w-5 p-0 text-emerald-600" title="Receipt details"><Receipt className="w-2.5 h-2.5" /></Button>
              <Button size="sm" variant="ghost" onClick={e => { e.stopPropagation(); printReceipt(s) }} className="h-5 w-5 p-0 text-muted-foreground" title="Print receipt"><Printer className="w-2.5 h-2.5" /></Button>
            </div>
          </div>
          {isExp && (<div className="mt-2 space-y-2 border-t pt-2">
            <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] text-muted-foreground">
              <span className="flex items-center gap-0.5"><Package className="w-2.5 h-2.5" />{s.warehouse?.name || '—'}</span>
              <span className="flex items-center gap-0.5"><UsersIcon className="w-2.5 h-2.5" />{s.cashier?.fullName || '—'}</span>
              {s.notes && <span className="flex items-center gap-0.5"><FileText className="w-2.5 h-2.5" />{s.notes}</span>}
              <span className="flex items-center gap-0.5">{new Date(s.createdAt).toLocaleString()}</span>
            </div>

            {/* ── Items (mobile: stacked cards / desktop: table), paginated ── */}
            {(() => { const tp = Math.max(1, Math.ceil(allItems.length / SALE_ITEMS_PER_PAGE)); const pg = Math.min(itemsPage[s.id] || 1, tp)
              const pagedItems = allItems.slice((pg - 1) * SALE_ITEMS_PER_PAGE, pg * SALE_ITEMS_PER_PAGE)
              const totalQty = allItems.reduce((sum, it) => sum + it.quantity, 0)
              return (<div>
                <div className="flex items-center justify-between mb-1">
                  <span className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider">Items ({itemCount}) · Total Qty: {totalQty}</span>
                </div>
                {itemCount > 0 ? (<>
                  {/* Mobile: stacked cards */}
                  <div className="sm:hidden space-y-1.5">
                    {pagedItems.map(it => (
                      <div key={it.id} className="rounded-md border p-2 space-y-1">
                        <div className="flex items-center justify-between gap-2"><span className="text-[11px] font-medium truncate">{it.product?.name || `#${it.productId}`}</span>{(it.returnedQty || 0) > 0 && <Badge className="bg-orange-100 text-orange-700 dark:bg-orange-500/20 dark:text-orange-400 border-0 text-[9px] h-4 shrink-0">Ret {it.returnedQty}</Badge>}</div>
                        <div className="grid grid-cols-2 gap-x-2 gap-y-0.5 text-[11px]">
                          <div><span className="text-muted-foreground">Qty: </span><span className="font-mono">{it.quantity}</span> {it.unit}</div>
                          <div><span className="text-muted-foreground">Price: </span>{money(it.unitPrice)}</div>
                          <div><span className="text-muted-foreground">Disc: </span>{it.discount ? money(it.discount) : '—'}</div>
                          <div><span className="text-muted-foreground">Line: </span><span className="font-semibold">{money(it.lineTotal)}</span></div>
                        </div>
                      </div>
                    ))}
                  </div>
                  {/* Desktop: table */}
                  <div className="hidden sm:block rounded-md border overflow-hidden"><Table><TableHeader><TableRow>
                    <TableHead className="h-6 text-[10px]">Product</TableHead><TableHead className="h-6 text-[10px] text-right w-14">Qty</TableHead>
                    <TableHead className="h-6 text-[10px] text-right w-20">Price</TableHead><TableHead className="h-6 text-[10px] text-right w-20">Disc</TableHead>
                    <TableHead className="h-6 text-[10px] text-right w-24">Line total</TableHead><TableHead className="h-6 text-[10px] text-center w-16">Returned</TableHead>
                  </TableRow></TableHeader><TableBody>
                    {pagedItems.map(it => (
                      <TableRow key={it.id}>
                        <TableCell className="py-1 text-[11px] font-medium">{it.product?.name || `#${it.productId}`}</TableCell>
                        <TableCell className="py-1 text-[11px] text-right font-mono">{it.quantity}</TableCell>
                        <TableCell className="py-1 text-[11px] text-right">{money(it.unitPrice)}</TableCell>
                        <TableCell className="py-1 text-[11px] text-right text-muted-foreground">{it.discount ? money(it.discount) : '—'}</TableCell>
                        <TableCell className="py-1 text-[11px] text-right font-medium">{money(it.lineTotal)}</TableCell>
                        <TableCell className="py-1 text-center">{(it.returnedQty || 0) > 0 ? <Badge className="bg-orange-100 text-orange-700 dark:bg-orange-500/20 dark:text-orange-400 border-0 text-[9px] h-4">{it.returnedQty}</Badge> : <span className="text-[10px] text-muted-foreground">—</span>}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody></Table></div>
                  <Pager page={pg} totalPages={tp} onPageChange={p_ => setItemsPage(m => ({ ...m, [s.id]: p_ }))} />
                </>) : <div className="text-[10px] text-muted-foreground text-center py-2">No items</div>}
              </div>)})()}

            {/* ── Totals ── */}
            <div className="bg-muted/30 rounded-md p-2.5 space-y-1 text-xs">
              <div className="flex justify-between"><span className="text-muted-foreground">Subtotal</span><span>{money(s.subtotal)}</span></div>
              <div className="flex justify-between"><span className="text-muted-foreground">Discount</span><span className="text-red-600">-{money(s.discountAmount)}</span></div>
              {(s.taxes || []).map(t => (
                <div key={t.id} className="flex justify-between" title={t.nameAm}>
                  <span className="text-muted-foreground truncate">{t.nameEn} ({t.rate}%)</span><span>{money(t.amount)}</span>
                </div>
              ))}
              {!(s.taxes || []).length && s.taxRate > 0 && (
                <div className="flex justify-between"><span className="text-muted-foreground">Tax ({s.taxRate}%)</span><span>{money(s.taxAmount)}</span></div>
              )}
              <div className="flex justify-between border-t pt-1 font-semibold"><span>Total</span><span>{money(s.total)}</span></div>
              <div className="flex justify-between"><span className="text-muted-foreground">Paid</span><span className="text-emerald-600">{money(s.amountPaid)}</span></div>
              {s.balanceDue > 0 && <div className="flex justify-between"><span className="text-muted-foreground">Balance due</span><span className="text-amber-600 font-semibold">{money(s.balanceDue)}</span></div>}
              {s.refundedAmount > 0 && <div className="flex justify-between"><span className="text-muted-foreground">Refunded</span><span className="text-red-600">-{money(s.refundedAmount)}</span></div>}
            </div>

            {/* ── Payments ── */}
            {!!(s.payments || []).length && (
              <div>
                <span className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider">Payments ({s.payments!.length})</span>
                <div className="mt-1 space-y-0.5">
                  {(s.payments || []).map(p => (
                    <div key={p.id} className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="flex items-center gap-1 truncate">{methodLabel(p.method)}{p.reference ? <span className="text-muted-foreground">({p.reference})</span> : null}</span>
                      <span className="flex items-center gap-2 shrink-0"><span className="text-[9px] text-muted-foreground">{new Date(p.paidAt).toLocaleDateString()}</span><span className="font-medium">{money(p.amount)}</span></span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* ── Returns ── */}
            {!!(s.returns || []).length && (
              <div>
                <span className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider">Returns ({s.returns!.length})</span>
                <div className="mt-1 space-y-0.5">
                  {(s.returns || []).map(r => {
                    const it = allItems.find(i => i.id === r.saleItemId)
                    return (
                      <div key={r.id} className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="truncate">{r.quantity} × {it?.product?.name || `#${r.saleItemId}`} · <span className="text-muted-foreground">{r.reason.replace(/_/g, ' ')}</span>{r.restock && <Badge className="ml-1 bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-400 border-0 text-[9px] h-4">restocked</Badge>}</span>
                        <span className="font-medium text-red-600 shrink-0">-{money(r.refundAmount)}</span>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}

            {/* ── Actions ── */}
            <div className="flex flex-wrap gap-1.5">
              <Button size="sm" variant="outline" onClick={e => { e.stopPropagation(); printReceipt(s) }} className="h-6 text-[10px] px-1.5"><Printer className="w-2.5 h-2.5 mr-0.5" />Print receipt</Button>
              <Button size="sm" variant="outline" onClick={e => { e.stopPropagation(); setDetail(s) }} className="h-6 text-[10px] px-1.5"><Receipt className="w-2.5 h-2.5 mr-0.5" />Receipt</Button>
              {canEdit && s.balanceDue > 0.005 && s.status !== 'voided' && <Button size="sm" variant="outline" onClick={e => { e.stopPropagation(); openPay(s) }} className="h-6 text-[10px] px-1.5 text-emerald-600 border-emerald-300 dark:border-emerald-700"><Wallet className="w-2.5 h-2.5 mr-0.5" />Add payment</Button>}
              {canEdit && s.status !== 'voided' && <Button size="sm" variant="outline" onClick={e => { e.stopPropagation(); openReturn(s) }} className="h-6 text-[10px] px-1.5 text-amber-600 border-amber-300 dark:border-amber-700"><Undo2 className="w-2.5 h-2.5 mr-0.5" />Return</Button>}
              {canDelete && s.status !== 'voided' && !(s.returns || []).length && <Button size="sm" variant="outline" onClick={e => { e.stopPropagation(); voidSale(s) }} className="h-6 text-[10px] px-1.5 text-red-600 border-red-300 dark:border-red-700"><Ban className="w-2.5 h-2.5 mr-0.5" />Void</Button>}
            </div>
          </div>)}
        </CardContent></Card>)
      })}
      <Pager page={safePage} totalPages={totalPages} onPageChange={setPage} total={filtered.length} />

      {/* ── New / edit draft recorder modal (mirrors the stock-out recorder dialog) ── */}
      <FullModal open={draftDlg.open} onOpenChange={o => setDraftDlg(s => ({ ...s, open: o }))}
        title={<span className="flex items-center gap-2"><ShoppingBag className="w-5 h-5 text-emerald-600" />{draftDlg.editing ? 'Edit Draft Sale' : 'New Sale — Draft Recorder'}</span>}
        description="Choose the warehouse and the customer (or a walk-in name), then add items in the list — exactly like a stock-out recorder."
        widthClass="max-w-lg">
        <div className="space-y-3">
          <div><Label className="text-xs">Warehouse *</Label>
            <PaginatedCombobox
              items={warehouses.map(w => ({ value: String(w.id), label: w.name, sublabel: w.code }))}
              value={draftDlg.warehouseId}
              onChange={v => setDraftDlg(s => ({ ...s, warehouseId: v }))}
              placeholder="Select warehouse..."
              modalTitle="Select Warehouse"
              modalDescription="The warehouse decides which enterprise's taxes (ታክስ) apply at checkout."
              filters={whFilters}
            /></div>
          <div><Label className="text-xs">Customer</Label>
            <PaginatedCombobox
              items={custPickerItems}
              value={draftDlg.customerId}
              onChange={v => setDraftDlg(s => ({ ...s, customerId: v === '' ? '' : v, walkInName: v === '' ? s.walkInName : '' }))}
              placeholder="Walk-in (no customer)"
              noneLabel="Walk-in (no customer)"
              modalTitle="Select Customer"
              modalDescription="Credit sales (balance due) require a registered customer."
              filters={[
                { key: 'debt', label: 'Has debt only', match: it => (customers.find(c => String(c.id) === it.value)?.debt ?? 0) > 0 },
              ]}
            /></div>
          <div><Label className="text-xs">Walk-in name (optional)</Label>
            <Input value={draftDlg.walkInName} onChange={e => setDraftDlg(s => ({ ...s, walkInName: e.target.value }))} placeholder="e.g. Jane" className="h-9 text-xs" disabled={!!draftDlg.customerId} /></div>
          <div><Label className="text-xs">Notes</Label>
            <Textarea value={draftDlg.notes} onChange={e => setDraftDlg(s => ({ ...s, notes: e.target.value }))} placeholder="Optional notes for this sale..." className="text-xs" rows={2} /></div>
          <Button className="w-full bg-emerald-600 hover:bg-emerald-700 text-white" onClick={submitDraftDlg}>
            {draftDlg.editing ? 'Save draft' : 'Create draft recorder'}
          </Button>
        </div>
      </FullModal>

      {/* ── Checkout modal (payments + ታክስ) ── */}
      <FullModal open={!!coDraft && !!checkout} onOpenChange={o => { if (!o && !checkout?.submitting) setCheckout(null) }}
        title={<span className="flex items-center gap-2"><Wallet className="w-5 h-5 text-emerald-600" />Checkout — Draft Sale #D{coDraft?.seq} · {money(coTotal)}</span>}
        description={`${coDraft?.items.length || 0} item(s) · ${coWh?.name || ''}${coCust ? ` · ${coCust.name}` : coDraft?.walkInName ? ` · Walk-in: ${coDraft.walkInName}` : ' · Walk-in'}`}
        widthClass="max-w-2xl">
        {coDraft && checkout && (
          <div className="space-y-3">
            {/* items summary */}
            <div className="rounded-md border overflow-hidden"><Table><TableHeader><TableRow>
              <TableHead className="h-7 text-[10px]">Product</TableHead><TableHead className="h-7 text-[10px] text-right w-14">Qty</TableHead>
              <TableHead className="h-7 text-[10px] text-right w-20">Price</TableHead><TableHead className="h-7 text-[10px] text-right w-20">Disc</TableHead>
              <TableHead className="h-7 text-[10px] text-right w-24">Line total</TableHead>
            </TableRow></TableHeader><TableBody>
              {coDraft.items.map(it => (
                <TableRow key={it.tempId}>
                  <TableCell className="py-1 text-[11px] font-medium">{prodById.get(String(it.productId))?.name || `#${it.productId}`}</TableCell>
                  <TableCell className="py-1 text-[11px] text-right font-mono">{it.quantity}</TableCell>
                  <TableCell className="py-1 text-[11px] text-right">{money(it.unitPrice)}</TableCell>
                  <TableCell className="py-1 text-[11px] text-right text-muted-foreground">{it.discount ? money(it.discount) : '—'}</TableCell>
                  <TableCell className="py-1 text-[11px] text-right font-medium">{money(it.unitPrice * it.quantity - it.discount)}</TableCell>
                </TableRow>
              ))}
            </TableBody></Table></div>

            <div className="grid sm:grid-cols-2 gap-3">
              <div><Label className="text-[10px] text-muted-foreground flex items-center gap-1"><Percent className="w-3 h-3" />Sale discount (after line discounts)</Label>
                <Input type="number" step="0.01" value={checkout.saleDiscount} onChange={e => setCheckout(c => c ? { ...c, saleDiscount: e.target.value } : c)} className="h-8 text-xs" /></div>
              <div className="flex items-end"><span className="text-[10px] text-muted-foreground">Taxes (ታክስ) apply on the discounted base ({money(coBase)}).</span></div>
            </div>

            {/* Per-sale taxes (ታክስ) */}
            <div className="border rounded-md p-2 space-y-1.5">
              <div className="flex items-center justify-between">
                <Label className="text-[10px] text-muted-foreground">Taxes (ታክስ)</Label>
                {coTaxes.length > 0 && <span className="text-[9px] text-muted-foreground">{coRows.length} of {coTaxes.length} applied</span>}
              </div>
              {coTaxes.map(t => {
                const sel = checkout.taxSel[t.taxKey] || { on: false, rate: String(t.rate) }
                const r = Math.max(0, Math.min(100, Number(sel.rate) || 0))
                const amt = sel.on && r > 0 ? round2(coBase * r / 100) : 0
                return (
                  <div key={t.id} className="flex items-center gap-1.5">
                    <Switch checked={sel.on} title={`${t.nameEn} — ${t.nameAm}`}
                      onCheckedChange={v => setCheckout(c => c ? { ...c, taxSel: { ...c.taxSel, [t.taxKey]: { ...(c.taxSel[t.taxKey] || { rate: String(t.rate) }), on: v } } } : c)} />
                    <div className="flex-1 min-w-0" title={`${t.nameEn} — ${t.nameAm}`}>
                      <div className="text-[11px] font-semibold leading-tight truncate">{t.nameEn}</div>
                      <div className="text-[9px] text-muted-foreground truncate">{t.nameAm}</div>
                    </div>
                    <Input type="number" step="0.01" min="0" max="100" value={sel.rate} disabled={!sel.on} title="Rate % for this sale"
                      onChange={e => setCheckout(c => c ? { ...c, taxSel: { ...c.taxSel, [t.taxKey]: { ...(c.taxSel[t.taxKey] || { on: true }), rate: e.target.value } } } : c)}
                      className="h-7 w-14 text-xs px-1" />
                    <span className="text-right text-[11px] font-medium w-14 shrink-0" title="Tax amount">{money(amt)}</span>
                  </div>
                )
              })}
              {!coTaxes.length && <div className="text-[10px] text-muted-foreground">No taxes enabled for POS — manage them in Tax Center.</div>}
            </div>

            {/* Payments */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <Label className="text-[10px] text-muted-foreground">Payments</Label>
                <div className="flex gap-1">
                  {PAYMENT_METHODS.slice(0, 4).map(m => (
                    <button key={m.value} onClick={() => setCheckout(c => c ? { ...c, payments: [...c.payments, { method: m.value, amount: '', reference: '' }] } : c)} title={`Add ${m.label}`}
                      className="px-1.5 py-1 rounded-md border text-[10px] hover:border-emerald-400 hover:text-emerald-600 flex items-center gap-1"><m.icon className="w-3 h-3" /></button>
                  ))}
                </div>
              </div>
              {(checkout.payments || []).map((p, i) => (
                <div key={i} className="flex items-center gap-1.5">
                  <div className="flex-1"><PaginatedCombobox
                    items={methodItems}
                    value={p.method}
                    onChange={v => setCheckout(c => c ? { ...c, payments: c.payments.map((x, j) => j === i ? { ...x, method: v } : x) } : c)}
                    size="sm" modalTitle="Payment Method" /></div>
                  <Input type="number" step="0.01" placeholder="0.00" value={p.amount}
                    onChange={e => setCheckout(c => c ? { ...c, payments: c.payments.map((x, j) => j === i ? { ...x, amount: e.target.value } : x) } : c)} className="h-7 text-xs w-24" />
                  <Input placeholder="Ref" value={p.reference}
                    onChange={e => setCheckout(c => c ? { ...c, payments: c.payments.map((x, j) => j === i ? { ...x, reference: e.target.value } : x) } : c)} className="h-7 text-xs w-20" />
                  <button onClick={() => setCheckout(c => c ? { ...c, payments: c.payments.filter((_, j) => j !== i) } : c)} className="text-red-500 hover:text-red-600"><Trash2 className="w-3 h-3" /></button>
                </div>
              ))}
              {coTotal > 0 && !(checkout.payments || []).length && (
                <Button size="sm" variant="outline" className="w-full h-7 text-[11px]" onClick={() => setCheckout(c => c ? { ...c, payments: [{ method: 'cash', amount: String(coTotal), reference: '' }] } : c)}>+ Add payment row</Button>
              )}
              <div className="flex flex-wrap gap-1">
                <button onClick={() => setCheckout(c => c ? { ...c, payments: [{ method: 'cash', amount: String(coTotal), reference: '' }] } : c)} disabled={coTotal <= 0}
                  className="px-2 py-1 rounded-md bg-emerald-100 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-400 text-[10px] font-medium hover:brightness-95 disabled:opacity-50">Full cash</button>
                <button onClick={() => setCheckout(c => c ? { ...c, payments: [{ method: 'card', amount: String(coTotal), reference: '' }] } : c)} disabled={coTotal <= 0}
                  className="px-2 py-1 rounded-md bg-blue-100 dark:bg-blue-500/20 text-blue-700 dark:text-blue-400 text-[10px] font-medium hover:brightness-95 disabled:opacity-50">Full card</button>
                {coCust && coBalance > 0.005 && (checkout.payments || []).length > 0 && (
                  <span className="px-2 py-1 rounded-md bg-amber-100 dark:bg-amber-500/20 text-amber-700 dark:text-amber-400 text-[10px] font-medium">Credit {money(coBalance)} → {coCust.name}</span>
                )}
              </div>
            </div>

            {/* Totals */}
            <div className="border rounded-md p-2.5 space-y-1 text-xs bg-muted/30">
              <div className="flex justify-between"><span className="text-muted-foreground">Subtotal</span><span>{money(coSubtotal)}</span></div>
              <div className="flex justify-between"><span className="text-muted-foreground">Discount</span><span className="text-red-600">-{money(coDisc)}</span></div>
              {coRows.map(r => (
                <div key={`tot-${r.cfg.taxKey}`} className="flex justify-between" title={r.cfg.nameAm}>
                  <span className="text-muted-foreground truncate">{r.cfg.nameEn} ({r.rate}%)</span><span>{money(r.amount)}</span>
                </div>
              ))}
              <div className="flex justify-between text-sm font-bold border-t pt-1"><span>Total</span><span className="text-emerald-700 dark:text-emerald-400">{money(coTotal)}</span></div>
              <div className="flex justify-between"><span className="text-muted-foreground">Paid</span><span>{money(coPaid)}</span></div>
              {coChange > 0 && <div className="flex justify-between text-emerald-600 font-semibold"><span>Change due</span><span>{money(coChange)}</span></div>}
              {coBalance > 0.005 && <div className="flex justify-between text-amber-600 font-semibold"><span>Balance (credit)</span><span>{money(coBalance)}</span></div>}
              {coBalance > 0.005 && !coCust && <div className="text-[10px] text-red-500 flex items-center gap-1"><AlertTriangle className="w-3 h-3" />Select a customer for credit sales (edit the draft)</div>}
            </div>

            <Button onClick={completeSale} disabled={checkout.submitting || !coDraft.items.length || (coBalance > 0.005 && !coCust) || coChange > 0}
              className="w-full bg-emerald-600 hover:bg-emerald-700 text-white h-9">
              {checkout.submitting ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <CheckCircle2 className="w-4 h-4 mr-2" />}
              Complete Sale — {money(coTotal)}
            </Button>
          </div>
        )}
      </FullModal>

      <SaleDetailModal sale={detail} open={!!detail} onOpenChange={o => { if (!o) setDetail(null) }}
        onPayment={s => { setDetail(null); openPay(s) }} onReturn={s => { setDetail(null); openReturn(s) }} onVoid={voidSale}
        canEdit={canEdit} canDelete={canDelete} refresh={() => detail && refreshDetail(detail.id)} />

      {/* Add payment modal */}
      <FullModal open={!!payDlg.sale} onOpenChange={o => { if (!o) setPayDlg(p => ({ ...p, sale: null })) }}
        title={<span className="flex items-center gap-2"><Wallet className="w-5 h-5 text-emerald-600" />Add Payment — {payDlg.sale?.saleCode}</span>}
        description={`Outstanding balance ${money(payDlg.sale?.balanceDue || 0)}. The payment reduces the customer's debt.`}
        widthClass="max-w-md">
        {payDlg.sale && (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-2">
              <div><Label className="text-xs">Method</Label>
                <PaginatedCombobox items={methodItems} value={payDlg.method} onChange={v => setPayDlg(p => ({ ...p, method: v }))} modalTitle="Payment Method" /></div>
              <div><Label className="text-xs">Amount (max {money(payDlg.sale.balanceDue)})</Label>
                <Input type="number" step="0.01" value={payDlg.amount} onChange={e => setPayDlg(p => ({ ...p, amount: e.target.value }))} className="h-9 text-xs" /></div>
            </div>
            <div><Label className="text-xs">Reference (optional)</Label>
              <Input value={payDlg.reference} onChange={e => setPayDlg(p => ({ ...p, reference: e.target.value }))} placeholder="e.g. TRF-123" className="h-9 text-xs" /></div>
            <Button className="w-full bg-emerald-600 hover:bg-emerald-700 text-white" disabled={payDlg.submitting || !(Number(payDlg.amount) > 0)} onClick={submitPayment}>
              {payDlg.submitting ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}Record Payment
            </Button>
          </div>
        )}
      </FullModal>

      {/* Return modal */}
      <FullModal open={!!retDlg.sale} onOpenChange={o => { if (!o) setRetDlg(r => ({ ...r, sale: null })) }}
        title={<span className="flex items-center gap-2"><Undo2 className="w-5 h-5 text-amber-600" />Return Items — {retDlg.sale?.saleCode}</span>}
        description="Refunds reduce the customer's outstanding debt first (credit sales); the remainder is paid out by the chosen method. Restock puts units back into the warehouse."
        widthClass="max-w-3xl">
        {retDlg.sale && (
          <div className="space-y-3">
            <Table>
              <TableHeader><TableRow>
                <TableHead>Product</TableHead><TableHead className="text-center">Sold</TableHead>
                <TableHead className="text-center">Already returned</TableHead><TableHead className="text-center">Return qty</TableHead>
                <TableHead className="text-center">Restock</TableHead>
              </TableRow></TableHeader>
              <TableBody>
                {(retDlg.sale.items || []).map(it => {
                  const max = it.quantity - (it.returnedQty || 0)
                  const line = retDlg.lines[it.id] || { qty: '', restock: true }
                  return (
                    <TableRow key={it.id}>
                      <TableCell className="text-xs">{it.product?.name || `#${it.productId}`}<div className="text-[9px] text-muted-foreground font-mono">{it.product?.sku}</div></TableCell>
                      <TableCell className="text-center text-xs">{it.quantity}</TableCell>
                      <TableCell className="text-center text-xs">{it.returnedQty || 0}</TableCell>
                      <TableCell className="text-center">
                        <Input type="number" min={0} max={max} value={line.qty} disabled={max <= 0}
                          onChange={e => setRetDlg(r => ({ ...r, lines: { ...r.lines, [it.id]: { ...line, qty: e.target.value } } }))}
                          className="h-7 text-xs w-16 mx-auto" placeholder="0" />
                      </TableCell>
                      <TableCell className="text-center"><Switch checked={line.restock} onCheckedChange={v => setRetDlg(r => ({ ...r, lines: { ...r.lines, [it.id]: { ...line, restock: v } } }))} /></TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
            <div className="grid sm:grid-cols-2 gap-2">
              <div><Label className="text-xs">Refund method</Label>
                <PaginatedCombobox items={methodItems} value={retDlg.refundMethod} onChange={v => setRetDlg(r => ({ ...r, refundMethod: v }))} modalTitle="Refund Method" /></div>
              <div><Label className="text-xs">Reason</Label>
                <PaginatedCombobox items={RETURN_REASONS} value={retDlg.reason} onChange={v => setRetDlg(r => ({ ...r, reason: v }))} modalTitle="Return Reason" /></div>
            </div>
            <Button className="w-full bg-amber-600 hover:bg-amber-700 text-white" disabled={retDlg.submitting} onClick={submitReturn}>
              {retDlg.submitting ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}Record Return
            </Button>
          </div>
        )}
      </FullModal>
    </div>
  )
}

/** Print a draft sale (pending items) — mirrors the stock-out recorder print. */
function printDraftReceipt(dr: Draft, warehouses: WH[], customers: Cust[]) {
  const w = window.open('', '_blank', 'width=800,height=600')
  if (!w) { toast({ title: 'Popup blocked — allow popups to print', variant: 'destructive' }); return }
  const wh = warehouses.find(x => x.id === dr.warehouseId)
  const cust = dr.customerId ? customers.find(c => c.id === dr.customerId) : null
  const rows = dr.items.map(it =>
    `<tr><td>#${it.productId}</td><td style="text-align:right">${it.quantity}</td><td style="text-align:right">${money(it.unitPrice)}</td><td style="text-align:right">${money(it.discount)}</td><td style="text-align:right">${money(it.unitPrice * it.quantity - it.discount)}</td></tr>`).join('')
  const subtotal = dr.items.reduce((s, i) => s + i.unitPrice * i.quantity - i.discount, 0)
  w.document.write(`<!doctype html><html><head><title>Draft Sale #D${dr.seq}</title><style>body{font-family:system-ui,sans-serif;padding:24px}table{width:100%;border-collapse:collapse;margin-top:12px}th,td{border:1px solid #e2e8f0;padding:6px 10px;text-align:left;font-size:13px}th{background:#f1f5f9;font-weight:600}.badge{display:inline-block;padding:2px 8px;border-radius:4px;font-size:11px;font-weight:600;background:#fef3c7;color:#92400e}h2{font-size:18px;margin:0}p{color:#64748b;font-size:13px;margin:4px 0}.summary{margin-top:8px;font-size:13px;color:#334155;font-weight:600}</style></head><body>`)
  w.document.write(`<h2>Draft Sale #D${dr.seq}</h2><p>${new Date(dr.createdAt).toLocaleString()}</p><p>Warehouse: ${wh?.name || '—'} · Customer: ${cust?.name || dr.walkInName || 'Walk-in'}</p>`)
  if (dr.notes) w.document.write(`<p>Notes: ${dr.notes}</p>`)
  w.document.write(`<p><span class="badge">DRAFT — not yet completed</span></p>`)
  w.document.write('<table><thead><tr><th>Item</th><th style="text-align:right">Qty</th><th style="text-align:right">Price</th><th style="text-align:right">Disc</th><th style="text-align:right">Line total</th></tr></thead><tbody>')
  w.document.write(rows)
  w.document.write(`</tbody></table><p class="summary">Items: ${dr.items.length} · Subtotal: ${money(subtotal)}</p></body></html>`)
  w.document.close()
  w.focus()
  setTimeout(() => w.print(), 250)
}

// ─── Customers view ──────────────────────────────────────────

function CustomersView({ d }: { d: ReturnType<typeof useSalesData> }) {
  const { auth, customers, load, enterprises } = d
  const canCreate = hasPermission(auth.role as any, 'customers:create' as Permission)
  const canEdit = hasPermission(auth.role as any, 'customers:edit' as Permission)
  const canDelete = hasPermission(auth.role as any, 'customers:delete' as Permission)

  const [search, setSearch] = useState('')
  const [debtOnly, setDebtOnly] = useState(false)
  const [activeOnly, setActiveOnly] = useState(true)
  const [page, setPage] = useState(1)
  const [dlg, setDlg] = useState<{ open: boolean; edit: Cust | null; name: string; phone: string; email: string; address: string; notes: string; enterpriseId: string; submitting: boolean }>({ open: false, edit: null, name: '', phone: '', email: '', address: '', notes: '', enterpriseId: '', submitting: false })

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return customers.filter(c => {
      if (activeOnly && !c.isActive) return false
      if (debtOnly && (c.debt ?? 0) <= 0) return false
      if (q && !c.name.toLowerCase().includes(q) && !(c.phone || '').toLowerCase().includes(q) && !(c.email || '').toLowerCase().includes(q)) return false
      return true
    })
  }, [customers, search, debtOnly, activeOnly])
  const totalPages = Math.max(1, Math.ceil(filtered.length / PER_PAGE))
  const safePage = Math.min(page, totalPages)
  const paged = filtered.slice((safePage - 1) * PER_PAGE, safePage * PER_PAGE)

  const openCreate = () => setDlg({ open: true, edit: null, name: '', phone: '', email: '', address: '', notes: '', enterpriseId: '', submitting: false })
  const openEdit = (c: Cust) => setDlg({ open: true, edit: c, name: c.name, phone: c.phone, email: c.email, address: c.address, notes: c.notes, enterpriseId: '', submitting: false })

  const submit = async () => {
    if (!dlg.name.trim()) { toast({ title: 'Name is required', variant: 'destructive' }); return }
    setDlg(s => ({ ...s, submitting: true }))
    try {
      const body: Record<string, unknown> = { name: dlg.name.trim(), phone: dlg.phone, email: dlg.email, address: dlg.address, notes: dlg.notes }
      if (dlg.edit) {
        await apiFetch(`/customers/${dlg.edit.id}`, { method: 'PUT', body: JSON.stringify(body) })
        toast({ title: 'Customer updated' })
      } else {
        // Super admins have no enterprise of their own — the picker decides.
        const eid = auth.enterpriseId ?? (dlg.enterpriseId ? Number(dlg.enterpriseId) : null)
        if (!eid) { toast({ title: 'Select an enterprise for this customer', variant: 'destructive' }); setDlg(s => ({ ...s, submitting: false })); return }
        body.enterpriseId = eid
        await apiFetch('/customers', { method: 'POST', body: JSON.stringify(body) })
        toast({ title: 'Customer created' })
      }
      setDlg(s => ({ ...s, open: false }))
      await load()
    } catch (e: any) { toast({ title: e.message, variant: 'destructive' }) }
    setDlg(s => ({ ...s, submitting: false }))
  }

  const toggleActive = async (c: Cust) => {
    try {
      await apiFetch(`/customers/${c.id}`, { method: 'PUT', body: JSON.stringify({ isActive: !c.isActive }) })
      toast({ title: c.isActive ? 'Customer deactivated' : 'Customer activated' })
      await load()
    } catch (e: any) { toast({ title: e.message, variant: 'destructive' }) }
  }

  const remove = async (c: Cust) => {
    if (!confirm(`Delete customer "${c.name}"? Customers with sales history cannot be deleted.`)) return
    try {
      await apiFetch(`/customers/${c.id}`, { method: 'DELETE' })
      toast({ title: 'Customer deleted' })
      await load()
    } catch (e: any) { toast({ title: e.message, variant: 'destructive' }) }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex-1 min-w-[200px]"><Label className="text-[10px] text-muted-foreground">Search</Label>
          <div className="relative"><Search className="w-3.5 h-3.5 text-muted-foreground absolute left-2 top-1/2 -translate-y-1/2" /><Input value={search} onChange={e => { setSearch(e.target.value); setPage(1) }} placeholder="Name / phone / email" className="pl-7 h-8 text-xs" /></div>
        </div>
        <div className="flex items-center gap-2 pb-1">
          <label className="flex items-center gap-1.5 text-xs"><Switch checked={activeOnly} onCheckedChange={setActiveOnly} />Active only</label>
          <label className="flex items-center gap-1.5 text-xs"><Switch checked={debtOnly} onCheckedChange={v => { setDebtOnly(v); setPage(1) }} />Debtors only</label>
        </div>
        {canCreate && <Button onClick={openCreate} className="h-8 bg-emerald-600 hover:bg-emerald-700 text-white"><Plus className="w-3.5 h-3.5 mr-1" />New Customer</Button>}
      </div>

      <div className="hidden sm:block">
        <Table>
          <TableHeader><TableRow>
            <TableHead>Customer</TableHead><TableHead>Contact</TableHead>
            <TableHead className="text-center">Sales</TableHead><TableHead className="text-right">Total spent</TableHead>
            <TableHead className="text-right">Outstanding debt</TableHead><TableHead>Last sale</TableHead><TableHead>Status</TableHead><TableHead className="text-right">Actions</TableHead>
          </TableRow></TableHeader>
          <TableBody>
            {paged.map(c => (
              <TableRow key={c.id}>
                <TableCell>
                  <div className="font-medium text-xs">{c.name}</div>
                  {c.notes && <div className="text-[9px] text-muted-foreground line-clamp-1">{c.notes}</div>}
                </TableCell>
                <TableCell><div className="text-[11px]">{c.phone || '—'}</div><div className="text-[9px] text-muted-foreground">{c.email || ''}</div></TableCell>
                <TableCell className="text-center text-xs">{c.saleCount ?? 0}</TableCell>
                <TableCell className="text-right text-xs">{money(c.totalSpent)}</TableCell>
                <TableCell className={`text-right text-xs font-semibold ${(c.debt ?? 0) > 0 ? 'text-amber-600' : 'text-muted-foreground'}`}>{money(c.debt)}</TableCell>
                <TableCell className="text-[11px] text-muted-foreground">{c.lastSaleAt ? new Date(c.lastSaleAt).toLocaleDateString() : '—'}</TableCell>
                <TableCell><Badge className={`${c.isActive ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-400' : 'bg-slate-200 text-slate-600 dark:bg-slate-500/20 dark:text-slate-400'} border-0 text-[10px]`}>{c.isActive ? 'active' : 'inactive'}</Badge></TableCell>
                <TableCell className="text-right">
                  <div className="flex items-center justify-end gap-1">
                    {canEdit && <Button size="sm" variant="outline" className="h-6 px-1.5 text-[10px]" onClick={() => openEdit(c)}><PencilIcon /></Button>}
                    {canEdit && <Button size="sm" variant="outline" className="h-6 px-1.5 text-[10px]" onClick={() => toggleActive(c)}>{c.isActive ? 'Deactivate' : 'Activate'}</Button>}
                    {canDelete && <Button size="sm" variant="outline" className="h-6 px-1.5 text-[10px] text-red-600" onClick={() => remove(c)}><Trash2 className="w-3 h-3" /></Button>}
                  </div>
                </TableCell>
              </TableRow>
            ))}
            {!paged.length && <TableRow><TableCell colSpan={8} className="text-center text-xs text-muted-foreground py-8">No customers match.</TableCell></TableRow>}
          </TableBody>
        </Table>
      </div>
      {/* mobile cards */}
      <div className="sm:hidden space-y-2">
        {paged.map(c => (
          <Card key={c.id} className="p-3">
            <div className="flex items-center justify-between"><span className="font-semibold text-xs">{c.name}</span><Badge className={`${c.isActive ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-200 text-slate-600'} border-0 text-[10px]`}>{c.isActive ? 'active' : 'inactive'}</Badge></div>
            <div className="text-[11px] text-muted-foreground mt-0.5">{c.phone} {c.email}</div>
            <div className="flex justify-between items-center mt-2 text-xs"><span>{c.saleCount ?? 0} sale(s) · {money(c.totalSpent)}</span><span className={(c.debt ?? 0) > 0 ? 'text-amber-600 font-bold' : 'text-muted-foreground'}>{money(c.debt)}</span></div>
          </Card>
        ))}
      </div>
      <Pager page={safePage} totalPages={totalPages} onPageChange={setPage} total={filtered.length} />

      <FullModal open={dlg.open} onOpenChange={o => setDlg(s => ({ ...s, open: o }))}
        title={dlg.edit ? `Edit — ${dlg.edit.name}` : 'New Customer'}
        description={dlg.edit ? undefined : 'Credit sales require a customer — the balance due shows up in the Debts report.'}
        widthClass="max-w-md">
        <div className="space-y-3">
          {!dlg.edit && !auth.enterpriseId && (
            <div>
              <Label className="text-xs">Enterprise *</Label>
              <select
                value={dlg.enterpriseId}
                onChange={e => setDlg(s => ({ ...s, enterpriseId: e.target.value }))}
                className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-xs shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <option value="">Select enterprise…</option>
                {enterprises.map(e => <option key={e.id} value={String(e.id)}>{e.name}</option>)}
              </select>
              <p className="text-[10px] text-muted-foreground mt-1">Super administrators must choose which enterprise owns this customer.</p>
            </div>
          )}
          <div><Label className="text-xs">Name *</Label><Input value={dlg.name} onChange={e => setDlg(s => ({ ...s, name: e.target.value }))} className="h-9 text-xs" /></div>
          <div className="grid grid-cols-2 gap-2">
            <div><Label className="text-xs">Phone</Label><Input value={dlg.phone} onChange={e => setDlg(s => ({ ...s, phone: e.target.value }))} className="h-9 text-xs" /></div>
            <div><Label className="text-xs">Email</Label><Input value={dlg.email} onChange={e => setDlg(s => ({ ...s, email: e.target.value }))} className="h-9 text-xs" /></div>
          </div>
          <div><Label className="text-xs">Address</Label><Input value={dlg.address} onChange={e => setDlg(s => ({ ...s, address: e.target.value }))} className="h-9 text-xs" /></div>
          <div><Label className="text-xs">Notes</Label><Textarea value={dlg.notes} onChange={e => setDlg(s => ({ ...s, notes: e.target.value }))} className="text-xs" rows={2} /></div>
          <Button className="w-full bg-emerald-600 hover:bg-emerald-700 text-white" disabled={dlg.submitting} onClick={submit}>
            {dlg.submitting ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}{dlg.edit ? 'Save changes' : 'Create customer'}
          </Button>
        </div>
      </FullModal>
    </div>
  )
}

const PencilIcon = () => <PencilIconInner />
function PencilIconInner() {
  return <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" /></svg>
}

// ─── KPI card ────────────────────────────────────────────────

function Kpi({ label, value, sub, tone = 'default', icon }: { label: string; value: string; sub?: string; tone?: 'default' | 'good' | 'warn' | 'bad'; icon?: React.ReactNode }) {
  const toneCls = tone === 'good' ? 'text-emerald-600 dark:text-emerald-400' : tone === 'warn' ? 'text-amber-600 dark:text-amber-400' : tone === 'bad' ? 'text-red-600 dark:text-red-400' : 'text-foreground'
  return (
    <Card className="p-3">
      <div className="flex items-center justify-between">
        <span className="text-[10px] font-medium text-muted-foreground uppercase tracking-wide">{label}</span>
        {icon}
      </div>
      <div className={`text-lg font-bold mt-0.5 ${toneCls}`}>{value}</div>
      {sub && <div className="text-[10px] text-muted-foreground">{sub}</div>}
    </Card>
  )
}

// ─── Reports view ────────────────────────────────────────────

type ReportTab = 'summary' | 'profit' | 'best' | 'closing' | 'purchases' | 'expenses' | 'more'

function ReportsView({ d }: { d: ReturnType<typeof useSalesData> }) {
  const { auth, users, warehouses } = d
  const canView = hasPermission(auth.role as any, 'reports:view' as Permission)

  const [tab, setTab] = useState<ReportTab>('summary')
  const [granularity, setGranularity] = useState('day')
  const [from, setFrom] = useState(() => { const dt = new Date(); dt.setDate(dt.getDate() - 29); return dt.toISOString().slice(0, 10) })
  const [to, setTo] = useState(() => new Date().toISOString().slice(0, 10))
  const [limit, setLimit] = useState('10')
  const [days, setDays] = useState('30')
  const [closingDate, setClosingDate] = useState(() => new Date().toISOString().slice(0, 10))
  const [cashierId, setCashierId] = useState('')

  const [summary, setSummary] = useState<any>(null)
  const [profit, setProfit] = useState<any>(null)
  const [best, setBest] = useState<any>(null)
  const [slow, setSlow] = useState<any>(null)
  const [closing, setClosing] = useState<any>(null)
  const [payments, setPayments] = useState<any>(null)
  const [debts, setDebts] = useState<any>(null)
  const [returns, setReturns] = useState<any>(null)
  const [byCashier, setByCashier] = useState<any>(null)
  const [byCustomer, setByCustomer] = useState<any>(null)
  const [purchases, setPurchases] = useState<any>(null)
  const [expenses, setExpenses] = useState<any>(null)
  const [loading, setLoading] = useState(false)

  const [sPage, setSPage] = useState(1)
  const [pPage, setPPage] = useState(1)
  const [clPage, setClPage] = useState(1)
  const [crPage, setCrPage] = useState(1)
  const [cPage, setCPage] = useState(1)

  const fetchReport = useCallback(async (report: string, params: string, setter: (x: any) => void) => {
    setLoading(true)
    try { setter(await apiFetch<any>(`/sales/reports/${report}${params}`)) }
    catch (e: any) { toast({ title: e.message, variant: 'destructive' }); setter(null) }
    setLoading(false)
  }, [])

  useEffect(() => {
    if (!canView) return
    const range = `?from=${from}&to=${to}`
    /* eslint-disable react-hooks/set-state-in-effect */
    if (tab === 'summary') fetchReport('summary', `${range}&granularity=${granularity}`, setSummary)
    else if (tab === 'profit') fetchReport('profit', `${range}&granularity=${granularity}`, setProfit)
    else if (tab === 'best') fetchReport('best-sellers', `${range}&limit=${Number(limit) || 10}`, setBest)
    else if (tab === 'closing') fetchReport('daily-closing', `?date=${closingDate}${cashierId ? `&cashierId=${cashierId}` : ''}`, setClosing)
    else if (tab === 'purchases') fetchReport('purchases', `${range}&granularity=${granularity}`, setPurchases)
    else if (tab === 'expenses') fetchReport('expenses', `${range}&granularity=${granularity}`, setExpenses)
    else {
      fetchReport('slow-movers', `?days=${Number(days) || 30}`, setSlow)
      fetchReport('payments', range, setPayments)
      fetchReport('debts', '', setDebts)
      fetchReport('returns', range, setReturns)
      fetchReport('by-cashier', range, setByCashier)
      fetchReport('by-customer', range, setByCustomer)
    }
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [canView, tab, from, to, granularity, limit, days, closingDate, cashierId, fetchReport])

  if (!canView) return <div className="text-center text-sm text-muted-foreground py-12">You do not have the reports:view permission.</div>

  const sTotals = summary?.totals || {}
  const buckets = summary?.buckets || []
  const chartData = buckets.map((b: any) => ({ bucket: b.bucket.length > 10 ? b.bucket.slice(5) : b.bucket, Revenue: b.revenue, Profit: b.profit, Sales: b.saleCount }))

  const profitByProduct = profit?.byProduct || []
  const pTotalPages = Math.max(1, Math.ceil(profitByProduct.length / PER_PAGE))
  const pSafe = Math.min(pPage, pTotalPages)
  const pagedProfit = profitByProduct.slice((pSafe - 1) * PER_PAGE, pSafe * PER_PAGE)

  const closingSales = closing?.sales || []
  const clTotalPages = Math.max(1, Math.ceil(closingSales.length / PER_PAGE))
  const clSafe = Math.min(clPage, clTotalPages)
  const pagedClosing = closingSales.slice((clSafe - 1) * PER_PAGE, clSafe * PER_PAGE)

  const returnsList = returns?.list || []
  const crTotalPages = Math.max(1, Math.ceil(returnsList.length / PER_PAGE))
  const crSafe = Math.min(crPage, crTotalPages)
  const pagedReturns = returnsList.slice((crSafe - 1) * PER_PAGE, crSafe * PER_PAGE)

  const byCustRows = byCustomer?.rows || []
  const cTotalPages = Math.max(1, Math.ceil(byCustRows.length / PER_PAGE))
  const cSafe = Math.min(cPage, cTotalPages)
  const pagedByCust = byCustRows.slice((cSafe - 1) * PER_PAGE, cSafe * PER_PAGE)

  const debtRows = debts?.customers || []

  return (
    <div className="space-y-3">
      <Tabs value={tab} onValueChange={v => setTab(v as ReportTab)}>
        <TabsList className="flex-wrap h-auto sm:h-9 gap-1 py-1">
          <TabsTrigger value="summary" className="text-xs gap-1"><BarChart3 className="w-3.5 h-3.5" />Sales Summary</TabsTrigger>
          <TabsTrigger value="profit" className="text-xs gap-1"><TrendingUp className="w-3.5 h-3.5" />Profit</TabsTrigger>
          <TabsTrigger value="best" className="text-xs gap-1"><TrendingDown className="w-3.5 h-3.5" />Best Sellers</TabsTrigger>
          <TabsTrigger value="closing" className="text-xs gap-1"><Banknote className="w-3.5 h-3.5" />Daily Closing</TabsTrigger>
          <TabsTrigger value="purchases" className="text-xs gap-1"><Truck className="w-3.5 h-3.5" />Purchases</TabsTrigger>
          <TabsTrigger value="expenses" className="text-xs gap-1"><Wallet className="w-3.5 h-3.5" />Expenses</TabsTrigger>
          <TabsTrigger value="more" className="text-xs gap-1"><ChevronDown className="w-3.5 h-3.5" />More Reports</TabsTrigger>
        </TabsList>

        <TabsContent value="summary" className="space-y-3 mt-2">
          <div className="flex flex-wrap items-end gap-2">
            <div><Label className="text-[10px] text-muted-foreground">From</Label><Input type="date" value={from} onChange={e => setFrom(e.target.value)} className="h-8 text-xs w-36" /></div>
            <div><Label className="text-[10px] text-muted-foreground">To</Label><Input type="date" value={to} onChange={e => setTo(e.target.value)} className="h-8 text-xs w-36" /></div>
            <div><Label className="text-[10px] text-muted-foreground">Group by</Label>
              <PaginatedCombobox items={[{ value: 'day', label: 'Day' }, { value: 'week', label: 'Week' }, { value: 'month', label: 'Month' }, { value: 'quarter', label: 'Quarter' }, { value: 'year', label: 'Year' }]} value={granularity} onChange={setGranularity} triggerClassName="w-24" modalTitle="Group By" /></div>
            <Button size="sm" variant="outline" className="h-8 text-xs" onClick={() => exportCsv('sales-summary', ['Period', 'Sales', 'Subtotal', 'Discount', 'Tax', 'Revenue', 'Avg Sale', 'Profit', 'Collected', 'Outstanding'], buckets.map((b: any) => [b.bucket, b.saleCount, Number(b.grossSubtotal), Number(b.discountTotal), Number(b.taxTotal), Number(b.revenue), Number(b.avgSale), Number(b.profit), Number(b.collected), Number(b.outstanding)]))}><FileSpreadsheet className="w-3.5 h-3.5 mr-1" />CSV</Button>
            {loading && <Loader2 className="w-4 h-4 animate-spin text-muted-foreground mb-1.5" />}
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-8 gap-2">
            <Kpi label="Revenue" value={money(sTotals.revenue)} sub={`${num(sTotals.saleCount)} sales`} tone="good" />
            <Kpi label="Avg sale" value={money(sTotals.avgSale)} />
            <Kpi label="Profit" value={money(sTotals.profit)} tone="good" />
            <Kpi label="Collected" value={money(sTotals.collected)} />
            <Kpi label="Outstanding" value={money(sTotals.outstanding)} tone={(sTotals.outstanding ?? 0) > 0 ? 'warn' : 'default'} />
            <Kpi label="Discounts" value={money(sTotals.discountTotal)} tone="bad" />
            <Kpi label="Tax" value={money(sTotals.taxTotal)} />
            <Kpi label="Sales count" value={num(sTotals.saleCount)} />
          </div>
          <Card>
            <CardHeader className="pb-1"><CardTitle className="text-sm">Revenue & profit by {granularity === 'quarter' ? 'quarter' : granularity === 'year' ? 'year' : granularity}</CardTitle></CardHeader>
            <CardContent className="h-64">
              {chartData.length ? (
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={chartData}>
                    <CartesianGrid strokeDasharray="3 3" className="opacity-30" />
                    <XAxis dataKey="bucket" tick={{ fontSize: 10 }} />
                    <YAxis tick={{ fontSize: 10 }} />
                    <RTooltip formatter={(v: any) => money(Number(v))} />
                    <Legend wrapperStyle={{ fontSize: 11 }} />
                    <Line type="monotone" dataKey="Revenue" stroke="#10b981" strokeWidth={2} dot={false} />
                    <Line type="monotone" dataKey="Profit" stroke="#f59e0b" strokeWidth={2} dot={false} />
                  </LineChart>
                </ResponsiveContainer>
              ) : <div className="h-full flex items-center justify-center text-xs text-muted-foreground">No sales in this period.</div>}
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-1"><CardTitle className="text-sm">Period breakdown</CardTitle></CardHeader>
            <CardContent className="p-0">
              <Table>
                <TableHeader><TableRow>
                  <TableHead>Period</TableHead><TableHead className="text-center">Sales</TableHead><TableHead className="text-right">Subtotal</TableHead>
                  <TableHead className="text-right">Discount</TableHead><TableHead className="text-right">Tax</TableHead><TableHead className="text-right">Revenue</TableHead>
                  <TableHead className="text-right">Avg sale</TableHead><TableHead className="text-right">Profit</TableHead><TableHead className="text-right">Collected</TableHead><TableHead className="text-right">Outstanding</TableHead>
                </TableRow></TableHeader>
                <TableBody>
                  {buckets.slice().reverse().map((b: any) => (
                    <TableRow key={b.bucket}>
                      <TableCell className="font-mono text-xs">{b.bucket}</TableCell>
                      <TableCell className="text-center text-xs">{b.saleCount}</TableCell>
                      <TableCell className="text-right text-xs">{money(b.grossSubtotal)}</TableCell>
                      <TableCell className="text-right text-xs text-red-600">-{money(b.discountTotal)}</TableCell>
                      <TableCell className="text-right text-xs">{money(b.taxTotal)}</TableCell>
                      <TableCell className="text-right text-xs font-semibold">{money(b.revenue)}</TableCell>
                      <TableCell className="text-right text-xs">{money(b.avgSale)}</TableCell>
                      <TableCell className="text-right text-xs text-emerald-600 font-medium">{money(b.profit)}</TableCell>
                      <TableCell className="text-right text-xs">{money(b.collected)}</TableCell>
                      <TableCell className="text-right text-xs text-amber-600">{money(b.outstanding)}</TableCell>
                    </TableRow>
                  ))}
                  {!buckets.length && <TableRow><TableCell colSpan={10} className="text-center text-xs text-muted-foreground py-6">No data.</TableCell></TableRow>}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
          {(summary?.taxBreakdown || []).length > 0 && (
            <Card>
              <CardHeader className="pb-1"><CardTitle className="text-sm flex items-center gap-1.5"><Landmark className="w-4 h-4 text-emerald-600" />Tax collected (ታክስ)</CardTitle>
                <CardDescription className="text-[10px]">Per-tax base and amount over the selected period.</CardDescription></CardHeader>
              <CardContent className="p-0">
                <Table>
                  <TableHeader><TableRow>
                    <TableHead>Tax</TableHead><TableHead className="text-right">Rate %</TableHead>
                    <TableHead className="text-right">Base</TableHead><TableHead className="text-right">Amount</TableHead>
                  </TableRow></TableHeader>
                  <TableBody>
                    {summary.taxBreakdown.map((t: any) => (
                      <TableRow key={t.taxKey}>
                        <TableCell><div className="text-xs font-medium">{t.nameEn}</div><div className="text-[9px] text-muted-foreground">{t.nameAm}</div></TableCell>
                        <TableCell className="text-right text-xs">{t.rate}%</TableCell>
                        <TableCell className="text-right text-xs">{money(t.totalBase)}</TableCell>
                        <TableCell className="text-right text-xs font-semibold">{money(t.totalAmount)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          )}
        </TabsContent>

        <TabsContent value="profit" className="space-y-3 mt-2">
          <div className="flex flex-wrap items-end gap-2">
            <div><Label className="text-[10px] text-muted-foreground">From</Label><Input type="date" value={from} onChange={e => setFrom(e.target.value)} className="h-8 text-xs w-36" /></div>
            <div><Label className="text-[10px] text-muted-foreground">To</Label><Input type="date" value={to} onChange={e => setTo(e.target.value)} className="h-8 text-xs w-36" /></div>
            <div><Label className="text-[10px] text-muted-foreground">Group by</Label>
              <PaginatedCombobox items={[{ value: 'day', label: 'Day' }, { value: 'week', label: 'Week' }, { value: 'month', label: 'Month' }, { value: 'quarter', label: 'Quarter' }, { value: 'year', label: 'Year' }]} value={granularity} onChange={setGranularity} triggerClassName="w-24" modalTitle="Group By" /></div>
            {loading && <Loader2 className="w-4 h-4 animate-spin text-muted-foreground mb-1.5" />}
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
            <Kpi label="Net revenue" value={money(profit?.totals?.revenue)} tone="good" />
            <Kpi label="Cost of goods" value={money(profit?.totals?.cost)} />
            <Kpi label="Profit" value={money(profit?.totals?.profit)} tone="good" sub="revenue − COGS (net of returns)" />
            <Kpi label="Margin" value={`${profit?.totals?.margin ?? 0}%`} />
          </div>
          <div className="grid lg:grid-cols-2 gap-3">
            <Card>
              <CardHeader className="pb-1"><CardTitle className="text-sm">Profit by period</CardTitle></CardHeader>
              <CardContent className="h-56">
                {(profit?.byPeriod || []).length ? (
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={(profit?.byPeriod || []).map((x: any) => ({ bucket: String(x.bucket).length > 10 ? String(x.bucket).slice(5) : x.bucket, Revenue: x.revenue, Cost: x.cost, Profit: x.profit }))}>
                      <CartesianGrid strokeDasharray="3 3" className="opacity-30" />
                      <XAxis dataKey="bucket" tick={{ fontSize: 10 }} />
                      <YAxis tick={{ fontSize: 10 }} />
                      <RTooltip formatter={(v: any) => money(Number(v))} />
                      <Legend wrapperStyle={{ fontSize: 11 }} />
                      <Bar dataKey="Revenue" fill="#10b981" radius={[3, 3, 0, 0]} />
                      <Bar dataKey="Cost" fill="#94a3b8" radius={[3, 3, 0, 0]} />
                      <Bar dataKey="Profit" fill="#f59e0b" radius={[3, 3, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                ) : <div className="h-full flex items-center justify-center text-xs text-muted-foreground">No data.</div>}
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="pb-1"><CardTitle className="text-sm">Margin by period</CardTitle></CardHeader>
              <CardContent className="h-56">
                {(profit?.byPeriod || []).length ? (
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={(profit?.byPeriod || []).map((x: any) => ({ bucket: String(x.bucket).length > 10 ? String(x.bucket).slice(5) : x.bucket, Margin: x.margin }))}>
                      <CartesianGrid strokeDasharray="3 3" className="opacity-30" />
                      <XAxis dataKey="bucket" tick={{ fontSize: 10 }} />
                      <YAxis tick={{ fontSize: 10 }} unit="%" />
                      <RTooltip formatter={(v: any) => `${v}%`} />
                      <Line type="monotone" dataKey="Margin" stroke="#8b5cf6" strokeWidth={2} />
                    </LineChart>
                  </ResponsiveContainer>
                ) : <div className="h-full flex items-center justify-center text-xs text-muted-foreground">No data.</div>}
              </CardContent>
            </Card>
          </div>
          <Card>
            <CardHeader className="pb-1"><CardTitle className="text-sm">Profit by product</CardTitle>
              <CardDescription className="text-[10px]">Unit costs are captured from FIFO lots at sale time (the purchase cost recorded at stock-in), so profit figures are accurate. Returns are netted.</CardDescription></CardHeader>
            <CardContent className="p-0">
              <Table>
                <TableHeader><TableRow>
                  <TableHead>Product</TableHead><TableHead className="text-center">Sold</TableHead><TableHead className="text-center">Returned</TableHead>
                  <TableHead className="text-center">Net qty</TableHead><TableHead className="text-right">Gross revenue</TableHead><TableHead className="text-right">Refunds</TableHead>
                  <TableHead className="text-right">Net revenue</TableHead><TableHead className="text-right">COGS</TableHead><TableHead className="text-right">Profit</TableHead><TableHead className="text-right">Margin</TableHead>
                </TableRow></TableHeader>
                <TableBody>
                  {pagedProfit.map((p: any) => (
                    <TableRow key={p.productId}>
                      <TableCell><div className="text-xs font-medium">{p.name}</div><div className="text-[9px] text-muted-foreground font-mono">{p.sku}</div></TableCell>
                      <TableCell className="text-center text-xs">{p.qtySold}</TableCell>
                      <TableCell className="text-center text-xs">{p.returnedQty || 0}</TableCell>
                      <TableCell className="text-center text-xs font-medium">{p.netQtySold}</TableCell>
                      <TableCell className="text-right text-xs">{money(p.grossRevenue)}</TableCell>
                      <TableCell className="text-right text-xs text-red-600">-{money(p.refunded)}</TableCell>
                      <TableCell className="text-right text-xs">{money(p.netRevenue)}</TableCell>
                      <TableCell className="text-right text-xs text-muted-foreground">{money(p.cost)}</TableCell>
                      <TableCell className={`text-right text-xs font-semibold ${p.profit >= 0 ? 'text-emerald-600' : 'text-red-600'}`}>{money(p.profit)}</TableCell>
                      <TableCell className="text-right text-xs">{p.margin}%</TableCell>
                    </TableRow>
                  ))}
                  {!pagedProfit.length && <TableRow><TableCell colSpan={10} className="text-center text-xs text-muted-foreground py-6">No data.</TableCell></TableRow>}
                </TableBody>
              </Table>
              <div className="px-4 pb-3"><Pager page={pSafe} totalPages={pTotalPages} onPageChange={setPPage} total={profitByProduct.length} /></div>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="best" className="space-y-3 mt-2">
          <div className="flex flex-wrap items-end gap-2">
            <Button size="sm" variant="outline" className="h-8 text-xs" onClick={() => exportCsv('best-sellers', ['Product', 'SKU', 'Unit', 'Qty Sold', 'Returned', 'Net Qty', 'Net Revenue'], (best?.byQty || []).map((r: any) => [r.name, r.sku, r.unit, r.qtySold, r.returnedQty, r.netQty, Number(r.netRevenue)]))}><FileSpreadsheet className="w-3.5 h-3.5 mr-1" />CSV</Button>
            <div><Label className="text-[10px] text-muted-foreground">From</Label><Input type="date" value={from} onChange={e => setFrom(e.target.value)} className="h-8 text-xs w-36" /></div>
            <div><Label className="text-[10px] text-muted-foreground">To</Label><Input type="date" value={to} onChange={e => setTo(e.target.value)} className="h-8 text-xs w-36" /></div>
            <div><Label className="text-[10px] text-muted-foreground">Top N</Label>
              <PaginatedCombobox items={['5', '10', '20', '50'].map(n => ({ value: n, label: n }))} value={limit} onChange={setLimit} triggerClassName="w-20" modalTitle="Top N" /></div>
            {loading && <Loader2 className="w-4 h-4 animate-spin text-muted-foreground mb-1.5" />}
          </div>
          <div className="grid lg:grid-cols-2 gap-3">
            <Card>
              <CardHeader className="pb-1"><CardTitle className="text-sm flex items-center gap-1.5"><TrendingUp className="w-4 h-4 text-emerald-600" />Top by quantity</CardTitle></CardHeader>
              <CardContent className="p-0">
                <Table>
                  <TableHeader><TableRow><TableHead>#</TableHead><TableHead>Product</TableHead><TableHead className="text-center">Net qty</TableHead><TableHead className="text-right">Net revenue</TableHead></TableRow></TableHeader>
                  <TableBody>
                    {(best?.byQty || []).map((p: any, i: number) => (
                      <TableRow key={p.productId}><TableCell className="text-xs text-muted-foreground w-8">{i + 1}</TableCell>
                        <TableCell><div className="text-xs font-medium">{p.name}</div><div className="text-[9px] text-muted-foreground font-mono">{p.sku}</div></TableCell>
                        <TableCell className="text-center text-xs font-semibold">{num(p.netQty)} {p.unit}</TableCell>
                        <TableCell className="text-right text-xs">{money(p.netRevenue)}</TableCell></TableRow>
                    ))}
                    {!(best?.byQty || []).length && <TableRow><TableCell colSpan={4} className="text-center text-xs text-muted-foreground py-6">No data.</TableCell></TableRow>}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="pb-1"><CardTitle className="text-sm flex items-center gap-1.5"><Coins className="w-4 h-4 text-amber-600" />Top by revenue</CardTitle></CardHeader>
              <CardContent className="p-0">
                <Table>
                  <TableHeader><TableRow><TableHead>#</TableHead><TableHead>Product</TableHead><TableHead className="text-center">Net qty</TableHead><TableHead className="text-right">Net revenue</TableHead></TableRow></TableHeader>
                  <TableBody>
                    {(best?.byRevenue || []).map((p: any, i: number) => (
                      <TableRow key={p.productId}><TableCell className="text-xs text-muted-foreground w-8">{i + 1}</TableCell>
                        <TableCell><div className="text-xs font-medium">{p.name}</div><div className="text-[9px] text-muted-foreground font-mono">{p.sku}</div></TableCell>
                        <TableCell className="text-center text-xs">{num(p.netQty)}</TableCell>
                        <TableCell className="text-right text-xs font-semibold">{money(p.netRevenue)}</TableCell></TableRow>
                    ))}
                    {!(best?.byRevenue || []).length && <TableRow><TableCell colSpan={4} className="text-center text-xs text-muted-foreground py-6">No data.</TableCell></TableRow>}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </div>
          {slow && (
            <div className="grid lg:grid-cols-2 gap-3">
              <Card>
                <CardHeader className="pb-1">
                  <CardTitle className="text-sm flex items-center gap-1.5"><PackageX className="w-4 h-4 text-red-500" />Dead stock <span className="text-[10px] font-normal text-muted-foreground">(in stock, never sold)</span></CardTitle>
                </CardHeader>
                <CardContent className="p-0">
                  <div className="max-h-64 overflow-y-auto ims-scroll">
                    <Table>
                      <TableHeader><TableRow><TableHead>Product</TableHead><TableHead className="text-right">In stock</TableHead></TableRow></TableHeader>
                      <TableBody>
                        {(slow?.deadStock || []).map((p: any) => (
                          <TableRow key={p.productId}><TableCell><div className="text-xs">{p.name}</div><div className="text-[9px] text-muted-foreground font-mono">{p.sku}</div></TableCell>
                            <TableCell className="text-right text-xs">{num(p.totalQty)}</TableCell></TableRow>
                        ))}
                        {!(slow?.deadStock || []).length && <TableRow><TableCell colSpan={2} className="text-center text-xs text-muted-foreground py-6">None — every in-stock product has sold at least once.</TableCell></TableRow>}
                      </TableBody>
                    </Table>
                  </div>
                </CardContent>
              </Card>
              <Card>
                <CardHeader className="pb-1">
                  <CardTitle className="text-sm flex items-center gap-1.5"><Package className="w-4 h-4 text-amber-500" />Slow movers <span className="text-[10px] font-normal text-muted-foreground">(no sale in {slow?.days ?? 30} days)</span></CardTitle>
                </CardHeader>
                <CardContent className="p-0">
                  <div className="max-h-64 overflow-y-auto ims-scroll">
                    <Table>
                      <TableHeader><TableRow><TableHead>Product</TableHead><TableHead className="text-right">In stock</TableHead><TableHead>Last sale</TableHead></TableRow></TableHeader>
                      <TableBody>
                        {(slow?.slowMovers || []).map((p: any) => (
                          <TableRow key={p.productId}><TableCell><div className="text-xs">{p.name}</div><div className="text-[9px] text-muted-foreground font-mono">{p.sku}</div></TableCell>
                            <TableCell className="text-right text-xs">{num(p.totalQty)}</TableCell>
                            <TableCell className="text-xs text-muted-foreground">{p.lastSaleAt ? new Date(p.lastSaleAt).toLocaleDateString() : '—'}</TableCell></TableRow>
                        ))}
                        {!(slow?.slowMovers || []).length && <TableRow><TableCell colSpan={3} className="text-center text-xs text-muted-foreground py-6">None.</TableCell></TableRow>}
                      </TableBody>
                    </Table>
                  </div>
                </CardContent>
              </Card>
            </div>
          )}
        </TabsContent>

        <TabsContent value="closing" className="space-y-3 mt-2">
          <div className="flex flex-wrap items-end gap-2">
            <div><Label className="text-[10px] text-muted-foreground">Date</Label><Input type="date" value={closingDate} onChange={e => setClosingDate(e.target.value)} className="h-8 text-xs w-36" /></div>
            <div className="w-48"><Label className="text-[10px] text-muted-foreground">Cashier</Label>
              <PaginatedCombobox items={users.map(u => ({ value: String(u.id), label: u.fullName, sublabel: u.username }))} value={cashierId} onChange={v => setCashierId(v === '_all' ? '' : v)} allLabel="All cashiers" compact /></div>
            <Button variant="outline" className="h-8 text-xs" onClick={() => window.print()}><Printer className="w-3.5 h-3.5 mr-1" />Print</Button>
            {loading && <Loader2 className="w-4 h-4 animate-spin text-muted-foreground mb-1.5" />}
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-6 gap-2">
            <Kpi label="Expected cash" value={money(closing?.expectedCash)} tone="good" sub="cash in − cash refunds" />
            <Kpi label="Sales" value={num(closing?.totals?.saleCount)} />
            <Kpi label="Revenue" value={money(closing?.totals?.revenue)} />
            <Kpi label="Collected" value={money(closing?.totals?.collected)} />
            <Kpi label="Refunded" value={money(closing?.totals?.refunds)} tone="bad" />
            <Kpi label="Outstanding" value={money(closing?.totals?.outstanding)} tone={(closing?.totals?.outstanding ?? 0) > 0 ? 'warn' : 'default'} />
          </div>
          <div className="grid lg:grid-cols-2 gap-3">
            <Card>
              <CardHeader className="pb-1"><CardTitle className="text-sm">Payments by method</CardTitle></CardHeader>
              <CardContent className="p-0">
                <Table>
                  <TableHeader><TableRow><TableHead>Method</TableHead><TableHead className="text-center">Count</TableHead><TableHead className="text-right">Total</TableHead></TableRow></TableHeader>
                  <TableBody>
                    {(closing?.paymentsByMethod || []).map((m: any) => (
                      <TableRow key={m.method}><TableCell className="text-xs font-medium">{methodLabel(m.method)}</TableCell>
                        <TableCell className="text-center text-xs">{m.count}</TableCell>
                        <TableCell className="text-right text-xs font-semibold">{money(m.total)}</TableCell></TableRow>
                    ))}
                    {!(closing?.paymentsByMethod || []).length && <TableRow><TableCell colSpan={3} className="text-center text-xs text-muted-foreground py-6">No payments.</TableCell></TableRow>}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="pb-1"><CardTitle className="text-sm">Refunds by method</CardTitle></CardHeader>
              <CardContent className="p-0">
                <Table>
                  <TableHeader><TableRow><TableHead>Method</TableHead><TableHead className="text-center">Count</TableHead><TableHead className="text-right">Refunded</TableHead><TableHead className="text-right">Cash out</TableHead></TableRow></TableHeader>
                  <TableBody>
                    {(closing?.refundsByMethod || []).map((m: any) => (
                      <TableRow key={m.method}><TableCell className="text-xs font-medium">{methodLabel(m.method)}</TableCell>
                        <TableCell className="text-center text-xs">{m.count}</TableCell>
                        <TableCell className="text-right text-xs">{money(m.refunded)}</TableCell>
                        <TableCell className="text-right text-xs text-red-600">-{money(m.cashOut)}</TableCell></TableRow>
                    ))}
                    {!(closing?.refundsByMethod || []).length && <TableRow><TableCell colSpan={4} className="text-center text-xs text-muted-foreground py-6">No refunds.</TableCell></TableRow>}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </div>
          <Card>
            <CardHeader className="pb-1"><CardTitle className="text-sm">Sales of {closing?.date || ''}</CardTitle></CardHeader>
            <CardContent className="p-0">
              <Table>
                <TableHeader><TableRow>
                  <TableHead>Sale</TableHead><TableHead>Time</TableHead><TableHead>Customer</TableHead><TableHead>Cashier</TableHead>
                  <TableHead className="text-right">Total</TableHead><TableHead className="text-right">Paid</TableHead><TableHead className="text-right">Balance</TableHead><TableHead>Status</TableHead>
                </TableRow></TableHeader>
                <TableBody>
                  {pagedClosing.map((s: any) => (
                    <TableRow key={s.id}>
                      <TableCell className="font-mono text-xs">{s.saleCode}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">{new Date(s.createdAt).toLocaleTimeString()}</TableCell>
                      <TableCell className="text-xs">{s.customerName}</TableCell>
                      <TableCell className="text-xs">{s.cashierName || '—'}</TableCell>
                      <TableCell className="text-right text-xs font-semibold">{money(s.total)}</TableCell>
                      <TableCell className="text-right text-xs">{money(s.amountPaid)}</TableCell>
                      <TableCell className="text-right text-xs">{money(s.balanceDue)}</TableCell>
                      <TableCell>{saleStatusBadge(s.status)}</TableCell>
                    </TableRow>
                  ))}
                  {!pagedClosing.length && <TableRow><TableCell colSpan={8} className="text-center text-xs text-muted-foreground py-6">No sales on this date.</TableCell></TableRow>}
                </TableBody>
              </Table>
              <div className="px-4 pb-3"><Pager page={clSafe} totalPages={clTotalPages} onPageChange={setClPage} total={closingSales.length} /></div>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="purchases" className="space-y-3 mt-2">
          <div className="flex flex-wrap items-end gap-2">
            <div><Label className="text-[10px] text-muted-foreground">From</Label><Input type="date" value={from} onChange={e => setFrom(e.target.value)} className="h-8 text-xs w-36" /></div>
            <div><Label className="text-[10px] text-muted-foreground">To</Label><Input type="date" value={to} onChange={e => setTo(e.target.value)} className="h-8 text-xs w-36" /></div>
            <div><Label className="text-[10px] text-muted-foreground">Group by</Label>
              <PaginatedCombobox items={[{ value: 'day', label: 'Day' }, { value: 'week', label: 'Week' }, { value: 'month', label: 'Month' }, { value: 'quarter', label: 'Quarter' }, { value: 'year', label: 'Year' }]} value={granularity} onChange={setGranularity} triggerClassName="w-24" modalTitle="Group By" /></div>
            <Button size="sm" variant="outline" className="h-8 text-xs" onClick={() => exportCsv('purchases-report', ['Period', 'Purchase Orders', 'Total Amount'], (purchases?.buckets || []).map((b: any) => [b.bucket, b.orderCount, Number(b.totalAmount)]))}><FileSpreadsheet className="w-3.5 h-3.5 mr-1" />CSV</Button>
            {loading && <Loader2 className="w-4 h-4 animate-spin text-muted-foreground mb-1.5" />}
          </div>
          <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
            <Kpi label="Purchase orders" value={num(purchases?.totals?.orderCount)} />
            <Kpi label="Total purchases" value={money(purchases?.totals?.totalAmount)} tone="bad" />
            <Kpi label="Avg per order" value={money((purchases?.totals?.orderCount ?? 0) > 0 ? (purchases?.totals?.totalAmount ?? 0) / purchases.totals.orderCount : 0)} />
          </div>
          <Card>
            <CardHeader className="pb-1"><CardTitle className="text-sm">Purchase spend by {granularity}</CardTitle></CardHeader>
            <CardContent className="h-56">
              {(purchases?.buckets || []).length ? (
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={(purchases?.buckets || []).map((b: any) => ({ bucket: String(b.bucket).length > 10 ? String(b.bucket).slice(5) : b.bucket, Spend: b.totalAmount, Orders: b.orderCount }))}>
                    <CartesianGrid strokeDasharray="3 3" className="opacity-30" />
                    <XAxis dataKey="bucket" tick={{ fontSize: 10 }} />
                    <YAxis tick={{ fontSize: 10 }} />
                    <RTooltip formatter={(v: any) => money(Number(v))} />
                    <Legend wrapperStyle={{ fontSize: 11 }} />
                    <Bar dataKey="Spend" fill="#3b82f6" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              ) : <div className="h-full flex items-center justify-center text-xs text-muted-foreground">No purchases in this period.</div>}
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-1"><CardTitle className="text-sm">Period breakdown</CardTitle></CardHeader>
            <CardContent className="p-0">
              <Table>
                <TableHeader><TableRow>
                  <TableHead>Period</TableHead><TableHead className="text-center">Orders</TableHead><TableHead className="text-right">Total Amount</TableHead>
                </TableRow></TableHeader>
                <TableBody>
                  {(purchases?.buckets || []).slice().reverse().map((b: any) => (
                    <TableRow key={b.bucket}>
                      <TableCell className="font-mono text-xs">{b.bucket}</TableCell>
                      <TableCell className="text-center text-xs">{b.orderCount}</TableCell>
                      <TableCell className="text-right text-xs font-semibold">{money(b.totalAmount)}</TableCell>
                    </TableRow>
                  ))}
                  {!(purchases?.buckets || []).length && <TableRow><TableCell colSpan={3} className="text-center text-xs text-muted-foreground py-6">No data.</TableCell></TableRow>}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="expenses" className="space-y-3 mt-2">
          <div className="flex flex-wrap items-end gap-2">
            <div><Label className="text-[10px] text-muted-foreground">From</Label><Input type="date" value={from} onChange={e => setFrom(e.target.value)} className="h-8 text-xs w-36" /></div>
            <div><Label className="text-[10px] text-muted-foreground">To</Label><Input type="date" value={to} onChange={e => setTo(e.target.value)} className="h-8 text-xs w-36" /></div>
            <div><Label className="text-[10px] text-muted-foreground">Group by</Label>
              <PaginatedCombobox items={[{ value: 'day', label: 'Day' }, { value: 'week', label: 'Week' }, { value: 'month', label: 'Month' }, { value: 'quarter', label: 'Quarter' }, { value: 'year', label: 'Year' }]} value={granularity} onChange={setGranularity} triggerClassName="w-24" modalTitle="Group By" /></div>
            <Button size="sm" variant="outline" className="h-8 text-xs" onClick={() => exportCsv('expenses-report', ['Period', 'Expenses', 'Total Amount'], (expenses?.buckets || []).map((b: any) => [b.bucket, b.expenseCount, Number(b.totalAmount)]))}><FileSpreadsheet className="w-3.5 h-3.5 mr-1" />CSV</Button>
            {loading && <Loader2 className="w-4 h-4 animate-spin text-muted-foreground mb-1.5" />}
          </div>
          <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
            <Kpi label="Expense count" value={num(expenses?.totals?.expenseCount)} />
            <Kpi label="Total expenses" value={money(expenses?.totals?.totalAmount)} tone="bad" />
            <Kpi label="Avg per expense" value={money((expenses?.totals?.expenseCount ?? 0) > 0 ? (expenses?.totals?.totalAmount ?? 0) / expenses.totals.expenseCount : 0)} />
          </div>
          <Card>
            <CardHeader className="pb-1"><CardTitle className="text-sm">Expenses by {granularity}</CardTitle></CardHeader>
            <CardContent className="h-56">
              {(expenses?.buckets || []).length ? (
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={(expenses?.buckets || []).map((b: any) => ({ bucket: String(b.bucket).length > 10 ? String(b.bucket).slice(5) : b.bucket, Spend: b.totalAmount, Count: b.expenseCount }))}>
                    <CartesianGrid strokeDasharray="3 3" className="opacity-30" />
                    <XAxis dataKey="bucket" tick={{ fontSize: 10 }} />
                    <YAxis tick={{ fontSize: 10 }} />
                    <RTooltip formatter={(v: any) => money(Number(v))} />
                    <Legend wrapperStyle={{ fontSize: 11 }} />
                    <Bar dataKey="Spend" fill="#ef4444" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              ) : <div className="h-full flex items-center justify-center text-xs text-muted-foreground">No expenses in this period.</div>}
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-1"><CardTitle className="text-sm">Period breakdown</CardTitle></CardHeader>
            <CardContent className="p-0">
              <Table>
                <TableHeader><TableRow>
                  <TableHead>Period</TableHead><TableHead className="text-center">Expenses</TableHead><TableHead className="text-right">Total Amount</TableHead>
                </TableRow></TableHeader>
                <TableBody>
                  {(expenses?.buckets || []).slice().reverse().map((b: any) => (
                    <TableRow key={b.bucket}>
                      <TableCell className="font-mono text-xs">{b.bucket}</TableCell>
                      <TableCell className="text-center text-xs">{b.expenseCount}</TableCell>
                      <TableCell className="text-right text-xs font-semibold">{money(b.totalAmount)}</TableCell>
                    </TableRow>
                  ))}
                  {!(expenses?.buckets || []).length && <TableRow><TableCell colSpan={3} className="text-center text-xs text-muted-foreground py-6">No data.</TableCell></TableRow>}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
          {(expenses?.byCategory || []).length > 0 && (
            <Card>
              <CardHeader className="pb-1"><CardTitle className="text-sm flex items-center gap-1.5"><Wallet className="w-4 h-4 text-rose-500" />By category</CardTitle></CardHeader>
              <CardContent className="p-0">
                <Table>
                  <TableHeader><TableRow>
                    <TableHead>Category</TableHead><TableHead className="text-center">Count</TableHead><TableHead className="text-right">Total</TableHead>
                  </TableRow></TableHeader>
                  <TableBody>
                    {expenses.byCategory.map((c: any) => (
                      <TableRow key={c.category}>
                        <TableCell className="text-xs capitalize">{String(c.category).replace('_', ' ')}</TableCell>
                        <TableCell className="text-center text-xs">{c.count}</TableCell>
                        <TableCell className="text-right text-xs font-semibold">{money(c.totalAmount)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          )}
        </TabsContent>

        <TabsContent value="more" className="space-y-3 mt-2">
          <div className="flex flex-wrap items-end gap-2">
            <div><Label className="text-[10px] text-muted-foreground">From</Label><Input type="date" value={from} onChange={e => setFrom(e.target.value)} className="h-8 text-xs w-36" /></div>
            <div><Label className="text-[10px] text-muted-foreground">To</Label><Input type="date" value={to} onChange={e => setTo(e.target.value)} className="h-8 text-xs w-36" /></div>
            <div><Label className="text-[10px] text-muted-foreground">Slow-mover window (days)</Label><Input type="number" value={days} onChange={e => setDays(e.target.value)} className="h-8 text-xs w-20" /></div>
            {loading && <Loader2 className="w-4 h-4 animate-spin text-muted-foreground mb-1.5" />}
          </div>

          {/* Payments by method */}
          <Card>
            <CardHeader className="pb-1"><CardTitle className="text-sm flex items-center gap-1.5"><Wallet className="w-4 h-4 text-emerald-600" />Payments by method</CardTitle>
              <CardDescription className="text-[10px]">Collected {money(payments?.totals?.collected)} · refunds {money(payments?.totals?.refunds)} · net {money(payments?.totals?.net)}</CardDescription></CardHeader>
            <CardContent className="space-y-2">
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                {(payments?.byMethod || []).map((m: any) => (
                  <div key={m.method} className="border rounded-md p-2 text-center">
                    <div className="text-[10px] text-muted-foreground">{methodLabel(m.method)}</div>
                    <div className="text-sm font-bold">{money(m.total)}</div>
                    <div className="text-[9px] text-muted-foreground">{m.count} payment(s)</div>
                  </div>
                ))}
                {!(payments?.byMethod || []).length && <div className="col-span-full text-center text-xs text-muted-foreground py-4">No payments in range.</div>}
              </div>
              {(payments?.byDay || []).length > 0 && (
                <div className="h-48">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={pivotByDay(payments.byDay)}>
                      <CartesianGrid strokeDasharray="3 3" className="opacity-30" />
                      <XAxis dataKey="day" tick={{ fontSize: 9 }} />
                      <YAxis tick={{ fontSize: 9 }} />
                      <RTooltip formatter={(v: any) => money(Number(v))} />
                      <Legend wrapperStyle={{ fontSize: 11 }} />
                      {PAYMENT_METHODS.map(m => <Bar key={m.value} dataKey={m.label} stackId="p" fill={PIE_COLORS[PAYMENT_METHODS.indexOf(m) % PIE_COLORS.length]} />)}
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              )}
            </CardContent>
          </Card>

          {/* Customer debts */}
          <Card>
            <CardHeader className="pb-1"><CardTitle className="text-sm flex items-center gap-1.5"><AlertTriangle className="w-4 h-4 text-amber-500" />Customer debts (credit sales)</CardTitle>
              <CardDescription className="text-[10px]">Total outstanding: {money(debts?.totalOutstanding)}</CardDescription></CardHeader>
            <CardContent className="p-0">
              <Table>
                <TableHeader><TableRow><TableHead>Customer</TableHead><TableHead>Contact</TableHead><TableHead className="text-center">Credit sales</TableHead><TableHead className="text-right">Debt</TableHead><TableHead>Newest credit sale</TableHead></TableRow></TableHeader>
                <TableBody>
                  {debtRows.map((c: any) => (
                    <TableRow key={c.customerId}>
                      <TableCell className="text-xs font-medium">{c.name}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">{c.phone || c.email || '—'}</TableCell>
                      <TableCell className="text-center text-xs">{c.creditSaleCount}</TableCell>
                      <TableCell className="text-right text-xs font-bold text-amber-600">{money(c.debt)}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">{c.newestDebtAt ? new Date(c.newestDebtAt).toLocaleDateString() : '—'}</TableCell>
                    </TableRow>
                  ))}
                  {!debtRows.length && <TableRow><TableCell colSpan={5} className="text-center text-xs text-muted-foreground py-6">No outstanding debts.</TableCell></TableRow>}
                </TableBody>
              </Table>
            </CardContent>
          </Card>

          {/* Returns */}
          <Card>
            <CardHeader className="pb-1"><CardTitle className="text-sm flex items-center gap-1.5"><Undo2 className="w-4 h-4 text-orange-500" />Returns & refunds</CardTitle>
              <CardDescription className="text-[10px]">{num(returns?.totals?.count)} return(s) · refunded {money(returns?.totals?.refunded)} · {num(returns?.totals?.qtyReturned)} unit(s) returned · {num(returns?.totals?.restockedQty)} restocked</CardDescription></CardHeader>
            <CardContent className="p-0">
              <Table>
                <TableHeader><TableRow>
                  <TableHead>Date</TableHead><TableHead>Sale</TableHead><TableHead>Product</TableHead><TableHead className="text-center">Qty</TableHead>
                  <TableHead className="text-right">Refund</TableHead><TableHead>Method</TableHead><TableHead>Reason</TableHead><TableHead>Restocked</TableHead><TableHead>Cashier</TableHead>
                </TableRow></TableHeader>
                <TableBody>
                  {pagedReturns.map((r: any) => (
                    <TableRow key={r.id}>
                      <TableCell className="text-xs text-muted-foreground">{new Date(r.returnedAt).toLocaleDateString()}</TableCell>
                      <TableCell className="font-mono text-xs">{r.saleCode}</TableCell>
                      <TableCell className="text-xs">{r.productName}</TableCell>
                      <TableCell className="text-center text-xs">{r.quantity}</TableCell>
                      <TableCell className="text-right text-xs text-red-600">-{money(r.refundAmount)}</TableCell>
                      <TableCell className="text-xs">{methodLabel(r.refundMethod)}</TableCell>
                      <TableCell className="text-xs">{r.reason.replace(/_/g, ' ')}{r.appliedToBalance > 0 ? <span className="text-amber-600"> · {money(r.appliedToBalance)} to debt</span> : ''}</TableCell>
                      <TableCell className="text-center">{r.restock ? <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 inline" /> : '—'}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">{r.cashierName || '—'}</TableCell>
                    </TableRow>
                  ))}
                  {!pagedReturns.length && <TableRow><TableCell colSpan={9} className="text-center text-xs text-muted-foreground py-6">No returns in range.</TableCell></TableRow>}
                </TableBody>
              </Table>
              <div className="px-4 pb-3"><Pager page={crSafe} totalPages={crTotalPages} onPageChange={setCrPage} total={returnsList.length} /></div>
            </CardContent>
          </Card>

          <div className="grid lg:grid-cols-2 gap-3">
            {/* By cashier */}
            <Card>
              <CardHeader className="pb-1"><CardTitle className="text-sm flex items-center gap-1.5"><UsersIcon className="w-4 h-4 text-blue-500" />Sales by cashier</CardTitle></CardHeader>
              <CardContent className="p-0">
                <div className="max-h-72 overflow-y-auto ims-scroll">
                  <Table>
                    <TableHeader><TableRow><TableHead>Cashier</TableHead><TableHead className="text-center">Sales</TableHead><TableHead className="text-right">Revenue</TableHead><TableHead className="text-right">Avg</TableHead><TableHead className="text-right">Outstanding</TableHead></TableRow></TableHeader>
                    <TableBody>
                      {(byCashier?.rows || []).map((r: any) => (
                        <TableRow key={`${r.cashierId}`}>
                          <TableCell><div className="text-xs font-medium">{r.cashierName}</div><div className="text-[9px] text-muted-foreground">{r.cashierUsername}</div></TableCell>
                          <TableCell className="text-center text-xs">{r.saleCount}</TableCell>
                          <TableCell className="text-right text-xs font-semibold">{money(r.revenue)}</TableCell>
                          <TableCell className="text-right text-xs">{money(r.avgSale)}</TableCell>
                          <TableCell className="text-right text-xs text-amber-600">{money(r.outstanding)}</TableCell>
                        </TableRow>
                      ))}
                      {!(byCashier?.rows || []).length && <TableRow><TableCell colSpan={5} className="text-center text-xs text-muted-foreground py-6">No data.</TableCell></TableRow>}
                    </TableBody>
                  </Table>
                </div>
              </CardContent>
            </Card>
            {/* By customer */}
            <Card>
              <CardHeader className="pb-1"><CardTitle className="text-sm flex items-center gap-1.5"><Contact className="w-4 h-4 text-violet-500" />Sales by customer</CardTitle></CardHeader>
              <CardContent className="p-0">
                <div className="max-h-72 overflow-y-auto ims-scroll">
                  <Table>
                    <TableHeader><TableRow><TableHead>Customer</TableHead><TableHead className="text-center">Sales</TableHead><TableHead className="text-right">Revenue</TableHead><TableHead className="text-right">Avg</TableHead><TableHead className="text-right">Outstanding</TableHead></TableRow></TableHeader>
                    <TableBody>
                      {pagedByCust.map((r: any) => (
                        <TableRow key={`${r.customerId}`}>
                          <TableCell className="text-xs font-medium">{r.customerName || 'Walk-in'}</TableCell>
                          <TableCell className="text-center text-xs">{r.saleCount}</TableCell>
                          <TableCell className="text-right text-xs font-semibold">{money(r.revenue)}</TableCell>
                          <TableCell className="text-right text-xs">{money(r.avgSale)}</TableCell>
                          <TableCell className="text-right text-xs text-amber-600">{money(r.outstanding)}</TableCell>
                        </TableRow>
                      ))}
                      {!pagedByCust.length && <TableRow><TableCell colSpan={5} className="text-center text-xs text-muted-foreground py-6">No data.</TableCell></TableRow>}
                    </TableBody>
                  </Table>
                  <div className="px-4 pb-3"><Pager page={cSafe} totalPages={cTotalPages} onPageChange={setCPage} total={byCustRows.length} /></div>
                </div>
              </CardContent>
            </Card>
          </div>
        </TabsContent>
      </Tabs>
    </div>
  )
}

/** Pivot [{day, method, total}] rows into [{day, Cash: n, Card: n, ...}] for stacked bars. */
function pivotByDay(rows: Array<{ day: string; method: string; total: number }>) {
  const map = new Map<string, Record<string, number | string>>()
  for (const r of rows) {
    const cur = (map.get(r.day) || { day: r.day.length > 10 ? r.day.slice(5) : r.day }) as Record<string, number | string>
    const label = methodLabel(r.method)
    cur[label] = (Number(cur[label]) || 0) + Number(r.total)
    map.set(r.day, cur)
  }
  return Array.from(map.values())
}

// ─── Tax Center (ታክስ) — Ethiopian tax system configuration ────

interface Ent { id: number; name: string; code: string; isActive: boolean }

/** Parse a progressive bands JSON string ('[{"upto":2084,"rate":0},…]'). */
function parseBands(json: string | null): Array<{ upto: number | null; rate: number }> {
  if (!json) return []
  try { const a = JSON.parse(json); return Array.isArray(a) ? a : [] } catch { return [] }
}

function TaxCenterView({ d }: { d: ReturnType<typeof useSalesData> }) {
  const { auth, taxes, loadTaxes } = d
  const canEdit = hasPermission(auth.role as any, 'taxes:edit' as Permission)
  const isSuper = auth.role === 'super_admin'

  const [entList, setEntList] = useState<Ent[]>([])
  const [entId, setEntId] = useState<string>('')
  const [editDlg, setEditDlg] = useState<{
    open: boolean; cfg: TaxCfg | null; nameEn: string; nameAm: string; rate: string
    description: string; bandsJson: string; isEnabled: boolean; appliesToSale: boolean; submitting: boolean
  }>({ open: false, cfg: null, nameEn: '', nameAm: '', rate: '', description: '', bandsJson: '', isEnabled: false, appliesToSale: false, submitting: false })

  // The enterprise whose taxes are displayed: explicit super_admin selection,
  // else whatever the loaded tax list belongs to (first enterprise by default).
  const currentEid = isSuper ? (parseInt(entId, 10) || taxes[0]?.enterpriseId || undefined) : undefined

  // Load the enterprise list once for the super_admin enterprise selector.
  useEffect(() => {
    if (!isSuper) return
    apiFetch<Ent[]>('/enterprises').then(list => { if (Array.isArray(list)) setEntList(list) }).catch(() => {})
  }, [isSuper])

  const direct = taxes.filter(t => t.category === 'direct')
  const indirect = taxes.filter(t => t.category === 'indirect')

  const openEdit = (c: TaxCfg) => setEditDlg({
    open: true, cfg: c, nameEn: c.nameEn, nameAm: c.nameAm, rate: String(c.rate),
    description: c.description, bandsJson: c.bandsJson || '',
    isEnabled: c.isEnabled, appliesToSale: c.appliesToSale, submitting: false,
  })

  const saveEdit = async () => {
    const c = editDlg.cfg
    if (!c) return
    if (!editDlg.nameEn.trim()) { toast({ title: 'English name is required', variant: 'destructive' }); return }
    if (c.rateMode === 'progressive' && editDlg.bandsJson.trim()) {
      try { JSON.parse(editDlg.bandsJson) } catch { toast({ title: 'Bands JSON is not valid JSON', variant: 'destructive' }); return }
    }
    setEditDlg(s => ({ ...s, submitting: true }))
    try {
      const body: Record<string, unknown> = {
        nameEn: editDlg.nameEn.trim(), nameAm: editDlg.nameAm, description: editDlg.description,
        isEnabled: editDlg.isEnabled,
        appliesToSale: c.category === 'direct' ? c.appliesToSale : editDlg.appliesToSale,
      }
      if (c.rateMode === 'progressive') body.bandsJson = editDlg.bandsJson.trim() || null
      else body.rate = Math.max(0, Math.min(100, Number(editDlg.rate) || 0))
      await apiFetch(`/taxes/${c.id}`, { method: 'PUT', body: JSON.stringify(body) })
      toast({ title: `${c.nameEn} updated` })
      setEditDlg(s => ({ ...s, open: false }))
      await loadTaxes(currentEid)
    } catch (e: any) { toast({ title: e.message, variant: 'destructive' }) }
    setEditDlg(s => ({ ...s, submitting: false }))
  }

  const toggleFlag = async (c: TaxCfg, field: 'isEnabled' | 'appliesToSale') => {
    try {
      await apiFetch(`/taxes/${c.id}`, { method: 'PUT', body: JSON.stringify({ [field]: !c[field] }) })
      toast({ title: `${c.nameEn} — ${field === 'isEnabled' ? (!c.isEnabled ? 'enabled' : 'disabled') : (!c.appliesToSale ? 'will apply at POS' : "won't apply at POS")}` })
      await loadTaxes(currentEid)
    } catch (e: any) {
      toast({ title: e.message, variant: 'destructive' })
      await loadTaxes(currentEid)
    }
  }

  const renderCard = (c: TaxCfg) => {
    const bands = parseBands(c.bandsJson)
    const minRate = bands.length ? Math.min(...bands.map(b => Number(b.rate) || 0)) : 0
    const maxRate = bands.length ? Math.max(...bands.map(b => Number(b.rate) || 0)) : 0
    return (
      <Card key={c.id} className="shadow-sm">
        <CardContent className="p-3 space-y-2">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="text-sm font-bold truncate" title={c.nameEn}>{c.nameAm}</div>
              <div className="text-[10px] text-muted-foreground truncate">{c.nameEn} · <span className="font-mono">{c.taxKey}</span></div>
            </div>
            {canEdit && <Button size="sm" variant="ghost" onClick={() => openEdit(c)} className="h-6 w-6 p-0 text-muted-foreground shrink-0" title="Edit tax"><Pencil className="w-3 h-3" /></Button>}
          </div>
          {c.description && <div className="text-[11px] text-muted-foreground line-clamp-3">{c.description}</div>}
          <div>
            {c.rateMode === 'progressive' && bands.length
              ? <span className="text-sm font-bold text-emerald-700 dark:text-emerald-400">{minRate}–{maxRate}% progressive</span>
              : <span className="text-sm font-bold text-emerald-700 dark:text-emerald-400">{c.rate}%</span>}
          </div>
          {c.taxKey === 'paye' && bands.length > 0 && (
            <div className="rounded-md border overflow-hidden">
              <Table>
                <TableHeader><TableRow>
                  <TableHead className="h-5 text-[9px] font-medium">Up to</TableHead>
                  <TableHead className="h-5 text-[9px] font-medium text-right">Rate</TableHead>
                </TableRow></TableHeader>
                <TableBody>
                  {bands.map((b, i) => {
                    const prev = i > 0 ? bands[i - 1].upto : null
                    return (
                      <TableRow key={i}>
                        <TableCell className="py-0.5 text-[10px]">{b.upto == null ? `Above ${num(prev ?? 0)}` : num(b.upto)}</TableCell>
                        <TableCell className="py-0.5 text-[10px] text-right font-mono">{b.rate}%</TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            </div>
          )}
          <div className="flex items-center justify-between border-t pt-2">
            <label className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
              <Switch checked={c.isEnabled} disabled={!canEdit}
                title={!canEdit ? 'Requires the taxes:edit permission' : 'Enable / disable this tax'}
                onCheckedChange={() => toggleFlag(c, 'isEnabled')} />
              Enabled
            </label>
            <label className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
              <Switch checked={c.appliesToSale} disabled={!canEdit || c.category === 'direct'}
                title={c.category === 'direct' ? 'Direct taxes are not collected at POS' : !canEdit ? 'Requires the taxes:edit permission' : 'Apply this tax at POS checkout'}
                onCheckedChange={() => toggleFlag(c, 'appliesToSale')} />
              Apply at POS
            </label>
          </div>
        </CardContent>
      </Card>
    )
  }

  return (
    <div className="space-y-3">
      {isSuper && (
        <div className="flex flex-wrap items-end gap-2">
          <div className="w-56"><Label className="text-[10px] text-muted-foreground">Enterprise (ድርጅት)</Label>
            <PaginatedCombobox
              items={entList.map(e => ({ value: String(e.id), label: e.name, sublabel: e.code }))}
              value={String(currentEid ?? '')}
              onChange={v => { setEntId(v); loadTaxes(parseInt(v, 10)) }}
              placeholder="Select enterprise"
              modalTitle="Select Enterprise"
              modalDescription="Each enterprise keeps its own ታክስ configuration for all 10 Ethiopian tax types."
            /></div>
          <span className="text-[10px] text-muted-foreground pb-1.5">In POS, the selected warehouse's enterprise decides which taxes apply at checkout.</span>
        </div>
      )}
      {!canEdit && <div className="text-[10px] text-muted-foreground">View-only — the taxes:edit permission (super / enterprise admin) is required to change anything.</div>}

      <div className="flex items-center gap-1.5 sticky top-0 z-10 bg-background/95 backdrop-blur py-1">
        <Landmark className="w-3.5 h-3.5 text-rose-500" />
        <span className="text-xs font-bold">ቀጥተኛ ታክስ · Direct Tax</span>
        <span className="text-[10px] text-muted-foreground">({direct.length})</span>
      </div>
      <div className="grid sm:grid-cols-2 xl:grid-cols-3 gap-3">{direct.map(renderCard)}</div>

      <div className="flex items-center gap-1.5 sticky top-0 z-10 bg-background/95 backdrop-blur py-1">
        <Landmark className="w-3.5 h-3.5 text-emerald-600" />
        <span className="text-xs font-bold">ቀጥተኛ ያልሆነ ታክስ · Indirect Tax</span>
        <span className="text-[10px] text-muted-foreground">({indirect.length})</span>
      </div>
      <div className="grid sm:grid-cols-2 xl:grid-cols-3 gap-3">{indirect.map(renderCard)}</div>

      {!taxes.length && <div className="text-center text-sm text-muted-foreground py-8">No tax configuration loaded.</div>}

      {/* Edit tax modal */}
      <FullModal open={editDlg.open} onOpenChange={o => setEditDlg(s => ({ ...s, open: o }))}
        title={editDlg.cfg ? <span className="flex items-center gap-2"><Landmark className="w-5 h-5 text-emerald-600" />Edit — {editDlg.cfg.nameEn}</span> : 'Edit Tax'}
        description="Names, rate / bands, description and toggles. Category and tax key are fixed."
        widthClass="max-w-md">
        {editDlg.cfg && (
          <div className="space-y-3">
            <div><Label className="text-xs">English name *</Label><Input value={editDlg.nameEn} onChange={e => setEditDlg(s => ({ ...s, nameEn: e.target.value }))} className="h-9 text-xs" /></div>
            <div><Label className="text-xs">Amharic name (አማርኛ)</Label><Input value={editDlg.nameAm} onChange={e => setEditDlg(s => ({ ...s, nameAm: e.target.value }))} className="h-9 text-xs" /></div>
            {editDlg.cfg.rateMode === 'progressive' ? (<>
              <div className="text-[10px] text-muted-foreground">Rate defined by bands — edit the progressive band JSON (bracket ceiling → marginal rate %; <span className="font-mono">"upto": null</span> means everything above the last band).</div>
              <div><Label className="text-xs">Bands JSON</Label>
                <Textarea value={editDlg.bandsJson} onChange={e => setEditDlg(s => ({ ...s, bandsJson: e.target.value }))} rows={8} className="font-mono text-[10px]" /></div>
            </>) : (
              <div><Label className="text-xs">Rate % (0–100)</Label>
                <Input type="number" step="0.01" min="0" max="100" value={editDlg.rate} onChange={e => setEditDlg(s => ({ ...s, rate: e.target.value }))} className="h-9 text-xs" /></div>
            )}
            <div><Label className="text-xs">Description</Label>
              <Textarea value={editDlg.description} onChange={e => setEditDlg(s => ({ ...s, description: e.target.value }))} className="text-xs" rows={3} /></div>
            <div className="flex items-center justify-between border rounded-md p-2">
              <label className="flex items-center gap-1.5 text-xs"><Switch checked={editDlg.isEnabled} onCheckedChange={v => setEditDlg(s => ({ ...s, isEnabled: v }))} />Enabled</label>
              <label className="flex items-center gap-1.5 text-xs"><Switch checked={editDlg.appliesToSale} disabled={editDlg.cfg.category === 'direct'} title={editDlg.cfg.category === 'direct' ? 'Direct taxes are not collected at POS' : undefined} onCheckedChange={v => setEditDlg(s => ({ ...s, appliesToSale: v }))} />Apply at POS</label>
            </div>
            <Button className="w-full bg-emerald-600 hover:bg-emerald-700 text-white" disabled={editDlg.submitting} onClick={saveEdit}>
              {editDlg.submitting ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}Save changes
            </Button>
          </div>
        )}
      </FullModal>
    </div>
  )
}

// ─── Main export ─────────────────────────────────────────────

export default function SalesSection({ view }: { view: 'sales' | 'customers' | 'reports' | 'taxes' }) {
  const d = useSalesData()
  if (view === 'customers') {
    return (
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <Contact className="w-5 h-5 text-violet-500" />
          <h1 className="text-lg font-bold">Customers</h1>
          <span className="text-xs text-muted-foreground">customer directory · credit/debt tracking</span>
        </div>
        <CustomersView d={d} />
      </div>
    )
  }
  if (view === 'reports') {
    return (
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <BarChart3 className="w-5 h-5 text-emerald-600" />
          <h1 className="text-lg font-bold">Reports</h1>
          <span className="text-xs text-muted-foreground">sales summary · profit · best sellers · daily closing</span>
        </div>
        <ReportsView d={d} />
      </div>
    )
  }
  if (view === 'taxes') {
    return (
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <Landmark className="w-5 h-5 text-emerald-600" />
          <h1 className="text-lg font-bold">Tax Center</h1>
          <span className="text-xs text-muted-foreground">ታክስ · Ethiopian tax system · direct & indirect · configurable</span>
        </div>
        <TaxCenterView d={d} />
      </div>
    )
  }
  // Sales — 100% the Stock-Out experience: one expandable recorder list with
  // "+ New Sale" draft recorders, Pick/Table add-item modes, checkout with
  // payments + ታክስ, and the completed-sale history in the same list.
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <ShoppingBag className="w-5 h-5 text-emerald-600" />
        <h1 className="text-lg font-bold">Sales</h1>
        <span className="text-xs text-muted-foreground">draft recorders · point of sale · payments · returns · taxes (ታክስ)</span>
      </div>
      <SalesView d={d} />
    </div>
  )
}
