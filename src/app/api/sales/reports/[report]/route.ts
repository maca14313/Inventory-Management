import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { getAuthContextFromHeaders } from '@/lib/api'
import { handleError } from '@/lib/route-utils'
import { requirePermission } from '@/lib/permissions'

type Params = { params: Promise<{ report: string }> }

/**
 * GET /api/sales/reports/[report] — the sales report suite.
 *
 *  report = summary       ?from&to&granularity=day|week|month
 *  report = profit        ?from&to&granularity=day|week|month   (by product AND period)
 *  report = best-sellers  ?from&to&limit
 *  report = slow-movers    ?days            (also returns dead stock)
 *  report = daily-closing  ?date=YYYY-MM-DD&cashierId           (cash closing)
 *  report = payments       ?from&to                           (payments by method)
 *  report = debts                                            (customer debts)
 *  report = returns        ?from&to                           (returns report)
 *  report = by-cashier     ?from&to                           (sales by cashier)
 *  report = by-customer    ?from&to                           (sales by customer)
 */
export async function GET(req: Request, { params }: Params) {
  try {
    const { report } = await params
    const ctx = getAuthContextFromHeaders(new Headers(req.headers))
    await requirePermission(ctx, 'reports:view')
    const url = new URL(req.url)
    const q = (k: string) => url.searchParams.get(k) ?? undefined
    const num = (k: string) => {
      const v = url.searchParams.get(k)
      return v ? parseInt(v, 10) : undefined
    }
    switch (report) {
      case 'summary':
        return NextResponse.json(await db.reports.summary(ctx, {
          from: q('from'), to: q('to'), granularity: q('granularity'),
        }))
      case 'profit':
        return NextResponse.json(await db.reports.profit(ctx, {
          from: q('from'), to: q('to'), granularity: q('granularity'),
        }))
      case 'best-sellers':
        return NextResponse.json(await db.reports.bestSellers(ctx, {
          from: q('from'), to: q('to'), limit: num('limit'),
        }))
      case 'slow-movers':
        return NextResponse.json(await db.reports.slowMovers(ctx, { days: num('days') }))
      case 'daily-closing':
        return NextResponse.json(await db.reports.dailyClosing(ctx, {
          date: q('date'), cashierId: num('cashierId'),
        }))
      case 'payments':
        return NextResponse.json(await db.reports.payments(ctx, { from: q('from'), to: q('to') }))
      case 'debts':
        return NextResponse.json(await db.reports.customerDebts(ctx))
      case 'returns':
        return NextResponse.json(await db.reports.returns(ctx, { from: q('from'), to: q('to') }))
      case 'by-cashier':
        return NextResponse.json(await db.reports.byCashier(ctx, { from: q('from'), to: q('to') }))
      case 'by-customer':
        return NextResponse.json(await db.reports.byCustomer(ctx, { from: q('from'), to: q('to') }))
      default:
        return NextResponse.json({ error: 'Validation: unknown report "' + report + '"' }, { status: 400 })
    }
  } catch (e) { return handleError(e) }
}
