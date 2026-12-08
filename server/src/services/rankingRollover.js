import mongoose from 'mongoose';
import Ranking from '../models/Ranking.js';
import { planCarryOver } from '../utils/rankingCarryOver.js';

/**
 * Bring year `year`'s ranking rows in line with the previous year's results
 * (two-year window; see utils/rankingCarryOver.js). Safe to run any number of
 * times: it only writes what differs.
 *
 * @param {number} year
 * @param {{ category?: string }} [opts]  limit to one ranking category
 */
export const carryOverRankings = async (year, { category } = {}) => {
  const filter = { isActive: true, ...(category ? { category } : {}) };
  const prevRows = await Ranking.find({ ...filter, rankingPeriod: String(year - 1) });
  if (!prevRows.length) return { year, created: 0, updated: 0, deleted: 0, agedOut: 0 };
  const curRows = await Ranking.find({ ...filter, rankingPeriod: String(year) });

  // Dates of birth, for junior age-group eligibility in `year`.
  const User = mongoose.model('User');
  const ids = prevRows.map(r => r.playerId).filter(Boolean);
  const zpins = prevRows.map(r => r.playerZpin).filter(z => z && z !== 'PENDING');
  const users = await User.find({ $or: [{ _id: { $in: ids } }, { zpin: { $in: zpins } }] })
    .select('zpin dateOfBirth').lean();
  const byId = new Map(users.map(u => [String(u._id), u]));
  const byZpin = new Map(users.filter(u => u.zpin).map(u => [u.zpin, u]));
  const dobFor = (row) =>
    ((row.playerId && byId.get(String(row.playerId))) || byZpin.get(row.playerZpin))?.dateOfBirth || null;

  const plan = planCarryOver({ year, prevRows, curRows, dobFor });
  const touched = new Set();

  for (const { row, tournamentResults } of plan.updates) {
    row.tournamentResults = tournamentResults;
    row.calculateTotalPoints();
    await row.save();
    touched.add(row.category);
  }
  for (const data of plan.creates) {
    const row = new Ranking(data);
    row.calculateTotalPoints();
    await row.save();
    touched.add(row.category);
  }
  for (const row of plan.deletes) {
    await Ranking.deleteOne({ _id: row._id });
    touched.add(row.category);
  }
  for (const cat of touched) await Ranking.updateRankings(cat, String(year));

  return {
    year,
    created: plan.creates.length,
    updated: plan.updates.length,
    deleted: plan.deletes.length,
    agedOut: plan.skippedAgedOut.length,
  };
};

const lusakaToday = () => new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString().slice(0, 10);
export const currentRankingYear = () => Number(lusakaToday().slice(0, 4));

let lastRunDay = null;
let running = null;

/**
 * Run the carry-over for the current year, and for next year once a
 * tournament is scheduled in it (so its entries are seeded from this year's
 * ranking). At most once a day per server process; callers share one run.
 */
export const ensureRankingRollover = async ({ force = false } = {}) => {
  const today = lusakaToday();
  if (!force && lastRunDay === today) return null;
  if (running) return running;
  running = (async () => {
    try {
      const year = Number(today.slice(0, 4));
      const results = [await carryOverRankings(year)];
      const Tournament = mongoose.model('Tournament');
      if (await Tournament.exists({ startDate: { $gte: new Date(`${year + 1}-01-01T00:00:00+02:00`) } })) {
        results.push(await carryOverRankings(year + 1));
      }
      lastRunDay = today;
      for (const r of results) {
        if (r.created || r.updated || r.deleted) console.log('[rankings] carry-over', JSON.stringify(r));
      }
      return results;
    } finally {
      running = null;
    }
  })();
  return running;
};
