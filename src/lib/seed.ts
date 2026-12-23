/**
 * Demo data seeder — MySQL (mysql2) via the ORM client.
 *
 * Uses the MySQL ORM client (orm.ts) and the
 * domain layer so Lots/FIFO/stock behave identically. Runs automatically at
 * app startup (src/instrumentation.ts) ONLY when the User table is empty —
 * i.e. first deploy / fresh database (deployment-guide §12 first-run setup).
 * Manual run: `node scripts/seed.js`.
 */

import bcrypt from 'bcryptjs'
import { orm } from './orm'
import { db, registerItem, type AuthContext } from './db'
import { seedAllExistingUsers } from './permissions'

const SUPER_CTX: AuthContext = {
  userId: 1,
  role: 'super_admin',
  enterpriseId: null,
  branchId: null,
  warehouseId: null,
}

export async function seedDemoData(): Promise<void> {
  console.log('[seed] Seeding IMS database…')

  // ─── Wipe existing data ────────────────────────────────
  await wipeDatabase()

  // ─── Enterprises ───────────────────────────────────────
  const acme = await orm.enterprise.create({
    data: {
      name: 'Acme Corp', code: 'ACME',
      contactEmail: 'admin@acme.com', contactPhone: '+1-555-0100',
      address: '100 Business Ave, New York, NY',
      isActive: true, maxBranches: 10, maxWarehouses: 50, maxUsers: 100,
    },
  })
  const beta = await orm.enterprise.create({
    data: {
      name: 'Beta Industries', code: 'BETA',
      contactEmail: 'admin@beta.com', contactPhone: '+1-555-0200',
      address: '200 Industrial Blvd, Chicago, IL',
      isActive: true, maxBranches: 10, maxWarehouses: 50, maxUsers: 100,
    },
  })
  const gamma = await orm.enterprise.create({
    data: {
      name: 'Gamma Trading', code: 'GAMM',
      contactEmail: 'admin@gamma.com', contactPhone: '+1-555-0300',
      address: '300 Trade St, Los Angeles, CA',
      isActive: true, maxBranches: 10, maxWarehouses: 50, maxUsers: 100,
    },
  })

  // ─── Ethiopian tax configs (the 10 tax types per enterprise) ──
  // NOTE: uses a *system* context (userId=null) — no User rows exist yet at
  // this point, so an audit row with userId would violate the AuditLog→User
  // foreign key on MySQL (the column is nullable for system actions).
  for (const ent of [acme, beta, gamma]) {
    await db.taxes.ensureDefaults({ ...SUPER_CTX, userId: null as unknown as number }, ent.id)
  }

  // ─── Branches ──────────────────────────────────────────
  const acmeHQ = await orm.branch.create({
    data: { enterpriseId: acme.id, name: 'Acme HQ', code: 'ACME-HQ', location: 'New York, NY', managerName: 'Alice Johnson', managerEmail: 'alice@acme.com', isActive: true },
  })
  const acmeNorth = await orm.branch.create({
    data: { enterpriseId: acme.id, name: 'Acme North', code: 'ACME-N', location: 'Boston, MA', managerName: 'Bob Smith', managerEmail: 'bob@acme.com', isActive: true },
  })
  const betaMain = await orm.branch.create({
    data: { enterpriseId: beta.id, name: 'Beta Main', code: 'BETA-M', location: 'Chicago, IL', managerName: 'Carol Lee', managerEmail: 'carol@beta.com', isActive: true },
  })
  const betaSouth = await orm.branch.create({
    data: { enterpriseId: beta.id, name: 'Beta South', code: 'BETA-S', location: 'Houston, TX', managerName: 'Dave Kim', managerEmail: 'dave@beta.com', isActive: true },
  })
  const gammaCentral = await orm.branch.create({
    data: { enterpriseId: gamma.id, name: 'Gamma Central', code: 'GAMM-C', location: 'Los Angeles, CA', managerName: 'Eve Park', managerEmail: 'eve@gamma.com', isActive: true },
  })

  // ─── Warehouses ────────────────────────────────────────
  const acmeHQWh1 = await orm.warehouse.create({
    data: { enterpriseId: acme.id, branchId: acmeHQ.id, name: 'Acme HQ Main WH', code: 'ACME-HQ-W1', location: 'NYC Industrial Park', capacity: 10000, managerName: 'Frank Green', isActive: true },
  })
  const acmeHQWh2 = await orm.warehouse.create({
    data: { enterpriseId: acme.id, branchId: acmeHQ.id, name: 'Acme HQ Overflow', code: 'ACME-HQ-W2', location: 'NYC Secondary Lot', capacity: 5000, managerName: 'Frank Green', isActive: true },
  })
  const acmeNorthWh = await orm.warehouse.create({
    data: { enterpriseId: acme.id, branchId: acmeNorth.id, name: 'Acme North WH', code: 'ACME-N-W1', location: 'Boston Port', capacity: 8000, managerName: 'Grace Lee', isActive: true },
  })
  const betaMainWh1 = await orm.warehouse.create({
    data: { enterpriseId: beta.id, branchId: betaMain.id, name: 'Beta Main WH 1', code: 'BETA-M-W1', location: 'Chicago Downtown', capacity: 12000, managerName: 'Henry Clark', isActive: true },
  })
  const betaMainWh2 = await orm.warehouse.create({
    data: { enterpriseId: beta.id, branchId: betaMain.id, name: 'Beta Main WH 2', code: 'BETA-M-W2', location: 'Chicago Suburb', capacity: 6000, managerName: 'Henry Clark', isActive: true },
  })
  const betaSouthWh = await orm.warehouse.create({
    data: { enterpriseId: beta.id, branchId: betaSouth.id, name: 'Beta South WH', code: 'BETA-S-W1', location: 'Houston Industrial', capacity: 9000, managerName: 'Ivy Wang', isActive: true },
  })
  const gammaWh = await orm.warehouse.create({
    data: { enterpriseId: gamma.id, branchId: gammaCentral.id, name: 'Gamma Central WH', code: 'GAMM-C-W1', location: 'LA Industrial', capacity: 11000, managerName: 'Eve Park', isActive: true },
  })

  // ─── Users (12 total, all password = admin123) ─────────
  const passwordHash = await bcrypt.hash('admin123', 10)
  const superadmin = await orm.user.create({
    data: { username: 'superadmin', email: 'super@ims.com', fullName: 'Super Administrator', role: 'super_admin', isActive: true, passwordHash, enterpriseId: null, branchId: null, warehouseId: null },
  })
  SUPER_CTX.userId = superadmin.id

  await orm.user.create({
    data: { username: 'acme_admin', email: 'admin@acme.com', fullName: 'Acme Enterprise Admin', role: 'enterprise_admin', isActive: true, passwordHash, enterpriseId: acme.id, branchId: null, warehouseId: null },
  })
  await orm.user.create({
    data: { username: 'beta_admin', email: 'admin@beta.com', fullName: 'Beta Enterprise Admin', role: 'enterprise_admin', isActive: true, passwordHash, enterpriseId: beta.id, branchId: null, warehouseId: null },
  })
  await orm.user.create({
    data: { username: 'gamma_admin', email: 'admin@gamma.com', fullName: 'Gamma Enterprise Admin', role: 'enterprise_admin', isActive: true, passwordHash, enterpriseId: gamma.id, branchId: null, warehouseId: null },
  })

  await orm.user.create({
    data: { username: 'acme_hq_admin', email: 'alice@acme.com', fullName: 'Alice Johnson (HQ)', role: 'branch_admin', isActive: true, passwordHash, enterpriseId: acme.id, branchId: acmeHQ.id, warehouseId: null },
  })
  await orm.user.create({
    data: { username: 'acme_north_admin', email: 'bob@acme.com', fullName: 'Bob Smith (North)', role: 'branch_admin', isActive: true, passwordHash, enterpriseId: acme.id, branchId: acmeNorth.id, warehouseId: null },
  })
  await orm.user.create({
    data: { username: 'beta_main_admin', email: 'carol@beta.com', fullName: 'Carol Lee (Main)', role: 'branch_admin', isActive: true, passwordHash, enterpriseId: beta.id, branchId: betaMain.id, warehouseId: null },
  })
  await orm.user.create({
    data: { username: 'beta_south_admin', email: 'dave@beta.com', fullName: 'Dave Kim (South)', role: 'branch_admin', isActive: true, passwordHash, enterpriseId: beta.id, branchId: betaSouth.id, warehouseId: null },
  })
  await orm.user.create({
    data: { username: 'gamma_central_admin', email: 'eve@gamma.com', fullName: 'Eve Park (Central)', role: 'branch_admin', isActive: true, passwordHash, enterpriseId: gamma.id, branchId: gammaCentral.id, warehouseId: null },
  })

  await orm.user.create({
    data: { username: 'acme_wh1_admin', email: 'frank@acme.com', fullName: 'Frank Green (Acme WH1)', role: 'warehouse_admin', isActive: true, passwordHash, enterpriseId: acme.id, branchId: acmeHQ.id, warehouseId: acmeHQWh1.id },
  })
  await orm.user.create({
    data: { username: 'beta_wh1_admin', email: 'henry@beta.com', fullName: 'Henry Clark (Beta WH1)', role: 'warehouse_admin', isActive: true, passwordHash, enterpriseId: beta.id, branchId: betaMain.id, warehouseId: betaMainWh1.id },
  })

  // Employee (bottom of hierarchy — lives inside a warehouse)
  const wh1Employee = await orm.user.create({
    data: { username: 'acme_wh1_user', email: 'employee@acme.com', fullName: 'Warehouse Employee', role: 'user', isActive: true, passwordHash, enterpriseId: acme.id, branchId: acmeHQ.id, warehouseId: acmeHQWh1.id },
  })

  // ─── Categories (5 per enterprise) ─────────────────────
  const catNames = ['Electronics', 'Furniture', 'Office Supplies', 'Food & Beverage', 'Raw Materials']
  const catMap = new Map<string, number>()
  for (const ent of [acme, beta, gamma]) {
    for (const cn of catNames) {
      const c = await orm.category.create({
        data: { enterpriseId: ent.id, name: cn, description: `${cn} for ${ent.name}` },
      })
      catMap.set(`${ent.id}-${cn}`, (c as { id: number }).id)
    }
  }

  // ─── Suppliers (5 per enterprise) ──────────────────────
  const supplierNames = ['TechCorp Supplies', 'Global Materials', 'Premier Logistics', 'Quality Vendors', 'Fast Distributors']
  const supplierMap = new Map<string, number>()
  for (const ent of [acme, beta, gamma]) {
    for (let i = 0; i < supplierNames.length; i++) {
      const s = await orm.supplier.create({
        data: {
          enterpriseId: ent.id,
          name: `${supplierNames[i]} (${ent.code})`,
          contactPerson: `Contact ${i + 1}`,
          email: `contact${i + 1}@${ent.code.toLowerCase()}.com`,
          phone: `+1-555-${1000 + i}`,
          address: `${1000 + i} Commerce St`,
        },
      })
      supplierMap.set(`${ent.id}-${i}`, (s as { id: number }).id)
    }
  }

  // ─── Products (7 total — via db.registerItem so Lots get created) ─
  // expiryDays: relative lot expiry for the initial Lot (negative = already
  // expired, null = no expiry). Mirrors real stock that carries a shelf life
  // (migration 005: Lot.expiryDate).
  const acmeProducts = [
    { name: 'Laptop Pro 15"', sku: 'ACME-ELEC-001', categoryId: catMap.get(`${acme.id}-Electronics`)!, price: 1299.99, cost: 850, unit: 'piece', reorderLevel: 10, qty: 25, warehouseId: acmeHQWh1.id, expiryDays: 730 },
    { name: 'Wireless Keyboard', sku: 'ACME-ELEC-002', categoryId: catMap.get(`${acme.id}-Electronics`)!, price: 79.99, cost: 25, unit: 'piece', reorderLevel: 50, qty: 150, warehouseId: acmeHQWh1.id, expiryDays: 540 },
    { name: 'Office Desk', sku: 'ACME-FURN-001', categoryId: catMap.get(`${acme.id}-Furniture`)!, price: 449.99, cost: 200, unit: 'piece', reorderLevel: 8, qty: 5, warehouseId: acmeHQWh1.id, expiryDays: null },
    { name: 'Network Switch 24-port', sku: 'ACME-ELEC-003', categoryId: catMap.get(`${acme.id}-Electronics`)!, price: 299.99, cost: 140, unit: 'piece', reorderLevel: 3, qty: 2, warehouseId: acmeHQWh1.id, expiryDays: 21 },
    { name: 'Steel Shelving Unit', sku: 'ACME-FURN-002', categoryId: catMap.get(`${acme.id}-Furniture`)!, price: 189.99, cost: 80, unit: 'piece', reorderLevel: 5, qty: 12, warehouseId: acmeHQWh2.id, expiryDays: 1095 },
  ]
  const betaProducts = [
    { name: 'Cloud License Pro', sku: 'BETA-SW-001', categoryId: catMap.get(`${beta.id}-Office Supplies`)!, price: 599.99, cost: 200, unit: 'piece', reorderLevel: 0, qty: 50, warehouseId: betaMainWh1.id, expiryDays: 28 },
  ]

  for (const p of acmeProducts) {
    await registerItem(SUPER_CTX, {
      enterpriseId: acme.id,
      name: p.name, sku: p.sku,
      description: `${p.name} for Acme Corp`,
      categoryId: p.categoryId,
      price: p.price, cost: p.cost, unit: p.unit, reorderLevel: p.reorderLevel,
      warehouseId: p.warehouseId,
      initialStock: p.qty,
      costPerUnit: p.cost,
      supplierName: 'TechCorp Supplies (ACME)',
      notes: 'Initial stock from registration',
      expiryDate: p.expiryDays === null ? null : Date.now() + p.expiryDays * 86400000,
    })
  }
  for (const p of betaProducts) {
    await registerItem(SUPER_CTX, {
      enterpriseId: beta.id,
      name: p.name, sku: p.sku,
      description: `${p.name} for Beta Industries`,
      categoryId: p.categoryId,
      price: p.price, cost: p.cost, unit: p.unit, reorderLevel: p.reorderLevel,
      warehouseId: p.warehouseId,
      initialStock: p.qty,
      costPerUnit: p.cost,
      supplierName: 'TechCorp Supplies (BETA)',
      notes: 'Initial stock from registration',
      expiryDate: p.expiryDays === null ? null : Date.now() + p.expiryDays * 86400000,
    })
  }
  await registerItem(SUPER_CTX, {
    enterpriseId: gamma.id,
    name: 'Circuit Board A', sku: 'GAMM-RAW-001',
    description: 'Circuit Board A for Gamma Trading',
    categoryId: catMap.get(`${gamma.id}-Raw Materials`)!,
    price: 45.50, cost: 18, unit: 'piece', reorderLevel: 100,
    warehouseId: gammaWh.id,
    initialStock: 500,
    costPerUnit: 18,
    supplierName: 'Quality Vendors (GAMM)',
    notes: 'Initial stock from registration',
    expiryDate: Date.now() - 10 * 86400000,  // already expired — demonstrates past-expiry lots
  })

  // ─── Stock In Recorders (linked to real users — "from whom") ──
  const laptop = await orm.product.findUnique({ where: { sku: 'ACME-ELEC-001' } })
  const keyboard = await orm.product.findUnique({ where: { sku: 'ACME-ELEC-002' } })
  const switch24 = await orm.product.findUnique({ where: { sku: 'ACME-ELEC-003' } })
  const cloudLicense = await orm.product.findUnique({ where: { sku: 'BETA-SW-001' } })

  const sin1 = await db.stockIn.create(SUPER_CTX, {
    enterpriseId: acme.id, warehouseId: acmeHQWh1.id,
    personUserId: wh1Employee.id,
    personName: 'Warehouse Employee', personPhone: '+1-555-0101', personEmail: 'employee@acme.com',
    personAddress: '123 Acme Way, NY', notes: 'Q4 electronics restock', status: 'submitted',
  } as any)
  if (laptop) await db.stockIn.addItem(SUPER_CTX, sin1.id, { productId: laptop.id, warehouseId: acmeHQWh1.id, quantity: 10, unit: 'piece', costPerUnit: 850, notes: 'Laptops - Grade A', expiryDate: Date.now() + 14 * 86400000 })
  if (keyboard) await db.stockIn.addItem(SUPER_CTX, sin1.id, { productId: keyboard.id, warehouseId: acmeHQWh1.id, quantity: 50, unit: 'piece', costPerUnit: 25, notes: 'Keyboards - Bulk', expiryDate: Date.now() + 365 * 86400000 })
  if (switch24) await db.stockIn.addItem(SUPER_CTX, sin1.id, { productId: switch24.id, warehouseId: acmeHQWh1.id, quantity: 5, unit: 'piece', costPerUnit: 140, notes: 'Switches', expiryDate: Date.now() - 3 * 86400000 })

  const sin2 = await db.stockIn.create(SUPER_CTX, {
    enterpriseId: beta.id, warehouseId: betaMainWh1.id,
    personName: 'Sarah Chen', personPhone: '+1-555-0202', personEmail: 'sarah@globalmat.com',
    personAddress: '456 Commerce St, Chicago', notes: 'Software license restock', status: 'pending',
  } as any)
  if (cloudLicense) await db.stockIn.addItem(SUPER_CTX, sin2.id, { productId: cloudLicense.id, warehouseId: betaMainWh1.id, quantity: 20, unit: 'piece', costPerUnit: 200, notes: 'Annual licenses' })

  // ─── Stock Out Recorders (linked to a real user — "for whom") ──
  const sout1 = await db.stockOut.create(SUPER_CTX, {
    enterpriseId: acme.id, warehouseId: acmeHQWh1.id,
    personUserId: wh1Employee.id,
    personName: 'Warehouse Employee', personPhone: '+1-555-9001', personEmail: 'employee@acme.com',
    personAddress: '123 Acme Way, NY', notes: 'Employee equipment issue', status: 'returned',
  } as any)
  if (laptop) await db.stockOut.addItem(SUPER_CTX, sout1.id, { productId: laptop.id, warehouseId: acmeHQWh1.id, quantity: 5, unit: 'piece', isReturnable: true, returnDeadline: '2026-03-01', notes: 'Rental units' })
  if (keyboard) await db.stockOut.addItem(SUPER_CTX, sout1.id, { productId: keyboard.id, warehouseId: acmeHQWh1.id, quantity: 20, unit: 'piece', isReturnable: false, returnDeadline: null, notes: 'Consumable' })

  const sout2 = await db.stockOut.create(SUPER_CTX, {
    enterpriseId: acme.id, warehouseId: acmeHQWh1.id,
    personName: 'StartupXYZ', personPhone: '+1-555-9002', personEmail: 'procurement@startupxyz.io',
    personAddress: '101 Innovation Way, SF', notes: 'New office setup', status: 'pending',
  } as any)
  if (switch24) await db.stockOut.addItem(SUPER_CTX, sout2.id, { productId: switch24.id, warehouseId: acmeHQWh1.id, quantity: 2, unit: 'piece', isReturnable: false, returnDeadline: null, notes: 'Office network' })

  // ─── Customers ────────────────────────────────────────────
  const cust1 = await db.customers.create(SUPER_CTX, {
    enterpriseId: acme.id, name: "Sarah Miller", phone: "+1-555-3001", email: "sarah.miller@example.com",
    address: "12 Madison Ave, New York, NY", notes: "Retail regular",
  } as any)
  const cust2 = await db.customers.create(SUPER_CTX, {
    enterpriseId: acme.id, name: "John's Cafe", phone: "+1-555-3002", email: "orders@johnscafe.example.com",
    address: "88 Parkside Rd, Brooklyn, NY", notes: "Wholesale — buys on credit (15 days)",
  } as any)
  await db.customers.create(SUPER_CTX, {
    enterpriseId: acme.id, name: "Downtown Offices LLC", phone: "+1-555-3003", email: "admin@downtownoffices.example.com",
    address: "5th Ave, New York, NY", notes: "Corporate account",
  } as any)

  // ─── Sales (POS) ───────────────────────────────────────
  // Sale 1 — today, walk-in, cash + card mix, 15% VAT (Ethiopian tax module
  // breakdown), returns 1 keyboard later
  const sale1 = await db.sales.create(SUPER_CTX, {
    warehouseId: acmeHQWh1.id,
    items: [
      { productId: laptop!.id, quantity: 1, unitPrice: 1299.99 },
      { productId: keyboard!.id, quantity: 2, unitPrice: 79.99 },
    ],
    discountAmount: 50, taxes: [{ taxKey: 'vat' }],
    payments: [
      { method: 'cash', amount: 1000 },
      { method: 'card', amount: 621.47 },
    ],
    notes: 'Walk-in purchase',
  } as any)
  // Return one keyboard from sale 1 (restock + cash refund)
  const sale1ItemKeyboard = (await orm.saleItem.findMany({ where: { saleId: sale1.id } }))[1]
  if (sale1ItemKeyboard) {
    await db.sales.createReturn(SUPER_CTX, sale1.id, {
      items: [{ saleItemId: sale1ItemKeyboard.id, quantity: 1, restock: true, reason: 'customer_return' }],
      refundMethod: 'cash', notes: 'Wrong color — refunded cash',
    } as any)
  }

  // Sale 2 — 3 days ago, customer Sarah Miller, card, no tax
  const sale2 = await db.sales.create(SUPER_CTX, {
    warehouseId: acmeHQWh1.id,
    items: [{ productId: keyboard!.id, quantity: 5, unitPrice: 74.99, discount: 24.95 }],
    customerId: cust1.id,
    payments: [{ method: 'card', amount: 350 }],
    notes: 'Bulk keyboard purchase',
  } as any)

  // Sale 3 — 6 days ago, credit sale for John's Cafe: 15% VAT breakdown,
  // partial payment, outstanding debt
  const sale3 = await db.sales.create(SUPER_CTX, {
    warehouseId: acmeHQWh1.id,
    items: [{ productId: laptop!.id, quantity: 2, unitPrice: 1249.99 }],
    customerId: cust2.id,
    taxes: [{ taxKey: 'vat' }],
    payments: [{ method: 'bank_transfer', amount: 1000, reference: 'TRF-8841' }],
    notes: 'Credit sale — 15 days',
  } as any)

  // Sale 4 — today, mobile money, switch
  const sale4 = await db.sales.create(SUPER_CTX, {
    warehouseId: acmeHQWh1.id,
    items: [{ productId: switch24!.id, quantity: 1, unitPrice: 279.99, discount: 30 }],
    customerName: 'Walk-in',
    payments: [{ method: 'mobile_money', amount: 249.99 }],
  } as any)

  // Backdate sales so reports/charts show a time series
  const daysAgo = (n: number) => Date.now() - n * 86400000
  await backdateSale(sale1.id, daysAgo(0))
  await backdateSale(sale2.id, daysAgo(3))
  await backdateSale(sale3.id, daysAgo(6))
  await backdateSale(sale4.id, daysAgo(0))

  // ─── Orders (3, mixed) ─────────────────────────────────
  const acmeSupplier1Id = supplierMap.get(`${acme.id}-0`)!
  const acmeSupplier2Id = supplierMap.get(`${acme.id}-1`)!
  await db.orders.create(SUPER_CTX, {
    enterpriseId: acme.id, type: 'purchase', supplierId: acmeSupplier1Id, warehouseId: acmeHQWh1.id,
    totalAmount: 12750, notes: 'Q4 restock order',
  } as any)
  await db.orders.create(SUPER_CTX, {
    enterpriseId: acme.id, type: 'purchase', supplierId: acmeSupplier2Id, warehouseId: acmeHQWh1.id,
    totalAmount: 0, notes: 'Awaiting approval',
  } as any)
  await db.orders.create(SUPER_CTX, {
    enterpriseId: acme.id, type: 'sales', supplierId: null, warehouseId: acmeHQWh1.id,
    totalAmount: 6499.95, notes: 'Corporate client order',
  } as any)

  // ─── Expenses (8 demo rows, every category, spread over the last 30 days) ──
  // Enterprise-wide entries carry warehouseId: null; warehouse-tied ones point
  // at the seeded Acme warehouses. spentAt = the business date (epoch ms).
  const demoExpenses: Array<{ category: string; description: string; amount: number; daysAgo: number; warehouseId: number | null }> = [
    { category: 'rent', description: 'Monthly warehouse rent — Acme HQ', amount: 2500, daysAgo: 25, warehouseId: null },
    { category: 'utilities', description: 'Electricity and water — Acme HQ Main WH', amount: 480.55, daysAgo: 20, warehouseId: acmeHQWh1.id },
    { category: 'salaries', description: 'Monthly payroll — warehouse staff', amount: 9500, daysAgo: 15, warehouseId: null },
    { category: 'transport', description: 'Freight for Q4 electronics restock', amount: 320, daysAgo: 12, warehouseId: acmeHQWh1.id },
    { category: 'supplies', description: 'Packaging materials and labels', amount: 145.99, daysAgo: 9, warehouseId: acmeHQWh2.id },
    { category: 'marketing', description: 'Q4 promotional campaign', amount: 750, daysAgo: 6, warehouseId: null },
    { category: 'maintenance', description: 'Forklift service — Acme HQ Main WH', amount: 210.40, daysAgo: 3, warehouseId: acmeHQWh1.id },
    { category: 'tax_fees', description: 'City business license renewal', amount: 1250, daysAgo: 1, warehouseId: null },
  ]
  for (const x of demoExpenses) {
    await db.expenses.create(SUPER_CTX, {
      enterpriseId: acme.id, warehouseId: x.warehouseId,
      category: x.category, description: x.description, amount: x.amount,
      spentAt: daysAgo(x.daysAgo),
    } as any)
  }

  // ─── Features (5 per enterprise) ───────────────────────
  const featureNames = ['inventory_tracking', 'multi_warehouse', 'ai_assistant', 'lot_tracking', 'advanced_reports']
  for (const ent of [acme, beta, gamma]) {
    for (const fname of featureNames) {
      await orm.feature.create({
        data: { enterpriseId: ent.id, feature: fname, enabled: true },
      })
    }
  }

  // ─── Default permission grants for every user ─────────
  await seedAllExistingUsers()

  // ─── Audit trail ───────────────────────────────────────
  await orm.auditLog.create({
    data: { userId: superadmin.id, enterpriseId: null, action: 'seed.run', entity: 'System', entityId: null, details: 'Seed completed — 3 enterprises, 5 branches, 7 warehouses, 12 users, 7 products, 2 stock-in recorders, 2 stock-out recorders, 3 customers, 4 sales (1 with a return, 1 credit sale), 3 orders, 8 expenses' },
  })

  const counts = {
    enterprises: await orm.enterprise.count(),
    branches: await orm.branch.count(),
    warehouses: await orm.warehouse.count(),
    users: await orm.user.count(),
    products: await orm.product.count(),
    lots: await orm.lot.count(),
    customers: await orm.customer.count(),
    sales: await orm.sale.count(),
    expenses: await orm.expense.count(),
  }
  console.log('[seed] complete:', JSON.stringify(counts))
}

