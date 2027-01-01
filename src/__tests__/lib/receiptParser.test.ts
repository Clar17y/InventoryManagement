import { describe, expect, it } from 'vitest'
import { parseReceipt } from '../../features/inventory/receipts/receiptParser'

describe('UK purchase receipt', () => {
  it.each([
    ['2 Xx Breakfast Tea 3.00', 'Breakfast Tea'],
    ['2 xX Breakfast Tea 3.00', 'Breakfast Tea'],
    ['2 x TEA 3.00', 'TEA'],
    ['2 x XL Cookies 3.00', 'XL Cookies'],
    ['TEA 3.00\n2 x', 'TEA'],
  ])('keeps the printed line total and flags a lone prefix price in %s', (original, label) => {
    expect(parseReceipt(original).lines).toEqual([{ original, label, quantity: 2, totalPence: 300, uncertain: true }])
  })

  it.each([
    ['TEA £1.50', 'TEA', 1, 150],
    ['Milk 95p', 'Milk', 1, 95],
    ['Coffee GBP 2.20 A', 'Coffee', 1, 220],
    ['Cocoa .80', 'Cocoa', 1, 80],
    ['2 x TEA 1.50 3.00', 'TEA', 2, 300],
    ['3 Xx Earl Grey 0.40 1.20', 'Earl Grey', 3, 120],
    ['2 xX Breakfast Tea 3.00\n2 x 1.50', 'Breakfast Tea', 2, 300],
    ['2 x TEA 3.00\n2 @ 1.50 3.00', 'TEA', 2, 300],
    ['2 x TEA\n2 x £1.50', 'TEA', 2, 300],
    ['TEA 2 x 1.50 3.00', 'TEA', 2, 300],
    ['SOAP 2 x £1.20', 'SOAP', 2, 240],
    ['SOAP 2x£1.20', 'SOAP', 2, 240],
    ['SOAP 3 × 10p 30p', 'SOAP', 3, 30],
    ['TEA 3.00\n2 x 1.50', 'TEA', 2, 300],
    ['TEA 3.00\n2 Xx 1.50', 'TEA', 2, 300],
    ['TEA\n2 @ £1.50 3.00', 'TEA', 2, 300],
    ['TEA\n2x1.50', 'TEA', 2, 300],
    ['Tea 12 pack 3.50', 'Tea 12 pack', 1, 350],
    ['6 x 330ml FIZZ 4.00', '6 x 330ml FIZZ', 1, 400],
    ['6 x 330ml FIZZ 8.00\n2 x 4.00', '6 x 330ml FIZZ', 2, 800],
    ['JUICE 3x250ml 2.00', 'JUICE 3x250ml', 1, 200],
    ['COFFEE (12 pack) £3.50', 'COFFEE (12 pack)', 1, 350],
  ])('parses %s without guessing the pack contents', (original, label, quantity, totalPence) => {
    expect(parseReceipt(original).lines).toEqual([{ original, label, quantity, totalPence, uncertain: false }])
  })

  it.each(['2 HEINZ BEANS', '2 XXL Bags', '12345 TEA'])('flags a possible count or code in %s', label => {
    const result = parseReceipt(label + ' 3.00\nTOTAL 3.00')
    expect(result.lines).toMatchObject([{ label, quantity: 1, totalPence: 300, uncertain: true }])
  })

  it('does not turn totals, payment, dates, savings or negatives into products', () => {
    const extras = [
      'VAT 20% 0.40', 'Subtotal £3.50', 'Cash £5.00', 'Contactless Visa £2.00', 'Card payment £2.00',
      'Change 3.00', 'Mastercard 2.00', '01/01/2027 12:05', 'FRI 20.12.26 2.00', 'Coupon £0.50',
      'Discount 1.00', 'TEA -£1.50', 'SOAP − 0.50', 'TEA 1.00-', 'Refund 0.20', 'Savings 0.50',
      'TEA (1.20)', 'TEA £-1.00', 'Amount paid 2.00', 'Total items 4.00',
    ]
    const result = parseReceipt(['TEA 2.00', ...extras, 'TOTAL:£2.00'].join('\n'))
    expect(result.lines).toHaveLength(1)
    expect(result.ignored).toEqual(extras)
    expect(result.adjustments).toBe(true)
    expect(result.totalPence).toBe(200)
  })

  it('recognises merchandise containing receipt words without mistaking payment lines for stock', () => {
    const goods = ['Birthday Card', 'Cashmere socks', 'Date & walnut cake', 'Gift item']
    const payments = ['Card 10.00', 'Gift card 5.00', '4 items 10.00', 'Cashback 20.00', 'Time 11:45']
    const result = parseReceipt([...goods.map(name => name + ' 2.50'), ...payments].join('\n'))
    expect(result.lines.map(line => line.label)).toEqual(goods)
    expect(result.ignored).toEqual(payments)
  })

  it('flags ambiguous decimal marks on priced lines but never turns a time into a price', () => {
    const result = parseReceipt('3 x 250ml JUICE 2,55\nHONEY £2:30\nLONDON 11:30\nTOTAL 4.85')
    expect(result.lines).toMatchObject([
      { label: '3 x 250ml JUICE', totalPence: 255, uncertain: true },
      { label: 'HONEY', totalPence: 230, uncertain: true },
    ])
    expect(result.ignored).toEqual(['LONDON 11:30'])
  })

  it('preserves repeated lines and flags ambiguous prices and conflicting totals', () => {
    const result = parseReceipt('TEA 1.50\nTEA 1.50\nSOAP 2 x £1.20 2.10\nTOTAL 5.10\nAmount due £5.20')
    expect(result.lines.map(row => row.label)).toEqual(['TEA', 'TEA', 'SOAP'])
    expect(result.lines[2]).toMatchObject({ uncertain: true, totalPence: 210, quantity: 2 })
    expect(result.totalPence).toBeNull()
    expect(result.conflictingTotals).toBe(true)
    expect(parseReceipt('TEA 2.00\n2 x 1.50').lines[0]).toMatchObject({ uncertain: true, totalPence: 200 })
    expect(parseReceipt('2 x TEA 3.00\n3 x 1.00').lines[0]).toMatchObject({
      label: 'TEA', quantity: 2, totalPence: 300, uncertain: true,
    })
  })

  it('keeps unrecognised lines available for review', () => {
    expect(parseReceipt('2 Xx 1.50').lines).toEqual([])
    const ignored = ['***', 'TEA 1.234', 'SOAP 0 x 1.50', '123456 2.00', '£1.80', 'HANDLE 1250']
    expect(parseReceipt(ignored.join('\n'))).toMatchObject({ ignored, lines: [], totalPence: null })
    expect(parseReceipt('').lines).toEqual([])
  })
})
