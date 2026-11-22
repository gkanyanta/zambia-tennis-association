import express from 'express';
import { protect, authorize } from '../middleware/auth.js';
import {
  getStatus, retryItem, enqueueAll, runNow, downloadExport, allowRunSecret,
} from '../controllers/wtnController.js';

const router = express.Router();

// The nightly GitHub Action authenticates with x-wtn-run-secret; admins with their login
router.post('/run', allowRunSecret, (req, res, next) => (req.wtnRunViaSecret ? runNow(req, res) : next()),
  protect, authorize('admin'), runNow);

router.use(protect, authorize('admin'));
router.get('/status', getStatus);
router.post('/items/:id/retry', retryItem);
router.post('/enqueue-all', enqueueAll);
router.get('/export/:file', downloadExport);

export default router;
