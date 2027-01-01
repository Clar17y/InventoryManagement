import type { Prisma } from '@prisma/client'
import { isPlausibleEtsyReceiptId } from '#contracts/domain/etsyFees'
import { prisma } from '../../prisma'
import { calculateFeeAdjustment } from './calculations'
import type { LedgerDecision, LedgerFees, LedgerOrder, LedgerReader } from './ledgerTypes'

const MAX_PENCE = 9_999_999_999 // Decimal(10,2)
const RETRY_MINUTES = [5, 30, 120, 360, 720, 1440, 1440, 1440]
const GROUP_NOTE = 'More than one sale may share this receipt. Check the group against the Etsy statement CSV.'

// A shop binding alone cannot bring a legacy sale or a resolved order into the queue.
const unclaimed = {
  saleChannel: 'etsy',
  etsyLedgerShopId: { not: null },
  etsyManualResolutionNote: null,
  etsyStatementImportId: null,
  etsyPaymentGross: null,
  etsyPaymentFees: null,
  etsyPaymentNet: null,
} satisfies Prisma.SaleWhereInput

const pending = {
  etsyFeeReconciliationStatus: 'PENDING',
  etsyLedgerNextCheckAt: { not: null },
  OR: [
    { etsyFeeReconciliationSource: null, etsyFeeReconciledAt: null },
    { etsyFeeReconciliationSource: 'ETSY_LEDGER' },
  ],
} satisfies Prisma.SaleWhereInput

// Select only accounting inputs and the version/identity used for the conditional write.
const snapshot = {
  id: true, updatedAt: true, saleDate: true, etsyOrderId: true, etsyLedgerShopId: true,
  etsyLedgerNextCheckAt: true, etsyLedgerAttempts: true, etsyFeeReconciledAt: true,
  etsyFeeReconciliationStatus: true, etsyFeeReconciliationSource: true,
  grossRevenue: true, postageCharged: true, etsyFees: true, netRevenue: true, margin: true,
  listingFee: true, transactionFee: true, postageTransactionFee: true, regulatoryFee: true,
  processingFee: true, vatOnProcessingFee: true, vatOnSellerFees: true,
  offsiteAdsFee: true, vatOnOffsiteAdsFee: true,
} satisfies Prisma.SaleSelect

type LedgerSale = Prisma.SaleGetPayload<{ select: typeof snapshot }>

export function nextLedgerSales(take: number, deferred: string[]) {
  return prisma.sale.findMany({
    select: snapshot,
    where: {
      ...unclaimed,
      id: { notIn: deferred },
      etsyLedgerNextCheckAt: { not: null },
      OR: [
        pending,
        { etsyFeeReconciliationStatus: 'LEDGER_VERIFIED', etsyFeeReconciliationSource: 'ETSY_LEDGER' },
      ],
    },
    orderBy: [{ etsyLedgerNextCheckAt: 'asc' }, { id: 'asc' }],
    take,
  })
}

function toPence(value: Prisma.Decimal): number {
  return Math.round(value.toNumber() * 100)
}

function orderFor(sale: LedgerSale): LedgerOrder | null {
  const { etsyOrderId: receiptId, etsyLedgerShopId: shopId } = sale
  if (!receiptId || !isPlausibleEtsyReceiptId(receiptId) || receiptId.startsWith('0')
    || !shopId || !/^[1-9]\d*$/.test(shopId) || !Number.isSafeInteger(Number(shopId))) return null
  return {
    shopId, receiptId, saleDate: sale.saleDate,
    grossPence: toPence(sale.grossRevenue),
    postagePence: toPence(sale.postageCharged),
  }
}

export async function rescheduleLedgerSale(id: string): Promise<boolean> {
  const sale = await prisma.sale.findFirst({
    select: snapshot,
    where: {
      ...unclaimed, id,
      OR: [
        pending,
        { etsyFeeReconciliationStatus: 'MANUAL_REVIEW', etsyFeeReconciliationSource: 'ETSY_LEDGER' },
      ],
    },
  })
  if (!sale || !orderFor(sale)) return false
  const result = await prisma.sale.updateMany({
    where: { ...unclaimed, ...sale },
    data: {
      etsyFeeReconciliationStatus: 'PENDING',
      etsyFeeReconciliationSource: 'ETSY_LEDGER',
      etsyLedgerNextCheckAt: new Date(),
      etsyLedgerAttempts: 0,
      etsyLedgerNote: 'Queued for another Etsy ledger check.',
    },
  })
  return result.count === 1
}

function review(note: string): Prisma.SaleUpdateManyMutationInput {
  return {
    etsyFeeReconciliationStatus: 'MANUAL_REVIEW',
    etsyLedgerNote: note,
    etsyLedgerNextCheckAt: null,
  }
}

const feeFields = [
  'transactionFee', 'postageTransactionFee', 'regulatoryFee', 'processingFee',
  'vatOnProcessingFee', 'vatOnSellerFees', 'offsiteAdsFee', 'vatOnOffsiteAdsFee',
] as const satisfies readonly (keyof LedgerFees)[]

