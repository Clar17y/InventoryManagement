import { describe, expect, it, vi } from 'vitest'
import { createLedgerReader } from '../../lib/etsy/fees/ledgerEvidence'
import { MockEtsyClient } from '../../lib/etsy/mockClient'
import { EtsyApiError } from '../../lib/etsy/types'
import { MOCK_RECEIPTS, MOCK_SHOP } from '../../lib/etsy/fixtures'

const saleDate = new Date('2026-03-05T12:00:00Z')
const recent = new Date('2026-03-06T00:00:00Z')
const close = new Date('2026-04-01T23:00:00Z')
const timestamp = saleDate.getTime() / 1000
const hour = 3_600_000
const day = 24 * hour
const money = (amount: number) => ({ amount, divisor: 100, currency_code: 'GBP' })
const order = {
  shopId: String(MOCK_SHOP.shop_id), receiptId: '3001', grossPence: 7000, postagePence: 500, saleDate,
}
const fees = {
  transactionFee: 312, postageTransactionFee: 33, regulatoryFee: 19, processingFee: 200,
  vatOnSellerFees: 73, vatOnProcessingFee: 40, offsiteAdsFee: 701, vatOnOffsiteAdsFee: 140,
}

function row(entry_id: number, ledger_type: string, amount: number, reference_type = 'receipt',
  reference_id: number | string | null = '3001', parent_entry_id = 0) {
  return { entry_id, ledger_type, amount, reference_type, reference_id, parent_entry_id,
    currency: 'GBP', created_timestamp: timestamp, sequence_number: 0 }
}
const vat = (id: number, parent: number, amount: number) =>
  row(id, 'vat_seller_services', amount, 'bill_charge', null, parent)

function setup() {
  const { grandtotal, subtotal, total_shipping_cost, receipt_id, status } = MOCK_RECEIPTS[0]
  const receipt = {
    grandtotal: { ...grandtotal }, subtotal: { ...subtotal }, total_shipping_cost: { ...total_shipping_cost },
    receipt_id, status, is_paid: true, is_shipped: true, create_timestamp: timestamp,
    transactions: [{ transaction_id: 4001 }, { transaction_id: 4002 }],
  }
  const payment = {
    payment_id: 5001, receipt_id, shop_id: MOCK_SHOP.shop_id, shop_currency: 'GBP', status: 'settled',
    amount_gross: money(7000), amount_net: money(6800), amount_fees: money(200),
    adjusted_fees: null, adjusted_gross: money(0),
  }
  const payments = { count: 1, results: [payment] }
  const entries = [
    row(1, 'PAYMENT_GROSS', 7000, 'shop_payment', '5001'),
    row(2, 'PAYMENT_PROCESSING_FEE', -200, 'processing_fee', 5001),
    row(3, 'vat_on_processing_fees', -40),
    row(4, 'transaction', -211, 'transaction', 4001), vat(5, 4, -42),
    row(6, 'transaction', -101, 'transaction', '4002'), vat(7, 6, -20),
    row(8, 'shipping_transaction', -33), vat(9, 8, -7),
    row(10, 'regulatory_operating_fee', -19, 'receipt', 3001), vat(11, 10, -4),
    row(12, 'offsite_ads_fee', -701), vat(13, 12, -140),
  ]
  const ledger = {
    getReceipt: vi.fn(async () => receipt),
    getPayments: vi.fn(async () => payments),
    getEntries: vi.fn(async (_shop: string, min: number, max: number) => {
      const results = entries.map((e, i) => ({ ...e, sequence_number: 200 + i }))
        .filter(e => e.created_timestamp >= min && e.created_timestamp <= max).reverse()
      return { results, count: results.length }
    }),
  }
  const read = createLedgerReader(Object.assign(new MockEtsyClient(), { ledger }))
  return { receipt, payment, payments, entries, ledger, read }
}

