const express = require('express');
const complianceController = require('../controllers/complianceController');
const { protect } = require('../middleware/authMiddleware');
const { requireRole } = require('../middleware/roleMiddleware');

const router = express.Router();

// Public Grievance Officer info & ticket submission
router.get('/grievance-info', complianceController.getGrievanceInfo);
router.post('/grievances', (req, res, next) => {
  // Attach req.user if signed in, otherwise allow public grievance submission
  const hasAuth = Boolean(req.headers.authorization || (req.headers.cookie || '').includes('lv_session='));
  if (hasAuth) return protect(req, res, () => next());
  return next();
}, complianceController.submitGrievance);

router.use(protect);

// Borrower DPDP Rights
router.get('/my-data', complianceController.exportMyData);
router.post('/erasure-request', complianceController.submitErasureRequest);

// Admin Compliance Console
router.get('/overview', requireRole('admin'), complianceController.getComplianceOverview);
router.patch('/grievances/:id', requireRole('admin'), complianceController.updateGrievance);
router.patch('/erasure-requests/:id', requireRole('admin'), complianceController.updateErasureRequest);

module.exports = router;
