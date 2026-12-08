import { PrismaClient } from '@prisma/client';
import {
  IEtsyClient,
  EtsyListing,
  EtsyInventory,
  ReconciliationReport,
  ReconciliationNewListing,
  ReconciliationChangedSku,
  ReconciliationMissingSku,
  ReconciliationOrphanedHamper,
  ReconciliationQuantityDiff,
  ReconciliationUncheckedQuantity,
  ReconciliationSummary,
} from './types';
import { fetchAllActiveListings } from './pagination';
import { decodeHtmlEntities } from './utils';

// =============================================================================
// Pagination Helpers
// =============================================================================

/**
 * Fetch inventory for multiple listings using batch API.
 */
async function fetchInventoryForListings(
  client: IEtsyClient,
  listingIds: number[]
): Promise<Map<number, EtsyInventory> | null> {
  const inventoryMap = new Map<number, EtsyInventory>();

  try {
    const listings = await client.getListingsInventoryByListingIds(listingIds);
    for (const listing of listings) {
      if (listing.inventory) {
        inventoryMap.set(listing.listing_id, listing.inventory);
      }
    }
  } catch (error) {
    console.warn('Failed to fetch inventories in batch:', error);
    return null;
  }

  return inventoryMap;
}

// =============================================================================
// Can-Make Calculation (simplified version for reconciliation)
// =============================================================================

type DecimalLike = number | { toNumber(): number };

interface LotWithRemaining {
  remaining: DecimalLike;
}

interface HamperWithRelations {
  id: string;
  name: string;
  etsyListingId: string | null;
  etsyIsEnabled: boolean;
  hasVariants: boolean;
  variants: Array<{
    id: string;
    name: string;
    etsySku: string | null;
    etsyIsEnabled: boolean;
    mappings: Array<{
      categoryId: string;
      product: {
        lots: LotWithRemaining[];
      };
    }>;
  }>;
  requirements: Array<{
    categoryId: string;
    quantity: DecimalLike;
    isOptional: boolean;
    category: {
      products: Array<{
        lots: LotWithRemaining[];
      }>;
    };
  }>;
}

function toNumber(value: number | { toNumber(): number }): number {
  return typeof value === 'number' ? value : value.toNumber();
}

/**
 * Calculate how many of a hamper variant can be made from current inventory.
 * Multiple mappings per category = alternatives (sum stock across all).
 * Exported for use by sync/inventory.ts to avoid duplication.
 */
export { HamperWithRelations };
export function calculateCanMake(
  hamper: HamperWithRelations,
  variantId?: string
): number {
  let canMake = Infinity;

  const variant = variantId
    ? hamper.variants.find((v) => v.id === variantId)
    : undefined;

  // Group mappings by categoryId (multiple = alternatives, not required)
  const mappingsByCategory = new Map<string, typeof variant extends undefined ? never : NonNullable<typeof variant>['mappings']>();
  if (variant) {
    for (const m of variant.mappings) {
      const existing = mappingsByCategory.get(m.categoryId) || [];
      mappingsByCategory.set(m.categoryId, [...existing, m]);
    }
  }

  for (const requirement of hamper.requirements) {
    const qtyNeeded = toNumber(requirement.quantity);
    if (!qtyNeeded) continue;

    const categoryMappings = mappingsByCategory.get(requirement.categoryId);

    // Optional requirements: skip only if variant has no mappings for this category
    if (requirement.isOptional && (!categoryMappings || categoryMappings.length === 0)) continue;

    if (categoryMappings && categoryMappings.length > 0) {
      // ALTERNATIVES MODEL: Sum stock across all alternative products
      const totalAlternativeStock = categoryMappings.reduce(
        (sum: number, mapping) => {
          const productStock = mapping.product.lots.reduce(
            (lotSum: number, lot: LotWithRemaining) => lotSum + toNumber(lot.remaining),
            0
          );
          return sum + productStock;
        },
        0
      );
      const canMakeFromAlternatives = Math.floor(totalAlternativeStock / qtyNeeded);
      canMake = Math.min(canMake, canMakeFromAlternatives);
    } else {
      // Fall back to category-wide aggregation
      const categoryStock = requirement.category.products.reduce(
        (sum: number, product: { lots: LotWithRemaining[] }) => {
          const productStock = product.lots.reduce(
            (lotSum: number, lot: LotWithRemaining) => lotSum + toNumber(lot.remaining),
            0
          );
          return sum + productStock;
        },
        0
      );
      const canMakeFromCategory = Math.floor(categoryStock / qtyNeeded);
      canMake = Math.min(canMake, canMakeFromCategory);
    }
  }

  return canMake === Infinity ? 0 : canMake;
}

