import { useCallback, useState } from 'react'
import { QrCodeIcon } from '@heroicons/react/24/outline'
import BarcodeScanner from '../../../components/scanner/BarcodeScanner'
import { products, type Product } from '../../../lib/api'
import ProductLookupField from '../../products/components/ProductLookupField'
import ArchivedCategoryNotice from '../components/ArchivedCategoryNotice'
import { checkRow, type DraftRow } from './receiptDraft'

const unitPrice = new Intl.NumberFormat('en-GB', {
  style: 'currency', currency: 'GBP', minimumFractionDigits: 2, maximumFractionDigits: 4,
})

interface Props {
  row: DraftRow
  number: number
  check: ReturnType<typeof checkRow>
  onChange: (row: DraftRow, changes: Partial<DraftRow>) => void
  onRemove: () => void
}

export default function ReceiptRow({ row, number, check, onChange, onRemove }: Props) {
  const [scanning, setScanning] = useState(false)
  const [finding, setFinding] = useState(false)
  const [scanError, setScanError] = useState('')
  const { line, product, quantity, paid, expiry } = row

  const findBarcode = useCallback(async (code: string) => {
    setScanning(false)
    setFinding(true)
    try {
      const match = await products.getByBarcode(code)
      if (!match.isActive) throw new Error()
      onChange(row, { product: match })
    } catch {
      setScanError('No product found for this barcode. Try searching by name.')
    } finally {
      setFinding(false)
    }
  }, [row, onChange])

  function selectProduct(selected: Product) {
    setScanError('')
    onChange(row, { product: selected })
  }

  return (
    <section aria-label={'Item ' + number} className="space-y-2 rounded-xl border border-gray-200 p-3 text-sm [overflow-wrap:anywhere]">
      <div className="flex items-center gap-2">
        <h3 className="flex-1 font-semibold">{number}. {product ? <span>{product.name}</span> : line?.label ?? 'Extra item'}</h3>
        {product && (
          <button type="button" className="shrink-0 px-1 py-2 font-medium text-primary-800 underline"
            onClick={() => onChange(row, { product: null })}>Change</button>
        )}
        <button type="button" className="shrink-0 px-1 py-2 font-medium text-red-700" onClick={onRemove}>Remove</button>
      </div>
      {line && <p className="whitespace-pre-line font-mono text-xs text-gray-600">{line.original}</p>}

      {!product && (
        <>
          <p className="font-medium text-amber-800">{finding ? 'Looking up barcode…' : 'Choose a stock product'}</p>
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1" onFocus={() => onChange(row, {})}>
              <ProductLookupField value={null} onChange={selectProduct} onBarcode={findBarcode} disabled={finding} />
            </div>
            <button type="button" aria-label="Scan product barcode" className="btn-secondary px-3" disabled={finding}
              onClick={() => { onChange(row, {}); setScanError(''); setScanning(true) }}>
              <QrCodeIcon className="h-6 w-6" />
            </button>
          </div>
          {scanError && <p role="alert" className="text-red-700">{scanError}</p>}
          {scanning && <BarcodeScanner onScan={findBarcode} onClose={() => setScanning(false)} />}
        </>
      )}

      <div className="grid grid-cols-2 items-end gap-2 tabular-nums">
        <label className="min-w-0 font-medium">
          Quantity{product && ' (' + product.unit + ')'}
          <input className="input mt-1 text-base" inputMode="decimal" value={quantity} aria-invalid={!check.validQty}
            onChange={event => onChange(row, { quantity: event.target.value })} />
        </label>
        <label className="min-w-0 font-medium">
          Total paid (£)
          <input className="input mt-1 text-base" inputMode="decimal" value={paid} aria-invalid={check.totalPence === null}
            onChange={event => onChange(row, { paid: event.target.value })} />
        </label>
      </div>
      {!check.validQty && <p className="text-red-700">Enter a positive quantity up to 9,999,999.999 with up to 3 decimal places.</p>}
      {check.totalPence === null && <p className="text-red-700">Enter £0 to £99,999,999.99 with up to 2 decimal places.</p>}
      {check.error && <p className="text-red-700">{check.error}</p>}
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        {check.unitCost !== null && (
          <p className="font-medium tabular-nums">
            {unitPrice.format(check.unitCost)} {product && !/^units?$/i.test(product.unit) ? 'per ' + product.unit : 'each'}
          </p>
        )}
        <details className="min-w-0 max-w-full text-primary-800">
          <summary className="cursor-pointer py-1">{expiry || 'Add expiry'}</summary>
          <label className="block text-gray-600">
            Expiry date (optional)
            <input type="date" className="input mt-1 min-w-0 text-base" value={expiry}
              onChange={event => onChange(row, { expiry: event.target.value })} />
          </label>
        </details>
      </div>
      <ArchivedCategoryNotice product={product} />
      {line?.uncertain && (
        <p className="text-amber-800">
          {/^\d+\s+/.test(line.label)
            ? 'Check whether the first number is the quantity or part of the name.'
            : 'Check the quantity and total against the receipt.'}
        </p>
      )}
      {check.checkUnits && <p className="text-amber-800">Enter stock in {product?.unit}. Check pack sizes and convert if needed.</p>}
    </section>
  )
}
