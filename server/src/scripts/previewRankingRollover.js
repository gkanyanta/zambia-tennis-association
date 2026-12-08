/**
 * Read-only preview of the two-year ranking carry-over for a year.
 * Usage: MONGODB_URI=... node src/scripts/previewRankingRollover.js 2027
 */
import mongoose from 'mongoose';
import Ranking from '../models/Ranking.js';
import User from '../models/User.js';
import { planCarryOver, isOpeningBalance, resultYear } from '../utils/rankingCarryOver.js';

const year = Number(process.argv[2] || new Date().getFullYear() + 1);

const run = async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  const prevRows = await Ranking.find({ isActive: true, rankingPeriod: String(year - 1) }).lean();
  const curRows = await Ranking.find({ isActive: true, rankingPeriod: String(year) }).lean();
  const users = await User.find({}).select('zpin dateOfBirth').lean();
  const byId = new Map(users.map(u => [String(u._id), u]));
  const byZpin = new Map(users.filter(u => u.zpin).map(u => [u.zpin, u]));
  const dobFor = r => ((r.playerId && byId.get(String(r.playerId))) || byZpin.get(r.playerZpin))?.dateOfBirth || null;

  const plan = planCarryOver({ year, prevRows, curRows, dobFor });
  const sum = rs => rs.reduce((s, r) => s + (r.points || 0) + (r.upsetBonus || 0), 0);

  let ob = 0, older = 0;
  for (const r of prevRows) for (const t of r.tournamentResults) {
    if (isOpeningBalance(t)) ob += (t.points || 0) + (t.upsetBonus || 0);
    else if (resultYear(t) < year - 1) older += (t.points || 0) + (t.upsetBonus || 0);
  }
  console.log(`${year}: from ${prevRows.length} rows of ${year - 1}`);
  console.log(`  dropped: opening balances ${ob} pts, results before ${year - 1} ${older} pts`);
  console.log(`  aged out (points stay in old group): ${plan.skippedAgedOut.length} rows, ${plan.skippedAgedOut.reduce((s, r) => s + sum(r.tournamentResults.filter(t => !isOpeningBalance(t) && resultYear(t) === year - 1)), 0)} pts`);
  console.log(`  rows to create ${plan.creates.length}, update ${plan.updates.length}, delete ${plan.deletes.length}`);

  const byCat = {};
  for (const r of plan.creates) (byCat[r.category] ||= []).push({ name: r.playerName, pts: sum(r.tournamentResults) });
  for (const cat of Object.keys(byCat).sort()) {
    const top = byCat[cat].sort((a, b) => b.pts - a.pts);
    console.log(`  ${cat.padEnd(16)} ${String(top.length).padStart(3)} players | top: ${top.slice(0, 3).map(p => `${p.name} ${p.pts}`).join(', ')}`);
  }
  await mongoose.disconnect();
};
run().catch(e => { console.error(e); process.exit(1); });
