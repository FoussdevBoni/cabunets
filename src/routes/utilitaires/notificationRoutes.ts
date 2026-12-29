// routes/notificationRoutes.ts
import express from 'express';
import { authMiddleware } from '../../middlewares/authMiddleware';
import { adminOnly } from '../../middlewares/adminOnly';
import {
  createNotification,
  getNotifications,
  getNotificationById,
  updateNotification,
  deleteNotification,
  deleteManyNotifications,
  getTodayNotifications,
  getNotificationsStats,
  getNotificationsByDateRange,
  getNotificationsByReceiver,
  getNotificationsByType,
  markAsRead,
  markAllAsRead,
  getUnreadCount,
  isRead,
  resendWhatsAppNotification,
  getWhatsAppStatus,
} from '../../controllers/utilitaires/notificationController';

const router = express.Router();
router.use(authMiddleware);

router.get('/', getNotifications);
router.get('/today', getTodayNotifications);
router.get('/stats', getNotificationsStats);
router.get('/unread/:userId', getUnreadCount);
router.get('/receiver/:userId', getNotificationsByReceiver);
router.get('/type/:type', getNotificationsByType);
router.get('/date-range', getNotificationsByDateRange);
router.get('/:id', getNotificationById);
router.get('/:id/is-read', isRead);
router.get('/:id/whatsapp-status', adminOnly, getWhatsAppStatus);

router.post('/', adminOnly, createNotification);
router.post('/delete-many', adminOnly, deleteManyNotifications);
router.post('/:id/read', markAsRead);
router.post('/read-all', markAllAsRead);
router.post('/:id/resend-whatsapp', adminOnly, resendWhatsAppNotification);

router.put('/:id', adminOnly, updateNotification);

router.delete('/:id', adminOnly, deleteNotification);

export default router;
