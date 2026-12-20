const express = require('express');
const paymentController = require('../controllers/paymentController');
const onlinePaymentController = require('../controllers/onlinePaymentController');
const { protect } = require('../middleware/authMiddleware');
const { requireRole } = require('../middleware/roleMiddleware');

const router = express.Router();

router.use(protect);

// Ledger & Manual Recording
router.post('/record', requireRole('admin'), paymentController.recordPaymentHandler);
router.post('/:transactionId/reverse', requireRole('admin'), paymentController.reversePaymentHandler);
router.get('/transactions', paymentController.listTransactionsHandler);
router.get('/transactions/:id/receipt', paymentController.downloadReceiptHandler);
router.get('/calendar', paymentController.getCalendarEventsHandler);

// Online Payment Checkout (Borrower -> Admin)
router.get('/gateway-status', onlinePaymentController.getGatewayStatusHandler);
router.post('/online/create-order', onlinePaymentController.createOnlinePaymentOrder);
router.post('/online/verify', onlinePaymentController.verifyOnlinePaymentOrder);

// AutoPay e-Mandate (Trust Gate + Automated Collection)
router.get('/autopay', onlinePaymentController.listAutoPayMandates);
router.post('/autopay/authorize', onlinePaymentController.authorizeAutoPay);
router.patch('/autopay/:id/status', onlinePaymentController.updateAutoPayStatus);
router.post('/autopay/collect', requireRole('admin'), onlinePaymentController.collectViaAutoPay);

module.exports = router;
