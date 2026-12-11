const prisma = require('../../config/prisma');
const { Prisma } = require('@prisma/client');
const Decimal = Prisma.Decimal;
const ApiError = require('../../utils/ApiError');
const authService = require('../auth/auth.service');
const inventoryService = require('../product/inventory.service');
const ledgerService = require('../accounting/customer-ledger.service');
const loyaltyService = require('../user/loyalty.service');
const {
    generateReturnNumber,
    generateCreditMemoNumber,
    generateRepairVoucherNumber
} = require('../../utils/invoiceNumberGenerator');
const {
    getDaysSincePurchaseIST,
    resolveOrderItemSnapshot,
    calculateReturnItemValuation,
    aggregateReturnCreditMemoSpec,
    round2,
    round3,
    round4
} = require('./salesReturn.valuation');

const MANAGEMENT_PHONE = process.env.MANAGEMENT_RETURN_OTP_PHONE || process.env.MANAGEMENT_SCHEME_OTP_PHONE || '7887973088';

const DEFAULT_POLICY = {
    returnWindowDays: 7,
    makingChargeRefundPolicy: 'FULL',
    makingRefundPercent: 100,
    allowCrossBranchReturn: true,
    allowOnlineToStoreReturn: true,
    allowReturnMemoOnGold: true,
    allowReturnMemoOnDiamond: true,
    creditMemoValidityDays: 365
};

const resolveStore = async (tx, shopOrUuid) => {
    if (!shopOrUuid) return null;
    return await tx.store.findFirst({
        where: {
            OR: [
                { id: shopOrUuid },
                { shop_id: shopOrUuid }
            ]
        }
    });
};

const getPolicy = async (shopOrUuid = null, tx = prisma) => {
    const store = shopOrUuid ? await resolveStore(tx, shopOrUuid) : null;
    const storePolicy = store
        ? await tx.returnPolicyConfig.findUnique({ where: { storeId: store.id } })
        : null;
    const globalPolicy = await tx.returnPolicyConfig.findFirst({ where: { storeId: null } });
    const active = storePolicy || globalPolicy;
    if (!active) return { ...DEFAULT_POLICY, storeId: store?.id || null };
    return {
        ...DEFAULT_POLICY,
        ...active,
        makingRefundPercent: Number(active.makingRefundPercent ?? 100)
    };
};

const updatePolicy = async (shopOrUuid, data, userId) => {
    const store = shopOrUuid ? await resolveStore(prisma, shopOrUuid) : null;
    const storeId = store ? store.id : null;

    const payload = {
        returnWindowDays: data.returnWindowDays !== undefined ? Number(data.returnWindowDays) : 7,
        makingChargeRefundPolicy: data.makingChargeRefundPolicy || 'FULL',
        makingRefundPercent: data.makingRefundPercent !== undefined ? Number(data.makingRefundPercent) : 100,
        allowCrossBranchReturn: data.allowCrossBranchReturn !== undefined ? Boolean(data.allowCrossBranchReturn) : true,
        allowOnlineToStoreReturn: data.allowOnlineToStoreReturn !== undefined ? Boolean(data.allowOnlineToStoreReturn) : true,
        allowReturnMemoOnGold: data.allowReturnMemoOnGold !== undefined ? Boolean(data.allowReturnMemoOnGold) : true,
        allowReturnMemoOnDiamond: data.allowReturnMemoOnDiamond !== undefined ? Boolean(data.allowReturnMemoOnDiamond) : true,
        creditMemoValidityDays: data.creditMemoValidityDays !== undefined ? Number(data.creditMemoValidityDays) : 365,
        updatedById: userId
    };

    if (storeId) {
        return await prisma.returnPolicyConfig.upsert({
            where: { storeId },
            create: { storeId, ...payload },
            update: payload
        });
    }

    const existingGlobal = await prisma.returnPolicyConfig.findFirst({ where: { storeId: null } });
    if (existingGlobal) {
        return await prisma.returnPolicyConfig.update({
            where: { id: existingGlobal.id },
            data: payload
        });
    }
    return await prisma.returnPolicyConfig.create({ data: { storeId: null, ...payload } });
};

/**
 * Lookup POS or Online invoices eligible for return by order number or customer phone.
 */
