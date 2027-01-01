import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/prisma', () => ({
  prisma: {
    etsyCredentials: {
      findFirst: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      delete: vi.fn(),
      deleteMany: vi.fn(),
    },
    $transaction: vi.fn(),
  },
}));

vi.mock('../../lib/etsy/debugLogger', () => ({
  logApiRequest: vi.fn(),
  logApiResponse: vi.fn(),
  logApiError: vi.fn(),
  logDebug: vi.fn(),
}));

import { prisma } from '../../lib/prisma';
import { EtsyRequestLimiter } from '../../lib/etsy/rateLimiter';
import { RealEtsyClient } from '../../lib/etsy/realClient';
import { logApiError, logApiRequest, logApiResponse } from '../../lib/etsy/debugLogger';
import { createLedgerReader } from '../../lib/etsy/fees/ledgerEvidence';
import type { EtsyCredentialsRecord } from '../../lib/etsy/types';

const mockPrisma = prisma as unknown as {
  etsyCredentials: {
    findFirst: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
    deleteMany: ReturnType<typeof vi.fn>;
  };
  $transaction: ReturnType<typeof vi.fn>;
};

function credentials(overrides: Partial<EtsyCredentialsRecord> = {}): EtsyCredentialsRecord {
  return {
    id: 'creds-1',
    accessToken: 'user.old-token',
    refreshToken: 'refresh-token',
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    shopId: 'shop-1',
    shopName: 'Test Shop',
    userId: 'user',
    loginName: 'test_login',
    isDefault: true,
    isAppOwner: true,
    ...overrides,
  };
}

function inventoryResponse(listingId: number) {
  return {
    listing_id: listingId,
    products: [],
    price_on_property: [],
    quantity_on_property: [],
    sku_on_property: [],
  };
}

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {}
): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => headers[name] ?? headers[name.toLowerCase()] ?? null,
    },
    json: vi.fn(async () => body),
    text: vi.fn(async () => JSON.stringify(body)),
  } as unknown as Response;
}

