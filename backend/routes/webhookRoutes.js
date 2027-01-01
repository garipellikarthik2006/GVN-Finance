const express = require('express');
const webhookController = require('../controllers/webhookController');

const router = express.Router();

// Raw JSON body preserved for exact HMAC-SHA256 signature verification
router.post('/razorpay', express.raw({ type: 'application/json', limit: '1mb' }), webhookController.handleRazorpayWebhook);

module.exports = router;
