const express = require('express');
const recoveryController = require('../controllers/recoveryController');
const { protect } = require('../middleware/authMiddleware');
const { requireRole } = require('../middleware/roleMiddleware');

const router = express.Router();

router.use(protect);
router.use(requireRole('admin'));

router.get('/overview', recoveryController.getRecoveryOverview);
router.post('/loans/:loanId/penalty', recoveryController.applyLatePenalty);
router.post('/loans/:loanId/notice', recoveryController.sendRecoveryNotice);
router.get('/loans/:loanId/legal-notice.pdf', recoveryController.downloadLegalNoticePdf);

module.exports = router;
