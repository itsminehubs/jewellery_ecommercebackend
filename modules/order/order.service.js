const { sendEmail } = require('../../jobs/email.job');
const { generateOrderConfirmationEmail } = require('../../utils/emailTemplates');
const prisma = require('../../config/prisma');
const loyaltyService = require('../user/loyalty.service');
const couponService = require('../coupon/coupon.service');
const inventoryService = require('../product/inventory.service');
const ApiError = require('../../utils/ApiError');
const logger = require('../../utils/logger');
const { generateInvoiceNumber } = require('../../utils/invoiceNumberGenerator');

const createOrder = async (userId, orderData) => {
    return await prisma.$transaction(async (tx) => {
        if (!orderData.items || orderData.items.length === 0) {
            throw ApiError.badRequest('Order items are required');
        }

        let subtotal = 0;
        let totalTax = 0;
        const orderItemsData = [];

        for (const cartItem of orderData.items) {
            const product = await tx.product.findUnique({
                where: { id: cartItem.product },
                include: { metalDetails: true, stoneDetails: true }
            });

            if (!product) {
                throw ApiError.badRequest('Product not found');
            }

            if (product.stock < cartItem.quantity) {
                throw ApiError.badRequest(`${product.name} is out of stock`);
            }

            const price = product.finalPrice ? Number(product.finalPrice) : Number(product.price);
            const itemGrossTotal = price * cartItem.quantity;

            // finalPrice already includes GST. We need to extract the pre-tax amount and the tax amount.
            const itemGstRate = Number(product.gstRate || 3);
            // itemGrossTotal = itemSubtotal * (1 + itemGstRate/100)
            const itemSubtotal = itemGrossTotal / (1 + (itemGstRate / 100));
            const itemTax = itemGrossTotal - itemSubtotal;

            subtotal += itemSubtotal;
            totalTax += itemTax;

            const metalType = product.metalDetails?.metalType || null;
            const purity = product.metalDetails?.purity || null;
            const grossWeight = Number(product.metalDetails?.grossWeight || 0);
            const netWeight = Number(product.metalDetails?.netWeight || 0);
            const stoneDetails = Array.isArray(product.stoneDetails) ? product.stoneDetails : [];
            const stoneWeight = stoneDetails.reduce((s, st) => s + Number(st.netWeight || 0), 0);
            const diamondStones = stoneDetails.filter(st => String(st.stoneType || '').toLowerCase() === 'diamond');
            const diamondCarat = diamondStones.reduce((s, st) => s + (st.carat ? parseFloat(st.carat) : Number(st.netWeight || 0) / 0.2), 0);

            let billingMetalRate = 0;
            if (metalType && purity) {
                const rateDoc = await tx.goldRate.findFirst({
                    where: { metal: metalType.toLowerCase(), purity: { equals: purity, mode: 'insensitive' } },
                    orderBy: [{ effectiveDate: 'desc' }, { createdAt: 'desc' }]
                });
                billingMetalRate = rateDoc ? Number(rateDoc.ratePerGram) : 0;
            }
            const wastagePct = Number(product.wastage || 0);
            const metalValue = Number(((netWeight * (1 + wastagePct / 100)) * billingMetalRate * cartItem.quantity).toFixed(2));

            let diamondValue = 0;
            let otherStoneValue = 0;
            for (const st of stoneDetails) {
                const isDia = String(st.stoneType || '').toLowerCase() === 'diamond';
                let rate = Number(st.rate || 0);
                if (isDia) {
                    const diaDoc = await tx.diamondRate.findFirst({
                        where: { cut: st.cut || 'All', color: st.color || 'All', clarity: st.clarity || 'All' },
                        orderBy: { effectiveDate: 'desc' }
                    }) || await tx.diamondRate.findFirst({
                        where: { cut: 'All', color: 'All', clarity: 'All' },
                        orderBy: { effectiveDate: 'desc' }
                    });
                    if (diaDoc) rate = Number(diaDoc.ratePerCarat);
                    const carats = st.carat ? parseFloat(st.carat) : (Number(st.netWeight || 0) / 0.2);
                    diamondValue += carats * rate;
                } else {
                    const carats = st.carat ? parseFloat(st.carat) : 0;
                    otherStoneValue += carats > 0 ? carats * rate : Number(st.netWeight || 0) * rate;
                }
            }
            if (Number(product.stoneCharges || 0) > 0 && diamondValue === 0 && otherStoneValue === 0) {
                otherStoneValue = Number(product.stoneCharges);
            }
            diamondValue = Number((diamondValue * cartItem.quantity).toFixed(2));
            otherStoneValue = Number((otherStoneValue * cartItem.quantity).toFixed(2));

            const rawMaking = product.makingChargeType === 'per_gram'
                ? Number(product.makingCharges || 0) * netWeight * cartItem.quantity
                : Number(product.makingCharges || 0) * cartItem.quantity;
            const makingDisc = Number((rawMaking * (Number(product.discount || 0) / 100)).toFixed(2));

            orderItemsData.push({
                productId: product.id,
                name: product.name,
                image: '',
                quantity: cartItem.quantity,
                price: price,
                costPrice: product.purchasePrice ? Number(product.purchasePrice) : 0,
                gstRate: itemGstRate,
                taxAmount: Number(itemTax.toFixed(2)),
                metalType,
                purity,
                grossWeight: Number((grossWeight * cartItem.quantity).toFixed(3)),
                netWeight: Number((netWeight * cartItem.quantity).toFixed(3)),
                stoneWeight: Number((stoneWeight * cartItem.quantity).toFixed(3)),
                billingMetalRate,
                metalValue,
                diamondCarat: Number((diamondCarat * cartItem.quantity).toFixed(3)),
                diamondValue,
                otherStoneValue,
                makingCharges: Number(rawMaking.toFixed(2)),
                makingDiscount: makingDisc,
                itemSubtotal: Number(itemSubtotal.toFixed(2)),
                pricingSnapshot: {
                    unitGrossWeight: grossWeight,
                    unitNetWeight: netWeight,
                    unitStoneWeight: stoneWeight,
                    wastage: wastagePct,
                    makingChargeType: product.makingChargeType,
                    unitMakingCharges: Number(product.makingCharges || 0),
                    discountPercent: Number(product.discount || 0),
                    stoneDetailsSnapshot: stoneDetails
                }
            });

            await inventoryService.updateStock(product.id, -cartItem.quantity, {
                type: 'sale',
                action: 'ITEM_SOLD',
                performedBy: userId,
                tx,
                notes: 'Online Store Sale'
            });
        }

        let discount = 0;
        if (orderData.couponCode) {
            // Validate and calculate discount
            const coupon = await tx.coupon.findUnique({ where: { code: orderData.couponCode } });
            if (!coupon) throw ApiError.badRequest('Invalid coupon code');

            // Simplified discount calculation for Prisma
            if (coupon.discountType === 'percentage') {
                discount = subtotal * (Number(coupon.discountValue) / 100);
            } else {
                discount = Number(coupon.discountValue);
            }
            if (coupon.maxDiscount && discount > Number(coupon.maxDiscount)) {
                discount = Number(coupon.maxDiscount);
            }

            await tx.coupon.update({
                where: { id: coupon.id },
                data: { usageCount: { increment: 1 } }
            });
        }

        const shippingCost = orderData.shippingCost || 0;
        const total = subtotal + totalTax + shippingCost - discount;

        if (total >= 200000 && !orderData.customerPan) {
            throw ApiError.badRequest('PAN number is required for orders above ₹2,00,000');
        }
        if (orderData.customerPan && !/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/.test(orderData.customerPan)) {
            throw ApiError.badRequest('Invalid PAN card format. It should be like ABCDE1234F');
        }

        // Generate Order Number (Format: CS-INV-001)
        const orderNumber = await generateInvoiceNumber(tx);

        const order = await tx.order.create({
            data: {
                orderNumber,
                userId: userId,
                customerPan: orderData.customerPan || null,
                customerGst: orderData.customerGst || null,
                orderStatus: 'pending',
                paymentStatus: 'pending',
                paymentMethod: orderData.paymentMethod || 'COD',
                subTotal: subtotal,
                taxTotal: totalTax,
                shippingCost: shippingCost,
                discountTotal: discount,
                grandTotal: total,
                shippingAddressId: typeof orderData.shippingAddress === 'string' ? orderData.shippingAddress : orderData.shippingAddress?.id,
                items: {
                    create: orderItemsData.map(item => ({
                        productId: item.productId,
                        quantity: item.quantity,
                        unitPrice: item.price,
                        totalPrice: (item.price * item.quantity) + item.taxAmount,
                        metalType: item.metalType,
                        purity: item.purity,
                        grossWeight: item.grossWeight,
                        netWeight: item.netWeight,
                        stoneWeight: item.stoneWeight,
                        billingMetalRate: item.billingMetalRate,
                        metalValue: item.metalValue,
                        diamondCarat: item.diamondCarat,
                        diamondValue: item.diamondValue,
                        otherStoneValue: item.otherStoneValue,
                        makingCharges: item.makingCharges,
                        makingDiscount: item.makingDiscount,
                        invoiceDiscountShare: subtotal > 0 ? Number(((item.itemSubtotal / subtotal) * discount).toFixed(2)) : 0,
                        gstRate: item.gstRate,
                        taxAmount: item.taxAmount,
                        pricingSnapshot: item.pricingSnapshot
                    }))
                }
            },
            include: { items: true }
        });

        // Clear user cart (assuming cart logic is separate or user model has it, in Prisma it's Cart model usually)
        await tx.cartItem.deleteMany({ where: { userId: userId } });

        logger.info(`Order created: ${order.id}`);

        if (order.paymentMethod === 'COD' || order.paymentMethod === 'cod') {
            try {
                const user = await tx.user.findUnique({ where: { id: userId } });
                const fullOrderForEmail = await tx.order.findUnique({
                    where: { id: order.id },
                    include: {
                        shippingAddress: true,
                        items: {
                            include: {
                                product: {
                                    include: {
                                        metalDetails: true,
                                        stoneDetails: true,
                                        images: true
                                    }
                                }
                            }
                        }
                    }
                });
                
                if (user && user.email) {
                    const emailContent = generateOrderConfirmationEmail(fullOrderForEmail, user);
                    sendEmail({
                        to: user.email,
                        emailType: 'customer',
                        subject: emailContent.subject,
                        text: emailContent.text,
                        html: emailContent.html
                    }).catch(e => logger.error(`Order Confirmation Email error: ${e.message}`));
                }
            } catch (err) {
                logger.error(`Failed to send order email: ${err.message}`);
            }
        }

        return order;
    });
};

