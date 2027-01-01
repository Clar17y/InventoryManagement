import { prisma } from '../prisma';
import {
  IEtsyClient,
  EtsyLedgerApi,
  ETSY_LEDGER_PAGE_SIZE,
  EtsyApiError,
  EtsyShop,
  EtsyListing,
  EtsyBatchInventoryResult,
  EtsyInventory,
  EtsyReceipt,
  EtsyPayment,
  EtsyInventoryUpdateProduct,
  EtsyTokenResponse,
  EtsyCredentialsRecord,
  EtsyAuthFunctions,
} from './types';
import {
  logApiRequest,
  logApiResponse,
  logApiError,
} from './debugLogger';
import { EtsyRequestLimiter, globalEtsyRequestLimiter } from './rateLimiter';

const ETSY_API_BASE = 'https://api.etsy.com/v3';
const READ_TIMEOUT_MS = 15_000;

interface RealEtsyClientOptions {
  requestLimiter?: EtsyRequestLimiter;
}

export class RealEtsyClient implements IEtsyClient {
  private apiKey: string;
  private sharedSecret: string;
  private requestLimiter: EtsyRequestLimiter;
  private refreshInFlight = new Map<string, Promise<EtsyCredentialsRecord>>();

  constructor(options: RealEtsyClientOptions = {}) {
    this.apiKey = process.env.ETSY_API_KEY || '';
    this.sharedSecret = process.env.ETSY_SHARED_SECRET || '';
    this.requestLimiter = options.requestLimiter ?? globalEtsyRequestLimiter;
    if (!this.apiKey) {
      console.warn('ETSY_API_KEY not set - Etsy integration will not work');
    }
    if (!this.sharedSecret) {
      console.warn('ETSY_SHARED_SECRET not set - Etsy API calls may fail');
    }
  }

  /** Build x-api-key header value: KEYSTRING:SHARED_SECRET */
  private getApiKeyHeader(): string {
    return this.sharedSecret ? `${this.apiKey}:${this.sharedSecret}` : this.apiKey;
  }

  /**
   * Get credentials for API calls.
   * Prefers the default account (isDefault=true), falls back to first available.
   */
  private async getCredentialsInternal(expectedShopId?: string): Promise<EtsyCredentialsRecord | null> {
    // Only unpinned reads may fall back to a different shop.
    let credentials = expectedShopId === undefined
      ? await prisma.etsyCredentials.findFirst({ where: { isDefault: true } })
      : await prisma.etsyCredentials.findFirst({
          where: { shopId: expectedShopId },
          orderBy: { isDefault: 'desc' },
        });

    // Fallback to any account if no default set
    if (!credentials && expectedShopId === undefined) {
      credentials = await prisma.etsyCredentials.findFirst();
    }

    if (!credentials) return null;
    if (expectedShopId !== undefined && credentials.shopId !== expectedShopId) {
      throw new EtsyApiError(409, 'The connected Etsy shop has changed');
    }

    // Check if tokens need refresh (refresh 5 minutes before expiry)
    const now = new Date();
    const expiresAt = new Date(credentials.expiresAt);
    const refreshBuffer = 5 * 60 * 1000; // 5 minutes

    if (now.getTime() + refreshBuffer > expiresAt.getTime()) {
      if (!credentials.refreshToken) throw new EtsyApiError(401, 'Reconnect this Etsy account');
      const refreshed = await this.refreshTokensOnce(credentials);
      if (refreshed.id !== credentials.id || refreshed.shopId !== credentials.shopId
        || refreshed.userId !== credentials.userId) {
        throw new EtsyApiError(409, 'The connected Etsy account has changed');
      }
      return refreshed;
    }

    return credentials;
  }

  /**
   * Set an account as the default for API calls.
   * Uses a transaction to ensure only one account is default.
   */
  async setDefaultAccount(userId: string): Promise<void> {
    await prisma.$transaction([
      // Clear existing default
      prisma.etsyCredentials.updateMany({
        where: { isDefault: true },
        data: { isDefault: false },
      }),
      // Set new default
      prisma.etsyCredentials.update({
        where: { userId },
        data: { isDefault: true },
      }),
    ]);
  }

