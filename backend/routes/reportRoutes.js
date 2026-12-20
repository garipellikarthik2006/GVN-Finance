const express = require('express');
const reportController = require('../controllers/reportController');
const { protect } = require('../middleware/authMiddleware');
const { requireRole } = require('../middleware/roleMiddleware');

const router = express.Router();

router.use(protect);

router.get('/dashboard', requireRole('admin'), reportController.getLenderDashboard);
router.get('/borrower-dashboard', requireRole('borrower'), reportController.getBorrowerDashboard);
router.get('/audit-logs', requireRole('admin'), reportController.getAuditLogsHandler);
router.get('/:reportType', requireRole('admin'), reportController.getReportHandler);

module.exports = router;
