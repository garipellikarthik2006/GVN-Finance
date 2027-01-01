const express = require('express');
const rateLimit = require('express-rate-limit');
const authController = require('../controllers/authController');
const { protect } = require('../middleware/authMiddleware');
const { requireRole } = require('../middleware/roleMiddleware');
const { uploadFacePhoto, uploadRegistrationFiles } = require('../middleware/uploadMiddleware');

const router = express.Router();

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many authentication attempts. Please try again later.' },
});

const optionalFaceUpload = (req, res, next) => {
  if (req.is('multipart/form-data')) {
    return uploadFacePhoto.single('face_photo')(req, res, next);
  }
  return next();
};

router.post('/register', authLimiter, optionalFaceUpload, authController.registerBorrower);
router.post(
  '/register/verify-aadhaar',
  authLimiter,
  uploadRegistrationFiles.fields([
    { name: 'aadhaar_document', maxCount: 1 },
    { name: 'face_photo', maxCount: 1 },
  ]),
  authController.verifyAadhaarAndSendOtp
);
router.post('/register/resend-otp', authLimiter, authController.resendRegistrationOtp);
router.post('/register/confirm-otp', authLimiter, authController.confirmRegistrationOtp);
router.post('/login/borrower', authLimiter, authController.loginBorrower);
router.post('/login/lender', authLimiter, authController.loginLender);
router.post('/login/lender/verify-2fa', authLimiter, authController.verifyLender2FA);
router.post('/refresh', authLimiter, authController.refreshSessionHandler);
router.post('/forgot-password', authLimiter, authController.requestPasswordReset);
router.post('/reset-password', authLimiter, authController.resetPassword);

router.get('/me', protect, authController.getCurrentUser);
router.post('/logout', protect, authController.logoutHandler);
router.get('/2fa/status', protect, requireRole('admin'), authController.getTwoFactorStatus);
router.post('/2fa/setup', protect, requireRole('admin'), authController.setupTwoFactor);
router.post('/2fa/enable', protect, requireRole('admin'), authController.enableTwoFactor);
router.post('/2fa/disable', protect, requireRole('admin'), authController.disableTwoFactor);
router.put('/settings', protect, requireRole('admin'), authController.updateLenderSettings);
router.get('/email-status', protect, requireRole('admin'), authController.getEmailStatusHandler);
router.post('/test-email', protect, requireRole('admin'), authController.sendTestEmailHandler);

module.exports = router;
