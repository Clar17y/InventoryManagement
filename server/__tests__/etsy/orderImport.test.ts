import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock dependencies before importing the module
vi.mock('../../lib/prisma', () => ({
    prisma: {
        sale: { findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
        hamper: { findFirst: vi.fn() },
        hamperVariant: { findFirst: vi.fn(), update: vi.fn() },
        etsyFeeConfig: { findFirst: vi.fn() },
        packagingOverhead: { findMany: vi.fn() },
        componentCategory: { findUnique: vi.fn() },
        hamperVariantMapping: { findUnique: vi.fn(), findMany: vi.fn() },
        inventoryLot: { updateMany: vi.fn(), findMany: vi.fn() },
        $transaction: vi.fn(),
    },
}));

vi.mock('../../lib/etsyClient', () => ({
    etsyClient: {
        getReceipts: vi.fn(),
        getListingInventory: vi.fn(),
        getPaymentsForReceipt: vi.fn(),
    },
}));

vi.mock('../../lib/etsy/fees/ledgerQueue', () => ({ wakeLedgerQueue: vi.fn() }));

vi.mock('../../lib/etsy/debugLogger', () => ({
    logWorkflow: vi.fn(),
    startLogSession: vi.fn().mockReturnValue('test-session'),
    endLogSession: vi.fn(),
}));

import { prisma } from '../../lib/prisma';
import { etsyClient } from '../../lib/etsyClient';
import { wakeLedgerQueue } from '../../lib/etsy/fees/ledgerQueue';
import { clearInventoryCache } from '../../lib/etsy/inventoryCache';
import {
    getPendingOrders,
    importOrder,
    importOrdersBulk,
} from '../../lib/etsy/sync/orders';
import { getEtsyFeeReconciliationStatus } from '../../features/sales/router';

const mockPrisma = prisma as unknown as {
    sale: {
        findFirst: ReturnType<typeof vi.fn>;
        findMany: ReturnType<typeof vi.fn>;
        findUnique: ReturnType<typeof vi.fn>;
        create: ReturnType<typeof vi.fn>;
        update: ReturnType<typeof vi.fn>;
        updateMany: ReturnType<typeof vi.fn>;
    };
    hamper: { findFirst: ReturnType<typeof vi.fn> };
    hamperVariant: { findFirst: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> };
    etsyFeeConfig: { findFirst: ReturnType<typeof vi.fn> };
    packagingOverhead: { findMany: ReturnType<typeof vi.fn> };
    componentCategory: { findUnique: ReturnType<typeof vi.fn> };
    hamperVariantMapping: { findUnique: ReturnType<typeof vi.fn>; findMany: ReturnType<typeof vi.fn> };
    inventoryLot: { updateMany: ReturnType<typeof vi.fn>; findMany: ReturnType<typeof vi.fn> };
    $transaction: ReturnType<typeof vi.fn>;
};

const mockEtsyClient = etsyClient as unknown as {
    getReceipts: ReturnType<typeof vi.fn>;
    getListingInventory: ReturnType<typeof vi.fn>;
    getPaymentsForReceipt: ReturnType<typeof vi.fn>;
};
const wake = vi.mocked(wakeLedgerQueue);

function configureMinimalOrderImport(receiptId: number) {
    mockPrisma.sale.findFirst.mockResolvedValue(null);
    mockPrisma.etsyFeeConfig.findFirst.mockResolvedValue(null);
    mockPrisma.packagingOverhead.findMany.mockResolvedValue([]);
    mockPrisma.hamper.findFirst.mockResolvedValue({
        id: 'hamper-deferred',
        name: 'Deferred Hamper',
        etsyListingId: '100',
        hasVariants: false,
        requirements: [],
        variants: [],
    });
    const response = {
        shopId: '555',
        receipts: [{
            receipt_id: receiptId,
            name: 'Deferred Buyer',
            is_paid: true,
            is_shipped: false,
            create_timestamp: Math.floor(Date.now() / 1000),
            grandtotal: { amount: 3000, divisor: 100 },
            subtotal: { amount: 3000, divisor: 100 },
            total_shipping_cost: { amount: 0, divisor: 100 },
            transactions: [{
                transaction_id: receiptId,
                listing_id: 100,
                title: 'Deferred Hamper',
                quantity: 1,
                price: { amount: 3000, divisor: 100 },
                sku: null,
                product_id: null,
                variations: [],
            }],
        }],
    };
    mockEtsyClient.getReceipts.mockResolvedValue(response);
    mockPrisma.$transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => callback({
        sale: {
            create: vi.fn().mockResolvedValue({
                id: `sale-deferred-${receiptId}`,
                etsyOrderId: String(receiptId),
                grossRevenue: 30,
                totalCost: 0,
                margin: 30,
                netRevenue: 30,
                etsyFees: 0,
                packagingOverhead: 0,
            }),
        },
        inventoryLot: { updateMany: vi.fn().mockResolvedValue({}) },
        $executeRaw: vi.fn().mockResolvedValue(0),
    }));
    return response;
}