// =============================================================================
// Reconciliation Report Generation
// =============================================================================

/**
 * Generate a reconciliation report comparing Etsy listings with local hampers.
 *
 * @param client - Etsy client (real or mock)
 * @param prisma - Prisma client for database access
 * @returns ReconciliationReport with all discrepancies
 */
export async function generateReconciliationReport(
  client: IEtsyClient,
  prisma: PrismaClient
): Promise<ReconciliationReport> {
  const newListings: ReconciliationNewListing[] = [];
  const changedSkus: ReconciliationChangedSku[] = [];
  const variantsMissingSku: ReconciliationMissingSku[] = [];
  const orphanedHampers: ReconciliationOrphanedHamper[] = [];
  const quantityDifferences: ReconciliationQuantityDiff[] = [];
  const uncheckedQuantities: ReconciliationUncheckedQuantity[] = [];
  let quantityChecked = 0;
  let errorCount = 0;

  // Fetch all Etsy listings
  let etsyListings: EtsyListing[] = [];
  try {
    etsyListings = await fetchAllActiveListings(client);
  } catch (error) {
    console.error('Failed to fetch Etsy listings:', error);
    errorCount++;
  }

  const listingsFetched = errorCount === 0;

  // Build set of Etsy listing IDs for quick lookup
  const etsyListingIds = new Set(etsyListings.map((l) => String(l.listing_id)));

  // Fetch inventory for all listings
  const inventoryMap = etsyListings.length > 0
    ? await fetchInventoryForListings(client, etsyListings.map((l) => l.listing_id))
    : new Map<number, EtsyInventory>();
  if (!inventoryMap) errorCount++;

  // Fetch all local hampers with Etsy mappings
  const hampers = await prisma.hamper.findMany({
    where: { isActive: true },
    include: {
      variants: {
        where: { isActive: true },
        include: {
          mappings: {
            include: {
              product: {
                include: {
                  lots: {
                    where: { remaining: { gt: 0 } },
                  },
                },
              },
            },
          },
        },
      },
      requirements: {
        include: {
          category: {
            include: {
              products: {
                where: { isActive: true },
                include: {
                  lots: {
                    where: { remaining: { gt: 0 } },
                  },
                },
              },
            },
          },
        },
      },
    },
  });

  // Build map of local hampers by Etsy listing ID
  const hampersByEtsyId = new Map<string, (typeof hampers)[0]>();
  for (const hamper of hampers) {
    if (hamper.etsyListingId) {
      hampersByEtsyId.set(hamper.etsyListingId, hamper);
    }
  }

  // Check for new listings (on Etsy but not in local DB)
  for (const listing of etsyListings) {
    const listingIdStr = String(listing.listing_id);
    if (!hampersByEtsyId.has(listingIdStr)) {
      const inventory = inventoryMap?.get(listing.listing_id);
      newListings.push({
        listingId: listing.listing_id,
        title: decodeHtmlEntities(listing.title),
        state: listing.state,
        variantCount: inventory?.products.length ?? 0,
      });
    }
  }

  // Check for orphaned hampers (in local DB but not on Etsy)
  for (const hamper of hampers) {
    if (listingsFetched && hamper.etsyListingId && !etsyListingIds.has(hamper.etsyListingId)) {
      orphanedHampers.push({
        hamperId: hamper.id,
        hamperName: hamper.name,
        etsyListingId: hamper.etsyListingId,
      });
    }
  }

  // Check variants for SKU issues and quantity differences
  for (const hamper of hampers) {
    if (!hamper.etsyListingId) continue;

    const listingId = parseInt(hamper.etsyListingId, 10);
    const inventory = inventoryMap?.get(listingId);
    const etsyListingId = hamper.etsyListingId;

    function checkQuantity(
      etsySku: string | null,
      variantName: string,
      product: EtsyInventory['products'][number] | undefined,
      variantId?: string
    ) {
      const row = { etsyListingId, hamperId: hamper.id, hamperName: hamper.name, etsySku, variantName };
      const etsyQty = product?.offerings?.[0]?.quantity;
      if (typeof etsyQty !== 'number' || !Number.isFinite(etsyQty)) {
        let reason: ReconciliationUncheckedQuantity['reason'] = 'quantity_unavailable';
        if (listingsFetched && !etsyListingIds.has(etsyListingId)) {
          reason = 'listing_not_active';
        } else if (!inventory) {
          reason = 'inventory_unavailable';
        } else if (variantId && !etsySku) {
          reason = 'sku_missing';
        } else if (variantId && !product) {
          reason = 'sku_not_found';
        }
        uncheckedQuantities.push({ ...row, reason });
        return;
      }

      quantityChecked++;
      const canMake = calculateCanMake(hamper as HamperWithRelations, variantId);
      if (etsyQty !== canMake) {
        quantityDifferences.push({
          ...row,
          etsyQuantity: etsyQty,
          computedCanMake: canMake,
          difference: canMake - etsyQty,
        });
      }
    }


    if (hamper.hasVariants && hamper.variants.length > 0) {
      for (const variant of hamper.variants) {
        // Check for missing SKU
        if (!variant.etsySku) {
          variantsMissingSku.push({
            hamperId: hamper.id,
            hamperName: hamper.name,
            variantId: variant.id,
            variantName: variant.name,
          });
          checkQuantity(null, variant.name, undefined, variant.id);
          continue;
        }

        // Find corresponding Etsy product
        const etsyProduct = inventory?.products.find(
          (p) => p.sku === variant.etsySku
        );

        if (!etsyProduct && inventory) {
          // SKU exists locally but not on Etsy - might have changed
          const possibleMatch = inventory.products.find(
            (p) =>
              p.property_values.some((pv) =>
                pv.values.some((v) =>
                  v.toLowerCase().includes(variant.name.toLowerCase())
                )
              )
          );

          if (possibleMatch && possibleMatch.sku !== variant.etsySku) {
            changedSkus.push({
              hamperId: hamper.id,
              hamperName: hamper.name,
              variantId: variant.id,
              variantName: variant.name,
              localSku: variant.etsySku,
              etsySku: possibleMatch.sku,
            });
          }
        }

        checkQuantity(variant.etsySku, variant.name, etsyProduct, variant.id);
      }
    } else {
      const firstProduct = inventory?.products[0];
      checkQuantity(firstProduct?.sku || null, 'Default', firstProduct);
    }
  }

  // Build summary
  const mappedHampers = hampers.filter((h) => h.etsyListingId).length;
  const summary: ReconciliationSummary = {
    totalListings: etsyListings.length,
    mappedHampers,
    unmappedListings: newListings.length,
    syncNeeded: quantityDifferences.length,
    quantityChecked,
    quantityUnchecked: uncheckedQuantities.length,
    errors: errorCount,
  };

  return {
    generatedAt: new Date().toISOString(),
    newListings,
    changedSkus,
    variantsMissingSku,
    orphanedHampers,
    quantityDifferences,
    uncheckedQuantities,
    summary,
  };
}
