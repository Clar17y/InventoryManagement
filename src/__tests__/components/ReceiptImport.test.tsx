import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import AddStockForm from '../../features/inventory/components/AddStockForm'
import { scanReceipt } from '../../features/inventory/scanReceipt'
import { categories, inventory, products, type Product, type ProductsListResponse } from '../../lib/api'

vi.mock('../../features/inventory/scanReceipt', () => ({ scanReceipt: vi.fn() }))
vi.mock('../../lib/api', () => ({
  categories: { list: vi.fn() },
  products: { list: vi.fn(), getByBarcode: vi.fn() },
  inventory: { addReceipt: vi.fn(), addLot: vi.fn() },
}))
vi.mock('../../components/scanner/BarcodeScanner', () => ({
  default: ({ onScan }: { onScan: (code: string) => void }) =>
    <button onClick={() => onScan('12345678')}>Read barcode</button>,
}))

const tea = { id: 'cl12345678901234567890123', name: 'Tea', unit: 'units', isActive: true } as Product
const soap = { ...tea, id: 'cl12345678901234567890124', name: 'Soap' }
const mockSave = vi.mocked(inventory.addReceipt)
const mockScan = vi.mocked(scanReceipt)
const mockList = vi.mocked(products.list)
const saved = { added: 1, alreadyImported: false }
const file = new File(['local'], 'photo.jpg', { type: 'image/jpeg' })

function page(...items: Product[]): ProductsListResponse {
  return { items, pagination: { page: 1, pageSize: 25, totalItems: items.length, totalPages: 1 } }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { resolve, reject, promise }
}

const button = (name: string | RegExp) => screen.getByRole('button', { name })
const saveButton = () => button(/^Add \d+ receipt lines? to stock/)
const item = (number: number) => within(screen.getByRole('region', { name: 'Item ' + number }))
const input = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } })

function openForm() {
  const user = userEvent.setup()
  const onClose = vi.fn()
  const onSuccess = vi.fn()
  const view = render(<AddStockForm onClose={onClose} onSuccess={onSuccess} />)
  const upload = () => user.upload(screen.getByLabelText('Choose photo'), file)
  return { user, onClose, onSuccess, upload, ...view }
}

async function review(text: string) {
  const form = openForm()
  mockScan.mockResolvedValue(text)
  await form.user.click(button('Scan receipt'))
  expect(screen.getByLabelText('Take photo')).toHaveAttribute('capture', 'environment')
  await form.upload()
  await screen.findByText('Check receipt')
  return form
}

beforeEach(() => {
  vi.resetAllMocks()
  URL.createObjectURL = vi.fn(() => 'blob:preview')
  URL.revokeObjectURL = vi.fn()
  vi.mocked(categories.list).mockResolvedValue([])
  mockList.mockResolvedValue(page(tea, soap))
  mockSave.mockResolvedValue(saved)
})

