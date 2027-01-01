import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { EtsyOrderFailure, EtsyPendingOrder, EtsyStockShortage } from '#contracts/domain/etsy'
import { inventory, type CategoryLot, type EtsyOrderImportRequest } from '../../../lib/api'
import OverrideEditor from '../../sales/components/OverrideEditor'
import type { LotOverride } from '../../sales/types'
import type { PendingOrder, Substitutions } from '../hooks/useOrderImports'

const AddStockForm = lazy(() => import('../../inventory/components/AddStockForm'))

function guidance(issue: EtsyOrderFailure, historical: boolean) {
  if (issue.shortages?.length) return null
  if (issue.code === 'insufficient_stock') {
    return historical ? null : 'Retry this order to check what’s missing.'
  }
  if (issue.missingMappings?.length || issue.code === 'missing_mappings') {
    return (
      <>
        <p>A listing isn’t linked to a hamper.</p>
        {issue.missingMappings?.map((name, index) => (
          <p key={index} className="font-medium">{name.replace(/\s*\(listing \d+\)$/i, '')}</p>
        ))}
        <p>
          <a href="/hampers" target="_blank" rel="noopener noreferrer" className="text-blue-800 underline">
            Hampers<span className="sr-only"> (opens in a new tab)</span>
          </a> → Etsy Sync → Import from Etsy
        </p>
        <p>Check the hamper requirements before retrying.</p>
      </>
    )
  }
  if (issue.code === 'receipt_not_found') {
    return 'Etsy couldn’t find this order. Check the shop and order number, then refresh.'
  }
  if (issue.code === 'stock_changed' || issue.code === 'invalid_substitution') {
    return historical ? null : 'The stock or your selection has changed. Retry to import with current stock, then choose substitutes again if needed.'
  }
  return 'We couldn’t confirm the import. Check Sales and refresh orders before trying again.'
}

function StockDetails({ shortage, singleItem }: { shortage: EtsyStockShortage, singleItem?: IssueProps['singleItem'] }) {
  const {
    categoryId, categoryName, variantName, items, productName, isProductRestricted, reservedForOrder,
    eligibleProducts, otherProducts, unavailableProducts,
  } = shortage
  const unit = eligibleProducts?.every(p => p.unit === eligibleProducts[0]?.unit) ? eligibleProducts[0]?.unit : undefined
  const named = [eligibleProducts, otherProducts, unavailableProducts].some(list => list?.some(p => p.productName === productName))
  return (
    <>
      <h5 className="font-semibold">
        <a
          href={`/inventory?categoryId=${encodeURIComponent(categoryId)}`}
          aria-label={`View recorded stock for ${categoryName} in Inventory (opens in a new tab)`}
          target="_blank" rel="noopener noreferrer" className="inline-block py-1 text-blue-800 underline"
        >
          {categoryName} ↗
        </a>
        {variantName && variantName !== singleItem?.variantName && ` – ${variantName}`}
      </h5>
      {!!items?.length && !(items.length === 1 && items[0] === singleItem?.title) && <p>{items.join(', ')}</p>}
      {productName && !named && <p>{productName}</p>}
      <dl className="grid grid-cols-3 gap-1 rounded bg-gray-50 py-1 text-center">
        {[
          ['Needed', shortage.need],
          ['Available', shortage.have],
          ['Short', shortage.missing],
        ].map(([label, value]) => (
          <div key={label} className={label === 'Short' ? 'bg-amber-100 text-amber-900 rounded' : ''}>
            <dt className="text-xs text-gray-600">{label}</dt>
            <dd className="font-semibold">{value} {unit}</dd>
          </div>
        ))}
      </dl>
      {!!reservedForOrder && <p>Already reserved for earlier items in this order · {reservedForOrder} {unit}</p>}
      {(eligibleProducts || isProductRestricted !== undefined) && (
        <div>
          <p className="font-medium text-green-800">
            Counted{isProductRestricted === undefined ? '' : isProductRestricted ? ' · linked products only' : ' · whole category'}
          </p>
          {eligibleProducts && (eligibleProducts.length ? <ProductList products={eligibleProducts} /> : <p>No matching products.</p>)}
        </div>
      )}
      {!!unavailableProducts?.length && (
        <div>
          <p className="font-medium text-amber-900">Excluded · check this option in Hampers</p>
          <ul>{unavailableProducts.map(({ productName, reason }, index) => (
            <li key={index}>{productName} · {reason === 'archived' ? 'archived' : 'now in a different category'}</li>
          ))}</ul>
        </div>
      )}
      {!!otherProducts?.length && (
        <div>
          <p className="font-medium text-blue-800">Substitutes only</p>
          <ProductList products={otherProducts} />
        </div>
      )}
    </>
  )
}

