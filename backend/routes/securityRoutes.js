const express = require('express');
const securityController = require('../controllers/securityController');
const { protect } = require('../middleware/authMiddleware');
const { requireRole } = require('../middleware/roleMiddleware');

const router = express.Router();

router.use(protect);
router.use(requireRole('admin'));

router.get('/overview', securityController.getSecurityOverview);
router.get('/events', securityController.listSecurityEvents);
router.get('/ips', securityController.listIpActivity);
router.post('/ips/block', securityController.blockIpHandler);
router.delete('/ips/:ip', securityController.unblockIpHandler);
router.post('/borrowers/:id/unlock', securityController.unlockBorrowerHandler);
router.post('/borrowers/:id/revoke-sessions', securityController.revokeBorrowerSessionsHandler);
router.post('/borrowers/:id/clear-flag', securityController.clearBorrowerFlagHandler);
router.get('/blacklist', securityController.listBlacklistHandler);
router.post('/blacklist', securityController.addBlacklistHandler);
router.delete('/blacklist/:id', securityController.removeBlacklistHandler);
router.get('/readiness', securityController.getSecurityReadinessHandler);

module.exports = router;
