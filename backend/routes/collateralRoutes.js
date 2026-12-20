const express = require('express');
const collateralController = require('../controllers/collateralController');
const { protect } = require('../middleware/authMiddleware');
const { requireRole } = require('../middleware/roleMiddleware');

const router = express.Router();

router.use(protect);

router.post('/', collateralController.createCollateral);
router.get('/', collateralController.listCollateral);
router.put('/:id/inspect', requireRole('admin'), collateralController.inspectCollateral);

module.exports = router;
