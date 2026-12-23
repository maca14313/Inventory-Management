/**
 * MySQL Layer — mysql2/promise pool + schema metadata + startup migrations.
 *
 * Deployment-guide compliance (cPanel + Passenger + Node.js + MySQL):
 *   §1/§7   Database is MySQL/MariaDB provided by cPanel.
 *   §5.2    Runtime driver: mysql2 (NO better-sqlite3 / native dev-only modules).
 *   §5.4    ping() = SELECT 1 — the health endpoint's DB probe.
 *   §5.5    runMigrations() — idempotent, transactional, tracked in
 *           schema_migrations (version VARCHAR(255) PRIMARY KEY,
 *           applied_at DATETIME(3)). Called from src/instrumentation.ts at
 *           app startup (never at install) and scripts/migrate.js.
 *   §5.6    Build-phase no-op: during `next build` no pool is created;
 *           ping() is a no-op and queries throw only if actually executed.
 *   §10     PROD_DATABASE_URL (mysql://user:pass@host:port/db) is parsed and
 *           validated BEFORE the driver sees it; malformed values and
 *           obvious placeholder text fail fast with a human-readable error.
 *   §16     Pool: MYSQL_POOL_SIZE (default 5) per process, waitForConnections,
 *           queueLimit 0, enableKeepAlive, 60s idleTimeout.
 *   §17     multipleStatements: false (SQL-injection safety).
 *
 * Storage conventions (unchanged from the previous engine — same column
 * names, same wire format):
 *   - table & column names = model & field names (PascalCase tables)
 *   - BOOLEAN  → TINYINT(1) 0/1
 *   - DATETIME → BIGINT epoch milliseconds (JS numbers throughout the app)
 *
 * No ORM engine, no codegen — pure mysql2.
 */

import mysql, { type Pool, type PoolConnection } from 'mysql2/promise'
import { AsyncLocalStorage } from 'node:async_hooks'
import fs from 'fs'
import path from 'path'

// ─── Build-phase detection (guide §5.6) ────────────────────

export const isBuildPhase =
  process.env.NEXT_PHASE === 'phase-production-build' ||
  process.env.NEXT_BUILD === 'true'

// ─── Transaction context (per-$transaction dedicated connection) ────

/** AsyncLocalStorage carries the dedicated connection through every await
 *  inside orm.$transaction() — helpers below transparently pick it up. */
export const txStorage = new AsyncLocalStorage<{ conn: PoolConnection }>()

// ─── URL parsing + validation (guide §10) ──────────────────

export interface ParsedDbUrl {
  host: string
  port: number
  user: string
  password: string
  database: string
}

let parsedUrlCache: ParsedDbUrl | null = null
let parsedUrlError: string | null = null

/** Obvious placeholder text that must never reach the driver (guide §10). */
const PLACEHOLDER_PATTERNS = [
  /your-mysql-host/i,
  /your-app-user/i,
  /^user:password(@|$)/,
  /change-?me/i,
  /your-?password/i,
]

