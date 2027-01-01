import type { IEtsyClient } from '../types'
import { fingerprintReconciliationInput } from './fingerprint'
import {
  createEmptyFeeReconciliationSummary,
  type FeeOrderChange,
  type FeeReconciliationRepository,
  type FeeReconciliationSummary,
  type FeeReconciliationPreview,
} from './reconciliationService'
import { groupSalesByReceipt } from './grouping'
import {
  normalizeReceiptPayments,
  type NormalizedReceiptPayments,
} from './paymentNormalizer'
import type { NormalizedOrderEvidence, SaleFeeSnapshot } from './types'

export interface PaymentReconciliationDependencies {
  client: Pick<IEtsyClient, 'getPaymentsForReceipt'>
  db: FeeReconciliationRepository
}

export interface PaymentReconciliationInput {
  receiptIds?: string[]
  limit?: number
}

export interface PaymentReconciliationApplyInput {
  receiptIds: string[]
  fingerprint: string
}

export interface PaymentReconciliationFailure {
  receiptId: string
  status: 'PENDING' | 'MANUAL_REVIEW'
  message: string
}

export interface PaymentReconciliationPreview extends FeeReconciliationPreview {
  canApplyCanonicalFees: boolean
  failures: PaymentReconciliationFailure[]
}

export interface PaymentReconciliationApplyResult extends PaymentReconciliationPreview {
  applied: boolean
}

export class PaymentReconciliationConflictError extends Error {
  readonly code = 'PAYMENT_RECONCILIATION_CONFLICT'

  constructor(message = 'Payment preview is stale; reload sale state and preview again before applying') {
    super(message)
    this.name = 'PaymentReconciliationConflictError'
  }
}

function baseReceiptId(etsyOrderId: string): string | null {
  const match = /^(\d+)(?:-\d+)?$/.exec(etsyOrderId)
  return match?.[1] ?? null
}

function isPlausibleEtsyReceiptId(value: string): boolean {
  return /^\d{6,}$/.test(value)
}

function receiptIdNumber(receiptId: string): number {
  const number = Number(receiptId)
  if (!/^\d+$/.test(receiptId) || !Number.isSafeInteger(number)) {
    throw new RangeError(`Invalid Etsy receipt ID: ${receiptId}`)
  }
  return number
}

function selectReceiptIds(
  snapshots: readonly SaleFeeSnapshot[],
  input: PaymentReconciliationInput,
): string[] {
  if (input.receiptIds !== undefined) {
    const unique = new Set<string>()
    for (const value of input.receiptIds) {
      const base = baseReceiptId(value)
      if (base) unique.add(base)
    }
    return [...unique].slice(0, 100)
  }

  const oldestByReceipt = new Map<string, string>()
  for (const snapshot of snapshots) {
    if (snapshot.status !== 'PENDING' || snapshot.etsyOrderId === null) continue
    const base = baseReceiptId(snapshot.etsyOrderId)
    if (!base || !isPlausibleEtsyReceiptId(base)) continue
    const oldest = oldestByReceipt.get(base)
    if (!oldest || snapshot.updatedAt < oldest) oldestByReceipt.set(base, snapshot.updatedAt)
  }
  const limit = Math.min(Math.max(input.limit ?? 25, 1), 100)
  return [...oldestByReceipt.entries()]
    .sort(([leftId, leftDate], [rightId, rightDate]) => leftDate.localeCompare(rightDate) || leftId.localeCompare(rightId))
    .slice(0, limit)
    .map(([receiptId]) => receiptId)
}

function penceTotal(snapshots: readonly SaleFeeSnapshot[], field: 'etsyFeesPence' | 'netRevenuePence'): number {
  return snapshots.reduce((total, snapshot) => total + snapshot[field], 0)
}

function statusWithoutPayment(snapshots: readonly SaleFeeSnapshot[], manual: boolean): SaleFeeSnapshot['status'] {
  if (snapshots.some((snapshot) => snapshot.status === 'STATEMENT_VERIFIED')) return 'STATEMENT_VERIFIED'
  if (snapshots.some((snapshot) => snapshot.status === 'MANUALLY_VERIFIED'
    || snapshot.etsyFeeReconciliationSource === 'MANUAL')) return 'MANUALLY_VERIFIED'
  if (snapshots.some(snapshot => snapshot.status === 'LEDGER_VERIFIED')) return 'LEDGER_VERIFIED'
  if (manual) return 'MANUAL_REVIEW'
  if (snapshots.some((snapshot) => snapshot.status === 'MANUAL_REVIEW')) return 'MANUAL_REVIEW'
  if (snapshots.some((snapshot) => snapshot.status === 'PAYMENT_SYNCED')) return 'PAYMENT_SYNCED'
  return 'PENDING'
}