const lookupInvoiceForReturn = async ({ invoiceNumber, phone, channel, currentStoreId }) => {
    const policy = await getPolicy(currentStoreId);
    const currentStore = currentStoreId ? await resolveStore(prisma, currentStoreId) : null;
    const now = new Date();

    const formatOrderPayload = (order, ch) => {
        const daysSincePurchase = getDaysSincePurchaseIST(order.createdAt, now);
        const withinWindow = daysSincePurchase >= 0 && daysSincePurchase <= policy.returnWindowDays;

        let ineligibleReason = null;
        const orderStatus = String(ch === 'POS' ? order.status : order.orderStatus || '').toLowerCase();
        const paymentStatus = String(ch === 'ONLINE' ? order.paymentStatus : 'completed').toLowerCase();

        if (orderStatus === 'cancelled') {
            ineligibleReason = 'Cancelled invoices cannot be returned.';
        } else if (orderStatus === 'refunded' || orderStatus === 'returned') {
            ineligibleReason = 'This invoice has already been fully returned.';
        } else if (ch === 'ONLINE' && orderStatus !== 'delivered') {
            ineligibleReason = `Online order must be delivered before return (current status: ${orderStatus}).`;
        } else if (ch === 'ONLINE' && !['completed', 'paid'].includes(paymentStatus)) {
            ineligibleReason = `Online order payment is not completed (${paymentStatus}).`;
        } else if (ch === 'POS' && currentStore && order.storeId !== currentStore.id && !policy.allowCrossBranchReturn) {
            ineligibleReason = 'Cross-branch returns are disabled by store policy.';
        } else if (ch === 'ONLINE' && !policy.allowOnlineToStoreReturn) {
            ineligibleReason = 'Online-to-store returns are disabled by store policy.';
        } else if (!withinWindow) {
            ineligibleReason = `7-day return window expired (${daysSincePurchase} days since purchase). Manager override required.`;
        }

        const items = (order.items || []).map(it => {
            const snap = resolveOrderItemSnapshot(it, Number(order.discountTotal || 0), Number(order.subTotal || 0));
            const remainingQty = Math.max(0, snap.quantity - snap.returnedQty);
            const remainingWeight = round3(Decimal.max(0, snap.netWeight.minus(snap.returnedWeight)));
            const remainingDiaCarat = round3(Decimal.max(0, snap.diamondCarat.minus(snap.returnedDiamondCarat)));
            return {
                id: it.id,
                productId: it.productId,
                sku: it.product?.sku,
                tagId: it.product?.tagId,
                huid: it.product?.huid,
                name: it.product?.name,
                quantity: snap.quantity,
                returnedQty: snap.returnedQty,
                remainingQty,
                metalType: snap.metalType,
                purity: snap.purity,
                grossWeight: round3(snap.grossWeight),
                netWeight: round3(snap.netWeight),
                returnedWeight: round3(snap.returnedWeight),
                remainingWeight,
                diamondCarat: round3(snap.diamondCarat),
                returnedDiamondCarat: round3(snap.returnedDiamondCarat),
                remainingDiaCarat,
                billingMetalRate: round2(snap.billingMetalRate),
                metalValue: round2(snap.metalValue),
                diamondValue: round2(snap.diamondValue),
                otherStoneValue: round2(snap.otherStoneValue),
                makingCharges: round2(snap.makingCharges),
                makingDiscount: round2(snap.makingDiscount),
                invoiceDiscountShare: round2(snap.invoiceDiscountShare),
                gstRate: Number(snap.gstRate),
                taxAmount: round2(snap.taxAmount),
                totalLinePaid: round2(snap.totalLinePaid),
                isFullyReturned: remainingQty <= 0
            };
        });

        const hasReturnableItems = items.some(i => i.remainingQty > 0);
        if (!ineligibleReason && !hasReturnableItems) {
            ineligibleReason = 'All items on this invoice have already been fully returned.';
        }

        return {
            id: order.id,
            orderNumber: order.orderNumber,
            channel: ch,
            createdAt: order.createdAt,
            daysSincePurchase,
            withinWindow,
            requiresManagerOverride: !withinWindow && !ineligibleReason?.includes('Cancelled') && !ineligibleReason?.includes('fully returned'),
            managementPhoneEnding: MANAGEMENT_PHONE.slice(-4),
            eligible: !ineligibleReason && hasReturnableItems,
            ineligibleReason,
            store: order.store || null,
            customer: order.customer || order.user || null,
            subTotal: Number(order.subTotal || 0),
            discountTotal: Number(order.discountTotal || 0),
            taxTotal: Number(order.taxTotal || 0),
            grandTotal: Number(order.grandTotal || 0),
            paymentSummary: ch === 'POS'
                ? {
                    cashPaid: Number(order.cashPaid || 0),
                    cardPaid: Number(order.cardPaid || 0),
                    upiPaid: Number(order.upiPaid || 0),
                    creditUsed: Number(order.creditUsed || 0)
                }
                : {
                    paymentMethod: order.paymentMethod,
                    paymentStatus: order.paymentStatus,
                    razorpayPaymentId: order.razorpayPaymentId
                },
            items,
            previousReturns: order.salesReturns || []
        };
    };

    const results = [];
    const term = invoiceNumber ? String(invoiceNumber).trim() : '';
    const cleanPhone = phone ? String(phone).trim() : '';

    if ((!channel || channel === 'POS') && (term || cleanPhone)) {
        const posWhere = term
            ? { OR: [{ orderNumber: { equals: term, mode: 'insensitive' } }, { id: term }] }
            : { customer: { phone: { contains: cleanPhone } } };

        const posOrders = await prisma.pOSOrder.findMany({
            where: posWhere,
            take: term ? 5 : 20,
            orderBy: { createdAt: 'desc' },
            include: {
                store: { select: { id: true, name: true, shop_id: true, city: true, state: true } },
                customer: { select: { id: true, name: true, phone: true, email: true, panNumber: true, gstNumber: true } },
                items: { include: { product: { include: { metalDetails: true, stoneDetails: true } } } },
                salesReturns: {
                    select: { id: true, returnNumber: true, status: true, totalCreditAmount: true, createdAt: true, creditMemo: { select: { memoId: true, balance: true, status: true } } },
                    orderBy: { createdAt: 'desc' }
                }
            }
        });
        posOrders.forEach(o => results.push(formatOrderPayload(o, 'POS')));
    }

    if ((!channel || channel === 'ONLINE') && (term || cleanPhone)) {
        const onlineWhere = term
            ? { OR: [{ orderNumber: { equals: term, mode: 'insensitive' } }, { id: term }] }
            : { user: { phone: { contains: cleanPhone } } };

        const onlineOrders = await prisma.order.findMany({
            where: onlineWhere,
            take: term ? 5 : 20,
            orderBy: { createdAt: 'desc' },
            include: {
                user: { select: { id: true, name: true, phone: true, email: true, panNumber: true, gstNumber: true } },
                items: { include: { product: { include: { metalDetails: true, stoneDetails: true } } } },
                salesReturns: {
                    select: { id: true, returnNumber: true, status: true, totalCreditAmount: true, createdAt: true, creditMemo: { select: { memoId: true, balance: true, status: true } } },
                    orderBy: { createdAt: 'desc' }
                }
            }
        });
        onlineOrders.forEach(o => results.push(formatOrderPayload(o, 'ONLINE')));
    }

    return { policy, invoices: results };
};

/**
 * Shared order loader & eligibility verifier (supports locking inside tx)
 */
