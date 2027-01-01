import { useCallback, useEffect, useRef, useState } from 'react'
import {
  etsy,
  type EtsyFeeReconciliationPreview,
  type EtsyPaymentFeePreview,
  type EtsyFeeReconciliationApplyResult,
  type EtsyFeeReconciliationStatusCounts,
} from '../../../lib/api'
import { ApiError } from '../../../lib/api/request'

type Action = 'preview' | 'apply' | null

type SummaryResponse = Awaited<ReturnType<typeof etsy.getFeeReconciliationSummary>>

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

function isConflict(error: unknown): error is ApiError {
  return (
    (error instanceof ApiError || (typeof error === 'object' && error !== null && 'status' in error))
    && (error as { status?: unknown }).status === 409
  )
}

function needsOriginalStatement(error: ApiError): boolean {
  const { body } = error
  return typeof body === 'object' && body !== null && 'code' in body
    && body.code === 'STATEMENT_PREREQUISITE_REQUIRED'
}

async function readFileText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text()

  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '')
    reader.onerror = () => reject(reader.error ?? new Error('Unable to read statement file'))
    reader.readAsText(file)
  })
}

export interface UseEtsyFeeReconciliationOptions {
  onImportComplete: () => void
}

export function useEtsyFeeReconciliation({ onImportComplete }: UseEtsyFeeReconciliationOptions) {
  const [summary, setSummary] = useState<SummaryResponse | null>(null)
  const [summaryLoading, setSummaryLoading] = useState(false)
  const [summaryError, setSummaryError] = useState<string | null>(null)
  const summaryPendingCount = useRef(0)
  const summaryRequestVersion = useRef(0)
  const summaryInFlight = useRef<Promise<SummaryResponse | null> | null>(null)

  const [paymentPreview, setPaymentPreview] = useState<EtsyPaymentFeePreview | null>(null)
  const [paymentLoading, setPaymentLoading] = useState(false)
  const [paymentError, setPaymentError] = useState<string | null>(null)

  const [statementPreview, setStatementPreview] = useState<EtsyFeeReconciliationPreview | null>(null)
  const [statementResult, setStatementResult] = useState<EtsyFeeReconciliationApplyResult | null>(null)
  const [statementFile, setStatementFile] = useState<File | null>(null)
  const [statementMonth, setStatementMonth] = useState('')
  const [statementRevisionConfirmed, setStatementRevisionConfirmed] = useState(false)
  const [statementRevisionRequired, setStatementRevisionRequired] = useState(false)
  const [statementLoadingAction, setStatementLoadingAction] = useState<Action>(null)
  const [statementError, setStatementError] = useState<string | null>(null)
  const statementSelectionVersion = useRef(0)

  const fetchSummary = useCallback(async () => {
    const requestVersion = ++summaryRequestVersion.current
    summaryPendingCount.current += 1
    setSummaryLoading(true)
    setSummaryError(null)
    try {
      const result = await etsy.getFeeReconciliationSummary()
      if (requestVersion === summaryRequestVersion.current) {
        setSummary(result)
      }
      return result
    } catch (loadError) {
      if (requestVersion === summaryRequestVersion.current) {
        setSummaryError(errorMessage(loadError, 'Failed to load fee reconciliation status'))
      }
      return null
    } finally {
      summaryPendingCount.current -= 1
      setSummaryLoading(summaryPendingCount.current > 0)
    }
  }, [])

  // Background refreshes can share a pending request. A statement write
  // always starts a fresh read, even if an older one hasn't finished.
  const loadSummary = useCallback((afterWrite = false) => {
    if (!afterWrite && summaryInFlight.current) return summaryInFlight.current
    const request = fetchSummary().finally(() => {
      if (summaryInFlight.current === request) summaryInFlight.current = null
    })
    summaryInFlight.current = request
    return request
  }, [fetchSummary])

  useEffect(() => {
    void loadSummary()
  }, [loadSummary])

  const previewPaymentFees = useCallback(async () => {
    setPaymentLoading(true)
    setPaymentError(null)
    setPaymentPreview(null)
    try {
      const result = await etsy.previewPaymentFees({ limit: 25 })
      setPaymentPreview(result)
      return result
    } catch (previewError) {
      setPaymentError(errorMessage(previewError, 'Failed to preview Etsy Payment fees'))
      return null
    } finally {
      setPaymentLoading(false)
    }
  }, [])

  const clearStatementPreview = useCallback((resetRevision = true) => {
    setStatementPreview(null)
    setStatementResult(null)
    if (resetRevision) {
      setStatementRevisionConfirmed(false)
      setStatementRevisionRequired(false)
    }
  }, [])

  const setSelectedStatementFile = useCallback((file: File | null) => {
    statementSelectionVersion.current += 1
    setStatementFile(file)
    clearStatementPreview()
    setStatementError(null)
  }, [clearStatementPreview])

  const setSelectedStatementMonth = useCallback((month: string) => {
    statementSelectionVersion.current += 1
    setStatementMonth(month)
    clearStatementPreview()
    setStatementError(null)
  }, [clearStatementPreview])

  const previewStatementFees = useCallback(async () => {
    if (!statementFile) {
      setStatementError('Choose an Etsy statement CSV file before previewing')
      return null
    }
    if (!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(statementMonth)) {
      setStatementError('Choose a valid statement month')
      return null
    }

    const requestVersion = ++statementSelectionVersion.current
    const requestedFile = statementFile
    const requestedMonth = statementMonth
    const requestedRevisionConfirmation = statementRevisionConfirmed
    setStatementLoadingAction('preview')
    setStatementError(null)
    clearStatementPreview(false)
    try {
      const csv = await readFileText(requestedFile)
      if (requestVersion !== statementSelectionVersion.current) return null
      const result = await etsy.previewStatementFees({
        statementMonth: requestedMonth,
        fileName: requestedFile.name,
        csv,
        ...(requestedRevisionConfirmation ? { allowStatementRevision: true } : {}),
      })
      if (requestVersion !== statementSelectionVersion.current) return null

      setStatementPreview(result)
      const hasRevision = requestedRevisionConfirmation || result.changes.some(change =>
        (change.oldStatus === 'STATEMENT_VERIFIED' && change.outcome !== 'unchanged')
        || (change.oldStatus === 'LEDGER_VERIFIED' && change.feeDelta !== 0)
      )
      setStatementRevisionRequired(hasRevision)
      return result
    } catch (previewError) {
      if (requestVersion !== statementSelectionVersion.current) return null
      if (isConflict(previewError)) {
        // Revision consent cannot supply a missing original statement.
        if (needsOriginalStatement(previewError)) clearStatementPreview()
        else setStatementRevisionRequired(true)
      }
      setStatementError(errorMessage(previewError, 'Failed to preview Etsy statement fees'))
      return null
    } finally {
      setStatementLoadingAction((current) => (current === 'preview' ? null : current))
    }
  }, [clearStatementPreview, statementFile, statementMonth, statementRevisionConfirmed])

  const applyStatementFees = useCallback(async () => {
    if (!statementPreview?.fingerprint || !statementFile || !statementMonth) return null
    if (statementRevisionRequired && !statementRevisionConfirmed) {
      setStatementError('Confirm the statement revision before applying these changes')
      return null
    }

    const requestVersion = ++statementSelectionVersion.current
    const requestedFile = statementFile
    const requestedMonth = statementMonth
    const requestedRevisionConfirmation = statementRevisionConfirmed
    setStatementLoadingAction('apply')
    setStatementError(null)
    try {
      const csv = await readFileText(requestedFile)
      if (requestVersion !== statementSelectionVersion.current) return null
      const result = await etsy.applyStatementFees({
        statementMonth: requestedMonth,
        fileName: requestedFile.name,
        csv,
        fingerprint: statementPreview.fingerprint,
        ...(requestedRevisionConfirmation ? { allowStatementRevision: true } : {}),
      })
      if (requestVersion === statementSelectionVersion.current) {
        setStatementResult(result)
        setStatementPreview(null)
        setStatementRevisionConfirmed(false)
        setStatementRevisionRequired(false)
      }

      // The write committed even if the file or month changed in the meantime.
      const counts = loadSummary(true)
      try {
        await onImportComplete()
      } catch {
        if (requestVersion === statementSelectionVersion.current) {
          setStatementError('Statement saved. Refresh Sales to see the latest figures.')
        }
      }
      await counts
      return result
    } catch (applyError) {
      if (requestVersion !== statementSelectionVersion.current) return null
      if (isConflict(applyError)) {
        clearStatementPreview()
      }
      setStatementError(errorMessage(applyError, 'Failed to apply Etsy statement fees'))
      return null
    } finally {
      setStatementLoadingAction((current) => (current === 'apply' ? null : current))
    }
  }, [clearStatementPreview, loadSummary, onImportComplete, statementFile, statementMonth, statementPreview, statementRevisionConfirmed, statementRevisionRequired])

  const statusCounts: EtsyFeeReconciliationStatusCounts | null = summary?.counts ?? null

  return {
    summary: statusCounts,
    summaryLoading,
    summaryError,
    paymentPreview,
    paymentLoading,
    paymentError,
    statementPreview,
    statementResult,
    statementFile,
    statementMonth,
    statementRevisionConfirmed,
    setStatementRevisionConfirmed,
    statementRevisionRequired,
    statementLoadingAction,
    statementError,
    loadSummary,
    previewPaymentFees,
    setStatementFile: setSelectedStatementFile,
    setStatementMonth: setSelectedStatementMonth,
    previewStatementFees,
    applyStatementFees,
  }
}
