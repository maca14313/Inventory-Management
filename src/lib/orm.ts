/**
 * orm.ts — tiny typed query engine over mysql2 (MySQL / MariaDB).
 *
 * The domain layer (db.ts), permissions.ts, attachments.ts and all API routes
 * use this one client with a chainable model API:
 *
 *   await orm.user.findMany({ where, include, orderBy, take, skip })
 *   await orm.stock.update({ where: { id }, data: { quantity: { increment: 2 } } })
 *   await orm.userPermission.upsert({ where: { userId_ability: {...} }, create, update })
 *   await orm.$transaction(async (tx) => { ... })
 *
 * Storage conventions (identical wire format to the previous engine):
 *   - table & column names = model & field names (PascalCase tables)
 *   - BOOLEAN  → TINYINT(1) 0/1
 *   - DATETIME → BIGINT epoch milliseconds
 *
 * Deployment-guide compliance: every query runs through the shared pool from
 * ./mysql (§10/§16 pool settings); $transaction checks out a dedicated
 * connection and binds it via AsyncLocalStorage so the domain layer never
 * touches connection plumbing. 100% free of ORM packages, engines, or
 * codegen — pure mysql2.
 */

import {
  all as dbAll,
  get as dbGet,
  run as dbRun,
  getPool,
  txStorage,
  MODELS,
  type ModelDef,
  type FieldDef,
  type RelationDef,
} from './mysql'

// ─── Errors ─────────────────────────────────────────────────

export class OrmError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

// ─── Value conversion ───────────────────────────────────────

function toDb(field: FieldDef, value: unknown): unknown {
  if (value === undefined) return undefined
  if (value === null) return null
  switch (field.type) {
    case 'bool':
      return value ? 1 : 0
    case 'datetime':
      if (value instanceof Date) return value.getTime()
      if (typeof value === 'number') return value
      if (typeof value === 'string') {
        const t = Date.parse(value)
        return Number.isNaN(t) ? null : t
      }
      return null
    case 'int':
    case 'float':
    case 'string':
      return value
  }
}

function fromDb(field: FieldDef, value: unknown): unknown {
  if (value === null || value === undefined) return null
  switch (field.type) {
    case 'bool':
      return value === 1 || value === true
    case 'datetime': {
      if (typeof value === 'number') return new Date(value)
      if (typeof value === 'string') {
        const t = Date.parse(value)
        return Number.isNaN(t) ? null : new Date(t)
      }
      return value
    }
    default:
      return value
  }
}

function getModel(name: string): ModelDef {
  const m = MODELS[name]
  if (!m) throw new OrmError('ORM_UNDEFINED_MODEL', `Model "${name}" is not defined in the MySQL schema`)
  return m
}

// ─── WHERE compiler ─────────────────────────────────────────

interface Compiled { sql: string; params: unknown[] }

