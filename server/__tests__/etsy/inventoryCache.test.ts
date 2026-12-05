import { afterEach, describe, expect, it, vi } from 'vitest';
import { etsyClient } from '../../lib/etsyClient';
import { clearInventoryCache, getListingInventoriesBatched } from '../../lib/etsy/inventoryCache';

vi.mock('../../lib/etsyClient', () => ({
  etsyClient: { getListingsInventoryByListingIds: vi.fn() },
}));

function inventory(listing_id: number) {
  return { listing_id, products: [], price_on_property: [], quantity_on_property: [], sku_on_property: [] };
}

describe('Etsy batch inventory cache', () => {
  afterEach(() => {
    clearInventoryCache();
    vi.resetAllMocks();
  });

  it('keeps cached stock, fetches only missing IDs, and does not cache null as inventory', async () => {
    const batch = vi.mocked(etsyClient.getListingsInventoryByListingIds);
    batch.mockResolvedValueOnce([{ listing_id: 1, inventory: inventory(1) }]);
    await getListingInventoriesBatched([1]);

    batch.mockResolvedValueOnce([
      { listing_id: 2, inventory: inventory(2) },
      { listing_id: 3, inventory: null },
    ]);
    expect(await getListingInventoriesBatched([1, 2, 3])).toEqual(
      new Map([[1, inventory(1)], [2, inventory(2)]])
    );
    expect(batch).toHaveBeenNthCalledWith(2, [2, 3]);

    batch.mockResolvedValueOnce([{ listing_id: 3, inventory: inventory(3) }]);
    expect(await getListingInventoriesBatched([2, 3])).toEqual(
      new Map([[2, inventory(2)], [3, inventory(3)]])
    );
    expect(batch).toHaveBeenNthCalledWith(3, [3]);
  });
});
