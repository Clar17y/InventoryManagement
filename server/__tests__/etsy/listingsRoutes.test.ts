import express from 'express';
import { createServer } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { etsyListingsResponseSchema } from '#contracts/routes/etsy';
import router from '../../features/etsy/router';
import { etsyClient } from '../../lib/etsyClient';

vi.mock('../../lib/prisma', () => ({ prisma: {} }));
vi.mock('../../lib/etsyClient', () => ({
  etsyClient: { getActiveListings: vi.fn(), getListingsInventoryByListingIds: vi.fn() },
  etsyAuth: {},
}));

describe('GET /api/etsy/listings', () => {
  it('joins inventory by listing ID without losing metadata or omitting a null-inventory listing', async () => {
    const listings = [1, 2].map((listing_id) => ({
      listing_id,
      title: `Listing ${listing_id}`,
      description: 'A test hamper',
      price: { amount: 2500, divisor: 100, currency_code: 'GBP' },
      quantity: 2,
      state: 'active' as const,
      url: `https://example.test/${listing_id}`,
      has_variations: false,
    }));
    const inventory = {
      listing_id: 1, products: [], price_on_property: [], quantity_on_property: [], sku_on_property: [],
    };
    vi.mocked(etsyClient.getActiveListings).mockResolvedValue({ listings, count: 2 });
    vi.mocked(etsyClient.getListingsInventoryByListingIds).mockResolvedValue([
      { listing_id: 2, inventory: null },
      { listing_id: 1, inventory },
    ]);

    const app = express();
    app.use('/api/etsy', router);
    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Test server did not start');
      const response = await fetch(`http://127.0.0.1:${address.port}/api/etsy/listings`);
      expect(response.status).toBe(200);
      const payload = await response.json();
      expect(etsyListingsResponseSchema.safeParse(payload).success).toBe(true);
      expect(payload).toEqual({ listings: [{ ...listings[0], inventory }, listings[1]], count: 2 });
      expect(etsyClient.getListingsInventoryByListingIds).toHaveBeenCalledWith([1, 2]);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
});