function compileCondition(model: string, field: string, cond: unknown, out: Compiled): void {
  const def = getModel(model)
  const f = def.fields[field]
  const q = (name: string) => '`' + name + '`'

  // Relation filters: { some: {...} }, { every: {...} } (every approximated as some+count check is
  // not used in this codebase — only `some` is; every/none throw for clarity).
  if (!f) {
    const rel = def.relations[field]
    if (rel && cond && typeof cond === 'object' && !Array.isArray(cond)) {
      const c = cond as Record<string, unknown>
      if ('some' in c) {
        const sub = compileWhere(rel.relatedModel!, c.some as Record<string, unknown>)
        if (rel.kind === 'toMany') {
          out.sql += ` EXISTS (SELECT 1 FROM ${q(rel.relatedModel!)} AS _sub WHERE _sub.${q(rel.relatedFk!)} = ${q(model)}.${q('id')} AND ${sub.sql})`
          out.params.push(...sub.params)
        } else {
          const sub2 = compileWhere(rel.relatedModel!, c.some as Record<string, unknown>)
          out.sql += ` EXISTS (SELECT 1 FROM ${q(rel.relatedModel!)} AS _sub WHERE _sub.${q('id')} = ${q(model)}.${q(rel.fk!)} AND ${sub2.sql})`
          out.params.push(...sub2.params)
        }
        return
      }
      if ('none' in c) {
        const sub = compileWhere(rel.relatedModel!, c.none as Record<string, unknown>)
        if (rel.kind === 'toMany') {
          out.sql += ` NOT EXISTS (SELECT 1 FROM ${q(rel.relatedModel!)} AS _sub WHERE _sub.${q(rel.relatedFk!)} = ${q(model)}.${q('id')} AND ${sub.sql})`
        } else {
          out.sql += ` NOT EXISTS (SELECT 1 FROM ${q(rel.relatedModel!)} AS _sub WHERE _sub.${q('id')} = ${q(model)}.${q(rel.fk!)} AND ${sub.sql})`
        }
        out.params.push(...sub.params)
        return
      }
      if ('every' in c) {
        const sub = compileWhere(rel.relatedModel!, c.every as Record<string, unknown>)
        if (rel.kind === 'toMany') {
          out.sql += ` (SELECT count(*) FROM ${q(rel.relatedModel!)} AS _sub WHERE _sub.${q(rel.relatedFk!)} = ${q(model)}.${q('id')}) = 0 OR (SELECT count(*) FROM ${q(rel.relatedModel!)} AS _sub WHERE _sub.${q(rel.relatedFk!)} = ${q(model)}.${q('id')} AND NOT (${sub.sql})) = 0`
        } else {
          out.sql += ` 1=1`
        }
        out.params.push(...sub.params)
        out.params.push(...sub.params)
        return
      }
      if ('is' in c) {
        // explicit to-one filter: { relation: { is: {...} } }
        const sub = compileWhere(rel.relatedModel!, (c.is as Record<string, unknown>) ?? {})
        if (rel.kind === 'toOne') {
          out.sql += ` EXISTS (SELECT 1 FROM ${q(rel.relatedModel!)} AS _sub WHERE _sub.${q('id')} = ${q(model)}.${q(rel.fk!)} AND ${sub.sql})`
        } else {
          out.sql += ` EXISTS (SELECT 1 FROM ${q(rel.relatedModel!)} AS _sub WHERE _sub.${q(rel.relatedFk!)} = ${q(model)}.${q('id')} AND ${sub.sql})`
        }
        out.params.push(...sub.params)
        return
      }
    }
    if (field === 'AND' || field === 'OR' || field === 'NOT') return // handled by compileWhere
    throw new OrmError('ORM_INVALID_QUERY', `Unknown field "${field}" on model "${model}"`)
  }

  // Direct value (equality / null)
  if (cond === null || typeof cond !== 'object' || cond instanceof Date) {
    if (cond === null) { out.sql += `${q(field)} IS NULL`; return }
    if (cond instanceof Date) { out.sql += `${q(field)} = ?`; out.params.push(toDb(f, cond)); return }
    out.sql += `${q(field)} = ?`; out.params.push(toDb(f, cond)); return
  }

  const c = cond as Record<string, unknown>
  const ops = Object.keys(c)
  const parts: string[] = []
  const params: unknown[] = []

  for (const op of ops) {
    switch (op) {
      case 'equals': {
        if (c[op] === null) parts.push(`${q(field)} IS NULL`)
        else { parts.push(`${q(field)} = ?`); params.push(toDb(f, c[op])) }
        break
      }
      case 'in': {
        const arr = (c[op] as unknown[]) ?? []
        if (arr.length === 0) { parts.push('1=0'); break }
        const hasNull = arr.includes(null)
        const nonNull = arr.filter(v => v !== null)
        if (nonNull.length === 0) parts.push(`${q(field)} IS NULL`)
        else {
          parts.push(`(${q(field)} IN (${nonNull.map(() => '?').join(', ')})${hasNull ? ` OR ${q(field)} IS NULL` : ''})`)
          for (const v of nonNull) params.push(toDb(f, v))
        }
        break
      }
      case 'notIn': {
        const arr = (c[op] as unknown[]) ?? []
        if (arr.length === 0) break
        const hasNull = arr.includes(null)
        const nonNull = arr.filter(v => v !== null)
        if (nonNull.length > 0) {
          parts.push(`${q(field)} NOT IN (${nonNull.map(() => '?').join(', ')})`)
          for (const v of nonNull) params.push(toDb(f, v))
        }
        if (hasNull) parts.push(`${q(field)} IS NOT NULL`)
        break
      }
      case 'contains': {
        // Case-sensitive substring match (byte comparison, regardless of collation).
        parts.push(`INSTR(CAST(${q(field)} AS BINARY), ?) > 0`)
        params.push(String(c[op]))
        break
      }
      case 'containsInsensitive': {
        parts.push(`LOWER(${q(field)}) LIKE CONCAT('%', LOWER(?), '%')`)
        params.push(String(c[op]))
        break
      }
      case 'startsWith': {
        parts.push(`${q(field)} LIKE CONCAT(?, '%')`)
        params.push(String(c[op]))
        break
      }
      case 'endsWith': {
        parts.push(`${q(field)} LIKE CONCAT('%', ?)`)
        params.push(String(c[op]))
        break
      }
      case 'gt': case 'gte': case 'lt': case 'lte': {
        const sym = { gt: '>', gte: '>=', lt: '<', lte: '<=' }[op]
        parts.push(`${q(field)} ${sym} ?`)
        params.push(toDb(f, c[op]))
        break
      }
      case 'not': {
        const v = c[op]
        if (v === null) parts.push(`${q(field)} IS NOT NULL`)
        else if (typeof v === 'object' && !(v instanceof Date)) {
          const sub = compileCondition(model, field, v, { sql: '', params: [] })
          parts.push(`NOT (${sub.sql})`)
          params.push(...sub.params)
        } else { parts.push(`${q(field)} <> ?`); params.push(toDb(f, v)) }
        break
      }
      case 'isSet': {
        parts.push(c[op] ? `${q(field)} IS NOT NULL` : `${q(field)} IS NULL`)
        break
      }
      case 'mode':
        break // handled by contains choice above (default sensitive)
      default:
        throw new OrmError('ORM_INVALID_QUERY', `Unsupported operator "${op}" on ${model}.${field}`)
    }
  }
  out.sql += parts.length ? `(${parts.join(' AND ')})` : '1=1'
  out.params.push(...params)
}

