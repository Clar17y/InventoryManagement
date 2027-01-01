import { createServer, type Server } from 'node:http'
import express from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Prisma } from '@prisma/client'

vi.mock('../../lib/prisma', () => ({
  prisma: {
    sale: {
      findMany: vi.fn(),
      count: vi.fn(),
      aggregate: vi.fn(),
      groupBy: vi.fn(),
    },
    saleLine: { groupBy: vi.fn() },
    hamper: { findMany: vi.fn() },
    etsyFeeConfig: { findFirst: vi.fn() },
    packagingOverhead: { findMany: vi.fn() },
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
  },
}))

import { prisma } from '../../lib/prisma'
import analyticsRouter from '../../features/analytics/router'
import salesRouter from '../../features/sales/router'
import { buildSalesWhereClause } from '../../lib/sales/filters'

const mockPrisma = prisma as unknown as {
  sale: {
    findMany: ReturnType<typeof vi.fn>
    count: ReturnType<typeof vi.fn>
    aggregate: ReturnType<typeof vi.fn>
    groupBy: ReturnType<typeof vi.fn>
  }
  saleLine: { groupBy: ReturnType<typeof vi.fn> }
  hamper: { findMany: ReturnType<typeof vi.fn> }
  etsyFeeConfig: { findFirst: ReturnType<typeof vi.fn> }
  packagingOverhead: { findMany: ReturnType<typeof vi.fn> }
  $transaction: ReturnType<typeof vi.fn>
  $queryRaw: ReturnType<typeof vi.fn>
}

let activeServer: Server | null = null

async function startServer(): Promise<string> {
  const app = express()
  app.use(express.json())
  app.use('/api/sales', salesRouter)
  app.use('/api/analytics', analyticsRouter)

  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Test server did not start')
  activeServer = server
  return `http://127.0.0.1:${address.port}`
}

afterEach(async () => {
  if (!activeServer) return
  await new Promise<void>((resolve, reject) => {
    activeServer!.close((error) => (error ? reject(error) : resolve()))
  })
  activeServer = null
})

beforeEach(() => {
  vi.clearAllMocks()
})

