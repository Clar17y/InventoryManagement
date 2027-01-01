import { Prisma, type Sale } from '@prisma/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { retryLedgerSale } from '../../lib/etsy/fees/ledgerQueue'
import { nextLedgerSales, reconcileLedgerSale } from '../../lib/etsy/fees/ledgerReconciliation'
import type { LedgerDecision, LedgerFees, LedgerReader } from '../../lib/etsy/fees/ledgerTypes'

const db = vi.hoisted(() => ({
  sale: { findFirst: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() },
  $transaction: vi.fn(),
}))
vi.mock('../../lib/prisma', () => ({ prisma: db }))
vi.mock('../../lib/etsy/factory', () => ({ getEtsyClient: () => ({ ledger: {} }) }))

const now = new Date('2027-01-12T12:00:00Z')
const monthEnd = new Date('2027-02-02T00:00:00Z')
const gbp = (n: number) => new Prisma.Decimal(n)
const fees: LedgerFees = {
  transactionFee: 220, postageTransactionFee: 26, regulatoryFee: 12, processingFee: 180,
  vatOnProcessingFee: 36, vatOnSellerFees: 52, offsiteAdsFee: 600, vatOnOffsiteAdsFee: 120,
}
const verified = { kind: 'verified', fees } as const
const pending = { kind: 'pending', reason: 'Waiting for a settled Etsy payment.' } as const
const reader = vi.fn<LedgerReader>()

function fixture(changes: Partial<Sale> = {}): Partial<Sale> {
  return {
    id: 'sale', updatedAt: now, saleDate: new Date('2027-01-07T12:00:00Z'),
    saleChannel: 'etsy', etsyOrderId: '123456789', etsyLedgerShopId: '12345678',
    etsyLedgerNextCheckAt: now, etsyLedgerAttempts: 0,
    etsyFeeReconciliationStatus: 'PENDING', etsyFeeReconciliationSource: null,
    etsyFeeReconciledAt: null, etsyStatementImportId: null, etsyManualResolutionNote: null,
    etsyPaymentGross: null, etsyPaymentNet: null, etsyPaymentFees: null,
    grossRevenue: gbp(40), postageCharged: gbp(4), etsyFees: gbp(4), listingFee: gbp(0.15),
    netRevenue: gbp(36), margin: gbp(22), totalCost: gbp(14), notes: 'private',
    transactionFee: gbp(2), postageTransactionFee: gbp(0), regulatoryFee: gbp(0),
    processingFee: gbp(1.85), vatOnProcessingFee: gbp(0), vatOnSellerFees: null,
    offsiteAdsFee: null, vatOnOffsiteAdsFee: null, offsiteAdsAttributed: null,
    ...changes,
  }
}

// A synthetic store evaluates the Prisma filters against the current row at
// write time, including when tests deliberately keep updatedAt unchanged.
let rows: Partial<Sale>[]
let sale: Partial<Sale>
const writes: Record<string, unknown>[] = []
type Fields = Record<string, any>
function matches(row: Fields, where: Fields): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (key === 'OR') return expected.some((condition: Fields) => matches(row, condition))
    if (expected && typeof expected === 'object') {
      if ('not' in expected) return row[key] !== expected.not
      if ('notIn' in expected) return !expected.notIn.includes(row[key])
      if ('startsWith' in expected) return row[key]?.startsWith(expected.startsWith)
    }
    return row[key] === expected
  })
}

function query({ where, select }: Fields) {
  return rows.filter(row => matches(row, where)).map(row =>
    Object.fromEntries(Object.entries(row).filter(([key]) => select[key])))
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(now)
  sale = fixture()
  rows = [sale]
  writes.length = 0
  reader.mockResolvedValue(verified)
  db.sale.findFirst.mockImplementation(async args => query(args)[0] ?? null)
  db.sale.findMany.mockImplementation(async args => query(args))
  db.sale.updateMany.mockImplementation(async ({ where, data }) => {
    const selected = rows.filter(row => matches(row, where))
    for (const row of selected) {
      writes.push(data)
      for (const [key, value] of Object.entries(data)) {
        const money = typeof value === 'number' && key !== 'etsyLedgerAttempts'
        Object.assign(row, { [key]: money ? gbp(value) : value })
      }
    }
    return { count: selected.length }
  })
  db.$transaction.mockImplementation(async work => work(db))
})

afterEach(() => {
  vi.resetAllMocks()
  vi.useRealTimers()
})

