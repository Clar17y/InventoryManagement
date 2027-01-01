import { prisma } from '../../prisma';
import { etsyClient } from '../../etsyClient';
import {
  allocateOrderStock,
  groupStockNeeds,
  type AllocationOverridesByNeedKey,
  type OrderLine,
} from './orderStock';
import { calculateEtsyFees, calculatePackagingOverhead, SaleChannel } from '../../sales/fees';
import {
  logWorkflow,
  startLogSession,
  endLogSession,
} from '../debugLogger';
import { SyncHttpError } from './errors';
import { getListingInventoryCached } from '../inventoryCache';
import { hasDuplicateEtsySku } from '../matching';
import type { EtsyReceipt, EtsyTransaction } from '../types';
import { decodeHtmlEntities } from '../utils';
import {
  applyPaymentReconciliation,
  previewPaymentReconciliation,
} from '../fees/paymentReconciliation';
import { createPrismaFeeReconciliationRepository } from '../fees/reconciliationService';
import type {
  EtsyOrderFailure,
  EtsyOrderFeeReconciliation,
  EtsyOrdersBulkImportResult,
} from '#contracts/domain/etsy';

type SkuFallbackSafetyCache = Map<string, Promise<boolean>>

/**
 * Reconcile one newly-created Etsy sale after its stock/sale transaction has
 * committed. Payment lookup and normalization are deliberately best effort:
 * a failed lookup must never undo a successful local import.
 */
async function reconcileImportedSaleFees(
  saleId: string,
  receiptId: number,
): Promise<EtsyOrderFeeReconciliation> {
  try {
    const db = createPrismaFeeReconciliationRepository(prisma);
    const input = { receiptIds: [String(receiptId)] };
    const preview = await previewPaymentReconciliation(input, {
      client: etsyClient,
      db,
    });
    const change = preview.changes.find((candidate) => candidate.receiptId === String(receiptId));
    const failure = preview.failures.find((candidate) => candidate.receiptId === String(receiptId));
    let status = change?.newStatus ?? failure?.status ?? 'PENDING';
    let message = failure?.message ?? change?.message;

    // Only validated Payment evidence is allowed to update canonical money.
    // The apply path refetches evidence and checks the sale snapshot fingerprint.
    if (status === 'PAYMENT_SYNCED' && preview.canApplyCanonicalFees) {
      const applied = await applyPaymentReconciliation(
        { receiptIds: input.receiptIds, fingerprint: preview.fingerprint },
        { client: etsyClient, db },
      );
      const appliedChange = applied.changes.find((candidate) => candidate.receiptId === String(receiptId));
      status = appliedChange?.newStatus ?? status;
      message = applied.failures.find((candidate) => candidate.receiptId === String(receiptId))?.message
        ?? appliedChange?.message
        ?? message;
    }

    // Invalid/ambiguous Payment evidence is retained as a manual-review state.
    // This update is outside the import transaction and is itself best effort.
    if (status === 'MANUAL_REVIEW') {
      try {
        await prisma.sale.updateMany({
          where: {
            id: saleId,
            etsyFeeReconciliationStatus: { not: 'STATEMENT_VERIFIED' },
          },
          data: {
            etsyFeeReconciliationStatus: 'MANUAL_REVIEW',
            etsyFeeReconciliationSource: 'ETSY_PAYMENT_API',
            etsyFeeReconciledAt: new Date(),
          },
        });

        // Statement reconciliation is authoritative. Re-read after the
        // guarded write so a concurrent statement update wins in the result
        // returned to the importer as well as in the database.
        const authoritativeSale = await prisma.sale.findUnique({
          where: { id: saleId },
          select: { etsyFeeReconciliationStatus: true },
        });
        if (authoritativeSale) {
          status = authoritativeSale.etsyFeeReconciliationStatus;
        }
      } catch (error) {
        const updateMessage = error instanceof Error ? error.message : String(error);
        logWorkflow('IMPORT:RECONCILIATION', 'Could not persist manual Payment review status', {
          saleId,
          receiptId,
          error: updateMessage,
        });
        message = message ? `${message}; ${updateMessage}` : updateMessage;
      }
    }

    return message ? { status, message } : { status };
  } catch (error) {
    logWorkflow('IMPORT:RECONCILIATION', 'Payment reconciliation failed', {
      saleId,
      receiptId,
      error: error instanceof Error ? { message: error.message, stack: error.stack } : error,
    });
    return {
      status: 'PENDING',
      message: error instanceof Error ? error.message : 'Payment reconciliation unavailable',
    };
  }
}

