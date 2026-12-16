'use client'

/**
 * ims-shared.tsx — shared presentational primitives used by both the main
 * SPA (src/app/page.tsx) and the Sales/POS views (sales-views.tsx).
 *
 * FullModal implements the "big full-screen dialog" requirement: every modal
 * that contains a LIST opens as a large window (95vw x 88vh) with a header
 * toolbar for filters/search and a scrollable body. Footer is reserved for
 * pagination or action buttons.
 */

import { useState, useMemo } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from '@/components/ui/collapsible'
import { Popover, PopoverTrigger, PopoverContent } from '@/components/ui/popover'
import {
  X, ChevronDown, ChevronLeft, ChevronRight, SkipBack, SkipForward, Search, Filter,
} from 'lucide-react'

// ─── Pagination helper ────────────────────────────────────────

export function Pager({ page, totalPages, onPageChange, total }: { page: number; totalPages: number; onPageChange: (p: number) => void; total?: number }) {
  if (totalPages <= 1) return null
  return (
    <div className="flex items-center justify-between pt-2">
      <span className="text-[11px] text-muted-foreground">
        Page {page} of {totalPages}{total !== undefined ? ` · ${total} rows` : ''}
      </span>
      <div className="flex items-center gap-1">
        <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => onPageChange(1)} className="h-7 w-7 p-0"><SkipBack className="w-3 h-3" /></Button>
        <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => onPageChange(page - 1)} className="h-7 w-7 p-0"><ChevronLeft className="w-3 h-3" /></Button>
        <Button size="sm" variant="outline" disabled={page >= totalPages} onClick={() => onPageChange(page + 1)} className="h-7 w-7 p-0"><ChevronRight className="w-3 h-3" /></Button>
        <Button size="sm" variant="outline" disabled={page >= totalPages} onClick={() => onPageChange(totalPages)} className="h-7 w-7 p-0"><SkipForward className="w-3 h-3" /></Button>
      </div>
    </div>
  )
}

// ─── Collapsible filter panel ─────────────────────────────────

export function FilterPanel({
  activeCount,
  onClear,
  children,
  title = 'Advanced Filters',
  defaultOpen = false,
  resultLabel,
}: {
  activeCount: number
  onClear: () => void
  children: React.ReactNode
  title?: string
  defaultOpen?: boolean
  resultLabel?: string
}) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="bg-muted/30 rounded-md border">
      <div className="flex items-center justify-between gap-2 p-2">
        <CollapsibleTrigger asChild>
          <button type="button" className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground hover:text-foreground transition">
            <Filter className="w-3.5 h-3.5" />
            <span>{title}</span>
            {activeCount > 0 && <Badge className="bg-blue-100 text-blue-700 dark:bg-blue-500/20 dark:text-blue-400 border-0 text-[9px] h-4 px-1.5">{activeCount}</Badge>}
            <ChevronDown className={`w-3.5 h-3.5 transition-transform ${open ? 'rotate-180' : ''}`} />
          </button>
        </CollapsibleTrigger>
        <div className="flex items-center gap-2">
          {resultLabel && <span className="text-[10px] text-muted-foreground">{resultLabel}</span>}
          {activeCount > 0 && <Button size="sm" variant="ghost" onClick={onClear} className="h-7 text-xs text-muted-foreground"><X className="w-3 h-3 mr-0.5" />Clear</Button>}
        </div>
      </div>
      <CollapsibleContent>
        <div className="px-2 pb-2 pt-1 flex flex-wrap items-end gap-2 border-t">{children}</div>
      </CollapsibleContent>
    </Collapsible>
  )
}

export function FilterField({ label, children, width }: { label: string; children: React.ReactNode; width?: string }) {
  return (
    <div className="space-y-0.5">
      <Label className="text-[10px] text-muted-foreground">{label}</Label>
      <div className={width}>{children}</div>
    </div>
  )
}

// ─── PaginatedCombobox ────────────────────────────────────────

export type ComboItem = { value: string; label: string; sublabel?: string; badge?: string }

