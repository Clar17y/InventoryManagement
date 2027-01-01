import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { render } from '../utils/test-utils'

vi.stubGlobal('confirm', vi.fn(() => true))

vi.mock('../../features/inventory/components/AddStockForm', () => ({
  default: ({ onSuccess, onClose }: { onSuccess: () => void, onClose: () => void }) => (
    <div>
      <button onClick={() => { onSuccess(); onClose() }}>Save stock</button>
      <button onClick={onClose}>Close stock</button>
    </div>
  ),
}))

vi.mock('../../lib/api', () => ({
  etsy: {
    getStatus: vi.fn(),
    initiateAuth: vi.fn(),
    disconnect: vi.fn(),
    getPendingOrders: vi.fn(),
    importOrder: vi.fn(),
    importOrdersBulk: vi.fn(),
    getFeeReconciliationSummary: vi.fn(),
    previewPaymentFees: vi.fn(),
    applyPaymentFees: vi.fn(),
    previewStatementFees: vi.fn(),
    applyStatementFees: vi.fn(),
  },
  inventory: {
    lotsByCategory: vi.fn(),
  },
  settings: {
    getPostageTiers: vi.fn(),
  },
}))

vi.mock('../../lib/api/request', () => ({
  ApiError: class ApiError extends Error {
    status: number
    body: unknown

    constructor(message: string, status: number, body: unknown) {
      super(message)
      this.name = 'ApiError'
      this.status = status
      this.body = body
    }
  },
}))

import EtsyOrdersSyncPanel from '../../components/EtsyOrdersSyncPanel'
import { etsy, inventory, settings } from '../../lib/api'
import { ApiError } from '../../lib/api/request'

const mockGetStatus = vi.mocked(etsy.getStatus)
const mockGetPendingOrders = vi.mocked(etsy.getPendingOrders)
const mockImportOrder = vi.mocked(etsy.importOrder)
const mockImportOrdersBulk = vi.mocked(etsy.importOrdersBulk)
const mockGetFeeReconciliationSummary = vi.mocked(etsy.getFeeReconciliationSummary)
const mockPreviewPayment = vi.mocked(etsy.previewPaymentFees)
const mockLotsByCategory = vi.mocked(inventory.lotsByCategory)
const mockGetPostageTiers = vi.mocked(settings.getPostageTiers)

function order(receiptId: number) {
  return {
    receiptId, buyerName: 'Test buyer', createdAt: '2026-01-15T10:00:00Z', isPaid: true,
    isShipped: false, grandTotal: 35, subtotal: 30, shippingCost: 5, items: [],
  }
}

const shortage = {
  key: 'tea-all', categoryId: 'tea', categoryName: 'Tea', variantId: null, pickRule: 'FIFO',
  need: 2, have: 1, missing: 1,
}

const card = (id: number) => within(screen.getByRole('article', { name: `Order #${id}` }))

