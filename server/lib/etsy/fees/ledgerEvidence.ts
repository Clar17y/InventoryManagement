import { z } from 'zod'
import { EtsyApiError, type IEtsyClient } from '../types'
import { createSnapshotReader, latestLedgerEnd, ledgerPeriod, LedgerReview, type LedgerEntry } from './ledgerReader'
import type { LedgerDecision, LedgerFees, LedgerOrder, LedgerReader } from './ledgerTypes'

const id = z.number().int().safe().positive()
const DAY_MS = 86_400_000
const idString = z.string().regex(/^[1-9]\d*$/).refine(value => Number.isSafeInteger(Number(value)))
const pence = z.number().int().safe().nonnegative()
const orderSchema = z.object({
  shopId: idString, receiptId: idString, saleDate: z.date().min(new Date('2000-01-01')),
  grossPence: pence.positive(), postagePence: pence,
})

// Accept only exact GBP pence, even when Etsy uses a divisor other than 100.
const money = z.object({
  amount: pence, divisor: id, currency_code: z.literal('GBP'),
}).transform(({ amount, divisor }) => {
  const numerator = BigInt(amount) * 100n
  return numerator % BigInt(divisor) === 0n ? Number(numerator / BigInt(divisor)) : NaN
}).pipe(pence)

// Empty adjustments can omit currency metadata. Never round a nonzero adjustment to zero.
const adjustment = z.union([
  z.literal(0),
  z.object({ amount: pence, divisor: id, currency_code: z.literal('GBP').optional() })
    .transform(value => value.amount),
]).nullish()

const receiptSchema = z.object({
  receipt_id: id, shop_id: id.optional(), create_timestamp: id,
  update_timestamp: id.nullish(), updated_timestamp: id.nullish(),
  shipments: z.array(z.object({ shipment_notification_timestamp: id.nullish() })).nullish(),
  status: z.string().toLowerCase(), is_paid: z.boolean(), is_shipped: z.boolean(),
  grandtotal: money, subtotal: money, total_shipping_cost: money,
  refunds: z.array(z.unknown()).optional(),
  transactions: z.array(z.object({
    transaction_id: id, receipt_id: id.optional(), shipped_timestamp: id.nullish(),
  })).nonempty(),
})

const paymentSchema = z.object({
  count: pence,
  results: z.array(z.object({
    payment_id: id, receipt_id: id, shop_id: id.optional(),
    create_timestamp: id.nullish(), created_timestamp: id.nullish(), shipped_timestamp: id.nullish(),
    update_timestamp: id.nullish(), updated_timestamp: id.nullish(), posted_timestamp: id.nullish(),
    status: z.string().toLowerCase(),
    shop_currency: z.string().nullish(), currency: z.string().optional(),
    amount_gross: money, amount_fees: money, amount_net: money,
    adjusted_gross: adjustment, adjusted_fees: adjustment, adjusted_net: adjustment,
    payment_adjustments: z.array(z.unknown()).optional(),
  })),
})

function validateReceipt(order: LedgerOrder, raw: unknown) {
  const parsed = receiptSchema.safeParse(raw)
  if (!parsed.success) throw new LedgerReview('The Etsy receipt is incomplete or has invalid GBP amounts.')
  const receipt = parsed.data
  const paidStates = ['completed', 'paid', 'open', 'processing', 'payment processing']
  if (receipt.refunds?.length || !receipt.is_paid || !paidStates.includes(receipt.status)) {
    throw new LedgerReview('Check the Etsy order for a refund, cancellation or payment problem.')
  }
  if (receipt.receipt_id !== Number(order.receiptId)
    || (receipt.shop_id !== undefined && receipt.shop_id !== Number(order.shopId))
    || receipt.create_timestamp !== order.saleDate.getTime() / 1000
    || receipt.grandtotal !== order.grossPence || receipt.total_shipping_cost !== order.postagePence
    || receipt.subtotal !== order.grossPence - order.postagePence || receipt.subtotal === 0) {
    throw new LedgerReview('The Etsy receipt, sale date or totals do not match the saved order.')
  }
  const transactions = new Set(receipt.transactions.map(item => String(item.transaction_id)))
  if (transactions.size !== receipt.transactions.length
    || receipt.transactions.some(item => item.receipt_id !== undefined && item.receipt_id !== receipt.receipt_id)) {
    throw new LedgerReview('The Etsy item references are duplicated or belong to another receipt.')
  }
  // Importing a paid order before dispatch is normal. Etsy can withhold the
  // corresponding payment until shipment, so retry without alarming the seller.
  if (!receipt.is_shipped || receipt.status !== 'completed') return undefined
  let lastUpdate = Math.max(receipt.update_timestamp ?? 0, receipt.updated_timestamp ?? 0)
  for (const item of receipt.transactions) lastUpdate = Math.max(lastUpdate, item.shipped_timestamp ?? 0)
  for (const shipment of receipt.shipments ?? []) {
    lastUpdate = Math.max(lastUpdate, shipment.shipment_notification_timestamp ?? 0)
  }
  return { transactions, lastUpdate }
}