export function compileWhere(model: string, where?: Record<string, unknown>): Compiled {
  if (!where || Object.keys(where).length === 0) return { sql: '1=1', params: [] }
  const parts: string[] = []
  const params: unknown[] = []
  for (const [key, value] of Object.entries(where)) {
    if (key === 'AND' || key === 'OR' || key === 'NOT') {
      const subCompiled = (value as Record<string, unknown>[]).map(sub => compileWhere(model, sub))
      if (key === 'AND') {
        if (subCompiled.length === 0) continue
        parts.push(`(${subCompiled.map(s => s.sql).join(' AND ')})`)
        for (const s of subCompiled) params.push(...s.params)
      } else if (key === 'OR') {
        if (subCompiled.length === 0) { parts.push('1=1'); continue }
        parts.push(`(${subCompiled.map(s => s.sql).join(' OR ')})`)
        for (const s of subCompiled) params.push(...s.params)
      } else {
        if (subCompiled.length === 0) continue
        parts.push(`NOT (${subCompiled.map(s => s.sql).join(' AND ')})`)
        for (const s of subCompiled) params.push(...s.params)
      }
      continue
    }
    const out: Compiled = { sql: '', params: [] }
    compileCondition(model, key, value, out)
    if (out.sql) { parts.push(out.sql); params.push(...out.params) }
  }
  return { sql: parts.length ? parts.join(' AND ') : '1=1', params }
}

// ─── Row mapping / shaping ──────────────────────────────────