const getUserOrders = async (userId, options = {}) => {
    const page = parseInt(options.page, 10) || 1;
    const limit = parseInt(options.limit, 10) || 20;
    const skip = (page - 1) * limit;

    const orders = await prisma.order.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: { items: { include: { product: { include: { images: true } } } } }
    });

    const total = await prisma.order.count({ where: { userId } });

    return { orders, total, page, limit };
};

const getOrderById = async (orderId, userId) => {
    const order = await prisma.order.findFirst({
        where: { id: orderId, userId },
        include: { items: { include: { product: { include: { images: true } } } } }
    });
    if (!order) throw ApiError.notFound('Order not found');
    return order;
};

const updateOrderStatus = async (orderId, status, note = '') => {
    const order = await prisma.order.findUnique({ where: { id: orderId } });
    if (!order) throw ApiError.notFound('Order not found');

    const updateData = { orderStatus: status };
    if (status === 'DELIVERED' || status === 'delivered') updateData.deliveredAt = new Date();

    const updatedOrder = await prisma.order.update({
        where: { id: orderId },
        data: updateData
    });

    logger.info(`Order ${orderId} status updated to ${status}`);

    return updatedOrder;
};

const cancelOrder = async (orderId, userId, reason) => {
    return await prisma.$transaction(async (tx) => {
        const order = await tx.order.findFirst({
            where: { id: orderId, userId },
            include: { items: true }
        });

        if (!order) throw ApiError.notFound('Order not found');

        if (['SHIPPED', 'shipped', 'DELIVERED', 'delivered'].includes(order.orderStatus)) {
            throw ApiError.badRequest('Cannot cancel shipped or delivered orders');
        }

        const updatedOrder = await tx.order.update({
            where: { id: orderId },
            data: {
                orderStatus: 'cancelled',
                cancelReason: reason
            }
        });

        // Restore stock on cancellation
        for (const item of order.items) {
            await inventoryService.updateStock(item.productId, item.quantity, {
                type: 'refund',
                action: 'ORDER_CANCELLED',
                referenceId: order.id,
                performedBy: userId,
                notes: `Order ${order.id} cancelled by user`,
                tx
            });
        }

        logger.info(`Order cancelled and stock restored: ${orderId}`);

        // Deduct loyalty points on cancellation
        if (loyaltyService.deductPointsPrisma) {
            await loyaltyService.deductPointsPrisma(userId, order.grandTotal, tx);
        }

        return updatedOrder;
    });
};