function verified(sale: LedgerSale, fees: LedgerFees, now: Date, recheckAt?: Date): Prisma.SaleUpdateManyMutationInput {
  const invalid = 'The fee amounts could not be saved safely. Check the Etsy statement CSV.'
  const listing = toPence(sale.listingFee)
  if (listing < 0) return review(invalid)
  let total = listing
  const amounts: Partial<Record<keyof LedgerFees, number>> = {}
  for (const key of feeFields) {
    const amount = fees[key]
    if (!Number.isSafeInteger(amount) || amount < 0 || amount > MAX_PENCE) return review(invalid)
    // Retain reconciledAt through pending, review and explicit retry so that a
    // temporary read failure cannot turn a previous ledger charge into an estimate.
    const previous = sale[key]
    if (sale.etsyFeeReconciledAt && previous && amount < toPence(previous)) {
      return review('A previously verified charge is lower or missing. Check the Etsy statement CSV for corrections.')
    }
    total += amount
    amounts[key] = amount / 100
  }
  if (total > MAX_PENCE || total === listing) return review(invalid)
  const adjusted = calculateFeeAdjustment({
    etsyFees: toPence(sale.etsyFees),
    netRevenue: toPence(sale.netRevenue),
    margin: toPence(sale.margin),
  }, total)
  if (Math.abs(adjusted.netRevenuePence) > MAX_PENCE || Math.abs(adjusted.marginPence) > MAX_PENCE) {
    return review(invalid)
  }
  return {
    ...amounts,
    offsiteAdsAttributed: fees.offsiteAdsFee > 0,
    etsyFees: total / 100,
    netRevenue: adjusted.netRevenuePence / 100,
    margin: adjusted.marginPence / 100,
    etsyFeeReconciliationStatus: 'LEDGER_VERIFIED',
    etsyFeeReconciledAt: now,
    etsyLedgerAttempts: 0,
    etsyLedgerNextCheckAt: recheckAt ?? null,
    etsyLedgerNote: recheckAt ? 'Fees verified. Etsy charges will be checked again after month end.' : null,
  }
}

function decisionData(sale: LedgerSale, decision: LedgerDecision, readAt: Date): Prisma.SaleUpdateManyMutationInput {
  if (decision.kind === 'verified') return verified(sale, decision.fees, new Date(), decision.recheckAt)
  if (decision.kind === 'review') return review(decision.reason)
  // Month close can pass while Etsy responds. In that case the persisted date
  // is already due and the next batch will read the closed month immediately.
  if (decision.retryAt && decision.retryAt > readAt) {
    return {
      etsyFeeReconciliationStatus: 'PENDING',
      etsyLedgerNote: decision.reason,
      etsyLedgerNextCheckAt: decision.retryAt,
      // Dispatch, settlement and calendar waits are expected milestones.
      // A later network failure gets its own full retry budget.
      etsyLedgerAttempts: 0,
    }
  }
  const delay = RETRY_MINUTES[sale.etsyLedgerAttempts]
  if (delay === undefined) {
    return review('Etsy fees are still unavailable. Check the shop connection and try again or use the Etsy statement CSV.')
  }
  return {
    etsyFeeReconciliationStatus: 'PENDING',
    etsyLedgerNote: decision.reason,
    etsyLedgerNextCheckAt: new Date(Date.now() + delay * 60_000),
    etsyLedgerAttempts: sale.etsyLedgerAttempts + 1,
  }
}

async function hasSibling(db: Prisma.TransactionClient, id: string, receiptId: string) {
  return !!await db.sale.findFirst({
    select: { id: true },
    where: {
      id: { not: id },
      OR: [{ etsyOrderId: receiptId }, { etsyOrderId: { startsWith: `${receiptId}-` } }],
    },
  })
}

export async function reconcileLedgerSale(sale: LedgerSale, read: LedgerReader): Promise<void> {
  const order = orderFor(sale)
  const readAt = new Date()
  let decision: LedgerDecision
  if (!order) {
    decision = { kind: 'review', reason: 'Check the Etsy shop and receipt number against the statement CSV.' }
  } else if (await hasSibling(prisma, sale.id, order.receiptId)) {
    decision = { kind: 'review', reason: GROUP_NOTE }
  } else {
    try {
      decision = await read(order, readAt)
    } catch {
      decision = { kind: 'pending', reason: 'Could not read the Etsy ledger. Another check is scheduled.' }
    }
  }

  // No Etsy requests inside the transaction. Recheck membership and compare the
  // original snapshot atomically, including changes made by other reconcilers.
  await prisma.$transaction(async tx => {
    const data = order && decision.kind !== 'review' && await hasSibling(tx, sale.id, order.receiptId)
      ? review(GROUP_NOTE)
      : decisionData(sale, decision, readAt)
    await tx.sale.updateMany({
      where: { ...unclaimed, ...sale },
      data: {
        etsyFeeReconciliationSource: 'ETSY_LEDGER',
        ...data,
      },
    })
  }, { isolationLevel: 'Serializable' })
}
