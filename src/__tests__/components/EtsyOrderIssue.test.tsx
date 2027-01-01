import { useState } from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { EtsyStockShortage } from '#contracts/domain/etsy'
import EtsyOrderIssue from '../../features/etsy/components/EtsyOrderIssue'
import type { Substitutions } from '../../features/etsy/hooks/useOrderImports'
import { inventory, type CategoryLot } from '../../lib/api'

vi.mock('../../lib/api', () => ({ inventory: { lotsByCategory: vi.fn() } }))
vi.mock('../../features/inventory/components/AddStockForm', () => ({ default: () => null }))

const tea: EtsyStockShortage = {
  key: 'tea-green', categoryId: 'tea', categoryName: 'Tea', pickRule: 'FEFO',
  variantId: 'green', variantName: 'Green', productName: 'Sencha', items: ['Afternoon box'],
  need: 1.125, have: 1, missing: 0.125, reservedForOrder: 0.5, isProductRestricted: true,
  eligibleProducts: [
    { productId: 'green', productName: 'Loose leaf', available: 0, unit: 'kg' },
    { productId: 'bags', productName: 'Tea bags', available: 1, unit: 'kg' },
  ],
  otherProducts: [{ productId: 'black', productName: 'Assam', available: 2, unit: 'kg' }],
}
const lot: CategoryLot = {
  id: 'lot', productId: 'black', productName: 'Breakfast tea', remaining: 1.25,
  quantity: 2, unitCost: 1, receivedAt: '2026-01-01T00:00:00Z', expiresAt: null,
}
const fetchLots = vi.mocked(inventory.lotsByCategory)
const retry = vi.fn()

function Issue({ shortages = [tea] }: { shortages?: EtsyStockShortage[] }) {
  const [draft, setDraft] = useState<Substitutions>()
  return (
    <EtsyOrderIssue
      receiptId={42} historical={false} issue={{ shortages, lastAttemptHistorical: false, code: 'insufficient_stock' }}
      disabled={false} invalidPostage={false} substitutions={draft} onChange={setDraft} onRetry={retry}
    />
  )
}

