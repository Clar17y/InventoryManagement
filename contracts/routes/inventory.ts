import { z } from 'zod'
import { cuidSchema, isoDateTimeSchema } from '../http/primitives'
import {
  inventoryCategoryLotSchema,
  inventoryCategorySummarySchema,
  inventoryLotSchema,
} from '../domain/inventory'
import { categorySchema } from '../domain/category'
import { productSchema } from '../domain/product'
import {
  paginatedResponseSchema,
  paginationQuerySchema,
  queryBooleanSchema,
} from '../http/pagination'

export const inventoryCategoryIdParamSchema = cuidSchema

export const inventoryProductIdParamSchema = cuidSchema

export const inventoryLotIdParamSchema = cuidSchema

export const inventoryByCategoryResponseSchema = z.array(inventoryCategorySummarySchema)

export const inventoryLotsResponseSchema = z.array(inventoryLotSchema)

export const inventoryLotsByCategoryResponseSchema = z.array(inventoryCategoryLotSchema)

export const inventoryLotResponseSchema = inventoryLotSchema

export const inventoryAddLotBodySchema = z.object({
  productId: cuidSchema,
  quantity: z.number().positive(),
  unitCost: z.number().nonnegative(),
  expiresAt: isoDateTimeSchema.optional(),
})

// Convert the final line price, in pence, to the lot's four-decimal pound price.
// Integer thousandths keep half-penny boundaries identical in the preview and DB.
export function receiptUnitCost(totalPence: number, quantity: number): number {
  const thousandths = Math.round(quantity * 1000)
  return Math.floor((totalPence * 100_000 + Math.floor(thousandths / 2)) / thousandths) / 10_000
}

const receiptItemSchema = z.object({
  productId: cuidSchema,
  quantity: z.number().positive().max(9_999_999.999)
    .refine(value => Math.round(value * 1000) / 1000 === value, 'Use at most 3 decimal places.'),
  totalPence: z.number().int().min(0).max(9_999_999_999),
  expiresAt: isoDateTimeSchema.optional(),
}).strict().refine(({ totalPence, quantity }) => {
  const cost = receiptUnitCost(totalPence, quantity)
  return cost <= 999_999.9999 && (cost > 0 || totalPence === 0)
}, 'Check the quantity and total. The unit cost is outside the range we can store.')

export const inventoryAddReceiptBodySchema = z.object({
  requestId: z.string().uuid(),
  items: z.array(receiptItemSchema).min(1).max(100),
}).strict()

export const inventoryAddReceiptResponseSchema = z.object({
  added: z.number().int().positive(),
  alreadyImported: z.boolean(),
})

export type InventoryAddReceiptBody = z.infer<typeof inventoryAddReceiptBodySchema>
export type InventoryAddReceiptResponse = z.infer<typeof inventoryAddReceiptResponseSchema>

export const inventoryUpdateLotBodySchema = z.object({
  quantity: z.number().positive().optional(),
  remaining: z.number().nonnegative().optional(),
  unitCost: z.number().nonnegative().optional(),
  expiresAt: isoDateTimeSchema.nullable().optional(),
})

export const inventoryLowStockProductSchema = productSchema.extend({
  category: categorySchema,
  totalStock: z.number().finite().nonnegative(),
  totalRemaining: z.number().finite().nonnegative(),
  lotCount: z.number().int().nonnegative(),
})

export const inventoryLowStockResponseSchema = z.array(inventoryLowStockProductSchema)

export const inventorySortSchema = z.enum([
  'category',
  'stock-desc',
  'stock-asc',
  'name-asc',
  'name-desc',
  'cost-asc',
  'cost-desc',
  'newest',
  'oldest',
])

export const inventoryProductsQuerySchema = paginationQuerySchema.extend({
  categoryId: cuidSchema.optional(),
  search: z.string().trim().max(200).optional(),
  lowStockOnly: queryBooleanSchema.default(false),
  sort: inventorySortSchema.default('category'),
})

export const inventoryProductSchema = inventoryLowStockProductSchema.extend({
  currentCost: z.number().finite().nonnegative().nullable(),
})

export const inventoryProductsTotalsSchema = z.object({
  totalUnitItems: z.number().finite().nonnegative(),
  totalLots: z.number().int().nonnegative(),
})

export const inventoryProductsResponseSchema = paginatedResponseSchema(inventoryProductSchema).extend({
  totals: inventoryProductsTotalsSchema,
})

export const inventoryExpiringResponseSchema = z.array(inventoryLotSchema)

export type InventoryCategoryIdParam = z.infer<typeof inventoryCategoryIdParamSchema>
export type InventoryProductIdParam = z.infer<typeof inventoryProductIdParamSchema>
export type InventoryLotIdParam = z.infer<typeof inventoryLotIdParamSchema>
export type InventoryByCategoryResponse = z.infer<typeof inventoryByCategoryResponseSchema>
export type InventoryLotsResponse = z.infer<typeof inventoryLotsResponseSchema>
export type InventoryLotsByCategoryResponse = z.infer<typeof inventoryLotsByCategoryResponseSchema>
export type InventoryLotResponse = z.infer<typeof inventoryLotResponseSchema>
export type InventoryAddLotBody = z.input<typeof inventoryAddLotBodySchema>
export type InventoryUpdateLotBody = z.input<typeof inventoryUpdateLotBodySchema>
export type InventoryLowStockProduct = z.infer<typeof inventoryLowStockProductSchema>
export type InventoryLowStockResponse = z.infer<typeof inventoryLowStockResponseSchema>
export type InventorySort = z.infer<typeof inventorySortSchema>
export type InventoryProductsQuery = z.input<typeof inventoryProductsQuerySchema>
export type ParsedInventoryProductsQuery = z.infer<typeof inventoryProductsQuerySchema>
export type InventoryProduct = z.infer<typeof inventoryProductSchema>
export type InventoryProductsTotals = z.infer<typeof inventoryProductsTotalsSchema>
export type InventoryProductsResponse = z.infer<typeof inventoryProductsResponseSchema>
export type InventoryExpiringResponse = z.infer<typeof inventoryExpiringResponseSchema>
