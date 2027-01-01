import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { isPlausibleEtsyReceiptId } from '#contracts/domain/etsyFees'
import { etsy, type Sale } from '../../../lib/api'

export function hasLedgerSchedule(sale: Sale) {
  return sale.saleChannel === 'etsy' && !!sale.etsyLedgerNextCheckAt
    && (sale.etsyFeeReconciliationStatus === 'PENDING' || sale.etsyFeeReconciliationStatus === 'LEDGER_VERIFIED')
    && (sale.etsyFeeReconciliationSource == null || sale.etsyFeeReconciliationSource === 'ETSY_LEDGER')
}

export function canRetryLedger(sale: Sale) {
  const { etsyOrderId, etsyFeeReconciliationSource: source, etsyFeeReconciliationStatus: status } = sale
  if (sale.saleChannel !== 'etsy' || sale.etsyLedgerShopId === null
    || !etsyOrderId || !isPlausibleEtsyReceiptId(etsyOrderId) || etsyOrderId.startsWith('0')
    || sale.etsyStatementImportId != null || sale.etsyManualResolutionNote != null
    || sale.etsyPaymentFees != null || sale.etsyPaymentGross != null || sale.etsyPaymentNet != null) return false

  return (status === 'PENDING' && hasLedgerSchedule(sale) && (source === 'ETSY_LEDGER' || !sale.etsyFeeReconciledAt))
    || (status === 'MANUAL_REVIEW' && source === 'ETSY_LEDGER')
}

export type LedgerRetryState = 'sending' | 'queued' | 'failed' | 'stale' | 'refreshFailed'

// A full import can take several minutes under Etsy's request limit. Poll
// quickly at first, then back off. One refresh covers all visible sales.
const pollDelays = [5, 5, 10, 20, 40, 60, 90, 120, 120, 120, 120, 120] as const
type Poll = { at: number, attempts: number }
type Retry = { state: LedgerRetryState, updatedAt: string }

export function useLedgerRefresh({
  sales, enabled, loading, refreshSales, feeSummaryRefresh,
}: {
  sales: Sale[]
  enabled: boolean
  loading: boolean
  refreshSales: () => void
  feeSummaryRefresh: RefObject<(() => Promise<void>) | null>
}) {
  const [retries, setRetries] = useState<Record<string, Retry>>({})
  const sending = useRef(new Set<string>())
  const [refreshing, setRefreshing] = useState(false)
  const [polls, setPolls] = useState<Record<string, Poll>>({})

  const refresh = useCallback(async () => {
    refreshSales()
    if (!feeSummaryRefresh.current) return
    setRefreshing(true)
    try {
      await feeSummaryRefresh.current()
    } finally {
      setRefreshing(false)
    }
  }, [refreshSales, feeSummaryRefresh])

  useEffect(() => {
    if (!enabled || loading || refreshing) return
    const scheduled = sales.filter(hasLedgerSchedule).map(sale => {
      const at = Date.parse(sale.etsyLedgerNextCheckAt!)
      const previous = polls[sale.id]
      return { id: sale.id, at, attempts: previous?.at === at ? previous.attempts : 0 }
    })
    const now = Date.now()
    const next = Math.min(...scheduled.map(row => {
      const delay = pollDelays[row.attempts]
      return delay === undefined ? Infinity : Math.max(row.at, now) + delay * 1000
    }))
    if (!Number.isFinite(next)) return

    // Sleep until the scheduled check, then briefly watch for the server's result.
    // A month can exceed the browser's maximum timeout.
    let timer: number
    function schedule() {
      timer = window.setTimeout(() => {
        if (Date.now() < next) return schedule()
        // One read covers every due order. Limit each schedule independently.
        const now = Date.now()
        const updated: Record<string, Poll> = {}
        for (const { id, at, attempts } of scheduled) {
          updated[id] = { at, attempts: at <= now ? attempts + 1 : attempts }
        }
        setPolls(updated)
        // The mounted panel displays its own summary errors.
        void refresh().catch(() => {})
      }, Math.min(2_147_483_647, Math.max(0, next - Date.now())))
    }
    schedule()
    return () => window.clearTimeout(timer)
  }, [enabled, loading, refreshing, sales, polls, refresh])

  function retryState(sale: Sale) {
    const attempt = retries[sale.id]
    if (attempt && (attempt.state === 'sending' || attempt.updatedAt === sale.updatedAt)) return attempt.state
  }

  async function retry(sale: Sale) {
    const { id } = sale
    if (sending.current.has(id) || !canRetryLedger(sale)) return
    sending.current.add(id)
    const update = (state: LedgerRetryState) => setRetries(previous => ({
      ...previous, [id]: { state, updatedAt: sale.updatedAt },
    }))
    update('sending')
    try {
      await etsy.retryLedgerSale(id)
    } catch (error) {
      const stale = error && typeof error === 'object' && 'status' in error && (error.status === 409 || error.status === 404)
      update(stale ? 'stale' : 'failed')
      if (stale) refreshSales()
      sending.current.delete(id)
      return
    }

    setPolls(previous => ({ ...previous, [id]: { at: 0, attempts: 0 } }))
    update('queued')
    try {
      await refresh()
    } catch {
      update('refreshFailed')
    } finally {
      sending.current.delete(id)
    }
  }

  return { retryState, retry, refresh }
}
