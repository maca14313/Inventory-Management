/**
 * CSV EXPORT — client-side export to .csv (opens natively in Excel / Sheets).
 * A UTF-8 BOM is prepended so Excel detects the encoding, and every value is
 * quoted + escaped per RFC 4180.
 */

'use client'

function escapeCell(v: unknown): string {
  const s = v === null || v === undefined ? '' : String(v)
  return `"${s.replace(/"/g, '""')}"`
}

/** Build a CSV string from headers + rows. */
export function toCsv(headers: string[], rows: Array<Array<unknown>>): string {
  const lines = [headers.map(escapeCell).join(',')]
  for (const row of rows) lines.push(row.map(escapeCell).join(','))
  return '\uFEFF' + lines.join('\r\n')
}

/** Download `rows`/`headers` as a CSV file named `filename` (no .csv suffix needed). */
export function exportCsv(filename: string, headers: string[], rows: Array<Array<unknown>>): void {
  const csv = toCsv(headers, rows)
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename.endsWith('.csv') ? filename : `${filename}.csv`
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  setTimeout(() => URL.revokeObjectURL(url), 5000)
}

/** Format an epoch-ms or ISO date for CSV cells (never "Invalid Date"). */
export function csvDate(v: unknown): string {
  if (v === null || v === undefined || v === '') return ''
  const d = new Date(typeof v === 'number' ? v : String(v))
  if (Number.isNaN(d.getTime())) return String(v)
  return d.toISOString().replace('T', ' ').slice(0, 19)
}
