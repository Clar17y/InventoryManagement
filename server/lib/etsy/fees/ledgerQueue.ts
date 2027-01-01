import { getEtsyClient } from '../factory'
import { createLedgerReader } from './ledgerEvidence'
import { nextLedgerSales, reconcileLedgerSale, rescheduleLedgerSale } from './ledgerReconciliation'

const BATCH_SIZE = 10
const DB_RETRY_MS = 60_000
const MAX_TIMEOUT_MS = 2_147_483_647

let started = false
let requested = false
let timer: NodeJS.Timeout | undefined
let running: Promise<void> | undefined
// A failed write leaves the durable date untouched. Let other rows pass it
// until the database can be retried, even when a full batch fails.
const deferred = new Map<string, number>()

async function runBatch(): Promise<number | undefined> {
  const now = Date.now()
  let next = Infinity
  for (const [id, retryAt] of deferred) {
    if (retryAt <= now) deferred.delete(id)
    else next = Math.min(next, retryAt)
  }
  const sales = await nextLedgerSales(BATCH_SIZE, [...deferred.keys()])
  if (!started) return
  const first = sales[0]?.etsyLedgerNextCheckAt
  if (!first || first.getTime() > now) {
    if (first) next = Math.min(next, first.getTime())
    return Number.isFinite(next) ? next : undefined
  }

  const read = createLedgerReader(getEtsyClient())
  for (const sale of sales) {
    if (!started || !sale.etsyLedgerNextCheckAt || sale.etsyLedgerNextCheckAt.getTime() > now) break
    try {
      await reconcileLedgerSale(sale, read)
    } catch {
      deferred.set(sale.id, Date.now() + DB_RETRY_MS)
      console.warn('Etsy ledger check could not be saved. Retrying later.')
    }
  }
  // Reload persisted dates after writes and yield between bounded batches.
  return Date.now()
}

function arm(at: number) {
  clearTimeout(timer)
  timer = setTimeout(() => {
    timer = undefined
    // Node clamps overflowing timeouts to 1 ms. Sleep in chunks for long month waits.
    if (Date.now() < at) return arm(at)
    running = runBatch().catch(() => {
      console.warn('Etsy ledger queue unavailable. Retrying later.')
      return Date.now() + DB_RETRY_MS
    }).then(next => {
      running = undefined
      if (!started) return
      if (requested) {
        requested = false
        arm(Date.now())
      } else if (next !== undefined) arm(next)
    })
  }, Math.min(MAX_TIMEOUT_MS, Math.max(0, at - Date.now())))
  timer.unref()
}

/** Notify after commit. Never start database or Etsy work on the caller's stack. */
export function wakeLedgerQueue(): void {
  if (!started) return
  if (running) requested = true
  else arm(Date.now())
}

export function startLedgerQueue(): void {
  // A mock connection must never consume pending work from the real shop.
  if (started || !getEtsyClient().ledger) return
  started = true
  wakeLedgerQueue()
}

/** Finish the current sale only. Remaining work stays scheduled in the database. */
export async function stopLedgerQueue(): Promise<void> {
  started = false
  requested = false
  clearTimeout(timer)
  timer = undefined
  await running
  deferred.clear()
}

export async function retryLedgerSale(saleId: string): Promise<boolean> {
  if (!getEtsyClient().ledger || !await rescheduleLedgerSale(saleId)) return false
  deferred.delete(saleId)
  wakeLedgerQueue()
  return true
}