/**
 * Start best-effort Payment reconciliation after the committed import has
 * returned its response. The scheduler owns the final rejection boundary so
 * an unexpected reconciliation error cannot become an unhandled rejection.
 */
export function scheduleImportedSaleFeeReconciliation(saleId: string, receiptId: number): void {
  setTimeout(() => {
    void reconcileImportedSaleFees(saleId, receiptId).catch((error: unknown) => {
      try {
        logWorkflow('IMPORT:RECONCILIATION', 'Unexpected scheduled Payment reconciliation failure', {
          saleId,
          receiptId,
          error: error instanceof Error ? { message: error.message, stack: error.stack } : error,
        });
      } catch {
        // Logging is best effort; never let the terminal boundary reject again.
      }
    });
  }, 0);
}

async function canUseSkuFallbackForTransaction(
  tx: Pick<EtsyTransaction, 'listing_id' | 'sku'>,
  cache: SkuFallbackSafetyCache
): Promise<boolean> {
  const sku = tx.sku?.trim()
  if (!sku) return false

  const key = `${tx.listing_id}:${sku}`
  let lookup = cache.get(key)
  if (!lookup) {
    lookup = (async () => {
      try {
        const inventory = await getListingInventoryCached(tx.listing_id)
        const products = inventory.products.filter((product) => !product.is_deleted)
        return !hasDuplicateEtsySku(products, sku)
      } catch (error) {
        logWorkflow('IMPORT:PHASE1', 'Skipping SKU variant lookup because Etsy inventory could not be verified', {
          listingId: tx.listing_id,
          sku,
          error: error instanceof Error ? error.message : String(error),
        })
        return false
      }
    })()
    cache.set(key, lookup)
  }

  return lookup
}

function importFailure(error: unknown): SyncHttpError {
  if (error instanceof SyncHttpError) return error;
  // A concurrent importer may win the unique etsyOrderId constraint after lookup.
  if (error && typeof error === 'object' && 'code' in error) {
    if (error.code === 'P2002' && 'meta' in error && error.meta && typeof error.meta === 'object'
      && 'target' in error.meta && Array.isArray(error.meta.target) && error.meta.target.includes('etsyOrderId')) {
      return new SyncHttpError(400, { code: 'already_imported', error: 'Order already imported' });
    }
    if (error.code === 'P2034') {
      return new SyncHttpError(409, {
        code: 'stock_changed', error: 'Stock changed during import', message: 'Refresh stock and retry this order.',
      });
    }
  }
  return new SyncHttpError(500, { code: 'import_failed', error: 'Import failed' });
}

