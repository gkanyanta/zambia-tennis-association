import cron from 'node-cron';
import { isWtnEnabled } from '../services/wtn/client.js';
import { runSync, pullRatings } from '../services/wtn/syncWorker.js';

/**
 * Send queued WTN work every 15 minutes and pull ratings nightly.
 * Render's free plan sleeps when idle, so these can be missed; the nightly
 * GitHub Action that calls POST /api/wtn/run is the backstop.
 */
export const initializeWtnSyncJob = () => {
  if (!isWtnEnabled()) {
    console.log('WTN sync disabled (set WTN_ENABLED=true to turn it on)');
    return null;
  }
  const sendJob = cron.schedule('*/15 * * * *', () => {
    runSync().catch((err) => console.error('[wtn] scheduled sync failed:', err.message));
  }, { timezone: 'Africa/Lusaka' });
  const ratingsJob = cron.schedule('30 3 * * *', () => {
    pullRatings().catch((err) => console.error('[wtn] ratings pull failed:', err.message));
  }, { timezone: 'Africa/Lusaka' });
  console.log('WTN sync scheduled: every 15 minutes; ratings at 03:30 (Africa/Lusaka)');
  return { sendJob, ratingsJob };
};
