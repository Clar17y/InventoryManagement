import { createHash } from 'node:crypto'
import { Prisma, type PrismaClient } from '@prisma/client'
import {
  receiptUnitCost,
  type InventoryAddReceiptBody,
  type InventoryAddReceiptResponse,
} from '#contracts/routes/inventory'

export class ReceiptError extends Error {
  constructor(readonly status: 400 | 409, message: string) {
    super(message)
  }
}

type ReceivedCost = { productId: string; unitCost: number }

// Serialise cost changes for the same products, always taking locks in ID order.
// Ordinary barcode entries and receipt drafts use the same cost history.
export async function recordReceivedCosts(tx: Prisma.TransactionClient, lines: ReceivedCost[]) {
  const latest = new Map(lines.map(({ productId, unitCost }) => [productId, unitCost]))
  const ids = [...latest.keys()]
  // Archiving a category does not retire its active products. They still
  // appear in product search and can be required by an existing hamper.
  const active = await tx.$queryRaw<{ id: string }[]>`
    SELECT p.id FROM "Product" p
    WHERE p.id IN (${Prisma.join(ids)}) AND p."isActive"
    ORDER BY p.id FOR NO KEY UPDATE OF p
  `
  if (active.length !== ids.length) {
    const available = new Set(active.map(p => p.id))
    const row = lines.findIndex(line => !available.has(line.productId)) + 1
    throw new ReceiptError(400, `The product on line ${row} is no longer available. Choose another product.`)
  }

  const openCosts = await tx.productCost.findMany({
    where: { productId: { in: ids }, effectiveTo: null },
    select: { productId: true, unitCost: true },
  })
  const current = new Map(openCosts.map(cost => [cost.productId, Number(cost.unitCost)]))
  // Each lot keeps its own price. As with successive manual entries, the last
  // line for a product sets its current price.
  const changed = ids.filter(id => current.get(id) !== latest.get(id))
  if (!changed.length) return

  const now = new Date()
  await tx.productCost.updateMany({
    where: { productId: { in: changed }, effectiveTo: null },
    data: { effectiveTo: now },
  })
  await tx.productCost.createMany({
    data: changed.map(productId => ({ productId, unitCost: latest.get(productId)!, effectiveFrom: now })),
  })
}

export async function receiveReceipt(
  db: Pick<PrismaClient, '$transaction'>,
  { requestId, items }: InventoryAddReceiptBody,
): Promise<InventoryAddReceiptResponse> {
  const itemsHash = createHash('sha256').update(JSON.stringify(items)).digest('hex')
  return db.$transaction(async tx => {
    // A simultaneous retry waits for the first insert to commit or roll back.
    const claim = await tx.stockReceiptImport.createMany({
      data: [{ requestId, itemsHash }],
      skipDuplicates: true,
    })
    if (!claim.count) {
      const saved = await tx.stockReceiptImport.findUniqueOrThrow({ where: { requestId } })
      if (saved.itemsHash !== itemsHash) {
        throw new ReceiptError(409, 'This receipt was already saved with different items. Check Inventory before adding more stock.')
      }
      return { added: items.length, alreadyImported: true }
    }

    const lots = items.map(({ productId, quantity, totalPence, expiresAt }) => ({
      productId,
      quantity,
      remaining: quantity,
      unitCost: receiptUnitCost(totalPence, quantity),
      expiresAt: expiresAt ? new Date(expiresAt) : null,
    }))
    await recordReceivedCosts(tx, lots)
    const result = await tx.inventoryLot.createMany({ data: lots })
    return { added: result.count, alreadyImported: false }
  })
}