export function parseDatabaseUrl(): ParsedDbUrl {
  if (parsedUrlCache) return parsedUrlCache
  if (parsedUrlError) throw new Error(parsedUrlError)
  const raw = process.env.PROD_DATABASE_URL
  try {
    if (!raw) {
      throw new Error(
        'PROD_DATABASE_URL is not set. Create a MySQL database in cPanel (guide §7), ' +
        'then set PROD_DATABASE_URL=mysql://cpuser_appuser:password@localhost:3306/cpuser_yourapp (guide §10).'
      )
    }
    if (!/^mysql2?:\/\//.test(raw)) {
      throw new Error(
        `PROD_DATABASE_URL must start with mysql:// (got: "${raw.slice(0, 24)}…"). See guide §7/§10.`
      )
    }
    for (const p of PLACEHOLDER_PATTERNS) {
      if (p.test(raw)) {
        throw new Error(
          'PROD_DATABASE_URL still contains placeholder text — replace it with the real ' +
          'connection URL from the MySQL Database Wizard (guide §7/§10).'
        )
      }
    }
    const u = new URL(raw)
    const database = decodeURIComponent(u.pathname.replace(/^\//, ''))
    if (!u.username || !database) {
      throw new Error(
        'PROD_DATABASE_URL is incomplete — it needs a username, a password and a database ' +
        'name: mysql://USER:PASSWORD@localhost:3306/DATABASE (guide §10).'
      )
    }
    parsedUrlCache = {
      host: u.hostname || 'localhost',
      port: u.port ? Number(u.port) : 3306,
      user: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
      database,
    }
    return parsedUrlCache
  } catch (err) {
    // Remember the human-readable failure (fail fast on every later use).
    parsedUrlError = err instanceof Error ? err.message : String(err)
    throw err
  }
}

// ─── Pool singleton (guide §16) ─────────────────────────────

const globalForMysql = globalThis as unknown as {
  __imsMysqlPool?: Pool
}

export function getPool(): Pool {
  let pool = globalForMysql.__imsMysqlPool
  if (pool) return pool
  const { host, port, user, password, database } = parseDatabaseUrl()
  const poolSize = Math.max(1, Number(process.env.MYSQL_POOL_SIZE || 5))
  pool = mysql.createPool({
    host,
    port,
    user,
    password,
    database,
    // §16: pool of 5 per process on shared hosting; queue instead of erroring.
    connectionLimit: poolSize,
    maxIdle: poolSize,
    waitForConnections: true,
    queueLimit: 0,
    enableKeepAlive: true,
    idleTimeout: 60000, // 60s — no cold reconnects (§16)
    // MySQL 8/9 hosts that authenticate with caching_sha2_password over a
    // non-TLS connection require the server's RSA public key. Opt-in only
    // (MYSQL_ALLOW_PUBLIC_KEY=true) — cPanel MariaDB/MySQL5.7-style hosts
    // with mysql_native_password never need it, so the default stays off.
    ...(String(process.env.MYSQL_ALLOW_PUBLIC_KEY || '').toLowerCase() === 'true'
      ? { allowPublicKeyRetrieval: true }
      : {}),
    // §17 SQL-injection safety:
    multipleStatements: false,
    // SUM()/AVG() over INT/BIGINT come back as DECIMAL — return real numbers.
    decimalNumbers: true,
    charset: 'utf8mb4',
  })
  globalForMysql.__imsMysqlPool = pool
  return pool
}

/** The connection a query must run on: the ambient $transaction connection,
 *  or the shared pool. Throws during the build phase (§5.6 — no pool there). */
function target(): Pool | PoolConnection {
  if (isBuildPhase) {
    throw new Error(
      'Database queries are not available during `next build` (guide §5.6). ' +
      'This query executes at runtime only.'
    )
  }
  const store = txStorage.getStore()
  return store ? store.conn : getPool()
}

// ─── Query helpers (used by orm.ts) ────────────────────────

export async function all<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = []
): Promise<T[]> {
  const [rows] = await target().query(sql, params)
  return rows as T[]
}

export async function get<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = []
): Promise<T | null> {
  const rows = await all<T>(sql, params)
  return rows.length ? rows[0] : null
}

export interface RunResult { insertId: number; affectedRows: number }

export async function run(sql: string, params: unknown[] = []): Promise<RunResult> {
  const [result] = await target().query(sql, params)
  const r = result as { insertId?: number; affectedRows?: number }
  return { insertId: Number(r.insertId ?? 0), affectedRows: Number(r.affectedRows ?? 0) }
}

/** Health probe (guide §5.4) — no-op during the build phase (§5.6). */
export async function ping(): Promise<boolean> {
  if (isBuildPhase) return true
  await get('SELECT 1 AS ok')
  return true
}

// ─── Schema metadata (drives the ORM query engine in orm.ts) ───────────────

export type FieldType = 'int' | 'float' | 'string' | 'bool' | 'datetime'

export interface FieldDef {
  type: FieldType
  default?: unknown
  nullable?: boolean
}

export interface RelationDef {
  kind: 'toOne' | 'ToMany'
  /** toOne: FK column on THIS model */
  fk?: string
  /** toMany: model + FK column on the RELATED model pointing back here */
  relatedModel?: string
  relatedFk?: string
}

export interface ModelDef {
  fields: Record<string, FieldDef>
  relations: Record<string, RelationDef>
  /** compound unique keys, e.g. { userId_ability: ['userId', 'ability'] } */
  compoundUniques?: Record<string, string[]>
}

const DT: FieldDef = { type: 'datetime' }
const DTN: FieldDef = { type: 'datetime', nullable: true }
const INT: FieldDef = { type: 'int', default: 0 }
const INTN: FieldDef = { type: 'int', nullable: true }
const STR: FieldDef = { type: 'string', default: '' }
const STRN: FieldDef = { type: 'string', nullable: true }
const BOOL: FieldDef = { type: 'bool', default: false }
const FLT: FieldDef = { type: 'float', default: 0 }