function mapRow(model: string, row: Record<string, unknown>): Record<string, unknown> {
  const def = getModel(model)
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(row)) {
    const f = def.fields[k]
    out[k] = f ? fromDb(f, v) : v
  }
  return out
}

type Shape = Record<string, unknown>

async function applyShape(model: string, row: Record<string, unknown>, select?: Shape, include?: Shape, depth = 0): Promise<Record<string, unknown>> {
  const def = getModel(model)
  let result = row

  // scalar select
  if (select) {
    const picked: Record<string, unknown> = {}
    for (const key of Object.keys(select)) {
      if (row[key] !== undefined) picked[key] = row[key]
    }
    result = picked
  }

  const relations = select ?? include
  if (!relations || depth > 6) return result

  for (const [relName, relSpec] of Object.entries(relations as Shape)) {
    const rel = def.relations[relName]
    if (!rel) continue
    const spec = (relSpec && typeof relSpec === 'object') ? relSpec as Shape : undefined
    const nestedSelect = spec?.select as Shape | undefined
    const nestedInclude = spec?.include as Shape | undefined
    if (rel.kind === 'toOne' && rel.relatedModel) {
      const fkVal = row[rel.fk!]
      if (fkVal === null || fkVal === undefined) {
        result[relName] = null
      } else {
        const related = await dbGet<Record<string, unknown>>(
          `SELECT * FROM \`${rel.relatedModel}\` WHERE \`id\` = ?`, [fkVal]
        )
        result[relName] = related
          ? await applyShape(rel.relatedModel, mapRow(rel.relatedModel, related), nestedSelect, nestedInclude, depth + 1)
          : null
      }
    } else if (rel.kind === 'ToMany' && rel.relatedModel) {
      const rows = await dbAll<Record<string, unknown>>(
        `SELECT * FROM \`${rel.relatedModel}\` WHERE \`${rel.relatedFk}\` = ? ORDER BY \`id\` ASC`, [row.id]
      )
      const shaped: Record<string, unknown>[] = []
      for (const r of rows) {
        shaped.push(await applyShape(rel.relatedModel, mapRow(rel.relatedModel, r), nestedSelect, nestedInclude, depth + 1))
      }
      result[relName] = shaped
    }
  }
  return result
}

// ─── Model client ───────────────────────────────────────────

interface FindArgs {
  where?: Record<string, unknown>
  select?: Shape
  include?: Shape
  orderBy?: Record<string, 'asc' | 'desc'> | Array<Record<string, 'asc' | 'desc'>>
  skip?: number
  take?: number
  distinct?: string[]
}
interface CreateArgs { data: Record<string, unknown>; select?: Shape; include?: Shape }
interface UpdateArgs { where: Record<string, unknown>; data: Record<string, unknown>; select?: Shape; include?: Shape }
interface DeleteArgs { where: Record<string, unknown>; select?: Shape }
interface UpsertArgs { where: Record<string, unknown>; create: Record<string, unknown>; update: Record<string, unknown>; select?: Shape; include?: Shape }
interface CountArgs { where?: Record<string, unknown> }
interface GroupByArgs { by: string[]; where?: Record<string, unknown>; _count?: Record<string, boolean>; _sum?: Record<string, boolean> }
interface CreateManyArgs { data: Record<string, unknown>[]; skipDuplicates?: boolean }
interface UpdateManyArgs { where: Record<string, unknown>; data: Record<string, unknown> }

function uniqueWhereToFind(model: string, where: Record<string, unknown>): Record<string, unknown> {
  const keys = Object.keys(where)
  if (keys.length === 1) {
    const k = keys[0]
    const v = where[k]
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      // compound unique like userId_ability: { userId, ability }
      return { ...(v as Record<string, unknown>) }
    }
    return { [k]: v }
  }
  // multiple plain fields → treat as AND
  return { ...where }
}