function validatePayment(order: LedgerOrder, raw: unknown) {
  const parsed = paymentSchema.safeParse(raw)
  if (!parsed.success) throw new LedgerReview('The Etsy payment is incomplete or has invalid GBP amounts.')
  const { count, results } = parsed.data
  if (count !== results.length || count > 1) throw new LedgerReview('Expected a single Etsy payment for this receipt.')
  if (count === 0) return undefined
  const [payment] = results
  if (payment.receipt_id !== Number(order.receiptId)
    || (payment.shop_id !== undefined && payment.shop_id !== Number(order.shopId))
    || (payment.shop_currency ?? payment.currency) !== 'GBP'
    || (payment.currency !== undefined && payment.currency !== 'GBP')) {
    throw new LedgerReview('The Etsy payment does not match the shop, receipt or GBP currency.')
  }
  if (payment.payment_adjustments?.length || payment.adjusted_gross || payment.adjusted_fees || payment.adjusted_net) {
    throw new LedgerReview('The Etsy payment includes a refund or adjustment.')
  }
  if (payment.amount_gross !== order.grossPence) throw new LedgerReview('The Etsy payment gross does not match the order.')
  if (payment.status === 'authed' || payment.status === 'pending' || payment.status === 'processing') return undefined
  if (payment.status !== 'settled' || !payment.amount_fees
    || payment.amount_gross - payment.amount_fees !== payment.amount_net) {
    throw new LedgerReview('Check the Etsy payment status, gross, processing fee and net amount.')
  }
  return payment
}

const expectedReferences = new Map([
  ['payment_gross', 'shop_payment'],
  ['payment_processing_fee', 'processing_fee'],
  ['vat_on_processing_fees', 'receipt'],
  ['transaction', 'transaction'],
  ['shipping_transaction', 'receipt'],
  ['regulatory_operating_fee', 'receipt'],
  ['offsite_ads_fee', 'receipt'],
])

const sellerServices = new Set(['transaction', 'shipping_transaction', 'regulatory_operating_fee', 'offsite_ads_fee'])

function waitForEtsy(order: LedgerOrder, now: Date, reason: string, deadline?: Date): LedgerDecision {
  const delay = now.getTime() - order.saleDate.getTime() < 7 * DAY_MS ? DAY_MS / 4 : DAY_MS
  return { kind: 'pending', reason, retryAt: new Date(Math.min(now.getTime() + delay, deadline?.getTime() ?? Infinity)) }
}