export function PaginatedCombobox({
  items,
  value,
  onChange,
  placeholder = 'Select...',
  allLabel,
  allValue = '_all',
  perPage = 10,
  triggerClassName = '',
  contentClassName = 'w-44',
  disabled = false,
  compact = false,
}: {
  items: ComboItem[]
  value: string | undefined | ''
  onChange: (value: string) => void
  placeholder?: string
  allLabel?: string
  allValue?: string
  perPage?: number
  triggerClassName?: string
  contentClassName?: string
  disabled?: boolean
  compact?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)

  const selectedLabel = (() => {
    if (allLabel && (value === allValue || value === '' || value === undefined)) return allLabel
    const it = items.find(i => i.value === value)
    if (it) return it.label
    return ''
  })()

  const filtered = useMemo(() => {
    const s = search.trim().toLowerCase()
    if (!s) return items
    return items.filter(i =>
      i.label.toLowerCase().includes(s)
      || (i.sublabel || '').toLowerCase().includes(s)
      || (i.badge || '').toLowerCase().includes(s)
    )
  }, [items, search])

  const totalPages = Math.max(1, Math.ceil(filtered.length / perPage))
  const safePage = Math.min(page, totalPages)
  const paged = filtered.slice((safePage - 1) * perPage, safePage * perPage)

  const handlePick = (v: string) => {
    onChange(v)
    setOpen(false)
    setSearch('')
    setPage(1)
  }

  const onOpenChange = (o: boolean) => {
    setOpen(o)
    if (!o) { setSearch(''); setPage(1) }
  }

  const sizeCls = compact ? 'h-7 text-[11px] px-2' : 'h-8 text-xs px-2'

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          role="combobox"
          disabled={disabled}
          className={`${sizeCls} justify-between w-full font-normal ${triggerClassName}`}
        >
          <span className="truncate">{selectedLabel || placeholder}</span>
          <ChevronDown className="w-3 h-3 opacity-50 shrink-0" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className={`${contentClassName} p-0`} align="start">
        <div className="p-1.5 border-b sticky top-0 bg-popover z-10">
          <div className="relative">
            <Search className="w-3 h-3 text-muted-foreground absolute left-1.5 top-1/2 -translate-y-1/2" />
            <Input
              placeholder="Search..."
              value={search}
              onChange={e => { setSearch(e.target.value); setPage(1) }}
              className="h-7 text-xs pl-6"
            />
          </div>
        </div>
        <div className="max-h-56 overflow-y-auto">
          {allLabel && (
            <button
              type="button"
              onClick={() => handlePick(allValue)}
              className={`w-full text-left px-2 py-1.5 text-xs hover:bg-violet-50 dark:hover:bg-violet-500/10 ${(value === allValue || value === '' || value === undefined) ? 'bg-violet-50 dark:bg-violet-500/10 font-medium text-violet-700 dark:text-violet-400' : ''}`}
            >
              {allLabel}
            </button>
          )}
          {paged.map(it => (
            <button
              key={it.value}
              type="button"
              onClick={() => handlePick(it.value)}
              className={`w-full text-left px-2 py-1.5 text-xs hover:bg-violet-50 dark:hover:bg-violet-500/10 flex items-center justify-between gap-1.5 ${value === it.value ? 'bg-violet-50 dark:bg-violet-500/10 font-medium text-violet-700 dark:text-violet-400' : ''}`}
            >
              <span className="truncate">{it.label}</span>
              {it.sublabel && <span className="text-[9px] text-muted-foreground font-mono shrink-0">{it.sublabel}</span>}
              {it.badge && <span className="text-[9px] text-muted-foreground shrink-0">{it.badge}</span>}
            </button>
          ))}
          {filtered.length === 0 && (
            <div className="px-2 py-2 text-[11px] text-muted-foreground text-center">No matches.</div>
          )}
        </div>
        {totalPages > 1 && (
          <div className="flex items-center justify-between gap-1 px-1.5 py-1 border-t bg-popover">
            <span className="text-[10px] text-muted-foreground">{safePage}/{totalPages} · {filtered.length} items</span>
            <div className="flex items-center gap-0.5">
              <Button size="sm" variant="outline" disabled={safePage <= 1} onClick={() => setPage(p => Math.max(1, p - 1))} className="h-5 w-5 p-0"><ChevronLeft className="w-2.5 h-2.5" /></Button>
              <Button size="sm" variant="outline" disabled={safePage >= totalPages} onClick={() => setPage(p => Math.min(totalPages, p + 1))} className="h-5 w-5 p-0"><ChevronRight className="w-2.5 h-2.5" /></Button>
            </div>
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}

// ─── FullModal — big full-screen dialog with filter toolbar + paginated list body ──

/**
 * The standard container for every modal that contains a LIST (#2.2):
 *  - opens as a big window: 95vw wide, 88vh tall (max-w-6xl default)
 *  - header row: title + description + `toolbar` slot for filters/search inputs
 *  - body: scrollable (custom scrollbar), paginated lists belong here
 *  - footer slot: reserved for actions (or pagination controls)
 */
export function FullModal({
  open,
  onOpenChange,
  title,
  description,
  toolbar,
  footer,
  children,
  widthClass = 'max-w-6xl',
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: React.ReactNode
  description?: React.ReactNode
  toolbar?: React.ReactNode
  footer?: React.ReactNode
  children: React.ReactNode
  widthClass?: string
}) {
  // The shadcn DialogContent base class carries `sm:max-w-lg`, which would
  // override a plain `max-w-6xl` at ≥sm widths. Mirroring the same scale into
  // the `sm:` breakpoint variant lets tailwind-merge drop the base class, so
  // the modal really opens as a BIG window (#2.2).
  const widthSm = widthClass.startsWith('max-w-') ? `sm:${widthClass}` : ''
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className={`${widthSm} ${widthClass} w-[95vw] h-[88vh] max-h-[92vh] p-0 gap-0 flex flex-col overflow-hidden [&>button]:!top-3 [&>button]:!right-3 [&>button]:!z-50`}
      >
        <div className="px-5 py-4 border-b shrink-0 space-y-3 bg-muted/20">
          <div className="pr-10">
            <DialogTitle className="text-lg leading-tight">{title}</DialogTitle>
            {description ? <DialogDescription className="mt-0.5">{description}</DialogDescription> : null}
          </div>
          {toolbar ? <div className="flex flex-wrap items-end gap-2">{toolbar}</div> : null}
        </div>
        <div className="flex-1 overflow-y-auto ims-scroll px-5 py-4">{children}</div>
        {footer ? <div className="border-t px-5 py-3 shrink-0 bg-muted/30">{footer}</div> : null}
      </DialogContent>
    </Dialog>
  )
}