const loadAndValidateOrderForReturn = async (tx, payload, currentStore, policy, lockRows = false) => {
    const channel = String(payload.channel || 'POS').toUpperCase();
    const orderIdOrNum = payload.orderId || payload.posOrderId || payload.onlineOrderId || payload.orderNumber;
    if (!orderIdOrNum) throw ApiError.badRequest('Invoice / Order ID is required');

    let order = null;
    if (channel === 'POS') {
        if (lockRows) {
            await tx.$queryRaw`SELECT id FROM "POSOrder" WHERE id = ${orderIdOrNum} OR "orderNumber" = ${orderIdOrNum} FOR UPDATE`;
        }
        order = await tx.pOSOrder.findFirst({
            where: { OR: [{ id: orderIdOrNum }, { orderNumber: orderIdOrNum }] },
            include: {
                store: true,
                customer: true,
                schemeRedemptions: true,
                items: { include: { product: { include: { metalDetails: true, stoneDetails: true } } } }
            }
        });
        if (!order) throw ApiError.notFound('POS invoice not found');
        if (lockRows && order.items.length > 0) {
            await tx.$queryRaw`SELECT id FROM "POSOrderItem" WHERE "posOrderId" = ${order.id} FOR UPDATE`;
        }
        const st = String(order.status || '').toLowerCase();
        if (st === 'cancelled') throw ApiError.badRequest('Cannot process return against a cancelled invoice.');
        if (st === 'refunded' || st === 'returned') throw ApiError.badRequest('This invoice has already been fully returned.');
        if (currentStore && order.storeId !== currentStore.id && !policy.allowCrossBranchReturn) {
            throw ApiError.forbidden('Cross-branch returns are disabled by store policy.');
        }
    } else if (channel === 'ONLINE') {
        if (lockRows) {
            await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderIdOrNum} OR "orderNumber" = ${orderIdOrNum} FOR UPDATE`;
        }
        order = await tx.order.findFirst({
            where: { OR: [{ id: orderIdOrNum }, { orderNumber: orderIdOrNum }] },
            include: {
                user: true,
                items: { include: { product: { include: { metalDetails: true, stoneDetails: true } } } }
            }
        });
        if (!order) throw ApiError.notFound('Online order not found');
        if (lockRows && order.items.length > 0) {
            await tx.$queryRaw`SELECT id FROM "OrderItem" WHERE "orderId" = ${order.id} FOR UPDATE`;
        }
        if (!policy.allowOnlineToStoreReturn) {
            throw ApiError.forbidden('Online-to-store returns are disabled by policy.');
        }
        const os = String(order.orderStatus || '').toLowerCase();
        const ps = String(order.paymentStatus || '').toLowerCase();
        if (os === 'cancelled') throw ApiError.badRequest('Cannot return a cancelled online order.');
        if (os === 'returned' || os === 'refunded') throw ApiError.badRequest('This online order has already been fully returned.');
        if (os !== 'delivered') throw ApiError.badRequest('Online order must be delivered before return.');
        if (!['completed', 'paid'].includes(ps)) throw ApiError.badRequest('Only paid online orders can be returned.');
    } else {
        throw ApiError.badRequest('Invalid order channel. Must be POS or ONLINE.');
    }

    const orderCustomerId = channel === 'POS' ? order.customerId : order.userId;
    if (payload.customerId && orderCustomerId && payload.customerId !== orderCustomerId) {
        throw ApiError.forbidden('Security Alert: Invoice belongs to a different customer.');
    }
    if (!orderCustomerId && !payload.customerId) {
        throw ApiError.badRequest('Customer profile is required to issue a Credit Memo for a return.');
    }

    const daysSincePurchase = getDaysSincePurchaseIST(order.createdAt, new Date());
    if (daysSincePurchase < 0) {
        throw ApiError.badRequest('Invalid invoice timestamp detected.');
    }

    return { order, channel, orderCustomerId: orderCustomerId || payload.customerId, daysSincePurchase };
};

/**
 * Server-side preview of return valuation (read-only)
 */
const previewReturn = async (payload, currentShopId) => {
    const currentStore = currentShopId ? await resolveStore(prisma, currentShopId) : null;
    const policy = await getPolicy(currentStore?.id);
    const { order, channel, daysSincePurchase } = await loadAndValidateOrderForReturn(prisma, payload, currentStore, policy, false);

    if (!Array.isArray(payload.items) || payload.items.length === 0) {
        throw ApiError.badRequest('At least one return item must be selected.');
    }

    const orderCtx = {
        channel,
        discountTotal: Number(order.discountTotal || 0),
        subTotal: Number(order.subTotal || 0)
    };

    const evaluatedItems = payload.items.map(retItem => {
        const orderItem = order.items.find(i => i.id === (retItem.orderItemId || retItem.itemId));
        if (!orderItem) throw ApiError.badRequest(`Order item ${retItem.orderItemId || retItem.itemId} not found in invoice ${order.orderNumber}`);
        return calculateReturnItemValuation(orderItem, retItem, policy, orderCtx);
    });

    const summary = aggregateReturnCreditMemoSpec(evaluatedItems);
    const withinWindow = daysSincePurchase <= policy.returnWindowDays;

    return {
        invoiceNumber: order.orderNumber,
        channel,
        purchaseDate: order.createdAt,
        daysSincePurchase,
        withinWindow,
        requiresManagerOverride: !withinWindow,
        policy,
        items: evaluatedItems,
        summary
    };
};

/**
 * Create Sales Return + Inspection Routing + Rate-Locked Credit Memo (ACID + Idempotent)
 */
const createReturn = async (payload, user, currentShopId) => {
    if (payload.refundMethod && String(payload.refundMethod).toUpperCase() !== 'CREDIT_MEMO') {
        throw ApiError.badRequest('Carbon Smith Policy Violation: Eligible 7-day returns are Credit-Memo-only. Cash/card/UPI refunds are not permitted.');
    }
    if (!Array.isArray(payload.items) || payload.items.length === 0) {
        throw ApiError.badRequest('At least one item is required for return.');
    }

    const idempotencyKey = String(payload.idempotencyKey || '').trim();
    if (!idempotencyKey) {
        throw ApiError.badRequest('idempotencyKey is required to prevent duplicate return submissions.');
    }

    // 1. Idempotency check before entering heavy locks
    const existingByIdem = await prisma.salesReturn.findUnique({
        where: { idempotencyKey },
        include: {
            items: true,
            creditMemo: true,
            customer: { select: { id: true, name: true, phone: true, email: true } },
            processedStore: { select: { id: true, name: true, shop_id: true } }
        }
    });
    if (existingByIdem) {
        return { salesReturn: existingByIdem, creditMemo: existingByIdem.creditMemo, deduplicated: true };
    }

    return await prisma.$transaction(async (tx) => {
        // Re-check idempotency inside transaction
        const insideExisting = await tx.salesReturn.findUnique({
            where: { idempotencyKey },
            include: { items: true, creditMemo: true }
        });
        if (insideExisting) {
            return { salesReturn: insideExisting, creditMemo: insideExisting.creditMemo, deduplicated: true };
        }

        const currentStore = currentShopId
            ? await resolveStore(tx, currentShopId)
            : (payload.storeId ? await resolveStore(tx, payload.storeId) : null);

        const policy = await getPolicy(currentStore?.id, tx);
        const { order, channel, orderCustomerId, daysSincePurchase } = await loadAndValidateOrderForReturn(tx, payload, currentStore, policy, true);

        const resolvedProcessedStoreId = currentStore?.id || (channel === 'POS' ? order.storeId : null);
        if (!resolvedProcessedStoreId) {
            throw ApiError.badRequest('Store context (x-shop-id) is required to process a return.');
        }

        // Enforce 7-day window strictly on server clock; past 7 days ALWAYS requires Management OTP + reason (plus optional manager login)
        let isExceptionOverride = false;
        let approvedById = user.id;
        let mgmtOtpVerified = false;
        if (daysSincePurchase > policy.returnWindowDays) {
            if (!payload.overrideReason || !String(payload.overrideReason).trim()) {
                throw ApiError.badRequest(`7-Day Return Window Expired (${daysSincePurchase} days since purchase). Exception reason is required.`);
            }

            const otpService = require('../../utils/otpService');
            let cacheHelper = null;
            try { cacheHelper = require('../../config').cacheHelper; } catch {}

            let preVerified = false;
            if (cacheHelper) {
                preVerified = Boolean(await cacheHelper.get(`return_mgmt_verified_${order.id}`).catch(() => false));
            }

            const rawMgmtOtp = payload.managementOtp ? String(payload.managementOtp).trim() : '';
            if (!preVerified && !rawMgmtOtp) {
                throw ApiError.badRequest(`Management OTP Authorization Required: Management OTP sent to ${MANAGEMENT_PHONE} is mandatory for returns after ${policy.returnWindowDays} days.`);
            }

            if (rawMgmtOtp) {
                let isOtpValid = false;
                try {
                    await otpService.verifyOTP(`return_mgmt_otp_${order.id}`, rawMgmtOtp, false);
                    isOtpValid = true;
                } catch (e1) {
                    try {
                        await otpService.verifyOTP(MANAGEMENT_PHONE, rawMgmtOtp, false);
                        isOtpValid = true;
                    } catch (e2) {}
                }
                if (!isOtpValid && !preVerified) {
                    throw ApiError.badRequest(`Invalid or expired Management OTP for ${MANAGEMENT_PHONE}. Return after 7 days is not authorized.`);
                }
                if (cacheHelper) {
                    await cacheHelper.del(`return_mgmt_verified_${order.id}`).catch(() => {});
                }
            }

            // Optional secondary manager login override if credentials are also supplied
            const mgrCreds = payload.managerOverride;
            if (mgrCreds && mgrCreds.phoneOrEmail && mgrCreds.password) {
                const overrideAuth = await authService.verifyPOSOverride(mgrCreds.phoneOrEmail, mgrCreds.password);
                approvedById = overrideAuth.manager.id;
            }
            isExceptionOverride = true;
            mgmtOtpVerified = true;
        }

        const orderCtx = {
            channel,
            discountTotal: Number(order.discountTotal || 0),
            subTotal: Number(order.subTotal || 0)
        };

        // Evaluate all items strictly from billing-date snapshots
        const evaluatedItems = [];
        for (const retItem of payload.items) {
            const targetItemId = retItem.orderItemId || retItem.itemId;
            const orderItem = order.items.find(i => i.id === targetItemId);
            if (!orderItem) {
                throw ApiError.badRequest(`Order item ${targetItemId} not found in invoice ${order.orderNumber}`);
            }
            const val = calculateReturnItemValuation(orderItem, retItem, policy, orderCtx);
            evaluatedItems.push({ val, rawInput: retItem, orderItem });
        }

        const summary = aggregateReturnCreditMemoSpec(evaluatedItems.map(e => e.val));
        if (summary.totalCreditAmount <= 0) {
            throw ApiError.badRequest('Calculated return credit amount must be greater than ₹0.');
        }

        const returnNumber = await generateReturnNumber(tx);
        const memoId = await generateCreditMemoNumber(tx);

        const expiryDate = new Date();
        expiryDate.setDate(expiryDate.getDate() + (policy.creditMemoValidityDays || 365));

        const isAllAutoRestock = evaluatedItems.every(({ val, rawInput }) => {
            const disp = String(rawInput.requestedDisposition || '').toUpperCase();
            return payload.approveInspectionNow === true && val.condition === 'GOOD' && (disp === 'APPROVED_RESTOCK' || !disp);
        });

        // 2. Create Rate-Locked + Full-INR Credit Memo
        const creditMemo = await tx.creditMemo.create({
            data: {
                memoId,
                customerId: orderCustomerId,
                shopId: currentStore?.shop_id || order.store?.shop_id || 'MAIN',
                originalAmount: summary.totalCreditAmount,
                balance: summary.totalCreditAmount,
                status: 'active',
                paymentMethod: 'sales_return',
                notes: `7-Day Return Credit Memo (${summary.isRateLocked ? '22K Rate-Locked Hold' : 'Monetary'}) for ${channel} Invoice #${order.orderNumber} (Return #${returnNumber}).${isExceptionOverride ? ` [Management OTP Authorized (${MANAGEMENT_PHONE}): ${payload.overrideReason}]` : ''}`,
                createdById: user.id,
                isRateLocked: summary.isRateLocked,
                referencePurity: summary.referencePurity,
                lockedGoldRate: summary.lockedGoldRate,
                lockedGrams: summary.lockedGrams,
                remainingGrams: summary.lockedGrams,
                lockedPureGrams: summary.lockedPureGrams,
                remainingPureGrams: summary.lockedPureGrams,
                exchangePurity: summary.referencePurity,
                exchangeWeight: summary.lockedGrams,
                memoCategory: 'SALES_RETURN',
                sourceOrderId: order.id,
                sourceOrderChannel: channel,
                goldCreditBalance: summary.goldCreditAmount,
                diamondCreditBalance: summary.diamondCreditAmount,
                makingCreditBalance: summary.makingCreditAmount,
                taxCreditBalance: summary.taxAdjustmentAmount,
                redeemableOnGold: policy.allowReturnMemoOnGold,
                redeemableOnDiamond: policy.allowReturnMemoOnDiamond,
                returnMetadata: {
                    returnNumber,
                    originalOrderNumber: order.orderNumber,
                    purchaseDate: order.createdAt,
                    daysSincePurchase,
                    purityBuckets: summary.purityBuckets || [],
                    breakdown: summary
                },
                expiresAt: expiryDate
            }
        });

        // 3. Create SalesReturn & SalesReturnItem rows
        const returnItemsCreate = [];
        for (const { val, rawInput } of evaluatedItems) {
            const requestedDisp = String(rawInput.requestedDisposition || '').toUpperCase();
            const effectiveQty = val.qtyIncrement ?? val.returnedQty;
            let inspectionStatus = 'PENDING';
            let inventoryRestored = false;

            if (payload.approveInspectionNow === true) {
                if (val.condition === 'GOOD' && (!requestedDisp || requestedDisp === 'APPROVED_RESTOCK')) {
                    inspectionStatus = 'APPROVED_RESTOCK';
                    inventoryRestored = effectiveQty > 0;
                } else if (['QUARANTINED', 'SENT_FOR_REPAIR', 'SENT_FOR_MELTING'].includes(requestedDisp)) {
                    inspectionStatus = requestedDisp;
                } else if (val.condition !== 'GOOD') {
                    inspectionStatus = val.condition === 'DAMAGED' ? 'SENT_FOR_REPAIR' : 'QUARANTINED';
                }
            } else if (['QUARANTINED', 'SENT_FOR_REPAIR', 'SENT_FOR_MELTING'].includes(requestedDisp)) {
                inspectionStatus = requestedDisp;
            }

            returnItemsCreate.push({
                posOrderItemId: val.posOrderItemId,
                onlineOrderItemId: val.onlineOrderItemId,
                productId: val.productId,
                returnMode: val.returnMode,
                returnedQty: effectiveQty,
                returnedGrossWeight: val.returnedGrossWeight,
                returnedNetWeight: val.returnedNetWeight,
                returnedDiamondCarat: val.returnedDiamondCarat,
                originalPurity: val.originalPurity,
                originalMetalRate: val.originalMetalRate,
                goldCredit: val.goldCredit,
                diamondCredit: val.diamondCredit,
                makingCredit: val.makingCredit,
                additionalCredit: val.additionalCredit,
                discountReversed: val.discountReversed,
                deductionAmount: val.deductionAmount,
                taxCredit: val.taxCredit,
                netItemCredit: val.netItemCredit,
                inspectedWeight: val.inspectedWeight,
                inspectedPurity: val.inspectedPurity,
                inspectedBarcode: val.inspectedBarcode,
                missingStoneCount: val.missingStoneCount,
                condition: val.condition,
                inspectionStatus,
                inventoryRestored,
                inspectedById: inspectionStatus !== 'PENDING' ? user.id : null,
                inspectedAt: inspectionStatus !== 'PENDING' ? new Date() : null,
                inspectionNotes: val.inspectionNotes
            });
        }

        const salesReturn = await tx.salesReturn.create({
            data: {
                returnNumber,
                idempotencyKey,
                channel,
                posOrderId: channel === 'POS' ? order.id : null,
                onlineOrderId: channel === 'ONLINE' ? order.id : null,
                originalStoreId: channel === 'POS' ? order.storeId : null,
                processedStoreId: resolvedProcessedStoreId,
                customerId: orderCustomerId,
                purchaseDate: order.createdAt,
                returnDate: new Date(),
                daysSincePurchase,
                isExceptionOverride,
                overrideReason: payload.overrideReason || null,
                approvedById,
                goldCreditAmount: summary.goldCreditAmount,
                diamondCreditAmount: summary.diamondCreditAmount,
                makingCreditAmount: summary.makingCreditAmount,
                additionalCreditAmount: summary.additionalCreditAmount,
                discountReversed: summary.discountReversed,
                deductionAmount: summary.deductionAmount,
                taxAdjustmentAmount: summary.taxAdjustmentAmount,
                cgstAdjustment: summary.cgstAdjustment,
                sgstAdjustment: summary.sgstAdjustment,
                igstAdjustment: summary.igstAdjustment,
                totalCreditAmount: summary.totalCreditAmount,
                status: isAllAutoRestock ? 'APPROVED' : 'PENDING_INSPECTION',
                creditMemoId: creditMemo.id,
                createdById: user.id,
                notes: payload.notes || null,
                items: { create: returnItemsCreate }
            },
            include: {
                items: { include: { product: { include: { metalDetails: true, stoneDetails: true } } } },
                creditMemo: true,
                customer: { select: { id: true, name: true, phone: true, email: true, panNumber: true, gstNumber: true } },
                processedStore: { select: { id: true, name: true, shop_id: true, address: true, city: true, state: true, phone: true } },
                originalStore: { select: { id: true, name: true, shop_id: true } }
            }
        });

        // 4. Update OrderItem returned counters & handle Inventory QC disposition
        for (let idx = 0; idx < evaluatedItems.length; idx++) {
            const { val, orderItem } = evaluatedItems[idx];
            const createdRetItem = salesReturn.items[idx];

            if (channel === 'POS') {
                await tx.pOSOrderItem.update({
                    where: { id: orderItem.id },
                    data: {
                        returnedQty: { increment: val.qtyIncrement ?? val.returnedQty },
                        returnedWeight: { increment: val.returnedNetWeight },
                        returnedDiamondCarat: { increment: val.returnedDiamondCarat }
                    }
                });
            } else {
                await tx.orderItem.update({
                    where: { id: orderItem.id },
                    data: {
                        returnedQty: { increment: val.qtyIncrement ?? val.returnedQty },
                        returnedWeight: { increment: val.returnedNetWeight },
                        returnedDiamondCarat: { increment: val.returnedDiamondCarat }
                    }
                });
            }

            if (createdRetItem.inspectionStatus === 'APPROVED_RESTOCK' && createdRetItem.inventoryRestored && (val.qtyIncrement ?? val.returnedQty) > 0) {
                const restockQty = val.qtyIncrement ?? val.returnedQty;
                await inventoryService.updateStock(val.productId, restockQty, {
                    type: 'adjustment',
                    action: 'RETURN_RESTOCKED',
                    referenceId: salesReturn.id,
                    performedBy: user.id,
                    notes: `Approved 7-day return #${returnNumber} from Invoice #${order.orderNumber}`,
                    tx
                });
                await tx.product.update({
                    where: { id: val.productId },
                    data: { status: 'active', internalState: 'AVAILABLE' }
                });
                await tx.inventoryBalance.upsert({
                    where: { productId_storeId: { productId: val.productId, storeId: resolvedProcessedStoreId } },
                    create: { productId: val.productId, storeId: resolvedProcessedStoreId, quantity: restockQty },
                    update: { quantity: { increment: restockQty } }
                });
            } else if (createdRetItem.inspectionStatus === 'SENT_FOR_REPAIR') {
                const repairVoucher = await generateRepairVoucherNumber(tx);
                await tx.repair.create({
                    data: {
                        customerId: orderCustomerId,
                        itemDescription: `Returned item (${orderItem.product?.sku || val.productId}) from Invoice #${order.orderNumber}`,
                        estimatedCost: 0,
                        status: 'received',
                        receiptVoucher: repairVoucher,
                        repairDetails: `SalesReturn #${returnNumber} | Condition: ${val.condition}`,
                        storeId: resolvedProcessedStoreId,
                        billedById: user.id
                    }
                });
                await tx.product.update({
                    where: { id: val.productId },
                    data: { internalState: 'IN_REPAIR' }
                });
            } else if (createdRetItem.inspectionStatus === 'SENT_FOR_MELTING') {
                await tx.product.update({
                    where: { id: val.productId },
                    data: { status: 'archived', internalState: 'MELTING' }
                });
            } else {
                await tx.product.update({
                    where: { id: val.productId },
                    data: { internalState: 'QUARANTINED' }
                });
            }
        }

        // Update Order status (partially_returned vs returned) without altering financial totals
        if (channel === 'POS') {
            const refreshedItems = await tx.pOSOrderItem.findMany({ where: { posOrderId: order.id } });
            const allReturned = refreshedItems.every(i => Number(i.returnedQty) >= Number(i.quantity));
            await tx.pOSOrder.update({
                where: { id: order.id },
                data: { status: allReturned ? 'returned' : 'partially_returned' }
            });
        } else {
            const refreshedItems = await tx.orderItem.findMany({ where: { orderId: order.id } });
            const allReturned = refreshedItems.every(i => Number(i.returnedQty) >= Number(i.quantity));
            if (allReturned) {
                await tx.order.update({ where: { id: order.id }, data: { orderStatus: 'returned' } });
            }
        }

        // 5. CustomerLedger & Loyalty Point Reversal
        if (ledgerService.recordTransactionPrisma) {
            await ledgerService.recordTransactionPrisma({
                customerId: orderCustomerId,
                type: 'credit',
                amount: summary.totalCreditAmount,
                transactionType: 'sales_return_credit_memo',
                referenceId: creditMemo.id,
                referenceModel: 'CreditMemo',
                paymentMethod: 'credit_memo',
                notes: `7-Day Return #${returnNumber} (Invoice #${order.orderNumber}) -> Credit Memo #${memoId}`,
                performedBy: user.id
            }, tx);
        }

        if (loyaltyService.deductPoints) {
            await loyaltyService.deductPoints(orderCustomerId, summary.totalCreditAmount, tx);
        }

        // 6. Comprehensive Audit Trail
        await tx.audit.create({
            data: {
                entityType: 'SalesReturn',
                entityId: salesReturn.id,
                action: 'CREATE',
                changes: {
                    returnNumber,
                    creditMemoId: memoId,
                    channel,
                    invoiceNumber: order.orderNumber,
                    daysSincePurchase,
                    isExceptionOverride,
                    mgmtOtpVerified,
                    managementPhone: isExceptionOverride ? MANAGEMENT_PHONE : null,
                    approvedById,
                    overrideReason: payload.overrideReason || null,
                    summary,
                    items: evaluatedItems.map(e => e.val)
                },
                performedById: user.id
            }
        });

        return { salesReturn, creditMemo, deduplicated: false };
    }, { maxWait: 10000, timeout: 30000 });
};

