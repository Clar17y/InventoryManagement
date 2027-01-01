import { z } from 'zod'
import { londonDayStart } from '../../sales/filters'
import { ETSY_LEDGER_PAGE_SIZE, type EtsyLedgerApi } from '../types'

const DAY = 86_400
// Bound both sparse historical lookups and dense / ever-growing page counts.
const MAX_WINDOW = 96 * DAY
const MAX_PAGES = 100
const londonMonth = new Intl.DateTimeFormat('en-GB', {
  year: 'numeric', month: '2-digit', timeZone: 'Europe/London',
})

export class LedgerReview extends Error {}

export function latestLedgerEnd(start: number, now: Date) {
  return Math.min(start + MAX_WINDOW, Math.floor(now.getTime() / 1000))
}

export function ledgerPeriod(saleDate: Date, now: Date, latestPosting = 0) {
  const parts = londonMonth.formatToParts(saleDate)
  const year = Number(parts.find(part => part.type === 'year')?.value)
  const month = Number(parts.find(part => part.type === 'month')?.value)
  const monthStart = (index: number) =>
    londonDayStart(new Date(Date.UTC(year, index, 1)).toISOString().slice(0, 10)).getTime() / 1000
  const start = monthStart(month - 1)
  const close = Math.max(monthStart(month), latestPosting) + DAY
  const current = Math.floor(now.getTime() / 1000)
  if (latestPosting > current || close > start + MAX_WINDOW) {
    throw new LedgerReview('Check the Etsy dispatch and payment dates against the order.')
  }
  const end = Math.min(current, close)
  return { start, end, closed: end === close, recheckAt: new Date(close * 1000) }
}

const integer = z.number().int().safe()
const pageSchema = z.object({
  count: integer.nonnegative(),
  results: z.array(z.object({
    entry_id: integer.positive(),
    ledger_id: integer.positive().optional(),
    sequence_number: integer.nonnegative(),
    amount: integer,
    currency: z.literal('GBP'),
    created_timestamp: integer.positive(),
    ledger_type: z.string().min(1).toLowerCase(),
    reference_type: z.string().toLowerCase(),
    reference_id: z.union([z.string(), integer]).nullable(),
    parent_entry_id: integer.nonnegative().default(0),
    payment_adjustments: z.array(z.unknown()).optional(),
  })).max(ETSY_LEDGER_PAGE_SIZE),
})

export type LedgerEntry = z.infer<typeof pageSchema>['results'][number]

type Snapshot = { rows: ReadonlyMap<number, LedgerEntry>; end: number; pagesLeft: number }

async function readEntries(
  api: EtsyLedgerApi, shopId: string, start: number, end: number, prefix?: Promise<Snapshot>,
): Promise<Snapshot> {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start || end - start > MAX_WINDOW) {
    throw new LedgerReview('The Etsy ledger period is outside the supported range.')
  }
  const previous = await prefix
  const rows = new Map(previous?.rows)
  let pagesLeft = previous?.pagesLeft ?? MAX_PAGES
  // Both Etsy endpoints of each interval are inclusive Unix seconds.
  for (let min = previous ? previous.end + 1 : start; min <= end; min += 16 * DAY) {
    const max = Math.min(end, min + 16 * DAY - 1)
    let count: number | undefined
    let offset = 0
    do {
      if (!pagesLeft) throw new LedgerReview('The Etsy ledger has too many pages to verify automatically.')
      const page = pageSchema.safeParse(await api.getEntries(shopId, min, max, offset))
      if (!page.success) throw new LedgerReview('Etsy returned invalid ledger entries or a currency other than GBP.')
      const { results } = page.data
      count ??= page.data.count
      if (count - offset > pagesLeft * ETSY_LEDGER_PAGE_SIZE) {
        throw new LedgerReview('The Etsy ledger has too many pages to verify automatically.')
      }
      pagesLeft--
      const expected = Math.min(count - offset, ETSY_LEDGER_PAGE_SIZE)
      // Etsy can post a charge while we page through the period. Discard this
      // snapshot and let the queue retry it from scratch with bounded backoff.
      if (page.data.count !== count || results.length < expected) {
        throw new Error('The Etsy ledger changed or a page is incomplete.')
      }
      if (results.length > expected) throw new LedgerReview('The Etsy ledger contains more entries than expected.')
      for (const row of results) {
        if (row.created_timestamp < min || row.created_timestamp > max || rows.has(row.entry_id)) {
          throw new LedgerReview('The Etsy ledger contains duplicate entries or inconsistent dates.')
        }
        rows.set(row.entry_id, row)
      }
      offset += results.length
    } while (offset < count)
  }
  // Validate the entire sequence, including the join with a closed prefix.
  const sequences = new Set<number>()
  let first = Infinity
  let last = -Infinity
  let ledgerId: number | undefined
  for (const row of rows.values()) {
    ledgerId ??= row.ledger_id
    if ((row.ledger_id !== undefined && row.ledger_id !== ledgerId) || sequences.has(row.sequence_number)) {
      throw new LedgerReview('The Etsy ledger contains duplicate sequences or inconsistent accounts.')
    }
    sequences.add(row.sequence_number)
    first = Math.min(first, row.sequence_number)
    last = Math.max(last, row.sequence_number)
  }
  if (rows.size && last - first !== rows.size - 1) {
    throw new LedgerReview('There is a gap in the Etsy ledger sequence.')
  }
  return { rows, end, pagesLeft }
}

/** Share a snapshot only when both inclusive bounds and the shop match. */
export function createSnapshotReader(api: EtsyLedgerApi) {
  const snapshots = new Map<string, Promise<Snapshot>>()
  return async (shopId: string, period: ReturnType<typeof ledgerPeriod>, end = period.end) => {
    const key = `${shopId}:${period.start}:${end}`
    let snapshot = snapshots.get(key)
    if (!snapshot) {
      const prefix = period.closed && end > period.end
        ? snapshots.get(`${shopId}:${period.start}:${period.end}`) : undefined
      snapshot = readEntries(api, shopId, period.start, end, prefix).catch(error => {
        snapshots.delete(key)
        throw error
      })
      snapshots.set(key, snapshot)
    }
    return (await snapshot).rows
  }
}