// The compatibility endpoint reports processing evidence only. Each matched
// group has the same money before and after, including manual-review results.
function noOpChange(
  snapshots: readonly SaleFeeSnapshot[],
  { receiptId, status, reason }: NormalizedReceiptPayments,
): FeeOrderChange {
  const matched = snapshots.length > 0
  const manual = status === 'MANUAL_REVIEW'
  const fees = matched ? penceTotal(snapshots, 'etsyFeesPence') : null
  const net = matched ? penceTotal(snapshots, 'netRevenuePence') : null
  return {
    receiptId,
    saleIds: snapshots.map(snapshot => snapshot.id),
    oldStatus: snapshots[0]?.status ?? null,
    newStatus: matched ? statusWithoutPayment(snapshots, manual) : null,
    attributed: null,
    oldFeesPence: fees,
    newFeesPence: fees,
    feeDeltaPence: 0,
    oldNetRevenuePence: net,
    newNetRevenuePence: net,
    marginDeltaPence: 0,
    offsiteAdsFeePence: null,
    vatOnOffsiteAdsFeePence: null,
    source: 'ETSY_PAYMENT_API',
    outcome: !matched ? 'unmatched' : manual ? 'manual_review' : 'unchanged',
    ...(reason ? { message: reason } : {}),
    allocations: [],
  }
}

function recordNoOp(summary: FeeReconciliationSummary, change: FeeOrderChange) {
  if (change.outcome === 'unmatched') {
    summary.unmatched++
    return
  }
  summary.matched++
  if (change.outcome === 'manual_review') summary.manualReview += change.saleIds.length
  else summary.unchanged += change.saleIds.length
  summary.oldFeesPence += change.oldFeesPence ?? 0
  summary.newFeesPence += change.newFeesPence ?? 0
}

function hasPaymentAggregate(result: NormalizedReceiptPayments): boolean {
  return result.evidence.paymentGrossPence !== null
    && result.evidence.paymentFeesPence !== null
    && result.evidence.paymentNetPence !== null
}

/** A compatibility preview. Etsy Payments reports processing, not total seller fees. */
export async function previewPaymentReconciliation(
  input: PaymentReconciliationInput,
  deps: PaymentReconciliationDependencies,
): Promise<PaymentReconciliationPreview> {
  const snapshots = await deps.db.listEtsySaleSnapshots()
  const receiptIds = selectReceiptIds(snapshots, input)
  const summary = createEmptyFeeReconciliationSummary()
  const changes: FeeOrderChange[] = []
  const failures: PaymentReconciliationFailure[] = []
  const evidence: NormalizedOrderEvidence[] = []

  for (const receiptId of receiptIds) {
    let normalized: NormalizedReceiptPayments
    try {
      const payments = await deps.client.getPaymentsForReceipt(receiptIdNumber(receiptId))
      normalized = normalizeReceiptPayments(receiptId, payments)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Payment API unavailable'
      normalized = { ...normalizeReceiptPayments(receiptId, []), reason: message }
    }
    evidence.push(normalized.evidence)

    const grouped = groupSalesByReceipt(receiptId, snapshots)
    const change = noOpChange(grouped, normalized)
    changes.push(change)
    recordNoOp(summary, change)
    if (normalized.reason && !hasPaymentAggregate(normalized)) {
      failures.push({
        receiptId,
        status: normalized.status,
        message: normalized.reason,
      })
    }
  }

  return {
    fingerprint: fingerprintReconciliationInput(evidence, snapshots),
    statementChecksum: null,
    receiptIds,
    summary,
    changes,
    canApplyCanonicalFees: false,
    failures,
  }
}

// Older clients can still submit an existing preview. Re-read and compare
// its fingerprint, but never use a processing charge as an order's total.
export async function applyPaymentReconciliation(
  input: PaymentReconciliationApplyInput,
  deps: PaymentReconciliationDependencies,
): Promise<PaymentReconciliationApplyResult> {
  const preview = await previewPaymentReconciliation({ receiptIds: input.receiptIds }, deps)
  if (preview.fingerprint !== input.fingerprint) throw new PaymentReconciliationConflictError()
  return { ...preview, applied: false }
}
