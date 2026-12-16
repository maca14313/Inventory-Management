import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { getAuthContextFromHeaders } from '@/lib/api'
import { handleError } from '@/lib/route-utils'
import { requirePermission } from '@/lib/permissions'

type Params = { params: Promise<{ id: string }> }

/** GET /api/sales/[id] — full sale detail (items, payments, returns). */
export async function GET(req: Request, { params }: Params) {
  try {
    const { id } = await params
    const ctx = getAuthContextFromHeaders(new Headers(req.headers))
    await requirePermission(ctx, 'sales:view')
    const data = await db.sales.findById(ctx, parseInt(id, 10))
    if (!data) return NextResponse.json({ error: 'Not found' }, { status: 404 })
    return NextResponse.json(data)
  } catch (e) { return handleError(e) }
}

/** DELETE /api/sales/[id] — void a sale (full stock reversal, audit kept). */
export async function DELETE(req: Request, { params }: Params) {
  try {
    const { id } = await params
    const ctx = getAuthContextFromHeaders(new Headers(req.headers))
    await requirePermission(ctx, 'sales:delete')
    const data = await db.sales.voidSale(ctx, parseInt(id, 10))
    return NextResponse.json(data)
  } catch (e) { return handleError(e) }
}
