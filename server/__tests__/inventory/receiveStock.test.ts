import { createServer, type Server } from 'node:http'
import express from 'express'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  inventoryAddReceiptBodySchema,
  inventoryAddReceiptResponseSchema,
  receiptUnitCost,
} from '#contracts/routes/inventory'

const db = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  stockReceiptImport: { createMany: vi.fn(), findUniqueOrThrow: vi.fn() },
  inventoryLot: { createMany: vi.fn(), create: vi.fn() },
  productCost: { findMany: vi.fn(), updateMany: vi.fn(), createMany: vi.fn() },
}))
const transaction = vi.hoisted(() => vi.fn())
vi.mock('../../lib/prisma', () => ({ prisma: { $transaction: transaction } }))
import inventoryRouter from '../../features/inventory/router'

const requestId = 'da75ce51-aade-48ab-b432-eac23113db93'
const tea = 'c123456789abcd'
const honey = 'c123456789abce'
const expiry = '2027-09-30T23:59:59.999Z'
const items = [
  { productId: tea, quantity: 3, totalPence: 299 },
  { productId: honey, quantity: 1.25, totalPence: 150, expiresAt: expiry },
  { productId: tea, quantity: 2, totalPence: 200 },
]

describe('reviewed receipt amounts', () => {
  it.each([
    [299, 3, 0.9967], [150, 1.25, 1.2], [1, 200, 0.0001], [0, 5, 0],
    [10, 0.001, 100], [1, 0.3, 0.0333], [100, 1.001, 0.999],
  ])('converts %i pence for %f to a lot cost of %f', (pence, quantity, cost) => {
    expect(receiptUnitCost(pence, quantity)).toBe(cost)
  })

  it.each([
    { quantity: 0 }, { quantity: -1 }, { quantity: 0.0001 }, { quantity: 10_000_000 },
    { totalPence: 9.2 }, { totalPence: -1 }, { totalPence: 10_000_000_000 },
    { quantity: 0.001, totalPence: 100_000 }, { quantity: 201, totalPence: 1 },
    { expiresAt: '2027-02-30' }, { productId: '' }, { unitCost: 2 }, { text: 'unreviewed' },
  ])('rejects invalid or unrepresentable data %j', change => {
    const payload = { requestId, items: [{ ...items[0], ...change }] }
    expect(inventoryAddReceiptBodySchema.safeParse(payload).success).toBe(false)
  })
})

describe('receiving stock in one transaction', () => {
  let server: Server
  let url: string
  beforeAll(async () => {
    const app = express()
    app.use(express.json(), inventoryRouter)
    server = createServer(app)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Test server did not start')
    url = 'http://127.0.0.1:' + address.port
  })
  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  beforeEach(() => {
    vi.resetAllMocks()
    transaction.mockImplementation(callback => callback(db))
    db.stockReceiptImport.createMany.mockResolvedValue({ count: 1 })
    db.$queryRaw.mockResolvedValue([{ id: tea }, { id: honey }])
    db.inventoryLot.createMany.mockResolvedValue({ count: 3 })
    db.productCost.findMany.mockResolvedValue([
      { productId: tea, unitCost: '1.80' }, { productId: honey, unitCost: '1.2000' },
    ])
  })

  function post(body: unknown, path = '/receipts') {
    return fetch(url + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
  }

  it('stores each final price separately and updates only changed current costs', async () => {
    const response = await post({ requestId, items })
    expect(response.status).toBe(201)
    expect(inventoryAddReceiptResponseSchema.parse(await response.json())).toEqual({ added: 3, alreadyImported: false })
    expect(transaction).toHaveBeenCalledTimes(1)
    expect(db.inventoryLot.createMany).toHaveBeenCalledExactlyOnceWith({ data: [
      { productId: tea, quantity: 3, remaining: 3, unitCost: 0.9967, expiresAt: null },
      { productId: honey, quantity: 1.25, remaining: 1.25, unitCost: 1.2, expiresAt: new Date(expiry) },
      { productId: tea, quantity: 2, remaining: 2, unitCost: 1, expiresAt: null },
    ] })
    const time = db.productCost.updateMany.mock.calls[0][0].data.effectiveTo
    expect(db.productCost.updateMany).toHaveBeenCalledWith({
      where: { productId: { in: [tea] }, effectiveTo: null }, data: { effectiveTo: time },
    })
    expect(db.productCost.createMany).toHaveBeenCalledWith({
      data: [{ productId: tea, unitCost: 1, effectiveFrom: time }],
    })
  })

  it('recognises a replay and refuses a changed draft without writing additional stock or costs', async () => {
    await post({ requestId, items })
    const saved = db.stockReceiptImport.createMany.mock.calls[0][0].data[0]
    expect(saved).toEqual({ requestId, itemsHash: expect.any(String) })
    db.stockReceiptImport.createMany.mockResolvedValue({ count: 0 })
    db.stockReceiptImport.findUniqueOrThrow.mockResolvedValue(saved)
    const retry = await post({ items, requestId })
    expect(retry.status).toBe(200)
    expect(await retry.json()).toEqual({ added: 3, alreadyImported: true })
    const conflict = await post({ requestId, items: items.slice(1) })
    expect(conflict.status).toBe(409)
    expect(db.inventoryLot.createMany).toHaveBeenCalledTimes(1)
    expect(db.productCost.createMany).toHaveBeenCalledTimes(1)
  })

  it('refuses an unavailable product before saving any of the lines', async () => {
    db.$queryRaw.mockResolvedValue([{ id: tea }])
    const result = await post({ requestId, items })
    expect(result.status).toBe(400)
    expect(await result.json()).toEqual({ error: expect.stringContaining('line 2') })
    await expect(transaction.mock.results[0].value).rejects.toThrow('line 2')
    expect(db.inventoryLot.createMany).not.toHaveBeenCalled()
    expect(db.productCost.createMany).not.toHaveBeenCalled()
  })

  it('rejects the entire transaction if the lot write fails and explains safe retry', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      db.inventoryLot.createMany.mockRejectedValue(new Error('save failed'))
      const response = await post({ requestId, items })
      expect(response.status).toBe(500)
      expect((await response.json()).error).toContain('Retry this draft')
      await expect(transaction.mock.results[0].value).rejects.toThrow('save failed')
    } finally {
      log.mockRestore()
    }
  })

  it('validates the draft, bounds the batch and rejects unreviewed data before opening a transaction', async () => {
    for (const body of [
      { items }, { items, requestId: 'bad' }, { requestId, items: [] },
      { requestId, items: Array(101).fill(items[0]) }, { requestId, items, photo: 'attachment' },
      { requestId, items: [items[0], { ...items[1], quantity: 0 }] },
    ]) {
      expect((await post(body)).status).toBe(400)
    }
    expect(transaction).not.toHaveBeenCalled()
  })

  it('still adds a barcode lot at the stored precision without duplicating the current cost', async () => {
    db.$queryRaw.mockResolvedValue([{ id: tea }])
    db.inventoryLot.create.mockResolvedValue({ productId: tea, unitCost: '1.8000', id: 'lot' })
    const response = await post({ productId: tea, quantity: 3, unitCost: 1.80001 }, '/lots')
    expect(response.status).toBe(201)
    expect((await response.json()).id).toBe('lot')
    expect(db.productCost.createMany).not.toHaveBeenCalled()
    expect(db.stockReceiptImport.createMany).not.toHaveBeenCalled()
  })
})
