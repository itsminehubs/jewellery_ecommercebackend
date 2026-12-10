const { Prisma } = require('@prisma/client');
const Decimal = Prisma.Decimal;
const { parseKarat, toPureGoldGrams } = require('../../utils/purityHelper');

const toDec = (val, def = 0) => {
    if (val === null || val === undefined || val === '') return new Decimal(def);
    try {
        return new Decimal(val);
    } catch {
        return new Decimal(def);
    }
};

const round2 = (d) => Number(toDec(d).toFixed(2));
const round3 = (d) => Number(toDec(d).toFixed(3));
const round4 = (d) => Number(toDec(d).toFixed(4));

/**
 * Compute calendar-day difference in Asia/Kolkata (+05:30) using server time.
 * Client clocks are completely ignored to prevent date-tampering fraud.
 */
const getDaysSincePurchaseIST = (purchaseDate, now = new Date()) => {
    const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
    const pIst = new Date(new Date(purchaseDate).getTime() + IST_OFFSET_MS);
    const nIst = new Date(new Date(now).getTime() + IST_OFFSET_MS);
    const pDay = Date.UTC(pIst.getUTCFullYear(), pIst.getUTCMonth(), pIst.getUTCDate());
    const nDay = Date.UTC(nIst.getUTCFullYear(), nIst.getUTCMonth(), nIst.getUTCDate());
    return Math.floor((nDay - pDay) / (1000 * 60 * 60 * 24));
};

/**
 * Reconstruct immutable billing-date snapshot for an order item (supports both
 * snapshotted items and legacy pre-snapshot orders without ever querying today's live rates).
 */
const resolveOrderItemSnapshot = (orderItem, orderDiscountTotal = 0, orderSubTotal = 0) => {
    const qty = Math.max(1, Number(orderItem.quantity || 1));
    const snap = (orderItem.pricingSnapshot && typeof orderItem.pricingSnapshot === 'object')
        ? orderItem.pricingSnapshot
        : {};
    const product = orderItem.product || {};
    const metalDetails = product.metalDetails || {};
    const stoneDetails = Array.isArray(snap.stoneDetailsSnapshot)
        ? snap.stoneDetailsSnapshot
        : (Array.isArray(product.stoneDetails) ? product.stoneDetails : []);

    const metalType = orderItem.metalType || metalDetails.metalType || null;
    const purity = orderItem.purity || metalDetails.purity || null;
    const isGold = String(metalType || '').trim().toLowerCase() === 'gold';

    const grossWeight = toDec(orderItem.grossWeight).gt(0)
        ? toDec(orderItem.grossWeight)
        : toDec(metalDetails.grossWeight || 0).times(qty);
    const netWeight = toDec(orderItem.netWeight).gt(0)
        ? toDec(orderItem.netWeight)
        : toDec(metalDetails.netWeight || 0).times(qty);
    const stoneWeight = toDec(orderItem.stoneWeight).gt(0)
        ? toDec(orderItem.stoneWeight)
        : toDec(stoneDetails.reduce((s, st) => s + Number(st.netWeight || 0), 0)).times(qty);

    // Billing-date rate is strictly from orderItem.billingMetalRate or legacy orderItem.metalRate
    const billingMetalRate = toDec(orderItem.billingMetalRate).gt(0)
        ? toDec(orderItem.billingMetalRate)
        : toDec(orderItem.metalRate || snap.rateUsed || snap.currentPurityRate || 0);

    const gstRate = toDec(orderItem.gstRate || product.gstRate || 3);
    const totalLinePaid = toDec(orderItem.totalPrice).gt(0)
        ? toDec(orderItem.totalPrice)
        : toDec(orderItem.unitPrice || 0).times(qty);

    const taxAmount = toDec(orderItem.taxAmount).gt(0)
        ? toDec(orderItem.taxAmount)
        : totalLinePaid.minus(totalLinePaid.dividedBy(new Decimal(1).plus(gstRate.dividedBy(100))));

    const diamondCarat = toDec(orderItem.diamondCarat).gt(0)
        ? toDec(orderItem.diamondCarat)
        : toDec(stoneDetails
            .filter(st => String(st.stoneType || '').toLowerCase() === 'diamond')
            .reduce((s, st) => s + (st.carat ? parseFloat(st.carat) : Number(st.netWeight || 0) / 0.2), 0)).times(qty);

    let metalValue = toDec(orderItem.metalValue);
    let diamondValue = toDec(orderItem.diamondValue);
    let otherStoneValue = toDec(orderItem.otherStoneValue);
    let makingCharges = toDec(orderItem.makingCharges);
    const makingDiscount = toDec(orderItem.makingDiscount || orderItem.discount || 0);
    const additionalCharges = toDec(orderItem.additionalCharges || 0);

    // Legacy fallback if snapshot columns were all 0 on pre-migration orders
    const preTaxPaid = Decimal.max(0, totalLinePaid.minus(taxAmount));
    if (metalValue.eq(0) && diamondValue.eq(0) && otherStoneValue.eq(0) && makingCharges.eq(0)) {
        if (isGold && netWeight.gt(0) && billingMetalRate.gt(0)) {
            metalValue = Decimal.min(preTaxPaid, netWeight.times(billingMetalRate));
        }
        const remAfterMetal = Decimal.max(0, preTaxPaid.minus(metalValue));
        if (diamondCarat.gt(0) && remAfterMetal.gt(0)) {
            const estDia = toDec(product.stoneCharges || 0).times(qty);
            diamondValue = estDia.gt(0) ? Decimal.min(remAfterMetal, estDia) : remAfterMetal;
        }
        makingCharges = Decimal.max(0, preTaxPaid.minus(metalValue).minus(diamondValue));
    }

    let invoiceDiscountShare = toDec(orderItem.invoiceDiscountShare || 0);
    if (invoiceDiscountShare.eq(0) && Number(orderDiscountTotal) > 0 && Number(orderSubTotal) > 0) {
        invoiceDiscountShare = preTaxPaid.dividedBy(orderSubTotal).times(orderDiscountTotal);
    }

    return {
        quantity: qty,
        returnedQty: Number(orderItem.returnedQty || 0),
        returnedWeight: toDec(orderItem.returnedWeight || 0),
        returnedDiamondCarat: toDec(orderItem.returnedDiamondCarat || 0),
        metalType,
        purity: purity ? String(purity).trim().toUpperCase() : null,
        isGold,
        grossWeight,
        netWeight,
        stoneWeight,
        billingMetalRate,
        metalValue,
        diamondCarat,
        diamondValue,
        otherStoneValue,
        makingCharges,
        makingDiscount,
        additionalCharges,
        invoiceDiscountShare,
        gstRate,
        taxAmount,
        totalLinePaid,
        stoneDetailsSnapshot: stoneDetails
    };
};

