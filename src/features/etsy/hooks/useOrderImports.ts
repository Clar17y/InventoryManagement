import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { etsyOrderFailureSchema, type EtsyOrderFailure } from '#contracts/domain/etsy'
import { etsy, settings, type EtsyPendingOrder, type EtsyBulkImportResult, type EtsyOrderImportRequest } from '../../../lib/api'
import { ApiError } from '../../../lib/api/request'
import type { LotOverride } from '../../sales/types'

export type PendingOrder = {
  order: EtsyPendingOrder
  postage: string
  edited?: boolean
  selected?: boolean
  issue?: EtsyOrderFailure & { lastAttemptHistorical: boolean }
}

export type OrderRecovery = RefObject<{
  shopKey: string
  rows: Map<number, { postage?: string, issue?: PendingOrder['issue'] }>
} | null>

export type Substitutions = {
  receiptId: number
  editingKey?: string
  choices: Record<string, LotOverride[]>
}

type Operation = 'loading' | 'bulk' | number
type ImportRow = EtsyBulkImportResult['results'][number]

export const maxPostage = 99_999_999.99

export function validPostage(value: string) {
  return /^(?:\d+\.?\d{0,2}|\.\d{1,2})$/.test(value) && Number(value) <= maxPostage
}

function orderFailure(error: unknown): EtsyOrderFailure {
  if (error instanceof ApiError) {
    const parsed = etsyOrderFailureSchema.safeParse(error.body)
    if (parsed.success) return parsed.data
  }
  return {}
}

function requiresReconnect(error: unknown) {
  return error instanceof ApiError && error.status === 409 && orderFailure(error).code === 'etsy_reconnect_required'
}

// Keep structured recovery details only, including for older text-only responses.
function failureDetails({ code, error, message, shortages, missingMappings }: EtsyOrderFailure): EtsyOrderFailure {
  const legacy = error ?? message ?? ''
  if (shortages?.length || /insufficient stock/i.test(legacy)) code = 'insufficient_stock'
  else if (missingMappings?.length || /missing hamper mapping/i.test(legacy)) code = 'missing_mappings'
  else if (/already imported/i.test(legacy)) code = 'already_imported'
  else if (/receipt not found/i.test(legacy)) code = 'receipt_not_found'
  return { code, shortages, missingMappings }
}