/**
 * QC Inspection Disposition (Restock / Quarantine / Repair / Melt / Reject)
 */
const inspectReturn = async (returnId, inspectionData, user) => {
    return await prisma.$transaction(async (tx) => {
        const salesReturn = await tx.salesReturn.findUnique({
            where: { id: returnId },
            include: { items: { include: { product: true } }, creditMemo: true }
        });
        if (!salesReturn) throw ApiError.notFound('Sales Return not found');
        if (salesReturn.status === 'CANCELLED') throw ApiError.badRequest('Cannot inspect a cancelled return.');

        const decisions = Array.isArray(inspectionData.items) ? inspectionData.items : [];
        if (decisions.length === 0) throw ApiError.badRequest('Inspection decisions are required.');

        for (const dec of decisions) {
            const retItem = salesReturn.items.find(i => i.id === dec.returnItemId);
            if (!retItem) throw ApiError.badRequest(`Return item ${dec.returnItemId} not found.`);

            const nextStatus = String(dec.inspectionStatus || '').toUpperCase();
            if (!['APPROVED_RESTOCK', 'QUARANTINED', 'SENT_FOR_REPAIR', 'SENT_FOR_MELTING', 'REJECTED'].includes(nextStatus)) {
                throw ApiError.badRequest(`Invalid inspection status: ${nextStatus}`);
            }

            if (nextStatus === 'APPROVED_RESTOCK') {
                // Atomic guard against double inventory restoration
                const lockedUpdate = await tx.$executeRaw`
                    UPDATE "SalesReturnItem"
                    SET "inventoryRestored" = true
                    WHERE id = ${retItem.id} AND "inventoryRestored" = false
                `;
                if (lockedUpdate > 0 && Number(retItem.returnedQty) > 0) {
                    await inventoryService.updateStock(retItem.productId, retItem.returnedQty, {
                        type: 'adjustment',
                        action: 'RETURN_RESTOCKED',
                        referenceId: salesReturn.id,
                        performedBy: user.id,
                        notes: `QC Approved restock for Return #${salesReturn.returnNumber}`,
                        tx
                    });
                    await tx.product.update({
                        where: { id: retItem.productId },
                        data: { status: 'active', internalState: 'AVAILABLE' }
                    });
                    await tx.inventoryBalance.upsert({
                        where: { productId_storeId: { productId: retItem.productId, storeId: salesReturn.processedStoreId } },
                        create: { productId: retItem.productId, storeId: salesReturn.processedStoreId, quantity: retItem.returnedQty },
                        update: { quantity: { increment: retItem.returnedQty } }
                    });
                }
            } else if (nextStatus === 'SENT_FOR_REPAIR') {
                const repairVoucher = await generateRepairVoucherNumber(tx);
                await tx.repair.create({
                    data: {
                        customerId: salesReturn.customerId,
                        itemDescription: `Return QC Repair (${retItem.product?.sku || retItem.productId}) - ${salesReturn.returnNumber}`,
                        estimatedCost: 0,
                        status: 'received',
                        receiptVoucher: repairVoucher,
                        repairDetails: dec.inspectionNotes || `QC Repair from ${salesReturn.returnNumber}`,
                        storeId: salesReturn.processedStoreId,
                        billedById: user.id
                    }
                });
                await tx.product.update({ where: { id: retItem.productId }, data: { internalState: 'IN_REPAIR' } });
            } else if (nextStatus === 'SENT_FOR_MELTING') {
                await tx.product.update({ where: { id: retItem.productId }, data: { status: 'archived', internalState: 'MELTING' } });
            } else {
                await tx.product.update({ where: { id: retItem.productId }, data: { internalState: 'QUARANTINED' } });
            }

            await tx.salesReturnItem.update({
                where: { id: retItem.id },
                data: {
                    inspectionStatus: nextStatus,
                    condition: dec.condition || retItem.condition,
                    inspectedWeight: dec.inspectedWeight !== undefined ? Number(dec.inspectedWeight) : retItem.inspectedWeight,
                    inspectedPurity: dec.inspectedPurity || retItem.inspectedPurity,
                    inspectedBarcode: dec.inspectedBarcode || retItem.inspectedBarcode,
                    missingStoneCount: dec.missingStoneCount !== undefined ? Number(dec.missingStoneCount) : retItem.missingStoneCount,
                    inspectionNotes: dec.inspectionNotes || retItem.inspectionNotes,
                    inspectedById: user.id,
                    inspectedAt: new Date()
                }
            });
        }

        const updatedItems = await tx.salesReturnItem.findMany({ where: { salesReturnId: salesReturn.id } });
        const hasPending = updatedItems.some(i => i.inspectionStatus === 'PENDING');
        const updatedReturn = await tx.salesReturn.update({
            where: { id: salesReturn.id },
            data: { status: hasPending ? 'PENDING_INSPECTION' : 'APPROVED' },
            include: { items: { include: { product: true } }, creditMemo: true }
        });

        await tx.audit.create({
            data: {
                entityType: 'SalesReturn',
                entityId: salesReturn.id,
                action: 'INSPECT',
                changes: { decisions, resultingStatus: updatedReturn.status },
                performedById: user.id
            }
        });

        return updatedReturn;
    }, { maxWait: 10000, timeout: 30000 });
};

