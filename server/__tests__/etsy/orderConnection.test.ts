import express from 'express'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { EtsyApiError } from '../../lib/etsy/types'
import syncRouter from '../../features/etsy/syncRouter'

const { getReceipts, transaction, findMany } = vi.hoisted(() => ({
  getReceipts: vi.fn(), transaction: vi.fn(), findMany: vi.fn(),
}))
vi.mock('../../lib/etsyClient', () => ({ etsyClient: { getReceipts } }))
vi.mock('../../lib/prisma', () => ({
  prisma: { sale: { findFirst: vi.fn(async () => null), findMany }, $transaction: transaction },
}))
vi.mock('../../lib/etsy/fees/ledgerQueue', () => ({ wakeLedgerQueue: vi.fn() }))
vi.mock('../../lib/etsy/debugLogger', () => ({
  startLogSession: vi.fn(), endLogSession: vi.fn(), logWorkflow: vi.fn(),
}))

describe('Etsy order connection errors', () => {
  const app = express()
  app.use(express.json(), syncRouter)
  const server = createServer(app)
  let base: string
  beforeAll(async () => {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Test router unavailable')
    base = `http://127.0.0.1:${address.port}/orders`
  })
  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    return () => vi.restoreAllMocks()
  })

  const order = { receiptId: 42, postageCost: 0 }
  it.each([
    { path: 'pending', body: undefined, status: 401 },
    { path: 'pending', body: undefined, status: 409 },
    { path: 'import', body: order, status: 401 },
    { path: 'import-bulk', body: { orders: [order] }, status: 401 },
  ])('signals reconnect before writes for $path on Etsy $status', async ({ path, body, status }) => {
    getReceipts.mockRejectedValueOnce(new EtsyApiError(status, 'private', undefined, { token: 'private' }))
    const response = await fetch(`${base}/${path}`, body && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      code: 'etsy_reconnect_required', error: 'Reconnect this Etsy shop to load orders.',
      ...(path === 'import' && { receiptId: 42 }),
    })
    expect(findMany).not.toHaveBeenCalled()
    expect(transaction).not.toHaveBeenCalled()
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('private')
  })

  it.each([new Error('offline'), new EtsyApiError(400, 'bad request'), { status: 401 }])(
    'keeps other failures distinct from a successful empty read (case %#)', async failure => {
      getReceipts.mockRejectedValueOnce(failure).mockResolvedValueOnce({ receipts: [], shopId: '123' })
      const failed = await fetch(`${base}/pending`)
      expect(failed.status).toBe(500)
      expect(await failed.json()).toEqual({ error: 'Failed to fetch pending orders' })
      const recovered = await fetch(`${base}/pending`)
      expect(recovered.status).toBe(200)
      expect(await recovered.json()).toEqual({ orders: [] })
    }
  )
})