export async function getPendingOrders() {
  const sessionId = startLogSession('PENDING_ORDERS');
  try {
    const thirtyDaysAgo = Math.floor(
      (Date.now() - 30 * 24 * 60 * 60 * 1000) / 1000
    );
    logWorkflow('PENDING', 'Fetching receipts from Etsy', {
      minCreated: thirtyDaysAgo,
      minCreatedDate: new Date(thirtyDaysAgo * 1000).toISOString(),
      limit: 100,
    });

    const { receipts } = await etsyClient.getReceipts(thirtyDaysAgo, 100);
    logWorkflow('PENDING', `Received ${receipts.length} receipts from Etsy`, {
      receiptIds: receipts.map((r) => r.receipt_id),
      receipts: receipts.map((r) => ({
        receipt_id: r.receipt_id,
        name: r.name,
        is_paid: r.is_paid,
        is_shipped: r.is_shipped,
        create_timestamp: r.create_timestamp,
        grandtotal: r.grandtotal,
        subtotal: r.subtotal,
        total_shipping_cost: r.total_shipping_cost,
        transactions: r.transactions.map((tx) => ({
          transaction_id: tx.transaction_id,
          listing_id: tx.listing_id,
          title: tx.title,
          quantity: tx.quantity,
          price: tx.price,
          sku: tx.sku,
          product_id: tx.product_id,
          variations: tx.variations,
        })),
      })),
    });

    const existingSales = await prisma.sale.findMany({
      where: { etsyOrderId: { not: null } },
      select: { etsyOrderId: true },
    });
    const importedOrderIds = new Set(existingSales.map((s) => s.etsyOrderId));
    logWorkflow('PENDING', 'Checked existing sales', {
      importedCount: importedOrderIds.size,
      importedIds: Array.from(importedOrderIds),
    });

    const pendingOrders = receipts
      .filter((receipt) => receipt.is_paid)
      .filter((receipt) => !importedOrderIds.has(String(receipt.receipt_id)))
      .map((receipt) => ({
        receiptId: receipt.receipt_id,
        buyerName: receipt.name,
        createdAt: new Date(receipt.create_timestamp * 1000).toISOString(),
        isPaid: receipt.is_paid,
        isShipped: receipt.is_shipped,
        grandTotal: receipt.grandtotal.amount / receipt.grandtotal.divisor,
        subtotal: receipt.subtotal.amount / receipt.subtotal.divisor,
        shippingCost:
          receipt.total_shipping_cost.amount /
          receipt.total_shipping_cost.divisor,
        items: receipt.transactions.map((tx) => {
          const variantName = tx.variations?.length
            ? tx.variations.map((v) => v.formatted_value).join(', ')
            : null;
          return {
            transactionId: tx.transaction_id,
            listingId: tx.listing_id,
            title: decodeHtmlEntities(tx.title),
            quantity: tx.quantity,
            price: tx.price.amount / tx.price.divisor,
            sku: tx.sku,
            productId: tx.product_id,
            variantName,
          };
        }),
      }));

    logWorkflow('PENDING', 'Filtered to pending orders', {
      pendingCount: pendingOrders.length,
      pendingOrders,
    });

    endLogSession(sessionId, { success: true, pendingCount: pendingOrders.length });
    return pendingOrders;
  } catch (error) {
    console.error('Error fetching pending orders:', error);
    logWorkflow('PENDING', 'ERROR fetching pending orders', {
      error:
        error instanceof Error
          ? {
            message: error.message,
            stack: error.stack,
            name: error.name,
          }
          : error,
    });
    endLogSession(sessionId, { success: false, error: String(error) });
    throw error;
  }
}