export const MODELS: Record<string, ModelDef> = {
  Enterprise: {
    fields: {
      id: { type: 'int' }, name: { type: 'string' }, code: { type: 'string' },
      contactEmail: STR, contactPhone: STR, address: STR,
      isActive: { type: 'bool', default: true },
      maxBranches: { type: 'int', default: 10 }, maxWarehouses: { type: 'int', default: 50 }, maxUsers: { type: 'int', default: 100 },
      createdAt: DT, updatedAt: DT,
    },
    relations: {
      branches: { kind: 'ToMany', relatedModel: 'Branch', relatedFk: 'enterpriseId' },
      warehouses: { kind: 'ToMany', relatedModel: 'Warehouse', relatedFk: 'enterpriseId' },
      users: { kind: 'ToMany', relatedModel: 'User', relatedFk: 'enterpriseId' },
      lots: { kind: 'ToMany', relatedModel: 'Lot', relatedFk: 'enterpriseId' },
      attachments: { kind: 'ToMany', relatedModel: 'Attachment', relatedFk: 'enterpriseId' },
      taxConfigs: { kind: 'ToMany', relatedModel: 'TaxConfig', relatedFk: 'enterpriseId' },
      expenses: { kind: 'ToMany', relatedModel: 'Expense', relatedFk: 'enterpriseId' },
    },
  },
  Branch: {
    fields: {
      id: { type: 'int' }, enterpriseId: { type: 'int' }, name: { type: 'string' }, code: { type: 'string' },
      location: STR, managerName: STR, managerEmail: STR,
      maxWarehouses: { type: 'int', default: 20 }, maxUsers: { type: 'int', default: 50 },
      isActive: { type: 'bool', default: true }, createdAt: DT, updatedAt: DT,
    },
    relations: {
      enterprise: { kind: 'toOne', fk: 'enterpriseId', relatedModel: 'Enterprise' },
      warehouses: { kind: 'ToMany', relatedModel: 'Warehouse', relatedFk: 'branchId' },
      users: { kind: 'ToMany', relatedModel: 'User', relatedFk: 'branchId' },
    },
  },
  Warehouse: {
    fields: {
      id: { type: 'int' }, enterpriseId: { type: 'int' }, branchId: { type: 'int' },
      name: { type: 'string' }, code: { type: 'string' }, location: STR,
      capacity: { type: 'int', default: 1000 }, maxUsers: { type: 'int', default: 20 },
      managerName: STR, isActive: { type: 'bool', default: true }, createdAt: DT, updatedAt: DT,
    },
    relations: {
      enterprise: { kind: 'toOne', fk: 'enterpriseId', relatedModel: 'Enterprise' },
      branch: { kind: 'toOne', fk: 'branchId', relatedModel: 'Branch' },
      stock: { kind: 'ToMany', relatedModel: 'Stock', relatedFk: 'warehouseId' },
      lots: { kind: 'ToMany', relatedModel: 'Lot', relatedFk: 'warehouseId' },
      users: { kind: 'ToMany', relatedModel: 'User', relatedFk: 'warehouseId' },
    },
  },
  User: {
    fields: {
      id: { type: 'int' }, enterpriseId: INTN, branchId: INTN, warehouseId: INTN,
      username: { type: 'string' }, email: STR, fullName: { type: 'string' },
      role: { type: 'string' }, isActive: { type: 'bool', default: true },
      passwordHash: { type: 'string' }, mustResetPassword: BOOL,
      createdAt: DT, updatedAt: DT,
    },
    relations: {
      enterprise: { kind: 'toOne', fk: 'enterpriseId', relatedModel: 'Enterprise' },
      branch: { kind: 'toOne', fk: 'branchId', relatedModel: 'Branch' },
      warehouse: { kind: 'toOne', fk: 'warehouseId', relatedModel: 'Warehouse' },
      permissions: { kind: 'ToMany', relatedModel: 'UserPermission', relatedFk: 'userId' },
    },
  },
  UserPermission: {
    fields: {
      id: { type: 'int' }, userId: { type: 'int' }, ability: { type: 'string' },
      canUse: { type: 'bool', default: true }, canDelegate: BOOL,
      grantedById: INTN, createdAt: DT, updatedAt: DT,
    },
    relations: {
      user: { kind: 'toOne', fk: 'userId', relatedModel: 'User' },
      grantedBy: { kind: 'toOne', fk: 'grantedById', relatedModel: 'User' },
    },
    compoundUniques: { userId_ability: ['userId', 'ability'] },
  },
  Category: {
    fields: {
      id: { type: 'int' }, enterpriseId: { type: 'int' }, name: { type: 'string' },
      description: STR, createdAt: DT, updatedAt: DT,
    },
    relations: {
      enterprise: { kind: 'toOne', fk: 'enterpriseId', relatedModel: 'Enterprise' },
      products: { kind: 'ToMany', relatedModel: 'Product', relatedFk: 'categoryId' },
    },
  },
  Condition: {
    fields: {
      id: { type: 'int' }, enterpriseId: { type: 'int' }, name: { type: 'string' },
      description: STR, createdAt: DT, updatedAt: DT,
    },
    relations: { enterprise: { kind: 'toOne', fk: 'enterpriseId', relatedModel: 'Enterprise' } },
  },
  Supplier: {
    fields: {
      id: { type: 'int' }, enterpriseId: { type: 'int' }, name: { type: 'string' },
      contactPerson: STR, email: STR, phone: STR, address: STR, createdAt: DT, updatedAt: DT,
    },
    relations: {
      enterprise: { kind: 'toOne', fk: 'enterpriseId', relatedModel: 'Enterprise' },
      orders: { kind: 'ToMany', relatedModel: 'Order', relatedFk: 'supplierId' },
    },
  },
  Product: {
    fields: {
      id: { type: 'int' }, enterpriseId: { type: 'int' }, name: { type: 'string' },
      sku: { type: 'string' }, description: STR, categoryId: INTN,
      price: FLT, cost: FLT, unit: { type: 'string', default: 'piece' },
      reorderLevel: { type: 'int', default: 10 }, isActive: { type: 'bool', default: true },
      createdAt: DT, updatedAt: DT,
    },
    relations: {
      enterprise: { kind: 'toOne', fk: 'enterpriseId', relatedModel: 'Enterprise' },
      category: { kind: 'toOne', fk: 'categoryId', relatedModel: 'Category' },
      stock: { kind: 'ToMany', relatedModel: 'Stock', relatedFk: 'productId' },
      lots: { kind: 'ToMany', relatedModel: 'Lot', relatedFk: 'productId' },
    },
  },
  Stock: {
    fields: {
      id: { type: 'int' }, productId: { type: 'int' }, warehouseId: { type: 'int' },
      quantity: INT, createdAt: DT, updatedAt: DT,
    },
    relations: {
      product: { kind: 'toOne', fk: 'productId', relatedModel: 'Product' },
      warehouse: { kind: 'toOne', fk: 'warehouseId', relatedModel: 'Warehouse' },
    },
    compoundUniques: { productId_warehouseId: ['productId', 'warehouseId'] },
  },
  Lot: {
    fields: {
      id: { type: 'int' }, lotNumber: { type: 'string' }, productId: { type: 'int' },
      warehouseId: { type: 'int' }, enterpriseId: { type: 'int' },
      quantity: { type: 'int' }, remainingQty: { type: 'int' },
      unit: { type: 'string', default: 'piece' }, costPerUnit: FLT,
      supplierName: STRN, source: { type: 'string' }, sourceRef: STRN, notes: STRN,
      conditionId: INTN, receivedDate: DT, expiryDate: INTN, closedAt: DTN, createdAt: DT, updatedAt: DT,
    },
    relations: {
      product: { kind: 'toOne', fk: 'productId', relatedModel: 'Product' },
      warehouse: { kind: 'toOne', fk: 'warehouseId', relatedModel: 'Warehouse' },
      enterprise: { kind: 'toOne', fk: 'enterpriseId', relatedModel: 'Enterprise' },
      condition: { kind: 'toOne', fk: 'conditionId', relatedModel: 'Condition' },
    },
  },
  Order: {
    fields: {
      id: { type: 'int' }, enterpriseId: { type: 'int' }, type: { type: 'string' },
      supplierId: INTN, warehouseId: INTN, status: { type: 'string' },
      totalAmount: FLT, notes: STR, createdBy: INTN, createdAt: DT, updatedAt: DT,
    },
    relations: {
      enterprise: { kind: 'toOne', fk: 'enterpriseId', relatedModel: 'Enterprise' },
      supplier: { kind: 'toOne', fk: 'supplierId', relatedModel: 'Supplier' },
      warehouse: { kind: 'toOne', fk: 'warehouseId', relatedModel: 'Warehouse' },
      createdByUser: { kind: 'toOne', fk: 'createdBy', relatedModel: 'User' },
      items: { kind: 'ToMany', relatedModel: 'OrderItem', relatedFk: 'orderId' },
    },
  },
  OrderItem: {
    fields: {
      id: { type: 'int' }, orderId: { type: 'int' }, productId: { type: 'int' },
      warehouseId: { type: 'int' }, quantity: INT, unitPrice: FLT, createdAt: DT, updatedAt: DT,
    },
    relations: {
      order: { kind: 'toOne', fk: 'orderId', relatedModel: 'Order' },
      product: { kind: 'toOne', fk: 'productId', relatedModel: 'Product' },
      warehouse: { kind: 'toOne', fk: 'warehouseId', relatedModel: 'Warehouse' },
    },
  },
  StockInRecorder: {
    fields: {
      id: { type: 'int' }, enterpriseId: { type: 'int' }, warehouseId: { type: 'int' },
      recorderCode: { type: 'string' }, personName: STR, personPhone: STR, personEmail: STR,
      personAddress: STR, notes: STR, status: { type: 'string', default: 'pending' },
      personUserId: INTN, createdAt: DT, updatedAt: DT,
    },
    relations: {
      enterprise: { kind: 'toOne', fk: 'enterpriseId', relatedModel: 'Enterprise' },
      warehouse: { kind: 'toOne', fk: 'warehouseId', relatedModel: 'Warehouse' },
      personUser: { kind: 'toOne', fk: 'personUserId', relatedModel: 'User' },
      items: { kind: 'ToMany', relatedModel: 'StockInItem', relatedFk: 'recorderId' },
    },
  },
  StockInItem: {
    fields: {
      id: { type: 'int' }, recorderId: { type: 'int' }, productId: { type: 'int' },
      warehouseId: { type: 'int' }, quantity: INT, unit: { type: 'string', default: 'piece' },
      costPerUnit: FLT, notes: STR, conditionId: INTN, createdAt: DT, updatedAt: DT,
    },
    relations: {
      recorder: { kind: 'toOne', fk: 'recorderId', relatedModel: 'StockInRecorder' },
      product: { kind: 'toOne', fk: 'productId', relatedModel: 'Product' },
      warehouse: { kind: 'toOne', fk: 'warehouseId', relatedModel: 'Warehouse' },
      condition: { kind: 'toOne', fk: 'conditionId', relatedModel: 'Condition' },
    },
  },
  StockOutRecorder: {
    fields: {
      id: { type: 'int' }, enterpriseId: { type: 'int' }, warehouseId: { type: 'int' },
      recorderCode: { type: 'string' }, personName: STR, personPhone: STR, personEmail: STR,
      personAddress: STR, notes: STR, status: { type: 'string', default: 'pending' },
      personUserId: INTN, createdAt: DT, updatedAt: DT,
    },
    relations: {
      enterprise: { kind: 'toOne', fk: 'enterpriseId', relatedModel: 'Enterprise' },
      warehouse: { kind: 'toOne', fk: 'warehouseId', relatedModel: 'Warehouse' },
      personUser: { kind: 'toOne', fk: 'personUserId', relatedModel: 'User' },
      items: { kind: 'ToMany', relatedModel: 'StockOutItem', relatedFk: 'recorderId' },
    },
  },
  StockOutItem: {
    fields: {
      id: { type: 'int' }, recorderId: { type: 'int' }, productId: { type: 'int' },
      warehouseId: { type: 'int' }, quantity: INT, unit: { type: 'string', default: 'piece' },
      isReturnable: BOOL, returnDeadline: DTN, notes: STR, conditionId: INTN,
      createdAt: DT, updatedAt: DT,
    },
    relations: {
      recorder: { kind: 'toOne', fk: 'recorderId', relatedModel: 'StockInRecorder' },
      product: { kind: 'toOne', fk: 'productId', relatedModel: 'Product' },
      warehouse: { kind: 'toOne', fk: 'warehouseId', relatedModel: 'Warehouse' },
      condition: { kind: 'toOne', fk: 'conditionId', relatedModel: 'Condition' },
      returns: { kind: 'ToMany', relatedModel: 'Return', relatedFk: 'stockOutItemId' },
      nonReturnables: { kind: 'ToMany', relatedModel: 'NonReturnable', relatedFk: 'stockOutItemId' },
    },
  },
  ReturnRecorder: {
    fields: {
      id: { type: 'int' }, enterpriseId: { type: 'int' }, recorderCode: { type: 'string' },
      personName: STR, personPhone: STR, personEmail: STR, personAddress: STR, notes: STR,
      status: { type: 'string', default: 'completed' }, itemCount: INT, totalQty: INT,
      personUserId: INTN, createdAt: DT, updatedAt: DT,
    },
    relations: {
      enterprise: { kind: 'toOne', fk: 'enterpriseId', relatedModel: 'Enterprise' },
      personUser: { kind: 'toOne', fk: 'personUserId', relatedModel: 'User' },
      returns: { kind: 'ToMany', relatedModel: 'Return', relatedFk: 'returnRecorderId' },
    },
  },
  Return: {
    fields: {
      id: { type: 'int' }, stockOutItemId: { type: 'int' }, returnRecorderId: INTN,
      quantity: INT, unit: { type: 'string', default: 'piece' }, notes: STR,
      returnedAt: DT, createdAt: DT, updatedAt: DT,
    },
    relations: {
      stockOutItem: { kind: 'toOne', fk: 'stockOutItemId', relatedModel: 'StockOutItem' },
      returnRecorder: { kind: 'toOne', fk: 'returnRecorderId', relatedModel: 'ReturnRecorder' },
    },
  },
  NonReturnableRecorder: {
    fields: {
      id: { type: 'int' }, enterpriseId: { type: 'int' }, recorderCode: { type: 'string' },
      personName: STR, personPhone: STR, personEmail: STR, personAddress: STR, notes: STR,
      status: { type: 'string', default: 'completed' }, itemCount: INT, totalQty: INT,
      personUserId: INTN, createdAt: DT, updatedAt: DT,
    },
    relations: {
      enterprise: { kind: 'toOne', fk: 'enterpriseId', relatedModel: 'Enterprise' },
      personUser: { kind: 'toOne', fk: 'personUserId', relatedModel: 'User' },
      nonReturnables: { kind: 'ToMany', relatedModel: 'NonReturnable', relatedFk: 'nonReturnableRecorderId' },
    },
  },
  NonReturnable: {
    fields: {
      id: { type: 'int' }, stockOutItemId: { type: 'int' }, nonReturnableRecorderId: INTN,
      quantity: INT, unit: { type: 'string', default: 'piece' },
      reason: { type: 'string' }, reasonDetail: STR, notes: STR,
      decidedAt: DT, createdAt: DT, updatedAt: DT,
    },
    relations: {
      stockOutItem: { kind: 'toOne', fk: 'stockOutItemId', relatedModel: 'StockOutItem' },
      nonReturnableRecorder: { kind: 'toOne', fk: 'nonReturnableRecorderId', relatedModel: 'NonReturnableRecorder' },
    },
  },
  AuditLog: {
    fields: {
      id: { type: 'int' }, userId: INTN, enterpriseId: INTN,
      action: { type: 'string' }, entity: { type: 'string' }, entityId: INTN,
      details: STR, createdAt: DT,
    },
    relations: {
      user: { kind: 'toOne', fk: 'userId', relatedModel: 'User' },
      enterprise: { kind: 'toOne', fk: 'enterpriseId', relatedModel: 'Enterprise' },
    },
  },
  Feature: {
    fields: {
      id: { type: 'int' }, enterpriseId: { type: 'int' }, feature: { type: 'string' },
      enabled: { type: 'bool', default: true }, createdAt: DT, updatedAt: DT,
    },
    relations: { enterprise: { kind: 'toOne', fk: 'enterpriseId', relatedModel: 'Enterprise' } },
    compoundUniques: { enterpriseId_feature: ['enterpriseId', 'feature'] },
  },
  Attachment: {
    fields: {
      id: { type: 'int' }, enterpriseId: { type: 'int' }, branchId: INTN, warehouseId: INTN,
      fileName: { type: 'string' }, storedName: { type: 'string' }, mimeType: { type: 'string' },
      originalSize: { type: 'int' }, storedSize: { type: 'int' },
      isImage: BOOL, isMultiFile: BOOL, fileCount: { type: 'int', default: 1 },
      fileCategory: { type: 'string', default: 'other' },
      fileListJson: { type: 'string', default: '[]' }, previewData: STR,
      entityType: { type: 'string', default: 'standalone' }, entityId: INTN,
      title: STR, description: STR, uploadedById: INTN, createdAt: DT, updatedAt: DT,
    },
    relations: {
      enterprise: { kind: 'toOne', fk: 'enterpriseId', relatedModel: 'Enterprise' },
      branch: { kind: 'toOne', fk: 'branchId', relatedModel: 'Branch' },
      warehouse: { kind: 'toOne', fk: 'warehouseId', relatedModel: 'Warehouse' },
      uploadedBy: { kind: 'toOne', fk: 'uploadedById', relatedModel: 'User' },
      metaFields: { kind: 'ToMany', relatedModel: 'AttachmentMeta', relatedFk: 'attachmentId' },
    },
  },
  AttachmentMeta: {
    fields: {
      id: { type: 'int' }, attachmentId: { type: 'int' }, key: { type: 'string' },
      value: STR, description: STR, createdAt: DT, updatedAt: DT,
    },
    relations: { attachment: { kind: 'toOne', fk: 'attachmentId', relatedModel: 'Attachment' } },
  },
  Customer: {
    fields: {
      id: { type: 'int' }, enterpriseId: { type: 'int' }, name: { type: 'string' },
      phone: STR, email: STR, address: STR, notes: STR,
      isActive: { type: 'bool', default: true }, createdAt: DT, updatedAt: DT,
    },
    relations: {
      enterprise: { kind: 'toOne', fk: 'enterpriseId', relatedModel: 'Enterprise' },
      sales: { kind: 'ToMany', relatedModel: 'Sale', relatedFk: 'customerId' },
    },
  },
  Sale: {
    fields: {
      id: { type: 'int' }, enterpriseId: { type: 'int' }, warehouseId: { type: 'int' },
      saleCode: { type: 'string' }, cashierId: INTN, customerId: INTN, customerName: STR,
      subtotal: FLT, discountAmount: FLT, taxRate: FLT, taxAmount: FLT, total: FLT,
      amountPaid: FLT, balanceDue: FLT, refundedAmount: FLT,
      status: { type: 'string', default: 'completed' }, notes: STR,
      voidedAt: DTN, createdAt: DT, updatedAt: DT,
    },
    relations: {
      enterprise: { kind: 'toOne', fk: 'enterpriseId', relatedModel: 'Enterprise' },
      warehouse: { kind: 'toOne', fk: 'warehouseId', relatedModel: 'Warehouse' },
      cashier: { kind: 'toOne', fk: 'cashierId', relatedModel: 'User' },
      customer: { kind: 'toOne', fk: 'customerId', relatedModel: 'Customer' },
      items: { kind: 'ToMany', relatedModel: 'SaleItem', relatedFk: 'saleId' },
      payments: { kind: 'ToMany', relatedModel: 'SalePayment', relatedFk: 'saleId' },
      returns: { kind: 'ToMany', relatedModel: 'SaleReturn', relatedFk: 'saleId' },
      taxes: { kind: 'ToMany', relatedModel: 'SaleTax', relatedFk: 'saleId' },
    },
  },
  SaleItem: {
    fields: {
      id: { type: 'int' }, saleId: { type: 'int' }, productId: { type: 'int' },
      warehouseId: { type: 'int' }, quantity: { type: 'int' },
      unit: { type: 'string', default: 'piece' }, unitPrice: FLT,
      unitCost: FLT, discount: FLT, lineTotal: FLT, notes: STR,
      createdAt: DT, updatedAt: DT,
    },
    relations: {
      sale: { kind: 'toOne', fk: 'saleId', relatedModel: 'Sale' },
      product: { kind: 'toOne', fk: 'productId', relatedModel: 'Product' },
      warehouse: { kind: 'toOne', fk: 'warehouseId', relatedModel: 'Warehouse' },
      returns: { kind: 'ToMany', relatedModel: 'SaleReturn', relatedFk: 'saleItemId' },
    },
  },
  SalePayment: {
    fields: {
      id: { type: 'int' }, saleId: { type: 'int' }, method: { type: 'string', default: 'cash' },
      amount: FLT, reference: STRN, receivedById: INTN, paidAt: DT,
      createdAt: DT, updatedAt: DT,
    },
    relations: {
      sale: { kind: 'toOne', fk: 'saleId', relatedModel: 'Sale' },
      receivedBy: { kind: 'toOne', fk: 'receivedById', relatedModel: 'User' },
    },
  },
  SaleReturn: {
    fields: {
      id: { type: 'int' }, saleId: { type: 'int' }, saleItemId: { type: 'int' },
      quantity: { type: 'int' }, unitPrice: FLT, refundAmount: FLT,
      restock: BOOL, reason: STR, refundMethod: { type: 'string', default: 'cash' },
      appliedToBalance: FLT, notes: STR, returnedAt: DT,
      createdAt: DT, updatedAt: DT,
    },
    relations: {
      sale: { kind: 'toOne', fk: 'saleId', relatedModel: 'Sale' },
      saleItem: { kind: 'toOne', fk: 'saleItemId', relatedModel: 'SaleItem' },
    },
  },
  TaxConfig: {
    fields: {
      id: { type: 'int' }, enterpriseId: { type: 'int' }, taxKey: { type: 'string' },
      nameEn: { type: 'string' }, nameAm: STR,
      category: { type: 'string', default: 'indirect' },
      description: { type: 'string' },
      rate: FLT, rateMode: { type: 'string', default: 'flat' },
      bandsJson: STRN, appliesToSale: BOOL, sortOrder: INT,
      isEnabled: { type: 'bool', default: true },
      createdAt: DT, updatedAt: DT,
    },
    relations: {
      enterprise: { kind: 'toOne', fk: 'enterpriseId', relatedModel: 'Enterprise' },
    },
    compoundUniques: { enterpriseId_taxKey: ['enterpriseId', 'taxKey'] },
  },
  SaleTax: {
    fields: {
      id: { type: 'int' }, saleId: { type: 'int' }, taxKey: { type: 'string' },
      nameEn: { type: 'string' }, nameAm: STR,
      category: { type: 'string', default: 'indirect' },
      rate: FLT, base: FLT, amount: FLT,
      createdAt: DT,
    },
    relations: {
      sale: { kind: 'toOne', fk: 'saleId', relatedModel: 'Sale' },
    },
    compoundUniques: { saleId_taxKey: ['saleId', 'taxKey'] },
  },
  Expense: {
    fields: {
      id: { type: 'int' }, enterpriseId: { type: 'int' }, warehouseId: INTN,
      category: { type: 'string', default: 'other' }, description: { type: 'string', default: '' },
      amount: FLT, spentAt: DT, createdById: INTN,
      createdAt: DT, updatedAt: DT,
    },
    relations: {
      enterprise: { kind: 'toOne', fk: 'enterpriseId', relatedModel: 'Enterprise' },
      warehouse: { kind: 'toOne', fk: 'warehouseId', relatedModel: 'Warehouse' },
      createdBy: { kind: 'toOne', fk: 'createdById', relatedModel: 'User' },
    },
  },
}

