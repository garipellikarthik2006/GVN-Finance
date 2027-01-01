const express = require('express');
const loanController = require('../controllers/loanController');
const { protect } = require('../middleware/authMiddleware');
const { requireRole } = require('../middleware/roleMiddleware');
const { idempotencyGuard } = require('../middleware/idempotencyMiddleware');

const router = express.Router();

router.use(protect);

router.post('/calculate', loanController.calculatePreview);
router.post('/disbursement/create-order', requireRole('admin'), loanController.createDisbursementOrder);
router.post('/disbursement/request-otp', requireRole('admin'), loanController.requestPayoutOtp);
router.post('/approve', requireRole('admin'), idempotencyGuard, loanController.approveLoan);
router.post('/:id/accept-agreement', loanController.acceptAgreement);
router.post('/:id/esign/initiate', loanController.initiateLoanEsign);
router.get('/:id/agreement', loanController.downloadAgreementPdf);
router.post('/:id/activate', requireRole('admin'), idempotencyGuard, loanController.activateLoan);
router.get('/', loanController.listLoans);
router.get('/:id', loanController.getLoanById);

module.exports = router;
