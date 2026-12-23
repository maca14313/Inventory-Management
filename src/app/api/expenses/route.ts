import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { getAuthContextFromHeaders } from '@/lib/api'
import { handleError } from '@/lib/route-utils'
import { requirePermission } from '@/lib/permissions'

/** GET /api/expenses — expense list with filters (all role-scoped server-side). */
export async function GET(req: Request) {
  try {
    const ctx = getAuthContextFromHeaders(new Headers(req.headers))
    await requirePermission(ctx, 'expenses:view')
    const url = new URL(req.url)
    const num = (k: string) => {
      const v = url.searchParams.get(k)
      return v ? parseInt(v, 10) : undefined
    }
    const data = await db.expenses.findMany(ctx, {
      from: url.searchParams.get('from') ?? undefined,
      to: url.searchParams.get('to') ?? undefined,
      category: url.searchParams.get('category') ?? undefined,
      search: url.searchParams.get('search') ?? undefined,
      limit: num('limit'),
    })
    return NextResponse.json(data)
  } catch (e) { return handleError(e) }
}

/** POST /api/expenses — record an expense.
 *  Body: { warehouseId?, category, description, amount, spentAt, notes?, enterpriseId? }
 *  category must be one of EXPENSE_CATEGORIES (default 'other'); amount must be
 *  positive; spentAt is the business date (YYYY-MM-DD or epoch ms — defaults to now).
 *  notes is accepted for form compatibility but not persisted (the Expense table
 *  has no notes column). */
export async function POST(req: Request) {
  try {
    const ctx = getAuthContextFromHeaders(new Headers(req.headers))
    await requirePermission(ctx, 'expenses:create')
    const body = await req.json()
    const data = await db.expenses.create(ctx, body)
    return NextResponse.json(data)
  } catch (e) { return handleError(e) }
}
