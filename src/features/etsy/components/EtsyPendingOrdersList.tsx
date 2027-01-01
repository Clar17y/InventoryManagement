import { ShoppingBagIcon } from '@heroicons/react/24/outline'
import { formatCurrency } from '../../../lib/formatting'
import { maxPostage, type useOrderImports, validPostage } from '../hooks/useOrderImports'
import EtsyOrderIssue from './EtsyOrderIssue'

export default function EtsyPendingOrdersList({ imports, busy }: {
  imports: ReturnType<typeof useOrderImports>
  busy: boolean
}) {
  const { pending, operation, historical, substitutions, updateOrder, importOrders } = imports
  if (!pending.length) {
    return (
      <div className="text-center py-8 text-gray-500">
        <ShoppingBagIcon className="h-12 w-12 mx-auto mb-2 text-gray-300" />
        <p className="mb-1">No pending orders</p>
        <p className="text-sm">New Etsy orders will appear here for import.</p>
      </div>
    )
  }

  const sorted = [...pending].sort((a, b) => Number(!!b.issue) - Number(!!a.issue))
  return (
    <div className="space-y-3">
      {sorted.map(row => {
        const { order, selected, issue, postage } = row
        const { receiptId } = order
        const recorded = issue?.code === 'already_imported'
        const invalid = !validPostage(postage)
        const locked = busy || (!!substitutions && substitutions.receiptId !== receiptId)
        return (
          <article
            key={receiptId} id={`etsy-order-${receiptId}`} tabIndex={-1} aria-label={`Order #${receiptId}`}
            className={`scroll-mt-48 border rounded-lg p-3 space-y-3 break-words ${issue ? 'border-amber-400' : 'border-gray-200'}`}
          >
            <div className="flex justify-between items-start gap-2">
              <label className="flex items-start gap-2 min-w-0">
                <input
                  type="checkbox"
                  disabled={busy || !!substitutions || recorded}
                  checked={!!selected && !recorded}
                  onChange={() => updateOrder(receiptId, { selected: !selected })}
                  aria-label={`Select order ${receiptId}`}
                  className="mt-1 rounded border-gray-300"
                />
                <span className="min-w-0">
                  <span className="block font-medium text-gray-900">Order #{receiptId}</span>
                  <span className="block text-xs text-gray-500 truncate">
                    {order.buyerName} • {new Date(order.createdAt).toLocaleDateString('en-GB')}
                  </span>
                </span>
              </label>
              <div className="text-right shrink-0">
                <div className="font-medium">{formatCurrency(order.grandTotal)}</div>
                <div className="text-xs text-gray-500">Subtotal {formatCurrency(order.subtotal)}</div>
              </div>
            </div>
            <ul className="space-y-1 border-t pt-2">
              {order.items.map(item => (
                <li key={item.transactionId} className="flex justify-between gap-2 text-sm">
                  <span className="min-w-0">{item.quantity}× {item.title}{item.variantName && ` – ${item.variantName}`}</span>
                  <span className="text-gray-600">{formatCurrency(item.price)}</span>
                </li>
              ))}
            </ul>
            <label className={recorded ? 'hidden' : 'flex flex-wrap items-center gap-2 text-sm text-gray-700'}>
              Actual postage (£)
              <input
                type="number" inputMode="decimal" step="0.01" min="0" max={maxPostage} required
                value={postage} disabled={busy} aria-invalid={invalid}
                aria-describedby={invalid ? `postage-help-${receiptId}` : undefined}
                aria-label={`Actual postage for order ${receiptId} (£)`}
                onChange={event => updateOrder(receiptId, { postage: event.target.value, edited: true })}
                className="input max-w-36 text-sm min-h-11"
              />
              {invalid && (
                <span id={`postage-help-${receiptId}`} role="alert" className="text-red-700">
                  Enter £0 to {formatCurrency(maxPostage)} with up to two decimal places.
                </span>
              )}
            </label>
            {recorded ? (
              <div className="space-y-2 rounded-lg bg-blue-50 p-3 text-sm text-blue-900">
                <p>This order is already in Sales. Refresh to remove it from pending orders.</p>
                <button type="button" disabled={locked} className="btn-secondary min-h-11" onClick={imports.refresh}>
                  Refresh pending orders
                </button>
              </div>
            ) : issue ? (
              <EtsyOrderIssue
                receiptId={receiptId}
                issue={issue}
                historical={historical}
                singleItem={order.items.length === 1 ? order.items[0] : undefined}
                disabled={locked}
                invalidPostage={invalid}
                substitutions={substitutions?.receiptId === receiptId ? substitutions : undefined}
                onChange={imports.setSubstitutions}
                onRetry={overrides => importOrders(row, overrides)}
              />
            ) : (
              <button
                onClick={() => importOrders(row)} disabled={locked || invalid}
                className="btn-primary w-full text-sm"
              >
                {operation === receiptId ? 'Importing…' : historical ? 'Import without reducing stock' : 'Import as Sale'}
              </button>
            )}
          </article>
        )
      })}
    </div>
  )
}