describe('EtsyOrdersSyncPanel', () => {
  const mockOnClose = vi.fn()
  const mockOnImportComplete = vi.fn()

  async function openOrders(...ids: number[]) {
    mockGetStatus.mockResolvedValue({ connected: true, shopName: 'Test' })
    mockGetPendingOrders.mockResolvedValue({ orders: ids.map(order) })
    render(<EtsyOrdersSyncPanel isOpen onClose={mockOnClose} onImportComplete={mockOnImportComplete} />)
    await screen.findByText(`Order #${ids[0]}`)
    return userEvent.setup()
  }

  const shop = { connected: true, shopId: 'shop-a', userId: 'user-a', loginName: 'owner' }
  const reconnect = new ApiError('Reconnect', 409, { code: 'etsy_reconnect_required' })

  async function openReopenablePanel(...ids: number[]) {
    const user = userEvent.setup()
    mockGetStatus.mockResolvedValue(shop)
    mockGetPendingOrders.mockResolvedValue({ orders: ids.map(order) })
    const panel = (isOpen: boolean) => (
      <EtsyOrdersSyncPanel isOpen={isOpen} onClose={mockOnClose} onImportComplete={mockOnImportComplete} />
    )
    const { rerender } = render(panel(true))
    await screen.findByText(`Order #${ids[0]}`)
    return {
      user,
      reopen() {
        rerender(panel(false))
        expect(screen.queryByRole('article')).toBeNull()
        rerender(panel(true))
      },
    }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mockGetStatus.mockResolvedValue({ connected: false })
    mockGetPendingOrders.mockResolvedValue({ orders: [] })
    mockLotsByCategory.mockResolvedValue([])
    mockGetPostageTiers.mockResolvedValue([])
    mockImportOrder.mockResolvedValue({
      success: true,
      sale: { id: 'sale-1', etsyOrderId: '12345', totalCost: 0, margin: 0, lines: 1 },
      feeReconciliation: { status: 'LEDGER_VERIFIED' },
    })
    mockImportOrdersBulk.mockResolvedValue({
      success: true,
      imported: 1,
      failed: 0,
      results: [{ receiptId: 12345, success: true, saleId: 'sale-1', feeReconciliation: { status: 'PENDING' } }],
    })
    mockGetFeeReconciliationSummary.mockResolvedValue({
      counts: {
        NOT_APPLICABLE: 0,
        PENDING: 0,
        PAYMENT_SYNCED: 0,
        STATEMENT_VERIFIED: 0,
        MANUALLY_VERIFIED: 0,
        MANUAL_REVIEW: 0,
      },
    })
  })

  it('offers OAuth on an expired first load and retries a failed handoff', async () => {
    const user = userEvent.setup()
    mockGetStatus.mockResolvedValue(shop)
    mockGetPendingOrders.mockRejectedValueOnce(reconnect)
    vi.mocked(etsy.initiateAuth).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ authUrl: '#etsy-oauth', state: 'test' })
    render(<EtsyOrdersSyncPanel isOpen onClose={mockOnClose} onImportComplete={mockOnImportComplete} />)
    const connect = await screen.findByText('Connect Etsy Shop')
    expect(connect).toHaveRole('button')
    expect(screen.queryByText(/No pending orders|Pending orders \(0\)|^Connected$/)).toBeNull()
    expect(screen.getByText(/Reconnect the same Etsy shop/)).toBeVisible()
    await user.click(connect)
    expect(await screen.findByText(/Could not connect to Etsy/)).toBeVisible()
    const original = window.location.href
    try {
      await user.click(connect)
      expect(window.location.hash).toBe('#etsy-oauth')
      expect(etsy.initiateAuth).toHaveBeenCalledTimes(2)
      expect(etsy.disconnect).not.toHaveBeenCalled()
    } finally {
      window.history.replaceState(null, '', original)
    }
  })

  it.each([new Error('offline'), new ApiError('sign in', 401, {}), new ApiError('conflict', 409, {})])(
    'does not offer Etsy reconnect or claim an empty list for other failures (case %#)', async failure => {
      mockGetStatus.mockResolvedValue(shop)
      mockGetPendingOrders.mockRejectedValueOnce(failure)
      render(<EtsyOrdersSyncPanel isOpen onClose={mockOnClose} onImportComplete={mockOnImportComplete} />)
      expect(await screen.findByText(/Could not load pending orders/)).toBeVisible()
      expect(screen.queryByText(/Connect Etsy Shop|No pending orders/)).toBeNull()
    }
  )

  it.each(['refresh', 'single', 'bulk'])('preserves partial results and retry details on an expired %s', async action => {
    const { user, reopen } = await openReopenablePanel(11, 22)
    mockImportOrdersBulk.mockResolvedValueOnce({
      success: true, imported: 1, failed: 1, results: [
        { receiptId: 11, success: true, feeReconciliation: { status: 'PENDING' } },
        { receiptId: 22, success: false, shortages: [shortage] },
      ],
    })
    await user.clear(card(22).getByRole('spinbutton'))
    await user.type(card(22).getByRole('spinbutton'), '3.25')
    await user.click(screen.getByText('Select All'))
    await user.click(screen.getByText('Import Selected (2)'))
    mockGetPendingOrders.mockResolvedValue({ orders: [order(22)] })
    if (action === 'refresh') {
      mockGetPendingOrders.mockRejectedValueOnce(reconnect)
      await user.click(screen.getByText('Refresh'))
    } else if (action === 'single') {
      mockImportOrder.mockRejectedValueOnce(reconnect)
      await user.click(card(22).getByText('Retry order #22'))
    } else {
      mockImportOrdersBulk.mockRejectedValueOnce(reconnect)
      await user.click(screen.getByText('Import Selected (1)'))
    }
    expect(await screen.findByText('Connect Etsy Shop')).toBeVisible()
    expect(screen.getByText(/Imported 1 of 2 orders. 1 failed/)).toBeVisible()
    expect(screen.queryByText(/Order #11|Could not confirm the import/)).toBeNull()
    expect(mockOnImportComplete).toHaveBeenCalledOnce()
    expect(screen.getByText('Last check · Stock needed')).toBeVisible()
    expect(screen.getByText('Retry order #22')).toBeDisabled()
    expect(screen.getByLabelText(/Actual postage for order 22/)).toHaveValue(3.25)
    if (action === 'refresh') {
      mockGetPendingOrders.mockRejectedValueOnce(reconnect)
      reopen()
      await screen.findByText('Connect Etsy Shop')
    }
    await user.click(screen.getByText('Refresh'))
    expect(await screen.findByText('Retry order #22')).toBeEnabled()
    expect(screen.getByLabelText(/Actual postage for order 22/)).toHaveValue(3.25)
    expect(screen.queryByText('Connect Etsy Shop')).toBeNull()
    await user.click(screen.getByText('Retry order #22'))
    expect(mockOnImportComplete).toHaveBeenCalledTimes(2)
  })

  it('restores matching failures and edited postage only after reloading the same shop, without draft picks or selections', async () => {
    const { user, reopen } = await openReopenablePanel(11, 22, 33, 44)
    mockImportOrdersBulk.mockResolvedValueOnce({
      success: true, imported: 1, failed: 2, results: [
        { receiptId: 11, success: true, feeReconciliation: { status: 'PAYMENT_SYNCED' } },
        { receiptId: 22, success: false, shortages: [shortage] },
        { receiptId: 33, success: false, error: 'Already imported' },
      ],
    })
    mockLotsByCategory.mockResolvedValueOnce([{
      id: 'lot', productId: 'tea', productName: 'Draft tea', quantity: 2, remaining: 2,
      receivedAt: '2026-01-01T00:00:00Z', expiresAt: null, unitCost: 2,
    }])
    for (const id of [11, 22, 33, 44]) {
      const postage = card(id).getByRole('spinbutton')
      await user.clear(postage)
      await user.type(postage, '4.25')
      if (id !== 44) await user.click(card(id).getByRole('checkbox'))
    }
    await user.click(screen.getByText('Import Selected (3)'))
    await user.click(card(22).getByText('Substitute'))
    await user.type(await card(22).findByLabelText(/Quantity of Draft tea/), '2')
    await user.click(card(22).getByText('Apply'))
    expect(card(22).getByText('Import with substitutions')).toBeEnabled()
    mockGetPendingOrders.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({
      orders: [order(55), ...[22, 44].map(id => ({ ...order(id), buyerName: 'Updated name', shippingCost: 7 }))],
    })
    await user.click(screen.getByRole('button', { name: 'Close' }))
    expect(mockOnClose).toHaveBeenCalledOnce()
    reopen()
    expect(await screen.findByText(/Could not load pending orders/)).toBeVisible()
    expect(screen.queryByRole('article')).toBeNull()
    await user.click(screen.getByText('Refresh'))
    expect(await screen.findByText('1 order needs attention')).toBeVisible()
    expect(screen.getAllByRole('article')[0]).toHaveAccessibleName('Order #22')
    expect(card(22).getByText(/Updated name/)).toBeVisible()
    expect(card(22).getByText('Last check · Stock needed')).toBeVisible()
    expect(card(22).getByRole('spinbutton')).toHaveValue(4.25)
    expect(card(44).getByRole('spinbutton')).toHaveValue(4.25)
    expect(card(55).getByRole('spinbutton')).toHaveValue(5)
    expect(screen.queryByText(/Draft tea|Import with substitutions|Order #33|Order #11/)).toBeNull()
    expect(screen.getByText('Import Selected (0)')).toBeDisabled()
    await user.click(card(22).getByText('Retry order #22'))
    expect(mockImportOrder).toHaveBeenCalledWith({ receiptId: 22, postageCost: 4.25, isHistorical: false })
    reopen()
    await screen.findByText('Order #33')
    expect(screen.queryByText(/Last check/)).toBeNull()
    for (const id of [11, 22, 33]) expect(card(id).getByRole('spinbutton')).toHaveValue(5)
  })

  it.each([false, true])('resets the switch on reopen and confirms the chosen retry mode (historical %s)', async historical => {
    const { user, reopen } = await openReopenablePanel(11)
    mockImportOrder.mockRejectedValueOnce(new ApiError('mapping', 400, { message: 'Missing hamper mapping' }))
    await user.clear(card(11).getByRole('spinbutton'))
    await user.type(card(11).getByRole('spinbutton'), '3.25')
    await user.click(screen.getByText('Historical orders only'))
    await user.click(screen.getByText('Import without reducing stock'))
    expect(mockImportOrder).toHaveBeenCalledWith({ receiptId: 11, postageCost: 3.25, isHistorical: true })
    expect(card(11).getByText(/Retrying won’t check/)).toBeVisible()
    reopen()
    await screen.findByText('Retry order #11')
    const toggle = screen.getByRole('checkbox', { name: /Historical orders/ })
    expect(toggle).not.toBeChecked()
    expect(card(11).getByText(/Retrying will check and deduct current stock/)).toBeVisible()
    expect(card(11).getByText(/Check the hamper requirements/)).toBeVisible()
    if (historical) await user.click(toggle)
    await user.click(screen.getByText('Refresh'))
    expect(card(11).getByRole('spinbutton')).toHaveValue(3.25)
    expect(card(11).getByText(historical ? /Retrying won’t check or deduct stock/ : /deduct current stock/)).toBeVisible()
    const warning = historical ? 'Stock will not be checked or deducted' : 'Current stock will be checked and deducted'
    vi.mocked(confirm).mockReturnValueOnce(false)
    await user.click(card(11).getByText('Retry order #11'))
    expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining(warning))
    expect(mockImportOrder).toHaveBeenCalledTimes(1)
    expect(toggle).toHaveProperty('checked', historical)
    await user.click(card(11).getByText('Retry order #11'))
    expect(confirm).toHaveBeenCalledTimes(3)
    expect(mockImportOrder).toHaveBeenLastCalledWith({ receiptId: 11, postageCost: 3.25, isHistorical: historical })
  })

  it.each(['shop', 'user', 'login', 'disconnect', 'disconnected status', 'unknown shop'])(
    'clears saved context on %s, including when the original account returns',
    async change => {
      const { user, reopen } = await openReopenablePanel(11)
      mockImportOrder.mockRejectedValueOnce(new ApiError('stock', 400, { shortages: [shortage] }))
      await user.clear(card(11).getByRole('spinbutton'))
      await user.type(card(11).getByRole('spinbutton'), '2.75')
      await user.click(card(11).getByText('Import as Sale'))
      expect(card(11).getByText('Retry order #11')).toBeVisible()
      if (change === 'disconnect') {
        await user.click(screen.getByText('Disconnect'))
        await screen.findByText('Connect to Etsy')
      } else {
        if (change === 'shop') mockGetStatus.mockResolvedValueOnce({ ...shop, shopId: 'shop-b' })
        if (change === 'user') mockGetStatus.mockResolvedValueOnce({ ...shop, userId: 'user-b' })
        if (change === 'login') mockGetStatus.mockResolvedValueOnce({ ...shop, loginName: 'other' })
        if (change === 'unknown shop') mockGetStatus.mockResolvedValueOnce({ connected: true })
        if (change === 'disconnected status') mockGetStatus.mockResolvedValueOnce({ connected: false })
        reopen()
        if (change === 'disconnected status') await screen.findByText('Connect to Etsy')
        else {
          await screen.findByText('Import as Sale')
          expect(card(11).getByRole('spinbutton')).toHaveValue(5)
        }
      }
      reopen()
      await screen.findByText('Import as Sale')
      expect(card(11).getByRole('spinbutton')).toHaveValue(5)
      expect(screen.queryByText(/Last check/)).toBeNull()
    }
  )

  it('keeps all failed orders through refresh, retries only one and separates a failed Sales refresh', async () => {
    const user = await openOrders(11, 22, 33, 44)
    mockImportOrdersBulk.mockResolvedValueOnce({
      success: true, imported: 1, failed: 2, results: [
        { receiptId: 22, success: true, feeReconciliation: { status: 'PENDING' } },
        { receiptId: 33, success: false, code: 'insufficient_stock', shortages: [shortage] },
        { receiptId: 44, success: false, code: 'missing_mappings', missingMappings: ['Picnic box (listing 123)'] },
      ],
    })
    for (const id of [22, 33, 44]) await user.click(card(id).getByRole('checkbox'))
    await user.click(screen.getByRole('button', { name: 'Import Selected (3)' }))
    expect(await screen.findByText('Imported 1 of 3 orders. 2 failed · Fees pending – we’ll check automatically')).toBeVisible()
    expect(screen.queryByText('Order #22')).toBeNull()
    expect(screen.getAllByRole('article')[0]).toHaveAccessibleName('Order #33')
    await user.click(screen.getByText('2 orders need attention'))
    expect(screen.getAllByRole('article')[0]).toHaveFocus()
    expect(card(44).getByText('Picnic box')).toBeVisible()
    const link = card(44).getByRole('link', { name: /Hampers.*new tab/ })
    expect(link).toHaveAttribute('href', '/hampers')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', expect.stringContaining('noopener'))
    expect(link.parentElement).toHaveTextContent(/Hampers.*→ Etsy Sync → Import from Etsy/)
    expect(card(44).getByText(/Check the hamper requirements before retrying/)).toBeVisible()
    for (const id of [33, 44]) {
      const postage = card(id).getByRole('spinbutton')
      await user.clear(postage)
      expect(card(id).getByText(/Retry order/)).toBeDisabled()
      await user.type(postage, '3.125')
      expect(screen.getByText('Import Selected (2)')).toBeDisabled()
      await user.keyboard('{Backspace}')
    }
    mockGetPendingOrders.mockResolvedValue({ orders: [order(11), order(33), order(44)] })
    await user.click(screen.getByText('Refresh'))
    expect(card(33).getByRole('checkbox')).toBeChecked()
    expect(card(33).getByRole('spinbutton')).toHaveValue(3.12)
    mockImportOrder.mockRejectedValueOnce(new ApiError('stale', 409, { code: 'stock_changed' }))
    await user.click(card(33).getByText('Retry order #33'))
    expect(await card(33).findByText(/selection has changed/)).toBeVisible()
    expect(screen.getByText('2 orders need attention')).toBeVisible()
    mockOnImportComplete.mockRejectedValueOnce(new Error('Sales unavailable'))
    await user.click(card(33).getByText('Retry order #33'))
    expect(mockImportOrder).toHaveBeenCalledTimes(2)
    expect(mockImportOrder).toHaveBeenLastCalledWith({ receiptId: 33, postageCost: 3.12, isHistorical: false })
    expect(await screen.findByText(/import was saved/)).toBeVisible()
    expect(screen.getByText('Imported order #33 · Fees checked')).toBeVisible()
    expect(screen.queryByText('Order #33')).toBeNull()
    expect(screen.getByText('1 order needs attention')).toBeVisible()
    expect(screen.getByText('Import Selected (1)')).toBeEnabled()
    expect(card(44).getByRole('spinbutton')).toHaveValue(3.12)
    expect(card(44).getByText('Picnic box')).toBeVisible()
  })

  it('keeps warned imports successful and names only the affected orders in a mixed batch', async () => {
    const user = await openOrders(11, 22, 33, 44, 55)
    const warnings = ['product_id 97890 not mapped to variant']
    mockImportOrdersBulk.mockResolvedValueOnce({
      success: true, imported: 3, failed: 1, results: [
        { receiptId: 11, success: true, warnings, feeReconciliation: { status: 'PAYMENT_SYNCED' } },
        { receiptId: 22, success: true, warnings: [], feeReconciliation: { status: 'PENDING' } },
        { receiptId: 33, success: true, warnings, feeReconciliation: { status: 'PAYMENT_SYNCED' } },
        { receiptId: 44, success: false, code: 'stock_changed' },
      ],
    })
    for (const id of [11, 22, 33, 44]) await user.click(card(id).getByRole('checkbox'))
    await user.click(screen.getByText('Import Selected (4)'))
    expect(screen.getByText(/Imported 3 of 4 orders. 1 failed · Fees pending/)).toHaveTextContent('Payment processing only – fees unverified')
    expect(screen.getByText(/Etsy option couldn’t be matched.*Category stock used for #11, #33\.$/)).toBeVisible()
    expect(screen.queryByText(/97890/)).toBeNull()
    expect(screen.getByText('1 order needs attention')).toBeVisible()
    expect(screen.getAllByText(/Retry order/)).toHaveLength(1)
    mockImportOrder.mockResolvedValueOnce({
      success: true, warnings, feeReconciliation: { status: 'PAYMENT_SYNCED' },
      sale: { id: 'sale', etsyOrderId: '44', totalCost: 1, margin: 1, lines: 1 },
    })
    await user.click(card(44).getByText('Retry order #44'))
    expect(screen.getByText('Imported order #44 · Payment processing only – fees unverified')).toBeVisible()
    expect(screen.queryByText(/Fees checked/)).toBeNull()
    expect(screen.getByText(/Category stock used for #44\.$/)).toBeVisible()
    expect(screen.queryByText(/97890|Retry order|needs attention|#11/)).toBeNull()
    expect(mockOnImportComplete).toHaveBeenCalledTimes(2)
    await user.click(card(55).getByText('Import as Sale'))
    expect(screen.queryByText(/Category stock used/)).toBeNull()
  })

  it('does not claim category deductions for a historical option warning', async () => {
    const user = await openOrders(11)
    mockImportOrder.mockResolvedValueOnce({
      success: true, warnings: ['unknown variant'], feeReconciliation: { status: 'PAYMENT_SYNCED' },
      sale: { id: 'sale', etsyOrderId: '11', totalCost: 0, margin: 1, lines: 1 },
    })
    await user.click(screen.getByText('Historical orders only'))
    await user.click(screen.getByText('Import without reducing stock'))
    expect(screen.getByText(/No stock deducted for #11/)).toBeVisible()
    expect(screen.queryByText(/Category stock used/)).toBeNull()
  })

  it('bounds postage for both single and bulk imports at decimal precision', async () => {
    const user = await openOrders(11)
    const postage = card(11).getByRole('spinbutton')
    await user.click(screen.getByText('Select All'))
    await user.clear(postage)
    await user.type(postage, '100000000')
    expect(postage).toHaveAttribute('max', '99999999.99')
    expect(postage).toHaveAccessibleDescription(/£0 to £99999999.99.*two decimal places/)
    expect(screen.getByText('Import as Sale')).toBeDisabled()
    expect(screen.getByText('Import Selected (1)')).toBeDisabled()
    await user.clear(postage)
    await user.type(postage, '99999999.99')
    expect(screen.getByText('Import Selected (1)')).toBeEnabled()
    await user.click(screen.getByText('Import as Sale'))
    expect(mockImportOrder).toHaveBeenCalledWith({ receiptId: 11, postageCost: 99999999.99, isHistorical: false })
  })

  it('never claims fee checks for all failures and allows changing mode after duplicate refresh', async () => {
    const user = await openOrders(11, 22)
    mockImportOrdersBulk.mockResolvedValueOnce({
      success: true, imported: 0, failed: 2, results: [
        { receiptId: 11, success: false, code: 'receipt_not_found' },
        { receiptId: 22, success: false, error: 'Already imported' },
      ],
    })
    await user.click(screen.getByText('Select All'))
    await user.click(screen.getByText('Import Selected (2)'))
    expect(await screen.findByText('Imported 0 of 2 orders. 2 failed')).toBeVisible()
    expect(screen.queryByText(/Fees checked|Fees pending/)).toBeNull()
    expect(mockOnImportComplete).not.toHaveBeenCalled()
    expect(card(11).getByText(/couldn’t find/)).toBeVisible()
    expect(card(22).getByText(/already in Sales/)).toBeVisible()
    expect(card(22).getByRole('checkbox')).toBeDisabled()
    expect(card(22).queryByText(/Retry order/)).toBeNull()
    await user.click(screen.getByText('Select All'))
    expect(screen.getByText('Import Selected (1)')).toBeEnabled()
    mockGetPendingOrders.mockResolvedValueOnce({ orders: [order(11)] })
    await user.click(card(22).getByText('Refresh pending orders'))
    await waitFor(() => expect(screen.queryByText('Order #22')).toBeNull())
    await user.click(screen.getByText('Historical orders only'))
    expect(screen.getByText('Import Selected (1)')).toBeEnabled()
    await user.click(card(11).getByText('Retry order #11'))
    expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('Stock will not be checked or deducted'))
    expect(mockImportOrder).toHaveBeenCalledWith({ receiptId: 11, postageCost: 5, isHistorical: true })
  })

  it('can cancel a historical retry of a shortage and return to ordinary stock recovery', async () => {
    const user = await openOrders(11)
    mockImportOrder.mockRejectedValueOnce(new ApiError('stock', 400, { shortages: [shortage] }))
    await user.click(screen.getByText('Import as Sale'))
    await user.click(screen.getByText('Historical orders only'))
    expect(card(11).queryByText(/Substitute|Add stock/)).toBeNull()
    vi.mocked(confirm).mockReturnValueOnce(false)
    await user.click(screen.getByText('Retry order #11'))
    expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('Stock will not be checked or deducted'))
    expect(mockImportOrder).toHaveBeenCalledTimes(1)
    await user.click(screen.getByText('Historical orders only'))
    expect(card(11).getByText('Substitute')).toBeEnabled()
    await user.click(screen.getByText('Retry order #11'))
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(mockImportOrder).toHaveBeenNthCalledWith(2, { receiptId: 11, postageCost: 5, isHistorical: false })
  })

  it('confirms stock deduction after switching back and updates the marker on a fresh failure', async () => {
    const user = await openOrders(11)
    mockImportOrder.mockRejectedValueOnce(new ApiError('unknown', 400, { code: 'unknown' }))
    await user.click(screen.getByText('Historical orders only'))
    await user.click(screen.getByText('Import without reducing stock'))
    await user.click(screen.getByText('Historical orders only'))
    expect(card(11).getByText(/deduct current stock/)).toBeVisible()
    mockImportOrder.mockRejectedValueOnce(new ApiError('stock', 400, { shortages: [shortage] }))
    await user.click(screen.getByText('Retry order #11'))
    expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('Current stock will be checked and deducted'))
    expect(mockImportOrder).toHaveBeenLastCalledWith({ receiptId: 11, postageCost: 5, isHistorical: false })
    expect(card(11).queryByText(/deduct current stock/)).toBeNull()
    expect(card(11).getByText('Substitute')).toBeEnabled()
    await user.click(screen.getByText('Retry order #11'))
    expect(confirm).toHaveBeenCalledTimes(2)
  })

  it.each([false, true])('confirms mixed retries in the live bulk mode after refresh (historical %s)', async historical => {
    const user = await openOrders(11, 22, 33)
    mockImportOrder.mockRejectedValueOnce(new ApiError('stock', 400, { shortages: [shortage] }))
      .mockRejectedValueOnce(new Error('offline'))
    await user.click(card(11).getByText('Import as Sale'))
    await user.click(screen.getByText('Historical orders only'))
    expect(card(11).queryByText(/Substitute|Add stock/)).toBeNull()
    await user.click(card(22).getByText('Import without reducing stock'))
    await user.click(card(11).getByRole('checkbox'))
    await user.click(card(22).getByRole('checkbox'))
    if (!historical) await user.click(screen.getByText('Historical orders only'))
    await user.click(screen.getByText('Refresh'))
    const button = screen.getByText('Import Selected (2)')
    expect(button).toBeEnabled()
    vi.mocked(confirm).mockReturnValueOnce(false)
    await user.click(button)
    const warning = historical ? 'Stock will not be checked or deducted' : 'Current stock will be checked and deducted'
    expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining(warning))
    expect(mockImportOrdersBulk).not.toHaveBeenCalled()
    expect(button).toBeEnabled()
    mockImportOrdersBulk.mockResolvedValueOnce({
      success: true, imported: 2, failed: 0,
      results: [11, 22].map(receiptId => ({ receiptId, success: true, feeReconciliation: { status: 'PAYMENT_SYNCED' } })),
    })
    await user.click(button)
    expect(mockImportOrdersBulk).toHaveBeenCalledWith({
      orders: [{ receiptId: 11, postageCost: 5 }, { receiptId: 22, postageCost: 5 }], isHistorical: historical,
    })
    expect(screen.getAllByRole('article')).toHaveLength(1)
    expect(screen.getByText('Order #33')).toBeVisible()
  })

  it('keeps the historical warning after an uncertain batch retry of an existing shortage', async () => {
    const { user, reopen } = await openReopenablePanel(11)
    mockImportOrder.mockRejectedValueOnce(new ApiError('stock', 400, { shortages: [shortage] }))
    mockImportOrdersBulk.mockRejectedValueOnce(new Error('offline'))
    await user.click(screen.getByText('Import as Sale'))
    await user.click(screen.getByText('Select All'))
    await user.click(screen.getByText('Historical orders only'))
    await user.click(screen.getByText('Import Selected (1)'))
    expect(screen.getByText(/Could not confirm the import/)).toBeVisible()
    reopen()
    expect(await screen.findByText(/deduct current stock/)).toBeVisible()
    expect(screen.getByText('Substitute')).toBeEnabled()
    vi.mocked(confirm).mockReturnValueOnce(false)
    await user.click(screen.getByText('Retry order #11'))
    expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('Current stock will be checked and deducted'))
    expect(mockImportOrder).toHaveBeenCalledTimes(1)
  })

  it('blocks competing imports and refreshes until the current import settles', async () => {
    const user = await openOrders(11, 22)
    let reject!: (error: Error) => void
    mockImportOrder.mockReturnValueOnce(new Promise((_, fail) => { reject = fail }))
    await user.click(screen.getByText('Select All'))
    await user.dblClick(card(11).getByText('Import as Sale'))
    expect(card(22).getByText('Import as Sale')).toBeDisabled()
    expect(screen.getByText('Import Selected (2)')).toBeDisabled()
    expect(screen.getByText('Refresh')).toBeDisabled()
    expect(screen.getByRole('checkbox', { name: /Historical orders/ })).toBeDisabled()
    expect(mockImportOrder).toHaveBeenCalledTimes(1)
    await act(async () => reject(new Error('network')))
    expect(card(11).getByText(/couldn’t confirm/)).toBeVisible()
    mockGetPendingOrders.mockRejectedValueOnce(new Error('network'))
    await user.click(screen.getByText('Refresh'))
    expect(card(11).getByText('Retry order #11')).toBeEnabled()
    expect(screen.getByText('Import Selected (2)')).toBeEnabled()
  })

  it('isolates draft lots between orders and clears rejected choices before a fresh retry', async () => {
    const user = await openOrders(11, 22)
    mockImportOrdersBulk.mockResolvedValueOnce({
      success: true, imported: 0, failed: 2,
      results: [11, 22].map(receiptId => ({ receiptId, success: false, shortages: [shortage] })),
    })
    mockLotsByCategory.mockResolvedValueOnce([{
      id: 'lot-a', productId: 'tea', productName: 'Broken leaf', quantity: 2, remaining: 2,
      receivedAt: '2026-01-01T00:00:00Z', expiresAt: null, unitCost: 2,
    }])
    mockImportOrder.mockRejectedValueOnce(new ApiError('bad choice', 400, {
      code: 'invalid_substitution', message: 'Invalid lot internal-id',
    }))
    await user.click(screen.getByText('Select All'))
    await user.click(screen.getByText('Import Selected (2)'))
    await user.click(card(11).getByText('Substitute'))
    const toggle = screen.getByRole('checkbox', { name: /Historical orders/ })
    expect(toggle).toBeDisabled()
    await user.type(await card(11).findByLabelText(/Quantity of Broken leaf/), '2')
    await user.click(card(11).getByText('Apply'))
    expect(toggle).toBeDisabled()
    expect(card(22).getByText('Substitute')).toBeDisabled()
    expect(screen.getByText('Refresh')).toBeDisabled()
    expect(card(22).queryByText(/Broken leaf/)).toBeNull()
    await user.click(card(11).getByText('Import with substitutions'))
    expect(await card(11).findByText(/selection has changed/)).toBeVisible()
    expect(toggle).toBeEnabled()
    expect(screen.queryByText(/internal-id|Broken leaf/)).toBeNull()
    expect(card(22).getByText('Substitute')).toBeEnabled()
    await user.click(card(11).getByText('Retry order #11'))
    expect(mockImportOrder).toHaveBeenLastCalledWith({ receiptId: 11, postageCost: 5, isHistorical: false })
    expect(card(22).queryByText('Import with substitutions')).toBeNull()
  })

  it('returns from the stock form to the right order without creating a sale', async () => {
    HTMLDialogElement.prototype.showModal ??= function () { this.open = true }
    HTMLDialogElement.prototype.close ??= function () { this.open = false }
    const user = await openOrders(11, 22)
    mockImportOrder.mockRejectedValueOnce(new ApiError('stock', 400, { shortages: [shortage] }))
    await user.click(card(22).getByText('Import as Sale'))
    const add = card(22).getByText('Add stock')
    await user.click(add)
    expect(screen.getByRole('dialog')).toHaveAccessibleName('Add stock for order #22')
    await user.click(await screen.findByText('Close stock'))
    expect(screen.queryByText(/Stock added/)).toBeNull()
    await user.click(add)
    await user.click(screen.getByText('Save stock'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(add).toHaveFocus()
    expect(card(22).getByText(/Stock added. Retry order #22/)).toBeVisible()
    expect(mockImportOrder).toHaveBeenCalledTimes(1)
    await user.click(card(22).getByText('Retry order #22'))
    expect(mockImportOrder).toHaveBeenLastCalledWith({ receiptId: 22, postageCost: 5, isHistorical: false })
    expect(screen.queryByText('Order #22')).toBeNull()
  })

  it('renders nothing when isOpen is false', () => {
    const { container } = render(
      <EtsyOrdersSyncPanel isOpen={false} onClose={mockOnClose} onImportComplete={mockOnImportComplete} />
    )

    expect(container.firstChild).toBeNull()
  })

  it('shows connect prompt when not connected', async () => {
    mockGetStatus.mockResolvedValue({ connected: false })

    render(
      <EtsyOrdersSyncPanel isOpen={true} onClose={mockOnClose} onImportComplete={mockOnImportComplete} />
    )

    await waitFor(() => {
      expect(screen.getByText('Connect to Etsy')).toBeInTheDocument()
    })
  })

  it('loads and displays pending orders when connected', async () => {
    mockGetStatus.mockResolvedValue({ connected: true, shopId: '123', shopName: 'Shop' })
    mockGetPendingOrders.mockResolvedValue({
      orders: [
        {
          receiptId: 12345,
          buyerName: 'John Doe',
          createdAt: '2024-01-15T10:00:00Z',
          isPaid: true,
          isShipped: false,
          grandTotal: 35,
          subtotal: 30,
          shippingCost: 5,
          items: [
            {
              transactionId: 1,
              listingId: 123,
              title: 'Test Listing',
              quantity: 1,
              price: 30,
              sku: null,
              productId: null,
              variantName: null,
            },
          ],
        },
      ],
    })

    render(
      <EtsyOrdersSyncPanel isOpen={true} onClose={mockOnClose} onImportComplete={mockOnImportComplete} />
    )

    await waitFor(() => {
      expect(screen.getByText('Order #12345')).toBeInTheDocument()
    })
  })

  it('shows the active Etsy login when status includes account details', async () => {
    mockGetStatus.mockResolvedValue({
      connected: true,
      shopId: '123',
      shopName: 'Shop',
      loginName: 'savvy_owner',
      isDefault: true,
    })

    render(
      <EtsyOrdersSyncPanel isOpen={true} onClose={mockOnClose} onImportComplete={mockOnImportComplete} />
    )

    await waitFor(() => {
      expect(screen.getByText('Account: savvy_owner (default)')).toBeInTheDocument()
    })
  })

  it('ignores refresh clicks while pending orders are already loading', async () => {
    const user = userEvent.setup()

    mockGetStatus.mockResolvedValue({ connected: true, shopId: '123', shopName: 'Shop' })
    mockGetPendingOrders.mockResolvedValueOnce({ orders: [] })

    render(
      <EtsyOrdersSyncPanel isOpen={true} onClose={mockOnClose} onImportComplete={mockOnImportComplete} />
    )

    const refreshButton = await screen.findByRole('button', { name: 'Refresh' })

    let resolvePendingOrders: (value: { orders: [] }) => void = () => {}
    mockGetPendingOrders.mockReturnValue(
      new Promise((resolve) => {
        resolvePendingOrders = resolve
      })
    )

    await user.click(refreshButton)
    await user.click(refreshButton)

    expect(mockGetPendingOrders).toHaveBeenCalledTimes(2)

    await act(async () => {
      resolvePendingOrders({ orders: [] })
    })
  })

  it('imports selected orders', async () => {
    const user = userEvent.setup()

    mockGetStatus.mockResolvedValue({ connected: true, shopId: '123', shopName: 'Shop' })
    mockGetPendingOrders.mockResolvedValue({
      orders: [
        {
          receiptId: 12345,
          buyerName: 'John Doe',
          createdAt: '2024-01-15T10:00:00Z',
          isPaid: true,
          isShipped: false,
          grandTotal: 35,
          subtotal: 30,
          shippingCost: 5,
          items: [
            {
              transactionId: 1,
              listingId: 123,
              title: 'Test Listing',
              quantity: 1,
              price: 30,
              sku: null,
              productId: null,
              variantName: null,
            },
          ],
        },
      ],
    })

    render(
      <EtsyOrdersSyncPanel isOpen={true} onClose={mockOnClose} onImportComplete={mockOnImportComplete} />
    )

    await waitFor(() => {
      expect(screen.getByText('Order #12345')).toBeInTheDocument()
    })

    const checkbox = screen.getByRole('checkbox', { name: /select order 12345/i })
    await user.click(checkbox)

    await user.click(screen.getByRole('button', { name: /import selected/i }))

    await waitFor(() => {
      expect(mockImportOrdersBulk).toHaveBeenCalledWith({
        orders: [{ receiptId: 12345, postageCost: 5 }],
        isHistorical: false,
      })
      expect(mockOnImportComplete).toHaveBeenCalled()
      expect(screen.getByText(/Fees pending – we’ll check automatically/)).toBeInTheDocument()
    })
  })

  it('keeps an order import failure visible when fee reconciliation also fails', async () => {
    const user = userEvent.setup()
    mockGetStatus.mockResolvedValue({ connected: true, shopId: '123', shopName: 'Shop' })
    mockGetPendingOrders.mockResolvedValue({
      orders: [
        {
          receiptId: 12345,
          buyerName: 'John Doe',
          createdAt: '2024-01-15T10:00:00Z',
          isPaid: true,
          isShipped: false,
          grandTotal: 35,
          subtotal: 30,
          shippingCost: 5,
          items: [
            {
              transactionId: 1,
              listingId: 123,
              title: 'Test Listing',
              quantity: 1,
              price: 30,
              sku: null,
              productId: null,
              variantName: null,
            },
          ],
        },
      ],
    })
    mockImportOrdersBulk.mockRejectedValueOnce(new Error('Order import failed'))
    mockPreviewPayment.mockRejectedValueOnce(new Error('Payment check failed'))

    render(
      <EtsyOrdersSyncPanel isOpen={true} onClose={mockOnClose} onImportComplete={mockOnImportComplete} />
    )

    await waitFor(() => expect(screen.getByText('Order #12345')).toBeInTheDocument())
    await user.click(screen.getByRole('checkbox', { name: /select order 12345/i }))
    await user.click(screen.getByRole('button', { name: /import selected/i }))

    await screen.findByText(/Could not confirm the import/)
    await user.click(screen.getByText('Optional payment processing check'))
    await user.click(screen.getByRole('button', { name: 'Check payment fees' }))

    await waitFor(() => {
      expect(screen.getByText(/Could not confirm the import/)).toBeInTheDocument()
      expect(screen.getByText('Payment check failed')).toBeInTheDocument()
    })
  })

  it('keeps chosen substitutes through an expired receipt check and a successful refresh', async () => {
    const user = userEvent.setup()

    mockGetStatus.mockResolvedValue({ connected: true, shopId: '123', shopName: 'Shop' })
    mockGetPendingOrders.mockResolvedValue({
      orders: [
        {
          receiptId: 12345,
          buyerName: 'John Doe',
          createdAt: '2024-01-15T10:00:00Z',
          isPaid: true,
          isShipped: false,
          grandTotal: 35,
          subtotal: 30,
          shippingCost: 5,
          items: [
            {
              transactionId: 1,
              listingId: 123,
              title: 'Afternoon Tea',
              quantity: 1,
              price: 30,
              sku: null,
              productId: null,
              variantName: 'Breakfast blend',
            },
          ],
        },
      ],
    })

    mockImportOrder
      .mockRejectedValueOnce(
        new ApiError('Insufficient stock', 400, {
          code: 'insufficient_stock',
          message: 'Insufficient stock → Category A: need 2, have 1',
          shortages: [
            {
              key: 'cat-a-all',
              categoryId: 'cat-a',
              categoryName: 'Category A',
              variantId: null,
              variantName: 'Breakfast blend',
              items: ['Afternoon Tea'],
              unavailableProducts: [{ productName: 'Breakfast Tea', reason: 'archived' }],
              reservedLots: [{ lotId: 'lot-1', quantity: 7.875 }],
              pickRule: 'FIFO',
              need: 2,
              have: 1,
              missing: 1,
            },
          ],
        })
      )
      .mockRejectedValueOnce(reconnect)
      .mockResolvedValueOnce({
        success: true,
        sale: { id: 'sale-1', etsyOrderId: '12345', totalCost: 0, margin: 0, lines: 1 },
        feeReconciliation: { status: 'PAYMENT_SYNCED' },
      })

    mockLotsByCategory.mockResolvedValue([
      {
        id: 'lot-1',
        productId: 'prod-1',
        quantity: 10,
        remaining: 10,
        unitCost: 1.25,
        receivedAt: '2024-01-01T00:00:00Z',
        expiresAt: null,
        productName: 'Alternative Product',
      },
    ])

    render(
      <EtsyOrdersSyncPanel isOpen={true} onClose={mockOnClose} onImportComplete={mockOnImportComplete} />
    )

    await waitFor(() => {
      expect(screen.getByText('Order #12345')).toBeInTheDocument()
    })

    await user.click(screen.getByRole('button', { name: /import as sale/i }))

    await waitFor(() => {
      expect(card(12345).getByText('Last check · Stock needed')).toBeInTheDocument()
    })

    expect(card(12345).getAllByText(/Afternoon Tea/)).toHaveLength(1)
    expect(card(12345).getAllByText(/Breakfast blend/)).toHaveLength(1)
    expect(card(12345).getByText('Breakfast Tea · archived')).toBeVisible()
    expect(screen.queryByRole('button', { name: /import with substitutions/i })).toBeNull()
    expect(screen.queryByText(/full amount/)).toBeNull()

    await user.click(screen.getByRole('button', { name: /substitute/i }))
    expect(screen.getByRole('button', { name: /import with substitutions/i })).toBeDisabled()
    expect(screen.getByText(/full amount.*including any stock already counted/)).toBeVisible()

    const editorTitle = await screen.findByText('Select lots for Category A')
    const editorRoot = editorTitle.closest('div')?.parentElement
    expect(editorRoot).toBeTruthy()

    const qtyInput = (editorRoot as HTMLElement).querySelector('input[type="number"][placeholder="0"]') as HTMLInputElement
    expect(qtyInput).toBeTruthy()
    expect(qtyInput).toHaveAttribute('max', '2.125')

    await user.clear(qtyInput)
    await user.type(qtyInput, '2')
    await user.click(screen.getByRole('button', { name: /^apply$/i }))

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /import with substitutions/i })).toBeEnabled()
    })

    await user.click(screen.getByRole('button', { name: /import with substitutions/i }))

    expect(await screen.findByText('Connect Etsy Shop')).toBeVisible()
    expect(screen.getByText('Import with substitutions')).toBeDisabled()
    await user.click(screen.getByText('Refresh'))
    expect(screen.getByText('Import with substitutions')).toBeEnabled()
    await user.click(screen.getByText('Import with substitutions'))
    expect(mockImportOrder.mock.calls[2]).toEqual(mockImportOrder.mock.calls[1])
    await waitFor(() => {
      expect(mockImportOrder).toHaveBeenNthCalledWith(2, {
        receiptId: 12345,
        postageCost: 5,
        isHistorical: false,
        allocationOverrides: {
          'cat-a-all': [{ lotId: 'lot-1', quantity: 2 }],
        },
      })
      expect(mockOnImportComplete).toHaveBeenCalled()
    })
  })

  it('requires substitutions for all shortages before enabling import', async () => {
    const user = userEvent.setup()

    mockGetStatus.mockResolvedValue({ connected: true, shopId: '123', shopName: 'Shop' })
    mockGetPendingOrders.mockResolvedValue({
      orders: [
        {
          receiptId: 12345,
          buyerName: 'John Doe',
          createdAt: '2024-01-15T10:00:00Z',
          isPaid: true,
          isShipped: false,
          grandTotal: 35,
          subtotal: 30,
          shippingCost: 5,
          items: [
            {
              transactionId: 1,
              listingId: 123,
              title: 'Test Listing',
              quantity: 1,
              price: 30,
              sku: null,
              productId: null,
              variantName: null,
            },
          ],
        },
      ],
    })

    mockImportOrder.mockRejectedValueOnce(
      new ApiError('Insufficient stock', 400, {
        code: 'insufficient_stock',
        message: 'Insufficient stock',
        shortages: [
          {
            key: 'cat-a-all',
            categoryId: 'cat-a',
            categoryName: 'Category A',
            variantId: null,
            pickRule: 'FIFO',
            need: 2,
            have: 0,
            missing: 2,
          },
          {
            key: 'cat-b-all',
            categoryId: 'cat-b',
            categoryName: 'Category B',
            variantId: null,
            pickRule: 'FIFO',
            need: 1,
            have: 0,
            missing: 1,
          },
        ],
      })
    )

    mockLotsByCategory.mockImplementation(async (categoryId: string) => {
      if (categoryId === 'cat-a') {
        return [
          {
            id: 'lot-a',
            productId: 'prod-a',
            quantity: 10,
            remaining: 10,
            unitCost: 1,
            receivedAt: '2024-01-01T00:00:00Z',
            expiresAt: null,
            productName: 'Alt A',
          },
        ] as any
      }
      return [
        {
          id: 'lot-b',
          productId: 'prod-b',
          quantity: 10,
          remaining: 10,
          unitCost: 1,
          receivedAt: '2024-01-01T00:00:00Z',
          expiresAt: null,
          productName: 'Alt B',
        },
      ] as any
    })

    render(
      <EtsyOrdersSyncPanel isOpen={true} onClose={mockOnClose} onImportComplete={mockOnImportComplete} />
    )

    await waitFor(() => {
      expect(screen.getByText('Order #12345')).toBeInTheDocument()
    })

    await user.click(screen.getByRole('button', { name: /import as sale/i }))

    await waitFor(() => {
      expect(card(12345).getByText('Last check · Stock needed')).toBeInTheDocument()
    })

    expect(screen.queryByRole('button', { name: /import with substitutions/i })).toBeNull()

    // Substitute category A only
    await user.click(screen.getAllByRole('button', { name: /substitute/i })[0]!)

    const editorTitleA = await screen.findByText('Select lots for Category A')
    const editorRootA = editorTitleA.closest('div')?.parentElement as HTMLElement
    const qtyInputA = editorRootA.querySelector('input[type="number"][placeholder="0"]') as HTMLInputElement
    await user.clear(qtyInputA)
    await user.type(qtyInputA, '2')
    await user.click(screen.getByRole('button', { name: /^apply$/i }))

    expect(screen.getByRole('button', { name: /import with substitutions/i })).toBeDisabled()

    // Substitute category B
    await user.click(screen.getAllByRole('button', { name: /substitute/i })[1]!)

    const editorTitleB = await screen.findByText('Select lots for Category B')
    const editorRootB = editorTitleB.closest('div')?.parentElement as HTMLElement
    const qtyInputB = editorRootB.querySelector('input[type="number"][placeholder="0"]') as HTMLInputElement
    await user.clear(qtyInputB)
    await user.type(qtyInputB, '1')
    await user.click(screen.getByRole('button', { name: /^apply$/i }))

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /import with substitutions/i })).toBeEnabled()
    })

    const postage = screen.getByLabelText(/Actual postage for order/)
    await user.clear(postage)
    expect(screen.getByRole('button', { name: /import with substitutions/i })).toBeDisabled()
    await user.type(postage, '3.99')
    await user.click(screen.getByRole('button', { name: /import with substitutions/i }))
    expect(mockImportOrder).toHaveBeenLastCalledWith({
      receiptId: 12345, postageCost: 3.99, isHistorical: false,
      allocationOverrides: {
        'cat-a-all': [{ lotId: 'lot-a', quantity: 2 }],
        'cat-b-all': [{ lotId: 'lot-b', quantity: 1 }],
      },
    })
  })
})

