const prisma = require('../../config/prisma');
const goldRateService = require('../gold-rate/gold-rate.service');

/**
 * GST & Sales Summary for a date range
 */
const getGSTSummary = async (shop_id, startDate, endDate) => {
    const store = shop_id
        ? await prisma.store.findFirst({ where: { OR: [{ id: shop_id }, { shop_id }] } })
        : null;
    const resolvedStoreId = store ? store.id : shop_id;

    const where = {
        ...(resolvedStoreId ? { storeId: resolvedStoreId } : {}),
        status: { in: ['completed', 'COMPLETED', 'PARTIALLY_REFUNDED', 'partially_returned', 'returned'] }
    };

    const returnWhere = {
        ...(resolvedStoreId ? { processedStoreId: resolvedStoreId } : {}),
        status: { not: 'CANCELLED' }
    };

    if (startDate || endDate) {
        where.createdAt = {};
        returnWhere.createdAt = {};
        if (startDate) {
            where.createdAt.gte = new Date(startDate);
            returnWhere.createdAt.gte = new Date(startDate);
        }
        if (endDate) {
            const end = new Date(endDate);
            end.setHours(23, 59, 59, 999);
            where.createdAt.lte = end;
            returnWhere.createdAt.lte = end;
        }
    }

    const [summary, returnSummary] = await Promise.all([
        prisma.pOSOrder.aggregate({
            where,
            _sum: {
                grandTotal: true,
                subTotal: true,
                taxTotal: true
            },
            _count: { id: true }
        }),
        prisma.salesReturn.aggregate({
            where: returnWhere,
            _sum: {
                totalCreditAmount: true,
                taxAdjustmentAmount: true,
                cgstAdjustment: true,
                sgstAdjustment: true,
                igstAdjustment: true
            },
            _count: { id: true }
        })
    ]);

    const grossSales = summary._sum.grandTotal ? Number(summary._sum.grandTotal) : 0;
    const grossTaxable = summary._sum.subTotal ? Number(summary._sum.subTotal) : 0;
    const grossGST = summary._sum.taxTotal ? Number(summary._sum.taxTotal) : 0;

    const returnTotal = returnSummary._sum.totalCreditAmount ? Number(returnSummary._sum.totalCreditAmount) : 0;
    const returnTax = returnSummary._sum.taxAdjustmentAmount ? Number(returnSummary._sum.taxAdjustmentAmount) : 0;
    const returnTaxable = Math.max(0, returnTotal - returnTax);

    const totalSales = Number(Math.max(0, grossSales - returnTotal).toFixed(2));
    const totalTaxableAmount = Number(Math.max(0, grossTaxable - returnTaxable).toFixed(2));
    const totalGST = Number(Math.max(0, grossGST - returnTax).toFixed(2));

    const cgst = Number((totalGST / 2).toFixed(2));
    const sgst = Number((totalGST - cgst).toFixed(2));

    return {
        totalSales,
        totalTaxableAmount,
        totalGST,
        cgst,
        sgst,
        igst: 0,
        orderCount: summary._count.id,
        grossSales,
        returnCreditTotal: returnTotal,
        returnTaxAdjustment: returnTax,
        returnCount: returnSummary._count.id
    };
};

/**
 * Stock Valuation (Dead Stock) based on live rates
 */
const getStockValuation = async (shop_id) => {
    // 1. Fetch active physical stock by metal and purity
    // In Prisma, we join Product with ProductMetal to group
    const products = await prisma.product.findMany({
        where: {
            shopId: shop_id,
            status: 'ACTIVE',
            stock: { gt: 0 }
            // Note: isPhysical field does not exist on Prisma schema currently, filtering by status ACTIVE
        },
        include: { metalDetails: true }
    });

    // Aggregate in memory
    const stockMap = {};
    for (const product of products) {
        if (product.metalDetails) {
            const key = `${product.metalDetails.metalType}_${product.metalDetails.purity}`;
            if (!stockMap[key]) {
                stockMap[key] = {
                    metalType: product.metalDetails.metalType,
                    purity: product.metalDetails.purity,
                    totalWeight: 0,
                    itemCount: 0
                };
            }
            // Product stock * metal net weight per product
            const qty = product.stock || 1;
            stockMap[key].totalWeight += Number(product.metalDetails.netWeight) * qty;
            stockMap[key].itemCount += qty;
        }
    }

    const stockAggregation = Object.values(stockMap);

    // 2. Fetch live rates
    let liveRates = [];
    try {
        liveRates = await goldRateService.getLatestRates(shop_id);
    } catch (e) {
        console.warn('Could not fetch live rates for valuation');
    }

    // 3. Map rates to stock
    let totalValuation = 0;
    const breakdown = stockAggregation.map(item => {
        const metal = item.metalType;
        const purity = item.purity;
        
        // Find matching rate
        const rateObj = liveRates.find(r => r.metal === metal && r.purity === purity);
        const currentRatePerGram = rateObj ? Number(rateObj.ratePerGram) : 0;
        
        const value = item.totalWeight * currentRatePerGram;
        totalValuation += value;

        return {
            metalType: metal,
            purity: purity,
            totalWeight: item.totalWeight,
            itemCount: item.itemCount,
            currentRatePerGram,
            valuation: value
        };
    });

    return {
        totalValuation,
        breakdown
    };
};

/**
 * Customer Dues (Udhar)
 */
const getCustomerDues = async (shop_id) => {
    // Return all customers with outstanding balance > 0
    // Prisma Decimal requires filtering like this
    const dues = await prisma.user.findMany({
        where: {
            outstandingBalance: { gt: 0 }
        },
        select: {
            name: true,
            phone: true,
            email: true,
            outstandingBalance: true,
            lastPaymentDate: true
        },
        orderBy: { outstandingBalance: 'desc' }
    });

    return dues;
};

module.exports = {
    getGSTSummary,
    getStockValuation,
    getCustomerDues
};
