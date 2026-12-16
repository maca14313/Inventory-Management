import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { getAuthContextFromHeaders } from '@/lib/api'
import { handleError } from '@/lib/route-utils'
import { requirePermission } from '@/lib/permissions'

/** GET /api/customers — customer list with sales aggregates + debts. */
export async function GET(req: Request) {
  try {
    const ctx = getAuthContextFromHeaders(new Headers(req.headers))
    await requirePermission(ctx, 'customers:view')
    const url = new URL(req.url)
    const eid = url.searchParams.get('eid') ? parseInt(url.searchParams.get('eid')!, 10) : undefined
    const includeInactive = url.searchParams.get('includeInactive') !== 'false'
    const data = await db.customers.findMany(ctx, eid, includeInactive)
    return NextResponse.json(data)
  } catch (e) { return handleError(e) }
}

/** POST /api/customers — create a customer. Body: { name, phone?, email?, address?, notes?, enterpriseId? } */
export async function POST(req: Request) {
  try {
    const ctx = getAuthContextFromHeaders(new Headers(req.headers))
    await requirePermission(ctx, 'customers:create')
    const body = await req.json()
    const data = await db.customers.create(ctx, body)
    return NextResponse.json(data)
  } catch (e) { return handleError(e) }
}
