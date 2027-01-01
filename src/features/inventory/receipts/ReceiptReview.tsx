import { useCallback, useEffect, useRef, useState } from 'react'
import { inventoryAddReceiptBodySchema, type InventoryAddReceiptBody } from '#contracts/routes/inventory'
import { products } from '../../../lib/api'
import { formatCurrency } from '../../../lib/formatting'
import { checkRow, createRow, exactMatch, type DraftRow } from './receiptDraft'
import type { Receipt } from './receiptParser'
import ReceiptRow from './ReceiptRow'

interface Props {
  receipt: Receipt
  requestId: string
  locked: boolean
  saving: boolean
  error: string
  rejected: InventoryAddReceiptBody | null
  onSave: (body: InventoryAddReceiptBody) => void
}

export default function ReceiptReview({ receipt, requestId, locked, saving, error, rejected, onSave }: Props) {
  const [initial] = useState(() => receipt.lines.map((line, index) => createRow(index, line)))
  const [rows, setRows] = useState(initial)
  const nextId = useRef(initial.length)
  const [acknowledged, setAcknowledged] = useState<DraftRow[] | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    // Search each distinct label once, one page at a time. Only untouched
    // rows still have the original reference when a delayed answer arrives.
    async function matchProducts() {
      const labels = new Set(receipt.lines.map(line => line.label.toLowerCase()))
      for (const search of [...labels].slice(0, 100)) {
        if (signal.aborted) break
        try {
          const result = await products.list({ search, page: 1, pageSize: 25 }, { signal })
          const product = exactMatch(search, result)
          if (signal.aborted || !product) continue
          setRows(current => {
            const untouched = (row: DraftRow) => row === initial[row.id] && row.line?.label.toLowerCase() === search
            if (!current.some(untouched)) return current
            return current.map(row => untouched(row) ? { ...row, product } : row)
          })
        } catch {
          // Manual lookup and barcode pairing remain available.
          break
        }
      }
    }
    void matchProducts()
    return () => controller.abort()
  }, [initial, receipt])

  const changeRow = useCallback((row: DraftRow, changes: Partial<DraftRow>) => {
    setRows(current => {
      if (!current.some(item => item.id === row.id)) return current
      return current.map(item => item.id === row.id ? { ...item, ...changes } : item)
    })
  }, [])

  const checks = rows.map(checkRow)
  const total = checks.some(check => check.totalPence === null)
    ? null : checks.reduce((sum, check) => sum + check.totalPence!, 0)
  const difference = receipt.totalPence === null || total === null ? null : total - receipt.totalPence
  const unmatched = rows.filter(row => !row.product).length
  const flagged = rows.filter((row, index) => {
    const check = checks[index]!
    return row.line?.uncertain || check.checkUnits || row.product?.category?.isActive === false || (row.product && !check.item)
  }).length
  const needsCheck = difference !== 0 || receipt.adjustments || flagged > 0
  const body = inventoryAddReceiptBodySchema.safeParse({ requestId, items: checks.map(check => check.item) })
  const unchanged = rejected && body.success && JSON.stringify(body.data.items) === JSON.stringify(rejected.items)
  const ready = !locked && !unchanged && body.success && (!needsCheck || acknowledged === rows)
  const summary = rows.length + (rows.length === 1 ? ' receipt line' : ' receipt lines')
  const matches = unmatched ? unmatched + ' to match' : rows.length + ' matched'
  const money = total === null ? '—' : formatCurrency(total / 100)

  return (
    <fieldset className="min-w-0 space-y-4" disabled={locked}>
      <div className="space-y-1 rounded-xl bg-gray-50 p-3 text-sm tabular-nums" aria-live="polite">
        <p className="flex flex-wrap justify-between gap-x-2 text-base font-semibold">
          <span>{summary}{rows.length > 0 && ' · ' + matches}</span>
          <span>{money}</span>
        </p>
        <div className="flex flex-wrap justify-between gap-x-2 font-medium text-amber-800">
          {receipt.totalPence === null ? (
            <span>{receipt.conflictingTotals ? 'Conflicting receipt totals.' : 'No clear receipt total.'}</span>
          ) : difference === null || !rows.length ? (
            <span>Receipt total {formatCurrency(receipt.totalPence / 100)}</span>
          ) : difference === 0 ? (
            <span className="text-green-800">Totals match</span>
          ) : (
            <span>{formatCurrency(Math.abs(difference) / 100)} {difference > 0 ? 'above' : 'below'} receipt total of {formatCurrency(receipt.totalPence / 100)}</span>
          )}
          {flagged > 0 && acknowledged !== rows && <span>{flagged} to check</span>}
        </div>
        {receipt.adjustments && <p className="text-amber-800">Check discounts and refunds. They aren’t applied automatically.</p>}
      </div>
      <p className="text-sm text-gray-600">Keep stock purchases only. Enter each line’s total including VAT and discounts.</p>
      {receipt.ignored.length > 0 && (
        <details className="rounded-lg bg-gray-50 p-3 text-sm">
          <summary className="cursor-pointer font-medium">Skipped lines ({receipt.ignored.length})</summary>
          <p className="mt-2 whitespace-pre-line font-mono text-xs [overflow-wrap:anywhere]">{receipt.ignored.join('\n')}</p>
        </details>
      )}
      {rows.length === 0 && <p className="alert-warning">No items to add. Add a missing item or check the receipt text.</p>}
      {rows.map((row, index) => (
        <ReceiptRow key={row.id} row={row} number={index + 1} check={checks[index]!} onChange={changeRow}
          onRemove={() => setRows(current => current.filter(item => item.id !== row.id))} />
      ))}
      {rows.length < 100 && (
        <button type="button" className="btn-secondary w-full" onClick={() => {
          const row = createRow(nextId.current++)
          setRows(current => [...current, row])
        }}>Add missing item</button>
      )}
      {rows.length > 100 && <p className="alert-warning">Remove items to save up to 100 at a time.</p>}
      {needsCheck && rows.length > 0 && (
        <label className="flex items-start gap-2 py-2 text-sm font-medium">
          <input type="checkbox" className="mt-0.5 h-5 w-5 shrink-0" checked={acknowledged === rows} disabled={!body.success}
            onChange={event => setAcknowledged(event.target.checked ? rows : null)} />
          I’ve checked the quantities, prices and totals.
        </label>
      )}
      {error && (!rejected || unchanged) && <p className="alert-danger" role="alert">{error}</p>}
      {!body.success && rows.length > 0 && rows.length <= 100 && <p className="text-sm text-amber-800">Choose a product and check the details for each item.</p>}
      <button type="button" disabled={!ready} className="btn-primary w-full py-3 disabled:opacity-50"
        onClick={() => { if (ready) onSave(body.data) }}>
        {saving ? 'Saving stock…' : 'Add ' + summary + ' to stock · ' + money}
      </button>
    </fieldset>
  )
}
