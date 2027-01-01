import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { etsyOrderFailureSchema, etsyOrdersBulkImportResultSchema } from '#contracts/domain/etsy'
import { importOrder, importOrdersBulk } from '../../lib/etsy/sync/orders'
import { SyncHttpError } from '../../lib/etsy/sync/errors'

const { db, getReceipts, getPayments, wake } = vi.hoisted(() => ({
  wake: vi.fn(),
  getReceipts: vi.fn(),
  getPayments: vi.fn(),
  db: {
    sale: { findFirst: vi.fn(), findMany: vi.fn() },
    hamper: { findFirst: vi.fn() },
    hamperVariant: { findFirst: vi.fn() },
    etsyFeeConfig: { findFirst: vi.fn() },
    packagingOverhead: { findMany: vi.fn() },
    componentCategory: { findUnique: vi.fn() },
    hamperVariantMapping: { findMany: vi.fn() },
    inventoryLot: { findMany: vi.fn() },
    $transaction: vi.fn(),
  },
}))

vi.mock('../../lib/prisma', () => ({ prisma: db }))
vi.mock('../../lib/etsy/fees/ledgerQueue', () => ({ wakeLedgerQueue: wake }))
vi.mock('../../lib/etsyClient', () => ({
  etsyClient: { getReceipts, getPaymentsForReceipt: getPayments },
}))
vi.mock('../../lib/etsy/debugLogger', () => ({
  logWorkflow: vi.fn(), startLogSession: vi.fn(), endLogSession: vi.fn(),
}))

const tx = {
  componentCategory: { findUnique: vi.fn() },
  hamperVariantMapping: { findMany: vi.fn() },
  inventoryLot: { findMany: vi.fn(), updateMany: vi.fn() },
  sale: { create: vi.fn() },
  $executeRaw: vi.fn(),
}

function item(listing: number, variant?: number, quantity = 1) {
  return {
    listing_id: listing, title: 'Box &amp; ' + listing, product_id: variant, quantity,
    price: { amount: 2000, divisor: 100 },
  }
}

function receipt(id: number, ...transactions: ReturnType<typeof item>[]) {
  return {
    receipt_id: id, name: 'Test', create_timestamp: 1000, transactions,
    subtotal: { amount: 2000, divisor: 100 }, total_shipping_cost: { amount: 0, divisor: 100 },
  }
}

function hamper(quantity: number, categories = ['Ribbon']) {
  return {
    id: 'box', name: 'Gift', hasVariants: true,
    requirements: categories.map(categoryId => ({
      categoryId, quantity, isOptional: false, category: { name: categoryId, pickRule: 'FIFO' },
    })),
  }
}

function product(id: string, remaining: number) {
  return {
    id, name: id, categoryId: 'Ribbon', isActive: true, unit: 'm',
    lots: remaining ? [{ id: id + '-lot', remaining, unitCost: 2, receivedAt: new Date(0) }] : [],
  }
}

function mappings(...products: ReturnType<typeof product>[]) {
  return products.map((product, index) => ({
    product, categoryId: 'Ribbon', category: { name: 'Ribbon' }, priority: index + 1,
  }))
}

function batch(...ids: number[]) {
  return ids.map(receiptId => ({ receiptId, postageCost: 1 }))
}

async function failedOrder(id: number, status = 400) {
  const failure = await importOrder(id, 1).catch(error => error)
  expect(failure).toBeInstanceOf(SyncHttpError)
  expect(failure).toMatchObject({ status, body: { receiptId: id } })
  return etsyOrderFailureSchema.parse(failure.body)
}