/**
 * Pure deterministic valuation for a single return line item.
 * NEVER accesses current GoldRate or DiamondRate tables.
 */
const calculateReturnItemValuation = (orderItem, returnInput, policy, orderContext = {}) => {
    const snap = resolveOrderItemSnapshot(
        orderItem,
        orderContext.discountTotal || 0,
        orderContext.subTotal || 0
    );

    const remainingQty = snap.quantity - snap.returnedQty;
    const remainingWeight = Decimal.max(0, snap.netWeight.minus(snap.returnedWeight));
    const remainingDiaCarat = Decimal.max(0, snap.diamondCarat.minus(snap.returnedDiamondCarat));

    if (remainingQty <= 0 && remainingWeight.lte(0.0001) && remainingDiaCarat.lte(0.0001)) {
        throw new Error(`Item ${orderItem.product?.name || orderItem.productId} has already been fully returned.`);
    }

    const reqQty = returnInput.returnedQty !== undefined ? Number(returnInput.returnedQty) : remainingQty;
    if (!Number.isInteger(reqQty) || reqQty <= 0 || reqQty > remainingQty) {
        throw new Error(`Invalid return quantity (${reqQty}) for ${orderItem.product?.name || orderItem.productId}. Remaining returnable qty: ${remainingQty}`);
    }

    const returnMode = String(returnInput.returnMode || (reqQty < snap.quantity ? 'PARTIAL_QTY' : 'FULL')).toUpperCase();
    const qtyRatio = toDec(reqQty).dividedBy(snap.quantity);

    // Determine gold weight being returned
    let returnedNetWeight = snap.netWeight.times(qtyRatio);
    if (returnInput.returnedNetWeight !== undefined && returnInput.returnedNetWeight !== null) {
        returnedNetWeight = toDec(returnInput.returnedNetWeight);
    }
    if (returnMode === 'DIAMOND_ONLY') {
        returnedNetWeight = new Decimal(0);
    }
    if (snap.isGold && snap.netWeight.gt(0)) {
        if (returnedNetWeight.lt(0) || returnedNetWeight.minus(remainingWeight).gt(0.001)) {
            throw new Error(`Return weight (${round3(returnedNetWeight)}g) exceeds remaining purchased weight (${round3(remainingWeight)}g).`);
        }
        returnedNetWeight = Decimal.min(remainingWeight, returnedNetWeight);
    }

    const returnedGrossWeight = (snap.netWeight.gt(0) && snap.grossWeight.gt(0))
        ? snap.grossWeight.times(returnedNetWeight.dividedBy(snap.netWeight))
        : snap.grossWeight.times(qtyRatio);

    // Determine diamond carat being returned
    let returnedDiamondCarat = snap.diamondCarat.times(qtyRatio);
    if (returnInput.returnedDiamondCarat !== undefined && returnInput.returnedDiamondCarat !== null) {
        returnedDiamondCarat = toDec(returnInput.returnedDiamondCarat);
    }
    if (returnMode === 'GOLD_ONLY') {
        returnedDiamondCarat = new Decimal(0);
    }
    if (snap.diamondCarat.gt(0)) {
        if (returnedDiamondCarat.lt(0) || returnedDiamondCarat.minus(remainingDiaCarat).gt(0.001)) {
            throw new Error(`Return diamond carat (${round3(returnedDiamondCarat)}ct) exceeds remaining purchased carat (${round3(remainingDiaCarat)}ct).`);
        }
        returnedDiamondCarat = Decimal.min(remainingDiaCarat, returnedDiamondCarat);
    }

    // Component ratios
    let goldRatio = snap.netWeight.gt(0) ? Decimal.min(1, returnedNetWeight.dividedBy(snap.netWeight)) : qtyRatio;
    let diamondRatio = snap.diamondCarat.gt(0) ? Decimal.min(1, returnedDiamondCarat.dividedBy(snap.diamondCarat)) : qtyRatio;

    if (returnMode === 'GOLD_ONLY') {
        diamondRatio = new Decimal(0);
    } else if (returnMode === 'DIAMOND_ONLY') {
        goldRatio = new Decimal(0);
    }

    // 1. Gold credit strictly at original billing-date valuation
    const goldCredit = snap.isGold ? snap.metalValue.times(goldRatio) : new Decimal(0);

    // 2. Diamond & precious stone credit strictly at original billing-date valuation
    const diamondCredit = snap.diamondValue.times(diamondRatio);

    const totalBaseComponentVal = snap.metalValue.plus(snap.diamondValue);
    let generalRatio = qtyRatio;
    if (returnMode === 'PARTIAL_WEIGHT' && snap.netWeight.gt(0)) {
        generalRatio = totalBaseComponentVal.gt(0)
            ? goldCredit.plus(diamondCredit).dividedBy(totalBaseComponentVal)
            : goldRatio;
    } else if (returnMode === 'GOLD_ONLY') {
        generalRatio = totalBaseComponentVal.gt(0) ? goldCredit.dividedBy(totalBaseComponentVal) : goldRatio;
    } else if (returnMode === 'DIAMOND_ONLY') {
        generalRatio = totalBaseComponentVal.gt(0) ? diamondCredit.dividedBy(totalBaseComponentVal) : diamondRatio;
    }

    const otherStoneCredit = (returnMode === 'GOLD_ONLY')
        ? new Decimal(0)
        : snap.otherStoneValue.times(returnMode === 'DIAMOND_ONLY' ? diamondRatio : generalRatio);

    // Determine exact returnedQty increment so partial-weight or component-only returns
    // on a qty=1 item keep the item open until remaining weight & carats reach 0.
    const postRemainingWeight = Decimal.max(0, remainingWeight.minus(returnedNetWeight));
    const postRemainingDia = Decimal.max(0, remainingDiaCarat.minus(returnedDiamondCarat));
    let qtyIncrement = reqQty;
    if (reqQty === remainingQty && (postRemainingWeight.gt(0.001) || postRemainingDia.gt(0.001))) {
        qtyIncrement = 0;
    }

    // 3. Making charges (100% refundable on undamaged returns; policy/condition configurable)
    const netMakingPaid = Decimal.max(0, snap.makingCharges.minus(snap.makingDiscount));
    const condition = String(returnInput.condition || 'GOOD').toUpperCase();
    let makingRefundRatio = new Decimal(1);
    if (policy?.makingChargeRefundPolicy === 'NON_REFUNDABLE') {
        makingRefundRatio = new Decimal(0);
    } else if (policy?.makingChargeRefundPolicy === 'PARTIAL_PERCENT') {
        makingRefundRatio = toDec(policy.makingRefundPercent || 0).dividedBy(100);
    }
    if (condition === 'DAMAGED' && returnInput.forfeitMakingOnDamage) {
        makingRefundRatio = new Decimal(0);
    }
    const makingCredit = netMakingPaid.times(generalRatio).times(makingRefundRatio);

    // 4. Additional charges & discount reversal
    const additionalCredit = snap.additionalCharges.times(generalRatio);
    const discountReversed = snap.invoiceDiscountShare.times(generalRatio);

    // 5. Inspection deductions (missing stones, weight loss, damage fee)
    const manualDeduction = Decimal.max(0, toDec(returnInput.deductionAmount || 0));

    const taxableCredit = Decimal.max(
        0,
        goldCredit
            .plus(diamondCredit)
            .plus(otherStoneCredit)
            .plus(makingCredit)
            .plus(additionalCredit)
            .minus(discountReversed)
            .minus(manualDeduction)
    );

    const taxCredit = taxableCredit.times(snap.gstRate).dividedBy(100);
    let netItemCredit = taxableCredit.plus(taxCredit);

    // Safety cap: total return credit for this item can never exceed original line paid * ratio
    const maxAllowedItemCredit = snap.totalLinePaid.times(Decimal.max(generalRatio, Decimal.max(goldRatio, diamondRatio)));
    if (netItemCredit.gt(maxAllowedItemCredit.plus(0.05))) {
        netItemCredit = maxAllowedItemCredit;
    }

    const returnedPureGoldGrams = (snap.isGold && snap.purity && returnedNetWeight.gt(0))
        ? toDec(toPureGoldGrams(returnedNetWeight.toNumber(), snap.purity))
        : new Decimal(0);

    return {
        productId: orderItem.productId,
        posOrderItemId: orderContext.channel === 'POS' ? orderItem.id : null,
        onlineOrderItemId: orderContext.channel === 'ONLINE' ? orderItem.id : null,
        returnMode,
        returnedQty: reqQty,
        qtyIncrement,
        returnedGrossWeight: round3(returnedGrossWeight),
        returnedNetWeight: round3(returnedNetWeight),
        returnedDiamondCarat: round3(returnedDiamondCarat),
        returnedPureGoldGrams: round4(returnedPureGoldGrams),
        originalPurity: snap.purity,
        originalMetalRate: round2(snap.billingMetalRate),
        isGold: snap.isGold,
        goldCredit: round2(goldCredit),
        diamondCredit: round2(diamondCredit.plus(otherStoneCredit)),
        makingCredit: round2(makingCredit),
        additionalCredit: round2(additionalCredit),
        discountReversed: round2(discountReversed),
        deductionAmount: round2(manualDeduction),
        taxCredit: round2(taxCredit),
        netItemCredit: round2(netItemCredit),
        condition,
        inspectedWeight: returnInput.inspectedWeight !== undefined && returnInput.inspectedWeight !== null ? round3(returnInput.inspectedWeight) : round3(returnedNetWeight),
        inspectedPurity: returnInput.inspectedPurity || snap.purity,
        inspectedBarcode: returnInput.inspectedBarcode || orderItem.product?.sku || orderItem.product?.tagId || null,
        missingStoneCount: Number(returnInput.missingStoneCount || 0),
        inspectionNotes: returnInput.inspectionNotes || null
    };
};