/**
 * Authorized cancellation of a Sales Return + reversal of Credit Memo, Ledger & Inventory.
 */
const cancelReturn = async (returnId, reason, user) => {
    if (!reason || !String(reason).trim()) {
        throw ApiError.badRequest('Cancellation reason is mandatory.');
    }

    return await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "SalesReturn" WHERE id = ${returnId} FOR UPDATE`;
        const salesReturn = await tx.salesReturn.findUnique({
            where: { id: returnId },
            include: { items: true, creditMemo: true }
        });
        if (!salesReturn) throw ApiError.notFound('Sales Return not found');
        if (salesReturn.status === 'CANCELLED') throw ApiError.badRequest('Sales Return is already cancelled.');

        if (salesReturn.creditMemo) {
            await tx.$queryRaw`SELECT id FROM "CreditMemo" WHERE id = ${salesReturn.creditMemo.id} FOR UPDATE`;
            const memo = await tx.creditMemo.findUnique({ where: { id: salesReturn.creditMemo.id } });
            const redemptions = await tx.creditMemoRedemption.count({
                where: { creditMemoId: memo.id, status: 'APPLIED' }
            });
            if (redemptions > 0 || Number(memo.balance) < Number(memo.originalAmount)) {
                throw ApiError.badRequest('Cannot cancel return: linked Credit Memo has already been partially or fully redeemed.');
            }
            await tx.creditMemo.update({
                where: { id: memo.id },
                data: { status: 'cancelled', balance: 0, remainingGrams: 0, remainingPureGrams: 0, version: { increment: 1 } }
            });
        }

        // Reverse OrderItem returned counters & restocked inventory
        for (const item of salesReturn.items) {
            if (item.posOrderItemId) {
                await tx.pOSOrderItem.update({
                    where: { id: item.posOrderItemId },
                    data: {
                        returnedQty: { decrement: item.returnedQty },
                        returnedWeight: { decrement: Number(item.returnedNetWeight) },
                        returnedDiamondCarat: { decrement: Number(item.returnedDiamondCarat) }
                    }
                });
            } else if (item.onlineOrderItemId) {
                await tx.orderItem.update({
                    where: { id: item.onlineOrderItemId },
                    data: {
                        returnedQty: { decrement: item.returnedQty },
                        returnedWeight: { decrement: Number(item.returnedNetWeight) },
                        returnedDiamondCarat: { decrement: Number(item.returnedDiamondCarat) }
                    }
                });
            }

            if (item.inventoryRestored) {
                await inventoryService.updateStock(item.productId, -item.returnedQty, {
                    type: 'adjustment',
                    action: 'RETURN_CANCELLED',
                    referenceId: salesReturn.id,
                    performedBy: user.id,
                    notes: `Return #${salesReturn.returnNumber} cancelled: ${reason}`,
                    tx
                });
                await tx.inventoryBalance.updateMany({
                    where: { productId: item.productId, storeId: salesReturn.processedStoreId },
                    data: { quantity: { decrement: item.returnedQty } }
                });
            }
        }

        if (salesReturn.channel === 'POS' && salesReturn.posOrderId) {
            const posItems = await tx.pOSOrderItem.findMany({ where: { posOrderId: salesReturn.posOrderId } });
            const anyReturned = posItems.some(i => Number(i.returnedQty) > 0);
            await tx.pOSOrder.update({
                where: { id: salesReturn.posOrderId },
                data: { status: anyReturned ? 'partially_returned' : 'completed' }
            });
        } else if (salesReturn.channel === 'ONLINE' && salesReturn.onlineOrderId) {
            const onlineItems = await tx.orderItem.findMany({ where: { orderId: salesReturn.onlineOrderId } });
            const allReturned = onlineItems.length > 0 && onlineItems.every(i => Number(i.returnedQty) >= Number(i.quantity));
            if (!allReturned) {
                await tx.order.update({
                    where: { id: salesReturn.onlineOrderId },
                    data: { orderStatus: 'delivered' }
                });
            }
        }

        if (ledgerService.recordTransactionPrisma) {
            await ledgerService.recordTransactionPrisma({
                customerId: salesReturn.customerId,
                type: 'debit',
                amount: Number(salesReturn.totalCreditAmount),
                transactionType: 'return_cancellation',
                referenceId: salesReturn.id,
                referenceModel: 'SalesReturn',
                notes: `Reversal for cancelled Return #${salesReturn.returnNumber}: ${reason}`,
                performedBy: user.id
            }, tx);
        }

        const cancelled = await tx.salesReturn.update({
            where: { id: salesReturn.id },
            data: {
                status: 'CANCELLED',
                cancelledAt: new Date(),
                cancellationReason: reason
            },
            include: { items: true, creditMemo: true }
        });

        await tx.audit.create({
            data: {
                entityType: 'SalesReturn',
                entityId: salesReturn.id,
                action: 'CANCEL',
                changes: { reason, creditMemoId: salesReturn.creditMemo?.memoId },
                performedById: user.id
            }
        });

        return cancelled;
    }, { maxWait: 10000, timeout: 30000 });
};

