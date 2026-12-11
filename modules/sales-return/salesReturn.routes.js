const express = require('express');
const router = express.Router();
const controller = require('./salesReturn.controller');
const validation = require('./salesReturn.validation');
const { authenticate } = require('../../middlewares/auth.middleware');
const { checkAnyPermission, checkPermission } = require('../../middlewares/rbac.middleware');
const validate = require('../../middlewares/validate.middleware');
const { PERMISSIONS } = require('../../utils/constants');

router.use(authenticate);

// Return Policy Configuration
router.get('/policy', checkAnyPermission([PERMISSIONS.POS_BILLING, PERMISSIONS.ORDER_REFUND, PERMISSIONS.ORDER_VIEW_ALL, PERMISSIONS.ORDER_VIEW_STORE]), controller.getPolicy);
router.put('/policy', checkAnyPermission([PERMISSIONS.CONFIGURE_GLOBAL_SETTINGS, PERMISSIONS.ORDER_REFUND]), validate(validation.updatePolicy), controller.updatePolicy);

// Invoice Lookup & Valuation Preview
router.get('/lookup-invoice', checkAnyPermission([PERMISSIONS.POS_BILLING, PERMISSIONS.ORDER_REFUND, PERMISSIONS.ORDER_VIEW_ALL, PERMISSIONS.ORDER_VIEW_STORE]), controller.lookupInvoice);
router.post('/preview', checkAnyPermission([PERMISSIONS.POS_BILLING, PERMISSIONS.ORDER_REFUND]), validate(validation.previewReturn), controller.previewReturn);

// Management OTP authorization for returns beyond 7-day policy
router.post('/send-management-otp', checkAnyPermission([PERMISSIONS.POS_BILLING, PERMISSIONS.ORDER_REFUND]), validate(validation.sendManagementOtp), controller.sendManagementOtp);
router.post('/verify-management-otp', checkAnyPermission([PERMISSIONS.POS_BILLING, PERMISSIONS.ORDER_REFUND]), validate(validation.verifyManagementOtp), controller.verifyManagementOtp);

// Create & List Returns
router.get('/', checkAnyPermission([PERMISSIONS.POS_BILLING, PERMISSIONS.ORDER_REFUND, PERMISSIONS.ORDER_VIEW_ALL, PERMISSIONS.ORDER_VIEW_STORE]), controller.getReturns);
router.post('/', checkAnyPermission([PERMISSIONS.POS_BILLING, PERMISSIONS.ORDER_REFUND]), validate(validation.createReturn), controller.createReturn);
router.get('/:id', checkAnyPermission([PERMISSIONS.POS_BILLING, PERMISSIONS.ORDER_REFUND, PERMISSIONS.ORDER_VIEW_ALL, PERMISSIONS.ORDER_VIEW_STORE]), controller.getReturnById);

// QC Inspection & Authorized Cancellation
router.post('/:id/inspect', checkAnyPermission([PERMISSIONS.ORDER_REFUND, PERMISSIONS.STOCK_MANAGE, PERMISSIONS.POS_OVERRIDE_BILL]), validate(validation.inspectReturn), controller.inspectReturn);
router.post('/:id/cancel', checkAnyPermission([PERMISSIONS.ORDER_REFUND, PERMISSIONS.POS_OVERRIDE_BILL]), validate(validation.cancelReturn), controller.cancelReturn);

module.exports = router;