function matchFees(
  order: LedgerOrder, transactions: Set<string>, paymentId: string, processing: number,
  rows: ReadonlyMap<number, LedgerEntry>, latestPosting: number, end: number, now: Date,
): LedgerDecision | undefined {
  const targets = new Map([
    ['receipt', new Set([order.receiptId])], ['transaction', transactions],
    ['shop_payment', new Set([paymentId])], ['processing_fee', new Set([paymentId])], ['payment', new Set([paymentId])],
  ])
  const charges = new Map<string, LedgerEntry>()
  const linked = new Set<number>()
  const vat = new Map<number, LedgerEntry>()
  let unresolvedVat = false
  const belongs = (row: LedgerEntry) => targets.get(row.reference_type)?.has(String(row.reference_id))
  const checkCharge = (row: LedgerEntry) => {
    latestPosting = Math.max(latestPosting, row.created_timestamp)
    if (row.created_timestamp < order.saleDate.getTime() / 1000) {
      throw new LedgerReview('An Etsy payment or fee predates the order.')
    }
    if (row.payment_adjustments?.length || (row.ledger_type === 'payment_gross'
      ? row.amount !== order.grossPence : row.amount >= 0)) {
      throw new LedgerReview('An Etsy credit, adjustment or amount does not match this order.')
    }
  }

  for (const row of rows.values()) {
    const type = row.ledger_type
    if (type === 'vat_seller_services') continue
    const expected = expectedReferences.get(type)
    if (!expected) {
      // Listing, renewal and promoted listing charges are independent of sale fees.
      if (/^(listing|renew|auto_renew|prolist)/.test(type)) continue
      if (belongs(row) || (type.includes('offsite') && (row.reference_type !== 'receipt'
        || !idString.safeParse(row.reference_id?.toString()).success))) {
        throw new LedgerReview('An unsupported Etsy charge or credit may affect this order.')
      }
      continue
    }
    const ref = String(row.reference_id)
    if (row.reference_type !== expected || !idString.safeParse(ref).success) {
      throw new LedgerReview('An Etsy payment or fee is missing a reliable order reference.')
    }
    if (!belongs(row)) continue
    checkCharge(row)
    const key = type === 'transaction' ? ref : type
    if (charges.has(key)) throw new LedgerReview('Etsy returned duplicate fees or payments for this order.')
    charges.set(key, row)
    linked.add(row.entry_id)
  }

  // Resolve parents after matching charges, independently of page and posting order.
  for (const row of rows.values()) {
    const parent = rows.get(row.parent_entry_id)
    const adjustsVat = parent?.ledger_type === 'vat_seller_services' && linked.has(parent.parent_entry_id)
    if (adjustsVat) throw new LedgerReview('An Etsy VAT adjustment affects this order.')
    if (row.ledger_type !== 'vat_seller_services') {
      if ((linked.has(row.parent_entry_id) && !linked.has(row.entry_id))
        || (linked.has(row.entry_id) && row.parent_entry_id && (!linked.has(row.parent_entry_id)
          || row.entry_id === row.parent_entry_id))) {
        throw new LedgerReview('An Etsy adjustment or fee has an inconsistent parent entry.')
      }
      continue
    }
    if (!parent || !linked.has(parent.entry_id)) {
      if (belongs(row)) throw new LedgerReview('Etsy VAT refers to a different fee.')
      // A parent can be outside this snapshot. Never use such a row to fill a VAT gap.
      if (!parent && row.amount < 0 && !targets.has(row.reference_type)) unresolvedVat = true
      continue
    }
    if (!sellerServices.has(parent.ledger_type) || vat.has(parent.entry_id)
      || (targets.has(row.reference_type) && row.reference_id !== null && !belongs(row))
      || (row.reference_type === 'transaction' && row.reference_id !== null
        && (parent.ledger_type !== 'transaction' || String(row.reference_id) !== String(parent.reference_id)))) {
      throw new LedgerReview('Etsy VAT is duplicated or does not match the original fee.')
    }
    checkCharge(row)
    vat.set(parent.entry_id, row)
  }

  const processingFee = charges.get('payment_processing_fee')
  const shipping = charges.get('shipping_transaction')
  if ((processingFee && -processingFee.amount !== processing) || (!order.postagePence && shipping)) {
    throw new LedgerReview('The Etsy processing fee or postage does not match the order.')
  }
  const regulatory = charges.get('regulatory_operating_fee')
  const processingVat = charges.get('vat_on_processing_fees')
  const ads = charges.get('offsite_ads_fee')
  const adVat = ads && vat.get(ads.entry_id)
  let transactionFee = 0
  let vatOnSellerFees = 0
  let itemCount = 0
  let missingVat = false
  for (const charge of charges.values()) {
    if (charge.ledger_type === 'transaction') {
      transactionFee -= charge.amount
      itemCount++
    }
    const tax = vat.get(charge.entry_id)
    if (sellerServices.has(charge.ledger_type) && !tax) missingVat = true
    if (tax && charge !== ads) vatOnSellerFees -= tax.amount
  }
  const period = ledgerPeriod(order.saleDate, now, latestPosting)
  const incomplete = !charges.has('payment_gross') || !processingFee || !processingVat || !regulatory
    || (order.postagePence && !shipping) || itemCount !== transactions.size || missingVat
  // Missing timestamps can hide postings beyond month-end. Ask for one wider
  // snapshot before concluding that a fee is absent or its grace has passed.
  if (end < period.end || (end < latestLedgerEnd(period.start, now) && (incomplete || !ads))) return undefined
  if (incomplete) {
    const reason = 'Etsy payment, fee or VAT entries are missing.'
    if (period.closed || (missingVat && unresolvedVat)) return { kind: 'review', reason }
    return waitForEtsy(order, now, reason, period.recheckAt)
  }
  if (!ads && !period.closed) {
    return { kind: 'pending', reason: 'Waiting for Etsy month-end and late charges before confirming no Offsite Ads fee.', retryAt: period.recheckAt }
  }

  const fees: LedgerFees = {
    transactionFee,
    postageTransactionFee: shipping ? -shipping.amount : 0,
    regulatoryFee: -regulatory.amount,
    processingFee: processing,
    vatOnProcessingFee: -processingVat.amount,
    vatOnSellerFees,
    offsiteAdsFee: ads ? -ads.amount : 0,
    vatOnOffsiteAdsFee: adVat ? -adVat.amount : 0,
  }
  if (!Number.isSafeInteger(Object.values(fees).reduce((sum, cost) => sum + cost, 0))) {
    throw new LedgerReview('The combined Etsy fees exceed the supported amount.')
  }
  return { kind: 'verified', fees, ...(!period.closed && { recheckAt: period.recheckAt }) }
}

