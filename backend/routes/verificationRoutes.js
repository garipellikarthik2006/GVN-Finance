const express = require('express');
const verificationController = require('../controllers/verificationController');
const { protect } = require('../middleware/authMiddleware');
const { requireRole } = require('../middleware/roleMiddleware');

const router = express.Router();

router.use(protect);

router.get('/providers', verificationController.getProvidersStatus);
router.post('/mobile/send-otp', verificationController.sendMobileOtp);
router.post('/mobile/verify-otp', verificationController.verifyMobileOtp);
router.post('/reference/send-otp', verificationController.sendReferenceOtp);
router.post('/reference/verify-otp', verificationController.verifyReferenceOtp);
router.post('/pan', verificationController.verifyPanHandler);
router.post('/bank-penny-drop', verificationController.verifyBankPennyDropHandler);
router.post('/offline-ekyc/xml', verificationController.verifyOfflineKycXmlHandler);
router.post('/offline-ekyc/qr', verificationController.verifySecureQrHandler);
router.get('/digilocker/start', verificationController.startDigiLockerHandler);
router.post('/credit-bureau/:borrowerId', requireRole('admin'), verificationController.creditBureauCheckHandler);

router.get('/guarantors', verificationController.listGuarantorsHandler);
router.post('/guarantors', verificationController.addGuarantorHandler);
router.patch('/guarantors/:id/status', requireRole('admin'), verificationController.updateGuarantorStatusHandler);
router.post('/guarantors/:id/send-otp', verificationController.sendGuarantorOtpHandler);
router.post('/guarantors/:id/verify-otp', verificationController.verifyGuarantorOtpHandler);

module.exports = router;
