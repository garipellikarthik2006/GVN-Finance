const express = require('express');
const loanController = require('../controllers/loanController');
const { protect } = require('../middleware/authMiddleware');
const { requireRole } = require('../middleware/roleMiddleware');

const router = express.Router();

router.use(protect);

router.post('/calculate', loanController.calculatePreview);
router.post('/disbursement/create-order', requireRole('admin'), loanController.createDisbursementOrder);
router.post('/approve', requireRole('admin'), loanController.approveLoan);
router.post('/:id/accept-agreement', loanController.acceptAgreement);
router.get('/:id/agreement', loanController.downloadAgreementPdf);
router.post('/:id/activate', requireRole('admin'), loanController.activateLoan);
router.get('/', loanController.listLoans);
router.get('/:id', loanController.getLoanById);

module.exports = router;