describe('Etsy order stock and failures', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.resetAllMocks()
    db.sale.findMany.mockResolvedValue([])
    db.etsyFeeConfig.findFirst.mockResolvedValue(null)
    db.packagingOverhead.findMany.mockResolvedValue([])
    db.hamper.findFirst.mockResolvedValue(hamper(1))
    db.hamperVariant.findFirst.mockImplementation(({ where }) => ({
      id: 'v' + where.etsyProductId, name: 'Style ' + where.etsyProductId, sellingPrice: 20,
    }))
    db.hamperVariantMapping.findMany.mockResolvedValue([])
    db.componentCategory.findUnique.mockResolvedValue({ name: 'Ribbon', products: [product('Blue', 1)] })
    db.$transaction.mockImplementation(callback => callback(tx))
    tx.componentCategory.findUnique.mockImplementation(db.componentCategory.findUnique)
    tx.hamperVariantMapping.findMany.mockImplementation(db.hamperVariantMapping.findMany)
    tx.inventoryLot.findMany.mockImplementation(db.inventoryLot.findMany)
    tx.inventoryLot.updateMany.mockResolvedValue({ count: 1 })
    tx.sale.create.mockImplementation(({ data }) => ({ ...data, id: 'ck12345678901234567890123' }))
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('shares contract-valid shortage and mapping details across single and mixed bulk receipts', async () => {
    getReceipts.mockResolvedValue({ shopId: '777', receipts: [
      receipt(1, item(10, 7), item(11, 7)),
      receipt(2, item(12), item(13)),
      receipt(3, item(14)),
    ] })
    db.hamper.findFirst.mockImplementation(({ where }) => {
      if (['12', '13'].includes(where.etsyListingId)) return null
      return where.etsyListingId === '14' ? hamper(1) : hamper(1, ['Ribbon', 'Card'])
    })
    const blue = product('Blue', 0)
    const grey = product('Grey', 0.25)
    const green = product('Green', 3)
    db.hamperVariantMapping.findMany.mockImplementation(({ where }) =>
      where.categoryId === 'Ribbon' ? mappings(blue, grey) : [])
    db.componentCategory.findUnique.mockImplementation(({ where }) => ({
      name: where.id, products: where.id === 'Ribbon' ? [blue, grey, green, product('Pink', 0)] : [],
    }))
    const stock = await failedOrder(1)
    expect(stock).toMatchObject({
      code: 'insufficient_stock', error: 'Insufficient stock to fulfill order',
      shortages: [
        {
          key: 'Ribbon-v7', variantName: 'Style 7', items: ['Box & 10', 'Box & 11'],
          need: 2, have: 0.25, missing: 1.75, isProductRestricted: true,
          eligibleProducts: [
            { productId: 'Blue', productName: 'Blue', unit: 'm', available: 0 },
            { productId: 'Grey', productName: 'Grey', unit: 'm', available: 0.25 },
          ],
          otherProducts: [{ productId: 'Green', productName: 'Green', available: 3, unit: 'm' }],
        },
        {
          key: 'Card-v7', isProductRestricted: false, eligibleProducts: [], otherProducts: [],
          need: 2, have: 0, missing: 2,
        },
      ],
    })
    expect(db.componentCategory.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      include: { products: expect.objectContaining({ where: { isActive: true } }) },
    }))
    const missing = await failedOrder(2)
    expect(missing).toMatchObject({
      code: 'missing_mappings', missingMappings: ['"Box & 12" (listing 12)', '"Box & 13" (listing 13)'],
    })
    expect(db.$transaction).not.toHaveBeenCalled()
    getReceipts.mockClear()
    db.sale.findMany.mockResolvedValue([{ etsyOrderId: '4' }])
    const result = etsyOrdersBulkImportResultSchema.parse(await importOrdersBulk(batch(1, 2, 3, 4, 5, 3)))
    expect(getReceipts).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({
      imported: 1, failed: 5, results: [
        {
          receiptId: 1, success: false, ...stock, error: 'Insufficient stock for Ribbon',
        },
        {
          receiptId: 2, success: false, ...missing,
          error: 'Items missing hamper mapping: "Box & 12" (listing 12), "Box & 13" (listing 13)',
        },
        { receiptId: 3, success: true, feeReconciliation: { status: 'PENDING' } },
        { receiptId: 4, code: 'already_imported' }, { receiptId: 5, code: 'receipt_not_found' },
        { receiptId: 3, code: 'already_imported' },
      ],
    })
    expect(tx.sale.create).toHaveBeenCalledTimes(1)
    expect(wake).toHaveBeenCalledOnce()
    expect(tx.sale.create.mock.calls[0][0].data.etsyLedgerShopId).toBe('777')
  })

  it('returns a specific code for absent and previously imported single orders', async () => {
    db.sale.findFirst.mockResolvedValueOnce({ id: 'old' })
    expect(await failedOrder(1)).toMatchObject({ code: 'already_imported' })
    expect(getReceipts).not.toHaveBeenCalled()
    getReceipts.mockResolvedValue({ receipts: [] })
    expect(await failedOrder(2, 404)).toMatchObject({ code: 'receipt_not_found' })
  })

  it.each([
    ['category', undefined], ['unmapped variant', 8], ['multiple choices', 9],
  ] as const)('protects the single choice against a %s pick in either receipt order', async (_, variant) => {
    const broad = item(10, variant)
    const specific = item(11, 7)
    getReceipts.mockResolvedValue({ receipts: [receipt(1, broad, specific), receipt(2, specific, broad)] })
    db.hamper.findFirst.mockResolvedValue(hamper(2))
    const breakfast = product('Breakfast', 2)
    const green = product('Green', 4)
    green.lots[0].receivedAt = new Date(100)
    green.lots[0].unitCost = 3
    db.componentCategory.findUnique.mockResolvedValue({ name: 'Ribbon', products: [breakfast, green] })
    db.hamperVariantMapping.findMany.mockImplementation(({ where }) => {
      if (where.variantId === 'v7') return mappings(breakfast)
      return where.variantId === 'v9' ? mappings(breakfast, green) : []
    })

    await importOrder(1, 1)
    expect((await importOrdersBulk(batch(2))).imported).toBe(1)
    const mapped = { variantId: 'v7', lineCost: 4, consumptions: { create: [{ lotId: 'Breakfast-lot', quantity: 2 }] } }
    const flexible = {
      variantId: variant ? 'v' + variant : null,
      lineCost: 6, consumptions: { create: [{ lotId: 'Green-lot', quantity: 2 }] },
    }
    expect(tx.sale.create.mock.calls[0][0].data.lines.create).toMatchObject([flexible, mapped])
    expect(tx.sale.create.mock.calls[1][0].data.lines.create).toMatchObject([mapped, flexible])
    expect(tx.inventoryLot.updateMany.mock.calls.map(([{ where, data }]) =>
      [where.id, data.remaining.decrement])).toEqual([
      ['Breakfast-lot', 2], ['Green-lot', 2], ['Breakfast-lot', 2], ['Green-lot', 2],
    ])
    expect(tx.hamperVariantMapping.findMany).toHaveBeenCalledTimes(variant ? 4 : 2)
    expect(tx.componentCategory.findUnique).toHaveBeenCalledTimes(variant === 9 ? 0 : 2)
  })

  it.each([false, true])('fills overlapping mapped choices in single and bulk imports (reverse %s)', async reverse => {
    const lines = [item(10, 7), item(11, 8)]
    if (reverse) lines.reverse()
    getReceipts.mockResolvedValue({ receipts: [receipt(1, ...lines), receipt(2, ...lines)] })
    db.hamper.findFirst.mockResolvedValue(hamper(2))
    const a = product('A', 2)
    const b = product('B', 2)
    const c = product('C', 1)
    b.lots[0].unitCost = 3
    c.lots[0].unitCost = 4
    db.hamperVariantMapping.findMany.mockImplementation(({ where }) =>
      where.variantId === 'v7' ? mappings(a, b) : mappings(a, c))

    await importOrder(1, 1)
    expect((await importOrdersBulk(batch(2))).imported).toBe(1)
    const expected = reverse ? [
      { variantId: 'v8', lineCost: 4, consumptions: { create: [{ lotId: 'A-lot', quantity: 2 }] } },
      { variantId: 'v7', lineCost: 6, consumptions: { create: [{ lotId: 'B-lot', quantity: 2 }] } },
    ] : [
      { variantId: 'v7', lineCost: 5, consumptions: { create: [
        { lotId: 'A-lot', quantity: 1 }, { lotId: 'B-lot', quantity: 1 },
      ] } },
      { variantId: 'v8', lineCost: 6, consumptions: { create: [
        { lotId: 'A-lot', quantity: 1 }, { lotId: 'C-lot', quantity: 1 },
      ] } },
    ]
    expect(tx.sale.create).toHaveBeenCalledTimes(2)
    for (const [args] of tx.sale.create.mock.calls) {
      expect(args.data.lines.create).toMatchObject(expected)
      expect(args.data.totalCost).toBe(reverse ? 10 : 11)
    }
    expect(tx.hamperVariantMapping.findMany).toHaveBeenCalledTimes(4)
    expect(db.hamperVariantMapping.findMany).toHaveBeenCalledTimes(8)
    expect(db.componentCategory.findUnique).not.toHaveBeenCalled()
  })

  it('rejects a newly insufficient alternative before writing any of the rearranged picks', async () => {
    getReceipts.mockResolvedValue({ receipts: [receipt(1, item(10, 7), item(11, 8))] })
    db.hamper.findFirst.mockResolvedValue(hamper(2))
    const a = product('A', 2)
    const c = product('C', 1)
    db.hamperVariantMapping.findMany.mockImplementation(({ where }) =>
      where.variantId === 'v7' ? mappings(a, product('B', 2)) : mappings(a, c))
    tx.hamperVariantMapping.findMany.mockImplementation(({ where }) =>
      where.variantId === 'v7' ? mappings(a, product('B', 0.999)) : mappings(a, c))

    expect(await failedOrder(1, 409)).toMatchObject({ code: 'stock_changed' })
    expect(tx.inventoryLot.updateMany).not.toHaveBeenCalled()
    expect(tx.sale.create).not.toHaveBeenCalled()
  })

  it('moves fractional picks through two holders in priority and FIFO order, keeping overrides pinned', async () => {
    getReceipts.mockResolvedValue({ receipts: [receipt(1,
      item(10, 7), item(11, 8, 2), item(12, 7), item(13, 9, 2), item(14),
    )] })
    db.hamper.findFirst.mockResolvedValue(hamper(0.501))
    const a = product('A', 1.503)
    const b = product('B', 1.002)
    const c = product('C', 0.5)
    c.lots[0].receivedAt = new Date(200)
    c.lots.unshift({ id: 'C-first', remaining: 0.201, unitCost: 3.1234, receivedAt: new Date(100) })
    const archived = { ...product('Old', 3), isActive: false }
    db.inventoryLot.findMany.mockResolvedValue([{ ...a.lots[0], product: a }])
    db.hamperVariantMapping.findMany.mockImplementation(({ where }) => {
      if (where.variantId === 'v7') return mappings(a, b)
      if (where.variantId === 'v8') return mappings(b, archived, c, product('Fallback', 1))
      return mappings(a, product('D', 0.25), product('E', 0.25))
    })

    // v9 needs 0.502 of A from v7, which needs B from v8, which can move to C.
    await importOrder(1, 1, false, { 'Ribbon-all': [{ lotId: 'A-lot', quantity: 0.501 }] })
    const data = tx.sale.create.mock.calls[0][0].data
    expect(data.lines.create).toMatchObject([
      { variantId: 'v7', consumptions: { create: [
        { lotId: 'A-lot', quantity: 0.5 }, { lotId: 'B-lot', quantity: 0.001 },
      ] } },
      { variantId: 'v8', consumptions: { create: [
        { lotId: 'B-lot', quantity: 0.5 }, { lotId: 'C-first', quantity: 0.201, unitCost: 3.1234 },
        { lotId: 'C-lot', quantity: 0.301 },
      ] } },
      { variantId: 'v7', consumptions: { create: [{ lotId: 'B-lot', quantity: 0.501 }] } },
      { variantId: 'v9', consumptions: { create: [
        { lotId: 'A-lot', quantity: 0.502 }, { lotId: 'D-lot', quantity: 0.25 }, { lotId: 'E-lot', quantity: 0.25 },
      ] } },
      { variantId: null, consumptions: { create: [{ lotId: 'A-lot', quantity: 0.501 }] } },
    ])
    expect(data.totalCost).toBeCloseTo(3.306 * 2 + 0.201 * 3.1234, 10)
    expect(tx.hamperVariantMapping.findMany).toHaveBeenCalledTimes(3)
    expect(tx.inventoryLot.findMany).toHaveBeenCalledTimes(1)
  })

  it('reserves a later explicit substitution before choosing automatic alternatives', async () => {
    getReceipts.mockResolvedValue({ receipts: [receipt(1, item(10, 7), item(11))] })
    const blue = product('Blue', 1)
    db.hamperVariantMapping.findMany.mockResolvedValue(mappings(blue, product('Grey', 1)))
    db.inventoryLot.findMany.mockResolvedValue([{ ...blue.lots[0], product: blue }])
    await importOrder(1, 1, false, { 'Ribbon-all': [{ lotId: 'Blue-lot', quantity: 1 }] })
    expect(tx.sale.create.mock.calls[0][0].data.lines.create).toMatchObject([
      { variantId: 'v7', consumptions: { create: [{ lotId: 'Grey-lot', quantity: 1 }] } },
      { variantId: null, consumptions: { create: [{ lotId: 'Blue-lot', quantity: 1 }] } },
    ])
  })

  it('reserves shared lots across keys and reports only the unreserved remainder', async () => {
    getReceipts.mockResolvedValue({ receipts: [receipt(1, item(10), item(11, 7))] })
    db.hamper.findFirst.mockResolvedValue(hamper(0.2))
    const blue = product('Blue', 0.301)
    db.componentCategory.findUnique.mockResolvedValue({ name: 'Ribbon', products: [blue] })
    db.hamperVariantMapping.findMany.mockResolvedValue(mappings(blue))
    const failure = await failedOrder(1)
    expect(failure.shortages).toMatchObject([{
      key: 'Ribbon-all', items: ['Box & 10'], isProductRestricted: false,
      need: 0.2, have: 0.101, missing: 0.099, reservedForOrder: 0.2,
      reservedLots: [{ lotId: 'Blue-lot', quantity: 0.2 }],
      eligibleProducts: [{ productId: 'Blue', available: 0.101 }], otherProducts: [],
    }])
    expect((await importOrdersBulk(batch(1))).results[0]).toMatchObject({
      ...failure, error: 'Insufficient stock for Ribbon',
    })
    expect(db.$transaction).not.toHaveBeenCalled()
  })

  it('only reserves fully covered automatic picks per category, even on a shared manual lot', async () => {
    getReceipts.mockResolvedValue({ receipts: [receipt(1,
      item(10, 7), item(11, 8), item(12, 9), item(13, 10), item(14, 11),
    )] })
    db.hamper.findFirst.mockImplementation(({ where }) =>
      hamper(0.201, where.etsyListingId === '10' ? ['Ribbon', 'Card'] : ['Ribbon']))
    const a = product('A', 0.703)
    const b = product('B', 0.101)
    db.inventoryLot.findMany.mockResolvedValue([{ ...a.lots[0], product: a }])
    db.hamperVariantMapping.findMany.mockImplementation(({ where }) => {
      if (where.categoryId === 'Card') return []
      return mappings(where.variantId === 'v11' ? b : a)
    })
    db.componentCategory.findUnique.mockImplementation(({ where }) => ({
      name: where.id, products: where.id === 'Card' ? [] : [a, b],
    }))
    const failure = await importOrder(1, 1, false, {
      'Ribbon-v10': [{ lotId: 'A-lot', quantity: 0.201 }],
    }).catch(error => error)
    const { shortages } = etsyOrderFailureSchema.parse(failure.body)
    const reservedLots = [{ lotId: 'A-lot', quantity: 0.402 }]
    expect(shortages).toMatchObject([
      { key: 'Ribbon-v9', have: 0.1, missing: 0.101, reservedForOrder: 0.603, reservedLots, otherProducts: [] },
      { key: 'Ribbon-v11', have: 0.101, missing: 0.1, reservedForOrder: 0, reservedLots, otherProducts: [] },
      { key: 'Card-v7', have: 0, missing: 0.201 },
    ])
    expect(shortages?.[2]).not.toHaveProperty('reservedLots')
    expect(db.$transaction).not.toHaveBeenCalled()
  })

  it('does not suggest a substitute reserved for a later line', async () => {
    getReceipts.mockResolvedValue({ receipts: [receipt(1, item(10, 7), item(11))] })
    db.hamperVariantMapping.findMany.mockResolvedValue(mappings(product('Grey', 0)))
    const failure = await failedOrder(1)
    expect(failure.shortages).toMatchObject([{
      key: 'Ribbon-v7', need: 1, have: 0, missing: 1,
      reservedLots: [{ lotId: 'Blue-lot', quantity: 1 }],
      eligibleProducts: [{ productId: 'Grey', available: 0 }], otherProducts: [],
    }])
    expect(db.componentCategory.findUnique).toHaveBeenCalledTimes(1)
  })

  it('reports all alternatives and reserved stock when competing mapped needs cannot both fit', async () => {
    getReceipts.mockResolvedValue({ receipts: [receipt(1, item(10, 8), item(11, 7))] })
    const blue = product('Blue', 1.1)
    const grey = product('Grey', 0.5)
    db.hamperVariantMapping.findMany.mockImplementation(({ where }) =>
      where.variantId === 'v7' ? mappings(blue) : mappings(blue, grey))
    db.componentCategory.findUnique.mockResolvedValue({
      name: 'Ribbon', products: [blue, grey, product('Pink', 1)],
    })
    expect((await failedOrder(1)).shortages).toMatchObject([{
      key: 'Ribbon-v8', need: 1, have: 0.6, missing: 0.4, reservedForOrder: 1,
      eligibleProducts: [{ productId: 'Blue', available: 0.1 }, { productId: 'Grey', available: 0.5 }],
      otherProducts: [{ productId: 'Pink', available: 1 }],
    }])
    expect(db.$transaction).not.toHaveBeenCalled()
  })

  it.each([false, true])('explains invalid mappings without widening eligibility (valid alternative %s)', async mixed => {
    getReceipts.mockResolvedValue({ receipts: [receipt(1, item(10, 7))] })
    const archived = { ...product('Old', 3), isActive: false }
    const moved = { ...product('Moved', 3), categoryId: 'Card' }
    const valid = mixed ? [product('Grey', 0.25)] : []
    db.hamperVariantMapping.findMany.mockResolvedValue(mappings(archived, moved, ...valid))
    db.componentCategory.findUnique.mockResolvedValue({
      name: 'Ribbon', products: [...valid, product('Blue', 1), product('Green', 2)],
    })
    const failure = await failedOrder(1)
    expect(failure).toMatchObject({
      code: 'insufficient_stock',
      shortages: [{
        key: 'Ribbon-v7', isProductRestricted: true, need: 1, have: mixed ? 0.25 : 0, missing: mixed ? 0.75 : 1,
        eligibleProducts: mixed ? [{ productId: 'Grey', available: 0.25 }] : [],
        unavailableProducts: [
          { productName: 'Old', reason: 'archived' },
          { productName: 'Moved', reason: 'different_category' },
        ],
        otherProducts: [{ productId: 'Blue', available: 1 }, { productId: 'Green', available: 2 }],
      }],
    })
    const bulk = etsyOrdersBulkImportResultSchema.parse(await importOrdersBulk(batch(1)))
    expect(bulk.results[0]).toMatchObject({ success: false, code: failure.code, shortages: failure.shortages })
    expect(db.$transaction).not.toHaveBeenCalled()
  })

  it('keeps the priority of valid alternatives when earlier mapped products are invalid', async () => {
    getReceipts.mockResolvedValue({ receipts: [receipt(1, item(10, 7))] })
    db.hamperVariantMapping.findMany.mockResolvedValue(mappings(
      { ...product('Old', 4), isActive: false }, product('Grey', 0.6),
      { ...product('Moved', 4), categoryId: 'Card' }, product('Blue', 3),
    ))
    await importOrder(1, 1)
    expect(tx.sale.create.mock.calls[0][0].data.lines.create[0].consumptions.create).toMatchObject([
      { lotId: 'Grey-lot', quantity: 0.6 }, { lotId: 'Blue-lot', quantity: 0.4 },
    ])
    expect(db.componentCategory.findUnique).not.toHaveBeenCalled()
  })

  it.each(['archived', 'moved', 'write'])('rejects a changed mapped product in the transaction (%s)', async change => {
    getReceipts.mockResolvedValue({ receipts: [receipt(1, item(10, 7))] })
    const blue = product('Blue', 1)
    db.hamperVariantMapping.findMany.mockResolvedValue(mappings(blue))
    if (change === 'write') tx.inventoryLot.updateMany.mockResolvedValue({ count: 0 })
    else tx.hamperVariantMapping.findMany.mockResolvedValue(mappings({
      ...blue, isActive: change !== 'archived', categoryId: change === 'moved' ? 'Card' : 'Ribbon',
    }))
    expect(await failedOrder(1, 409)).toMatchObject({ code: 'stock_changed' })
    expect(tx.inventoryLot.updateMany).toHaveBeenCalledTimes(change === 'write' ? 1 : 0)
    expect(tx.sale.create).not.toHaveBeenCalled()
  })

  it.each([false, true])('splits exact decimal picks between lines (override %s)', async override => {
    getReceipts.mockResolvedValue({ receipts: [receipt(1, item(10), item(11, undefined, 2))] })
    db.hamper.findFirst.mockResolvedValue(hamper(0.1))
    const blue = product('Blue', 0.3)
    db.componentCategory.findUnique.mockResolvedValue({ name: 'Ribbon', products: [blue] })
    db.inventoryLot.findMany.mockResolvedValue([{ ...blue.lots[0], product: blue }])
    await importOrder(1, 1, false, override ? {
      'Ribbon-all': [{ lotId: 'Blue-lot', quantity: 0.1 }, { lotId: 'Blue-lot', quantity: 0.2 }],
    } : undefined)
    expect(tx.inventoryLot.updateMany).toHaveBeenCalledTimes(1)
    expect(tx.inventoryLot.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { remaining: { decrement: 0.3 } },
    }))
    const data = tx.sale.create.mock.calls[0][0].data
    expect(data.totalCost).toBeCloseTo(0.6)
    expect(data.lines.create).toMatchObject([
      { lineCost: 0.2, consumptions: { create: [{ lotId: 'Blue-lot', quantity: 0.1, unitCost: 2 }] } },
      { lineCost: 0.4, consumptions: { create: [{ lotId: 'Blue-lot', quantity: 0.2, unitCost: 2 }] } },
    ])
  })

  it('rejects partial transaction allocations and continues with the next receipt', async () => {
    getReceipts.mockResolvedValue({ receipts: [receipt(1, item(10)), receipt(2, item(11))] })
    const depleted = { name: 'Ribbon', products: [product('Blue', 0.999)] }
    tx.componentCategory.findUnique.mockResolvedValueOnce(depleted).mockResolvedValueOnce(depleted)
    expect(await failedOrder(1, 409)).toMatchObject({ code: 'stock_changed', message: expect.stringContaining('Ribbon') })
    expect(tx.inventoryLot.updateMany).not.toHaveBeenCalled()
    expect(tx.sale.create).not.toHaveBeenCalled()
    const result = await importOrdersBulk(batch(1, 2))
    expect(result.results).toMatchObject([
      { receiptId: 1, success: false, code: 'stock_changed' },
      { receiptId: 2, success: true },
    ])
    expect(tx.inventoryLot.updateMany).toHaveBeenCalledTimes(1)
    expect(tx.sale.create).toHaveBeenCalledTimes(1)
  })

  it('aborts the whole transaction if the second conditional deduction loses a race', async () => {
    getReceipts.mockResolvedValue({ receipts: [receipt(1, item(10))] })
    db.componentCategory.findUnique.mockResolvedValue({
      name: 'Ribbon', products: [product('Blue', 0.7), product('Red', 0.3)],
    })
    tx.inventoryLot.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 })
    const result = await importOrdersBulk(batch(1))
    expect(result.results).toMatchObject([{ success: false, code: 'stock_changed' }])
    await expect(db.$transaction.mock.results[0].value).rejects.toBeInstanceOf(SyncHttpError)
    expect(tx.inventoryLot.updateMany).toHaveBeenCalledTimes(2)
    expect(tx.sale.create).not.toHaveBeenCalled()
    expect(wake).not.toHaveBeenCalled()
  })

  it.each([
    ['stale key', [1]], ['empty', []], ['short', [0.999]], ['excess', [0.5, 0.501]],
    ['precision', [0.5001, 0.4999]], ['archived', [1]], ['missing lot', [1]],
  ] as const)(
    'rejects an invalid substitution before the transaction (%s)', async (issue, quantities) => {
      getReceipts.mockResolvedValue({ receipts: [receipt(1, item(10))] })
      const blue = { ...product('Blue', 2), isActive: issue !== 'archived' }
      db.inventoryLot.findMany.mockResolvedValue(issue === 'missing lot' ? [] : [{ ...blue.lots[0], product: blue }])
      const picks = quantities.map(quantity => ({ lotId: 'Blue-lot', quantity }))
      await expect(importOrder(1, 1, false, {
        'Ribbon-all': picks, ...(issue === 'stale key' && { 'Ribbon-v7': picks }),
      })).rejects.toMatchObject({ status: 400, body: { code: 'invalid_substitution' } })
      expect(db.$transaction).not.toHaveBeenCalled()
    })

  it.each(['category', 'archived', 'remaining', 'write'])('rechecks substitution %s in the transaction', async change => {
    getReceipts.mockResolvedValue({ receipts: [receipt(1, item(10))] })
    const blue = product('Blue', 1)
    const lot = { ...blue.lots[0], product: blue }
    db.inventoryLot.findMany.mockResolvedValue([lot])
    if (change === 'category') tx.inventoryLot.findMany.mockResolvedValue([
      { ...lot, product: { ...blue, categoryId: 'Card' } },
    ])
    if (change === 'archived') tx.inventoryLot.findMany.mockResolvedValue([
      { ...lot, product: { ...blue, isActive: false } },
    ])
    if (change === 'remaining') tx.inventoryLot.findMany.mockResolvedValue([{ ...lot, remaining: 0.999 }])
    if (change === 'write') tx.inventoryLot.updateMany.mockResolvedValue({ count: 0 })
    await expect(importOrder(1, 1, false, {
      'Ribbon-all': [{ lotId: 'Blue-lot', quantity: 1 }],
    })).rejects.toMatchObject({ status: 409, body: { code: 'stock_changed' } })
    expect(tx.inventoryLot.updateMany).toHaveBeenCalledTimes(change === 'write' ? 1 : 0)
    expect(tx.sale.create).not.toHaveBeenCalled()
  })

  it('rejects conflicting substitutions across two variant keys', async () => {
    getReceipts.mockResolvedValue({ receipts: [receipt(1, item(10, 1), item(11, 2))] })
    const blue = product('Blue', 1)
    db.inventoryLot.findMany.mockResolvedValue([{ ...blue.lots[0], product: blue }])
    const pick = [{ lotId: 'Blue-lot', quantity: 1 }]
    await expect(importOrder(1, 1, false, { 'Ribbon-v1': pick, 'Ribbon-v2': pick }))
      .rejects.toMatchObject({ status: 400, body: { code: 'invalid_substitution' } })
    expect(db.$transaction).not.toHaveBeenCalled()
  })

  it('propagates single-order fallback warnings only on the affected bulk success', async () => {
    getReceipts.mockResolvedValue({ receipts: [receipt(1, item(10, 7)), receipt(2, item(11, 8))] })
    db.hamperVariant.findFirst.mockImplementation(({ where }) =>
      where.etsyProductId === '7' ? null : { id: 'v8', name: 'Style 8', sellingPrice: 20 })
    const single = await importOrder(1, 1)
    expect(single.warnings).toEqual(['"Box & 10" product_id 7 not mapped to variant, using category-wide allocation'])
    const bulk = etsyOrdersBulkImportResultSchema.parse(await importOrdersBulk(batch(1, 2)))
    expect(bulk.results[0]).toMatchObject({ success: true, warnings: single.warnings })
    expect(bulk.results[1].success).toBe(true)
    expect(bulk.results[1]).not.toHaveProperty('warnings')
  })

  it('skips inventory for historical imports with only single orders adjusting indicative quantities', async () => {
    getReceipts.mockResolvedValue({ receipts: [receipt(1, item(10)), receipt(2, item(11))] })
    await importOrder(1, 1, true)
    await importOrdersBulk(batch(2), true)
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1)
    expect(db.componentCategory.findUnique).not.toHaveBeenCalled()
    expect(tx.inventoryLot.updateMany).not.toHaveBeenCalled()
    expect(tx.sale.create).toHaveBeenCalledTimes(2)
    for (const [args] of tx.sale.create.mock.calls) {
      expect(args.data).toMatchObject({
        isHistorical: true, totalCost: 0, lines: { create: [{ consumptions: { create: [] } }] },
      })
    }
  })

  it('keeps internal errors private and recognizes a concurrent duplicate', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    getReceipts.mockResolvedValue({ receipts: [receipt(1, item(10)), receipt(2, item(11))] })
    db.$transaction.mockRejectedValue(new Error('internal database details'))
    expect(await failedOrder(1, 500)).toEqual({ code: 'import_failed', error: 'Import failed' })
    db.$transaction.mockRejectedValueOnce({ code: 'P2002', meta: { target: ['etsyOrderId'] } })
    const result = await importOrdersBulk(batch(1, 2))
    expect(result.results).toMatchObject([{ code: 'already_imported' }, { code: 'import_failed' }])
    expect(JSON.stringify(result)).not.toContain('internal database details')
  })
})