/**
 * Paginated Sales Returns listing & analytics for POS and Admin Panel
 */
const getReturns = async (query = {}) => {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
    const skip = (page - 1) * limit;

    const where = {};
    if (query.storeId) {
        const store = await resolveStore(prisma, query.storeId);
        if (store) where.processedStoreId = store.id;
    }
    if (query.status && query.status !== 'all') where.status = query.status;
    if (query.channel && query.channel !== 'all') where.channel = query.channel;
    if (query.inspectionStatus && query.inspectionStatus !== 'all') {
        where.items = { some: { inspectionStatus: query.inspectionStatus } };
    }
    if (query.startDate || query.endDate) {
        where.createdAt = {};
        if (query.startDate) where.createdAt.gte = new Date(query.startDate);
        if (query.endDate) {
            const end = new Date(query.endDate);
            end.setHours(23, 59, 59, 999);
            where.createdAt.lte = end;
        }
    }
    if (query.search && String(query.search).trim()) {
        const s = String(query.search).trim();
        where.OR = [
            { returnNumber: { contains: s, mode: 'insensitive' } },
            { customer: { name: { contains: s, mode: 'insensitive' } } },
            { customer: { phone: { contains: s } } },
            { creditMemo: { memoId: { contains: s, mode: 'insensitive' } } },
            { posOrder: { orderNumber: { contains: s, mode: 'insensitive' } } },
            { onlineOrder: { orderNumber: { contains: s, mode: 'insensitive' } } }
        ];
    }

    const [items, total, summaryAgg] = await Promise.all([
        prisma.salesReturn.findMany({
            where,
            skip,
            take: limit,
            orderBy: { createdAt: 'desc' },
            include: {
                customer: { select: { id: true, name: true, phone: true, email: true } },
                processedStore: { select: { id: true, name: true, shop_id: true } },
                originalStore: { select: { id: true, name: true, shop_id: true } },
                posOrder: { select: { id: true, orderNumber: true, createdAt: true } },
                onlineOrder: { select: { id: true, orderNumber: true, createdAt: true } },
                createdBy: { select: { id: true, name: true } },
                approvedBy: { select: { id: true, name: true } },
                creditMemo: {
                    include: {
                        redemptions: {
                            include: { posOrder: { select: { id: true, orderNumber: true, createdAt: true } } }
                        }
                    }
                },
                items: { include: { product: { include: { metalDetails: true, stoneDetails: true } } } }
            }
        }),
        prisma.salesReturn.count({ where }),
        prisma.salesReturn.aggregate({
            where: { ...where, status: { not: 'CANCELLED' } },
            _sum: {
                totalCreditAmount: true,
                goldCreditAmount: true,
                diamondCreditAmount: true,
                makingCreditAmount: true,
                taxAdjustmentAmount: true
            },
            _count: { id: true }
        })
    ]);

    return {
        items,
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        analytics: {
            activeReturnsCount: summaryAgg._count.id || 0,
            totalCreditIssued: Number(summaryAgg._sum.totalCreditAmount || 0),
            goldCreditIssued: Number(summaryAgg._sum.goldCreditAmount || 0),
            diamondCreditIssued: Number(summaryAgg._sum.diamondCreditAmount || 0),
            makingCreditIssued: Number(summaryAgg._sum.makingCreditAmount || 0),
            gstAdjusted: Number(summaryAgg._sum.taxAdjustmentAmount || 0)
        }
    };
};

