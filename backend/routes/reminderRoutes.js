const express = require('express');
const reminderController = require('../controllers/reminderController');
const { protect } = require('../middleware/authMiddleware');
const { requireRole } = require('../middleware/roleMiddleware');

const router = express.Router();

router.use(protect);

router.get('/', requireRole('admin'), reminderController.getRemindersHandler);
router.post('/run', requireRole('admin'), reminderController.triggerRemindersHandler);
router.post('/schedule/:scheduleId/email', requireRole('admin'), reminderController.sendScheduleReminderEmailHandler);

router.get('/notifications', reminderController.listNotificationsHandler);
router.patch('/notifications/read-all', reminderController.markAllNotificationsReadHandler);
router.patch('/notifications/:id/read', reminderController.markNotificationReadHandler);

module.exports = router;