// ─── Migrations (idempotent, additive-only — deployment-guide §5.5) ─────────
//
// SQL files live in migrations/*.sql (sorted alphabetically) — the same folder
// scripts/migrate.js (plain-node CLI) and the deploy archive ship. DDL is
// MySQL/MariaDB dialect: CREATE TABLE IF NOT EXISTS everywhere; index/column
// additions rely on the runner tolerating "Duplicate column name" (ER 1060)
// and "Duplicate key name" (ER 1061) so re-runs are safe on MySQL 5.7/8 and
// MariaDB 10.4+ alike.

const MIGRATIONS_DIR = path.join(process.cwd(), 'migrations')

interface Migration { version: string; statements: string[] }

function loadMigrations(): Migration[] {
  if (!fs.existsSync(MIGRATIONS_DIR)) return []
  const files = fs.readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith('.sql')).sort()
  return files.map(file => ({
    version: file.replace(/\.sql$/, ''),
    statements: fs
      .readFileSync(path.join(MIGRATIONS_DIR, file), 'utf-8')
      .split(/;\s*\n/)
      .map(s => s.replace(/^--[^\n]*\n?/gm, '').trim())
      .filter(s => s.length > 0),
  }))
}

/** MySQL error codes that mean "already applied" — safe to skip (idempotent
 *  re-runs; MySQL has no IF NOT EXISTS for ALTER TABLE ADD COLUMN / indexes). */
