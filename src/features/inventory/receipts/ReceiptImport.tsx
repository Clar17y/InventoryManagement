import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { CameraIcon, PhotoIcon, XMarkIcon } from '@heroicons/react/24/outline'
import type { InventoryAddReceiptBody } from '#contracts/routes/inventory'
import { inventory } from '../../../lib/api'
import { parseReceipt, type Receipt } from './receiptParser'
import ReceiptReview from './ReceiptReview'
import type { SavedReceipt } from './receiptDraft'

interface Props {
  onBack: () => void
  onClose?: () => void
  onSuccess?: (receipt: SavedReceipt) => void
}

export default function ReceiptImport({ onBack, onClose, onSuccess }: Props) {
  const [photo, setPhoto] = useState('')
  const [text, setText] = useState('')
  const [receipt, setReceipt] = useState<Receipt | null>(null)
  const [progress, setProgress] = useState<number | null>(null)
  const [error, setError] = useState('')
  const [rejected, setRejected] = useState<InventoryAddReceiptBody | null>(null)
  const [status, setStatus] = useState<'editing' | 'saving' | 'retry' | 'saved' | 'conflict'>('editing')
  const scan = useRef<AbortController | null>(null)
  const submitting = useRef(false)
  const [requestId] = useState(() => crypto.randomUUID())
  const locked = status !== 'editing' && status !== 'retry'

  useEffect(() => () => scan.current?.abort(), [])
  useEffect(() => () => {
    if (photo) URL.revokeObjectURL(photo)
  }, [photo])

  function cancelScan() {
    scan.current?.abort()
    setProgress(null)
  }

  async function readPhoto(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    if (!file) return
    event.target.value = ''
    scan.current?.abort()
    const controller = new AbortController()
    const { signal } = controller
    scan.current = controller
    setProgress(0)
    setText('')
    setError('')
    setReceipt(null)
    setPhoto(URL.createObjectURL(file))
    try {
      const { scanReceipt } = await import('../scanReceipt')
      if (signal.aborted) return
      const result = await scanReceipt(file, {
        signal,
        onProgress: fraction => {
          if (!signal.aborted) setProgress(fraction)
        },
      })
      if (signal.aborted) return
      setText(result)
      setReceipt(parseReceipt(result))
    } catch (err) {
      if (!signal.aborted) {
        setError(err instanceof Error && err.message
          ? err.message : 'We couldn’t read this photo. Try a clear, well-lit photo or paste the text below.')
      }
    } finally {
      if (!signal.aborted) setProgress(null)
    }
  }

  async function save(body: InventoryAddReceiptBody) {
    if (submitting.current) return
    submitting.current = true
    setStatus('saving')
    setError('')
    setRejected(null)
    let result
    try {
      result = await inventory.addReceipt(body)
    } catch (err) {
      const failure = err && typeof err === 'object' && 'status' in err ? err : null
      if (failure?.status === 409) {
        setStatus('conflict')
        setError('This receipt was already saved with different details. Close and check your stock before making changes.')
      } else if (failure?.status === 400) {
        submitting.current = false
        setStatus('editing')
        setRejected(body)
        setError('message' in failure && typeof failure.message === 'string' && failure.message
          ? failure.message : 'Check the products and amounts before saving.')
      } else {
        submitting.current = false
        setStatus('retry')
        setError('We couldn’t confirm the save. Retry here to avoid adding stock twice. Check stock before starting another scan.')
      }
      return
    }

    try {
      const totalPence = body.items.reduce((sum, item) => sum + item.totalPence, 0)
      await onSuccess?.({ ...result, totalPence })
      setStatus('saved')
      onClose?.()
    } catch {
      setStatus('saved')
      setError('Stock was saved. Close and refresh to see the latest stock. Don’t add it again.')
    }
  }

  function close() {
    if (status === 'saving') return
    cancelScan()
    if (onClose) onClose()
    else onBack()
  }

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/50 p-2 sm:p-4">
      <div role="dialog" aria-modal="true" aria-label="Scan receipt"
        className="flex max-h-[94dvh] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
        <header className="flex items-center justify-between border-b border-gray-200 px-4 py-3">
          <h2 className="text-xl font-semibold">{receipt ? 'Check receipt' : 'Scan receipt'}</h2>
          <button type="button" className="rounded-lg p-2 hover:bg-gray-100" aria-label="Close"
            disabled={status === 'saving'} onClick={close}>
            <XMarkIcon className="h-5 w-5" />
          </button>
        </header>
        <div className="space-y-4 overflow-y-auto p-4">
          {!receipt && (
            <p className="text-sm text-gray-600">
              Include the whole receipt and total. Your photo stays on this device. Check the items before adding stock.
            </p>
          )}
          {photo && (
            <details className="rounded-xl bg-gray-50 p-3">
              <summary className="cursor-pointer text-sm font-medium text-primary-800">Compare with photo</summary>
              <img src={photo} alt="Receipt for comparison" className="mt-3 w-full rounded-lg" />
            </details>
          )}
          {!receipt && (
            <div className="grid grid-cols-2 gap-2">
              <label className="btn-primary flex cursor-pointer flex-col items-center gap-1 px-2 py-3 text-sm focus-within:ring-2">
                <CameraIcon className="h-6 w-6" />
                {photo ? 'Retake photo' : 'Take photo'}
                <input type="file" className="sr-only" capture="environment" accept="image/*" onChange={readPhoto} />
              </label>
              <label className="btn-secondary flex cursor-pointer flex-col items-center gap-1 px-2 py-3 text-sm focus-within:ring-2">
                <PhotoIcon className="h-6 w-6" />
                Choose photo
                <input type="file" className="sr-only" accept="image/*" onChange={readPhoto} />
              </label>
            </div>
          )}
          {progress !== null && (
            <div className="space-y-2">
              <p role="status">Reading receipt… {Math.round(progress * 100)}%</p>
              <progress className="w-full" aria-label="Reading receipt" max={1} value={progress} />
              <button type="button" className="btn-secondary w-full" onClick={cancelScan}>Cancel scan</button>
            </div>
          )}
          {!receipt && error && <p className="alert-danger" role="alert">{error}</p>}
          {!receipt && progress === null && (
            <div className="space-y-2">
              <label className="block text-sm font-medium">
                Paste or edit receipt text
                <textarea rows={5} value={text} onChange={event => setText(event.target.value)}
                  className="input mt-1 text-base" placeholder="One item and price per line" />
              </label>
              <button type="button" disabled={!text.trim()} className="btn-primary w-full disabled:opacity-50"
                onClick={() => { setError(''); setReceipt(parseReceipt(text)) }}>
                Review items
              </button>
            </div>
          )}
          {receipt && (
            <ReceiptReview receipt={receipt} requestId={requestId} onSave={save} locked={locked}
              saving={status === 'saving'} error={error} rejected={rejected} />
          )}
          {status === 'editing' && (
            <button type="button" className="w-full py-2 text-sm font-medium text-primary-800" onClick={() => {
              cancelScan()
              if (receipt) {
                setReceipt(null)
                setRejected(null)
                setError('')
              }
              else onBack()
            }}>
              {receipt ? 'Discard edits and retake or edit text' : 'Back to Add Stock'}
            </button>
          )}
          {status === 'saved' && !error && <p role="status">Stock added.</p>}
        </div>
      </div>
    </div>
  )
}