export function useOrderImports(onImportComplete: () => void, recovery: OrderRecovery) {
  const [loaded, setPending] = useState<PendingOrder[]>()
  const pending = loaded ?? []
  const [error, setError] = useState<string>()
  const [needsReconnect, setNeedsReconnect] = useState(false)
  const [isHistorical, setHistorical] = useState(false)
  const [substitutions, setSubstitutions] = useState<Substitutions>()
  const [result, setResult] = useState<{ summary: string, warning?: string }>()
  const [operation, setOperation] = useState<Operation>()
  const busy = useRef(false)
  const selected = pending.filter(row => row.selected && row.issue?.code !== 'already_imported')

  useEffect(() => {
    // A failed or cancelled first load must not wipe the previous check.
    if (!loaded || !recovery.current) return
    const { rows } = recovery.current
    rows.clear()
    for (const { order, issue, edited, postage } of loaded) {
      if (issue || edited) rows.set(order.receiptId, {
        issue,
        postage: edited ? postage : undefined,
      })
    }
  }, [loaded, recovery])

  const refresh = useCallback(async () => {
    if (busy.current) return
    busy.current = true
    setOperation('loading')
    setError(undefined)
    try {
      const [orders, tiers] = await Promise.allSettled([etsy.getPendingOrders(), settings.getPostageTiers()])
      if (orders.status === 'rejected') throw orders.reason
      const incoming = orders.value.orders.map(order => {
        const tier = tiers.status === 'fulfilled'
          ? tiers.value?.find(t => Number(t.etsyCharge) === order.shippingCost)
          : undefined
        return { order, postage: Number(tier?.actualCost ?? order.shippingCost).toFixed(2) }
      })
      const saved = recovery.current?.rows
      setNeedsReconnect(false)
      setSubstitutions(draft => draft && incoming.some(row => row.order.receiptId === draft.receiptId) ? draft : undefined)
      setPending(previous => {
        if (!previous) return incoming.map(({ order, postage }) => {
          const row = saved?.get(order.receiptId)
          return {
            order, postage: row?.postage ?? postage, edited: row?.postage !== undefined,
            issue: row?.issue,
          }
        })
        const existing = new Map(previous.map(row => [row.order.receiptId, row]))
        return incoming.map(({ order, postage }) => {
          const row = existing.get(order.receiptId)
          return { ...row, order, postage: row?.edited ? row.postage : postage }
        })
      })
    } catch (err) {
      if (requiresReconnect(err)) setNeedsReconnect(true)
      else setError('Could not load pending orders. Try refreshing again.')
    } finally {
      busy.current = false
      setOperation(undefined)
    }
  }, [recovery])

  useEffect(() => { void refresh() }, [refresh])

  function updateOrder(receiptId: number, changes: Partial<PendingOrder>) {
    setPending(rows => rows?.map(row => row.order.receiptId === receiptId ? { ...row, ...changes } : row))
  }

  async function importOrders(single?: PendingOrder, allocationOverrides?: EtsyOrderImportRequest['allocationOverrides']) {
    if (busy.current || (substitutions && !allocationOverrides)) return
    const rows = single ? [single] : selected
    if (!rows.length || rows.some(row => !validPostage(row.postage))) return
    const orders = rows.map(({ order, postage }) => ({ receiptId: order.receiptId, postageCost: Number(postage) }))
    const receiptId = single?.order.receiptId
    const wasHistorical = rows.some(row => row.issue?.lastAttemptHistorical)
    const warning = isHistorical
      ? ' Stock will not be checked or deducted.'
      : wasHistorical ? ' Historical mode is off. Current stock will be checked and deducted.' : ''
    const subject = single ? `order #${receiptId}` : `${orders.length} selected ${orders.length === 1 ? 'order' : 'orders'}`
    if ((!single || warning) && !confirm(`Import ${subject}?${warning}`)) return

    busy.current = true
    setOperation(receiptId ?? 'bulk')
    setError(undefined)
    try {
      let outcomes: ImportRow[]
      try {
        if (single) {
          const { feeReconciliation, warnings } = await etsy.importOrder({
            receiptId: single.order.receiptId, postageCost: Number(single.postage), isHistorical,
            ...(allocationOverrides && { allocationOverrides }),
          })
          outcomes = [{ receiptId: single.order.receiptId, success: true, feeReconciliation, warnings }]
        } else {
          outcomes = (await etsy.importOrdersBulk({ orders, isHistorical })).results
        }
      } catch (err) {
        // Receipt lookup failed before any order was attempted. Keep retry details intact.
        if (requiresReconnect(err)) {
          setNeedsReconnect(true)
          return
        }
        if (!single) {
          setResult(undefined)
          setError('Could not confirm the import. Refresh orders before trying again.')
          const attempted = new Set(orders.map(order => order.receiptId))
          setPending(previous => previous?.map(row => attempted.has(row.order.receiptId)
            ? { ...row, issue: { ...row.issue, lastAttemptHistorical: isHistorical } }
            : row))
          return
        }
        outcomes = [{ receiptId: single.order.receiptId, success: false, ...orderFailure(err) }]
      }

      setNeedsReconnect(false)
      setSubstitutions(undefined)
      const byId = new Map(outcomes.map(row => [row.receiptId, row]))
      setPending(previous => previous?.flatMap(row => {
        const outcome = byId.get(row.order.receiptId)
        if (!outcome) return [row]
        return outcome.success ? [] : [{ ...row, issue: { ...failureDetails(outcome), lastAttemptHistorical: isHistorical } }]
      }))
      const successes = outcomes.filter(row => row.success)
      const failed = outcomes.length - successes.length
      const statuses = new Set(successes.map(row => row.feeReconciliation?.status))
      const feeUpdates = []
      if (statuses.has('PENDING')) feeUpdates.push('Fees pending – we’ll check automatically')
      if (statuses.has('MANUAL_REVIEW')) feeUpdates.push('Fees need attention in Sales')
      if (statuses.has('PAYMENT_SYNCED')) feeUpdates.push('Payment processing only – fees unverified')
      if (statuses.has('LEDGER_VERIFIED') || statuses.has('STATEMENT_VERIFIED') || statuses.has('MANUALLY_VERIFIED')) {
        feeUpdates.push('Fees checked')
      }
      const summary = single
        ? `${failed ? 'Could not import' : 'Imported'} order #${receiptId}`
        : `Imported ${successes.length} of ${orders.length} ${orders.length === 1 ? 'order' : 'orders'}${failed ? `. ${failed} failed` : ''}`
      const warned = successes.filter(row => row.warnings?.length).map(row => `#${row.receiptId}`)
      setResult({
        summary: [summary, ...feeUpdates].join(' · '),
        warning: warned.length
          ? `An Etsy option couldn’t be matched. ${isHistorical ? 'No stock deducted' : 'Category stock used'} for ${warned.join(', ')}.`
          : undefined,
      })
      if (successes.length) {
        try {
          await onImportComplete()
        } catch {
          setError('The import was saved. Refresh Sales to see the latest figures.')
        }
      }
    } finally {
      busy.current = false
      setOperation(undefined)
    }
  }

  return {
    pending, loaded: loaded !== undefined, selected, error, needsReconnect, result, operation, historical: isHistorical, setHistorical,
    substitutions, setSubstitutions, refresh, updateOrder, importOrders,
    selectAll: () => setPending(rows => rows?.map(row => ({ ...row, selected: true }))),
  }
}