const ERRORS_OK: Array<{ code?: string; message: string }> = [
  { code: 'ER_DUP_FIELDNAME', message: 'duplicate column name' },   // 1060
  { code: 'ER_DUP_KEYNAME', message: 'duplicate key name' },        // 1061
  { code: 'ER_TABLE_EXISTS_ERROR', message: 'already exists' },     // 1050
]

function isToleratedMigrationError(err: unknown): boolean {
  const e = err as { code?: string; message?: string; errno?: number }
  if (e.errno === 1060 || e.errno === 1061 || e.errno === 1050) return true
  if (e.code && ERRORS_OK.some(ok => ok.code === e.code)) return true
  const msg = (e.message || String(err)).toLowerCase()
  return ERRORS_OK.some(ok => msg.includes(ok.message))
}

export async function runMigrations(): Promise<{ applied: string[]; skipped: string[] }> {
  if (isBuildPhase) return { applied: [], skipped: [] }
  const pool = getPool()
  await pool.query(
    'CREATE TABLE IF NOT EXISTS `schema_migrations` (' +
    '`version` VARCHAR(255) NOT NULL PRIMARY KEY, ' +
    '`applied_at` DATETIME(3) NOT NULL' +
    ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci'
  )
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    'SELECT `version` FROM `schema_migrations`'
  )
  const applied = new Set<string>(rows.map(r => String(r.version)))
  const nowApplied: string[] = []
  const skipped: string[] = []
  for (const m of loadMigrations()) {
    if (applied.has(m.version)) { skipped.push(m.version); continue }
    const conn = await pool.getConnection()
    try {
      await conn.beginTransaction()
      for (const stmt of m.statements) {
        try {
          await conn.query(stmt)
        } catch (err: unknown) {
          if (!isToleratedMigrationError(err)) throw err
        }
      }
      await conn.query(
        'INSERT INTO `schema_migrations` (`version`, `applied_at`) VALUES (?, NOW(3))',
        [m.version]
      )
      await conn.commit()
    } catch (err) {
      try { await conn.rollback() } catch { /* nothing to roll back */ }
      conn.release()
      throw err
    }
    conn.release()
    nowApplied.push(m.version)
  }
  return { applied: nowApplied, skipped }
}

/** True when the DB has all base tables (used by health endpoint). */
export async function schemaReady(): Promise<boolean> {
  if (isBuildPhase) return false
  const row = await get<{ c: number }>(
    "SELECT COUNT(*) AS c FROM information_schema.tables " +
    "WHERE table_schema = DATABASE() AND table_name IN " +
    "('User','Enterprise','StockInRecorder','StockOutRecorder','ReturnRecorder','Attachment','Customer','Sale','Expense')"
  )
  return Number(row?.c ?? 0) === 9
}