function ProductList({ products }: { products: NonNullable<EtsyStockShortage['eligibleProducts']> }) {
  return (
    <ul>{products.map(product => (
      <li className="flex justify-between gap-2" key={product.productId}>
        <span className="min-w-0">{product.productName}</span>
        <span className="text-right">{product.available} {product.unit}</span>
      </li>
    ))}</ul>
  )
}

function LotPicker({ shortage, choices, onFinish, onReset }: {
  shortage: EtsyStockShortage
  choices: Substitutions['choices']
  onFinish: (lots?: LotOverride[]) => void
  onReset: () => void
}) {
  const [lots, setLots] = useState<CategoryLot[] | 'error'>()
  useEffect(() => {
    let cancelled = false
    inventory.lotsByCategory(shortage.categoryId).then(data => {
      if (!cancelled) setLots(data)
    }).catch(() => {
      if (!cancelled) setLots('error')
    })
    return () => { cancelled = true }
  }, [shortage.categoryId])

  const previous = choices[shortage.key]
  if (!lots || lots === 'error') {
    return (
      <div role={lots === 'error' ? 'alert' : 'status'}>
        {lots === 'error' ? 'Could not load stock. Cancel and reopen the picker to try again.' : 'Loading available lots…'}
        <button type="button" className="btn-secondary mt-2" onClick={() => onFinish(previous)}>Cancel</button>
      </div>
    )
  }

  const remaining = new Map(lots.map(lot => [lot.id, Math.round(Number(lot.remaining) * 1000)]))
  function reserve({ lotId, quantity }: { lotId: string, quantity: number }) {
    const left = (remaining.get(lotId) ?? 0) - Math.round(quantity * 1000)
    remaining.set(lotId, left)
    return left >= 0
  }
  if (shortage.reservedLots && !shortage.reservedLots.every(reserve)) {
    return (
      <p role="alert">
        Stock reserved for other items in this order has changed. Cancel substitutions and retry the order to check current stock.
      </p>
    )
  }
  for (const [key, picks] of Object.entries(choices)) {
    if (key === shortage.key) continue
    if (!picks.every(reserve)) {
      return (
        <div role="alert">
          Stock you chose earlier has changed. Choose your substitutes again.
          <button type="button" className="btn-secondary mt-2" onClick={onReset}>Clear choices</button>
        </div>
      )
    }
  }
  const available = lots.map(lot => ({
    ...lot, remaining: remaining.get(lot.id)! / 1000,
  })).filter(lot => lot.remaining > 0)
  const stale = previous?.some(pick => Math.round(pick.quantity * 1000) > (remaining.get(pick.lotId) ?? 0))
  const validChoice = stale ? undefined : previous
  return (
    <>
      {stale && <p role="alert">Your previous choice is no longer available. Choose a new substitute or cancel to remove it.</p>}
      <OverrideEditor
        categoryName={shortage.categoryName}
        quantityRequired={shortage.need}
        availableLots={available}
        loading={false}
        initialSelection={validChoice ?? []}
        onSave={onFinish}
        onCancel={() => onFinish(validChoice)}
      />
    </>
  )
}

// A modal dialog keeps the fixed stock form above the sliding panel and traps focus.
function StockDialog({ receiptId, opener, onClose }: {
  receiptId: number
  opener: React.RefObject<HTMLButtonElement | null>
  onClose: (added: boolean) => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    const button = opener.current
    return () => {
      dialog.close()
      button?.focus()
    }
  }, [opener])
  return (
    <dialog
      ref={ref} aria-label={`Add stock for order #${receiptId}`}
      className="fixed inset-0 m-0 h-full max-h-none w-full max-w-none bg-transparent p-0"
      onCancel={event => {
        event.preventDefault()
        if (!event.currentTarget.querySelector('button[aria-label="Close"]:disabled')) onClose(false)
      }}
    >
      <Suspense fallback={<button type="button" className="btn-secondary" onClick={() => onClose(false)}>Cancel loading stock form</button>}>
        <AddStockForm
          onSuccess={() => { if (ref.current) onClose(true) }}
          onClose={() => { if (ref.current) onClose(false) }}
        />
      </Suspense>
    </dialog>
  )
}

interface IssueProps {
  receiptId: number
  singleItem?: EtsyPendingOrder['items'][number]
  issue: NonNullable<PendingOrder['issue']>
  historical: boolean
  disabled: boolean
  invalidPostage: boolean
  substitutions?: Substitutions
  onChange: (next?: Substitutions) => void
  onRetry: (overrides?: EtsyOrderImportRequest['allocationOverrides']) => void
}

