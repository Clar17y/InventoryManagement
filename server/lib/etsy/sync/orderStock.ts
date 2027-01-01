import type { PickRule, Prisma } from '@prisma/client'
import type { EtsyOrderFailure, EtsyStockShortage } from '#contracts/domain/etsy'
import { prisma } from '../../prisma'
import {
  allocationLine,
  getStockAvailability,
  loadStock,
  thousandths,
  type AllocationLine,
  type Stock,
} from '../../sales/allocation'
import { SyncHttpError } from './errors'
import { allocateAlternatives } from './stockAlternatives'

type Selection = { lotId: string; quantity: number }
export type AllocationOverridesByNeedKey = Record<string, Selection[]>
type Consumption = Selection & { unitCost: number }

export interface OrderLine {
  title: string
  quantity: number
  unitPrice: number
  hamperId: string
  variantId: string | null
  variantName?: string
  requirements: Array<{ categoryId: string; categoryName: string; quantity: number; pickRule: PickRule }>
}

interface Need {
  key: string
  categoryId: string
  categoryName: string
  pickRule: PickRule
  variantId: string | null
  variantName?: string
  items: Set<string>
  required: number
  parts: Array<{ index: number; required: number }>
}

// Keep the existing category/variant key used by the substitution UI. Quantities
// stay in thousandths until we write consumptions or report a shortage.
export function groupStockNeeds(lines: OrderLine[], overrides: AllocationOverridesByNeedKey = {}) {
  const needs = new Map<string, Need>()
  lines.forEach((line, index) => {
    for (const { categoryId, categoryName, quantity, pickRule } of line.requirements) {
      const key = categoryId + '-' + (line.variantId || 'all')
      let need = needs.get(key)
      if (!need) {
        need = {
          key, categoryId, categoryName, pickRule,
          variantId: line.variantId, variantName: line.variantName,
          items: new Set(), parts: [], required: 0,
        }
        needs.set(key, need)
      }
      const required = thousandths(quantity) * line.quantity
      need.required += required
      need.items.add(line.title)
      need.parts.push({ index, required })
    }
  })
  return { needs, overrides }
}

function invalidSubstitution(message: string) {
  return new SyncHttpError(400, {
    code: 'invalid_substitution', error: 'Invalid substitution', message,
  } satisfies EtsyOrderFailure)
}

function stockChanged(need: Need) {
  return new SyncHttpError(409, {
    code: 'stock_changed',
    error: 'Stock changed during import',
    message: 'Stock changed for ' + need.categoryName + '. Refresh stock and retry this order.',
  } satisfies EtsyOrderFailure)
}

async function selectOverride(
  need: Need,
  override: Selection[],
  reserved: ReadonlyMap<string, number>,
  tx?: Prisma.TransactionClient
) {
  function invalid(message: string): never {
    if (tx) throw stockChanged(need)
    throw invalidSubstitution(message)
  }

  const requested = new Map<string, number>()
  let total = 0
  for (const { lotId, quantity } of override) {
    const amount = thousandths(quantity)
    if (!Number.isSafeInteger(amount) || amount <= 0 || Math.abs(amount / 1000 - quantity) > 1e-9) {
      invalid('Substitution quantities must be positive with at most three decimal places.')
    }
    requested.set(lotId, (requested.get(lotId) ?? 0) + amount)
    total += amount
  }
  if (total !== need.required) {
    invalid(`Substitution for ${need.key} must match the required quantity (selected ${total / 1000}, need ${need.required / 1000}).`)
  }

  const lots = await (tx ?? prisma).inventoryLot.findMany({
    where: { id: { in: [...requested.keys()] } },
    include: { product: true },
  })
  const byId = new Map(lots.map(lot => [lot.id, lot]))
  const allocations: AllocationLine[] = []
  for (const [lotId, selected] of requested) {
    const lot = byId.get(lotId)
    if (!lot) invalid('Substitution contains unknown lot(s): ' + lotId)
    if (!lot.product.isActive) invalid(`Lot ${lotId} belongs to an archived product.`)
    if (lot.product.categoryId !== need.categoryId) {
      invalid(`Lot ${lotId} is not in the required category for ${need.key}.`)
    }
    const available = thousandths(Number(lot.remaining)) - (reserved.get(lotId) ?? 0)
    if (available < selected) {
      invalid(`Lot ${lotId} does not have enough remaining stock (selected ${selected / 1000}, remaining ${available / 1000}).`)
    }
    allocations.push({
      lotId, productId: lot.product.id, productName: lot.product.name,
      quantity: selected / 1000, unitCost: Number(lot.unitCost),
    })
  }
  return allocations
}

function explainShortage(
  need: Need,
  stock: Stock,
  allocations: AllocationLine[],
  reserved: ReadonlyMap<string, number>,
  reservedLots: Selection[],
) {
  const { unavailableProducts, isProductRestricted } = stock
  const others = new Map(reserved)
  let have = 0
  for (const { lotId, quantity } of allocations) {
    const amount = thousandths(quantity)
    have += amount
    others.set(lotId, (others.get(lotId) ?? 0) - amount)
  }
  const { eligibleProducts, reservedForOrder } = getStockAvailability(stock, need.pickRule, others)
  const names = new Set(allocations.map(a => a.productName))
  return {
    key: need.key, categoryId: need.categoryId, categoryName: need.categoryName,
    variantId: need.variantId, variantName: need.variantName, pickRule: need.pickRule,
    items: [...need.items],
    productName: isProductRestricted && eligibleProducts.length === 1
      ? eligibleProducts[0].productName : names.size === 1 ? allocations[0].productName : undefined,
    isProductRestricted, eligibleProducts, reservedForOrder,
    ...(reservedLots.length > 0 && { reservedLots }),
    ...(unavailableProducts.length > 0 && { unavailableProducts }),
    need: need.required / 1000, have: have / 1000, missing: (need.required - have) / 1000,
  } satisfies EtsyStockShortage
}