function orderClause(model: string, orderBy?: FindArgs['orderBy']): string {
  if (!orderBy) return ''
  const arr = Array.isArray(orderBy) ? orderBy : [orderBy]
  const def = getModel(model)
  const clauses = arr
    .map(ob => Object.entries(ob).map(([f, dir]) => (def.fields[f] ? `\`${f}\` ${dir === 'desc' ? 'DESC' : 'ASC'}` : '')).filter(Boolean))
    .flat()
  return clauses.length ? ` ORDER BY ${clauses.join(', ')}` : ''
}

function buildData(model: string, data: Record<string, unknown>): { cols: string[]; vals: unknown[] } {
  const def = getModel(model)
  const cols: string[] = []
  const vals: unknown[] = []
  for (const [k, v] of Object.entries(data)) {
    const f = def.fields[k]
    if (!f || v === undefined) continue
    cols.push(`\`${k}\``)
    vals.push(toDb(f, v))
  }
  return { cols, vals }
}

function applyDefaults(model: string, cols: string[], vals: unknown[]): void {
  const def = getModel(model)
  const now = Date.now()
  if (def.fields.updatedAt && !cols.includes('`updatedAt`')) { cols.push('`updatedAt`'); vals.push(now) }
  if (def.fields.createdAt && !cols.includes('`createdAt`')) { cols.push('`createdAt`'); vals.push(now) }
  // fill remaining client-side defaults
  for (const [fname, fdef] of Object.entries(def.fields)) {
    if (fname === 'id') continue
    if (cols.includes(`\`${fname}\``)) continue
    if (fdef.default !== undefined) { cols.push(`\`${fname}\``); vals.push(toDb(fdef, fdef.default)) }
  }
}

function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; errno?: number; message?: string }
  return e?.code === 'ER_DUP_ENTRY' || e?.errno === 1062 ||
    /duplicate entry/i.test(String(e?.message || ''))
}

