import { inventoryAddReceiptBodySchema, receiptUnitCost, type InventoryAddReceiptResponse } from '#contracts/routes/inventory'
import type { Product, ProductsListResponse } from '../../../lib/api'
import type { ReceiptLine } from './receiptParser'

export type SavedReceipt = InventoryAddReceiptResponse & { totalPence: number }

export interface DraftRow {
  id: number
  line?: ReceiptLine
  product: Product | null
  quantity: string
  paid: string
  expiry: string
}

export function createRow(id: number, line?: ReceiptLine): DraftRow {
  return {
    id, line, product: null, expiry: '',
    quantity: String(line?.quantity ?? 1),
    paid: line ? (line.totalPence / 100).toFixed(2) : '',
  }
}

export function exactMatch(label: string, { items, pagination }: ProductsListResponse) {
  if (pagination.totalItems !== items.length || pagination.totalPages > 1) return null
  const matches = items.filter(item => item.name.trim().toLowerCase() === label.toLowerCase())
  return matches.length === 1 && matches[0]!.isActive ? matches[0]! : null
}

export function checkRow({ product, line, quantity, paid, expiry }: DraftRow) {
  const qty = Number(quantity)
  const validQty = /^(?:\d+|\d*\.\d{1,3})$/.test(quantity) && qty > 0 && qty <= 9_999_999.999
  const totalPence = /^(?:\d+|\d*\.\d{1,2})$/.test(paid) && Number(paid) < 100_000_000
    ? Math.round(Number(paid) * 100) : null
  const unitCost = validQty && totalPence !== null ? receiptUnitCost(totalPence, qty) : null
  const item = inventoryAddReceiptBodySchema.shape.items.element.safeParse({
    productId: product?.id,
    quantity: qty,
    totalPence,
    ...(expiry ? { expiresAt: expiry + 'T23:59:59.999Z' } : {}),
  })
  const pack = /\b(?:packs?|multipack|pk|box of|case of)\b|\d\s*(?:[x×]\s*\d+|pk|packs?|ml|cl|l|kg|g|oz|m)\b/i
  const checkUnits = product && (!/^units?$/i.test(product.unit) || pack.test(product.name) || pack.test(line?.label ?? ''))
  return {
    validQty, totalPence, unitCost, checkUnits,
    item: validQty && item.success ? item.data : null,
    error: product && validQty && totalPence !== null && !item.success ? item.error.issues[0]?.message : null,
  }
}
