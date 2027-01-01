/** All amounts crossing the ledger boundary are integer GBP pence. */
export interface LedgerOrder {
  shopId: string
  receiptId: string
  saleDate: Date
  grossPence: number
  postagePence: number
}

export interface LedgerFees {
  transactionFee: number
  postageTransactionFee: number
  regulatoryFee: number
  processingFee: number
  vatOnProcessingFee: number
  vatOnSellerFees: number
  offsiteAdsFee: number
  vatOnOffsiteAdsFee: number
}

export type LedgerDecision =
  | { kind: 'verified'; fees: LedgerFees; recheckAt?: Date }
  | { kind: 'pending'; reason: string; retryAt?: Date }
  | { kind: 'review'; reason: string }

export type LedgerReader = (order: LedgerOrder, now: Date) => Promise<LedgerDecision>
