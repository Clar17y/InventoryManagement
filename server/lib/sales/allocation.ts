import type { PickRule, Prisma, PrismaClient } from '@prisma/client'
import { prisma } from '../prisma'

// Type for Prisma client or transaction client
export type PrismaClientLike = PrismaClient | Omit<PrismaClient, '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'>

export interface AllocationLine {
  lotId: string
  productId: string
  productName: string
  quantity: number
  unitCost: number
}

export interface RequirementAllocation {
  categoryId: string
  categoryName: string
  productId?: string      // Set when variant maps to specific product
  productName?: string    // Set when variant maps to specific product
  quantityRequired: number
  allocations: AllocationLine[]
  totalCost: number
  fulfilled: boolean
}

type LotWithProduct = {
  id: string
  remaining: number
  unitCost: unknown
  receivedAt: Date
  expiresAt: Date | null
  productId: string
  productName: string
}

function sortLotsByPickRule(lots: LotWithProduct[], pickRule: PickRule): LotWithProduct[] {
  return [...lots].sort((a, b) => {
    switch (pickRule) {
      case 'FIFO':
        return a.receivedAt.getTime() - b.receivedAt.getTime()
      case 'FEFO':
        if (!a.expiresAt && !b.expiresAt) return a.receivedAt.getTime() - b.receivedAt.getTime()
        if (!a.expiresAt) return 1
        if (!b.expiresAt) return -1
        return a.expiresAt.getTime() - b.expiresAt.getTime()
      case 'CHEAPEST':
        return Number(a.unitCost) - Number(b.unitCost)
      case 'MANUAL':
      default:
        return a.receivedAt.getTime() - b.receivedAt.getTime()
    }
  })
}

// InventoryLot, HamperRequirement and SaleConsumption use Decimal(10, 3).
export function thousandths(quantity: number) {
  return Math.round(quantity * 1000)
}

export interface Stock {
  categoryId: string
  categoryName: string
  isProductRestricted: boolean
  products: Prisma.ProductGetPayload<{ include: { lots: true } }>[]
  unavailableProducts: Array<{ productName: string; reason: 'archived' | 'different_category' }>
}

// Cache only category-wide reads, scoped to one planning pass. A variant with
// mappings stays restricted even if none of its products are eligible anymore.
export async function loadStock(
  categoryId: string,
  variantId: string | null,
  client: PrismaClientLike,
  categories?: Map<string, Stock>
): Promise<Stock> {
  const lots = { where: { remaining: { gt: 0 } } }
  if (variantId) {
    const mappings = await client.hamperVariantMapping.findMany({
      where: { variantId, categoryId },
      orderBy: { priority: 'asc' },
      include: { category: true, product: { include: { lots } } },
    })
    if (mappings.length) {
      const products: Stock['products'] = []
      const unavailableProducts: Stock['unavailableProducts'] = []
      for (const { product } of mappings) {
        if (!product.isActive || product.categoryId !== categoryId) {
          unavailableProducts.push({
            productName: product.name,
            reason: product.isActive ? 'different_category' : 'archived',
          })
        } else {
          products.push(product)
        }
      }
      return {
        categoryId,
        categoryName: mappings[0].category.name,
        products,
        unavailableProducts,
        isProductRestricted: true,
      }
    }
  }

  const cached = categories?.get(categoryId)
  if (cached) return cached
  const category = await client.componentCategory.findUnique({
    where: { id: categoryId },
    include: { products: { where: { isActive: true }, include: { lots } } },
  })
  const stock = {
    categoryId,
    categoryName: category?.name ?? 'Unknown',
    products: category?.products ?? [],
    unavailableProducts: [],
    isProductRestricted: false,
  }
  categories?.set(categoryId, stock)
  return stock
}

// Use one source for allocation and its explanation, including mapped products
// with no lots. Reservations are in thousandths, scoped to one order.
export function getStockAvailability(
  stock: Stock,
  pickRule: PickRule,
  reserved: ReadonlyMap<string, number> = new Map()
) {
  const { products, isProductRestricted } = stock
  const seen = new Set<string>()
  const lots: LotWithProduct[] = []
  let reservedForOrder = 0
  const eligibleProducts = products.map(product => {
    const productLots: LotWithProduct[] = []
    let available = 0
    for (const lot of product.lots) {
      if (seen.has(lot.id)) continue
      seen.add(lot.id)
      const quantity = thousandths(Number(lot.remaining))
      const held = Math.min(quantity, reserved.get(lot.id) ?? 0)
      reservedForOrder += held
      available += quantity - held
      productLots.push({
        ...lot, productId: product.id, productName: product.name, remaining: quantity - held,
      })
    }
    // Variant alternatives are ordered by priority. Only sort within each alternative.
    lots.push(...(isProductRestricted ? sortLotsByPickRule(productLots, pickRule) : productLots))
    return { productId: product.id, productName: product.name, unit: product.unit, available: available / 1000 }
  })

  return {
    eligibleProducts, reservedForOrder: reservedForOrder / 1000,
    lots: isProductRestricted ? lots : sortLotsByPickRule(lots, pickRule),
  }
}

export function allocationLine(lot: LotWithProduct, amountInThousandths: number): AllocationLine {
  return {
    lotId: lot.id, productId: lot.productId, productName: lot.productName,
    quantity: amountInThousandths / 1000, unitCost: Number(lot.unitCost),
  }
}

export function allocateWithAvailability(
  stock: Stock,
  quantityNeeded: number,
  pickRule: PickRule,
  reserved?: ReadonlyMap<string, number>
) {
  const { categoryId, categoryName, isProductRestricted, unavailableProducts } = stock
  const { eligibleProducts, reservedForOrder, lots } = getStockAvailability(stock, pickRule, reserved)
  const allocations: AllocationLine[] = []
  let remaining = thousandths(quantityNeeded)
  let totalCost = 0
  for (const lot of lots) {
    if (remaining <= 0) break
    const take = Math.min(remaining, lot.remaining)
    if (take <= 0) continue
    const line = allocationLine(lot, take)
    allocations.push(line)
    totalCost += line.quantity * line.unitCost
    remaining -= take
  }

  const mapped = isProductRestricted && eligibleProducts.length === 1 ? eligibleProducts[0] : undefined
  const allocation: RequirementAllocation = {
    categoryId,
    categoryName,
    ...(mapped && { productId: mapped.productId, productName: mapped.productName }),
    quantityRequired: quantityNeeded,
    allocations,
    totalCost,
    fulfilled: remaining <= 0,
  }
  return { allocation, eligibleProducts, unavailableProducts, isProductRestricted, reservedForOrder }
}

export async function allocateStockForRequirement(
  categoryId: string,
  quantityNeeded: number,
  pickRule: PickRule,
  client: PrismaClientLike = prisma
): Promise<RequirementAllocation> {
  const stock = await loadStock(categoryId, null, client)
  return allocateWithAvailability(stock, quantityNeeded, pickRule).allocation
}

export async function allocateStockForVariantRequirement(
  variantId: string,
  categoryId: string,
  quantityNeeded: number,
  pickRule: PickRule,
  client: PrismaClientLike = prisma
): Promise<RequirementAllocation> {
  const stock = await loadStock(categoryId, variantId, client)
  return allocateWithAvailability(stock, quantityNeeded, pickRule).allocation
}
