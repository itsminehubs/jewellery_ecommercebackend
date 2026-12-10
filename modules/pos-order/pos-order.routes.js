const express = require('express');
const router = express.Router();
const posOrderController = require('./pos-order.controller');
const { authenticate } = require('../../middlewares/auth.middleware');
const { checkAnyPermission } = require('../../middlewares/rbac.middleware');
const { PERMISSIONS } = require('../../utils/constants');

router.use(authenticate); // All POS routes require authentication
const posAccess = checkAnyPermission([
    PERMISSIONS.POS_BILLING,
    PERMISSIONS.POS_ACCESS_ALL,
    PERMISSIONS.POS_ACCESS_ASSIGNED,
    PERMISSIONS.ORDER_VIEW_ALL,
    PERMISSIONS.ORDER_VIEW_STORE,
    PERMISSIONS.ORDER_REFUND
]);
router.use(posAccess);

router.post('/', posOrderController.createOrder);
router.post('/calculate-cart', posOrderController.calculateCart);
router.get('/store', posOrderController.getStoreOrders);
router.get('/', posOrderController.getStoreOrders);
router.get('/analytics', posOrderController.getStoreAnalytics);
router.get('/check-utr', posOrderController.checkUtr);
router.get('/:id', posOrderController.getOrderById);
router.put('/:id', posOrderController.updateOrder);
router.post('/:id/return', checkAnyPermission([PERMISSIONS.POS_BILLING, PERMISSIONS.ORDER_REFUND]), posOrderController.processReturn);

module.exports = router;
