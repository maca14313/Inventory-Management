import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { getAuthContextFromHeaders } from '@/lib/api'
import { handleError } from '@/lib/route-utils'
import { requirePermission } from '@/lib/permissions'

export async function GET(req: Request) {
  try {
    const ctx = getAuthContextFromHeaders(new Headers(req.headers))
    await requirePermission(ctx, 'orders:view')
    const url = new URL(req.url)
    const eidParam = url.searchParams.get('eid')
    const eid = eidParam ? parseInt(eidParam, 10) : undefined
    const data = await db.orders.findMany(ctx, eid)
    return NextResponse.json(data)
  } catch (e) { return handleError(e) }
}

export async function POST(req: Request) {
  try {
    const ctx = getAuthContextFromHeaders(new Headers(req.headers))
    await requirePermission(ctx, 'orders:create')
    const body = await req.json()
    if (!body || typeof body !== 'object' || !body.type || (body.type !== 'purchase' && body.type !== 'sales')) {
      return NextResponse.json({ error: 'Validation: type must be "purchase" or "sales"' }, { status: 400 })
    }
    if (typeof body.enterpriseId !== 'number') {
      return NextResponse.json({ error: 'Validation: enterpriseId is required' }, { status: 400 })
    }
    const data = await db.orders.create(ctx, body)
    return NextResponse.json(data)
  } catch (e) { return handleError(e) }
}
