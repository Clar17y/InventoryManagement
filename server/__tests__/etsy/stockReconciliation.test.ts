import express from 'express';
import { createServer } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { generateReconciliationReport } from '../../lib/etsy/reconciliation';
import syncRouter from '../../features/etsy/syncRouter';
import { prisma as routePrisma } from '../../lib/prisma';
import { etsyClient as routeEtsy } from '../../lib/etsyClient';
import type { IEtsyClient } from '../../lib/etsy/types';

vi.mock('../../lib/prisma', () => ({ prisma: { hamper: { findMany: vi.fn() } } }));
vi.mock('../../lib/etsyClient', () => ({
  etsyClient: { getActiveListings: vi.fn(), getListingsInventoryByListingIds: vi.fn() },
}));

function fixtures() {
  const base = {
    etsyIsEnabled: true,
    hasVariants: false,
    variants: [],
    requirements: [{
      categoryId: 'cat',
      quantity: 1,
      isOptional: false,
      category: { products: [{ lots: [{ remaining: 3 }] }] },
    }],
  };
  const hampers = [
    { ...base, id: 'match', etsyListingId: '1', name: 'Match' },
    { ...base, id: 'different', etsyListingId: '2', name: 'Different' },
    { ...base, id: 'null', etsyListingId: '3', name: 'No inventory' },
    { ...base, id: 'omitted', etsyListingId: '4', name: 'Omitted inventory' },
    {
      ...base,
      id: 'variant',
      etsyListingId: '5',
      name: 'Variants',
      hasVariants: true,
      variants: [
        { id: 'blue', name: 'Blue', etsySku: 'BLUE', mappings: [] },
        { id: 'red', name: 'Red', etsySku: 'RED', mappings: [] },
        { id: 'gold', name: 'Gold', etsySku: 'GOLD', mappings: [] },
      ],
    },
  ];
  const getActiveListings = vi.fn().mockResolvedValue({
    count: hampers.length,
    listings: hampers.map((h) => ({ listing_id: Number(h.etsyListingId) })),
  });
  const listing = (listing_id: number, quantity: number) => ({
    listing_id,
    inventory: { products: [{ sku: '', offerings: [{ quantity }] }] },
  });
  const getListingsInventoryByListingIds = vi.fn().mockResolvedValue([
    listing(1, 3),
    listing(2, 0),
    { listing_id: 3, inventory: null },
    {
      listing_id: 5,
      inventory: {
        products: [
          { sku: 'BLUE', offerings: [], property_values: [] },
          { sku: 'GOLD', offerings: [{ quantity: null }], property_values: [] },
        ],
      },
    },
  ]);
  const client = { getActiveListings, getListingsInventoryByListingIds } as unknown as IEtsyClient;
  const prisma = { hamper: { findMany: vi.fn().mockResolvedValue(hampers) } } as unknown as PrismaClient;
  return { client, prisma, getActiveListings, getListingsInventoryByListingIds };
}

describe('Etsy stock reconciliation coverage', () => {
  it('keeps actual zero and mismatches separate from quantities Etsy did not return', async () => {
    const { client, prisma } = fixtures();

    const report = await generateReconciliationReport(client, prisma);

    expect(report.summary).toMatchObject({ quantityChecked: 2, quantityUnchecked: 5, syncNeeded: 1, errors: 0 });
    expect(report.quantityDifferences).toEqual([
      expect.objectContaining({ hamperId: 'different', etsyQuantity: 0, computedCanMake: 3 }),
    ]);
    expect(report.uncheckedQuantities).toMatchObject([
      { hamperId: 'null', reason: 'inventory_unavailable' },
      { hamperId: 'omitted', reason: 'inventory_unavailable' },
      { hamperId: 'variant', variantName: 'Blue', reason: 'quantity_unavailable' },
      { hamperId: 'variant', variantName: 'Red', reason: 'sku_not_found' },
      { hamperId: 'variant', variantName: 'Gold', reason: 'quantity_unavailable' },
    ]);
  });

  it('reports a failed inventory batch as an error and treats no quantity as checked', async () => {
    const { client, prisma, getListingsInventoryByListingIds } = fixtures();
    getListingsInventoryByListingIds.mockRejectedValueOnce(new Error('inventory unavailable'));

    const report = await generateReconciliationReport(client, prisma);

    expect(report.summary).toMatchObject({ quantityChecked: 0, quantityUnchecked: 7, syncNeeded: 0, errors: 1 });
    expect(report.quantityDifferences).toEqual([]);
    expect(report.uncheckedQuantities.map((item) => item.reason)).toEqual(Array(7).fill('inventory_unavailable'));
  });

  it('does not label mapped listings as orphaned when the active-listings request fails', async () => {
    const { client, prisma, getActiveListings, getListingsInventoryByListingIds } = fixtures();
    getActiveListings.mockRejectedValueOnce(new Error('listings unavailable'));

    const report = await generateReconciliationReport(client, prisma);

    expect(getListingsInventoryByListingIds).not.toHaveBeenCalled();
    expect(report.summary).toMatchObject({ quantityChecked: 0, quantityUnchecked: 7, errors: 1 });
    expect(report.orphanedHampers).toEqual([]);
    expect(report.uncheckedQuantities.map((item) => item.reason)).toEqual(Array(7).fill('inventory_unavailable'));
  });
  it('returns unchecked quantities in the HTTP report', async () => {
    const { client, prisma } = fixtures();
    vi.mocked(routePrisma.hamper.findMany).mockImplementation(prisma.hamper.findMany);
    vi.mocked(routeEtsy.getActiveListings).mockImplementation(client.getActiveListings);
    vi.mocked(routeEtsy.getListingsInventoryByListingIds).mockImplementation(client.getListingsInventoryByListingIds);

    const app = express();
    app.use('/api/etsy/sync', syncRouter);
    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Test server did not start');
      const response = await fetch(`http://127.0.0.1:${address.port}/api/etsy/sync/reconciliation`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        summary: { quantityChecked: 2, quantityUnchecked: 5, syncNeeded: 1, errors: 0 },
        uncheckedQuantities: expect.arrayContaining([
          expect.objectContaining({ hamperId: 'null', reason: 'inventory_unavailable' }),
        ]),
      });
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

});
