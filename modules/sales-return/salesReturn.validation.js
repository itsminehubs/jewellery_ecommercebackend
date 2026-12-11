const Joi = require('joi');

const returnItemSchema = Joi.object({
    orderItemId: Joi.string().optional(),
    itemId: Joi.string().optional(),
    returnMode: Joi.string().valid('FULL', 'PARTIAL_QTY', 'PARTIAL_WEIGHT', 'GOLD_ONLY', 'DIAMOND_ONLY').default('FULL'),
    returnedQty: Joi.number().integer().min(1).optional(),
    returnedNetWeight: Joi.number().min(0).optional(),
    returnedDiamondCarat: Joi.number().min(0).optional(),
    condition: Joi.string().valid('GOOD', 'DAMAGED', 'MISSING_STONE', 'WEIGHT_MISMATCH', 'PURITY_MISMATCH', 'BARCODE_MISMATCH').default('GOOD'),
    inspectedWeight: Joi.number().min(0).allow(null).optional(),
    inspectedPurity: Joi.string().allow('', null).optional(),
    inspectedBarcode: Joi.string().allow('', null).optional(),
    missingStoneCount: Joi.number().integer().min(0).default(0),
    deductionAmount: Joi.number().min(0).default(0),
    forfeitMakingOnDamage: Joi.boolean().default(false),
    requestedDisposition: Joi.string().valid('PENDING', 'APPROVED_RESTOCK', 'QUARANTINED', 'SENT_FOR_REPAIR', 'SENT_FOR_MELTING').optional(),
    inspectionNotes: Joi.string().allow('', null).optional()
}).or('orderItemId', 'itemId');

const previewReturn = {
    body: Joi.object({
        channel: Joi.string().valid('POS', 'ONLINE').default('POS'),
        orderId: Joi.string().optional(),
        posOrderId: Joi.string().optional(),
        onlineOrderId: Joi.string().optional(),
        orderNumber: Joi.string().optional(),
        customerId: Joi.string().allow('', null).optional(),
        items: Joi.array().items(returnItemSchema).min(1).required()
    }).or('orderId', 'posOrderId', 'onlineOrderId', 'orderNumber')
};

const createReturn = {
    body: Joi.object({
        idempotencyKey: Joi.string().min(6).max(128).required(),
        channel: Joi.string().valid('POS', 'ONLINE').default('POS'),
        orderId: Joi.string().optional(),
        posOrderId: Joi.string().optional(),
        onlineOrderId: Joi.string().optional(),
        orderNumber: Joi.string().optional(),
        customerId: Joi.string().allow('', null).optional(),
        storeId: Joi.string().allow('', null).optional(),
        refundMethod: Joi.string().valid('CREDIT_MEMO', 'credit_memo').default('CREDIT_MEMO'),
        approveInspectionNow: Joi.boolean().default(false),
        notes: Joi.string().allow('', null).optional(),
        overrideReason: Joi.string().allow('', null).optional(),
        managementOtp: Joi.string().allow('', null).optional(),
        managerOverride: Joi.object({
            phoneOrEmail: Joi.string().required(),
            password: Joi.string().required()
        }).optional(),
        items: Joi.array().items(returnItemSchema).min(1).required()
    }).or('orderId', 'posOrderId', 'onlineOrderId', 'orderNumber')
};

const inspectReturn = {
    body: Joi.object({
        items: Joi.array().items(Joi.object({
            returnItemId: Joi.string().required(),
            inspectionStatus: Joi.string().valid('APPROVED_RESTOCK', 'QUARANTINED', 'SENT_FOR_REPAIR', 'SENT_FOR_MELTING', 'REJECTED').required(),
            condition: Joi.string().valid('GOOD', 'DAMAGED', 'MISSING_STONE', 'WEIGHT_MISMATCH', 'PURITY_MISMATCH', 'BARCODE_MISMATCH').optional(),
            inspectedWeight: Joi.number().min(0).optional(),
            inspectedPurity: Joi.string().allow('', null).optional(),
            inspectedBarcode: Joi.string().allow('', null).optional(),
            missingStoneCount: Joi.number().integer().min(0).optional(),
            inspectionNotes: Joi.string().allow('', null).optional()
        })).min(1).required()
    })
};

const cancelReturn = {
    body: Joi.object({
        reason: Joi.string().min(3).max(500).required()
    })
};

const updatePolicy = {
    body: Joi.object({
        storeId: Joi.string().allow('', null).optional(),
        returnWindowDays: Joi.number().integer().min(1).max(90).optional(),
        makingChargeRefundPolicy: Joi.string().valid('FULL', 'PARTIAL_PERCENT', 'NON_REFUNDABLE').optional(),
        makingRefundPercent: Joi.number().min(0).max(100).optional(),
        allowCrossBranchReturn: Joi.boolean().optional(),
        allowOnlineToStoreReturn: Joi.boolean().optional(),
        allowReturnMemoOnGold: Joi.boolean().optional(),
        allowReturnMemoOnDiamond: Joi.boolean().optional(),
        creditMemoValidityDays: Joi.number().integer().min(7).max(3650).optional()
    })
};

const sendManagementOtp = {
    body: Joi.object({
        orderId: Joi.string().optional(),
        posOrderId: Joi.string().optional(),
        onlineOrderId: Joi.string().optional(),
        orderNumber: Joi.string().optional(),
        channel: Joi.string().valid('POS', 'ONLINE').default('POS')
    }).or('orderId', 'posOrderId', 'onlineOrderId', 'orderNumber')
};

const verifyManagementOtp = {
    body: Joi.object({
        orderId: Joi.string().optional(),
        posOrderId: Joi.string().optional(),
        onlineOrderId: Joi.string().optional(),
        orderNumber: Joi.string().optional(),
        channel: Joi.string().valid('POS', 'ONLINE').default('POS'),
        otp: Joi.string().min(4).max(12).required()
    }).or('orderId', 'posOrderId', 'onlineOrderId', 'orderNumber')
};

module.exports = {
    previewReturn,
    createReturn,
    inspectReturn,
    cancelReturn,
    updatePolicy,
    sendManagementOtp,
    verifyManagementOtp
};
