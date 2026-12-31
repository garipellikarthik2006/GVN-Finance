const express = require('express');
const borrowerController = require('../controllers/borrowerController');
const { protect } = require('../middleware/authMiddleware');
const { requireRole, requireAdminOrSelfBorrower } = require('../middleware/roleMiddleware');
const { uploadFacePhoto } = require('../middleware/uploadMiddleware');

const router = express.Router();

router.use(protect);

router.get('/', requireRole('admin'), borrowerController.listBorrowers);
router.get('/:id', requireAdminOrSelfBorrower('id'), borrowerController.getBorrowerProfile);
router.put('/:id', requireAdminOrSelfBorrower('id'), borrowerController.updateBorrowerProfile);
router.get('/:id/face-photo', requireAdminOrSelfBorrower('id'), borrowerController.getFacePhoto);
router.post('/:id/face-photo', requireAdminOrSelfBorrower('id'), uploadFacePhoto.single('face_photo'), borrowerController.uploadBorrowerFacePhoto);
router.post('/:id/face-match', requireRole('admin'), borrowerController.runBorrowerFaceMatch);
router.patch('/:id/status', requireRole('admin'), borrowerController.updateBorrowerStatus);
router.delete('/:id', requireRole('admin'), borrowerController.deleteBorrowerAccount);
router.get('/:id/risk', requireRole('admin'), borrowerController.getBorrowerRisk);

module.exports = router;