describe('Etsy ledger fee evidence', () => {
  it('matches all items, separates three kinds of VAT and excludes other receipts and shop costs', async () => {
    const { read, entries, ledger } = setup()
    entries.push(
      row(14, 'listing', -15, 'listing', 4001), vat(15, 14, -3),
      row(16, 'renewal', -20, 'listing', 3001),
      row(17, 'prolist', -333, 'listing', 5001),
      row(18, 'disbursement', -4400, 'shop', null),
      row(19, 'transaction', -20, 'transaction', 4003), vat(20, 19, -4),
      row(21, 'offsite_ads_fee', -30, 'receipt', 3002), vat(22, 21, -6),
      row(23, 'refund', 100, 'receipt', 3002),
    )
    expect(await read(order, recent)).toEqual({ kind: 'verified', fees, recheckAt: close })
    expect(ledger.getReceipt).toHaveBeenCalledWith(order.shopId, 3001)
    expect(ledger.getPayments).toHaveBeenCalledWith(order.shopId, 3001)
    expect(ledger.getEntries).toHaveBeenCalledWith(order.shopId, Date.parse('2026-03-01Z') / 1000, +recent / 1000, 0)
    expect(await read(order, close)).toEqual({ kind: 'verified', fees })
  })

  it('accepts exact money divisors, payment currency fallback and free delivery', async () => {
    const { read, entries, receipt, payment } = setup()
    Object.assign(payment, {
      shop_currency: null, currency: 'GBP', amount_gross: { ...money(70), divisor: 1 },
      adjusted_net: 0, adjusted_fees: { amount: 0, divisor: 100 },
    })
    receipt.total_shipping_cost = money(0)
    receipt.subtotal = money(7000)
    entries.splice(7, 2)
    expect(await read({ ...order, postagePence: 0 }, close)).toEqual({
      kind: 'verified', fees: { ...fees, postageTransactionFee: 0, vatOnSellerFees: 66 },
    })
  })

  it('waits through the last second of grace and reloads before confirming zero ads', async () => {
    const { read, entries } = setup()
    entries.splice(11)
    expect(await read(order, new Date(+close - 1))).toEqual({
      kind: 'pending', reason: expect.any(String), retryAt: close,
    })
    expect(await read(order, close)).toEqual({
      kind: 'verified', fees: { ...fees, offsiteAdsFee: 0, vatOnOffsiteAdsFee: 0 },
    })
  })

  it('rechecks positive attribution and catches a later credit', async () => {
    const { read, entries } = setup()
    expect(await read(order, recent)).toMatchObject({ kind: 'verified', recheckAt: close })
    entries.push(row(14, 'offsite_ads_fee_credit', 701))
    expect(await read(order, close)).toMatchObject({ kind: 'review' })
  })

  it.each([1, 2, 3, 5, 7, 9, 11, 13])('waits for missing entry %i then requires review when closed', async id => {
    const { read, entries } = setup()
    entries.splice(id - 1, 1)
    expect(await read(order, recent)).toEqual({
      kind: 'pending', reason: expect.any(String), retryAt: new Date(+recent + 6 * hour),
    })
    expect(await read(order, close)).toMatchObject({ kind: 'review' })
  })

  it('waits for a stable second page before verifying a charge', async () => {
    const { read, ledger } = setup()
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      ...row(100 + index, 'listing', -15, 'listing', 9000 + index), sequence_number: index,
    }))
    ledger.getEntries.mockResolvedValueOnce({ count: 101, results: firstPage })
      .mockResolvedValueOnce({ count: 102, results: [] })
    expect(await read(order, close)).toEqual({ kind: 'pending', reason: expect.any(String) })
    expect(await read(order, close)).toEqual({ kind: 'verified', fees })
  })

  it('requires a fee for every transaction even with all other evidence present', async () => {
    const { read, entries } = setup()
    entries.splice(5, 2)
    expect(await read(order, close)).toMatchObject({ kind: 'review' })
  })

  it('never confirms zero ads when a charge cannot be linked to a receipt', async () => {
    const { read, entries } = setup()
    entries.splice(11, 2, row(14, 'offsite_ads_fee', -500, 'receipt', null))
    expect(await read(order, close)).toMatchObject({ kind: 'review' })
  })

  it('isolates unrelated orphan VAT and credits without claiming them for this order', async () => {
    const { read, entries, ledger } = setup()
    entries.push(vat(14, 999, -100), vat(15, 14, 100), vat(16, 998, 22),
      row(17, 'vat_seller_services_credit', 30, 'receipt', 3002, 997))
    expect(await read(order, close)).toEqual({ kind: 'verified', fees })
    entries.splice(4, 1)
    const fresh = createLedgerReader(Object.assign(new MockEtsyClient(), { ledger }))
    expect(await fresh(order, close)).toMatchObject({ kind: 'review' })
  })

  it.each([
    row(14, 'vat_seller_services', -4, 'receipt', 3001, 999),
    row(14, 'vat_seller_services', 42, 'bill_charge', null, 5),
    row(14, 'vat_seller_services_credit', 42, 'bill_charge', null, 4),
  ])('rejects VAT or credits linked to the target %#', async extra => {
    const { read, entries } = setup()
    entries.push(extra)
    expect(await read(order, close)).toMatchObject({ kind: 'review' })
  })

  it.each(['absent', 'authed', 'pending', 'processing', '404'])('waits for an %s payment then verifies settlement', async status => {
    const { read, ledger, payment, payments } = setup()
    if (status === 'absent') Object.assign(payments, { count: 0, results: [] })
    else if (status === '404') ledger.getPayments.mockRejectedValueOnce(new EtsyApiError(404, 'private'))
    else payment.status = status
    const next = new Date(+recent + 6 * hour)
    expect(await read(order, recent)).toEqual({
      kind: 'pending', reason: expect.stringContaining('settled'), retryAt: next,
    })
    expect(ledger.getEntries).not.toHaveBeenCalled()
    payment.status = 'settled'
    Object.assign(payments, { count: 1, results: [payment] })
    expect(await read(order, next)).toMatchObject({ kind: 'verified', fees })
  })

  it.each(['Paid', 'Open', 'Completed', 'Processing', 'Payment Processing'])('waits for dispatch of a paid %s order, then verifies it', async status => {
    const { read, receipt, ledger } = setup()
    Object.assign(receipt, { status, is_shipped: false })
    const week = new Date(+saleDate + 7 * day)
    const next = new Date(+week + day)
    expect(await read(order, recent)).toMatchObject({
      kind: 'pending', reason: expect.stringContaining('dispatch'), retryAt: new Date(+recent + 6 * hour),
    })
    expect(await read(order, week)).toMatchObject({ kind: 'pending', retryAt: next })
    expect(ledger.getPayments).not.toHaveBeenCalled()
    expect(ledger.getEntries).not.toHaveBeenCalled()
    Object.assign(receipt, { status: 'Completed', is_shipped: true })
    expect(await read(order, next)).toMatchObject({ kind: 'verified', fees })
  })

  it.each([400, 403, 404])('requires review when the receipt is unavailable (%i)', async status => {
    const { read, ledger } = setup()
    ledger.getReceipt.mockRejectedValueOnce(new EtsyApiError(status, 'private'))
    expect(await read(order, recent)).toEqual({ kind: 'review', reason: expect.not.stringContaining('private') })
    expect(ledger.getPayments).not.toHaveBeenCalled()
  })

  it.each([401, 409])('resumes after reconnecting the shop (%i)', async status => {
    const { read, ledger } = setup()
    ledger.getEntries.mockRejectedValueOnce(new EtsyApiError(status, 'private'))
    const next = new Date(+close + day)
    expect(await read(order, close)).toEqual({ kind: 'pending', reason: expect.stringContaining('Reconnect'), retryAt: next })
    expect(await read(order, next)).toEqual({ kind: 'verified', fees })
  })

  it.each([
    { refunds: [{}] }, { status: 'partially refunded' }, { is_paid: false },
    { status: 'cancelled', is_shipped: false }, { status: 'Paid', refunds: [{}], is_shipped: false },
    { receipt_id: 3002 }, { create_timestamp: timestamp + 1 }, { subtotal: money(6499) },
    { grandtotal: money(6999) }, { total_shipping_cost: money(0) }, { transactions: [] },
    { transactions: [{ transaction_id: 1 }, { transaction_id: 1 }] },
    { transactions: [{ transaction_id: 4001, receipt_id: 2 }] },
    { transactions: [{ transaction_id: Number.MAX_SAFE_INTEGER + 1 }] },
    { subtotal: { ...money(6500), currency_code: 'USD' } },
  ])('rejects inconsistent receipts %# before payment lookup', async patch => {
    const { read, receipt, ledger } = setup()
    Object.assign(receipt, patch)
    expect(await read(order, recent)).toMatchObject({ kind: 'review' })
    expect(ledger.getPayments).not.toHaveBeenCalled()
  })

  it.each([
    { receipt_id: 3002 }, { shop_id: 111 }, { payment_id: 0 }, { payment_id: Number.MAX_SAFE_INTEGER + 1 },
    { amount_fees: money(201) }, { amount_net: money(6799) }, { amount_gross: money(7001) },
    { amount_net: { ...money(68001), divisor: 1000 } }, { amount_fees: { ...money(200), divisor: 0 } },
    { amount_fees: { ...money(200), currency_code: 'USD' } }, { currency: 'USD' }, { shop_currency: 'EUR' },
    { amount_net: { ...money(Number.MAX_SAFE_INTEGER), divisor: 1 } },
    { status: 'refunded' }, { payment_adjustments: [{}] }, { adjusted_net: money(1) },
    { status: 'pending', amount_gross: money(6999) }, { status: 'authed', payment_adjustments: [{}] },
    { adjusted_fees: money(1) }, { adjusted_gross: money(1) },
  ])('rejects unsafe, adjusted or inconsistent payments %#', async patch => {
    const { read, payment } = setup()
    Object.assign(payment, patch)
    expect(await read(order, recent)).toMatchObject({ kind: 'review' })
  })

  it.each([true, false])('rejects multiple or truncated payments (truncated %s)', async truncated => {
    const { read, payments, payment } = setup()
    payments.count = 2
    if (!truncated) payments.results.push(payment)
    expect(await read(order, close)).toMatchObject({ kind: 'review' })
  })

  it.each([
    [1, { amount: 6999 }], [2, { amount: -240 }], [2, { reference_type: 'shop_payment' }],
    [3, { payment_adjustments: [{}] }], [4, { amount: 211 }], [5, { parent_entry_id: 0 }],
    [7, { parent_entry_id: 4 }], [8, { amount: 0 }], [9, { currency: 'EUR' }],
    [10, { amount: Number.MIN_SAFE_INTEGER }], [11, { amount: 4 }], [12, { reference_id: null }],
    [12, { reference_type: 'listing' }], [12, { reference_id: '9007199254740992' }],
    [12, { amount: -1.4 }], [13, { parent_entry_id: 999 }],
    [12, { created_timestamp: timestamp - 1 }], [8, { parent_entry_id: 8 }],
    [5, { reference_type: 'transaction', reference_id: 4002 }],
    [5, { reference_type: 'receipt', reference_id: 3002 }],
  ] as const)('rejects questionable entry %i (case %#)', async (id, patch) => {
    const { read, entries } = setup()
    Object.assign(entries[id - 1], patch)
    expect(await read(order, recent)).toMatchObject({ kind: 'review' })
  })

  it.each([
    row(14, 'transaction', -211, 'transaction', 4001), row(14, 'other_fee', -45),
    row(14, 'offsite_ads_fee', -500), row(14, 'refund', 20, 'shop_payment', '5001'),
    row(14, 'credit', 20, 'other', null, 8), vat(14, 12, -40),
    row(14, 'credit', 140, 'other', null, 13), row(14, 'refund', 7000, 'payment', 5001),
  ])('requires review for extra linked charges %#', async extra => {
    const { read, entries } = setup()
    entries.push(extra)
    expect(await read(order, close)).toMatchObject({ kind: 'review' })
  })

  it.each([{ receiptId: '1e2' }, { receiptId: '9007199254740992' }, { shopId: '' },
    { grossPence: 1.5 }, { saleDate: new Date(NaN) }, { saleDate: close }])('checks order inputs %# before I/O', async patch => {
    const { read, ledger } = setup()
    expect(await read({ ...order, ...patch }, recent)).toMatchObject({ kind: 'review' })
    expect(ledger.getReceipt).not.toHaveBeenCalled()
  })

  it.each([new EtsyApiError(429, 'private'), new DOMException('private', 'TimeoutError'), new Error('private')])(
    'backs off without exposing failed responses and can retry %#', async error => {
      const { read, ledger } = setup()
      ledger.getEntries.mockRejectedValueOnce(error)
      const decision = await read(order, recent)
      expect(decision).toEqual({ kind: 'pending', reason: expect.not.stringContaining('private') })
      expect(await read(order, recent)).toMatchObject({ kind: 'verified' })
    },
  )
})

