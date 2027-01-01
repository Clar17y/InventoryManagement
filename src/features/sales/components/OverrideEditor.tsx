import { useState } from 'react'
import { formatUnitCost } from '../../../lib/formatting'
import type { CategoryLot } from '../../../lib/api'
import type { LotOverride } from '../types'

export default function OverrideEditor({
  categoryName,
  quantityRequired,
  availableLots,
  loading,
  initialSelection,
  onSave,
  onCancel,
}: {
  categoryName: string
  quantityRequired: number
  availableLots: CategoryLot[]
  loading: boolean
  initialSelection: LotOverride[]
  onSave: (lots: LotOverride[]) => void
  onCancel: () => void
}) {
  const [selection, setSelection] = useState<Record<string, string>>(() =>
    Object.fromEntries(initialSelection.map(pick => [pick.lotId, String(pick.quantity)]))
  )

  const rows = availableLots.map(lot => {
    const value = selection[lot.id] ?? ''
    const quantity = Number(value)
    const invalid = quantity < 0 || quantity > Number(lot.remaining) ||
      !Number.isFinite(quantity) || Math.round(quantity * 1000) / 1000 !== quantity
    return { lot, value, quantity, invalid }
  })
  const total = rows.reduce((sum, row) => sum + Math.round(row.quantity * 1000), 0)
  const fulfilled = !rows.some(row => row.invalid) && total === Math.round(quantityRequired * 1000)

  function handleSave() {
    if (!fulfilled) return
    onSave(rows.filter(row => row.quantity > 0).map(({ lot, quantity }) => ({
      lotId: lot.id,
      productName: lot.productName,
      quantity,
      unitCost: Number(lot.unitCost),
      maxAvailable: Number(lot.remaining),
    })))
  }

  const cancel = <button type="button" onClick={onCancel} className="btn-secondary text-sm">Cancel</button>
  if (loading || !availableLots.length) {
    return (
      <div className="mt-2 p-3 bg-gray-50 rounded-lg space-y-2">
        <p role="status">{loading ? 'Loading available lots…' : 'No stock available in this category'}</p>
        {cancel}
      </div>
    )
  }

  return (
    <div className="mt-2 p-2 bg-info-50 rounded-lg space-y-3">
      <div className="flex flex-wrap justify-between items-center">
        <span className="font-medium text-sm">Select lots for {categoryName}</span>
        <span className={`text-sm ${fulfilled ? 'text-green-700' : 'text-red-700'}`} aria-live="polite">
          {total / 1000} / {quantityRequired} required
        </span>
      </div>
      <div className="space-y-2 max-h-48 overflow-y-auto">
        {rows.map(({ lot, value, invalid }, index) => (
          <label key={lot.id} className="flex flex-wrap items-center gap-2 bg-white p-2 rounded text-sm">
            <span className="flex-1 min-w-24">
              <span className="block font-medium break-words">{lot.productName}</span>
              <span className="text-xs text-gray-600">
                {formatUnitCost(lot.unitCost, 'unit')} • {Number(lot.remaining)} available
                {lot.expiresAt && ` • Expires ${new Date(lot.expiresAt).toLocaleDateString('en-GB')}`}
              </span>
            </span>
            <input
              type="number" inputMode="decimal" min="0" max={Number(lot.remaining)} step="0.001"
              aria-label={`Quantity of ${lot.productName}, lot ${index + 1}`} aria-invalid={invalid}
              value={value}
              onChange={event => setSelection({ ...selection, [lot.id]: event.target.value })}
              placeholder="0" className="input max-w-24 text-sm"
            />
            {invalid && <span className="text-red-700">Enter 0 to {Number(lot.remaining)}, with up to three decimal places.</span>}
          </label>
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={handleSave} disabled={!fulfilled} className="btn-primary text-sm flex-1">Apply</button>
        {cancel}
      </div>
    </div>
  )
}