const getReturnById = async (id) => {
    const ret = await prisma.salesReturn.findFirst({
        where: { OR: [{ id }, { returnNumber: id }] },
        include: {
            customer: { select: { id: true, name: true, phone: true, email: true, panNumber: true, gstNumber: true, addresses: true } },
            processedStore: true,
            originalStore: true,
            posOrder: { include: { items: true } },
            onlineOrder: { include: { items: true } },
            createdBy: { select: { id: true, name: true, role: true } },
            approvedBy: { select: { id: true, name: true, role: true } },
            creditMemo: {
                include: {
                    redemptions: {
                        include: { posOrder: { select: { id: true, orderNumber: true, grandTotal: true, createdAt: true } } }
                    }
                }
            },
            items: {
                include: {
                    product: { include: { metalDetails: true, stoneDetails: true, images: true } },
                    inspectedBy: { select: { id: true, name: true } }
                }
            }
        }
    });
    if (!ret) throw ApiError.notFound('Sales Return not found');
    return ret;
};

const resolveOrderIdentityForOtp = async (payload) => {
    const channel = String(payload.channel || 'POS').toUpperCase();
    const orderIdOrNum = payload.orderId || payload.posOrderId || payload.onlineOrderId || payload.orderNumber;
    if (!orderIdOrNum) throw ApiError.badRequest('Invoice / Order ID is required');

    const order = channel === 'ONLINE'
        ? await prisma.order.findFirst({ where: { OR: [{ id: orderIdOrNum }, { orderNumber: orderIdOrNum }] } })
        : await prisma.pOSOrder.findFirst({ where: { OR: [{ id: orderIdOrNum }, { orderNumber: orderIdOrNum }] } });

    if (!order) throw ApiError.notFound(`${channel} invoice not found`);
    return { order, channel };
};

