import cron from 'node-cron';
import { ensureRankingRollover } from '../services/rankingRollover.js';

/**
 * Two-year ranking window: just after midnight each day (and at start-up)
 * make sure this year's rankings carry last year's results. On 1 January this
 * is what drops the year before last. The rankings API also runs it on the
 * first request of the day, in case the server was asleep at midnight.
 */
export const initializeRankingRolloverJob = () => {
  const run = () => ensureRankingRollover({ force: true })
    .catch(err => console.error('[rankings] carry-over failed:', err.message));
  run();
  const job = cron.schedule('5 0 * * *', run, { timezone: 'Africa/Lusaka' });
  console.log('Ranking carry-over scheduled: 00:05 daily (Africa/Lusaka)');
  return job;
};