export async function importOrder(
  receiptId: number,
  postageCost: number,
  isHistorical = false,
  allocationOverrides?: AllocationOverridesByNeedKey
) {
  const sessionId = startLogSession('ORDER_IMPORT');
  try {
    logWorkflow('IMPORT', 'Starting order import', {
      receiptId,
      postageCost,
      isHistorical,
      hasAllocationOverrides: !!allocationOverrides && Object.keys(allocationOverrides).length > 0,
      allocationOverrideKeys: allocationOverrides ? Object.keys(allocationOverrides) : [],
    });

    if (!receiptId || postageCost === undefined) {
      logWorkflow('IMPORT', 'Validation failed - missing required fields', {
        receiptId,
        postageCost,
      });
      throw new SyncHttpError(400, {
        error: 'receiptId and postageCost are required',
      });
    }

    const existing = await prisma.sale.findFirst({
      where: { etsyOrderId: String(receiptId) },
    });
    if (existing) {
      logWorkflow('IMPORT', 'Order already imported', {
        existingSaleId: existing.id,
      });
      throw new SyncHttpError(400, {
        code: 'already_imported',
        error: 'Order already imported',
        saleId: existing.id,
      });
    }

    logWorkflow('IMPORT', 'Fetching receipt from Etsy API');
    const thirtyDaysAgo = Math.floor(
      (Date.now() - 30 * 24 * 60 * 60 * 1000) / 1000
    );
    const { receipts } = await etsyClient.getReceipts(thirtyDaysAgo, 100);
    const receipt = receipts.find((r) => r.receipt_id === receiptId);

    logWorkflow('IMPORT', 'Receipt lookup result', {
      found: !!receipt,
      receiptId,
      totalReceipts: receipts.length,
      receipt: receipt
        ? {
          receipt_id: receipt.receipt_id,
          name: receipt.name,
          is_paid: receipt.is_paid,
          is_shipped: receipt.is_shipped,
          grandtotal: receipt.grandtotal,
          subtotal: receipt.subtotal,
          total_shipping_cost: receipt.total_shipping_cost,
          transactions: receipt.transactions,
        }
        : null,
    });

    if (!receipt) {
      throw new SyncHttpError(404, { code: 'receipt_not_found', error: 'Receipt not found on Etsy' });
    }

    const feeConfig = await prisma.etsyFeeConfig.findFirst({ where: { isActive: true } });
    const overheads = await prisma.packagingOverhead.findMany({ where: { isActive: true } });
    const { saleResult, lineCount, variantFallbackWarnings } = await processReceiptImport(
      receipt, postageCost, isHistorical, feeConfig, calculatePackagingOverhead(overheads),
      { allocationOverrides, reduceIndicativeQuantity: true }
    );

    scheduleImportedSaleFeeReconciliation(saleResult.id, receiptId);
    const feeReconciliation: EtsyOrderFeeReconciliation = { status: 'PENDING' };

    endLogSession(sessionId, {
      success: true,
      saleId: saleResult.id,
      margin: Number(saleResult.margin),
      warnings: variantFallbackWarnings,
    });

    return {
      success: true,
      sale: {
        id: saleResult.id,
        etsyOrderId: saleResult.etsyOrderId,
        totalCost: Number(saleResult.totalCost),
        margin: Number(saleResult.margin),
        lines: lineCount,
      },
      feeReconciliation,
      warnings:
        variantFallbackWarnings.length > 0 ? variantFallbackWarnings : undefined,
    };
  } catch (error) {
    if (!(error instanceof SyncHttpError)) {
      console.error('Error importing order:', error);
      logWorkflow('IMPORT', 'ERROR during import', {
        error:
          error instanceof Error
            ? {
              message: error.message,
              stack: error.stack,
              name: error.name,
            }
            : error,
      });
    }
    const failure = importFailure(error);
    endLogSession(sessionId, { success: false, error: failure.body.code ?? failure.message });
    throw new SyncHttpError(failure.status, { receiptId, ...failure.body });
  }
}

/**
 * Bulk import multiple Etsy orders with a single API call
 * Much more efficient than calling importOrder multiple times
 */
