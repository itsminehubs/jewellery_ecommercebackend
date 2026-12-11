const { asyncHandler } = require('../../middlewares/error.middleware');
const ApiResponse = require('../../utils/ApiResponse');
const salesReturnService = require('./salesReturn.service');

const getPolicy = asyncHandler(async (req, res) => {
    const shopId = req.query.storeId || req.headers['x-shop-id'] || null;
    const policy = await salesReturnService.getPolicy(shopId);
    ApiResponse.success(policy, 'Return policy fetched successfully').send(res);
});

const updatePolicy = asyncHandler(async (req, res) => {
    const shopId = req.body.storeId || req.query.storeId || req.headers['x-shop-id'] || null;
    const policy = await salesReturnService.updatePolicy(shopId, req.body, req.user.id);
    ApiResponse.success(policy, 'Return policy updated successfully').send(res);
});

const lookupInvoice = asyncHandler(async (req, res) => {
    const currentStoreId = req.headers['x-shop-id'] || req.query.storeId || null;
    const data = await salesReturnService.lookupInvoiceForReturn({
        invoiceNumber: req.query.invoiceNumber || req.query.orderNumber,
        phone: req.query.phone,
        channel: req.query.channel,
        currentStoreId
    });
    ApiResponse.success(data, 'Invoice lookup completed').send(res);
});

const previewReturn = asyncHandler(async (req, res) => {
    const currentStoreId = req.headers['x-shop-id'] || req.body.storeId || null;
    const preview = await salesReturnService.previewReturn(req.body, currentStoreId);
    ApiResponse.success(preview, 'Return valuation preview calculated').send(res);
});

const createReturn = asyncHandler(async (req, res) => {
    const currentStoreId = req.headers['x-shop-id'] || req.body.storeId || null;
    const result = await salesReturnService.createReturn(req.body, req.user, currentStoreId);
    const statusCode = result.deduplicated ? 200 : 201;
    const msg = result.deduplicated
        ? 'Duplicate request detected: returning existing Sales Return & Credit Memo.'
        : '7-Day Return processed and rate-locked Credit Memo issued.';
    new ApiResponse(statusCode, result, msg).send(res);
});

const inspectReturn = asyncHandler(async (req, res) => {
    const updated = await salesReturnService.inspectReturn(req.params.id, req.body, req.user);
    ApiResponse.success(updated, 'Inspection disposition recorded').send(res);
});

const cancelReturn = asyncHandler(async (req, res) => {
    const cancelled = await salesReturnService.cancelReturn(req.params.id, req.body.reason, req.user);
    ApiResponse.success(cancelled, 'Sales Return cancelled and reversed').send(res);
});

const sendManagementOtp = asyncHandler(async (req, res) => {
    const result = await salesReturnService.requestReturnManagementOtp(req.body, req.user);
    ApiResponse.success(result, 'Management authorization OTP sent successfully').send(res);
});

const verifyManagementOtp = asyncHandler(async (req, res) => {
    const result = await salesReturnService.verifyReturnManagementOtp(req.body, req.user);
    ApiResponse.success(result, 'Management authorization OTP verified').send(res);
});

const getReturns = asyncHandler(async (req, res) => {
    const storeId = req.query.storeId || req.headers['x-shop-id'] || null;
    const result = await salesReturnService.getReturns({
        ...req.query,
        storeId: req.query.allStores === 'true' ? null : storeId
    });
    ApiResponse.success(result, 'Sales returns fetched successfully').send(res);
});

const getReturnById = asyncHandler(async (req, res) => {
    const data = await salesReturnService.getReturnById(req.params.id);
    ApiResponse.success(data, 'Sales return details fetched').send(res);
});

module.exports = {
    getPolicy,
    updatePolicy,
    lookupInvoice,
    previewReturn,
    createReturn,
    inspectReturn,
    cancelReturn,
    sendManagementOtp,
    verifyManagementOtp,
    getReturns,
    getReturnById
};