async function check(decision?: LedgerDecision) {
  if (decision) reader.mockResolvedValueOnce(decision)
  const [candidate] = await nextLedgerSales(10, [])
  expect(candidate).toBeDefined()
  await reconcileLedgerSale(candidate, reader)
}

function expectMetadataOnly() {
  const allowed = new Set([
    'etsyFeeReconciliationSource', 'etsyFeeReconciliationStatus', 'etsyLedgerNote',
    'etsyLedgerAttempts', 'etsyLedgerNextCheckAt',
  ])
  expect(writes.length).toBeGreaterThan(0)
  for (const data of writes) expect(Object.keys(data).filter(key => !allowed.has(key))).toEqual([])
}

describe('ledger accounting', () => {
  it('saves inclusive pence plus the existing listing allowance and replays without double counting', async () => {
    await check({ ...verified, recheckAt: monthEnd })
    expect(reader).toHaveBeenCalledWith({
      shopId: '12345678', receiptId: '123456789', saleDate: sale.saleDate, grossPence: 4000, postagePence: 400,
    }, now)
    expect(writes[0]).toEqual({
      transactionFee: 2.2, postageTransactionFee: 0.26, regulatoryFee: 0.12,
      processingFee: 1.8, vatOnProcessingFee: 0.36, vatOnSellerFees: 0.52,
      offsiteAdsFee: 6, vatOnOffsiteAdsFee: 1.2, offsiteAdsAttributed: true,
      etsyFees: 12.61, netRevenue: 27.39, margin: 13.39,
      etsyFeeReconciliationStatus: 'LEDGER_VERIFIED', etsyFeeReconciliationSource: 'ETSY_LEDGER',
      etsyFeeReconciledAt: now, etsyLedgerAttempts: 0, etsyLedgerNextCheckAt: monthEnd,
      etsyLedgerNote: expect.any(String),
    })
    vi.setSystemTime(monthEnd)
    await check()
    expect(writes[1]).toMatchObject({
      etsyFees: 12.61, netRevenue: 27.39, margin: 13.39, etsyLedgerNextCheckAt: null,
      etsyFeeReconciledAt: monthEnd, etsyLedgerNote: null,
    })
    expect(await nextLedgerSales(10, [])).toEqual([])
    expect(await retryLedgerSale('sale')).toBe(false)
  })

  it('allows zero ads on first verification and applies only the delta against the saved estimate', async () => {
    sale.etsyFees = gbp(10)
    await check({ ...verified, fees: { ...fees, offsiteAdsFee: 0, vatOnOffsiteAdsFee: 0 } })
    expect(writes[0]).toMatchObject({
      offsiteAdsAttributed: false, offsiteAdsFee: 0, vatOnOffsiteAdsFee: 0,
      etsyFees: 5.41, netRevenue: 40.59, margin: 26.59,
    })
  })

  it('protects previously verified charges through a failed month check and explicit retries', async () => {
    await check({ ...verified, recheckAt: monthEnd })
    vi.setSystemTime(monthEnd)
    writes.length = 0
    await check(pending)
    expect(await retryLedgerSale('sale')).toBe(true)
    const missing = { ...verified, fees: { ...fees, offsiteAdsFee: 0, vatOnOffsiteAdsFee: 0 } }
    await check(missing)
    expect(sale.etsyFeeReconciliationStatus).toBe('MANUAL_REVIEW')
    expect(sale.etsyLedgerNote).toContain('CSV')
    expect(sale.etsyFeeReconciledAt).toEqual(now)
    expect(await retryLedgerSale('sale')).toBe(true)
    await check(missing)
    expectMetadataOnly()
  })

  it.each([
    ['negative charge', { ...fees, regulatoryFee: -1 }, {}],
    ['fractional pence', { ...fees, regulatoryFee: 0.5 }, {}],
    ['component overflow', { ...fees, regulatoryFee: 10_000_000_000 }, {}],
    ['total overflow', { ...fees, transactionFee: 9_999_999_999 }, {}],
    ['net underflow', fees, { netRevenue: gbp(-99_999_999.99) }],
    ['margin overflow', fees, { margin: gbp(99_999_999.99), etsyFees: gbp(20) }],
  ] as const)('requires review for %s', async (_, values, changes) => {
    Object.assign(sale, changes)
    await check({ ...verified, fees: values })
    expect(sale.etsyFeeReconciliationStatus).toBe('MANUAL_REVIEW')
    expectMetadataOnly()
  })
})