const deleteOrder = async (orderId, userId) => {
    return await prisma.$transaction(async (tx) => {
        const order = await tx.order.findFirst({
            where: { id: orderId, userId },
            include: { items: true }
        });

        if (!order) {
            throw ApiError.notFound('Order not found');
        }

        if (order.paymentStatus === 'PAID' || order.paymentStatus === 'COMPLETED') {
            throw ApiError.badRequest('Paid order cannot be deleted');
        }

        // Restore product stock
        for (const item of order.items) {
            await inventoryService.updateStock(item.productId, item.quantity, {
                type: 'adjustment',
                action: 'PAYMENT_FAILURE_RESTORE',
                referenceId: order.id,
                performedBy: userId,
                notes: 'Payment failed, restoring stock',
                tx
            });
        }

        await tx.order.delete({ where: { id: orderId } });
        logger.info(`Order deleted due to payment failure: ${orderId}`);
    });
};

const verifyPrice = async (items) => {
    let subtotal = 0;
    let totalTax = 0;

    for (const item of items) {
        const product = await prisma.product.findUnique({ where: { id: item.product } });
        if (!product) throw ApiError.notFound('Product not found');

        const price = product.finalPrice ? Number(product.finalPrice) : Number(product.price);
        const itemGrossTotal = price * item.quantity;
        
        const itemGstRate = product.gstRate || 3;
        const itemSubtotal = itemGrossTotal / (1 + (itemGstRate / 100));
        const itemTax = itemGrossTotal - itemSubtotal;

        subtotal += itemSubtotal;
        totalTax += itemTax;
    }

    const shippingCost = subtotal > 2999 ? 0 : 0;
    const total = subtotal + totalTax + shippingCost;

    return { subtotal, tax: totalTax, shippingCost, total };
};

module.exports = {
    createOrder,
    verifyPrice,
    getUserOrders,
    getOrderById,
    updateOrderStatus,
    cancelOrder,
    deleteOrder,
};