export async function importOrdersBulk(
  orders: Array<{ receiptId: number; postageCost: number }>,
  isHistorical = false
) {
  const sessionId = startLogSession('BULK_ORDER_IMPORT');

  try {
    logWorkflow('BULK_IMPORT', 'Starting bulk import', {
      orderCount: orders.length,
      receiptIds: orders.map(o => o.receiptId),
      isHistorical,
    });

    // Validate input
    if (!orders || orders.length === 0) {
      throw new SyncHttpError(400, { error: 'No orders provided' });
    }

    // Fetch ALL receipts once from Etsy
    const thirtyDaysAgo = Math.floor((Date.now() - 30 * 24 * 60 * 60 * 1000) / 1000);
    const { receipts } = await etsyClient.getReceipts(thirtyDaysAgo, 100);

    logWorkflow('BULK_IMPORT', `Fetched ${receipts.length} receipts from Etsy (single API call)`);

    // Check for already imported orders
    const receiptIds = orders.map(o => String(o.receiptId));
    const existingSales = await prisma.sale.findMany({
      where: { etsyOrderId: { in: receiptIds } },
      select: { etsyOrderId: true },
    });
    const alreadyImported = new Set(existingSales.map(s => s.etsyOrderId));

    // Load fee config and overheads once
    const feeConfig = await prisma.etsyFeeConfig.findFirst({
      where: { isActive: true },
    });
    const overheads = await prisma.packagingOverhead.findMany({
      where: { isActive: true },
    });
    const packagingOverhead = calculatePackagingOverhead(overheads);

    // Process each order
    const results: EtsyOrdersBulkImportResult['results'] = [];

    for (const order of orders) {
      const { receiptId, postageCost } = order;

      // Skip already imported
      if (alreadyImported.has(String(receiptId))) {
        results.push({
          receiptId,
          success: false,
          code: 'already_imported',
          error: 'Already imported',
        });
        continue;
      }

      // Find receipt in our cached data
      const receipt = receipts.find(r => r.receipt_id === receiptId);
      if (!receipt) {
        results.push({
          receiptId,
          success: false,
          code: 'receipt_not_found',
          error: 'Receipt not found on Etsy',
        });
        continue;
      }

      try {
        // Process this order using the cached receipt
        const { saleResult, variantFallbackWarnings } = await processReceiptImport(
          receipt,
          postageCost,
          isHistorical,
          feeConfig,
          packagingOverhead,
          { reduceIndicativeQuantity: false }
        );
        alreadyImported.add(String(receiptId));
        scheduleImportedSaleFeeReconciliation(saleResult.id, receiptId);
        const feeReconciliation: EtsyOrderFeeReconciliation = { status: 'PENDING' };
        results.push({
          receiptId,
          success: true,
          saleId: saleResult.id,
          feeReconciliation,
          ...(variantFallbackWarnings.length > 0 && { warnings: variantFallbackWarnings }),
        });
      } catch (err) {
        const failure: EtsyOrderFailure = importFailure(err).body;
        // Keep the original one-line fallback for clients that only display error.
        let error = failure.error;
        if (failure.shortages?.length) error = `Insufficient stock for ${failure.shortages[0].categoryName}`;
        if (failure.missingMappings?.length) error = `Items missing hamper mapping: ${failure.missingMappings.join(', ')}`;
        results.push({ ...failure, error, receiptId, success: false });
      }
    }

    const imported = results.filter(r => r.success).length;
    const failed = results.filter(r => !r.success).length;

    logWorkflow('BULK_IMPORT', 'Bulk import complete', {
      imported,
      failed,
      results,
    });

    endLogSession(sessionId, { success: true, imported, failed });

    return {
      success: true,
      imported,
      failed,
      results,
    };
  } catch (error) {
    console.error('Error in bulk import:', error);
    logWorkflow('BULK_IMPORT', 'ERROR during bulk import', {
      error: error instanceof Error ? { message: error.message, stack: error.stack } : error,
    });
    endLogSession(sessionId, { success: false, error: String(error) });
    throw importFailure(error);
  }
}