describe('authority and race protection', () => {
  it.each([
    { saleChannel: 'direct' }, { etsyLedgerShopId: null }, { etsyLedgerNextCheckAt: null },
    { etsyStatementImportId: 'statement' }, { etsyManualResolutionNote: 'manual' },
    { etsyFeeReconciliationSource: 'ETSY_PAYMENT_API' }, { etsyPaymentFees: gbp(1) },
    { etsyFeeReconciliationSource: 'ETSY_STATEMENT' }, { etsyFeeReconciliationSource: 'MANUAL' },
    { etsyFeeReconciliationStatus: 'PAYMENT_SYNCED' }, { etsyFeeReconciliationStatus: 'MANUALLY_VERIFIED' },
    { etsyFeeReconciliationStatus: 'STATEMENT_VERIFIED' }, { etsyFeeReconciliationStatus: 'MANUAL_REVIEW' },
    { etsyFeeReconciliationStatus: 'LEDGER_VERIFIED' },
  ])('excludes unqueued or protected sales from automatic work and retry %o', async changes => {
    Object.assign(sale, changes)
    expect(await nextLedgerSales(10, [])).toEqual([])
    expect(await retryLedgerSale('sale')).toBe(false)
    expect(writes).toEqual([])
  })

  it.each([
    { id: 'other' }, { updatedAt: monthEnd }, { etsyLedgerNextCheckAt: monthEnd },
    { saleChannel: 'fair' }, { etsyOrderId: '987654321' }, { etsyLedgerShopId: '87654321' },
    { etsyManualResolutionNote: 'resolved' }, { etsyStatementImportId: 'statement' },
    { etsyFeeReconciliationSource: 'ETSY_PAYMENT_API' }, { etsyFeeReconciliationStatus: 'MANUALLY_VERIFIED' },
    { grossRevenue: gbp(41) }, { listingFee: gbp(0.25) },
  ])('rejects drift during the Etsy read even without a version change %o', async changes => {
    reader.mockImplementationOnce(async () => {
      expect(db.$transaction).not.toHaveBeenCalled()
      Object.assign(sale, changes)
      return verified
    })
    await check()
    expect(writes).toEqual([])
  })

  it('ignores a deleted sale and permits only one write from two identical snapshots', async () => {
    const [candidate] = await nextLedgerSales(10, [])
    rows = []
    await reconcileLedgerSale(candidate, reader)
    expect(writes).toEqual([])
    rows = [sale]
    await Promise.all([reconcileLedgerSale(candidate, reader), reconcileLedgerSale(candidate, reader)])
    expect(writes).toHaveLength(1)
  })

  it.each([
    { etsyOrderId: '123456789-2' }, { etsyOrderId: '123' }, { etsyOrderId: '012345678' },
    { etsyOrderId: '9007199254740992' }, { etsyLedgerShopId: '0' }, { etsyLedgerShopId: 'shop' },
  ])('reviews invalid identifiers locally %o', async changes => {
    Object.assign(sale, changes)
    expect(await retryLedgerSale('sale')).toBe(false)
    await check()
    expect(reader).not.toHaveBeenCalled()
    expect(sale.etsyFeeReconciliationStatus).toBe('MANUAL_REVIEW')
    expectMetadataOnly()
  })

  it.each(['before', 'during'])('protects a suffix group created %s the read', async when => {
    const sibling = fixture({ id: 'sibling', etsyOrderId: '123456789-1', etsyLedgerShopId: null })
    if (when === 'before') rows.push(sibling)
    else reader.mockImplementationOnce(async () => { rows.push(sibling); return verified })
    await check()
    expect(reader).toHaveBeenCalledTimes(when === 'before' ? 0 : 1)
    expect(sale.etsyFeeReconciliationStatus).toBe('MANUAL_REVIEW')
    expect(sibling.etsyFeeReconciliationStatus).toBe('PENDING')
    expectMetadataOnly()
  })
})

