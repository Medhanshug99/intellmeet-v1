const express = require('express');
const { createOrder, verifyPayment } = require('../controllers/payment.controller.js');
const { requireAuth } = require('../middlewares/auth.middleware.js');

const router = express.Router();

router.post('/create-order', requireAuth, createOrder);
router.post('/verify', requireAuth, verifyPayment);

module.exports = router;