function makeModelClient(model: string) {
  const def = getModel(model)

  async function findRow(where: Record<string, unknown> | undefined): Promise<Record<string, unknown> | undefined> {
    const w = compileWhere(model, where)
    return dbGet<Record<string, unknown>>(`SELECT * FROM \`${model}\` WHERE ${w.sql} LIMIT 1`, w.params)
  }

  return {
    findUnique: async (args: { where: Record<string, unknown>; select?: Shape; include?: Shape }) => {
      const findWhere = uniqueWhereToFind(model, args.where)
      const row = await findRow(findWhere)
      if (!row) return null
      return applyShape(model, mapRow(model, row), args.select, args.include)
    },
    findFirst: async (args: FindArgs = {}) => {
      const w = compileWhere(model, args.where)
      const order = orderClause(model, args.orderBy)
      const rows = await dbAll<Record<string, unknown>>(
        `SELECT * FROM \`${model}\` WHERE ${w.sql}${order} LIMIT 1`, w.params
      )
      if (rows.length === 0) return null
      return applyShape(model, mapRow(model, rows[0]), args.select, args.include)
    },
    findMany: async (args: FindArgs = {}) => {
      const w = compileWhere(model, args.where)
      const order = orderClause(model, args.orderBy)
      const limit = args.take !== undefined ? ` LIMIT ${Math.max(0, args.take)}` : ''
      const offset = args.skip !== undefined ? ` OFFSET ${Math.max(0, args.skip)}` : ''
      let rows = await dbAll<Record<string, unknown>>(
        `SELECT * FROM \`${model}\` WHERE ${w.sql}${order}${limit}${offset}`, w.params
      )
      // distinct (client-side, like the previous engine)
      if (args.distinct && args.distinct.length > 0) {
        const seen = new Set<string>()
        const out: Record<string, unknown>[] = []
        for (const r of rows) {
          const key = args.distinct.map(d => String(r[d])).join('\u0000')
          if (!seen.has(key)) { seen.add(key); out.push(r) }
        }
        rows = out
      }
      const shaped: Record<string, unknown>[] = []
      for (const r of rows) {
        shaped.push(await applyShape(model, mapRow(model, r), args.select, args.include))
      }
      return shaped
    },
    create: async (args: CreateArgs) => {
      const { cols, vals } = buildData(model, args.data)
      applyDefaults(model, cols, vals)
      const ph = cols.map(() => '?').join(', ')
      const sql = `INSERT INTO \`${model}\` (${cols.join(', ')}) VALUES (${ph})`
      const info = await dbRun(sql, vals)
      const row = await dbGet<Record<string, unknown>>(
        `SELECT * FROM \`${model}\` WHERE \`id\` = ?`, [info.insertId]
      )
      return applyShape(model, mapRow(model, row!), args.select, args.include)
    },
    createMany: async (args: CreateManyArgs) => {
      let n = 0
      await inTransaction(async () => {
        for (const d of args.data) {
          const { cols, vals } = buildData(model, d)
          applyDefaults(model, cols, vals)
          const ph = cols.map(() => '?').join(', ')
          try {
            await dbRun(
              `INSERT ${args.skipDuplicates ? 'IGNORE' : ''} INTO \`${model}\` (${cols.join(', ')}) VALUES (${ph})`,
              vals
            )
            n++
          } catch (err) {
            if (args.skipDuplicates && isUniqueViolation(err)) continue
            throw err
          }
        }
      })
      return { count: n }
    },
    update: async (args: UpdateArgs) => {
      const findWhere = uniqueWhereToFind(model, args.where)
      const existing = await findRow(findWhere)
      if (!existing) throw new OrmError('ORM_RECORD_NOT_FOUND', `An operation failed because it depends on one or more records that were required but not found (${model})`)
      const sets: string[] = []
      const params: unknown[] = []
      for (const [k, v] of Object.entries(args.data)) {
        const f = def.fields[k]
        if (!f || v === undefined) continue
        if (v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
          const op = Object.keys(v as Record<string, unknown>)[0]
          const amount = (v as Record<string, number>)[op]
          if (op === 'increment') { sets.push(`\`${k}\` = \`${k}\` + ?`); params.push(amount); continue }
          if (op === 'decrement') { sets.push(`\`${k}\` = \`${k}\` - ?`); params.push(amount); continue }
          if (op === 'multiply') { sets.push(`\`${k}\` = \`${k}\` * ?`); params.push(amount); continue }
          if (op === 'set') { sets.push(`\`${k}\` = ?`); params.push(toDb(f, (v as Record<string, unknown>).set)); continue }
        }
        sets.push(`\`${k}\` = ?`)
        params.push(toDb(f, v))
      }
      if (def.fields.updatedAt) { sets.push('`updatedAt` = ?'); params.push(Date.now()) }
      params.push(existing.id)
      await dbRun(`UPDATE \`${model}\` SET ${sets.join(', ')} WHERE \`id\` = ?`, params)
      const row = await dbGet<Record<string, unknown>>(
        `SELECT * FROM \`${model}\` WHERE \`id\` = ?`, [existing.id]
      )
      return applyShape(model, mapRow(model, row!), args.select, args.include)
    },
    updateMany: async (args: UpdateManyArgs) => {
      const w = compileWhere(model, args.where)
      const sets: string[] = []
      const params: unknown[] = []
      for (const [k, v] of Object.entries(args.data)) {
        const f = def.fields[k]
        if (!f || v === undefined) continue
        if (v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
          const op = Object.keys(v as Record<string, unknown>)[0]
          const amount = (v as Record<string, number>)[op]
          if (op === 'increment') { sets.push(`\`${k}\` = \`${k}\` + ?`); params.push(amount); continue }
          if (op === 'decrement') { sets.push(`\`${k}\` = \`${k}\` - ?`); params.push(amount); continue }
        }
        sets.push(`\`${k}\` = ?`)
        params.push(toDb(f, v))
      }
      if (def.fields.updatedAt) { sets.push('`updatedAt` = ?'); params.push(Date.now()) }
      const info = await dbRun(`UPDATE \`${model}\` SET ${sets.join(', ')} WHERE ${w.sql}`, params)
      return { count: info.affectedRows }
    },
    delete: async (args: DeleteArgs) => {
      const findWhere = uniqueWhereToFind(model, args.where)
      const existing = await findRow(findWhere)
      if (!existing) throw new OrmError('ORM_RECORD_NOT_FOUND', `An operation failed because it depends on one or more records that were required but not found (${model})`)
      await dbRun(`DELETE FROM \`${model}\` WHERE \`id\` = ?`, [existing.id])
      return mapRow(model, existing)
    },
    deleteMany: async (args: { where?: Record<string, unknown> } = {}) => {
      const w = compileWhere(model, args.where)
      const info = await dbRun(`DELETE FROM \`${model}\` WHERE ${w.sql}`, w.params)
      return { count: info.affectedRows }
    },
    upsert: async (args: UpsertArgs) => {
      const findWhere = uniqueWhereToFind(model, args.where)
      const existing = await findRow(findWhere)
      if (existing) {
        return makeModelClient(model).update({ where: { id: existing.id }, data: args.update, select: args.select, include: args.include })
      }
      return makeModelClient(model).create({ data: args.create, select: args.select, include: args.include })
    },
    count: async (args: CountArgs = {}) => {
      const w = compileWhere(model, args.where)
      const row = await dbGet<{ c: number }>(`SELECT count(*) AS c FROM \`${model}\` WHERE ${w.sql}`, w.params)
      return Number(row?.c ?? 0)
    },
    groupBy: async (args: GroupByArgs) => {
      const w = compileWhere(model, args.where)
      const byCols = args.by.map(b => `\`${b}\``).join(', ')
      const countCols = args._count ? Object.keys(args._count).map(c => `count(\`${c}\`) AS \`_count_${c}\``).join(', ') : ''
      // Aggregates beside counts (SUM is used by the customer debt roll-up:
      // db.customers.findMany → _sum.balanceDue). Without these columns the
      // caller's `_sum` silently read as undefined → debts always showed 0.
      const sumCols = args._sum ? Object.keys(args._sum).map(f => `sum(\`${f}\`) AS \`_sum_${f}\``).join(', ') : ''
      const extra = [countCols, sumCols].filter(Boolean).join(', ')
      const sql = `SELECT ${byCols}${extra ? ', ' + extra : ''} FROM \`${model}\` WHERE ${w.sql} GROUP BY ${byCols}`
      const rows = await dbAll<Record<string, unknown>>(sql, w.params)
      return rows.map(r => {
        const out: Record<string, unknown> = {}
        for (const b of args.by) {
          const f = def.fields[b]
          out[b] = f ? fromDb(f, r[b]) : r[b]
        }
        if (args._count) {
          const cnt: Record<string, number> = {}
          for (const c of Object.keys(args._count)) cnt[c] = Number(r[`_count_${c}`] ?? 0)
          out._count = cnt
        }
        if (args._sum) {
          const sum: Record<string, number | null> = {}
          for (const f of Object.keys(args._sum)) {
            const v = r[`_sum_${f}`]
            sum[f] = v === null || v === undefined ? null : Number(v)
          }
          out._sum = sum
        }
        return out
      })
    },
    aggregate: async (args: { where?: Record<string, unknown>; _sum?: Record<string, boolean>; _avg?: Record<string, boolean>; _min?: Record<string, boolean>; _max?: Record<string, boolean>; _count?: boolean | Record<string, boolean> }) => {
      const w = compileWhere(model, args.where)
      const sel: string[] = []
      if (args._sum) for (const f of Object.keys(args._sum)) sel.push(`sum(\`${f}\`) AS \`sum_${f}\``)
      if (args._avg) for (const f of Object.keys(args._avg)) sel.push(`avg(\`${f}\`) AS \`avg_${f}\``)
      if (args._min) for (const f of Object.keys(args._min)) sel.push(`min(\`${f}\`) AS \`min_${f}\``)
      if (args._max) for (const f of Object.keys(args._max)) sel.push(`max(\`${f}\`) AS \`max_${f}\``)
      if (args._count) sel.push('count(*) AS `count_all`')
      const row = await dbGet<Record<string, unknown>>(
        `SELECT ${sel.join(', ')} FROM \`${model}\` WHERE ${w.sql}`, w.params
      )
      const out: Record<string, unknown> = {}
      for (const prefix of ['sum', 'avg', 'min', 'max']) {
        const key = `_${prefix}` as '_sum' | '_avg' | '_min' | '_max'
        const wanted = args[key]
        if (wanted) {
          out[key] = {}
          for (const f of Object.keys(wanted)) (out[key] as Record<string, unknown>)[f] = row?.[`${prefix}_${f}`] ?? null
        }
      }
      if (args._count) out._count = typeof args._count === 'object' ? { all: Number(row?.count_all ?? 0) } : Number(row?.count_all ?? 0)
      return out
    },
  }
}