describe('delayed dispatch and month-end settlement', () => {
  const lateOrder = { ...order, saleDate: new Date('2026-03-31T21:00:00Z') }
  const settled = new Date('2026-04-03T10:00:00Z')
  const lateGrace = new Date(+settled + day)
  const posted = +settled / 1000
  const zeroAds = { ...fees, offsiteAdsFee: 0, vatOnOffsiteAdsFee: 0 }

  function lateSale() {
    const fixture = setup()
    fixture.receipt.create_timestamp = +lateOrder.saleDate / 1000
    for (const entry of fixture.entries) entry.created_timestamp = fixture.receipt.create_timestamp
    return fixture
  }

  it('waits past month close for shipment, settlement, actual VAT and the latest posting grace', async () => {
    const { read, receipt, payment, entries, ledger } = lateSale()
    receipt.is_shipped = false
    expect(await read(lateOrder, close)).toMatchObject({ kind: 'pending', retryAt: new Date(+close + 6 * hour) })
    receipt.is_shipped = true
    payment.status = 'authed'
    expect(await read(lateOrder, new Date(+settled - 6 * hour))).toMatchObject({ kind: 'pending', retryAt: settled })
    expect(ledger.getEntries).not.toHaveBeenCalled()
    payment.status = 'settled'
    Object.assign(payment, { created_timestamp: posted })
    for (const entry of entries) entry.created_timestamp = posted
    entries[12].created_timestamp += 6 * 3600
    const withVat = new Date(+settled + 6 * hour)
    expect(await read(lateOrder, settled)).toMatchObject({ kind: 'pending', retryAt: withVat })
    const recheckAt = new Date(+withVat + day)
    expect(await read(lateOrder, withVat)).toEqual({ kind: 'verified', fees, recheckAt })
    expect(await read(lateOrder, recheckAt)).toEqual({ kind: 'verified', fees })
  })

  it.each(['payment', 'updated', 'posted', 'transaction', 'shipment', 'receipt'])('honours late %s dates even with older charges', async source => {
    const { read, receipt, payment, entries } = lateSale()
    if (source === 'payment') Object.assign(payment, { shipped_timestamp: posted })
    if (source === 'updated') Object.assign(payment, { updated_timestamp: posted })
    if (source === 'posted') Object.assign(payment, { posted_timestamp: posted })
    if (source === 'transaction') Object.assign(receipt.transactions[1], { shipped_timestamp: posted })
    if (source === 'shipment') Object.assign(receipt, { shipments: [{ shipment_notification_timestamp: posted }] })
    if (source === 'receipt') Object.assign(receipt, { update_timestamp: posted })
    entries.splice(11)
    expect(await read(lateOrder, new Date(+lateGrace - 1))).toMatchObject({ kind: 'pending', retryAt: lateGrace })
    expect(await read(lateOrder, lateGrace)).toEqual({ kind: 'verified', fees: zeroAds })
  })

  it('finds later entries without payment dates and avoids treating unposted ads as zero', async () => {
    const { read, entries } = lateSale()
    entries[10].created_timestamp = posted
    entries[11].created_timestamp = entries[12].created_timestamp = +lateGrace / 1000
    expect(await read(lateOrder, settled)).toMatchObject({ kind: 'pending', retryAt: lateGrace })
    const final = new Date(+lateGrace + day)
    expect(await read(lateOrder, lateGrace)).toEqual({ kind: 'verified', fees, recheckAt: final })
    expect(await read(lateOrder, final)).toEqual({ kind: 'verified', fees })
  })

  it('uses a later horizon after a cached closed month and reuses the completed snapshot', async () => {
    const { read, ledger, payment, entries } = lateSale()
    expect(await read(lateOrder, settled)).toEqual({ kind: 'verified', fees })
    expect(ledger.getEntries).toHaveBeenCalledTimes(2)
    entries.push({ ...row(14, 'offsite_ads_fee_credit', 701), created_timestamp: posted })
    Object.assign(payment, { create_timestamp: posted })
    expect(await read(lateOrder, settled)).toMatchObject({ kind: 'review' })
    const calls = ledger.getEntries.mock.calls.length
    expect(await read(lateOrder, settled)).toMatchObject({ kind: 'review' })
    expect(ledger.getEntries).toHaveBeenCalledTimes(calls)
  })

  it('never verifies incomplete late VAT even when settlement grace expires', async () => {
    const { read, entries, payment } = lateSale()
    Object.assign(payment, { created_timestamp: posted })
    entries.pop()
    expect(await read(lateOrder, settled)).toMatchObject({ kind: 'pending', retryAt: new Date(+settled + 6 * hour) })
    expect(await read(lateOrder, lateGrace)).toMatchObject({ kind: 'review', reason: expect.stringContaining('VAT') })
  })

  it('keeps the expanded read bounded for an established sale without extra timestamps', async () => {
    const { read, entries, ledger } = lateSale()
    entries.splice(11)
    expect(await read(lateOrder, new Date('2030-04-05Z'))).toEqual({ kind: 'verified', fees: zeroAds })
    const calls = ledger.getEntries.mock.calls
    expect(calls[calls.length - 1][2] - calls[0][1]).toBeLessThanOrEqual(96 * day / 1000)
  })

  it('rejects implausible settlement years before requesting ledger pages', async () => {
    const { read, payment, ledger } = lateSale()
    Object.assign(payment, { created_timestamp: Date.parse('2030-04-03Z') / 1000 })
    expect(await read(lateOrder, new Date('2030-04-05Z'))).toMatchObject({ kind: 'review' })
    expect(ledger.getEntries).not.toHaveBeenCalled()
  })
})
