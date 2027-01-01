import { describe, expect, it, vi } from 'vitest'
import { createSnapshotReader, ledgerPeriod, LedgerReview } from '../../lib/etsy/fees/ledgerReader'
import type { EtsyLedgerApi } from '../../lib/etsy/types'

const day = 86_400
const now = new Date('2027-01-01T00:00:00Z')
const period = ledgerPeriod(new Date('2026-10-01T00:00:00Z'), now)
const second = (date: string) => Date.parse(date) / 1000
const empty = { count: 0, results: [] }
function entry(i: number, created_timestamp = period.start) {
  return {
    entry_id: 500 + i, ledger_id: 1, sequence_number: 200 + i, created_timestamp,
    ledger_type: 'listing', reference_type: 'listing', reference_id: '100',
    currency: 'GBP', amount: -1,
  }
}
function page(count: number, offset = 0) {
  return { count, results: Array.from({ length: Math.min(100, count - offset) }, (_, i) => entry(offset + i)) }
}
function setup() {
  const api = { getReceipt: vi.fn(), getPayments: vi.fn(), getEntries: vi.fn<EtsyLedgerApi['getEntries']>().mockResolvedValue(empty) }
  return { getEntries: api.getEntries, read: createSnapshotReader(api), api }
}

describe('Etsy ledger snapshots', () => {
  it('uses London midnight, including the autumn clock change, and covers every second through grace', async () => {
    const { getEntries, read } = setup()
    const start = second('2026-09-30T23:00:00Z')
    const end = second('2026-11-02T00:00:00Z')
    expect(ledgerPeriod(new Date('2026-09-30T23:00:00Z'), now)).toEqual(period)
    expect(period).toMatchObject({ start, end, closed: true })
    getEntries.mockImplementation(async (_shop, min, max) => {
      const i = (min - start) / (16 * day) * 2
      return { count: 2, results: [entry(i + 1, max), entry(i, min)] }
    })
    expect((await read('1', period)).size).toBe(6)
    expect(getEntries.mock.calls).toEqual([
      ['1', start, start + 16 * day - 1, 0],
      ['1', start + 16 * day, start + 32 * day - 1, 0],
      ['1', start + 32 * day, end, 0],
    ])
  })

  it('handles spring, year rollover and a partial final second', () => {
    expect(ledgerPeriod(new Date('2026-03-05Z'), now)).toMatchObject({
      start: second('2026-03-01Z'), end: second('2026-04-01T23:00Z'), closed: true,
    })
    expect(ledgerPeriod(new Date('2026-12-31Z'), new Date('2027-01-01T23:59:59.999Z'))).toEqual({
      start: second('2026-12-01Z'), end: second('2027-01-01T23:59:59Z'), closed: false,
      recheckAt: new Date('2027-01-02Z'),
    })
  })

  it.each([100, 101])('reads exactly the announced %i entries without an extra request', async count => {
    const { getEntries, read } = setup()
    getEntries.mockImplementation(async (_shop, min, _max, offset) => min === period.start ? page(count, offset) : empty)
    expect((await read('1', period)).size).toBe(count)
    expect(getEntries.mock.calls.map(args => args[3])).toEqual(count === 100 ? [0, 0, 0] : [0, 100, 0, 0])
  })

  it('coalesces concurrent and later calls only in the same shop, month and batch', async () => {
    const { getEntries, read, api } = setup()
    await Promise.all([read('1', period), read('1', period)])
    await read('1', period)
    expect(getEntries).toHaveBeenCalledTimes(3)
    await read('2', period)
    expect(getEntries).toHaveBeenCalledTimes(6)
    await read('1', ledgerPeriod(new Date('2026-02-01Z'), now))
    expect(getEntries).toHaveBeenCalledTimes(8)
    await createSnapshotReader(api)('1', period)
    expect(getEntries).toHaveBeenCalledTimes(11)
  })

  it('separates different cutoffs even when both snapshots are closed', async () => {
    const { getEntries, read } = setup()
    const later = ledgerPeriod(new Date('2026-10-31Z'), now, second('2026-11-03T08:00Z'))
    getEntries.mockImplementation(async (_shop, _min, max) =>
      max === later.end ? { count: 1, results: [entry(0, max)] } : empty)
    expect((await read('1', period)).size).toBe(0)
    expect((await read('1', later)).size).toBe(1)
    expect((await read('1', period)).size).toBe(0)
    expect(getEntries.mock.calls.filter(call => call[2] === later.end)).toHaveLength(1)
  })

  it('extends only after the inclusive cutoff, checking sequences across the join', async () => {
    const { getEntries, read } = setup()
    getEntries.mockResolvedValueOnce(page(1))
    const prefix = await read('1', period)
    const end = period.end + day
    getEntries.mockResolvedValueOnce({ count: 1, results: [entry(2, end)] })
    await expect(read('1', period, end)).rejects.toThrow(/gap/)
    getEntries.mockResolvedValueOnce({ count: 1, results: [entry(1, end)] })
    const extended = await read('1', period, end)
    expect(await read('1', period, end)).toBe(extended)
    expect(extended.size).toBe(2)
    expect(prefix.size).toBe(1)
    expect(getEntries.mock.calls.slice(3)).toEqual([
      ['1', period.end + 1, end, 0], ['1', period.end + 1, end, 0],
    ])
  })

  it('refuses unbounded ranges and advertised counts without iterating them', async () => {
    const { getEntries, read } = setup()
    await expect(read('1', { ...period, end: period.start + 365 * day })).rejects.toThrow(LedgerReview)
    expect(getEntries).not.toHaveBeenCalled()
    getEntries.mockResolvedValueOnce(page(1_000_000))
    await expect(read('1', period)).rejects.toThrow(/too many pages/)
    expect(getEntries).toHaveBeenCalledTimes(1)
  })

  it.each([
    empty, { count: 101, results: [] }, { count: 102, results: [entry(100), entry(101)] },
  ])('discards a changing or short page and starts the next attempt from zero %#', async changed => {
    const { getEntries, read } = setup()
    getEntries.mockResolvedValueOnce(page(101)).mockResolvedValueOnce(changed)
    await expect(read('1', period)).rejects.not.toBeInstanceOf(LedgerReview)
    getEntries.mockResolvedValueOnce(page(101)).mockResolvedValueOnce(page(101, 100))
    expect((await read('1', period)).size).toBe(101)
    expect(getEntries.mock.calls.slice(0, 4).map(call => call[3])).toEqual([0, 100, 0, 100])
  })

  it.each([
    { count: 101, results: [entry(101)] }, { count: 101, results: [entry(0)] },
    { count: 101, results: [{ ...entry(100), entry_id: 500 }] },
    { count: 101, results: [{ ...entry(100), sequence_number: 200 }] },
    { count: 101, results: [{ ...entry(100), ledger_id: 2 }] },
    { count: 101, results: [entry(100, period.start + 16 * day)] },
    { count: 101, results: [{ ...entry(100), entry_id: Number.MAX_SAFE_INTEGER + 1 }] },
    { count: 101, results: [{ ...entry(100), sequence_number: 1.5 }] },
    { count: 101, results: [entry(100), entry(101)] },
  ])('requires review for malformed or contradictory entries %#', async badPage => {
    const { getEntries, read } = setup()
    getEntries.mockResolvedValueOnce(page(101)).mockResolvedValueOnce(badPage)
    await expect(read('1', period)).rejects.toThrow(LedgerReview)
  })

  it.each([0, 2])('detects repeated or gapped sequences across adjacent windows (%i)', async i => {
    const { getEntries, read } = setup()
    getEntries.mockResolvedValueOnce(page(1)).mockResolvedValueOnce({
      count: 1, results: [entry(i, period.start + 16 * day)],
    })
    await expect(read('1', period)).rejects.toThrow(LedgerReview)
  })

  it('restarts at zero after failure on the second page', async () => {
    const { getEntries, read } = setup()
    getEntries.mockResolvedValueOnce(page(101)).mockRejectedValueOnce(new Error('timeout'))
    await expect(read('1', period)).rejects.toThrow('timeout')
    getEntries.mockResolvedValueOnce(page(1))
    expect((await read('1', period)).size).toBe(1)
    expect(getEntries.mock.calls.slice(0, 3).map(args => args[3])).toEqual([0, 100, 0])
  })
})
