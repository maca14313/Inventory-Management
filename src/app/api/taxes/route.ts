import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { getAuthContextFromHeaders } from '@/lib/api'
import { handleError } from '@/lib/route-utils'
import { requirePermission } from '@/lib/permissions'

/** GET /api/taxes — the 10 Ethiopian tax types (ታክስ) configured for an
 *  enterprise: bilingual names, category, proclamation description, rate
 *  (or progressive bands JSON), POS applicability and the enabled toggle.
 *
 *  Query: ?eid=<enterpriseId> — super_admin only (ignored for every other
 *  role, which is always locked to its own enterprise). Without eid,
 *  super_admin gets the first enterprise's configuration.
 *  Response: plain JSON array of TaxConfig, ordered by sortOrder. */
export async function GET(req: Request) {
  try {
    const ctx = getAuthContextFromHeaders(new Headers(req.headers))
    await requirePermission(ctx, 'taxes:view')
    const url = new URL(req.url)
    const eidRaw = url.searchParams.get('eid')
    const eid = eidRaw ? parseInt(eidRaw, 10) : undefined
    const data = await db.taxes.list(ctx, Number.isNaN(eid as number) ? undefined : eid)
    return NextResponse.json(data)
  } catch (e) { return handleError(e) }
}
