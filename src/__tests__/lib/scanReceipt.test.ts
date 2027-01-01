import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { scanReceipt } from '../../features/inventory/scanReceipt'

const createWorker = vi.hoisted(() => vi.fn())
vi.mock('tesseract.js', () => ({
  createWorker,
  OEM: { LSTM_ONLY: 1 },
  PSM: { SINGLE_BLOCK: '6' },
}))

const photo = new File(['synthetic image'], 'receipt.jpg', { type: 'image/jpeg' })
const bitmap = { width: 4000, height: 3000, close: vi.fn() }
const decode = vi.fn()
const drawImage = vi.fn()
const worker = { setParameters: vi.fn(), recognize: vi.fn(), terminate: vi.fn() }

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('createImageBitmap', decode.mockResolvedValue(bitmap))
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    fillRect: vi.fn(), drawImage,
  } as unknown as CanvasRenderingContext2D)
  createWorker.mockResolvedValue(worker)
  worker.recognize.mockResolvedValue({ data: { text: '  Milk 1.00\nTOTAL 1.00\n' } })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('local receipt scanner', () => {
  it('bounds the camera image, loads local assets and releases the worker on success', async () => {
    const onProgress = vi.fn()
    const result = await scanReceipt(photo, { signal: new AbortController().signal, onProgress })
    expect(result).toBe('Milk 1.00\nTOTAL 1.00')
    expect(decode).toHaveBeenCalledWith(photo)
    const canvas = worker.recognize.mock.calls[0]![0] as HTMLCanvasElement
    expect(canvas.width * canvas.height).toBeLessThanOrEqual(4_000_000)
    expect(canvas.width / canvas.height).toBeCloseTo(4 / 3)
    expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 0, canvas.width, canvas.height)
    expect(bitmap.close).toHaveBeenCalledTimes(1)
    expect(createWorker).toHaveBeenCalledWith('eng', 1, expect.objectContaining({
      workerPath: '/ocr/worker.min.js', corePath: '/ocr', langPath: '/ocr', workerBlobURL: false,
    }))
    expect(worker.terminate).toHaveBeenCalledTimes(1)
    expect(worker.recognize).toHaveBeenCalledTimes(1)
    createWorker.mock.calls[0]![2].logger({ status: 'recognizing text', progress: 0.5 })
    expect(onProgress).not.toHaveBeenCalled()
  })

  it('rejects non-photos, empty, large and unreadable files before starting OCR', async () => {
    const options = { signal: new AbortController().signal }
    const large = new File(['image'], 'large.jpg', { type: 'image/jpeg' })
    Object.defineProperty(large, 'size', { value: 21 * 1024 * 1024 })
    await expect(scanReceipt(large, options)).rejects.toThrow('20 MB')
    await expect(scanReceipt(new File(['invalid'], 'file.pdf'), options)).rejects.toThrow('photo')
    await expect(scanReceipt(new File([], 'empty.png', { type: 'image/png' }), options)).rejects.toThrow('photo')
    expect(decode).not.toHaveBeenCalled()
    decode.mockRejectedValueOnce(new Error('bad format'))
    await expect(scanReceipt(photo, options)).rejects.toThrow('open this photo')
    expect(createWorker).not.toHaveBeenCalled()
  })

  it('uses a second scan when it recovers a missed price and matches the original printed total', async () => {
    const recovered = '2 x Tea 3.00\nHoney 2.49\nTOTAL 5.49'
    worker.recognize
      .mockResolvedValueOnce({ data: { text: '2 x Tea S200\nHoney 2.49\nTOTAL 5.49' } })
      .mockResolvedValueOnce({ data: { text: recovered } })
    expect(await scanReceipt(photo, { signal: new AbortController().signal })).toBe(recovered)
    expect(worker.recognize).toHaveBeenCalledTimes(2)
    expect(worker.terminate).toHaveBeenCalledTimes(1)
  })

  it('does not hide a discrepancy by accepting a different total or dropping items', async () => {
    const original = 'Tea 3.00\nHoney 2.49\nTOTAL 5.99'
    worker.recognize
      .mockResolvedValueOnce({ data: { text: original } })
      .mockResolvedValueOnce({ data: { text: 'Tea 3.00\nHoney 2.49\nTOTAL 5.49' } })
    expect(await scanReceipt(photo, { signal: new AbortController().signal })).toBe(original)
    expect(worker.terminate).toHaveBeenCalledTimes(1)
  })

  it('cancels while the language loads and terminates even a late worker', async () => {
    const controller = new AbortController()
    let finish!: (value: typeof worker) => void
    createWorker.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const reading = scanReceipt(photo, { signal: controller.signal })
    await vi.waitFor(() => expect(createWorker).toHaveBeenCalledTimes(1))
    controller.abort()
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' })
    finish(worker)
    await vi.waitFor(() => expect(worker.terminate).toHaveBeenCalledTimes(1))
    expect(worker.recognize).not.toHaveBeenCalled()
  })

  it('stops an in-flight scan and ignores later progress', async () => {
    worker.recognize.mockReturnValueOnce(new Promise(() => {}))
    const controller = new AbortController()
    const onProgress = vi.fn()
    const reading = scanReceipt(photo, { signal: controller.signal, onProgress })
    await vi.waitFor(() => expect(worker.recognize).toHaveBeenCalled())
    const { logger } = createWorker.mock.calls[0]![2]
    logger({ status: 'recognizing text', progress: 0.25 })
    controller.abort()
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' })
    logger({ status: 'recognizing text', progress: 1 })
    expect(onProgress).toHaveBeenCalledExactlyOnceWith(0.2)
    expect(worker.terminate).toHaveBeenCalledTimes(1)
  })

  it('times out a stalled scan without asking the user to wait indefinitely', async () => {
    vi.useFakeTimers()
    worker.recognize.mockReturnValueOnce(new Promise(() => {}))
    const reading = scanReceipt(photo, { signal: new AbortController().signal })
    await vi.waitFor(() => expect(worker.recognize).toHaveBeenCalled())
    const failure = expect(reading).rejects.toThrow('too long')
    await vi.advanceTimersByTimeAsync(90_000)
    await failure
    expect(worker.terminate).toHaveBeenCalledTimes(1)
  })

  it('surfaces worker initialization errors even when the library leaves its promise pending', async () => {
    createWorker.mockImplementationOnce((_lang, _mode, options) => {
      options.errorHandler('language load failure')
      return new Promise(() => {})
    })
    await expect(scanReceipt(photo, { signal: new AbortController().signal })).rejects.toThrow('Try again')
    expect(worker.recognize).not.toHaveBeenCalled()
  })
})