describe('Order Import - Stock Decrement', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        wake.mockReset();
        clearInventoryCache();
        mockEtsyClient.getPaymentsForReceipt.mockResolvedValue([]);
        mockPrisma.sale.findMany.mockResolvedValue([]);
        mockPrisma.sale.update.mockResolvedValue({});
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
    });

    it('queries only paid receipt IDs from the 30-day page and preserves receipt order', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-07-01T10:00:00Z'));
        const page = configureMinimalOrderImport(40);
        const receipt = page.receipts[0];
        page.receipts.push(
            { ...receipt, receipt_id: 20, is_paid: false },
            { ...receipt, receipt_id: 30 },
            { ...receipt, receipt_id: 10 },
        );
        mockPrisma.sale.findMany.mockResolvedValueOnce([{ etsyOrderId: '30' }]);
        const pending = await getPendingOrders();
        expect(mockEtsyClient.getReceipts).toHaveBeenCalledWith(Date.parse('2026-06-01T10:00:00Z') / 1000, 100);
        expect(mockPrisma.sale.findMany).toHaveBeenCalledExactlyOnceWith({
            where: { etsyOrderId: { in: ['40', '30', '10'] } }, select: { etsyOrderId: true },
        });
        expect(pending.map(order => order.receiptId)).toEqual([40, 10]);
    });

    it.each([false, true])('skips the sales lookup with no paid receipts (empty %s)', async empty => {
        const page = configureMinimalOrderImport(40);
        page.receipts[0].is_paid = false;
        if (empty) page.receipts.length = 0;
        await expect(getPendingOrders()).resolves.toEqual([]);
        expect(mockPrisma.sale.findMany).not.toHaveBeenCalled();
    });

    it('looks up unique requested IDs once and keeps duplicate, existing and missing results in order', async () => {
        configureMinimalOrderImport(40);
        mockPrisma.sale.findMany.mockResolvedValueOnce([{ etsyOrderId: '30' }]);
        const orders = [40, 30, 40, 10].map(receiptId => ({ receiptId, postageCost: 0 }));
        const result = await importOrdersBulk(orders);
        expect(mockPrisma.sale.findMany).toHaveBeenCalledExactlyOnceWith({
            where: { etsyOrderId: { in: ['40', '30', '10'] } }, select: { etsyOrderId: true },
        });
        expect(result.results).toMatchObject([
            { receiptId: 40, success: true },
            { receiptId: 30, success: false, code: 'already_imported' },
            { receiptId: 40, success: false, code: 'already_imported' },
            { receiptId: 10, success: false, code: 'receipt_not_found' },
        ]);
        expect(mockPrisma.$transaction).toHaveBeenCalledOnce();
    });

    it.each([
        ['direct', undefined, 'NOT_APPLICABLE'],
        ['fair', undefined, 'NOT_APPLICABLE'],
        ['etsy', '12345', 'PENDING'],
        ['etsy', ' 12345 ', 'PENDING'],
        ['etsy', undefined, 'MANUAL_REVIEW'],
        ['etsy', '   ', 'MANUAL_REVIEW'],
        ['etsy', '12345-1', 'MANUAL_REVIEW'],
        ['etsy', 'abc', 'MANUAL_REVIEW'],
        ['direct', ' 12345 ', 'NOT_APPLICABLE'],
        ['fair', 'abc', 'NOT_APPLICABLE'],
    ] as const)('initializes %s sales with %s reconciliation status', (channel, etsyOrderId, expected) => {
        expect(getEtsyFeeReconciliationStatus(channel, etsyOrderId)).toBe(expected);
    });

    it.each([false, true])('persists the due check before waking the worker, without a blocking Payment call (bulk %s)', async bulk => {
        vi.useFakeTimers();
        const purchaseTime = new Date('2026-07-01T10:00:00Z');
        vi.setSystemTime(purchaseTime);
        configureMinimalOrderImport(910001);
        const events: string[] = [];
        const create = vi.fn(async ({ data }) => {
            events.push('create');
            return { ...data, id: 'sale' };
        });
        mockPrisma.$transaction.mockImplementation(async work => {
            const result = await work({ sale: { create } });
            events.push('commit');
            return result;
        });
        wake.mockImplementation(() => { events.push('wake'); });

        if (bulk) {
            const result = await importOrdersBulk([{ receiptId: 910001, postageCost: 2 }]);
            expect(result.results[0]).toMatchObject({ success: true, feeReconciliation: { status: 'PENDING' } });
        } else {
            expect((await importOrder(910001, 2)).feeReconciliation).toEqual({ status: 'PENDING' });
        }
        expect(events).toEqual(['create', 'commit', 'wake']);
        expect(create.mock.calls[0][0].data).toMatchObject({
            etsyLedgerShopId: '555',
            etsyFeeReconciliationStatus: 'PENDING',
            etsyLedgerNextCheckAt: new Date(purchaseTime.getTime() + 120_000),
        });
        expect(mockEtsyClient.getPaymentsForReceipt).not.toHaveBeenCalled();
    });

    it('does not enqueue a transaction that rolls back or fail an already committed sale if wake fails', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        configureMinimalOrderImport(910004);
        mockPrisma.$transaction.mockRejectedValueOnce(new Error('rollback'));
        await expect(importOrder(910004, 0)).rejects.toMatchObject({ status: 500 });
        expect(wake).not.toHaveBeenCalled();
        wake.mockImplementationOnce(() => { throw new Error('worker offline'); });
        expect((await importOrder(910004, 0)).success).toBe(true);
        expect(warn).toHaveBeenCalledOnce();
        expect(mockPrisma.sale.updateMany).not.toHaveBeenCalled();
    });

    it('decrements inventoryLot.remaining when importing an order', async () => {
        // Track calls to inventoryLot.updateMany inside transaction
        const inventoryLotUpdateCalls: Array<{ where: { id: string }; data: { remaining: { decrement: number } } }> = [];
        let createdSaleData: Record<string, unknown> | undefined;

        // Setup mock transaction that captures lot updates
        mockPrisma.$transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => {
            const mockTx = {
                sale: {
                    create: vi.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) => {
                        createdSaleData = data;
                        return Promise.resolve({
                        id: 'sale-1',
                        etsyOrderId: '12345',
                        grossRevenue: 30,
                        totalCost: 5,
                        margin: 20,
                        netRevenue: 25,
                        etsyFees: 5,
                        packagingOverhead: 0,
                        });
                    }),
                },
                inventoryLot: {
                    updateMany: vi.fn().mockImplementation((args) => {
                        inventoryLotUpdateCalls.push(args);
                        return Promise.resolve({ count: 1 });
                    }),
                },
                componentCategory: {
                    findUnique: vi.fn().mockResolvedValue({
                        id: 'cat-1',
                        name: 'T-Shirts',
                        products: [
                            {
                                id: 'prod-1',
                                name: 'Brown T-Shirt',
                                lots: [
                                    { id: 'lot-1', remaining: 10, unitCost: 5.0, receivedAt: new Date(), expiresAt: null },
                                ],
                            },
                        ],
                    }),
                },
                hamperVariantMapping: {
                    findUnique: vi.fn().mockResolvedValue(null),
                },
            };
            return callback(mockTx);
        });

        // Mock receipt from Etsy
        mockEtsyClient.getReceipts.mockResolvedValue({
            receipts: [
                {
                    receipt_id: 12345,
                    name: 'Test Buyer',
                    is_paid: true,
                    is_shipped: false,
                    create_timestamp: Math.floor(Date.now() / 1000),
                    grandtotal: { amount: 3000, divisor: 100 },
                    subtotal: { amount: 2500, divisor: 100 },
                    total_shipping_cost: { amount: 500, divisor: 100 },
                    transactions: [
                        {
                            transaction_id: 1,
                            listing_id: 100,
                            title: 'Test Hamper',
                            quantity: 1,
                            price: { amount: 2500, divisor: 100 },
                            sku: 'TEST-SKU',
                            product_id: 999,
                            variations: [],
                        },
                    ],
                },
            ],
        });

        mockPrisma.sale.findFirst.mockResolvedValue(null);
        mockPrisma.hamper.findFirst.mockResolvedValue({
            id: 'hamper-1',
            name: 'Test Hamper',
            etsyListingId: '100',
            hasVariants: false,
            requirements: [
                {
                    id: 'req-1',
                    categoryId: 'cat-1',
                    quantity: 1,
                    isOptional: false,
                    category: { id: 'cat-1', name: 'T-Shirts', pickRule: 'FIFO' },
                },
            ],
            variants: [],
        });
        mockPrisma.etsyFeeConfig.findFirst.mockResolvedValue({
            id: 'fee-1',
            transactionFee: 0.065,
            regulatoryFee: 0.003,
            paymentFeePercent: 0.04,
            paymentFeeFixed: 0.2,
            vatRate: 0.2,
            listingFee: 0.15,
        });
        mockPrisma.packagingOverhead.findMany.mockResolvedValue([]);
        mockPrisma.componentCategory.findUnique.mockResolvedValue({
            id: 'cat-1',
            name: 'T-Shirts',
            products: [
                {
                    id: 'prod-1',
                    name: 'Brown T-Shirt',
                    lots: [{ id: 'lot-1', remaining: 10, unitCost: 5.0, receivedAt: new Date(), expiresAt: null }],
                },
            ],
        });
        mockPrisma.hamperVariantMapping.findUnique.mockResolvedValue(null);
        mockEtsyClient.getPaymentsForReceipt.mockRejectedValue(new Error('Etsy unavailable'));

        const result = await importOrder(12345, 3.5);

        expect(result.success).toBe(true);
        expect(result.feeReconciliation.status).toBe('PENDING');
        expect(createdSaleData?.etsyFeeReconciliationStatus).toBe('PENDING');
        expect(inventoryLotUpdateCalls).toHaveLength(1);
        expect(inventoryLotUpdateCalls[0]).toEqual({
            where: { id: 'lot-1', productId: 'prod-1', remaining: { gte: 1 }, product: { categoryId: 'cat-1', isActive: true } },
            data: { remaining: { decrement: 1 } },
        });
    });

    it('keeps the shop unbound if the source supplied no identity, without guessing the default shop', async () => {
        const source = configureMinimalOrderImport(910005);
        mockEtsyClient.getReceipts.mockResolvedValue({ receipts: source.receipts });
        const create = vi.fn(async ({ data }) => ({ ...data, id: 'sale' }));
        mockPrisma.$transaction.mockImplementation(work => work({ sale: { create } }));
        await importOrder(910005, 0);
        expect(create.mock.calls[0][0].data).toMatchObject({
            etsyLedgerShopId: null, etsyLedgerNextCheckAt: null,
            etsyLedgerNote: expect.stringContaining('monthly statement'),
        });
        expect(wake).not.toHaveBeenCalled();
    });

    it('decrements multiple lots when order requires more than one allocation (FIFO)', async () => {
        const inventoryLotUpdateCalls: Array<{ where: { id: string }; data: { remaining: { decrement: number } } }> = [];

        mockPrisma.$transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => {
            const mockTx = {
                sale: {
                    create: vi.fn().mockResolvedValue({
                        id: 'sale-1',
                        etsyOrderId: '12346',
                        grossRevenue: 60,
                        totalCost: 15,
                        margin: 35,
                        netRevenue: 50,
                        etsyFees: 10,
                        packagingOverhead: 0,
                    }),
                },
                inventoryLot: {
                    updateMany: vi.fn().mockImplementation((args) => {
                        inventoryLotUpdateCalls.push(args);
                        return Promise.resolve({ count: 1 });
                    }),
                },
                componentCategory: {
                    findUnique: vi.fn().mockResolvedValue({
                        id: 'cat-1',
                        name: 'T-Shirts',
                        products: [
                            {
                                id: 'prod-1',
                                name: 'Brown T-Shirt',
                                lots: [
                                    { id: 'lot-1', remaining: 2, unitCost: 5.0, receivedAt: new Date('2024-01-01'), expiresAt: null },
                                    { id: 'lot-2', remaining: 5, unitCost: 6.0, receivedAt: new Date('2024-01-02'), expiresAt: null },
                                ],
                            },
                        ],
                    }),
                },
                hamperVariantMapping: { findUnique: vi.fn().mockResolvedValue(null) },
            };
            return callback(mockTx);
        });

        mockEtsyClient.getReceipts.mockResolvedValue({
            receipts: [
                {
                    receipt_id: 12346,
                    name: 'Test Buyer',
                    is_paid: true,
                    is_shipped: false,
                    create_timestamp: Math.floor(Date.now() / 1000),
                    grandtotal: { amount: 6000, divisor: 100 },
                    subtotal: { amount: 5000, divisor: 100 },
                    total_shipping_cost: { amount: 1000, divisor: 100 },
                    transactions: [
                        {
                            transaction_id: 2,
                            listing_id: 100,
                            title: 'Test Hamper',
                            quantity: 3, // Needs 3 units, lot-1 has 2, lot-2 has 5
                            price: { amount: 2000, divisor: 100 },
                            sku: 'TEST-SKU',
                            product_id: 999,
                            variations: [],
                        },
                    ],
                },
            ],
        });

        mockPrisma.sale.findFirst.mockResolvedValue(null);
        mockPrisma.hamper.findFirst.mockResolvedValue({
            id: 'hamper-1',
            name: 'Test Hamper',
            etsyListingId: '100',
            hasVariants: false,
            requirements: [
                {
                    id: 'req-1',
                    categoryId: 'cat-1',
                    quantity: 1,
                    isOptional: false,
                    category: { id: 'cat-1', name: 'T-Shirts', pickRule: 'FIFO' },
                },
            ],
            variants: [],
        });
        mockPrisma.etsyFeeConfig.findFirst.mockResolvedValue({
            id: 'fee-1',
            transactionFee: 0.065,
            regulatoryFee: 0.003,
            paymentFeePercent: 0.04,
            paymentFeeFixed: 0.2,
            vatRate: 0.2,
            listingFee: 0.15,
        });
        mockPrisma.packagingOverhead.findMany.mockResolvedValue([]);
        mockPrisma.componentCategory.findUnique.mockResolvedValue({
            id: 'cat-1',
            name: 'T-Shirts',
            products: [
                {
                    id: 'prod-1',
                    name: 'Brown T-Shirt',
                    lots: [
                        { id: 'lot-1', remaining: 2, unitCost: 5.0, receivedAt: new Date('2024-01-01'), expiresAt: null },
                        { id: 'lot-2', remaining: 5, unitCost: 6.0, receivedAt: new Date('2024-01-02'), expiresAt: null },
                    ],
                },
            ],
        });
        mockPrisma.hamperVariantMapping.findUnique.mockResolvedValue(null);

        const result = await importOrder(12346, 5.0);

        expect(result.success).toBe(true);
        expect(inventoryLotUpdateCalls).toHaveLength(2);
        // FIFO: first lot-1 (2 units), then lot-2 (1 unit)
        expect(inventoryLotUpdateCalls[0]).toEqual({
            where: { id: 'lot-1', productId: 'prod-1', remaining: { gte: 2 }, product: { categoryId: 'cat-1', isActive: true } },
            data: { remaining: { decrement: 2 } },
        });
        expect(inventoryLotUpdateCalls[1]).toEqual({
            where: { id: 'lot-2', productId: 'prod-1', remaining: { gte: 1 }, product: { categoryId: 'cat-1', isActive: true } },
            data: { remaining: { decrement: 1 } },
        });
    });

    it.each([
        { bulk: false, historical: false, postage: 5 },
        { bulk: true, historical: true, postage: 5 },
        { bulk: true, historical: false, postage: 0 },
        { bulk: false, historical: true, postage: 0 },
    ])('includes customer delivery once and leaves fee edits to the ledger ($bulk, $historical, £$postage)', async ({ bulk, historical, postage }) => {
        vi.stubEnv('ETSY_PAYMENT_FEES_VALIDATED', 'true');
        const source = configureMinimalOrderImport(910006);
        const receipt = source.receipts[0];
        receipt.create_timestamp -= 3600;
        receipt.subtotal.amount = 2500;
        receipt.grandtotal.amount = 2500 + postage * 100;
        receipt.total_shipping_cost.amount = postage * 100;
        const create = vi.fn(async ({ data }) => ({ ...data, id: 'sale' }));
        mockPrisma.$transaction.mockImplementation(work => work({
            sale: { create }, $executeRaw: vi.fn().mockResolvedValue(0),
        }));
        mockPrisma.etsyFeeConfig.findFirst.mockResolvedValue({
            transactionFee: 0.065, regulatoryFee: 0.0032, paymentFeePercent: 0.04,
            paymentFeeFixed: 0.2, vatRate: 0.2, listingFee: 0.15,
        });
        const before = Date.now();
        if (bulk) await importOrdersBulk([{ receiptId: 910006, postageCost: 3.25 }], historical);
        else await importOrder(910006, 3.25, historical);
        const data = create.mock.calls[0][0].data;
        const gross = 25 + postage;
        const processing = gross * 0.04 + 0.2;
        expect(data.grossRevenue).toBe(gross);
        expect(data.postageCost).toBe(3.25);
        expect(data.transactionFee).toBeCloseTo(25 * 0.065);
        expect(data.postageTransactionFee).toBeCloseTo(postage * 0.065);
        expect(data.regulatoryFee).toBeCloseTo(gross * 0.0032);
        expect(data.processingFee).toBeCloseTo(processing);
        expect(data.vatOnProcessingFee).toBeCloseTo(processing * 0.2);
        expect(data.etsyFees).toBeCloseTo(gross * (0.065 + 0.0032) + processing * 1.2 + 0.15);
        expect(data.netRevenue).toBeCloseTo(gross - data.etsyFees);
        expect(data.margin).toBeCloseTo(gross - data.etsyFees);
        expect(data.etsyLedgerNextCheckAt.getTime()).toBeGreaterThanOrEqual(before);
        expect(data.etsyLedgerNextCheckAt.getTime()).toBeLessThanOrEqual(Date.now());
        expect(mockEtsyClient.getPaymentsForReceipt).not.toHaveBeenCalled();
        expect(mockPrisma.sale.updateMany).not.toHaveBeenCalled();
    });

    it('keeps the rest of a batch independent when an earlier fee wake fails', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const source = configureMinimalOrderImport(910007);
        source.receipts.push({ ...source.receipts[0], receipt_id: 910008 });
        wake.mockImplementationOnce(() => { throw new Error('temporarily offline'); });
        const result = await importOrdersBulk([910007, 910008].map(receiptId => ({ receiptId, postageCost: 1 })));
        expect(result).toMatchObject({ imported: 2, failed: 0 });
        expect(wake).toHaveBeenCalledTimes(2);
        expect(mockEtsyClient.getPaymentsForReceipt).not.toHaveBeenCalled();
    });

    it('decrements priority 1 product first when variant has alternatives', async () => {
        const inventoryLotUpdateCalls: Array<{ where: { id: string }; data: { remaining: { decrement: number } } }> = [];

        // Mock for pre-check phase (uses global prisma)
        const variantMappingsData = [
            {
                variantId: 'var-boy',
                categoryId: 'cat-rattle',
                productId: 'prod-blue',
                priority: 1,
                category: { id: 'cat-rattle', name: 'Rattle' },
                product: {
                    isActive: true, categoryId: 'cat-rattle',
                    id: 'prod-blue',
                    name: 'Blue Rattle',
                    lots: [{ id: 'lot-blue', remaining: 10, unitCost: 2.0, receivedAt: new Date(), expiresAt: null }],
                },
            },
            {
                variantId: 'var-boy',
                categoryId: 'cat-rattle',
                productId: 'prod-grey',
                priority: 2,
                category: { id: 'cat-rattle', name: 'Rattle' },
                product: {
                    isActive: true, categoryId: 'cat-rattle',
                    id: 'prod-grey',
                    name: 'Grey Rattle',
                    lots: [{ id: 'lot-grey', remaining: 10, unitCost: 1.5, receivedAt: new Date(), expiresAt: null }],
                },
            },
        ];

        mockPrisma.hamperVariantMapping.findMany.mockResolvedValue(variantMappingsData);

        mockPrisma.$transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => {
            const mockTx = {
                sale: {
                    create: vi.fn().mockResolvedValue({
                        id: 'sale-1',
                        etsyOrderId: '12347',
                        grossRevenue: 30,
                        totalCost: 5,
                        margin: 20,
                        netRevenue: 25,
                        etsyFees: 5,
                        packagingOverhead: 0,
                    }),
                },
                inventoryLot: {
                    updateMany: vi.fn().mockImplementation((args) => {
                        inventoryLotUpdateCalls.push(args);
                        return Promise.resolve({ count: 1 });
                    }),
                },
                componentCategory: {
                    findUnique: vi.fn().mockResolvedValue({
                        id: 'cat-rattle',
                        name: 'Rattle',
                        products: [
                            {
                                id: 'prod-blue',
                                name: 'Blue Rattle',
                                lots: [{ id: 'lot-blue', remaining: 10, unitCost: 2.0, receivedAt: new Date(), expiresAt: null }],
                            },
                            {
                                id: 'prod-grey',
                                name: 'Grey Rattle',
                                lots: [{ id: 'lot-grey', remaining: 10, unitCost: 1.5, receivedAt: new Date(), expiresAt: null }],
                            },
                        ],
                    }),
                },
                hamperVariantMapping: {
                    findMany: vi.fn().mockResolvedValue(variantMappingsData),
                },
            };
            return callback(mockTx);
        });

        mockEtsyClient.getReceipts.mockResolvedValue({
            receipts: [
                {
                    receipt_id: 12347,
                    name: 'Test Buyer',
                    is_paid: true,
                    is_shipped: false,
                    create_timestamp: Math.floor(Date.now() / 1000),
                    grandtotal: { amount: 3000, divisor: 100 },
                    subtotal: { amount: 2500, divisor: 100 },
                    total_shipping_cost: { amount: 500, divisor: 100 },
                    transactions: [
                        {
                            transaction_id: 3,
                            listing_id: 200,
                            title: 'Baby Hamper - Boy',
                            quantity: 1,
                            price: { amount: 2500, divisor: 100 },
                            sku: 'BOY-SKU',
                            product_id: 888,
                            variations: [{ property_id: 1, value: 'Boy' }],
                        },
                    ],
                },
            ],
        });

        mockPrisma.sale.findFirst.mockResolvedValue(null);
        mockPrisma.hamper.findFirst.mockResolvedValue({
            id: 'hamper-baby',
            name: 'Baby Hamper',
            etsyListingId: '200',
            hasVariants: true,
            requirements: [
                {
                    id: 'req-rattle',
                    categoryId: 'cat-rattle',
                    quantity: 1,
                    isOptional: false,
                    category: { id: 'cat-rattle', name: 'Rattle', pickRule: 'FIFO' },
                },
            ],
            variants: [
                { id: 'var-boy', name: 'Boy', etsySku: 'BOY-SKU', etsyProductId: '888' },
            ],
        });
        mockPrisma.hamperVariant.findFirst.mockResolvedValue({
            id: 'var-boy',
            hamperId: 'hamper-baby',
            name: 'Boy',
            etsySku: 'BOY-SKU',
            etsyProductId: '888',
        });
        mockPrisma.etsyFeeConfig.findFirst.mockResolvedValue({
            id: 'fee-1',
            transactionFee: 0.065,
            regulatoryFee: 0.003,
            paymentFeePercent: 0.04,
            paymentFeeFixed: 0.2,
            vatRate: 0.2,
            listingFee: 0.15,
        });
        mockPrisma.packagingOverhead.findMany.mockResolvedValue([]);

        const result = await importOrder(12347, 3.5);

        expect(result.success).toBe(true);
        expect(inventoryLotUpdateCalls).toHaveLength(1);
        // Should decrement from priority 1 (Blue Rattle), not priority 2 (Grey Rattle)
        expect(inventoryLotUpdateCalls[0]).toEqual({
            where: { id: 'lot-blue', productId: 'prod-blue', remaining: { gte: 1 }, product: { categoryId: 'cat-rattle', isActive: true } },
            data: { remaining: { decrement: 1 } },
        });
    });

    it('does not fall back to SKU when Etsy has duplicate SKUs for the listing', async () => {
        mockPrisma.$transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => {
            const mockTx = {
                $executeRaw: vi.fn().mockResolvedValue(1),
                sale: {
                    create: vi.fn().mockResolvedValue({
                        id: 'sale-6001',
                        etsyOrderId: '6001',
                        grossRevenue: 30,
                        totalCost: 0,
                        margin: 30,
                        netRevenue: 30,
                        etsyFees: 0,
                        packagingOverhead: 0,
                        lines: [
                            {
                                hamperId: 'hamper-baby',
                                variantId: null,
                                quantity: 1,
                                unitPrice: 30,
                                lineCost: 0,
                                consumptions: [],
                            },
                        ],
                    }),
                },
            };
            return callback(mockTx);
        });

        mockEtsyClient.getReceipts.mockResolvedValue({
            receipts: [
                {
                    receipt_id: 6001,
                    name: 'Test Buyer',
                    is_paid: true,
                    is_shipped: false,
                    create_timestamp: Math.floor(Date.now() / 1000),
                    grandtotal: { amount: 3000, divisor: 100 },
                    subtotal: { amount: 3000, divisor: 100 },
                    total_shipping_cost: { amount: 0, divisor: 100 },
                    transactions: [
                        {
                            transaction_id: 6001,
                            listing_id: 200,
                            title: 'Baby Hamper',
                            quantity: 1,
                            price: { amount: 3000, divisor: 100 },
                            sku: 'DUP-SKU',
                            product_id: 999,
                            variations: [],
                        },
                    ],
                },
            ],
        });
        mockEtsyClient.getListingInventory.mockResolvedValue({
            listing_id: 200,
            products: [
                { product_id: 999, sku: 'DUP-SKU', is_deleted: false, property_values: [], offerings: [] },
                { product_id: 888, sku: 'DUP-SKU', is_deleted: false, property_values: [], offerings: [] },
            ],
            price_on_property: [],
            quantity_on_property: [],
            sku_on_property: [],
        });

        mockPrisma.sale.findFirst.mockResolvedValue(null);
        mockPrisma.hamper.findFirst.mockResolvedValue({
            id: 'hamper-baby',
            name: 'Baby Hamper',
            etsyListingId: '200',
            hasVariants: true,
            requirements: [
                {
                    id: 'req-rattle',
                    categoryId: 'cat-rattle',
                    quantity: 1,
                    isOptional: false,
                    category: { id: 'cat-rattle', name: 'Rattle', pickRule: 'FIFO' },
                },
            ],
            variants: [
                { id: 'var-mustard', name: 'Mustard', etsySku: 'DUP-SKU', etsyProductId: '888' },
            ],
        });
        mockPrisma.hamperVariant.findFirst.mockImplementation(({ where }: any) => {
            if (where?.etsyProductId === '999') return Promise.resolve(null);
            if (where?.etsySku === 'DUP-SKU') {
                return Promise.resolve({
                    id: 'var-mustard',
                    hamperId: 'hamper-baby',
                    name: 'Mustard',
                    etsySku: 'DUP-SKU',
                    etsyProductId: '888',
                    sellingPrice: 30,
                });
            }
            return Promise.resolve(null);
        });
        mockPrisma.etsyFeeConfig.findFirst.mockResolvedValue({
            id: 'fee-1',
            transactionFee: 0,
            regulatoryFee: 0,
            paymentFeePercent: 0,
            paymentFeeFixed: 0,
            vatRate: 0,
            listingFee: 0,
        });
        mockPrisma.packagingOverhead.findMany.mockResolvedValue([]);

        const result = await importOrder(6001, 0, true);

        expect(result.success).toBe(true);
        expect(result.warnings?.[0]).toContain('not mapped to variant');
        expect(mockPrisma.hamperVariant.findFirst).not.toHaveBeenCalledWith({
            where: { hamperId: 'hamper-baby', etsySku: 'DUP-SKU' },
        });
    });

    it('falls through to priority 2 when priority 1 is depleted', async () => {
        const inventoryLotUpdateCalls: Array<{ where: { id: string }; data: { remaining: { decrement: number } } }> = [];

        // Mock for pre-check phase (uses global prisma)
        const variantMappingsData = [
            {
                variantId: 'var-boy',
                categoryId: 'cat-rattle',
                productId: 'prod-blue',
                priority: 1,
                category: { id: 'cat-rattle', name: 'Rattle' },
                product: {
                    isActive: true, categoryId: 'cat-rattle',
                    id: 'prod-blue',
                    name: 'Blue Rattle',
                    lots: [{ id: 'lot-blue', remaining: 1, unitCost: 2.0, receivedAt: new Date(), expiresAt: null }],
                },
            },
            {
                variantId: 'var-boy',
                categoryId: 'cat-rattle',
                productId: 'prod-grey',
                priority: 2,
                category: { id: 'cat-rattle', name: 'Rattle' },
                product: {
                    isActive: true, categoryId: 'cat-rattle',
                    id: 'prod-grey',
                    name: 'Grey Rattle',
                    lots: [{ id: 'lot-grey', remaining: 10, unitCost: 1.5, receivedAt: new Date(), expiresAt: null }],
                },
            },
        ];

        mockPrisma.hamperVariantMapping.findMany.mockResolvedValue(variantMappingsData);

        mockPrisma.$transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => {
            const mockTx = {
                sale: {
                    create: vi.fn().mockResolvedValue({
                        id: 'sale-1',
                        etsyOrderId: '12348',
                        grossRevenue: 60,
                        totalCost: 10,
                        margin: 40,
                        netRevenue: 50,
                        etsyFees: 10,
                        packagingOverhead: 0,
                    }),
                },
                inventoryLot: {
                    updateMany: vi.fn().mockImplementation((args) => {
                        inventoryLotUpdateCalls.push(args);
                        return Promise.resolve({ count: 1 });
                    }),
                },
                componentCategory: {
                    findUnique: vi.fn().mockResolvedValue({
                        id: 'cat-rattle',
                        name: 'Rattle',
                        products: [
                            {
                                id: 'prod-blue',
                                name: 'Blue Rattle',
                                lots: [{ id: 'lot-blue', remaining: 1, unitCost: 2.0, receivedAt: new Date(), expiresAt: null }],
                            },
                            {
                                id: 'prod-grey',
                                name: 'Grey Rattle',
                                lots: [{ id: 'lot-grey', remaining: 10, unitCost: 1.5, receivedAt: new Date(), expiresAt: null }],
                            },
                        ],
                    }),
                },
                hamperVariantMapping: {
                    findMany: vi.fn().mockResolvedValue(variantMappingsData),
                },
            };
            return callback(mockTx);
        });

        mockEtsyClient.getReceipts.mockResolvedValue({
            receipts: [
                {
                    receipt_id: 12348,
                    name: 'Test Buyer',
                    is_paid: true,
                    is_shipped: false,
                    create_timestamp: Math.floor(Date.now() / 1000),
                    grandtotal: { amount: 6000, divisor: 100 },
                    subtotal: { amount: 5000, divisor: 100 },
                    total_shipping_cost: { amount: 1000, divisor: 100 },
                    transactions: [
                        {
                            transaction_id: 4,
                            listing_id: 200,
                            title: 'Baby Hamper - Boy',
                            quantity: 3, // Needs 3, priority 1 has only 1
                            price: { amount: 2000, divisor: 100 },
                            sku: 'BOY-SKU',
                            product_id: 888,
                            variations: [{ property_id: 1, value: 'Boy' }],
                        },
                    ],
                },
            ],
        });

        mockPrisma.sale.findFirst.mockResolvedValue(null);
        mockPrisma.hamper.findFirst.mockResolvedValue({
            id: 'hamper-baby',
            name: 'Baby Hamper',
            etsyListingId: '200',
            hasVariants: true,
            requirements: [
                {
                    id: 'req-rattle',
                    categoryId: 'cat-rattle',
                    quantity: 1,
                    isOptional: false,
                    category: { id: 'cat-rattle', name: 'Rattle', pickRule: 'FIFO' },
                },
            ],
            variants: [
                { id: 'var-boy', name: 'Boy', etsySku: 'BOY-SKU', etsyProductId: '888' },
            ],
        });
        mockPrisma.hamperVariant.findFirst.mockResolvedValue({
            id: 'var-boy',
            hamperId: 'hamper-baby',
            name: 'Boy',
            etsySku: 'BOY-SKU',
            etsyProductId: '888',
        });
        mockPrisma.etsyFeeConfig.findFirst.mockResolvedValue({
            id: 'fee-1',
            transactionFee: 0.065,
            regulatoryFee: 0.003,
            paymentFeePercent: 0.04,
            paymentFeeFixed: 0.2,
            vatRate: 0.2,
            listingFee: 0.15,
        });
        mockPrisma.packagingOverhead.findMany.mockResolvedValue([]);

        const result = await importOrder(12348, 5.0);

        expect(result.success).toBe(true);
        expect(inventoryLotUpdateCalls).toHaveLength(2);
        // First: all from priority 1 (Blue Rattle - only 1 available)
        expect(inventoryLotUpdateCalls[0]).toEqual({
            where: { id: 'lot-blue', productId: 'prod-blue', remaining: { gte: 1 }, product: { categoryId: 'cat-rattle', isActive: true } },
            data: { remaining: { decrement: 1 } },
        });
        // Second: remainder from priority 2 (Grey Rattle - need 2 more)
        expect(inventoryLotUpdateCalls[1]).toEqual({
            where: { id: 'lot-grey', productId: 'prod-grey', remaining: { gte: 2 }, product: { categoryId: 'cat-rattle', isActive: true } },
            data: { remaining: { decrement: 2 } },
        });
    });

    it('returns verbose shortages across multiple categories', async () => {
        mockEtsyClient.getReceipts.mockResolvedValue({
            receipts: [
                {
                    receipt_id: 5001,
                    name: 'Test Buyer',
                    is_paid: true,
                    is_shipped: false,
                    create_timestamp: Math.floor(Date.now() / 1000),
                    grandtotal: { amount: 3000, divisor: 100 },
                    subtotal: { amount: 2500, divisor: 100 },
                    total_shipping_cost: { amount: 500, divisor: 100 },
                    transactions: [
                        {
                            transaction_id: 1,
                            listing_id: 100,
                            title: 'Test Hamper',
                            quantity: 1,
                            price: { amount: 2500, divisor: 100 },
                            sku: null,
                            product_id: null,
                            variations: [],
                        },
                    ],
                },
            ],
        });

        mockPrisma.sale.findFirst.mockResolvedValue(null);
        mockPrisma.hamper.findFirst.mockResolvedValue({
            id: 'hamper-1',
            name: 'Test Hamper',
            etsyListingId: '100',
            hasVariants: false,
            requirements: [
                {
                    id: 'req-a',
                    categoryId: 'cat-a',
                    quantity: 2,
                    isOptional: false,
                    category: { id: 'cat-a', name: 'Category A', pickRule: 'FIFO' },
                },
                {
                    id: 'req-b',
                    categoryId: 'cat-b',
                    quantity: 1,
                    isOptional: false,
                    category: { id: 'cat-b', name: 'Category B', pickRule: 'FIFO' },
                },
            ],
            variants: [],
        });
        mockPrisma.etsyFeeConfig.findFirst.mockResolvedValue({
            id: 'fee-1',
            transactionFee: 0.065,
            regulatoryFee: 0.003,
            paymentFeePercent: 0.04,
            paymentFeeFixed: 0.2,
            vatRate: 0.2,
            listingFee: 0.15,
        });
        mockPrisma.packagingOverhead.findMany.mockResolvedValue([]);

        mockPrisma.componentCategory.findUnique.mockImplementation(({ where }: any) => {
            if (where?.id === 'cat-a') {
                return Promise.resolve({
                    id: 'cat-a',
                    name: 'Category A',
                    products: [
                        {
                            id: 'prod-a',
                            name: 'Product A',
                            lots: [
                                { id: 'lot-a', remaining: 1, unitCost: 1.0, receivedAt: new Date(), expiresAt: null },
                            ],
                        },
                    ],
                });
            }
            if (where?.id === 'cat-b') {
                return Promise.resolve({
                    id: 'cat-b',
                    name: 'Category B',
                    products: [
                        {
                            id: 'prod-b',
                            name: 'Product B',
                            lots: [],
                        },
                    ],
                });
            }
            return Promise.resolve(null);
        });

        let thrown: any;
        try {
            await importOrder(5001, 3.5);
        } catch (err) {
            thrown = err;
        }

        expect(thrown).toBeTruthy();
        expect(thrown.status).toBe(400);
        expect(thrown.body.code).toBe('insufficient_stock');
        expect(thrown.body.shortages).toHaveLength(2);

        const shortages = thrown.body.shortages as any[];
        const shortageA = shortages.find((s) => s.key === 'cat-a-all');
        const shortageB = shortages.find((s) => s.key === 'cat-b-all');

        expect(shortageA).toMatchObject({
            categoryId: 'cat-a',
            categoryName: 'Category A',
            need: 2,
            have: 1,
            missing: 1,
            productName: 'Product A',
        });
        expect(shortageB).toMatchObject({
            categoryId: 'cat-b',
            categoryName: 'Category B',
            need: 1,
            have: 0,
            missing: 1,
        });
        expect(String(thrown.body.message)).toContain('Category A');
        expect(String(thrown.body.message)).toContain('need 2, have 1');
        expect(String(thrown.body.message)).toContain('Category B');
    });

    it('imports successfully using substitutions across multiple categories', async () => {
        const inventoryLotUpdateCalls: Array<{ where: { id: string }; data: { remaining: { decrement: number } } }> = [];

        mockPrisma.$transaction.mockImplementation(async (callback: (tx: any) => Promise<unknown>) => {
            const mockTx = {
                sale: {
                    create: vi.fn().mockResolvedValue({
                        id: 'sale-5002',
                        etsyOrderId: '5002',
                        grossRevenue: 30,
                        totalCost: 5,
                        margin: 20,
                        netRevenue: 25,
                        etsyFees: 5,
                        packagingOverhead: 0,
                    }),
                },
                inventoryLot: {
                    findMany: mockPrisma.inventoryLot.findMany,
                    updateMany: vi.fn().mockImplementation((args: any) => {
                        inventoryLotUpdateCalls.push(args);
                        return Promise.resolve({ count: 1 });
                    }),
                },
            };
            return callback(mockTx);
        });

        mockEtsyClient.getReceipts.mockResolvedValue({
            receipts: [
                {
                    receipt_id: 5002,
                    name: 'Test Buyer',
                    is_paid: true,
                    is_shipped: false,
                    create_timestamp: Math.floor(Date.now() / 1000),
                    grandtotal: { amount: 3000, divisor: 100 },
                    subtotal: { amount: 2500, divisor: 100 },
                    total_shipping_cost: { amount: 500, divisor: 100 },
                    transactions: [
                        {
                            transaction_id: 1,
                            listing_id: 100,
                            title: 'Test Hamper',
                            quantity: 1,
                            price: { amount: 2500, divisor: 100 },
                            sku: null,
                            product_id: null,
                            variations: [],
                        },
                    ],
                },
            ],
        });

        mockPrisma.sale.findFirst.mockResolvedValue(null);
        mockPrisma.hamper.findFirst.mockResolvedValue({
            id: 'hamper-1',
            name: 'Test Hamper',
            etsyListingId: '100',
            hasVariants: false,
            requirements: [
                {
                    id: 'req-a',
                    categoryId: 'cat-a',
                    quantity: 2,
                    isOptional: false,
                    category: { id: 'cat-a', name: 'Category A', pickRule: 'FIFO' },
                },
                {
                    id: 'req-b',
                    categoryId: 'cat-b',
                    quantity: 1,
                    isOptional: false,
                    category: { id: 'cat-b', name: 'Category B', pickRule: 'FIFO' },
                },
            ],
            variants: [],
        });
        mockPrisma.etsyFeeConfig.findFirst.mockResolvedValue({
            id: 'fee-1',
            transactionFee: 0.065,
            regulatoryFee: 0.003,
            paymentFeePercent: 0.04,
            paymentFeeFixed: 0.2,
            vatRate: 0.2,
            listingFee: 0.15,
        });
        mockPrisma.packagingOverhead.findMany.mockResolvedValue([]);

        mockPrisma.inventoryLot.findMany.mockResolvedValue([
            {
                id: 'lot-a1',
                remaining: 10,
                unitCost: 1.25,
                product: { id: 'prod-a', name: 'Product A', categoryId: 'cat-a', isActive: true },
            },
            {
                id: 'lot-b1',
                remaining: 10,
                unitCost: 0.5,
                product: { id: 'prod-b', name: 'Product B', categoryId: 'cat-b', isActive: true },
            },
        ] as any);

        const result = await importOrder(5002, 3.5, false, {
            'cat-a-all': [{ lotId: 'lot-a1', quantity: 2 }],
            'cat-b-all': [{ lotId: 'lot-b1', quantity: 1 }],
        });

        expect(result.success).toBe(true);
        expect(inventoryLotUpdateCalls).toHaveLength(2);
        expect(inventoryLotUpdateCalls).toEqual([
            { where: { id: 'lot-a1', productId: 'prod-a', remaining: { gte: 2 }, product: { categoryId: 'cat-a', isActive: true } }, data: { remaining: { decrement: 2 } } },
            { where: { id: 'lot-b1', productId: 'prod-b', remaining: { gte: 1 }, product: { categoryId: 'cat-b', isActive: true } }, data: { remaining: { decrement: 1 } } },
        ]);
    });

    it('rejects substitutions that do not cover the required quantity', async () => {
        mockEtsyClient.getReceipts.mockResolvedValue({
            receipts: [
                {
                    receipt_id: 5003,
                    name: 'Test Buyer',
                    is_paid: true,
                    is_shipped: false,
                    create_timestamp: Math.floor(Date.now() / 1000),
                    grandtotal: { amount: 3000, divisor: 100 },
                    subtotal: { amount: 2500, divisor: 100 },
                    total_shipping_cost: { amount: 500, divisor: 100 },
                    transactions: [
                        {
                            transaction_id: 1,
                            listing_id: 100,
                            title: 'Test Hamper',
                            quantity: 1,
                            price: { amount: 2500, divisor: 100 },
                            sku: null,
                            product_id: null,
                            variations: [],
                        },
                    ],
                },
            ],
        });

        mockPrisma.sale.findFirst.mockResolvedValue(null);
        mockPrisma.hamper.findFirst.mockResolvedValue({
            id: 'hamper-1',
            name: 'Test Hamper',
            etsyListingId: '100',
            hasVariants: false,
            requirements: [
                {
                    id: 'req-a',
                    categoryId: 'cat-a',
                    quantity: 2,
                    isOptional: false,
                    category: { id: 'cat-a', name: 'Category A', pickRule: 'FIFO' },
                },
            ],
            variants: [],
        });
        mockPrisma.etsyFeeConfig.findFirst.mockResolvedValue({
            id: 'fee-1',
            transactionFee: 0.065,
            regulatoryFee: 0.003,
            paymentFeePercent: 0.04,
            paymentFeeFixed: 0.2,
            vatRate: 0.2,
            listingFee: 0.15,
        });
        mockPrisma.packagingOverhead.findMany.mockResolvedValue([]);

        mockPrisma.inventoryLot.findMany.mockResolvedValue([
            {
                id: 'lot-a1',
                remaining: 10,
                unitCost: 1.25,
                product: { id: 'prod-a', name: 'Product A', categoryId: 'cat-a', isActive: true },
            },
        ] as any);

        await expect(
            importOrder(5003, 3.5, false, {
                'cat-a-all': [{ lotId: 'lot-a1', quantity: 1 }], // Need 2
            })
        ).rejects.toMatchObject({
            status: 400,
            body: { code: 'invalid_substitution', error: 'Invalid substitution' },
        });
    });

    it('splits substituted quantity across multiple lots in the same category', async () => {
        const inventoryLotUpdateCalls: Array<{ where: { id: string }; data: { remaining: { decrement: number } } }> = [];

        mockPrisma.$transaction.mockImplementation(async (callback: (tx: any) => Promise<unknown>) => {
            const mockTx = {
                sale: {
                    create: vi.fn().mockResolvedValue({
                        id: 'sale-5004',
                        etsyOrderId: '5004',
                        grossRevenue: 30,
                        totalCost: 5,
                        margin: 20,
                        netRevenue: 25,
                        etsyFees: 5,
                        packagingOverhead: 0,
                    }),
                },
                inventoryLot: {
                    findMany: mockPrisma.inventoryLot.findMany,
                    updateMany: vi.fn().mockImplementation((args: any) => {
                        inventoryLotUpdateCalls.push(args);
                        return Promise.resolve({ count: 1 });
                    }),
                },
            };
            return callback(mockTx);
        });

        mockEtsyClient.getReceipts.mockResolvedValue({
            receipts: [
                {
                    receipt_id: 5004,
                    name: 'Test Buyer',
                    is_paid: true,
                    is_shipped: false,
                    create_timestamp: Math.floor(Date.now() / 1000),
                    grandtotal: { amount: 3000, divisor: 100 },
                    subtotal: { amount: 2500, divisor: 100 },
                    total_shipping_cost: { amount: 500, divisor: 100 },
                    transactions: [
                        {
                            transaction_id: 1,
                            listing_id: 100,
                            title: 'Test Hamper',
                            quantity: 1,
                            price: { amount: 2500, divisor: 100 },
                            sku: null,
                            product_id: null,
                            variations: [],
                        },
                    ],
                },
            ],
        });

        mockPrisma.sale.findFirst.mockResolvedValue(null);
        mockPrisma.hamper.findFirst.mockResolvedValue({
            id: 'hamper-1',
            name: 'Test Hamper',
            etsyListingId: '100',
            hasVariants: false,
            requirements: [
                {
                    id: 'req-a',
                    categoryId: 'cat-a',
                    quantity: 2,
                    isOptional: false,
                    category: { id: 'cat-a', name: 'Category A', pickRule: 'FIFO' },
                },
            ],
            variants: [],
        });
        mockPrisma.etsyFeeConfig.findFirst.mockResolvedValue({
            id: 'fee-1',
            transactionFee: 0.065,
            regulatoryFee: 0.003,
            paymentFeePercent: 0.04,
            paymentFeeFixed: 0.2,
            vatRate: 0.2,
            listingFee: 0.15,
        });
        mockPrisma.packagingOverhead.findMany.mockResolvedValue([]);

        mockPrisma.inventoryLot.findMany.mockResolvedValue([
            {
                id: 'lot-a1',
                remaining: 10,
                unitCost: 1.25,
                product: { id: 'prod-a', name: 'Product A', categoryId: 'cat-a', isActive: true },
            },
            {
                id: 'lot-a2',
                remaining: 10,
                unitCost: 1.5,
                product: { id: 'prod-a', name: 'Product A', categoryId: 'cat-a', isActive: true },
            },
        ] as any);

        const result = await importOrder(5004, 3.5, false, {
            'cat-a-all': [
                { lotId: 'lot-a1', quantity: 1 },
                { lotId: 'lot-a2', quantity: 1 },
            ],
        });

        expect(result.success).toBe(true);
        expect(inventoryLotUpdateCalls).toHaveLength(2);
        expect(inventoryLotUpdateCalls).toEqual([
            { where: { id: 'lot-a1', productId: 'prod-a', remaining: { gte: 1 }, product: { categoryId: 'cat-a', isActive: true } }, data: { remaining: { decrement: 1 } } },
            { where: { id: 'lot-a2', productId: 'prod-a', remaining: { gte: 1 }, product: { categoryId: 'cat-a', isActive: true } }, data: { remaining: { decrement: 1 } } },
        ]);
    });

    it('rejects substitutions when a selected lot is in the wrong category', async () => {
        mockEtsyClient.getReceipts.mockResolvedValue({
            receipts: [
                {
                    receipt_id: 5005,
                    name: 'Test Buyer',
                    is_paid: true,
                    is_shipped: false,
                    create_timestamp: Math.floor(Date.now() / 1000),
                    grandtotal: { amount: 3000, divisor: 100 },
                    subtotal: { amount: 2500, divisor: 100 },
                    total_shipping_cost: { amount: 500, divisor: 100 },
                    transactions: [
                        {
                            transaction_id: 1,
                            listing_id: 100,
                            title: 'Test Hamper',
                            quantity: 1,
                            price: { amount: 2500, divisor: 100 },
                            sku: null,
                            product_id: null,
                            variations: [],
                        },
                    ],
                },
            ],
        });

        mockPrisma.sale.findFirst.mockResolvedValue(null);
        mockPrisma.hamper.findFirst.mockResolvedValue({
            id: 'hamper-1',
            name: 'Test Hamper',
            etsyListingId: '100',
            hasVariants: false,
            requirements: [
                {
                    id: 'req-a',
                    categoryId: 'cat-a',
                    quantity: 1,
                    isOptional: false,
                    category: { id: 'cat-a', name: 'Category A', pickRule: 'FIFO' },
                },
            ],
            variants: [],
        });
        mockPrisma.etsyFeeConfig.findFirst.mockResolvedValue({
            id: 'fee-1',
            transactionFee: 0.065,
            regulatoryFee: 0.003,
            paymentFeePercent: 0.04,
            paymentFeeFixed: 0.2,
            vatRate: 0.2,
            listingFee: 0.15,
        });
        mockPrisma.packagingOverhead.findMany.mockResolvedValue([]);

        mockPrisma.inventoryLot.findMany.mockResolvedValue([
            {
                id: 'lot-wrong',
                remaining: 10,
                product: { id: 'prod-b', name: 'Product B', categoryId: 'cat-b', isActive: true }, // Wrong category
            },
        ] as any);

        await expect(
            importOrder(5005, 3.5, false, {
                'cat-a-all': [{ lotId: 'lot-wrong', quantity: 1 }],
            })
        ).rejects.toMatchObject({
            status: 400,
            body: { code: 'invalid_substitution', error: 'Invalid substitution' },
        });
    });
});