/**
 * Aggregate multi-item (and possibly multi-purity) return valuations into
 * CreditMemo rate-lock parameters + full INR breakdown so nothing is skipped.
 */
const aggregateReturnCreditMemoSpec = (evaluatedItems) => {
    let goldCreditAmount = new Decimal(0);
    let diamondCreditAmount = new Decimal(0);
    let makingCreditAmount = new Decimal(0);
    let additionalCreditAmount = new Decimal(0);
    let discountReversed = new Decimal(0);
    let deductionAmount = new Decimal(0);
    let taxAdjustmentAmount = new Decimal(0);
    let totalCreditAmount = new Decimal(0);
    let totalPureGoldGrams = new Decimal(0);

    const goldItems = [];
    const purityBucketsMap = new Map();

    for (const item of evaluatedItems) {
        goldCreditAmount = goldCreditAmount.plus(item.goldCredit);
        diamondCreditAmount = diamondCreditAmount.plus(item.diamondCredit);
        makingCreditAmount = makingCreditAmount.plus(item.makingCredit);
        additionalCreditAmount = additionalCreditAmount.plus(item.additionalCredit);
        discountReversed = discountReversed.plus(item.discountReversed);
        deductionAmount = deductionAmount.plus(item.deductionAmount);
        taxAdjustmentAmount = taxAdjustmentAmount.plus(item.taxCredit);
        totalCreditAmount = totalCreditAmount.plus(item.netItemCredit);

        if (item.isGold && item.returnedNetWeight > 0 && item.originalMetalRate > 0) {
            totalPureGoldGrams = totalPureGoldGrams.plus(item.returnedPureGoldGrams);
            const purityKey = String(item.originalPurity || '22K').trim().toUpperCase();
            goldItems.push(item);

            const existing = purityBucketsMap.get(purityKey) || {
                purity: purityKey,
                grams: new Decimal(0),
                amount: new Decimal(0)
            };
            existing.grams = existing.grams.plus(item.returnedNetWeight);
            existing.amount = existing.amount.plus(item.goldCredit);
            purityBucketsMap.set(purityKey, existing);
        }
    }

    // Build independent per-purity buckets WITHOUT forcing 14K/18K into 22K normalization
    const purityBuckets = Array.from(purityBucketsMap.values()).map(b => {
        const grams = round4(b.grams);
        const amount = round2(b.amount);
        const rate = b.grams.gt(0) ? round2(b.amount.dividedBy(b.grams)) : 0;
        return {
            purity: b.purity,
            grams,
            remainingGrams: grams,
            rate,
            amount,
            remainingAmount: amount
        };
    });

    let isRateLocked = false;
    let referencePurity = null;
    let lockedGoldRate = 0;
    let lockedGrams = 0;
    const lockedPureGrams = round4(totalPureGoldGrams);

    if (purityBuckets.length > 0) {
        isRateLocked = true;
        if (purityBuckets.length === 1) {
            // Single purity (14K, 18K, or 22K): keep exact original purity and billing rate
            referencePurity = purityBuckets[0].purity;
            lockedGrams = purityBuckets[0].grams;
            lockedGoldRate = purityBuckets[0].rate;
        } else {
            // Multiple purities (e.g. 14K+18K+22K): preserve independent buckets, do NOT normalize to 22K
            referencePurity = purityBuckets.map(b => b.purity).join('+');
            lockedGrams = round4(purityBuckets.reduce((s, b) => s + b.grams, 0));
            lockedGoldRate = lockedGrams > 0 ? round2(goldCreditAmount.dividedBy(lockedGrams)) : 0;
        }
    }

    const totalTax = round2(taxAdjustmentAmount);
    const cgstAdj = round2(totalTax / 2);
    const sgstAdj = round2(totalTax - cgstAdj);
    return {
        goldCreditAmount: round2(goldCreditAmount),
        diamondCreditAmount: round2(diamondCreditAmount),
        makingCreditAmount: round2(makingCreditAmount),
        additionalCreditAmount: round2(additionalCreditAmount),
        discountReversed: round2(discountReversed),
        deductionAmount: round2(deductionAmount),
        taxAdjustmentAmount: totalTax,
        cgstAdjustment: cgstAdj,
        sgstAdjustment: sgstAdj,
        igstAdjustment: 0,
        totalCreditAmount: round2(totalCreditAmount),
        isRateLocked,
        referencePurity,
        lockedGoldRate,
        lockedGrams,
        lockedPureGrams,
        purityBuckets
    };
};

module.exports = {
    getDaysSincePurchaseIST,
    resolveOrderItemSnapshot,
    calculateReturnItemValuation,
    aggregateReturnCreditMemoSpec,
    round2,
    round3,
    round4
};
