import { useEffect, useRef, useState } from 'react'
import { ArrowPathIcon, LinkIcon, XMarkIcon } from '@heroicons/react/24/outline'
import { etsy, type EtsyStatus } from '../../../lib/api'
import { useOrderImports, validPostage, type OrderRecovery } from '../hooks/useOrderImports'
import EtsyFeeReconciliationPanel from './EtsyFeeReconciliationPanel'
import EtsyPendingOrdersList from './EtsyPendingOrdersList'

interface EtsyOrdersSyncPanelProps {
  isOpen: boolean
  onClose: () => void
  onImportComplete: () => void
  registerFeeSummaryRefresh?: (refresh: (() => Promise<void>) | null) => void
}

export default function EtsyOrdersSyncPanel(props: EtsyOrdersSyncPanelProps) {
  const recovery = useRef<OrderRecovery['current']>(null)
  return props.isOpen ? <OpenPanel {...props} recovery={recovery} /> : null
}

function OpenPanel(props: EtsyOrdersSyncPanelProps & { recovery: OrderRecovery }) {
  const { recovery } = props
  const [status, setStatus] = useState<EtsyStatus>()
  const [error, setError] = useState<string>()
  const [accountBusy, setAccountBusy] = useState(false)

  useEffect(() => {
    let cancelled = false
    etsy.getStatus().then(data => {
      if (cancelled) return
      const shopKey = data.connected && data.shopId &&
        JSON.stringify([data.shopId, data.userId, data.loginName, !!data.mockMode])
      if (!shopKey) recovery.current = null
      else if (recovery.current?.shopKey !== shopKey) recovery.current = { shopKey, rows: new Map() }
      setStatus(data)
    }).catch(() => {
      if (!cancelled) {
        setError('Could not check the Etsy connection. Reopen Etsy Sync to try again.')
      }
    })
    return () => { cancelled = true }
  }, [recovery])

  async function connect() {
    setAccountBusy(true)
    setError(undefined)
    try {
      const { authUrl } = await etsy.initiateAuth()
      window.location.href = authUrl
    } catch {
      setError('Could not connect to Etsy. Please try again.')
      setAccountBusy(false)
    }
  }

  async function disconnect() {
    if (!confirm('Disconnect from Etsy? You will need to reconnect to sync again.')) return
    setAccountBusy(true)
    setError(undefined)
    try {
      await etsy.disconnect()
      recovery.current = null
      setStatus({ connected: false })
    } catch {
      setError('Could not disconnect from Etsy. Please try again.')
    } finally {
      setAccountBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 m-0! bg-black/50 z-50 flex justify-end">
      <div className="bg-white w-full max-w-2xl h-full overflow-y-auto animate-slide-in-right [&_button:disabled]:opacity-50">
        {error && <div role="alert" className="alert-danger m-4">{error}</div>}
        {status?.connected ? (
          <ConnectedOrders {...props} status={status} connect={connect} disconnect={disconnect} accountBusy={accountBusy} />
        ) : (
          <>
            <Header onClose={props.onClose} disabled={accountBusy} />
            <div className="text-center p-6">
              {!status ? (
                !error && <p role="status">Loading Etsy status…</p>
              ) : (
                <>
                  <LinkIcon className="h-12 w-12 text-gray-300 mx-auto mb-4" />
                  <h3 className="text-lg font-medium mb-2">Connect to Etsy</h3>
                  <p className="text-sm text-gray-500 mb-6">Connect your Etsy shop to import pending orders as sales.</p>
                  <button onClick={connect} disabled={accountBusy} className="btn-primary">Connect Etsy Shop</button>
                </>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}

function Header({ onClose, disabled, connected }: { onClose: () => void, disabled?: boolean, connected?: boolean }) {
  return (
    <div className="flex justify-between items-center gap-2 px-4 py-2">
      <h2 className="text-lg font-semibold">Etsy Sync</h2>
      {connected && <span className="px-2 py-0.5 text-xs rounded-full bg-green-100 text-green-700">Connected</span>}
      <button type="button" onClick={onClose} disabled={disabled} className="ml-auto p-2 hover:bg-gray-100 rounded-lg" aria-label="Close">
        <XMarkIcon className="h-5 w-5 text-gray-500" />
      </button>
    </div>
  )
}

function jumpTo(id: string) {
  const target = document.getElementById(id)
  target?.focus({ preventScroll: true })
  target?.scrollIntoView?.({ block: 'start' })
}

function ConnectedOrders({
  status, connect, disconnect, accountBusy, onClose, onImportComplete, registerFeeSummaryRefresh, recovery,
}: EtsyOrdersSyncPanelProps & {
  status: EtsyStatus, connect: () => void, disconnect: () => void, accountBusy: boolean, recovery: OrderRecovery
}) {
  const imports = useOrderImports(onImportComplete, recovery)
  const { pending, selected, result, historical, operation, substitutions, error, needsReconnect } = imports
  const problems = pending.filter(row => row.issue)
  const busy = operation !== undefined || accountBusy
  const locked = busy || !!substitutions
  const invalid = selected.find(row => !validPostage(row.postage))

  return (
    <>
      <div className="sticky top-0 z-10 bg-white border-b border-gray-200">
        <Header connected={!needsReconnect} onClose={onClose} disabled={busy && operation !== 'loading'} />
        {needsReconnect && (
          <div role="alert" className="px-4 py-2 bg-amber-50 text-amber-900 text-sm">
            <p className="mb-2">Reconnect the same Etsy shop to load orders and resume automatic fee checks.</p>
            <button type="button" onClick={connect} disabled={busy} className="btn-primary">Connect Etsy Shop</button>
          </div>
        )}
        <div role="status" className="text-sm">
          {result && <p className="px-4 pb-2 font-medium">{result.summary}</p>}
          {result?.warning && (
            <p className="max-h-16 overflow-y-auto bg-blue-50 text-blue-900 px-4 py-1" tabIndex={0}>{result.warning}</p>
          )}
          {problems.length > 0 && (
            <button
              type="button"
              className="w-full text-left bg-amber-50 text-amber-900 font-medium px-4 py-2 underline"
              onClick={() => jumpTo(`etsy-order-${substitutions?.receiptId ?? problems[0]?.order.receiptId}`)}
            >
              {substitutions ? `Finish substitutions for #${substitutions.receiptId}` :
                `${problems.length} ${problems.length === 1 ? 'order needs' : 'orders need'} attention`}
            </button>
          )}
        </div>
        {error && <p role="alert" className="px-4 pb-2 text-sm text-red-800">{error}</p>}
      </div>
      <div className="p-4 space-y-4">
        <div className="flex items-center justify-between gap-3 text-sm">
          <div className="min-w-0 break-words">
            <div className="font-medium">{status.shopName}</div>
            {status.loginName && (
              <div className="text-xs text-gray-600">Account: {status.loginName}{status.isDefault ? ' (default)' : ''}</div>
            )}
          </div>
          <button disabled={locked} onClick={disconnect} className="text-red-700">Disconnect</button>
        </div>
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <h3 className="font-semibold">Pending orders{imports.loaded && ` (${pending.length})`}</h3>
          <button type="button" onClick={() => jumpTo('etsy-fees')} className="text-primary-700 text-sm underline">Review fees</button>
        </div>
        <label className={`flex items-start gap-3 rounded-lg p-3 text-sm ${historical ? 'bg-amber-100 text-amber-900' : 'bg-gray-50'}`}>
          <input
            type="checkbox" className="mt-1 rounded" checked={historical} disabled={locked}
            onChange={event => imports.setHistorical(event.target.checked)}
          />
          <span>
            <strong>Historical orders only</strong>
            <span className="block">Skip stock checks and deductions for all imports and retries. Use only for past orders already accounted for.</span>
          </span>
        </label>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <button onClick={imports.refresh} disabled={busy || (!!substitutions && !needsReconnect)} className="btn-secondary flex items-center gap-1">
            <ArrowPathIcon className={`h-4 w-4 ${operation === 'loading' ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          {pending.length > 0 && (
            <button onClick={imports.selectAll} disabled={locked} className="px-2 py-2 text-primary-700">Select All</button>
          )}
          <button
            onClick={() => imports.importOrders()}
            disabled={locked || needsReconnect || !selected.length || !!invalid}
            className="btn-primary grow"
          >
            {operation === 'bulk' ? 'Importing…' : `Import Selected (${selected.length})`}
          </button>
        </div>
        {invalid && <p className="text-sm text-red-800">Check postage for order #{invalid.order.receiptId}.</p>}
        {operation === 'loading' && <p role="status">Loading orders…</p>}
        {pending.length > 0 || (imports.loaded && !needsReconnect && !error && !busy) ? (
          <EtsyPendingOrdersList imports={imports} busy={busy || needsReconnect} />
        ) : null}
        <div id="etsy-fees" tabIndex={-1} className="scroll-mt-48">
          <EtsyFeeReconciliationPanel onImportComplete={onImportComplete} registerSummaryRefresh={registerFeeSummaryRefresh} />
        </div>
      </div>
    </>
  )
}
