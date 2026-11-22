/**
 * Build the historic player and match files World Tennis asked for
 * ("from 2024 onwards"), plus a validation report of everything that
 * could not be sent and why. Used by scripts/exportWtnHistoric.js and the
 * admin download route.
 */
import User from '../../models/User.js';
import Tournament from '../../models/Tournament.js';
import {
  toWtnPlayer, playerProblems, excludedPlayers, toWtnMatchUps, toCsv, PLAYER_COLUMNS, MATCH_COLUMNS,
} from './mapping.js';

export const HISTORIC_SINCE = new Date('2024-01-01T00:00:00Z');

export async function buildHistoricExport({ since = HISTORIC_SINCE } = {}) {
  const users = await User.find({ zpin: { $exists: true, $nin: [null, ''] } })
    .select('firstName lastName zpin gender dateOfBirth email parentGuardianEmail isInternational nationalityCode ipin wtnConsent')
    .lean();

  const zpinByPlayerId = new Map(users.map((u) => [String(u._id), u.zpin]));
  const excludedZpins = excludedPlayers(users);
  const knownZpins = new Set(users.map((u) => u.zpin));

  // ── Players ──
  const players = [];
  const playerIssues = [];
  for (const u of users) {
    const problems = playerProblems(u);
    if (u.wtnConsent?.optedOut) problems.push('opted out of publication');
    if (problems.length) playerIssues.push({ zpin: u.zpin, name: `${u.firstName} ${u.lastName}`, problems: [...problems, 'not sent'] });
    else players.push(toWtnPlayer(u));
  }

  // Possible duplicates: same name and date of birth under different ZPINs
  const byKey = new Map();
  for (const u of users) {
    const key = `${u.firstName}|${u.lastName}|${u.dateOfBirth ? new Date(u.dateOfBirth).toISOString().slice(0, 10) : ''}`
      .toLowerCase().replace(/\s+/g, ' ');
    byKey.set(key, [...(byKey.get(key) || []), u]);
  }
  const duplicates = [...byKey.values()].filter((l) => l.length > 1)
    .map((l) => l.map((u) => `${u.zpin} ${u.firstName} ${u.lastName}`).join('  |  '));

  // ── Matches ──
  const tournaments = await Tournament.find({ startDate: { $gte: since } })
    .select('name startDate endDate venue city province tournamentLevel surfaceCategory indoorOutdoor categories')
    .sort({ startDate: 1 })
    .lean();

  const matches = [], skipped = [], warnings = [];
  for (const t of tournaments) {
    for (const c of t.categories || []) {
      const r = toWtnMatchUps(t, c, { zpinByPlayerId, excludedZpins, knownZpins });
      matches.push(...r.rows);
      const where = `${String(t.name).trim()} / ${c.name}`;
      skipped.push(...r.skipped.map((s) => ({ ...s, where })));
      warnings.push(...r.warnings.map((w) => ({ ...w, where })));
    }
  }

  const report = [
    `WTN historic export — ${new Date().toISOString().slice(0, 10)}`,
    `Since ${since.toISOString().slice(0, 10)}: ${tournaments.length} tournaments`,
    '',
    `Players sent: ${players.length} of ${users.length} with a ZPIN`,
    `Matches sent: ${matches.length}; skipped: ${skipped.length}; to check: ${warnings.length}`,
    '',
    `== Players needing attention (${playerIssues.length}) ==`,
    ...playerIssues.map((p) => `${p.zpin}  ${p.name}: ${p.problems.join('; ')}`),
    '',
    `== Possible duplicate players: same name and birth date (${duplicates.length}) ==`,
    ...duplicates,
    '',
    `== Matches not sent (${skipped.length}) ==`,
    ...skipped.map((s) => `${s.where}  [${s.matchUpId}]: ${s.reason}`),
    '',
    `== Matches sent but worth checking (${warnings.length}) ==`,
    ...warnings.map((w) => `${w.where}  [${w.matchUpId}]: ${w.warning}`),
    '',
  ].join('\n');

  return {
    playersCsv: toCsv(PLAYER_COLUMNS, players),
    matchesCsv: toCsv(MATCH_COLUMNS, matches),
    report,
    counts: { players: players.length, matches: matches.length, skipped: skipped.length, warnings: warnings.length },
  };
}