// Rebuild the entire plan inside the transaction before deducting anything.
// Conditional writes also cover changes between the transactional read and write.
export async function allocateOrderStock(
  { needs, overrides }: ReturnType<typeof groupStockNeeds>,
  lineCount: number,
  tx?: Prisma.TransactionClient
) {
  const reserved = new Map<string, number>()
  const shortages: ReturnType<typeof explainShortage>[] = []
  const plans: Array<{ need: Need; allocations: AllocationLine[] }> = []
  const consumptions = Array.from({ length: lineCount }, (): Consumption[] => [])

  function reserve(need: Need, allocations: AllocationLine[]) {
    for (const { lotId, quantity } of allocations) {
      reserved.set(lotId, (reserved.get(lotId) ?? 0) + thousandths(quantity))
    }
    plans.push({ need, allocations })
  }

  for (const [key, selections] of Object.entries(overrides)) {
    const need = needs.get(key)
    if (!need) throw invalidSubstitution(`Substitution for ${key} no longer matches this order.`)
    reserve(need, await selectOverride(need, selections, reserved, tx))
  }

  // Rank by the products still in stock after explicit picks. A variant ID
  // alone doesn't imply a restriction. Unmapped needs can use the whole category.
  const categories = new Map<string, Stock>()
  const automatic = new Map<string, Array<{ need: Need; stock: Stock; choices: number }>>()
  for (const need of needs.values()) {
    if (Object.hasOwn(overrides, need.key)) continue
    const stock = await loadStock(need.categoryId, need.variantId, tx ?? prisma, categories)
    const choices = stock.isProductRestricted
      ? stock.products.filter(product => product.lots.some(lot =>
        thousandths(Number(lot.remaining)) > (reserved.get(lot.id) ?? 0))).length
      : Infinity
    const group = automatic.get(need.categoryId) ?? []
    group.push({ need, stock, choices })
    automatic.set(need.categoryId, group)
  }
  for (const group of automatic.values()) {
    group.sort((a, b) => a.choices - b.choices)
    const choices = group.map(({ need, stock }) => ({
      required: need.required,
      lots: getStockAvailability(stock, need.pickRule, reserved).lots,
    }))
    const results = allocateAlternatives(choices)
    const covered = new Map<string, number>()
    const incomplete = []
    for (const [index, { need, stock }] of group.entries()) {
      const { picks, missing } = results[index]
      if (missing && tx) throw stockChanged(need)
      const allocations: AllocationLine[] = []
      for (const lot of choices[index].lots) {
        const amount = picks.get(lot.id)
        if (!amount) continue
        allocations.push(allocationLine(lot, amount))
        if (!missing) covered.set(lot.id, (covered.get(lot.id) ?? 0) + amount)
      }
      reserve(need, allocations)
      if (missing) incomplete.push({ need, stock, allocations })
    }
    // A substitute replaces an entire incomplete need. Only completed automatic
    // picks are unavailable to the picker, including those on later lines.
    const reservedLots = Array.from(covered, ([lotId, amount]) => ({ lotId, quantity: amount / 1000 }))
    for (const { need, stock, allocations } of incomplete) {
      shortages.push(explainShortage(need, stock, allocations, reserved, reservedLots))
    }
  }

  if (shortages.length) {
    // Do not suggest a substitute that a later line already needs.
    const explained: EtsyStockShortage[] = []
    for (const shortage of shortages) {
      const eligibleIds = new Set(shortage.eligibleProducts.map(p => p.productId))
      const category = shortage.isProductRestricted
        ? await loadStock(shortage.categoryId, null, prisma, categories)
        : null
      const otherProducts = category
        ? getStockAvailability(category, shortage.pickRule, reserved)
          .eligibleProducts.filter(p => !eligibleIds.has(p.productId) && p.available > 0)
        : []
      explained.push({ ...shortage, otherProducts })
    }
    const details = explained.map(s => {
      const product = s.productName ? ' (' + s.productName + ')' : ''
      return `${s.categoryName}${product}: need ${s.need}, have ${s.have}`
    })
    throw new SyncHttpError(400, {
      code: 'insufficient_stock', error: 'Insufficient stock to fulfill order',
      message: 'Insufficient stock \u2192 ' + details.join(', '), shortages: explained,
    } satisfies EtsyOrderFailure)
  }

  if (!tx) return consumptions
  for (const { need, allocations } of plans) {
    for (const { lotId, productId, quantity } of allocations) {
      const { count } = await tx.inventoryLot.updateMany({
        where: {
          id: lotId, productId, remaining: { gte: quantity },
          product: { categoryId: need.categoryId, isActive: true },
        },
        data: { remaining: { decrement: quantity } },
      })
      if (count !== 1) throw stockChanged(need)
    }

    // Split the exact picks back across the lines that contributed to this key.
    let cursor = 0
    for (const { index, required } of need.parts) {
      let remaining = required
      while (remaining > 0) {
        const pick = allocations[cursor]
        if (!pick) throw stockChanged(need)
        const available = thousandths(pick.quantity)
        const take = Math.min(available, remaining)
        consumptions[index].push({ lotId: pick.lotId, quantity: take / 1000, unitCost: pick.unitCost })
        remaining -= take
        if (available === take) cursor++
        else pick.quantity = (available - take) / 1000
      }
    }
  }
  return consumptions
}