describe('receipt preview', () => {
  it.each(['Xx', 'xX'])('matches all products from the phone scan with %s and checks the tea before saving', async marker => {
    const breakfastTea = { ...tea, name: 'Breakfast Tea' }
    const honey = { ...soap, name: 'Honey' }
    const shortbread = { ...tea, id: 'cl12345678901234567890125', name: 'Shortbread' }
    mockList.mockResolvedValue(page(breakfastTea, honey, shortbread))
    const original = '2 ' + marker + ' Breakfast Tea 3.00'
    const { user } = await review([
      'CORNER STORE', '01/01/2027 11:45', original, 'Honey 2.49', 'Shortbread 1.25',
      'TOTAL 6.74', 'VISA 6.74', 'THANK YOU FOR SHOPPING',
    ].join('\n'))
    expect(button('Add 3 receipt lines to stock · £6.74')).toBeDisabled()
    expect(await screen.findByText('3 receipt lines · 3 matched')).toBeVisible()
    expect(screen.getByText('1 to check')).toBeVisible()
    expect(screen.getByText('Totals match')).toBeVisible()
    expect(item(1).getByText(original)).toBeVisible()
    expect(item(1).getByText('£1.50 each')).toBeVisible()
    expect(item(1).getByLabelText(/Total paid/)).toHaveValue('3.00')
    expect(saveButton()).toBeDisabled()
    expect(mockSave).not.toHaveBeenCalled()
    await user.click(screen.getByRole('checkbox'))
    await user.click(saveButton())
    expect(mockSave).toHaveBeenCalledExactlyOnceWith({
      requestId: expect.any(String),
      items: [
        { productId: breakfastTea.id, quantity: 2, totalPence: 300 },
        { productId: honey.id, quantity: 1, totalPence: 249 },
        { productId: shortbread.id, quantity: 1, totalPence: 125 },
      ],
    })
  })

  it('edits, removes and confirms stock with exact pence and invalidates confirmation after any edit', async () => {
    const { user, onSuccess, onClose, unmount } = await review('2 x TEA 1.50 3.00\nMINTS 0.75\nTOTAL 3.75')
    expect(mockScan).toHaveBeenCalledWith(file, expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(screen.getByAltText('Receipt for comparison')).toHaveAttribute('src', 'blob:preview')
    expect(await screen.findByText('Tea')).toBeVisible()
    expect(item(1).getByText('2 x TEA 1.50 3.00')).toBeVisible()
    const qty = item(1).getByLabelText(/Quantity/)
    expect(qty).toHaveValue('2')
    expect(item(1).getByLabelText(/Total paid/)).toHaveValue('3.00')
    expect(saveButton()).toBeDisabled()
    expect(screen.getByText('2 receipt lines · 1 to match')).toBeVisible()
    await user.click(item(2).getByText('Remove'))
    expect(screen.getByText('£0.75 below receipt total of £3.75')).toBeVisible()
    input(qty, '0')
    expect(screen.getByText('1 to check')).toBeVisible()
    expect(screen.getByRole('checkbox')).toBeDisabled()
    input(qty, '2.5')
    const paid = item(1).getByLabelText(/Total paid/)
    input(paid, '2.001')
    expect(saveButton()).toBeDisabled()
    expect(screen.queryByText(/below receipt total/)).toBeNull()
    input(paid, '4.00')
    expect(screen.getByText('£0.25 above receipt total of £3.75')).toBeVisible()
    input(paid, '2.25')
    expect(screen.getByText('£0.90 each')).toBeVisible()
    await user.click(screen.getByRole('checkbox'))
    expect(saveButton()).toBeEnabled()
    await user.click(item(1).getByText('Add expiry'))
    expect(item(1).getByLabelText(/Expiry date/)).toBeVisible()
    input(item(1).getByLabelText(/Expiry date/), '2027-02-01')
    expect(screen.getByRole('checkbox')).not.toBeChecked()
    expect(saveButton()).toBeDisabled()
    expect(mockSave).not.toHaveBeenCalled()
    await user.click(screen.getByRole('checkbox'))
    await user.click(button('Add 1 receipt line to stock · £2.25'))
    expect(mockSave).toHaveBeenCalledExactlyOnceWith({
      requestId: expect.any(String),
      items: [{ productId: tea.id, quantity: 2.5, totalPence: 225, expiresAt: '2027-02-01T23:59:59.999Z' }],
    })
    expect(inventory.addLot).not.toHaveBeenCalled()
    expect(onSuccess).toHaveBeenCalledExactlyOnceWith({ added: 1, alreadyImported: false, totalPence: 225 })
    expect(onClose).toHaveBeenCalledTimes(1)
    unmount()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview')
  })

  it('keeps repeated items, searches once per name and lets the user pair an ambiguous line by barcode', async () => {
    mockList.mockResolvedValue(page(tea, soap, { ...soap, id: 'cl12345678901234567890125' }))
    vi.mocked(products.getByBarcode).mockResolvedValue(soap)
    const { user } = await review('Tea 1.50\nTEA 2.00\nSoap 1.20\nTOTAL 4.70')
    await waitFor(() => expect(screen.getAllByText('Tea')).toHaveLength(2))
    expect(mockList.mock.calls.filter(([params]) => params?.search)).toHaveLength(2)
    expect(mockList).toHaveBeenCalledWith({ search: 'tea', page: 1, pageSize: 25 }, { signal: expect.any(AbortSignal) })
    expect(saveButton()).toBeDisabled()
    await user.click(item(3).getByLabelText('Scan product barcode'))
    await user.click(button('Read barcode'))
    expect(products.getByBarcode).toHaveBeenCalledWith('12345678')
    await user.click(saveButton())
    expect(mockSave.mock.calls[0]?.[0].items).toEqual([
      { productId: tea.id, quantity: 1, totalPence: 150 },
      { productId: tea.id, quantity: 1, totalPence: 200 },
      { productId: soap.id, quantity: 1, totalPence: 120 },
    ])
  })

  it('accepts a handheld barcode for a till label and preserves its quantity and line total', async () => {
    vi.mocked(products.getByBarcode).mockResolvedValue(tea)
    const { user } = await review('BLEND 2 x 1.50 3.00\nTOTAL 3.00')
    const input = item(1).getByRole('searchbox')
    await user.type(input, '0001234567890{Enter}')
    expect(await item(1).findByText('Tea')).toBeVisible()
    expect(products.getByBarcode).toHaveBeenCalledExactlyOnceWith('0001234567890')
    expect(mockSave).not.toHaveBeenCalled()
    await user.click(saveButton())
    expect(mockSave.mock.calls[0]?.[0].items).toEqual([{ productId: tea.id, quantity: 2, totalPence: 300 }])
  })

  it('does not overwrite a manual selection or restore a removed row after a delayed match', async () => {
    const pending = deferred<ProductsListResponse>()
    mockList.mockImplementation(params => params?.search === 'tea' ? pending.promise : Promise.resolve(page(soap)))
    const { user } = await review('Tea 1.50\nTea 1.50\nTOTAL 3.00')
    await user.click(item(1).getByRole('searchbox'))
    await user.click(await screen.findByLabelText('Select Soap'))
    await user.click(item(2).getByText('Remove'))
    await user.click(screen.getByRole('checkbox'))
    expect(saveButton()).toBeEnabled()
    await act(async () => pending.resolve(page(tea)))
    expect(screen.getByText('Soap')).toBeVisible()
    expect(screen.queryByText('Tea')).toBeNull()
    expect(screen.getAllByRole('region')).toHaveLength(1)
    expect(saveButton()).toBeEnabled()
  })

  it('requires a check for measured quantities and unreliable prices even when the printed total matches', async () => {
    mockList.mockResolvedValue(page({ ...tea, unit: 'kg' }))
    const { user } = await review('TEA 2 x 1.20 2.00\nTOTAL 2.00')
    expect(await screen.findByText(/Enter stock in kg/)).toBeVisible()
    expect(screen.getByText('£1.00 per kg')).toBeVisible()
    expect(screen.getByText(/Check the quantity and total/)).toBeVisible()
    expect(saveButton()).toBeDisabled()
    await user.click(screen.getByRole('checkbox'))
    expect(saveButton()).toBeEnabled()
  })

  it('requires review of a bare count even after matching the product and total', async () => {
    const { user } = await review('2 TEA 3.00\nTOTAL 3.00')
    await user.click(item(1).getByRole('searchbox'))
    await user.click(await screen.findByLabelText('Select Tea'))
    expect(screen.getByText(/first number is the quantity/)).toBeVisible()
    expect(saveButton()).toBeDisabled()
    input(item(1).getByLabelText(/Quantity/), '2')
    expect(screen.getByText('£1.50 each')).toBeVisible()
    await user.click(screen.getByRole('checkbox'))
    await user.click(saveButton())
    expect(mockSave.mock.calls[0]?.[0].items).toEqual([{ productId: tea.id, quantity: 2, totalPence: 300 }])
  })

  it('explains where stock in an archived category remains visible and asks for a check', async () => {
    mockList.mockResolvedValue(page({ ...tea, category: { name: 'Tea blends', isActive: false } } as Product))
    const { user } = await review('Tea 3.00\nTOTAL 3.00')
    expect(await screen.findByText(/Tea blends is archived/)).toBeVisible()
    expect(saveButton()).toBeDisabled()
    await user.click(screen.getByRole('checkbox'))
    expect(saveButton()).toBeEnabled()
  })

  it('keeps subpenny costs visible and asks for a check without a receipt total', async () => {
    const { user } = await review('TEA 1.00')
    await screen.findByText('Tea')
    expect(screen.getByText('No clear receipt total.')).toBeVisible()
    const qty = item(1).getByLabelText(/Quantity/)
    input(qty, '8')
    expect(screen.getByText('£0.125 each')).toBeVisible()
    input(qty, '3')
    expect(screen.getByText('£0.3333 each')).toBeVisible()
    expect(saveButton()).toBeDisabled()
    await user.click(screen.getByRole('checkbox'))
    expect(saveButton()).toBeEnabled()
  })

  it('recovers from unreadable text by adding a missing line', async () => {
    const { user } = await review('??\nTOTAL £1.00\nTOTAL 2.00')
    expect(screen.getByText(/No items to add/)).toBeVisible()
    expect(screen.getByText(/Conflicting receipt totals/)).toBeVisible()
    await user.click(button('Add missing item'))
    await user.click(item(1).getByRole('searchbox'))
    await user.click(await screen.findByLabelText('Select Soap'))
    input(item(1).getByLabelText(/Total paid/), '1.00')
    expect(saveButton()).toBeDisabled()
    await user.click(screen.getByRole('checkbox'))
    expect(saveButton()).toBeEnabled()
  })
})

describe('scan lifecycle', () => {
  it('ignores a pending handheld lookup and an old scan after replacing a photo', async () => {
    const barcode = deferred<Product>()
    const scan = deferred<string>()
    vi.mocked(products.getByBarcode).mockReturnValue(barcode.promise)
    mockScan.mockReturnValueOnce(scan.promise).mockResolvedValueOnce('TEA 1.50')
    const { user, upload } = openForm()
    await user.type(screen.getByLabelText(/handheld scanner/), '123{Enter}')
    await user.click(button('Scan receipt'))
    await upload()
    await waitFor(() => expect(mockScan).toHaveBeenCalledTimes(1))
    const options = mockScan.mock.calls[0]![1]
    act(() => options.onProgress?.(0.6))
    expect(screen.getByRole('progressbar')).toHaveAttribute('value', '0.6')
    await upload()
    expect(options.signal.aborted).toBe(true)
    await screen.findByText('Tea')
    await act(async () => { barcode.resolve(soap); scan.resolve('SOAP 1.20') })
    expect(screen.getByText('Tea')).toBeVisible()
    expect(screen.queryByText('Soap')).toBeNull()
    expect(mockSave).not.toHaveBeenCalled()
  })

  it('aborts on cancellation and unmount and ignores late results', async () => {
    const scan = deferred<string>()
    mockScan.mockReturnValue(scan.promise)
    const { user, upload, unmount, onClose } = openForm()
    await user.click(button('Scan receipt'))
    await upload()
    await waitFor(() => expect(mockScan).toHaveBeenCalledTimes(1))
    await user.click(button('Cancel scan'))
    expect(mockScan.mock.calls[0]![1].signal.aborted).toBe(true)
    await upload()
    await waitFor(() => expect(mockScan).toHaveBeenCalledTimes(2))
    await user.click(button('Close'))
    expect(onClose).toHaveBeenCalledOnce()
    expect(mockScan.mock.calls[1]![1].signal.aborted).toBe(true)
    await upload()
    await waitFor(() => expect(mockScan).toHaveBeenCalledTimes(3))
    unmount()
    expect(mockScan.mock.calls[2]![1].signal.aborted).toBe(true)
    await act(async () => scan.resolve('TEA £1.00'))
    expect(mockSave).not.toHaveBeenCalled()
  })

  it('offers another photo or pasted text after an OCR failure', async () => {
    mockScan.mockRejectedValueOnce(new Error('Choose a photo under 20 MB.')).mockResolvedValueOnce('TEA 1.50')
    const { user, upload } = openForm()
    await user.click(button('Scan receipt'))
    await upload()
    expect(await screen.findByRole('alert')).toHaveTextContent(/under 20 MB/)
    await user.upload(screen.getByLabelText('Retake photo'), file)
    await screen.findByText('Tea')
    await user.click(button(/Discard edits/))
    input(screen.getByLabelText(/Paste or edit/), 'SOAP £1.20')
    await user.click(button('Review items'))
    expect(await screen.findByText('Soap')).toBeVisible()
    expect(mockSave).not.toHaveBeenCalled()
  })
})

describe('atomic save', () => {
  it('shows the rejected product, requires a correction and saves the corrected draft', async () => {
    const message = 'The product on line 1 is no longer available. Choose another product.'
    mockSave.mockRejectedValueOnce(Object.assign(new Error(message), { status: 400 }))
    const { user, onSuccess } = await review('2 x Tea 3.00\nTOTAL 3.00')
    await screen.findByText('Tea')
    await user.click(screen.getByRole('checkbox'))
    await user.click(saveButton())
    expect(screen.getByRole('alert')).toHaveTextContent(message)
    expect(screen.queryByText(/Retry here/)).toBeNull()
    expect(saveButton()).toBeDisabled()
    expect(onSuccess).not.toHaveBeenCalled()
    input(item(1).getByLabelText(/Total paid/), '3.0')
    await user.click(screen.getByRole('checkbox'))
    expect(screen.getByRole('alert')).toHaveTextContent(message)
    expect(saveButton()).toBeDisabled()
    await user.click(item(1).getByText('Change'))
    await user.click(item(1).getByRole('searchbox'))
    await user.click(await screen.findByLabelText('Select Soap'))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('checkbox')).not.toBeChecked()
    await user.click(screen.getByRole('checkbox'))
    await user.click(saveButton())
    expect(mockSave).toHaveBeenCalledTimes(2)
    expect(mockSave.mock.calls[1]![0]).toEqual({
      requestId: mockSave.mock.calls[0]![0].requestId,
      items: [{ productId: soap.id, quantity: 2, totalPence: 300 }],
    })
    expect(onSuccess).toHaveBeenCalledOnce()
  })

  it('freezes changes and closing, guards double clicks and retries the same request after an ambiguous failure', async () => {
    const save = deferred<typeof saved>()
    mockSave.mockReturnValueOnce(save.promise).mockResolvedValueOnce({ ...saved, alreadyImported: true })
    const { user, onSuccess, onClose } = await review('Tea £1.50\nTOTAL 1.50')
    await screen.findByText('Tea')
    await user.dblClick(saveButton())
    expect(mockSave).toHaveBeenCalledTimes(1)
    expect(item(1).getByLabelText(/Quantity/)).toBeDisabled()
    expect(item(1).getByText('Remove')).toBeDisabled()
    expect(button('Close')).toBeDisabled()
    expect(button(/Saving stock/)).toBeDisabled()
    await act(async () => save.reject(new Error('Timeout')))
    expect(screen.getByRole('alert')).toHaveTextContent(/Retry here/)
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    await user.click(saveButton())
    expect(mockSave).toHaveBeenCalledTimes(2)
    expect(mockSave.mock.calls[1]).toEqual(mockSave.mock.calls[0])
    expect(onSuccess).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('preserves the key across edits and blocks a new save after conflict', async () => {
    mockSave.mockRejectedValueOnce(new Error()).mockRejectedValueOnce({ status: 409 })
    const { user, onSuccess } = await review('Tea 1.50\nTOTAL 1.50')
    await screen.findByText('Tea')
    await user.click(saveButton())
    input(item(1).getByLabelText(/Quantity/), '3')
    await user.click(saveButton())
    expect(mockSave.mock.calls[1]![0].requestId).toEqual(mockSave.mock.calls[0]![0].requestId)
    expect(screen.getByRole('alert')).toHaveTextContent(/already saved/)
    expect(saveButton()).toBeDisabled()
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it('distinguishes a failed refresh from an import failure', async () => {
    const { user, onSuccess, onClose } = await review('Tea £1.50\nTOTAL 1.50')
    onSuccess.mockRejectedValueOnce(new Error('Reload failed'))
    await screen.findByText('Tea')
    await user.click(saveButton())
    expect(screen.getByRole('alert')).toHaveTextContent(/Stock was saved/)
    expect(saveButton()).toBeDisabled()
    await user.click(button('Close'))
    expect(onClose).toHaveBeenCalledOnce()
    expect(mockSave).toHaveBeenCalledOnce()
  })
})
