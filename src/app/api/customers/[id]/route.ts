import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { getAuthContextFromHeaders } from '@/lib/api'
import { handleError } from '@/lib/route-utils'
import { requirePermission } from '@/lib/permissions'

type Params = { params: Promise<{ id: string }> }

/** GET /api/customers/[id] — customer detail with aggregates. */
export async function GET(req: Request, { params }: Params) {
  try {
    const { id } = await params
    const ctx = getAuthContextFromHeaders(new Headers(req.headers))
    await requirePermission(ctx, 'customers:view')
    const data = await db.customers.findById(ctx, parseInt(id, 10))
    if (!data) return NextResponse.json({ error: 'Not found' }, { status: 404 })
    return NextResponse.json(data)
  } catch (e) { return handleError(e) }
}

/** PUT /api/customers/[id] — update customer info. */
export async function PUT(req: Request, { params }: Params) {
  try {
    const { id } = await params
    const ctx = getAuthContextFromHeaders(new Headers(req.headers))
    await requirePermission(ctx, 'customers:edit')
    const body = await req.json()
    const data = await db.customers.update(ctx, parseInt(id, 10), body)
    return NextResponse.json(data)
  } catch (e) { return handleError(e) }
}

/** DELETE /api/customers/[id] — delete a customer (blocked when sales exist). */
export async function DELETE(req: Request, { params }: Params) {
  try {
    const { id } = await params
    const ctx = getAuthContextFromHeaders(new Headers(req.headers))
    await requirePermission(ctx, 'customers:delete')
    await db.customers.remove(ctx, parseInt(id, 10))
    return NextResponse.json({ ok: true })
  } catch (e) { return handleError(e) }
}
