import type { Sale } from '../../../lib/api'
import { formatCurrency } from '../../../lib/formatting'
import { canRetryLedger, hasLedgerSchedule, type LedgerRetryState } from '../hooks/useLedgerRefresh'
import { formatDate } from '../utils'

const statusLabels: Record<Sale['etsyFeeReconciliationStatus'], string> = {
  NOT_APPLICABLE: 'Not applicable',
  PENDING: 'Fees pending',
  PAYMENT_SYNCED: 'Payment synced',
  LEDGER_VERIFIED: 'Verified by Etsy ledger',
  STATEMENT_VERIFIED: 'Statement verified',
  MANUALLY_VERIFIED: 'Manually verified',
  MANUAL_REVIEW: 'Fees need attention',
}

const sourceLabels: Record<NonNullable<Sale['etsyFeeReconciliationSource']>, string> = {
  ETSY_PAYMENT_API: 'Etsy Payment API',
  ETSY_LEDGER: 'Etsy ledger',
  ETSY_STATEMENT: 'Etsy statement',
  MANUAL: 'Manual',
}

const ledgerDate = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London', dateStyle: 'medium', timeStyle: 'short',
})

function statusLabel(sale: Sale) {
  if (sale.etsyFeeReconciliationStatus === 'PENDING' && hasLedgerSchedule(sale)) return 'Automatic fee check pending'
  return statusLabels[sale.etsyFeeReconciliationStatus]
}

export function EtsyFeeStatus({ sale }: { sale: Sale }) {
  const status = sale.etsyFeeReconciliationStatus
  if (!status || status === 'NOT_APPLICABLE') return null
  return (
    <span className={`mt-2 block text-xs font-medium ${status === 'MANUAL_REVIEW' ? 'text-amber-800' : 'text-gray-600'}`}>
      {status === 'PAYMENT_SYNCED' ? 'Processing only · fees unverified' : statusLabel(sale)}
    </span>
  )
}

const ledgerFees = [
  ['Transaction fee', 'transactionFee'],
  ['Delivery transaction fee', 'postageTransactionFee'],
  ['Regulatory fee', 'regulatoryFee'],
  ['VAT on seller fees', 'vatOnSellerFees'],
  ['Payment processing fee', 'processingFee'],
  ['VAT on processing fee', 'vatOnProcessingFee'],
] as const

export default function EtsyFeeDetails({ sale, onRetry, retryState, refreshing }: {
  sale: Sale
  onRetry: (sale: Sale) => Promise<void>
  retryState?: LedgerRetryState
  refreshing?: boolean
}) {
  const status = sale.etsyFeeReconciliationStatus
  const source = sale.etsyFeeReconciliationSource
  const scheduled = hasLedgerSchedule(sale)
  const verified = status === 'LEDGER_VERIFIED'
  const showLedger = verified || (source === 'ETSY_LEDGER' && !!sale.etsyFeeReconciledAt && (status === 'MANUAL_REVIEW' || scheduled))

  return (
    <div className="space-y-2 rounded-lg border border-orange-100 bg-orange-50 p-3 text-sm text-gray-700 [overflow-wrap:anywhere]">
      <h4 className="font-medium">Etsy fee verification</h4>
      <div>Status: {statusLabel(sale)}</div>
      {source && !verified && <div>Source: {sourceLabels[source]}</div>}
      {sale.etsyFeeReconciledAt && <div>Reconciled: {formatDate(sale.etsyFeeReconciledAt)}</div>}
      {status === 'PAYMENT_SYNCED' && <p>Payment data covers processing only. Total fees still need checking.</p>}
      {status === 'PENDING' && !scheduled && <p>Check this order against your Etsy statement.</p>}
      {scheduled && sale.etsyLedgerNextCheckAt && (
        <p>
          {verified ? 'Automatic recheck' : 'Automatic check'} scheduled for{' '}
          <time dateTime={sale.etsyLedgerNextCheckAt}>{ledgerDate.format(new Date(sale.etsyLedgerNextCheckAt))}</time> UK time.
        </p>
      )}
      {!verified && (scheduled || (status === 'MANUAL_REVIEW' && source === 'ETSY_LEDGER')) && sale.etsyLedgerNote && (
        <p>{sale.etsyLedgerNote}</p>
      )}
      {sale.etsyManualResolutionNote && <div>Manual note: {sale.etsyManualResolutionNote}</div>}
      {showLedger && <h5 className="border-t border-orange-200 pt-2 font-medium">{verified ? 'Etsy ledger charges' : 'Last verified charges'}</h5>}
      <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
        {showLedger && ledgerFees.map(([label, field]) => sale[field] != null && (
          <div key={field}>{label}: {formatCurrency(Number(sale[field]))}</div>
        ))}
        <div>Offsite Ads: {sale.offsiteAdsAttributed == null ? 'Not checked' : sale.offsiteAdsAttributed ? 'Yes' : 'No'}</div>
        {sale.offsiteAdsFee != null && (
          <div>Offsite Ads fee: {formatCurrency(Number(sale.offsiteAdsFee))}</div>
        )}
        {sale.vatOnOffsiteAdsFee != null && (
          <div>VAT on Offsite Ads fee: {formatCurrency(Number(sale.vatOnOffsiteAdsFee))}</div>
        )}
      </div>
      {showLedger && sale.listingFee != null && (
        <p className="border-t border-orange-200 pt-2">Configured listing estimate (included in total): {formatCurrency(Number(sale.listingFee))}</p>
      )}
      {canRetryLedger(sale) && (
        <>
          <button
            type="button"
            className="btn-secondary min-h-11"
            disabled={refreshing || retryState === 'sending'}
            onClick={() => void onRetry(sale)}
          >
            {retryState === 'sending' ? 'Queuing…' : 'Check again'}
          </button>
          <p className="text-xs">This checks fees only. Stock stays the same.</p>
          {retryState === 'failed' && <p role="alert">Could not queue the check. Please try again.</p>}
          {retryState === 'stale' && <p role="alert">This order has changed or is no longer eligible. Check the latest sale details.</p>}
          {retryState === 'queued' && <p role="status">Fee check queued.</p>}
          {retryState === 'refreshFailed' && <p role="alert">Fee check queued, but the fee counts could not be refreshed.</p>}
        </>
      )}
    </div>
  )
}
