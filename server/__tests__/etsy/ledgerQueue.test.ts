import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { retryLedgerSale, startLedgerQueue, stopLedgerQueue, wakeLedgerQueue } from '../../lib/etsy/fees/ledgerQueue'
import { getEtsyClient } from '../../lib/etsy/factory'
import { rescheduleLedgerSale } from '../../lib/etsy/fees/ledgerReconciliation'

type Job = { id: string; etsyLedgerNextCheckAt: Date }

const { next, processSale, reader, factory } = vi.hoisted(() => ({
  next: vi.fn<(take: number, deferred: string[]) => Promise<Job[]>>(),
  processSale: vi.fn<(job: Job, read: unknown) => Promise<void>>(),
  reader: vi.fn(),
  factory: vi.fn(),
}))

vi.mock('../../lib/etsy/factory', () => ({ getEtsyClient: vi.fn() }))
vi.mock('../../lib/etsy/fees/ledgerEvidence', () => ({ createLedgerReader: factory }))
vi.mock('../../lib/etsy/fees/ledgerReconciliation', () => ({
  nextLedgerSales: next, reconcileLedgerSale: processSale, rescheduleLedgerSale: vi.fn(),
}))

const jobs = new Map<string, Job>()
function enqueue(id: string, delay = 0) {
  jobs.set(id, { id, etsyLedgerNextCheckAt: new Date(Date.now() + delay) })
}

function gate() {
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  return { wait, release }
}

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2027-01-01T00:00:00Z'))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  jobs.clear()
  vi.mocked(getEtsyClient).mockReturnValue({ ledger: {} } as ReturnType<typeof getEtsyClient>)
  factory.mockReturnValue(reader)
  next.mockImplementation(async (take, deferred) => [...jobs.values()]
    .filter(job => !deferred.includes(job.id))
    .sort((a, b) => a.etsyLedgerNextCheckAt.getTime() - b.etsyLedgerNextCheckAt.getTime())
    .slice(0, take))
  processSale.mockImplementation(async job => { jobs.delete(job.id) })
})

afterEach(async () => {
  await stopLedgerQueue()
  vi.restoreAllMocks()
  vi.resetAllMocks()
  vi.useRealTimers()
})

describe('durable Etsy ledger scheduling', () => {
  it('leaves queued real-shop work alone when running with a mock or unsupported client', async () => {
    vi.mocked(getEtsyClient).mockReturnValue({} as ReturnType<typeof getEtsyClient>)
    enqueue('real-sale')
    startLedgerQueue()
    wakeLedgerQueue()
    await tick(60_000)
    expect(await retryLedgerSale('real-sale')).toBe(false)
    expect(next).not.toHaveBeenCalled()
    expect(rescheduleLedgerSale).not.toHaveBeenCalled()
    expect(jobs.has('real-sale')).toBe(true)
  })

  it('stays dormant until started, coalesces wakes and sleeps without polling an empty store', async () => {
    wakeLedgerQueue()
    await tick(1000)
    expect(next).not.toHaveBeenCalled()
    startLedgerQueue()
    startLedgerQueue()
    wakeLedgerQueue()
    wakeLedgerQueue()
    expect(next).not.toHaveBeenCalled()
    await tick(86_400_000)
    expect(next).toHaveBeenCalledTimes(1)
    expect(factory).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
    enqueue('new')
    wakeLedgerQueue()
    expect(processSale).not.toHaveBeenCalled()
    await tick(10)
    expect(processSale).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('preempts a sleeping month timer and resumes persisted work after a restart', async () => {
    const month = 31 * 86_400_000
    enqueue('month', month)
    startLedgerQueue()
    await tick()
    enqueue('fresh', 120_000)
    wakeLedgerQueue()
    await tick(119_999)
    expect(processSale).not.toHaveBeenCalled()
    await tick(1)
    expect(processSale.mock.calls[0][0].id).toBe('fresh')
    await tick(10)
    await stopLedgerQueue()
    wakeLedgerQueue()
    expect(vi.getTimerCount()).toBe(0)
    startLedgerQueue()
    await tick()
    const reads = next.mock.calls.length
    await tick(month - 120_011)
    expect(next).toHaveBeenCalledTimes(reads)
    await tick(1)
    expect(processSale.mock.calls.map(([sale]) => sale.id)).toEqual(['fresh', 'month'])
  })

  it('retains a wake during an outstanding empty lookup', async () => {
    const lookup = gate()
    next.mockImplementationOnce(async () => { await lookup.wait; return [] })
    startLedgerQueue()
    await tick()
    enqueue('committed')
    wakeLedgerQueue()
    wakeLedgerQueue()
    await tick(10)
    expect(next).toHaveBeenCalledTimes(1)
    lookup.release()
    await tick(10)
    expect(processSale).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not overlap readers, shares one reader per bounded batch and yields before draining the next', async () => {
    const first = gate()
    processSale.mockImplementationOnce(async sale => {
      await first.wait
      jobs.delete(sale.id)
    })
    for (let index = 0; index < 12; index++) enqueue(String(index))
    startLedgerQueue()
    await tick()
    enqueue('late')
    wakeLedgerQueue()
    await tick(2000)
    expect(processSale).toHaveBeenCalledTimes(1)
    first.release()
    await tick(10)
    expect(next.mock.calls[0][0]).toBe(10)
    expect(factory).toHaveBeenCalledTimes(2)
    expect(processSale).toHaveBeenCalledTimes(13)
    expect(processSale.mock.calls.every(([, read]) => read === reader)).toBe(true)
    expect(jobs.size).toBe(0)
  })

  it('lets other orders pass a failed write and retries it after a cooldown', async () => {
    enqueue('failed')
    for (let index = 0; index < 10; index++) enqueue(String(index))
    processSale.mockRejectedValueOnce(new Error('private database diagnostics'))
    startLedgerQueue()
    await tick(59_999)
    expect([...jobs.keys()]).toEqual(['failed'])
    expect(processSale).toHaveBeenCalledTimes(11)
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain('private')
    await tick(1)
    expect(jobs.size).toBe(0)
  })

  it('rearms after a failed lookup without spinning or losing a new wake', async () => {
    next.mockRejectedValueOnce(new Error('unavailable'))
    startLedgerQueue()
    await tick(59_999)
    expect(next).toHaveBeenCalledTimes(1)
    await tick(1)
    expect(next).toHaveBeenCalledTimes(2)
    next.mockRejectedValueOnce(new Error('unavailable'))
    wakeLedgerQueue()
    await tick()
    enqueue('new')
    wakeLedgerQueue()
    await tick(10)
    expect(processSale).toHaveBeenCalledTimes(1)
  })

  it('drains only the active sale on shutdown and cannot restart via a wake', async () => {
    const first = gate()
    processSale.mockImplementationOnce(async sale => {
      await first.wait
      jobs.delete(sale.id)
    })
    enqueue('active')
    enqueue('later')
    startLedgerQueue()
    await tick()
    wakeLedgerQueue()
    const stopped = vi.fn()
    const drain = stopLedgerQueue().then(stopped)
    wakeLedgerQueue()
    await tick(100)
    expect(stopped).not.toHaveBeenCalled()
    first.release()
    await drain
    wakeLedgerQueue()
    await tick(100)
    expect([...jobs.keys()]).toEqual(['later'])
    expect(vi.getTimerCount()).toBe(0)
  })
})
