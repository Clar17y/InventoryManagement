import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import EtsyFeeDetails from '../../features/sales/components/EtsyFeeDetails'
import type { Sale } from '../../lib/api'

vi.mock('../../lib/api', () => ({ etsy: { retryLedgerSale: vi.fn() } }))

const scheduled = '2026-07-01T23:00:00Z'
const pending: Sale = {
  id: 'sale-internal', saleDate: '2026-06-10T10:00:00Z', saleChannel: 'etsy', etsyOrderId: '123456',
  grossRevenue: 35, postageCharged: 5, postageCost: 4, totalCost: 12, packagingOverhead: 0,
  etsyFees: 10.25, transactionFee: 2.10, postageTransactionFee: 0.30, regulatoryFee: 0.10,
  processingFee: 1.50, vatOnProcessingFee: 0.30, listingFee: 0.17, vatOnSellerFees: 0.50,
  offsiteAdsAttributed: true, offsiteAdsFee: 4.40, vatOnOffsiteAdsFee: 0.88,
  etsyPaymentGross: null, etsyPaymentFees: null, etsyPaymentNet: null,
  etsyFeeReconciliationStatus: 'PENDING', etsyFeeReconciliationSource: null,
  etsyManualResolutionNote: null, etsyFeeReconciledAt: null, etsyStatementImportId: null,
  etsyLedgerNextCheckAt: scheduled, netRevenue: 29.75, margin: 13.75, notes: null,
  isHistorical: false, createdAt: scheduled, updatedAt: scheduled, lines: [],
}

describe('Etsy fee details', () => {
  it('shows all ledger charges, separates the listing estimate and uses London time for the recheck', () => {
    render(<EtsyFeeDetails sale={{
      ...pending, etsyFeeReconciliationStatus: 'LEDGER_VERIFIED', etsyFeeReconciliationSource: 'ETSY_LEDGER',
    }} onRetry={vi.fn()} />)
    expect(screen.getByText('Status: Verified by Etsy ledger')).toBeVisible()
    expect(screen.getByText(/Automatic recheck/)).toHaveTextContent('2 Jul 2026, 00:00 UK time')
    for (const charge of [
      'Transaction fee: £2.10', 'Delivery transaction fee: £0.30', 'Regulatory fee: £0.10',
      'VAT on seller fees: £0.50', 'Payment processing fee: £1.50', 'VAT on processing fee: £0.30',
      'Offsite Ads fee: £4.40', 'VAT on Offsite Ads fee: £0.88',
      'Configured listing estimate (included in total): £0.17',
    ]) expect(screen.getByText(charge)).toBeVisible()
    expect(screen.queryByText(/sale-internal/)).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it.each<Partial<Sale>>([
    { etsyLedgerNextCheckAt: undefined },
    { etsyLedgerShopId: null, etsyFeeReconciliationStatus: 'MANUAL_REVIEW', etsyFeeReconciliationSource: 'ETSY_LEDGER' },
    { saleChannel: 'direct' },
    { saleChannel: 'fair' },
    { etsyFeeReconciliationStatus: 'MANUAL_REVIEW', etsyFeeReconciliationSource: 'ETSY_STATEMENT' },
    { etsyFeeReconciliationStatus: 'MANUAL_REVIEW', etsyFeeReconciliationSource: null },
    { etsyFeeReconciliationStatus: 'STATEMENT_VERIFIED' },
    { etsyFeeReconciliationStatus: 'MANUALLY_VERIFIED' },
    { etsyFeeReconciliationStatus: 'PAYMENT_SYNCED' },
    { etsyFeeReconciliationSource: 'MANUAL' },
    { etsyStatementImportId: 'statement-internal' },
    { etsyPaymentFees: 4 },
    { etsyOrderId: null },
  ])('guards legacy, non-Etsy and already resolved sales (%j)', overrides => {
    render(<EtsyFeeDetails sale={{ ...pending, ...overrides }} onRetry={vi.fn()} />)
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByText(/Etsy ledger charges|VAT on seller fees|statement-internal/)).toBeNull()
  })

  it('shows the ledger exception and allows a retry without a scheduled date', () => {
    render(<EtsyFeeDetails sale={{
      ...pending, etsyFeeReconciliationStatus: 'MANUAL_REVIEW', etsyFeeReconciliationSource: 'ETSY_LEDGER',
      etsyLedgerNextCheckAt: null, etsyLedgerNote: 'Check your Etsy connection.',
    }} onRetry={vi.fn()} />)
    expect(screen.getByText('Check your Etsy connection.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled()
  })
})