export function createLedgerReader(client: IEtsyClient): LedgerReader {
  const api = client.ledger
  const snapshot = api && createSnapshotReader(api)
  return async (order, now) => {
    if (!api || !snapshot) return { kind: 'review', reason: 'This Etsy connection cannot verify ledger fees.' }
    if (!orderSchema.safeParse(order).success || !Number.isFinite(now.getTime()) || order.saleDate > now) {
      return { kind: 'review', reason: 'Check the saved Etsy shop, receipt, sale date and amounts.' }
    }
    const { shopId, receiptId } = order
    try {
      const receipt = validateReceipt(order, await api.getReceipt(shopId, Number(receiptId)))
      if (!receipt) return waitForEtsy(order, now, 'Waiting for Etsy to confirm dispatch. Fees will be checked again automatically.')
      let payment
      try {
        payment = validatePayment(order, await api.getPayments(shopId, Number(receiptId)))
      } catch (error) {
        // Only a previously validated receipt can have a not-yet-available payment.
        if (!(error instanceof EtsyApiError && error.status === 404)) throw error
      }
      if (!payment) return waitForEtsy(order, now, 'Waiting for a settled Etsy payment.')
      const latest = Math.max(receipt.lastUpdate, payment.shipped_timestamp ?? 0, payment.create_timestamp ?? 0,
        payment.created_timestamp ?? 0, payment.update_timestamp ?? 0, payment.updated_timestamp ?? 0,
        payment.posted_timestamp ?? 0)
      const period = ledgerPeriod(order.saleDate, now, latest)
      const { payment_id, amount_fees } = payment
      const check = async (end: number) => matchFees(order, receipt.transactions, String(payment_id),
        amount_fees, await snapshot(shopId, period, end), latest, end, now)
      const initial = await check(period.end)
      if (initial) return initial
      return await check(latestLedgerEnd(period.start, now))
        ?? { kind: 'review', reason: 'The Etsy ledger does not cover the payment period.' }
    } catch (error) {
      if (error instanceof LedgerReview) return { kind: 'review', reason: error.message }
      if (error instanceof EtsyApiError && [401, 409].includes(error.status)) {
        return waitForEtsy(order, now, 'Reconnect the Etsy shop for this order. Fees will be checked again automatically.')
      }
      if (error instanceof EtsyApiError && [400, 403, 404].includes(error.status)) {
        return { kind: 'review', reason: 'Check the Etsy connection and access to this order.' }
      }
      return { kind: 'pending', reason: 'Etsy data is temporarily unavailable. The order will be checked again.' }
    }
  }
}