describe('Etsy stock recovery', () => {
  beforeEach(() => {
    retry.mockReset()
    fetchLots.mockReset().mockResolvedValue([lot])
  })

  it('explains restrictions, zeros, other products and earlier lines, including category fallback', () => {
    render(<Issue shortages={[tea, {
      ...tea, key: 'tea-all', variantName: undefined, isProductRestricted: false,
      reservedForOrder: 0, eligibleProducts: [], otherProducts: [], productName: undefined,
    }]} />)
    expect(screen.getAllByRole('heading', { level: 5 })[0]).toHaveTextContent('Tea ↗ – Green')
    expect(screen.getByText('Sencha')).toBeVisible()
    expect(screen.getAllByText('Available')[0]).toBeVisible()
    expect(screen.getByText('0.125 kg')).toBeVisible()
    expect(screen.getByText('0.125')).toBeVisible()
    expect(screen.getByText(/Counted · linked products only/)).toBeVisible()
    expect(screen.getByText(/reserved for earlier items.*0.5 kg/)).toBeVisible()
    expect(screen.getByText('Loose leaf').closest('li')).toHaveTextContent('0 kg')
    expect(screen.getByText('Tea bags').closest('li')).toHaveTextContent('1 kg')
    expect(screen.getByText('Assam').closest('li')).toHaveTextContent('2 kg')
    expect(screen.getByText('Substitutes only')).toBeVisible()
    expect(screen.getByText('Counted · whole category')).toBeVisible()
    expect(screen.queryByText(/FEFO/)).toBeNull()
  })

  it('separates unavailable links from counted products and opens recorded stock in a new tab', () => {
    render(<Issue shortages={[{
      ...tea, categoryId: 'tea & coffee/1', productName: 'Tea bags',
      unavailableProducts: [
        { productName: 'Mint', reason: 'archived' },
        { productName: 'Chai', reason: 'different_category' },
      ],
    }]} />)
    const link = screen.getByRole('link', { name: /recorded stock for Tea in Inventory.*new tab/i })
    expect(link).toHaveAttribute('href', '/inventory?categoryId=tea%20%26%20coffee%2F1')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', expect.stringContaining('noopener'))
    const counted = screen.getByText(/Counted/).parentElement!
    expect(counted).toHaveTextContent('Tea bags')
    expect(counted).not.toHaveTextContent(/Mint|Chai|Assam/)
    const excluded = screen.getByText(/Excluded · check this option in Hampers/).parentElement!
    expect(excluded).toHaveTextContent('Mint · archived')
    expect(excluded).toHaveTextContent('Chai · now in a different category')
    expect(screen.getAllByText('Tea bags')).toHaveLength(1)
    expect(screen.getByText('Needed').nextElementSibling).toHaveTextContent('1.125 kg')
    expect(screen.getByText('Available').nextElementSibling).toHaveTextContent('1 kg')
    expect(screen.getByRole('button', { name: 'Add stock' })).toHaveAccessibleDescription(/purchases you haven’t recorded/)
  })

  it('does not assume a common unit for mixed stock', () => {
    render(<Issue shortages={[{
      ...tea, eligibleProducts: [
        { productId: 'one', productName: 'Loose', available: 1, unit: 'kg' },
        { productId: 'two', productName: 'Bags', available: 0, unit: 'boxes' },
      ],
    }]} />)
    expect(screen.getByText('Needed').nextElementSibling).toHaveTextContent(/^1.125$/)
    expect(screen.getByText('Bags').closest('li')).toHaveTextContent('0 boxes')
  })

  it('distinguishes an unavailable stock check from a successful empty list', async () => {
    const user = userEvent.setup()
    fetchLots.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([])
    render(<Issue />)
    await user.click(screen.getByText('Substitute'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load stock')
    expect(screen.queryByText(/No stock available/)).toBeNull()
    await user.click(screen.getByText('Cancel'))
    await user.click(screen.getByText('Substitute'))
    expect(await screen.findByText(/No stock available/)).toBeVisible()
    await user.click(screen.getByText('Cancel'))
    expect(screen.getByText('Retry order #42')).toBeEnabled()
  })

  it('ignores a late response after cancellation and rejects excess, imprecise or overdrawn quantities', async () => {
    const user = userEvent.setup()
    let resolve!: (lots: CategoryLot[]) => void
    fetchLots.mockReturnValueOnce(new Promise(done => { resolve = done }))
    fetchLots.mockResolvedValueOnce([{ ...lot, remaining: 1.124 }, { ...lot, id: 'b', productName: 'Blend' }])
    render(<Issue />)
    await user.click(screen.getByText('Substitute'))
    await user.click(screen.getByText('Cancel'))
    await user.click(screen.getByText('Substitute'))
    const first = await screen.findByLabelText(/Quantity of Breakfast/)
    const second = screen.getByLabelText(/Quantity of Blend/)
    await act(async () => resolve([{ ...lot, productName: 'Obsolete' }]))
    expect(screen.queryByText('Obsolete')).toBeNull()
    const apply = screen.getByText('Apply')
    fireEvent.change(first, { target: { value: '1.125' } })
    expect(apply).toBeDisabled()
    fireEvent.change(first, { target: { value: '1.124' } })
    for (const value of ['0.0011', '-1', '0.002']) {
      fireEvent.change(second, { target: { value } })
      expect(apply).toBeDisabled()
    }
    fireEvent.change(second, { target: { value: '0.001' } })
    await user.click(apply)
    await user.click(screen.getByText('Import with substitutions'))
    expect(retry).toHaveBeenCalledWith({
      'tea-green': [{ lotId: 'lot', quantity: 1.124 }, { lotId: 'b', quantity: 0.001 }],
    })
  })

  it('invalidates a draft if a later stock check no longer includes a chosen lot', async () => {
    const user = userEvent.setup()
    fetchLots.mockResolvedValueOnce([lot]).mockResolvedValueOnce([])
    render(<Issue shortages={[tea, { ...tea, key: 'tea-dark', variantName: 'Dark' }]} />)
    await user.click(screen.getAllByText('Substitute')[0]!)
    fireEvent.change(await screen.findByRole('spinbutton'), { target: { value: '1.125' } })
    await user.click(screen.getByText('Apply'))
    await user.click(screen.getByText('Substitute'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Stock you chose earlier has changed')
    expect(screen.getByText('Import with substitutions')).toBeDisabled()
    await user.click(screen.getByText('Clear choices'))
    expect(screen.queryByText(/Chosen/)).toBeNull()
  })

  it('reserves covered items once, subtracts other choices and restores an edited split on Cancel', async () => {
    const user = userEvent.setup()
    const shared = { ...tea, need: 0.225, reservedLots: [{ lotId: 'lot', quantity: 0.1 }] }
    fetchLots.mockResolvedValue([
      { ...lot, remaining: 0.5 },
      { ...lot, id: 'b', productName: 'Blend', remaining: 0.05 },
    ])
    render(<Issue shortages={[shared, { ...shared, key: 'tea-dark' }]} />)
    await user.click(screen.getAllByText('Substitute')[0]!)
    const first = await screen.findByLabelText(/Quantity of Breakfast/)
    expect(first).toHaveAttribute('max', '0.4')
    fireEvent.change(first, { target: { value: '0.225' } })
    await user.click(screen.getByText('Apply'))
    await user.click(screen.getByText('Substitute'))
    const second = await screen.findByLabelText(/Quantity of Breakfast/)
    expect(second).toHaveAttribute('max', '0.175')
    fireEvent.change(second, { target: { value: '0.225' } })
    expect(screen.getByText('Apply')).toBeDisabled()
    fireEvent.change(second, { target: { value: '0.175' } })
    fireEvent.change(screen.getByLabelText(/Quantity of Blend/), { target: { value: '0.05' } })
    expect(screen.getByText('0.225 / 0.225 required')).toBeVisible()
    await user.click(screen.getByText('Apply'))
    await user.click(screen.getAllByText('Change substitute')[1]!)
    const edit = await screen.findByLabelText(/Quantity of Breakfast/)
    expect(edit).toHaveAttribute('max', '0.175')
    expect(edit).toHaveValue(0.175)
    fireEvent.change(edit, { target: { value: '0.1' } })
    await user.click(screen.getByText('Cancel'))
    await user.click(screen.getByText('Import with substitutions'))
    expect(retry).toHaveBeenCalledWith({
      'tea-green': [{ lotId: 'lot', quantity: 0.225 }],
      'tea-dark': [{ lotId: 'lot', quantity: 0.175 }, { lotId: 'b', quantity: 0.05 }],
    })
  })

  it('hides fully reserved lots and leaves no draft on first Cancel', async () => {
    const user = userEvent.setup()
    render(<Issue shortages={[{ ...tea, reservedLots: [{ lotId: 'lot', quantity: 1.25 }] }]} />)
    await user.click(screen.getByText('Substitute'))
    expect(await screen.findByText(/No stock available/)).toBeVisible()
    expect(screen.queryByRole('spinbutton')).toBeNull()
    await user.click(screen.getByText('Cancel'))
    expect(screen.queryByText('Import with substitutions')).toBeNull()
    expect(screen.getByText('Substitute')).toBeEnabled()
  })

  it('keeps the last applied choice when a refresh is cancelled or fails, and ignores late lots', async () => {
    const user = userEvent.setup()
    let resolve!: (lots: CategoryLot[]) => void
    fetchLots.mockResolvedValueOnce([lot])
      .mockReturnValueOnce(new Promise(done => { resolve = done }))
      .mockRejectedValueOnce(new Error('offline'))
    render(<Issue />)
    await user.click(screen.getByText('Substitute'))
    fireEvent.change(await screen.findByRole('spinbutton'), { target: { value: '1.125' } })
    await user.click(screen.getByText('Apply'))
    await user.click(screen.getByText('Change substitute'))
    expect(screen.getByText('Import with substitutions')).toBeDisabled()
    await user.click(screen.getByText('Cancel'))
    await user.click(screen.getByText('Change substitute'))
    await act(async () => resolve([]))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load stock')
    await user.click(screen.getByText('Cancel'))
    expect(screen.getByText(/Chosen · Breakfast tea × 1.125/)).toBeVisible()
    await user.click(screen.getByText('Cancel substitutions'))
    expect(screen.queryByText(/Chosen/)).toBeNull()
  })

  it.each(['missing', 'reduced'])('asks for a retry if an automatic reservation is %s', async change => {
    const user = userEvent.setup()
    const lotId = change === 'missing' ? 'gone' : 'lot'
    render(<Issue shortages={[{ ...tea, reservedLots: [{ lotId, quantity: 1.251 }] }]} />)
    await user.click(screen.getByText('Substitute'))
    expect(await screen.findByRole('alert')).toHaveTextContent(/Cancel substitutions and retry.*current stock/)
    expect(screen.queryByText('Clear choices')).toBeNull()
    expect(screen.queryByRole('spinbutton')).toBeNull()
    expect(screen.getByText('Import with substitutions')).toBeDisabled()
    await user.click(screen.getByText('Cancel substitutions'))
    await user.click(screen.getByText('Retry order #42'))
    expect(retry).toHaveBeenCalledWith()
  })

  it.each(['removed', 'reduced'])('discards a %s choice on edit and only accepts a valid replacement', async change => {
    const user = userEvent.setup()
    const refreshed = change === 'removed' ? [] : [{ ...lot, remaining: 1.224 }]
    fetchLots.mockResolvedValueOnce([lot]).mockResolvedValue([
      ...refreshed, { ...lot, id: 'b', productName: 'Blend' },
    ])
    render(<Issue shortages={[{ ...tea, reservedLots: change === 'removed' ? [] : [{ lotId: 'lot', quantity: 0.1 }] }]} />)
    await user.click(screen.getByText('Substitute'))
    fireEvent.change(await screen.findByRole('spinbutton'), { target: { value: '1.125' } })
    await user.click(screen.getByText('Apply'))
    await user.click(screen.getByText('Change substitute'))
    expect(await screen.findByRole('alert')).toHaveTextContent(/previous choice is no longer available/)
    expect(screen.getByText('Apply')).toBeDisabled()
    expect(screen.getByText('Import with substitutions')).toBeDisabled()
    await user.click(screen.getByText('Cancel'))
    expect(screen.queryByText(/Chosen|Import with substitutions/)).toBeNull()
    await user.click(screen.getByText('Substitute'))
    fireEvent.change(await screen.findByLabelText(/Quantity of Blend/), { target: { value: '1.125' } })
    await user.click(screen.getByText('Apply'))
    await user.click(screen.getByText('Import with substitutions'))
    expect(retry).toHaveBeenCalledWith({ 'tea-green': [{ lotId: 'b', quantity: 1.125 }] })
  })

  it('blocks a saved manual choice that no longer fits alongside an automatic reservation', async () => {
    const user = userEvent.setup()
    const shared = { ...tea, reservedLots: [{ lotId: 'lot', quantity: 0.125 }] }
    fetchLots.mockResolvedValueOnce([lot]).mockResolvedValueOnce([{ ...lot, remaining: 1.249 }])
    render(<Issue shortages={[shared, { ...shared, key: 'tea-dark' }]} />)
    await user.click(screen.getAllByText('Substitute')[0]!)
    fireEvent.change(await screen.findByRole('spinbutton'), { target: { value: '1.125' } })
    await user.click(screen.getByText('Apply'))
    await user.click(screen.getByText('Substitute'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Stock you chose earlier has changed')
    expect(screen.getByText('Import with substitutions')).toBeDisabled()
    await user.click(screen.getByText('Clear choices'))
    expect(screen.queryByText(/Chosen/)).toBeNull()
  })

  it('does not spend the same stock twice for two variants and can discard the complete draft', async () => {
    const user = userEvent.setup()
    render(<Issue shortages={[tea, { ...tea, key: 'tea-dark', variantName: 'Dark' }]} />)
    await user.click(screen.getAllByText('Substitute')[0]!)
    fireEvent.change(await screen.findByRole('spinbutton'), { target: { value: '1.125' } })
    await user.click(screen.getByText('Apply'))
    await user.click(screen.getByText('Substitute'))
    const field = await screen.findByRole('spinbutton')
    expect(field).toHaveAttribute('max', '0.125')
    fireEvent.change(field, { target: { value: '1.125' } })
    expect(screen.getByText('Apply')).toBeDisabled()
    await user.click(screen.getByText('Cancel substitutions'))
    expect(screen.queryByText(/Chosen/)).toBeNull()
    expect(screen.queryByText('Import with substitutions')).toBeNull()
    expect(screen.queryByText(/full amount/)).toBeNull()
    await user.click(screen.getByText('Retry order #42'))
    expect(retry).toHaveBeenCalledWith()
  })
})