describe('RealEtsyClient request safety', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    process.env.ETSY_API_KEY = 'api-key';
    process.env.ETSY_SHARED_SECRET = 'shared-secret';
    mockPrisma.etsyCredentials.findFirst.mockResolvedValue(credentials());
    mockPrisma.etsyCredentials.update.mockResolvedValue(credentials());
  });

  it('pins receipts to one credential lookup and uses bounded private GETs for the ledger API', async () => {
    mockPrisma.etsyCredentials.findFirst.mockResolvedValue(credentials({ shopId: '123' }));
    const fetchMock = vi.fn<(url: string, options: RequestInit) => Promise<Response>>()
      .mockResolvedValue(jsonResponse({ results: [], count: 0 }));
    vi.stubGlobal('fetch', fetchMock);
    const client = new RealEtsyClient({ requestLimiter: new EtsyRequestLimiter({ delayMs: 0 }) });
    expect(await client.getReceipts(100, 5)).toEqual({ receipts: [], count: 0, shopId: '123' });
    expect(mockPrisma.etsyCredentials.findFirst).toHaveBeenCalledTimes(1);
    await client.ledger.getReceipt('123', 456);
    await client.ledger.getPayments('123', 456);
    await client.ledger.getEntries('123', 1700000000, 1700000099, 100);
    const base = 'https://api.etsy.com/v3/application/shops/123/';
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      base + 'receipts?limit=5&min_created=100',
      base + 'receipts/456',
      base + 'receipts/456/payments',
      base + 'payment-account/ledger-entries?min_created=1700000000&max_created=1700000099&limit=100&offset=100',
    ]);
    for (const [, options] of fetchMock.mock.calls) {
      expect(options.method ?? 'GET').toBe('GET');
      expect(options.body).toBeUndefined();
      expect(options.signal).toBeInstanceOf(AbortSignal);
    }
    expect(logApiRequest).not.toHaveBeenCalled();
    expect(logApiResponse).not.toHaveBeenCalled();
    expect(mockPrisma.etsyCredentials.update).not.toHaveBeenCalled();
  });

  it('pins every ledger read to the saved shop while ordinary receipt imports still use the default', async () => {
    const saved = credentials({ shopId: '123', isDefault: false, accessToken: 'user.saved' });
    const other = credentials({ shopId: '987', id: 'creds-2', userId: 'other', accessToken: 'other.default' });
    mockPrisma.etsyCredentials.findFirst.mockImplementation(async query => query?.where?.shopId === '123' ? saved : other);
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ count: 0, results: [] }));
    vi.stubGlobal('fetch', fetchMock);
    const client = new RealEtsyClient({ requestLimiter: new EtsyRequestLimiter({ delayMs: 0 }) });
    await expect(client.getReceipts()).resolves.toMatchObject({ shopId: '987' });
    await client.ledger.getReceipt('123', 456);
    await client.ledger.getPayments('123', 456);
    await client.ledger.getEntries('123', 1700000000, 1700000099, 0);
    expect(mockPrisma.etsyCredentials.findFirst.mock.calls[0]).toEqual([{ where: { isDefault: true } }]);
    for (const [query] of mockPrisma.etsyCredentials.findFirst.mock.calls.slice(1)) {
      expect(query).toEqual({ where: { shopId: '123' }, orderBy: { isDefault: 'desc' } });
    }
    for (const [url, options] of fetchMock.mock.calls.slice(1)) {
      expect(url).toContain('/shops/123/');
      expect(options?.headers).toMatchObject({ Authorization: 'Bearer user.saved' });
    }
  });

  it('stops before requesting payments when the saved credential changes shop after receipt lookup', async () => {
    mockPrisma.etsyCredentials.findFirst.mockResolvedValueOnce(credentials({ shopId: '123' }))
      .mockResolvedValue(credentials({ shopId: '987' }));
    const money = (amount: number) => ({ amount, currency_code: 'GBP', divisor: 100 });
    const fetchMock = vi.fn(async () => jsonResponse({
      receipt_id: 456, status: 'completed', is_shipped: true, is_paid: true,
      grandtotal: money(300), total_shipping_cost: money(0), subtotal: money(300),
      transactions: [{ transaction_id: 42 }], create_timestamp: 1700000000,
    }));
    vi.stubGlobal('fetch', fetchMock);
    const client = new RealEtsyClient({ requestLimiter: new EtsyRequestLimiter({ delayMs: 0 }) });
    expect(await createLedgerReader(client)({
      shopId: '123', receiptId: '456', saleDate: new Date(1700000000000), grossPence: 300, postagePence: 0,
    }, new Date(1700000010000))).toMatchObject({
      kind: 'pending', reason: expect.stringContaining('shop'), retryAt: new Date(1700021610000),
    });
    await expect(client.ledger.getEntries('123', 1700000000, 1700000099, 100)).rejects.toMatchObject({ status: 409 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not fall back to another account when the saved shop is missing, and can reconnect', async () => {
    mockPrisma.etsyCredentials.findFirst.mockResolvedValueOnce(null)
      .mockResolvedValue(credentials({ shopId: '123' }));
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse({ private: true }, 401))
      .mockResolvedValueOnce(jsonResponse({ receipt_id: 456 }));
    vi.stubGlobal('fetch', fetchMock);
    const client = new RealEtsyClient({ requestLimiter: new EtsyRequestLimiter({ delayMs: 0 }) });
    await expect(client.ledger.getReceipt('123', 456)).rejects.toMatchObject({ status: 401 });
    expect(mockPrisma.etsyCredentials.findFirst).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(client.ledger.getReceipt('123', 456)).rejects.toMatchObject({ status: 401, details: undefined });
    await expect(client.ledger.getReceipt('123', 456)).resolves.toEqual({ receipt_id: 456 });
    expect(logApiError).not.toHaveBeenCalled();
    expect(mockPrisma.etsyCredentials.delete).not.toHaveBeenCalled();
    expect(mockPrisma.etsyCredentials.deleteMany).not.toHaveBeenCalled();
  });

  it.each([
    { accessToken: '', status: 401 },
    { accessToken: 'other.saved', status: 409 },
    { refreshToken: '', expiresAt: new Date(0), status: 401 },
  ])('stops before sending an unusable saved credential %#', async ({ status, ...patch }) => {
    mockPrisma.etsyCredentials.findFirst.mockResolvedValue(credentials({ shopId: '123', ...patch }));
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    const client = new RealEtsyClient({ requestLimiter: new EtsyRequestLimiter({ delayMs: 0 }) });
    await expect(client.ledger.getReceipt('123', 456)).rejects.toMatchObject({ status });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['same', 'shop', 'user', 'token', 'replaced'])('checks pinned account identity across refresh (%s)', async change => {
    const saved = credentials({ shopId: '123', isDefault: false, expiresAt: new Date(0) });
    mockPrisma.etsyCredentials.findFirst.mockResolvedValue(saved);
    const refreshed = credentials({
      shopId: change === 'shop' ? '987' : '123', userId: change === 'user' ? 'other' : 'user',
      accessToken: change === 'token' ? 'other.new' : 'user.new', refreshToken: 'new-refresh',
    });
    if (change === 'replaced') {
      mockPrisma.etsyCredentials.update.mockRejectedValueOnce(Object.assign(new Error('private'), { code: 'P2025' }));
    } else {
      mockPrisma.etsyCredentials.update.mockResolvedValue(refreshed);
    }
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse({
      access_token: refreshed.accessToken, refresh_token: refreshed.refreshToken, expires_in: 3600,
    })).mockResolvedValueOnce(jsonResponse({ receipt_id: 456 }));
    vi.stubGlobal('fetch', fetchMock);
    const client = new RealEtsyClient({ requestLimiter: new EtsyRequestLimiter({ delayMs: 0 }) });
    const result = client.ledger.getReceipt('123', 456);
    if (change === 'same') {
      await expect(result).resolves.toEqual({ receipt_id: 456 });
      expect(fetchMock.mock.calls[1][1]?.headers).toMatchObject({ Authorization: 'Bearer user.new' });
    } else {
      await expect(result).rejects.toMatchObject({ status: 409 });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
    if (change === 'token') {
      expect(mockPrisma.etsyCredentials.update).not.toHaveBeenCalled();
    } else {
      expect(mockPrisma.etsyCredentials.update).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: saved.id, userId: saved.userId, shopId: saved.shopId, refreshToken: saved.refreshToken },
      }));
    }
    expect(mockPrisma.etsyCredentials.delete).not.toHaveBeenCalled();
    expect(mockPrisma.etsyCredentials.deleteMany).not.toHaveBeenCalled();
    expect(logApiError).not.toHaveBeenCalled();
  });

  it('waits for reconnect on invalid_grant and resumes the due check on the same shop', async () => {
    const expired = credentials({ shopId: '123', expiresAt: new Date(0) });
    mockPrisma.etsyCredentials.findFirst.mockResolvedValue(expired);
    const money = (amount: number) => ({ amount, currency_code: 'GBP', divisor: 100 });
    const receipt = {
      receipt_id: 456, shop_id: 123, status: 'completed', is_shipped: true, is_paid: true,
      grandtotal: money(300), total_shipping_cost: money(0), subtotal: money(300),
      transactions: [{ transaction_id: 42 }], create_timestamp: 1700000000,
    };
    const grantFailure = () => jsonResponse({ error: 'invalid_grant', error_description: expired.refreshToken }, 400);
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(grantFailure()).mockResolvedValueOnce(grantFailure())
      .mockResolvedValueOnce(jsonResponse({ results: [receipt], count: 1 }))
      .mockResolvedValueOnce(jsonResponse(receipt))
      .mockResolvedValueOnce(jsonResponse({ results: [], count: 0 }));
    vi.stubGlobal('fetch', fetchMock);
    const client = new RealEtsyClient({ requestLimiter: new EtsyRequestLimiter({ delayMs: 0 }) });
    const read = createLedgerReader(client);
    const order = { shopId: '123', receiptId: '456', saleDate: new Date(1700000000000), grossPence: 300, postagePence: 0 };
    const due = new Date(1700021610000);
    await expect(client.getReceipts()).rejects.toMatchObject({
      name: 'EtsyApiError', status: 401, message: 'Reconnect this Etsy account', details: undefined,
    });
    await expect(read(order, new Date(1700000010000))).resolves.toMatchObject({
      kind: 'pending', reason: expect.stringContaining('Reconnect'), retryAt: due,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mockPrisma.etsyCredentials.findFirst).toHaveBeenCalledTimes(2);
    expect(mockPrisma.etsyCredentials.update).not.toHaveBeenCalled();
    expect(mockPrisma.etsyCredentials.delete).not.toHaveBeenCalled();
    expect(mockPrisma.etsyCredentials.deleteMany).not.toHaveBeenCalled();
    expect(logApiError).not.toHaveBeenCalled();

    mockPrisma.etsyCredentials.findFirst.mockResolvedValue(credentials({ shopId: '123', accessToken: 'user.reconnected' }));
    await expect(client.getReceipts()).resolves.toEqual({ receipts: [receipt], count: 1, shopId: '123' });
    await expect(read(order, due)).resolves.toMatchObject({ kind: 'pending', reason: expect.stringContaining('payment') });
    for (const [url, options] of fetchMock.mock.calls.slice(2)) {
      expect(url).toContain('/shops/123/');
      expect(options?.headers).toMatchObject({ Authorization: 'Bearer user.reconnected' });
    }
  });

  it.each([
    [400, '{"error":"invalid_request","error_description":"invalid_grant"}'],
    [400, 'invalid_grant private body'],
    [400, 'null'],
    [503, '{"error":"invalid_grant"}'],
  ] as const)('keeps unrelated refresh errors private and distinct (%s, case %#)', async (status, body) => {
    mockPrisma.etsyCredentials.findFirst.mockResolvedValue(credentials({ expiresAt: new Date(0) }));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { status })));
    const client = new RealEtsyClient({ requestLimiter: new EtsyRequestLimiter({ delayMs: 0 }) });
    await expect(client.getReceipts()).rejects.toMatchObject({
      status, message: 'Failed to refresh Etsy tokens', details: undefined,
    });
    expect(mockPrisma.etsyCredentials.update).not.toHaveBeenCalled();
    expect(logApiError).not.toHaveBeenCalled();
  });

  it.each([false, true])('respects Retry-After and retains credentials on a failed private read (refresh %s)', async refresh => {
    let clock = 0;
    const limiter = new EtsyRequestLimiter({ delayMs: 0 }, {
      now: () => clock, sleep: async ms => { clock += ms; },
    });
    const active = credentials({ shopId: '123' });
    mockPrisma.etsyCredentials.findFirst.mockResolvedValueOnce(refresh ? { ...active, expiresAt: new Date(0) } : active)
      .mockResolvedValue(active);
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse({ detail: 'private' }, 429, { 'Retry-After': '37' }))
      .mockResolvedValueOnce(jsonResponse({ count: 0, results: [] }));
    vi.stubGlobal('fetch', fetchMock);
    const client = new RealEtsyClient({ requestLimiter: limiter });
    await expect(client.ledger.getReceipt('123', 456)).rejects.toMatchObject({ status: 429, retryAfter: 37, details: undefined });
    expect(fetchMock.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
    await client.ledger.getPayments('123', 456);
    expect(clock).toBe(37000);
    expect(logApiError).not.toHaveBeenCalled();
    expect(mockPrisma.etsyCredentials.delete).not.toHaveBeenCalled();
    expect(mockPrisma.etsyCredentials.deleteMany).not.toHaveBeenCalled();
    expect(mockPrisma.etsyCredentials.update).not.toHaveBeenCalled();
  });

  it('releases the shared limiter after a timed out ledger request', async () => {
    mockPrisma.etsyCredentials.findFirst.mockResolvedValue(credentials({ shopId: '123' }));
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(AbortSignal.abort(new DOMException('timeout', 'TimeoutError')));
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_url, options) => {
      options?.signal?.throwIfAborted();
      return jsonResponse({ count: 0, results: [] });
    }));
    const client = new RealEtsyClient({ requestLimiter: new EtsyRequestLimiter({ delayMs: 0 }) });
    try {
      await expect(client.ledger.getEntries('123', 1700000000, 1700000099, 0)).rejects.toMatchObject({ name: 'TimeoutError' });
      expect(timeout).toHaveBeenCalledWith(15000);
      await expect(client.ledger.getPayments('123', 456)).resolves.toEqual({ count: 0, results: [] });
    } finally {
      timeout.mockRestore();
    }
  });

  it('fetches inventory from the dedicated batch route in chunks of at most 100 IDs', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const ids = new URL(url).searchParams.get('listing_ids')!.split(',').map(Number);
      return jsonResponse({
        results: ids.map((listing_id) => ({
          listing_id,
          inventory: listing_id === 2 ? null : {
            products: [], price_on_property: [], quantity_on_property: [], sku_on_property: [],
          },
        })),
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const client = new RealEtsyClient({
      requestLimiter: new EtsyRequestLimiter({ delayMs: 0, maxUpdatesPerMinute: 100 }),
    });
    const ids = Array.from({ length: 101 }, (_, i) => i + 1);

    const results = await client.getListingsInventoryByListingIds(ids);

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `https://api.etsy.com/v3/application/listings/batch/inventory?listing_ids=${ids.slice(0, 100).join(',')}`,
      'https://api.etsy.com/v3/application/listings/batch/inventory?listing_ids=101',
    ]);
    expect(results.map(({ listing_id }) => listing_id)).toEqual(ids);
    expect(results[0]).toEqual({ listing_id: 1, inventory: inventoryResponse(1) });
    expect(results[1]).toEqual({ listing_id: 2, inventory: null });
    expect(results[100].inventory).toEqual(inventoryResponse(101));
    await expect(client.getListingsInventoryByListingIds([])).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('runs all Etsy requests through the shared limiter', async () => {
    let currentTime = 0;
    const starts: number[] = [];
    const limiter = new EtsyRequestLimiter(
      { delayMs: 1000, maxUpdatesPerMinute: 100 },
      {
        now: () => currentTime,
        sleep: vi.fn(async (ms: number) => {
          currentTime += ms;
        }),
      }
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        starts.push(currentTime);
        const listingId = Number(url.match(/listings\/(\d+)\/inventory/)?.[1] ?? 0);
        return jsonResponse(inventoryResponse(listingId));
      })
    );

    const client = new RealEtsyClient({ requestLimiter: limiter });

    await Promise.all([
      client.getListingInventory(111),
      client.getListingInventory(222),
    ]);

    expect(starts).toEqual([0, 1000]);
  });

  it('blocks later requests until an Etsy 429 retry-after window passes', async () => {
    let currentTime = 0;
    const starts: number[] = [];
    const limiter = new EtsyRequestLimiter(
      { delayMs: 0, maxUpdatesPerMinute: 100 },
      {
        now: () => currentTime,
        sleep: vi.fn(async (ms: number) => {
          currentTime += ms;
        }),
      }
    );

    let callCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        starts.push(currentTime);
        callCount++;
        if (callCount === 1) {
          return jsonResponse({ error: 'rate limited' }, 429, { 'Retry-After': '30' });
        }
        const listingId = Number(url.match(/listings\/(\d+)\/inventory/)?.[1] ?? 0);
        return jsonResponse(inventoryResponse(listingId));
      })
    );

    const client = new RealEtsyClient({ requestLimiter: limiter });

    await expect(client.getListingInventory(111)).rejects.toMatchObject({ status: 429 });
    await client.getListingInventory(222);

    expect(starts).toEqual([0, 30000]);
  });

  it('applies 429 retry-after before releasing the next queued request', async () => {
    let currentTime = 0;
    const starts: number[] = [];
    const limiter = new EtsyRequestLimiter(
      { delayMs: 0, maxUpdatesPerMinute: 100 },
      {
        now: () => currentTime,
        sleep: vi.fn(async (ms: number) => {
          currentTime += ms;
        }),
      }
    );

    let callCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        starts.push(currentTime);
        callCount++;
        if (callCount === 1) {
          return jsonResponse({ error: 'rate limited' }, 429, { 'Retry-After': '30' });
        }
        const listingId = Number(url.match(/listings\/(\d+)\/inventory/)?.[1] ?? 0);
        return jsonResponse(inventoryResponse(listingId));
      })
    );

    const client = new RealEtsyClient({ requestLimiter: limiter });

    const first = client.getListingInventory(111).catch((error) => error);
    const second = client.getListingInventory(222);

    await expect(first).resolves.toMatchObject({ status: 429 });
    await second;

    expect(starts).toEqual([0, 30000]);
  });

  it('deduplicates concurrent token refreshes for the same credentials record', async () => {
    const expired = credentials({ expiresAt: new Date(Date.now() - 1000) });
    const refreshed = credentials({
      accessToken: 'user.new-token',
      refreshToken: 'new-refresh-token',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    mockPrisma.etsyCredentials.findFirst.mockResolvedValue(expired);
    mockPrisma.etsyCredentials.update.mockResolvedValue(refreshed);

    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/public/oauth/token')) {
        return jsonResponse({
          access_token: refreshed.accessToken,
          refresh_token: refreshed.refreshToken,
          expires_in: 3600,
          token_type: 'Bearer',
        });
      }

      const listingId = Number(url.match(/listings\/(\d+)\/inventory/)?.[1] ?? 0);
      return jsonResponse(inventoryResponse(listingId));
    });
    vi.stubGlobal('fetch', fetchMock);

    const limiter = new EtsyRequestLimiter({ delayMs: 0, maxUpdatesPerMinute: 100 });
    const client = new RealEtsyClient({ requestLimiter: limiter });

    await Promise.all([
      client.getListingInventory(111),
      client.getListingInventory(222),
    ]);

    const refreshCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).includes('/public/oauth/token')
    );
    expect(refreshCalls).toHaveLength(1);
  });

  it('gets receipt payments using a read-only GET', async () => {
    const paymentFixture = {
      payment_id: 9001,
      receipt_id: 4137418052,
      currency: 'GBP',
      amount_gross: { amount: 3999, divisor: 100, currency_code: 'GBP' },
      amount_fees: { amount: 976, divisor: 100, currency_code: 'GBP' },
      amount_net: { amount: 3023, divisor: 100, currency_code: 'GBP' },
      adjusted_gross: { amount: 0, divisor: 100, currency_code: 'GBP' },
      adjusted_fees: { amount: 0, divisor: 100, currency_code: 'GBP' },
      adjusted_net: { amount: 0, divisor: 100, currency_code: 'GBP' },
    };
    const fetchMock = vi.fn(async () =>
      jsonResponse({ results: [paymentFixture], count: 1 })
    );
    vi.stubGlobal('fetch', fetchMock);
    const client = new RealEtsyClient();

    await client.getPaymentsForReceipt(4137418052);

    const [url, options] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit | undefined];
    expect(String(url)).toContain(
      '/application/shops/shop-1/receipts/4137418052/payments'
    );
    expect(options?.method ?? 'GET').toBe('GET');
    expect(
      (fetchMock.mock.calls as unknown as Array<[unknown, unknown]>).every(([, requestOptions]) => {
        const method = (requestOptions as unknown as RequestInit | undefined)?.method ?? 'GET';
        return !['PUT', 'POST', 'PATCH', 'DELETE'].includes(method);
      })
    ).toBe(true);
  });
});
