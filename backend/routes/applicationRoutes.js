const express = require('express');
const applicationController = require('../controllers/applicationController');
const { protect } = require('../middleware/authMiddleware');
const { requireRole } = require('../middleware/roleMiddleware');

const router = express.Router();

router.use(protect);

router.post('/', applicationController.createApplication);
router.get('/', applicationController.listApplications);
router.get('/:id', applicationController.getApplicationById);
router.patch('/:id/status', requireRole('admin'), applicationController.updateApplicationStatus);

module.exports = router;