describe('retry transitions', () => {
  it('discards a delayed response after an explicit retry changes only the scheduled time', async () => {
    sale.etsyFeeReconciliationSource = 'ETSY_LEDGER'
    let finish!: (decision: LedgerDecision) => void
    const response = new Promise<LedgerDecision>(resolve => { finish = resolve })
    let reading!: () => void
    const started = new Promise<void>(resolve => { reading = resolve })
    reader.mockImplementationOnce(() => {
      reading()
      return response
    })
    const active = check()
    await started
    vi.advanceTimersByTime(10)
    expect(await retryLedgerSale('sale')).toBe(true)
    finish(verified)
    await active
    expect(sale.etsyLedgerNextCheckAt).toEqual(new Date(now.getTime() + 10))
    expect(writes).toHaveLength(1)
    expectMetadataOnly()
  })

  it('rejects an explicit retry when a statement wins the conditional write', async () => {
    db.sale.findFirst.mockImplementationOnce(async args => {
      const [candidate] = query(args)
      sale.etsyStatementImportId = 'statement'
      return candidate
    })
    expect(await retryLedgerSale('sale')).toBe(false)
    expect(writes).toEqual([])
  })

  it('persists only check metadata for a refund or a mismatched shop and retries one sale', async () => {
    const other = fixture({ id: 'other', etsyOrderId: '123456780' })
    rows.push(other)
    await check({ kind: 'review', reason: 'Check for refunds.' })
    expect(sale.etsyLedgerNote).toContain('refund')
    expect(sale.etsyLedgerNextCheckAt).toBeNull()
    expect(await retryLedgerSale('unknown')).toBe(false)
    expect(await retryLedgerSale('sale')).toBe(true)
    expect(sale).toMatchObject({ etsyFeeReconciliationStatus: 'PENDING', etsyLedgerAttempts: 0, etsyLedgerNextCheckAt: now })
    await check({ kind: 'review', reason: 'The connected shop does not match.' })
    expect(sale.etsyFeeReconciliationStatus).toBe('MANUAL_REVIEW')
    expect(other.etsyLedgerAttempts).toBe(0)
    expectMetadataOnly()
  })

  it('backs off transient failures for days, redacts errors and caps attempts without changing money', async () => {
    reader.mockRejectedValueOnce(new Error('private response'))
    await check()
    expect(sale.etsyLedgerNote).not.toContain('private')
    expect(sale.etsyLedgerNextCheckAt?.getTime()).toBe(now.getTime() + 300_000)
    for (let i = 0; i < 10 && sale.etsyLedgerNextCheckAt; i++) {
      expect(sale.etsyFeeReconciliationStatus).toBe('PENDING')
      expect(sale.etsyLedgerNextCheckAt.getTime()).toBeGreaterThan(Date.now())
      vi.setSystemTime(sale.etsyLedgerNextCheckAt)
      await check(pending)
    }
    expect(Date.now() - now.getTime()).toBeGreaterThan(3 * 86_400_000)
    expect(sale.etsyFeeReconciliationStatus).toBe('MANUAL_REVIEW')
    expect(sale.etsyLedgerNextCheckAt).toBeNull()
    expect(sale.etsyLedgerNote).toContain('CSV')
    expectMetadataOnly()
  })

  it.each([true, false])('gives a scheduled month-end check fresh retries after earlier outages (early charge %s)', async charged => {
    sale.etsyLedgerAttempts = 8
    await check(charged ? { ...verified, recheckAt: monthEnd } : { ...pending, retryAt: monthEnd })
    expect(sale.etsyLedgerAttempts).toBe(0)
    const saved = sale.etsyFees
    vi.setSystemTime(monthEnd)
    reader.mockRejectedValueOnce(new Error('timeout'))
    await check()
    expect(sale.etsyFeeReconciliationStatus).toBe('PENDING')
    expect(sale.etsyLedgerNextCheckAt).toEqual(new Date(monthEnd.getTime() + 5 * 60_000))
    expect(sale.etsyFees).toEqual(saved)
    expect(sale.etsyLedgerAttempts).toBe(1)
    vi.setSystemTime(sale.etsyLedgerNextCheckAt!)
    await check()
    expect(sale.etsyFeeReconciliationStatus).toBe('LEDGER_VERIFIED')
    expect(sale.etsyLedgerAttempts).toBe(0)
    expect(sale.etsyLedgerNextCheckAt).toBeNull()
  })

  it.each([false, true])('honours the month wait at the retry limit, crossing month close during read = %s', async crossesClose => {
    sale.etsyLedgerAttempts = 8
    reader.mockImplementationOnce(async () => {
      if (crossesClose) vi.setSystemTime(monthEnd)
      return { ...pending, retryAt: monthEnd }
    })
    await check()
    expect(sale).toMatchObject({
      etsyLedgerAttempts: 0, etsyFeeReconciliationStatus: 'PENDING', etsyLedgerNextCheckAt: monthEnd,
    })
    expectMetadataOnly()
    vi.setSystemTime(monthEnd)
    await check()
    expect(sale.etsyFeeReconciliationStatus).toBe('LEDGER_VERIFIED')
  })
})
