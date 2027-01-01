import { describe, expect, it } from 'vitest'
import { checkRow, createRow, exactMatch } from '../../features/inventory/receipts/receiptDraft'
import type { Product } from '../../lib/api'

const tea = { id: 'cl12345678901234567890123', name: 'Tea', unit: 'units', isActive: true } as Product
const row = { ...createRow(0), product: tea, quantity: '3', paid: '1.00' }

describe('stock receipt draft', () => {
  it('uses the same four-decimal unit cost as the server and stores whole pence', () => {
    expect(checkRow(row)).toMatchObject({ unitCost: 0.3333, item: { quantity: 3, totalPence: 100 } })
    expect(checkRow({ ...row, quantity: '0.125', paid: '.29' })).toMatchObject({ unitCost: 2.32, item: { totalPence: 29 } })
    expect(checkRow({ ...row, paid: '0' }).item?.totalPence).toBe(0)
    expect(checkRow({ ...row, quantity: '9999999.999', paid: '99999999.99' }).item).toBeTruthy()
  })

  it.each(['', '-1', '1e2', '1.0001', 'NaN', '1.1.0', '1 ', '100000000'])('rejects invalid numeric input %s', value => {
    expect(checkRow({ ...row, quantity: value }).item).toBeNull()
    expect(checkRow({ ...row, paid: value }).item).toBeNull()
  })

  it('rejects missing products, zero or excessive quantities, fractional pence and unstoreable costs', () => {
    for (const changes of [
      { product: null }, { quantity: '0' }, { quantity: '10000000' }, { paid: '1.234' },
      { quantity: '0.001', paid: '1000' }, { quantity: '9999999', paid: '0.01' },
    ]) expect(checkRow({ ...row, ...changes }).item).toBeNull()
  })

  it('requires review of measured products and pack sizes', () => {
    expect(checkRow(row).checkUnits).toBe(false)
    expect(checkRow({ ...row, product: { ...tea, unit: 'kg' } }).checkUnits).toBe(true)
    expect(checkRow({ ...row, product: { ...tea, name: 'Tea 6pk' } }).checkUnits).toBe(true)
  })

  it('only matches unique active names on a complete page', () => {
    function lookup(items: Product[], total = items.length) {
      return exactMatch('TEA', { items, pagination: { page: 1, pageSize: 25, totalItems: total, totalPages: Math.ceil(total / 25) } })
    }
    expect(lookup([tea, { ...tea, name: 'Iced Tea' }])).toBe(tea)
    expect(lookup([tea, tea])).toBeNull()
    expect(lookup([tea], 30)).toBeNull()
    expect(lookup([{ ...tea, isActive: false }])).toBeNull()
    expect(lookup([])).toBeNull()
  })
})