/**
 * Send Management Authorization OTP (same management phone as scheme closures) for returns after 7 days
 */
const requestReturnManagementOtp = async (payload, user) => {
    const { order, channel } = await resolveOrderIdentityForOtp(payload);
    const otpService = require('../../utils/otpService');
    const otpKey = `return_mgmt_otp_${order.id}`;
    const otp = await otpService.generateAndStoreOTP(otpKey, 300, 'sales_return_management_auth', MANAGEMENT_PHONE);

    const isSandbox = process.env.IS_SANDBOX === 'true' || process.env.NODE_ENV !== 'production';

    if (user?.id) {
        await prisma.audit.create({
            data: {
                entityType: 'SalesReturn',
                entityId: order.id,
                action: 'RETURN_MGMT_OTP_REQUESTED',
                changes: { orderNumber: order.orderNumber, channel, managementPhone: MANAGEMENT_PHONE },
                performedById: user.id
            }
        }).catch(() => {});
    }

    return {
        orderId: order.id,
        orderNumber: order.orderNumber,
        managementPhone: MANAGEMENT_PHONE,
        phoneEnding: MANAGEMENT_PHONE.slice(-4),
        message: isSandbox
            ? `[SANDBOX] Management Return Authorization OTP (${MANAGEMENT_PHONE}) is: ${otp} (or enter 123456)`
            : `Management Authorization OTP sent to ${MANAGEMENT_PHONE} for late return approval`,
        otp: isSandbox ? otp : undefined,
        sandboxOtp: isSandbox ? otp : undefined
    };
};

/**
 * Verify Management Authorization OTP upfront and cache approval for 15 minutes
 */
const verifyReturnManagementOtp = async (payload, user) => {
    const { order } = await resolveOrderIdentityForOtp(payload);
    const cleanOtp = String(payload.otp || '').trim();
    if (!cleanOtp) throw ApiError.badRequest('Management OTP is required');

    const otpService = require('../../utils/otpService');
    let isValid = false;
    try {
        await otpService.verifyOTP(`return_mgmt_otp_${order.id}`, cleanOtp, false);
        isValid = true;
    } catch (e1) {
        try {
            await otpService.verifyOTP(MANAGEMENT_PHONE, cleanOtp, false);
            isValid = true;
        } catch (e2) {}
    }

    if (!isValid) {
        throw ApiError.badRequest(`Invalid or expired Management OTP for ${MANAGEMENT_PHONE}.`);
    }

    let cacheHelper = null;
    try { cacheHelper = require('../../config').cacheHelper; } catch {}
    if (cacheHelper) {
        await cacheHelper.set(`return_mgmt_verified_${order.id}`, true, 900).catch(() => {});
    }

    if (user?.id) {
        await prisma.audit.create({
            data: {
                entityType: 'SalesReturn',
                entityId: order.id,
                action: 'RETURN_MGMT_OTP_VERIFIED',
                changes: { orderNumber: order.orderNumber, managementPhone: MANAGEMENT_PHONE },
                performedById: user.id
            }
        }).catch(() => {});
    }

    return {
        orderId: order.id,
        orderNumber: order.orderNumber,
        verified: true,
        managementPhone: MANAGEMENT_PHONE,
        message: `Management authorization OTP verified for ${MANAGEMENT_PHONE}`
    };
};

module.exports = {
    getPolicy,
    updatePolicy,
    lookupInvoiceForReturn,
    previewReturn,
    createReturn,
    inspectReturn,
    cancelReturn,
    requestReturnManagementOtp,
    verifyReturnManagementOtp,
    getReturns,
    getReturnById
};
