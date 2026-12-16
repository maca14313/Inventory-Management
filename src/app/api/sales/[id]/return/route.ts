import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { getAuthContextFromHeaders } from '@/lib/api'
import { handleError } from '@/lib/route-utils'
import { requirePermission } from '@/lib/permissions'

/** POST /api/sales/[id]/return — return item(s) from a sale.
 *  Body: { items:[{saleItemId, quantity, refundAmount?, restock?, reason?, notes?}],
 *          refundMethod?, notes? }
 *  Refunds reduce customer debt first (credit sales) or are paid out by method;
 *  restock puts units back via the youngest open lot (or an adjustment lot). */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params
    const ctx = getAuthContextFromHeaders(new Headers(req.headers))
    await requirePermission(ctx, 'sales:edit')
    const body = await req.json()
    const data = await db.sales.createReturn(ctx, parseInt(id, 10), body)
    return NextResponse.json(data)
  } catch (e) { return handleError(e) }
}
