import type { Worker } from 'tesseract.js'
import { parseReceipt } from './receipts/receiptParser'

interface ScanOptions {
  signal: AbortSignal
  onProgress?: (fraction: number) => void
}

// Decode the photo's orientation and bound the bitmap sent to the OCR worker.
async function preparePhoto(file: File, enhance: boolean): Promise<HTMLCanvasElement> {
  if (!file.size || !file.type.startsWith('image/') || file.type === 'image/svg+xml') {
    throw new Error('Choose a photo of the receipt, such as a JPEG or PNG.')
  }
  if (file.size > 20 * 1024 * 1024) {
    throw new Error('Choose a photo under 20 MB. Try cropping it to just the receipt.')
  }
  let image: ImageBitmap | undefined
  try {
    image = await createImageBitmap(file)
    const { width, height } = image
    // Small till print and faint decimal points benefit from extra resolution.
    const scale = Math.min(enhance ? 1.5 : 1, 3600 / Math.max(width, height), Math.sqrt(4_000_000 / (width * height)))
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(width * scale)
    canvas.height = Math.round(height * scale)
    const context = canvas.getContext('2d')
    if (!context || !canvas.width || !canvas.height) throw new Error('Invalid image')
    context.fillStyle = '#fff'
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.imageSmoothingQuality = 'high'
    if (enhance) context.filter = 'contrast(145%) grayscale(100%)'
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    return canvas
  } catch {
    throw new Error('We couldn’t open this photo. Try a JPEG or PNG, or paste the receipt text.')
  } finally {
    image?.close()
  }
}

function totalsAgree(receipt: ReturnType<typeof parseReceipt>) {
  return receipt.lines.length > 0 && receipt.totalPence !== null &&
    receipt.lines.reduce((sum, line) => sum + line.totalPence, 0) === receipt.totalPence
}

/** The photo only travels from the page to a local Web Worker. */
export async function scanReceipt(file: File, { signal, onProgress }: ScanOptions): Promise<string> {
  signal.throwIfAborted()
  let worker: Worker | undefined
  let finished = false
  let stop!: (reason: Error) => void
  const stopped = new Promise<never>((_, reject) => { stop = reject })
  const cancel = () => stop(new DOMException('Scan cancelled', 'AbortError'))
  const timeout = setTimeout(() => stop(new Error('The scan took too long. Try a smaller photo or paste the text.')), 90_000)
  signal.addEventListener('abort', cancel, { once: true })

  async function read() {
    const photo = await preparePhoto(file, true)
    let retrying = false
    const { createWorker, OEM, PSM } = await import('tesseract.js')
    if (finished) return ''
    const assets = `${import.meta.env.BASE_URL}ocr`
    const scanner = await createWorker('eng', OEM.LSTM_ONLY, {
      workerPath: `${assets}/worker.min.js`,
      corePath: assets,
      langPath: assets,
      workerBlobURL: false,
      errorHandler: () => stop(new Error('The scanner couldn’t read this photo. Try again or paste the receipt text.')),
      logger: ({ status, progress }) => {
        if (!finished && status === 'recognizing text') {
          onProgress?.(retrying ? 0.8 + progress * 0.2 : progress * 0.8)
        }
      },
    })
    // The library only exposes the worker after it has loaded the language files.
    if (finished) {
      await scanner.terminate()
      return ''
    }
    worker = scanner
    await scanner.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK, user_defined_dpi: '300' })
    if (finished) return ''
    const result = await scanner.recognize(photo, { rotateAuto: true })
    const text = result.data.text.trim()
    const first = parseReceipt(text)
    // Resampling can obscure decimal points on some devices. If the receipt
    // doesn't add up, try the unfiltered photo. Never combine guessed amounts.
    if (!finished && !first.adjustments && !first.conflictingTotals && !totalsAgree(first)) {
      retrying = true
      const original = await preparePhoto(file, false)
      if (finished) return ''
      const alternate = (await scanner.recognize(original, { rotateAuto: true })).data.text.trim()
      const second = parseReceipt(alternate)
      if (second.lines.length >= first.lines.length && totalsAgree(second) &&
          (first.totalPence === null || first.totalPence === second.totalPence)) return alternate
    }
    return text
  }

  try {
    return await Promise.race([read(), stopped])
  } finally {
    finished = true
    clearTimeout(timeout)
    signal.removeEventListener('abort', cancel)
    await worker?.terminate()
  }
}