// ─── Validate relation metadata at load time ────────────────
// All toOne relations declare an explicit relatedModel in mysql.ts — verify.
for (const [modelName, mdef] of Object.entries(MODELS)) {
  for (const [relName, rel] of Object.entries(mdef.relations)) {
    if (rel.kind === 'toOne' && !rel.relatedModel) {
      throw new Error(`MySQL schema: toOne relation ${modelName}.${relName} is missing relatedModel`)
    }
    if (rel.kind === 'toMany' && !rel.relatedModel) {
      throw new Error(`MySQL schema: toMany relation ${modelName}.${relName} is missing relatedModel`)
    }
  }
}

// ─── Serialization lock (prevents cross-request interleaving) ─

let lock: Promise<unknown> = Promise.resolve()
function serialize<T>(fn: () => T | Promise<T>): Promise<T> {
  const p = lock.then(fn, fn) as Promise<T>
  lock = p.then(() => undefined, () => undefined)
  return p
}

// ─── Transactions (dedicated connection per $transaction) ──

/**
 * Runs `fn` inside a transaction on a dedicated pool connection. The
 * connection is bound via AsyncLocalStorage (txStorage) — every helper in
 * ./mysql automatically executes on it inside `fn`. Nested calls join the
 * parent transaction (matching the previous engine's behavior).
 */