/** Move a seeded sale (and its rows) to a different timestamp so reports show
 *  a realistic time series. Only used by the demo seed. */
async function backdateSale(saleId: number, ts: number): Promise<void> {
  await orm.sale.update({ where: { id: saleId }, data: { createdAt: ts, updatedAt: ts } })
  const items = await orm.saleItem.findMany({ where: { saleId } })
  for (const it of items) {
    await orm.saleItem.update({ where: { id: it.id }, data: { createdAt: ts, updatedAt: ts } })
  }
  const payments = await orm.salePayment.findMany({ where: { saleId } })
  for (const p of payments) {
    await orm.salePayment.update({ where: { id: p.id }, data: { paidAt: ts, createdAt: ts, updatedAt: ts } })
  }
  const returns = await orm.saleReturn.findMany({ where: { saleId } })
  for (const r of returns) {
    await orm.saleReturn.update({ where: { id: r.id }, data: { returnedAt: ts + 3600000, createdAt: ts + 3600000, updatedAt: ts + 3600000 } })
  }
}

/** Wipe all data (order matters — children first). Kept as a helper for reset flows. */
async function wipeDatabase(): Promise<void> {
  const tables = [
    'SaleReturn', 'SalePayment', 'SaleItem', 'SaleTax', 'Sale', 'Customer',
    'Expense', 'TaxConfig',
    'AuditLog', 'NonReturnable', 'NonReturnableRecorder', 'Return', 'ReturnRecorder',
    'StockOutItem', 'StockOutRecorder', 'StockInItem', 'StockInRecorder',
    'OrderItem', 'Order', 'Stock', 'Lot', 'AttachmentMeta', 'Attachment',
    'Product', 'Supplier', 'Category', 'Condition', 'UserPermission', 'User',
    'Warehouse', 'Branch', 'Feature', 'Enterprise',
  ]
  for (const t of tables) {
    try { await (orm as any)[t.charAt(0).toLowerCase() + t.slice(1)].deleteMany({}) } catch { /* table may not exist yet */ }
  }
}

/** True when the database has no users yet (fresh deploy → seed it). */
export async function isDatabaseEmpty(): Promise<boolean> {
  try {
    const count = await orm.user.count()
    return count === 0
  } catch {
    return true
  }
}
