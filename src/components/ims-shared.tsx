'use client'

/**
 * ims-shared.tsx — shared presentational primitives used by both the main
 * SPA (src/app/page.tsx) and the Sales/POS views (sales-views.tsx).
 *
 * FullModal implements the "big full-screen dialog" requirement: every modal
 * that contains a LIST opens as a large window (95vw x 88vh) with a header
 * toolbar for filters/search and a scrollable body. Footer is reserved for
 * pagination or action buttons.
 *
 * PaginatedCombobox (aka ModalPicker) implements the "every select dropdown
 * is a full custom modal with filters" requirement: the trigger looks like a
 * normal select, but it opens a BIG modal picker carrying a search box,
 * advanced filter chips, a paginated option list and radio-style selection.
 */

import { useState, useMemo } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from '@/components/ui/collapsible'
import {
  X, ChevronDown, ChevronLeft, ChevronRight, SkipBack, SkipForward, Search, Filter, Check,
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

// ─── PaginatedCombobox / ModalPicker ─────────────────────────
//
// The universal selector for EVERY dropdown in the app: it opens a FULL
// CUSTOM MODAL (never a small dropdown) that always carries a search box
// and optional advanced FILTER chips (e.g. Warehouse → filter by
// enterprise / has-stock; Product → filter by category / in-stock-only).
//
// The API is a superset of the old popover-based combobox, so existing
// call-sites keep working unchanged — they simply open as modals now.

export type ComboItem = { value: string; label: string; sublabel?: string; badge?: string }
export type PickerItem = ComboItem

/** One advanced filter rendered as chips inside the picker modal. */
export type PickerFilter = {
  /** stable key for the active-filter state */
  key: string
  /** chip group label (shown as a tiny caption before the chips) */
  label?: string
  /** chip options; OMIT for a single on/off toggle chip */
  options?: Array<{ value: string; label: string }>
  /** does the item pass this option value? (toggle chips pass '1') */
  match?: (item: PickerItem, optionValue: string) => boolean
}

export function PaginatedCombobox({
  items,
  value,
  onChange,
  placeholder = 'Select...',
  allLabel,
  allValue = '_all',
  noneLabel,
  noneValue = '',
  perPage = 20,
  triggerClassName = '',
  contentClassName = '',
  disabled = false,
  compact = false,
  size,
  modalTitle,
  modalDescription,
  filters = [],
  searchPlaceholder = 'Search...',
}: {
  items: ComboItem[]
  value: string | undefined | ''
  onChange: (value: string) => void
  placeholder?: string
  allLabel?: string
  allValue?: string
  /** Optional "no selection" row — calls onChange(noneValue) (clears). */
  noneLabel?: string
  noneValue?: string
  perPage?: number
  /** legacy prop, ignored (the picker opens a modal now) */
  contentClassName?: string
  triggerClassName?: string
  disabled?: boolean
  /** legacy small trigger (h-7); prefer `size` */
  compact?: boolean
  /** trigger height: 'md' (h-8) | 'sm' (h-7) | 'xs' (h-5, dense table rows) */
  size?: 'md' | 'sm' | 'xs'
  modalTitle?: React.ReactNode
  modalDescription?: React.ReactNode
  /** advanced filters rendered as chips inside the modal */
  filters?: PickerFilter[]
  searchPlaceholder?: string
}) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const [active, setActive] = useState<Record<string, string>>({})

  const selectedLabel = (() => {
    if (allLabel && (value === allValue || value === '' || value === undefined)) return allLabel
    const it = items.find(i => i.value === value)
    if (it) return it.label
    return ''
  })()

  const filtered = useMemo(() => {
    const s = search.trim().toLowerCase()
    return items.filter(i => {
      if (s && !i.label.toLowerCase().includes(s)
        && !(i.sublabel || '').toLowerCase().includes(s)
        && !(i.badge || '').toLowerCase().includes(s)) return false
      for (const f of filters) {
        const av = active[f.key]
        if (av && f.match && !f.match(i, av)) return false
      }
      return true
    })
  }, [items, search, filters, active])

  const totalPages = Math.max(1, Math.ceil(filtered.length / perPage))
  const safePage = Math.min(page, totalPages)
  const paged = filtered.slice((safePage - 1) * perPage, safePage * perPage)

  const isAllActive = !!(allLabel && (value === allValue || value === '' || value === undefined))
  const isNoneActive = !!(noneLabel && !isAllActive && (value === noneValue || value === undefined))

  const handlePick = (v: string) => {
    onChange(v)
    setOpen(false)
  }

  const onOpenChange = (o: boolean) => {
    setOpen(o)
    if (!o) { setSearch(''); setPage(1); setActive({}) }
  }

  const effSize = size || (compact ? 'sm' : 'md')
  const sizeCls = effSize === 'xs' ? 'h-5 text-[11px] px-1.5' : effSize === 'sm' ? 'h-7 text-[11px] px-2' : 'h-8 text-xs px-2'

  // Big picker modal for long lists / filtered pickers, compact modal for
  // short enum lists — both are full modals with search, never dropdowns.
  const big = items.length > 12 || filters.length > 0
  const widthClass = big ? 'max-w-4xl' : 'max-w-md'
  const widthSm = `sm:${widthClass}`
  const activeFilterCount = Object.values(active).filter(Boolean).length

  const radio = (selected: boolean) => (
    <span className={`w-4 h-4 rounded-full border shrink-0 flex items-center justify-center ${selected ? 'border-violet-500 bg-violet-500' : 'border-muted-foreground/30'}`}>
      {selected && <span className="w-1.5 h-1.5 rounded-full bg-white" />}
    </span>
  )

  const optionRow = (it: PickerItem) => {
    const sel = value === it.value
    return (
      <button
        type="button"
        key={it.value}
        onClick={() => handlePick(it.value)}
        className={`w-full text-left px-3 py-2 rounded-md border transition flex items-center gap-2 ${sel
          ? 'bg-violet-50 dark:bg-violet-500/10 border-violet-300 dark:border-violet-700 text-violet-700 dark:text-violet-400 font-medium'
          : 'border-transparent hover:bg-muted/70'}`}
      >
        {radio(sel)}
        <span className="flex-1 min-w-0">
          <span className="block text-xs leading-tight truncate">{it.label}</span>
          {it.sublabel && <span className="block text-[10px] text-muted-foreground font-mono truncate">{it.sublabel}</span>}
        </span>
        {it.badge && <span className="text-[10px] text-muted-foreground shrink-0">{it.badge}</span>}
        {sel && <Check className="w-3.5 h-3.5 shrink-0" />}
      </button>
    )
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <Button
        type="button"
        variant="outline"
        role="combobox"
        disabled={disabled}
        onClick={() => setOpen(true)}
        className={`${sizeCls} justify-between w-full font-normal ${triggerClassName}`}
      >
        <span className="truncate">{selectedLabel || placeholder}</span>
        <ChevronDown className="w-3 h-3 opacity-50 shrink-0" />
      </Button>
      <DialogContent
        className={`${widthSm} ${widthClass} w-[94vw] ${big ? 'h-[85vh] max-h-[88vh]' : 'max-h-[80vh]'} p-0 gap-0 flex flex-col overflow-hidden [&>button]:!top-3 [&>button]:!right-3`}
      >
        {/* Header: title + search + filter chips */}
        <div className="px-4 pt-4 pb-2 border-b shrink-0 space-y-2">
          <DialogTitle className="text-sm leading-tight flex items-center gap-1.5 pr-8">
            <Search className="w-3.5 h-3.5 text-violet-500" />
            {modalTitle || placeholder.replace(/\.\.\.$/, '')}
          </DialogTitle>
          {modalDescription ? <DialogDescription className="text-[11px] leading-snug">{modalDescription}</DialogDescription> : null}
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-muted-foreground absolute left-2 top-1/2 -translate-y-1/2" />
            <Input
              autoFocus
              placeholder={searchPlaceholder}
              value={search}
              onChange={e => { setSearch(e.target.value); setPage(1) }}
              className="h-8 text-xs pl-7"
            />
          </div>
          {filters.length > 0 && (
            <div className="space-y-1 pt-0.5">
              {filters.map(f => (
                <div key={f.key} className="flex flex-wrap items-center gap-1">
                  {f.label && f.options && <span className="text-[9px] uppercase tracking-wider text-muted-foreground w-14 shrink-0">{f.label}</span>}
                  {f.options ? (
                    <>
                      <button type="button" onClick={() => { setActive(a => ({ ...a, [f.key]: '' })); setPage(1) }}
                        className={`px-2 py-0.5 rounded-full border text-[10px] transition ${!active[f.key] ? 'bg-violet-100 dark:bg-violet-500/20 text-violet-700 dark:text-violet-400 border-violet-300 dark:border-violet-700 font-medium' : 'text-muted-foreground hover:bg-muted'}`}>All</button>
                      {f.options.map(o => (
                        <button key={o.value} type="button" onClick={() => { setActive(a => ({ ...a, [f.key]: active[f.key] === o.value ? '' : o.value })); setPage(1) }}
                          className={`px-2 py-0.5 rounded-full border text-[10px] transition ${active[f.key] === o.value ? 'bg-violet-100 dark:bg-violet-500/20 text-violet-700 dark:text-violet-400 border-violet-300 dark:border-violet-700 font-medium' : 'text-muted-foreground hover:bg-muted'}`}>{o.label}</button>
                      ))}
                    </>
                  ) : (
                    <button type="button" onClick={() => { setActive(a => ({ ...a, [f.key]: active[f.key] ? '' : '1' })); setPage(1) }}
                      className={`px-2 py-0.5 rounded-full border text-[10px] transition ${active[f.key] ? 'bg-violet-100 dark:bg-violet-500/20 text-violet-700 dark:text-violet-400 border-violet-300 dark:border-violet-700 font-medium' : 'text-muted-foreground hover:bg-muted'}`}>{f.label || f.key}</button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
        {/* Body: options list */}
        <div className="flex-1 overflow-y-auto ims-scroll px-3 py-2">
          <div className={`grid gap-1 ${big ? 'sm:grid-cols-2' : ''}`}>
            {allLabel && (
              <button type="button" onClick={() => handlePick(allValue)}
                className={`w-full text-left px-3 py-2 rounded-md border transition flex items-center gap-2 ${isAllActive
                  ? 'bg-violet-50 dark:bg-violet-500/10 border-violet-300 dark:border-violet-700 text-violet-700 dark:text-violet-400 font-medium'
                  : 'border-transparent hover:bg-muted/70'}`}>
                {radio(isAllActive)}
                <span className="flex-1 min-w-0 text-xs">{allLabel}</span>
                {isAllActive && <Check className="w-3.5 h-3.5 shrink-0" />}
              </button>
            )}
            {noneLabel && (
              <button type="button" onClick={() => handlePick(noneValue)}
                className={`w-full text-left px-3 py-2 rounded-md border transition flex items-center gap-2 ${isNoneActive
                  ? 'bg-violet-50 dark:bg-violet-500/10 border-violet-300 dark:border-violet-700 text-violet-700 dark:text-violet-400 font-medium'
                  : 'border-transparent hover:bg-muted/70'}`}>
                {radio(isNoneActive)}
                <span className="flex-1 min-w-0 text-xs">{noneLabel}</span>
                {isNoneActive && <Check className="w-3.5 h-3.5 shrink-0" />}
              </button>
            )}
            {paged.map(optionRow)}
          </div>
          {filtered.length === 0 && (
            <div className="px-2 py-6 text-xs text-muted-foreground text-center">No matches{activeFilterCount ? ' — try clearing filters' : ''}.</div>
          )}
        </div>
        {/* Footer: count + pagination */}
        <div className="flex items-center justify-between gap-2 px-4 py-2 border-t bg-muted/30 shrink-0">
          <span className="text-[10px] text-muted-foreground truncate">
            {filtered.length} option{filtered.length !== 1 ? 's' : ''}{activeFilterCount ? ` · ${activeFilterCount} filter${activeFilterCount !== 1 ? 's' : ''}` : ''}
          </span>
          {totalPages > 1 && (
            <div className="flex items-center gap-0.5">
              <Button size="sm" variant="outline" disabled={safePage <= 1} onClick={() => setPage(p => Math.max(1, p - 1))} className="h-5 w-5 p-0"><ChevronLeft className="w-2.5 h-2.5" /></Button>
              <span className="text-[10px] text-muted-foreground w-10 text-center">{safePage} / {totalPages}</span>
              <Button size="sm" variant="outline" disabled={safePage >= totalPages} onClick={() => setPage(p => Math.min(totalPages, p + 1))} className="h-5 w-5 p-0"><ChevronRight className="w-2.5 h-2.5" /></Button>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}

/** Alias: explicit name for the full-modal picker. */
export const ModalPicker = PaginatedCombobox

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