async function inTransaction<T>(fn: () => Promise<T>): Promise<T> {
  const store = txStorage.getStore()
  if (store) return fn() // nested → already inside a transaction
  const pool = getPool()
  const conn = await pool.getConnection()
  await conn.beginTransaction()
  try {
    const result = await txStorage.run({ conn }, fn)
    await conn.commit()
    return result
  } catch (err) {
    try { await conn.rollback() } catch { /* already rolled back */ }
    throw err
  } finally {
    conn.release()
  }
}

// ─── The client ─────────────────────────────────────────────

function buildClient(direct: boolean): Record<string, unknown> {
  const client: Record<string, unknown> = {}
  for (const model of Object.keys(MODELS)) {
    const raw = makeModelClient(model)
    if (direct) {
      client[model.charAt(0).toLowerCase() + model.slice(1)] = raw
    } else {
      // wrap each method so it executes inside the global async lock
      const wrapped: Record<string, unknown> = {}
      for (const [method, fn] of Object.entries(raw)) {
        wrapped[method] = (...args: unknown[]) => serialize(() => (fn as (...a: unknown[]) => Promise<unknown>)(...args))
      }
      client[model.charAt(0).toLowerCase() + model.slice(1)] = wrapped
    }
  }
  return client
}

const directClient = buildClient(true)
const lockedClient = buildClient(false)

export type MysqlClient = typeof lockedClient & {
  $transaction: <T>(fn: (tx: typeof directClient) => Promise<T>) => Promise<T>
  $disconnect: () => void
}

export const orm = {
  ...(lockedClient as Record<string, unknown>),
  $transaction: (<T>(fn: (tx: typeof directClient) => Promise<T>): Promise<T> => {
    return serialize(() => inTransaction(() => fn(directClient as unknown as typeof directClient)))
  }) as MysqlClient['$transaction'],
  $disconnect: () => { /* pool is process-lifetime and shared via globalThis */ },
} as unknown as MysqlClient

export default orm