describe('sales and analytics reporting routers', () => {
  it('builds exact and combined verification status predicates', () => {
    expect(buildSalesWhereClause({ verificationStatus: 'PENDING' })).toMatchObject({
      etsyFeeReconciliationStatus: 'PENDING',
    })
    expect(buildSalesWhereClause({ verificationStatus: 'needs_verification' })).toMatchObject({
      etsyFeeReconciliationStatus: {
        in: ['PENDING', 'PAYMENT_SYNCED', 'MANUAL_REVIEW'],
      },
    })
  })

  it('applies the same status, date, and search predicate to sales and summary routes', async () => {
    mockPrisma.sale.findMany.mockResolvedValue([])
    mockPrisma.sale.count.mockResolvedValue(0)
    mockPrisma.sale.aggregate.mockResolvedValue({
      _count: { _all: 0 },
      _sum: {
        grossRevenue: null,
        postageCharged: null,
        postageCost: null,
        etsyFees: null,
        totalCost: null,
        margin: null,
      },
    })
    mockPrisma.sale.groupBy.mockResolvedValue([])
    mockPrisma.saleLine.groupBy.mockResolvedValue([])
    mockPrisma.hamper.findMany.mockResolvedValue([])
    const baseUrl = await startServer()
    const query = 'startDate=2026-08-01&endDate=2026-08-03&search=gift&verificationStatus=needs_verification'

    const listResponse = await fetch(`${baseUrl}/api/sales?${query}`)
    expect(listResponse.status).toBe(200)
    const listWhere = mockPrisma.sale.findMany.mock.calls[0][0].where
    expect(listWhere).toMatchObject({
      saleDate: {
        gte: new Date('2026-07-31T23:00:00.000Z'),
        lt: new Date('2026-08-03T23:00:00.000Z'),
      },
      etsyFeeReconciliationStatus: {
        in: ['PENDING', 'PAYMENT_SYNCED', 'MANUAL_REVIEW'],
      },
    })
    expect(listWhere.OR).toHaveLength(3)
    expect(mockPrisma.sale.count.mock.calls[0][0].where).toEqual(listWhere)

    const summaryResponse = await fetch(`${baseUrl}/api/sales/summary?${query}`)
    expect(summaryResponse.status).toBe(200)
    const summaryWhere = mockPrisma.sale.aggregate.mock.calls[0][0].where
    expect(summaryWhere).toEqual(listWhere)
    expect(mockPrisma.sale.count.mock.calls[1][0].where).toEqual({
      AND: [
        summaryWhere,
        { saleChannel: 'etsy' },
        { etsyFeeReconciliationStatus: { in: ['PENDING', 'PAYMENT_SYNCED', 'MANUAL_REVIEW'] } },
      ],
    })
  })

  it('rejects invalid verification status queries with HTTP 400', async () => {
    const baseUrl = await startServer()

    for (const path of ['/api/sales?verificationStatus=invalid', '/api/sales/summary?verificationStatus=invalid']) {
      const response = await fetch(`${baseUrl}${path}`)
      expect(response.status).toBe(400)
    }
  })

  it('counts unverified Etsy sales with the summary period/search filters', async () => {
    mockPrisma.sale.aggregate.mockResolvedValue({
      _count: { _all: 0 },
      _sum: {
        grossRevenue: null,
        postageCharged: null,
        postageCost: null,
        etsyFees: null,
        totalCost: null,
        margin: null,
      },
    })
    mockPrisma.sale.groupBy.mockResolvedValue([])
    mockPrisma.saleLine.groupBy.mockResolvedValue([])
    mockPrisma.hamper.findMany.mockResolvedValue([])
    mockPrisma.sale.count.mockResolvedValue(4)
    const baseUrl = await startServer()

    const response = await fetch(
      `${baseUrl}/api/sales/summary?startDate=2026-08-01&endDate=2026-08-03&search=gift`,
    )
    const body = await response.json() as { unverifiedEtsySales: number }

    expect(response.status).toBe(200)
    expect(body.unverifiedEtsySales).toBe(4)

    const expectedWhere = expect.objectContaining({
      saleDate: {
        gte: new Date('2026-07-31T23:00:00.000Z'),
        lt: new Date('2026-08-03T23:00:00.000Z'),
      },
      OR: expect.any(Array),
    })
    expect(mockPrisma.sale.aggregate).toHaveBeenCalledWith(expect.objectContaining({ where: expectedWhere }))
    expect(mockPrisma.sale.groupBy).toHaveBeenCalledWith(expect.objectContaining({ where: expectedWhere }))
    expect(mockPrisma.saleLine.groupBy).toHaveBeenCalledWith(expect.objectContaining({ where: { sale: expectedWhere } }))
    expect(mockPrisma.sale.count).toHaveBeenCalledWith({
      where: {
        AND: [
          expectedWhere,
          { saleChannel: 'etsy' },
          { etsyFeeReconciliationStatus: { in: ['PENDING', 'PAYMENT_SYNCED', 'MANUAL_REVIEW'] } },
        ],
      },
    })
    expect(mockPrisma.sale.findMany).not.toHaveBeenCalled()
  })

  it('rejects an invalid date-only summary filter before querying Prisma', async () => {
    const baseUrl = await startServer()

    const response = await fetch(`${baseUrl}/api/sales/summary?startDate=2026-02-30`)

    expect(response.status).toBe(400)
    expect(mockPrisma.sale.findMany).not.toHaveBeenCalled()
    expect(mockPrisma.sale.aggregate).not.toHaveBeenCalled()
    expect(mockPrisma.sale.groupBy).not.toHaveBeenCalled()
    expect(mockPrisma.saleLine.groupBy).not.toHaveBeenCalled()
    expect(mockPrisma.hamper.findMany).not.toHaveBeenCalled()
  })

  it('counts only unresolved Etsy statuses in sales margin analytics', async () => {
    const sale = (status: string, saleChannel = 'etsy') => ({
      saleChannel,
      etsyFeeReconciliationStatus: status,
      grossRevenue: 10,
      etsyFees: 1,
      packagingOverhead: 0,
      postageCharged: 0,
      postageCost: 0,
      totalCost: 2,
      margin: 7,
      lines: [],
    })
    mockPrisma.sale.findMany.mockResolvedValue([
      sale('PENDING'),
      sale('PAYMENT_SYNCED'),
      sale('MANUAL_REVIEW'),
      sale('STATEMENT_VERIFIED'),
      sale('MANUALLY_VERIFIED'),
      sale('NOT_APPLICABLE'),
      sale('NOT_APPLICABLE', 'direct'),
    ])
    const baseUrl = await startServer()

    const response = await fetch(`${baseUrl}/api/sales/analytics/margins?days=30`)
    const body = await response.json() as { summary: { unverifiedEtsySales: number } }

    expect(response.status).toBe(200)
    expect(body.summary.unverifiedEtsySales).toBe(3)
  })

  it('reports each Etsy charge once for a ledger-verified sale in the selected period', async () => {
    // Same stored charges as the ledger reconciliation fixture, including the retained listing fee.
    const etsyFees = 12.61
    mockPrisma.$queryRaw.mockResolvedValue([])
    mockPrisma.sale.aggregate.mockResolvedValue({
      _sum: {
        transactionFee: new Prisma.Decimal('2.20'),
        postageTransactionFee: new Prisma.Decimal('0.26'),
        regulatoryFee: new Prisma.Decimal('0.12'),
        processingFee: new Prisma.Decimal('1.80'),
        vatOnProcessingFee: new Prisma.Decimal('0.36'),
        listingFee: new Prisma.Decimal('0.15'),
        offsiteAdsFee: new Prisma.Decimal('6.00'),
        vatOnOffsiteAdsFee: new Prisma.Decimal('1.20'),
        vatOnSellerFees: new Prisma.Decimal('0.52'),
      },
    })
    const baseUrl = await startServer()
    const response = await fetch(`${baseUrl}/api/analytics/profit?startDate=2026-08-01&endDate=2026-08-01`)
    expect(response.status).toBe(200)
    expect(mockPrisma.sale.aggregate).toHaveBeenCalledTimes(1)
    expect(mockPrisma.sale.aggregate).toHaveBeenCalledWith({
      where: { saleDate: {
        gte: new Date('2026-08-01T00:00:00.000'),
        lte: new Date('2026-08-01T23:59:59.999'),
      } },
      _sum: expect.objectContaining({ vatOnSellerFees: true }),
    })
    const { feeBreakdown } = await response.json() as { feeBreakdown: Record<string, number> }
    expect(feeBreakdown).toMatchObject({
      transaction: 2.46, processing: 2.16, regulatory: 0.12, listing: 0.15,
      offsiteAds: 6, offsiteAdsVat: 1.2, vatOnSellerFees: 0.52,
    })
    expect(Object.values(feeBreakdown).reduce((sum, fee) => sum + fee, 0)).toBeCloseTo(etsyFees, 2)
  })

  it('maps Decimal and null VAT sums without changing existing profit totals', async () => {
    mockPrisma.$queryRaw
      .mockResolvedValueOnce([
        { date: '2026-08-01', revenue: new Prisma.Decimal('100.00'), profit: new Prisma.Decimal('40.00') },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { name: 'Gift Hamper', revenue: new Prisma.Decimal('100.00'), cost: new Prisma.Decimal('60.00') },
      ])
    mockPrisma.sale.aggregate.mockResolvedValue({
      _sum: {
        transactionFee: new Prisma.Decimal('1.25'),
        postageTransactionFee: new Prisma.Decimal('0.25'),
        regulatoryFee: new Prisma.Decimal('0.30'),
        processingFee: new Prisma.Decimal('2.00'),
        vatOnProcessingFee: new Prisma.Decimal('0.40'),
        listingFee: new Prisma.Decimal('0.20'),
        offsiteAdsFee: new Prisma.Decimal('4.80'),
        vatOnOffsiteAdsFee: null,
        vatOnSellerFees: null,
        postageCost: new Prisma.Decimal('1.10'),
        totalCost: new Prisma.Decimal('10.00'),
        packagingOverhead: new Prisma.Decimal('0.50'),
      },
    })
    const baseUrl = await startServer()

    const response = await fetch(`${baseUrl}/api/analytics/profit?startDate=2026-08-01&endDate=2026-08-01`)
    const body = await response.json() as {
      dailyTrend: Array<{ revenue: number; profit: number; netProfit: number }>
      feeBreakdown: Record<string, number>
      marginByHamper: Array<{ revenue: number; profit: number; marginPercent: number }>
    }

    expect(response.status).toBe(200)
    expect(body.dailyTrend).toEqual([{
      date: '2026-08-01',
      revenue: 100,
      profit: 40,
      expenses: 0,
      netProfit: 40,
      marginPercent: 40,
    }])
    expect(body.feeBreakdown).toEqual({
      transaction: 1.5,
      processing: 2.4,
      regulatory: 0.3,
      listing: 0.2,
      postage: 1.1,
      stock: 10,
      packaging: 0.5,
      offsiteAds: 4.8,
      offsiteAdsVat: 0,
      vatOnSellerFees: 0,
    })
    expect(body.marginByHamper).toEqual([{
      name: 'Gift Hamper',
      revenue: 100,
      profit: 40,
      marginPercent: 40,
    }])

    expect(mockPrisma.sale.aggregate).toHaveBeenCalledWith(expect.objectContaining({
      _sum: expect.objectContaining({
        offsiteAdsFee: true,
        vatOnOffsiteAdsFee: true,
      }),
    }))
  })

  it('trims a valid Etsy order ID at the sales create boundary without changing notes', async () => {
    let createdSaleData: Record<string, unknown> | undefined
    mockPrisma.etsyFeeConfig.findFirst.mockResolvedValue(null)
    mockPrisma.packagingOverhead.findMany.mockResolvedValue([])
    mockPrisma.$transaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) => work({
      sale: {
        create: vi.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
          createdSaleData = data
          return { id: 'sale-1', ...data, lines: [] }
        }),
      },
    }))
    const baseUrl = await startServer()

    const response = await fetch(`${baseUrl}/api/sales`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grossRevenue: 10,
        saleChannel: 'etsy',
        etsyOrderId: ' 12345 ',
        notes: '  preserve this note  ',
        lines: [{ description: 'Manual item', quantity: 1, unitPrice: 10 }],
      }),
    })

    expect(response.status).toBe(201)
    expect(createdSaleData?.etsyOrderId).toBe('12345')
    expect(createdSaleData?.notes).toBe('  preserve this note  ')
  })
})
