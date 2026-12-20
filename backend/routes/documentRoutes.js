const express = require('express');
const documentController = require('../controllers/documentController');
const { protect } = require('../middleware/authMiddleware');
const { requireRole } = require('../middleware/roleMiddleware');
const { uploadDocument } = require('../middleware/uploadMiddleware');

const router = express.Router();

router.use(protect);

router.post('/upload', uploadDocument.single('file'), documentController.uploadDocumentHandler);
router.get('/', documentController.listDocuments);
router.get('/:id/file', documentController.getDocumentFile);
router.post('/:id/rescan', requireRole('admin'), documentController.rescanDocument);
router.put('/:id/verify', requireRole('admin'), documentController.verifyDocument);

module.exports = router;
