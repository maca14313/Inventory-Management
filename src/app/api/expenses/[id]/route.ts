import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { getAuthContextFromHeaders } from '@/lib/api'
import { handleError } from '@/lib/route-utils'
import { requirePermission } from '@/lib/permissions'

type Params = { params: Promise<{ id: string }> }

/** GET /api/expenses/[id] — expense detail. */
export async function GET(req: Request, { params }: Params) {
  try {
    const { id } = await params
    const ctx = getAuthContextFromHeaders(new Headers(req.headers))
    await requirePermission(ctx, 'expenses:view')
    const data = await db.expenses.findById(ctx, parseInt(id, 10))
    if (!data) return NextResponse.json({ error: 'Not found' }, { status: 404 })
    return NextResponse.json(data)
  } catch (e) { return handleError(e) }
}

/** PUT /api/expenses/[id] — update an expense (category, description, amount, spentAt, warehouseId). */
export async function PUT(req: Request, { params }: Params) {
  try {
    const { id } = await params
    const ctx = getAuthContextFromHeaders(new Headers(req.headers))
    await requirePermission(ctx, 'expenses:edit')
    const body = await req.json()
    const data = await db.expenses.update(ctx, parseInt(id, 10), body)
    return NextResponse.json(data)
  } catch (e) { return handleError(e) }
}

/** DELETE /api/expenses/[id] — delete an expense. */
export async function DELETE(req: Request, { params }: Params) {
  try {
    const { id } = await params
    const ctx = getAuthContextFromHeaders(new Headers(req.headers))
    await requirePermission(ctx, 'expenses:delete')
    await db.expenses.remove(ctx, parseInt(id, 10))
    return NextResponse.json({ ok: true })
  } catch (e) { return handleError(e) }
}