export default function EtsyOrderIssue({
  receiptId, issue, historical, singleItem, disabled, invalidPostage, substitutions, onChange, onRetry,
}: IssueProps) {
  const [adding, setAdding] = useState(false)
  const [addedFor, setAddedFor] = useState<EtsyOrderFailure>()
  const addButton = useRef<HTMLButtonElement>(null)
  const { shortages = [] } = issue
  const choices = substitutions?.choices ?? {}
  const ready = !substitutions?.editingKey && shortages.every(s => choices[s.key]?.length)
  const stock = shortages.length > 0 || issue.code === 'insufficient_stock'

  function finishPicking(key: string, picks?: LotOverride[]) {
    const next = { ...choices }
    if (picks) next[key] = picks
    else delete next[key]
    onChange(Object.keys(next).length ? { receiptId, choices: next } : undefined)
  }

  function retryWithChoices() {
    if (!ready) return
    onRetry(Object.fromEntries(shortages.map(({ key }) => [
      key, choices[key]!.map(({ lotId, quantity }) => ({ lotId, quantity })),
    ])))
  }

  return (
    <section className="bg-amber-50 rounded-lg p-2 text-sm space-y-2">
      <h4 className="font-semibold text-amber-900">Last check · {stock ? 'Stock needed' : 'Import problem'}</h4>
      {guidance(issue, historical)}
      {historical ? (
        <p className="font-semibold">Retrying won’t check or deduct stock.</p>
      ) : issue.lastAttemptHistorical && (
        <p className="font-semibold">The last attempt was historical. Retrying will check and deduct current stock.</p>
      )}
      {stock && !historical && (
        <>
          {substitutions && <p>Choose the full amount for each item, including any stock already counted.</p>}
          {shortages.map(shortage => {
            const { key } = shortage
            const picks = choices[key]
            return (
              <div className="bg-white rounded-lg p-2 space-y-1" key={key}>
                <StockDetails shortage={shortage} singleItem={singleItem} />
                {picks && substitutions?.editingKey !== key && (
                  <p className="rounded bg-green-50 text-green-800 p-1">
                    Chosen · {picks.map(p => `${p.productName} × ${p.quantity}`).join(', ')}
                  </p>
                )}
                {substitutions?.editingKey === key ? (
                  <LotPicker
                    shortage={shortage}
                    choices={Object.fromEntries(shortages
                      .filter(s => s.categoryId === shortage.categoryId && choices[s.key])
                      .map(s => [s.key, choices[s.key]!]))}
                    onFinish={lots => finishPicking(key, lots)}
                    onReset={() => onChange()}
                  />
                ) : (
                  <button
                    type="button" className="btn-secondary w-full min-h-11" disabled={disabled || !!substitutions?.editingKey}
                    onClick={() => onChange({ receiptId, editingKey: key, choices })}
                  >
                    {picks ? 'Change substitute' : 'Substitute'}
                  </button>
                )}
              </div>
            )
          })}
          {substitutions && (
            <>
              <button type="button" className="btn-primary w-full min-h-11" disabled={disabled || invalidPostage || !ready} onClick={retryWithChoices}>
                Import with substitutions
              </button>
              <button type="button" className="btn-secondary w-full min-h-11" disabled={disabled} onClick={() => onChange()}>
                Cancel substitutions
              </button>
            </>
          )}
          {adding && (
            <StockDialog receiptId={receiptId} opener={addButton} onClose={added => {
              if (added) setAddedFor(issue)
              setAdding(false)
            }} />
          )}
          {addedFor === issue && <p role="status" className="text-green-800">Stock added. Retry order #{receiptId} to check the new quantities and import it.</p>}
          {!substitutions && <p id={`add-help-${receiptId}`}>Only add purchases you haven’t recorded yet.</p>}
        </>
      )}
      {!substitutions && (
        <div className="flex flex-wrap gap-2">
          {stock && !historical && (
            <button
              ref={addButton} type="button" className="btn-secondary min-h-11 grow px-2"
              aria-describedby={`add-help-${receiptId}`} disabled={disabled} onClick={() => setAdding(true)}
            >
              Add stock
            </button>
          )}
          <button
            type="button" className="btn-primary min-h-11 grow px-2" disabled={disabled || invalidPostage}
            onClick={() => onRetry()}
          >
            Retry order #{receiptId}
          </button>
        </div>
      )}
    </section>
  )
}
