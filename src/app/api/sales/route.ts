import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { getAuthContextFromHeaders } from '@/lib/api'
import { handleError } from '@/lib/route-utils'
import { requirePermission } from '@/lib/permissions'

/** GET /api/sales — sales history with filters (all role-scoped server-side). */
export async function GET(req: Request) {
  try {
    const ctx = getAuthContextFromHeaders(new Headers(req.headers))
    await requirePermission(ctx, 'sales:view')
    const url = new URL(req.url)
    const num = (k: string) => {
      const v = url.searchParams.get(k)
      return v ? parseInt(v, 10) : undefined
    }
    const data = await db.sales.findMany(ctx, {
      from: url.searchParams.get('from') ?? undefined,
      to: url.searchParams.get('to') ?? undefined,
      status: url.searchParams.get('status') ?? undefined,
      search: url.searchParams.get('search') ?? undefined,
      cashierId: num('cashierId'),
      customerId: num('customerId'),
      warehouseId: num('wid'),
      limit: num('limit'),
    })
    return NextResponse.json(data)
  } catch (e) { return handleError(e) }
}

/** POST /api/sales — create a complete POS sale.
 *  Body: { warehouseId, items:[{productId, quantity, unitPrice?, discount?, notes?}],
 *          customerId?, customerName?, discountAmount?, taxRate?,
 *          payments?:[{method, amount, reference?}], notes? }
 *  FIFO lot deduction with cost capture; stock decremented; payments recorded;
 *  balance due tracked (credit sales require a customer). */
export async function POST(req: Request) {
  try {
    const ctx = getAuthContextFromHeaders(new Headers(req.headers))
    await requirePermission(ctx, 'sales:create')
    const body = await req.json()
    const data = await db.sales.create(ctx, body)
    return NextResponse.json(data)
  } catch (e) { return handleError(e) }
}