async function processReceiptImport(
  receipt: EtsyReceipt,
  postageCost: number,
  isHistorical: boolean,
  feeConfig: Awaited<ReturnType<typeof prisma.etsyFeeConfig.findFirst>>,
  packagingOverhead: number,
  options: { allocationOverrides?: AllocationOverridesByNeedKey; reduceIndicativeQuantity: boolean }
) {
  const postageCharged = receipt.total_shipping_cost.amount / receipt.total_shipping_cost.divisor;
  const subtotal = receipt.subtotal.amount / receipt.subtotal.divisor;
  const grossRevenue = subtotal + postageCharged;
  const fees = calculateEtsyFees({
    grossRevenue,
    postageCharged,
    saleChannel: 'etsy' as SaleChannel,
    feeConfig,
  });

  const lineMetas: OrderLine[] = [];
  const missingMappings: string[] = [];
  const variantFallbackWarnings: string[] = [];
  const skuFallbackSafetyCache: SkuFallbackSafetyCache = new Map();

  for (const tx of receipt.transactions) {
    logWorkflow('IMPORT:PHASE1', `Processing transaction ${tx.transaction_id}`, {
      transaction_id: tx.transaction_id,
      listing_id: tx.listing_id,
      title: tx.title,
      quantity: tx.quantity,
      price: tx.price,
      sku: tx.sku,
      product_id: tx.product_id,
      variations: tx.variations,
    });

    const hamper = await prisma.hamper.findFirst({
      where: { etsyListingId: String(tx.listing_id) },
      include: {
        requirements: {
          include: {
            category: true,
          },
        },
      },
    });

    logWorkflow('IMPORT:PHASE1', `Hamper lookup for listing ${tx.listing_id}`, {
      found: !!hamper,
      hamper: hamper
        ? {
          id: hamper.id,
          name: hamper.name,
          etsyListingId: hamper.etsyListingId,
          hasVariants: hamper.hasVariants,
          requirementsCount: hamper.requirements.length,
          requirements: hamper.requirements.map((r) => ({
            categoryId: r.categoryId,
            categoryName: r.category.name,
            quantity: r.quantity,
            pickRule: r.category.pickRule,
          })),
        }
        : null,
    });

    if (!hamper) {
      missingMappings.push(`"${decodeHtmlEntities(tx.title)}" (listing ${tx.listing_id})`);
      continue;
    }

    let variantId: string | null = null;
    let variantName: string | undefined;
    if (hamper.hasVariants) {
      let variant = null;

      if (tx.product_id) {
        variant = await prisma.hamperVariant.findFirst({
          where: { hamperId: hamper.id, etsyProductId: String(tx.product_id) },
        });
        logWorkflow(
          'IMPORT:PHASE1',
          `Variant lookup by product_id ${tx.product_id}`,
          {
            hamperId: hamper.id,
            productId: tx.product_id,
            found: !!variant,
            variant: variant
              ? {
                id: variant.id,
                name: variant.name,
                etsySku: variant.etsySku,
                etsyProductId: variant.etsyProductId,
              }
              : null,
          }
        );
      }

      if (!variant && tx.sku && await canUseSkuFallbackForTransaction(tx, skuFallbackSafetyCache)) {
        variant = await prisma.hamperVariant.findFirst({
          where: { hamperId: hamper.id, etsySku: tx.sku },
        });
        logWorkflow('IMPORT:PHASE1', `Variant lookup by SKU "${tx.sku}"`, {
          hamperId: hamper.id,
          sku: tx.sku,
          found: !!variant,
          variant: variant
            ? {
              id: variant.id,
              name: variant.name,
              etsySku: variant.etsySku,
              etsyProductId: variant.etsyProductId,
            }
            : null,
        });
      } else if (!variant && tx.sku) {
        logWorkflow('IMPORT:PHASE1', `Skipped variant lookup by duplicate or unverified SKU "${tx.sku}"`, {
          hamperId: hamper.id,
          listingId: tx.listing_id,
          sku: tx.sku,
        });
      }

      if (variant) {
        variantId = variant.id;
        variantName = variant.name;

        // Update variant's sellingPrice from Etsy if not already set
        const etsyPrice = tx.price.amount / tx.price.divisor;
        if (variant.sellingPrice === null) {
          await prisma.hamperVariant.update({
            where: { id: variant.id },
            data: { sellingPrice: etsyPrice },
          });
          logWorkflow('IMPORT:PHASE1', `Updated variant sellingPrice from Etsy`, {
            variantId: variant.id,
            variantName: variant.name,
            sellingPrice: etsyPrice,
          });
        }
      } else {
        const identifier = tx.sku
          ? `SKU "${tx.sku}"`
          : tx.product_id
            ? `product_id ${tx.product_id}`
            : 'unknown variant';
        variantFallbackWarnings.push(
          `"${decodeHtmlEntities(tx.title)}" ${identifier} not mapped to variant, using category-wide allocation`
        );
      }
    }

    const lineRequirements = hamper.requirements
      .filter((r) => !r.isOptional)
      .map((r) => ({
        categoryId: r.categoryId,
        quantity: Number(r.quantity),
        categoryName: r.category.name,
        pickRule: r.category.pickRule,
      }));

    lineMetas.push({
      title: decodeHtmlEntities(tx.title),
      quantity: tx.quantity,
      unitPrice: tx.price.amount / tx.price.divisor,
      hamperId: hamper.id,
      variantId,
      variantName,
      requirements: lineRequirements,
    });
  }

  if (missingMappings.length > 0) {
    throw new SyncHttpError(400, {
      code: 'missing_mappings',
      error: 'Items missing hamper mapping',
      missingMappings,
      message: `Cannot import: ${missingMappings.join(', ')} not linked to any hamper. Import these listings first.`,
    } satisfies EtsyOrderFailure);
  }

  const needs = isHistorical ? null : groupStockNeeds(lineMetas, options.allocationOverrides);
  if (needs) await allocateOrderStock(needs, lineMetas.length);

  const saleResult = await prisma.$transaction(async (tx) => {
    const picks = needs ? await allocateOrderStock(needs, lineMetas.length, tx) : [];
    // Only the single historical import adjusts indicative quantities.
    if (isHistorical && options.reduceIndicativeQuantity) {
      for (const lineMeta of lineMetas) {
        // Atomically reduce indicative quantity for historical imports (NULLIF normalizes 0 to null)
        if (lineMeta.variantId) {
          await tx.$executeRaw`
            UPDATE "HamperVariant"
            SET "indicativeQuantity" = NULLIF(GREATEST(0, "indicativeQuantity" - ${lineMeta.quantity}), 0)
            WHERE id = ${lineMeta.variantId}
              AND "indicativeQuantity" IS NOT NULL
              AND "indicativeQuantity" > 0
          `;
        } else {
          await tx.$executeRaw`
            UPDATE "Hamper"
            SET "indicativeQuantity" = NULLIF(GREATEST(0, "indicativeQuantity" - ${lineMeta.quantity}), 0)
            WHERE id = ${lineMeta.hamperId}
              AND "indicativeQuantity" IS NOT NULL
              AND "indicativeQuantity" > 0
          `;
        }
      }
    }

    const saleLines = lineMetas.map(({ hamperId, variantId, quantity, unitPrice }, index) => {
      const consumptions = picks[index] ?? [];
      return {
        hamperId, variantId, quantity, unitPrice, description: null,
        lineCost: consumptions.reduce((sum, c) => sum + c.quantity * c.unitCost, 0),
        consumptions: { create: consumptions },
      };
    });
    const totalCost = saleLines.reduce((sum, line) => sum + line.lineCost, 0);
    const margin = grossRevenue - (totalCost + fees.etsyFees);
    const netRevenue = grossRevenue - fees.etsyFees;
    const hamperNames = lineMetas.map(line => line.title).join(', ');
    const notes = `${hamperNames} - ${receipt.name}`;

    return tx.sale.create({
      data: {
        saleDate: new Date(receipt.create_timestamp * 1000),
        grossRevenue,
        etsyOrderId: String(receipt.receipt_id),
        saleChannel: 'etsy',
        notes,
        // Individual fee breakdown
        transactionFee: fees.transactionFee,
        postageTransactionFee: fees.postageTransactionFee,
        regulatoryFee: fees.regulatoryFee,
        processingFee: fees.processingFee,
        vatOnProcessingFee: fees.vatOnProcessingFee,
        listingFee: fees.listingFee,
        etsyFees: fees.etsyFees,
        etsyFeeReconciliationStatus: 'PENDING',
        postageCost,
        postageCharged,
        packagingOverhead,
        netRevenue,
        totalCost,
        margin,
        isHistorical,
        lines: { create: saleLines },
      },
    });
  });
  return { saleResult, lineCount: lineMetas.length, variantFallbackWarnings };
}
