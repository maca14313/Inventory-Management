import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { getAuthContextFromHeaders } from '@/lib/api'
import { handleError } from '@/lib/route-utils'
import { requirePermission } from '@/lib/permissions'

type Params = { params: Promise<{ id: string }> }

const MAX_NAME_EN = 255
const MAX_NAME_AM = 500

/** PUT /api/taxes/[id] — update one tax configuration row.
 *  Body (all fields optional): { nameEn?, nameAm?, description?, rate?,
 *                                appliesToSale?, isEnabled?, bandsJson? }
 *  rate is a percentage between 0 and 100; appliesToSale/isEnabled are
 *  booleans; bandsJson is a JSON string or null (progressive rate bands).
 *  taxKey, category and rateMode are fixed. Enterprise-scoped: non-super
 *  admins can only touch their own enterprise's rows. */
export async function PUT(req: Request, { params }: Params) {
  try {
    const { id } = await params
    const ctx = getAuthContextFromHeaders(new Headers(req.headers))
    await requirePermission(ctx, 'taxes:edit')
    const body = await req.json()
    const patch: Record<string, unknown> = {}
    const allowed = ['nameEn', 'nameAm', 'description', 'rate', 'appliesToSale', 'isEnabled', 'bandsJson']
    for (const key of Object.keys(body ?? {})) {
      if (!allowed.includes(key)) continue
      patch[key] = body[key]
    }
    if (patch.nameEn !== undefined) {
      if (typeof patch.nameEn !== 'string' || !patch.nameEn.trim()) {
        throw new Error('Validation: nameEn must be a non-empty string')
      }
      if (patch.nameEn.length > MAX_NAME_EN) {
        throw new Error(`Validation: nameEn must be at most ${MAX_NAME_EN} characters`)
      }
    }
    if (patch.nameAm !== undefined) {
      if (typeof patch.nameAm !== 'string') throw new Error('Validation: nameAm must be a string')
      if (patch.nameAm.length > MAX_NAME_AM) {
        throw new Error(`Validation: nameAm must be at most ${MAX_NAME_AM} characters`)
      }
    }
    if (patch.description !== undefined) {
      if (typeof patch.description !== 'string') throw new Error('Validation: description must be a string')
    }
    if (patch.rate !== undefined) {
      const rate = Number(patch.rate)
      if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
        throw new Error('Validation: rate must be a number between 0 and 100')
      }
      patch.rate = rate
    }
    if (patch.appliesToSale !== undefined) {
      if (typeof patch.appliesToSale !== 'boolean') throw new Error('Validation: appliesToSale must be a boolean')
    }
    if (patch.isEnabled !== undefined) {
      if (typeof patch.isEnabled !== 'boolean') throw new Error('Validation: isEnabled must be a boolean')
    }
    if (patch.bandsJson !== undefined && patch.bandsJson !== null) {
      if (typeof patch.bandsJson !== 'string') throw new Error('Validation: bandsJson must be a JSON string or null')
      try { JSON.parse(patch.bandsJson) } catch {
        throw new Error('Validation: bandsJson is not valid JSON')
      }
    }
    const data = await db.taxes.update(ctx, parseInt(id, 10), patch as {
      nameEn?: string; nameAm?: string; description?: string
      rate?: number; appliesToSale?: boolean; isEnabled?: boolean
      bandsJson?: string | null
    })
    return NextResponse.json(data)
  } catch (e) { return handleError(e) }
}