  private async refreshTokensOnce(credentials: EtsyCredentialsRecord): Promise<EtsyCredentialsRecord> {
    const credentialsId = credentials.id;
    const existing = this.refreshInFlight.get(credentialsId);
    if (existing) {
      return existing;
    }

    const refresh = this.requestLimiter.run(() => this.refreshTokens(credentials)).finally(() => {
      this.refreshInFlight.delete(credentialsId);
    });
    this.refreshInFlight.set(credentialsId, refresh);
    return refresh;
  }

  private async refreshTokens({ id, userId, shopId, refreshToken }: EtsyCredentialsRecord): Promise<EtsyCredentialsRecord> {
    const response = await fetch('https://api.etsy.com/v3/public/oauth/token', {
      method: 'POST',
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: this.apiKey,
        refresh_token: refreshToken,
      }),
    });

    if (!response.ok) {
      // Etsy reports an expired or revoked refresh grant as a bad request.
      // Keep the provider response out of errors, including malformed JSON.
      if (response.status === 400) {
        const body = await response.json().catch((error: unknown) => {
          if (error instanceof SyntaxError) return null;
          throw error;
        });
        if (body?.error === 'invalid_grant') {
          throw new EtsyApiError(401, 'Reconnect this Etsy account');
        }
      }
      throw new EtsyApiError(
        response.status,
        'Failed to refresh Etsy tokens',
        this.applyRateLimit(response)
      );
    }

    const data = await response.json();
    if (typeof data?.access_token !== 'string' || !data.access_token
      || typeof data.refresh_token !== 'string' || !data.refresh_token
      || !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0) {
      throw new EtsyApiError(502, 'Invalid Etsy refresh response');
    }

    if (!data.access_token.startsWith(`${userId}.`)) {
      throw new EtsyApiError(409, 'The refreshed Etsy account does not match');
    }
    try {
      return await prisma.etsyCredentials.update({
        where: { id, userId, shopId, refreshToken },
        data: {
          accessToken: data.access_token,
          refreshToken: data.refresh_token,
          expiresAt: new Date(Date.now() + data.expires_in * 1000),
        },
      });
    } catch (error) {
      // A disconnect, account change or concurrent refresh invalidated this read.
      if (error && typeof error === 'object' && 'code' in error && error.code === 'P2025') {
        throw new EtsyApiError(409, 'The connected Etsy account has changed');
      }
      throw error;
    }
  }

  private applyRateLimit(response: Response): number | undefined {
    if (response.status !== 429) return undefined;
    const seconds = Number(response.headers.get('Retry-After'));
    const retryAfter = Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 60;
    this.requestLimiter.applyRetryAfter(retryAfter);
    return retryAfter;
  }

  private async request<T>(
    endpoint: string,
    options: RequestInit = {},
    privateRead?: EtsyCredentialsRecord
  ): Promise<T> {
    const credentials = privateRead ?? await this.getCredentialsInternal();
    if (!credentials) {
      throw new EtsyApiError(401, 'Not connected to Etsy');
    }

    const method = options.method || 'GET';
    const startTime = Date.now();

    if (!privateRead) {
      logApiRequest(method, endpoint, options.body ? JSON.parse(options.body as string) : undefined);
    }

    return this.requestLimiter.run(async () => {
      const response = await fetch(`${ETSY_API_BASE}${endpoint}`, {
        ...options,
        ...(privateRead && { signal: AbortSignal.timeout(READ_TIMEOUT_MS) }),
        headers: {
          // accessToken already includes userId prefix (format: userId.token)
          Authorization: `Bearer ${credentials.accessToken}`,
          'x-api-key': this.getApiKeyHeader(),
          'Content-Type': 'application/json',
          ...options.headers,
        },
      });

      const durationMs = Date.now() - startTime;

      if (!response.ok) {
        const retryAfter = this.applyRateLimit(response);
        if (privateRead) {
          throw new EtsyApiError(response.status, 'Etsy account read failed', retryAfter);
        }
        const errorText = await response.text();
        let details: unknown;
        try {
          details = JSON.parse(errorText);
        } catch {
          details = errorText;
        }

        // Log the error
        logApiError(method, endpoint, response.status, {
          errorText,
          details,
        }, durationMs);

        throw new EtsyApiError(
          response.status,
          `Etsy API error: ${response.status}`,
          retryAfter,
          details
        );
      }

      const data = await response.json();

      // Log successful response
      if (!privateRead) logApiResponse(method, endpoint, response.status, data, durationMs);

      return data;
    });
  }

  async getShop(): Promise<EtsyShop> {
    const credentials = await this.getCredentialsInternal();
    if (!credentials) {
      throw new EtsyApiError(401, 'Not connected to Etsy');
    }

    const response = await this.request<{ results: EtsyShop[] }>(
      `/application/users/${credentials.userId}/shops`
    );

    if (!response.results || response.results.length === 0) {
      throw new EtsyApiError(404, 'No shop found for this Etsy account');
    }

    return response.results[0];
  }

  async getActiveListings(
    limit = 100,
    offset = 0
  ): Promise<{ listings: EtsyListing[]; count: number }> {
    const credentials = await this.getCredentialsInternal();
    if (!credentials) {
      throw new EtsyApiError(401, 'Not connected to Etsy');
    }

    // Use all listings endpoint - /listings/active doesn't work reliably for test shops
    const response = await this.request<{
      results: EtsyListing[];
      count: number;
    }>(
      `/application/shops/${credentials.shopId}/listings?limit=${limit}&offset=${offset}&state=active`
    );

    return { listings: response.results || [], count: response.count };
  }

  async getListingInventory(listingId: number): Promise<EtsyInventory> {
    const response = await this.request<EtsyInventory>(
      `/application/listings/${listingId}/inventory`
    );
    return response;
  }

  async getListingsInventoryByListingIds(listingIds: number[]): Promise<EtsyBatchInventoryResult[]> {
    if (listingIds.length === 0) return [];

    const BATCH_SIZE = 100; // Etsy API limit
    const allResults: EtsyBatchInventoryResult[] = [];

    for (let i = 0; i < listingIds.length; i += BATCH_SIZE) {
      const chunk = listingIds.slice(i, i + BATCH_SIZE);
      const idsParam = chunk.join(',');

      const response = await this.request<{
        results: Array<{
          listing_id: number;
          inventory: Omit<EtsyInventory, 'listing_id'> | null;
        }>;
      }>(`/application/listings/batch/inventory?listing_ids=${idsParam}`);
      for (const { listing_id, inventory } of response.results ?? []) {
        allResults.push({
          listing_id,
          // Our inventory shape expects the ID inside inventory as well.
          inventory: inventory ? { ...inventory, listing_id } : null,
        });
      }
    }

    return allResults;
  }

  async updateListingInventory(
    listingId: number,
    products: EtsyInventoryUpdateProduct[],
    currentInventory?: EtsyInventory,
    options?: { skuOnProperty?: number[] }
  ): Promise<EtsyInventory> {
    // Determine sku_on_property: if products have different SKUs, we need to specify which property
    let skuOnProperty = currentInventory?.sku_on_property ?? [];

    // If explicitly provided, use that
    if (options?.skuOnProperty !== undefined) {
      skuOnProperty = options.skuOnProperty;
    } else if (products.length > 1) {
      // Check if products have different SKUs
      const uniqueSkus = new Set(products.map(p => p.sku).filter(Boolean));
      if (uniqueSkus.size > 1 && skuOnProperty.length === 0) {
        // SKUs differ but sku_on_property is empty - inherit from quantity or price property
        // Use array length check since empty array [] is truthy with nullish coalescing
        const qtyProps = currentInventory?.quantity_on_property ?? [];
        const priceProps = currentInventory?.price_on_property ?? [];
        skuOnProperty = qtyProps.length > 0 ? qtyProps : priceProps;
      }
    }

    const requestBody = {
      products,
      // Preserve the *_on_property settings from current inventory
      price_on_property: currentInventory?.price_on_property ?? [],
      quantity_on_property: currentInventory?.quantity_on_property ?? [],
      sku_on_property: skuOnProperty,
    };
    const response = await this.request<EtsyInventory>(
      `/application/listings/${listingId}/inventory`,
      {
        method: 'PUT',
        body: JSON.stringify(requestBody),
      }
    );
    return response;
  }

  private async readEvidence(shopId: string, path: string): Promise<unknown> {
    const credentials = await this.getCredentialsInternal(shopId);
    if (!credentials?.accessToken) throw new EtsyApiError(401, 'Not connected to Etsy');
    if (!credentials.accessToken.startsWith(`${credentials.userId}.`)) {
      throw new EtsyApiError(409, 'The connected Etsy account does not match');
    }
    return this.request(`/application/shops/${shopId}/${path}`, {}, credentials);
  }

  readonly ledger: EtsyLedgerApi = {
    getReceipt: (shopId, receiptId) => this.readEvidence(shopId, `receipts/${receiptId}`),
    getPayments: (shopId, receiptId) => this.readEvidence(shopId, `receipts/${receiptId}/payments`),
    getEntries: (shopId, minCreated, maxCreated, offset) => this.readEvidence(
      shopId,
      `payment-account/ledger-entries?min_created=${minCreated}&max_created=${maxCreated}&limit=${ETSY_LEDGER_PAGE_SIZE}&offset=${offset}`
    ),
  };

  async getReceipts(
    minCreated?: number,
    limit = 25
  ): Promise<{ receipts: EtsyReceipt[]; count: number; shopId: string }> {
    const credentials = await this.getCredentialsInternal();
    if (!credentials) {
      throw new EtsyApiError(401, 'Not connected to Etsy');
    }

    let url = `/application/shops/${credentials.shopId}/receipts?limit=${limit}`;
    if (minCreated) {
      url += `&min_created=${minCreated}`;
    }

    const response = await this.request<{
      results: EtsyReceipt[];
      count: number;
    }>(url, {}, credentials);
    return { receipts: response.results || [], count: response.count, shopId: String(credentials.shopId) };
  }

  async getPaymentsForReceipt(receiptId: number): Promise<EtsyPayment[]> {
    const credentials = await this.getCredentialsInternal();
    if (!credentials) {
      throw new EtsyApiError(401, 'Not connected to Etsy');
    }

    const response = await this.request<{
      results: EtsyPayment[];
      count: number;
    }>(
      `/application/shops/${credentials.shopId}/receipts/${receiptId}/payments`, {}, credentials
    );
    return response.results ?? [];
  }

  async isConnected(): Promise<boolean> {
    try {
      const credentials = await this.getCredentialsInternal();
      return !!credentials;
    } catch {
      return false;
    }
  }

  async disconnect(): Promise<void> {
    await prisma.etsyCredentials.deleteMany();
  }
}

// =============================================================================
// Auth Functions (exported separately for OAuth routes)
// =============================================================================

class EtsyAuthManager implements EtsyAuthFunctions {
  private apiKey: string;

  constructor() {
    this.apiKey = process.env.ETSY_API_KEY || '';
  }

  async exchangeCodeForTokens(
    code: string,
    codeVerifier: string
  ): Promise<EtsyTokenResponse> {
    const redirectUri = process.env.ETSY_REDIRECT_URI || '';

    const response = await fetch('https://api.etsy.com/v3/public/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: this.apiKey,
        redirect_uri: redirectUri,
        code,
        code_verifier: codeVerifier,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new EtsyApiError(
        response.status,
        `Failed to exchange code: ${errorText}`
      );
    }

    return response.json();
  }

  async getCredentials(): Promise<EtsyCredentialsRecord | null> {
    // Prefer default account, fallback to any
    let credentials = await prisma.etsyCredentials.findFirst({
      where: { isDefault: true },
    });
    if (!credentials) {
      credentials = await prisma.etsyCredentials.findFirst();
    }
    return credentials;
  }
}

export const etsyAuth: EtsyAuthFunctions = new EtsyAuthManager();
