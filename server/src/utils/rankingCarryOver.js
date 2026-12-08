/**
 * Two-year ranking window.
 *
 * A ranking for year Y counts results from Y-1 and Y. The previous year's
 * results are copied ("carried over") into the year-Y rows, marked
 * `carriedOver: true`; anything older drops out. So on 1 January 2027 the 2025
 * points go, and the 2026 points stay until 1 January 2028.
 *
 * ZTA rule: no points cross from one age group to another. A junior who is
 * too old for a category in year Y (tennis age = Y - birth year) keeps no
 * points there; their new age group starts from zero.
 *
 * "Opening Balance" results hold points brought forward from before the
 * system (2024–2025). They never carry over: from 2027 the window is clean.
 *
 * A result belongs to the year its tournament was played (Lusaka time), not
 * the stored `year`, which for a few results is the ranking year instead.
 */

const LUSAKA_OFFSET_MS = 2 * 60 * 60 * 1000;
export const resultYear = (r) => r.tournamentDate
  ? new Date(new Date(r.tournamentDate).getTime() + LUSAKA_OFFSET_MS).getUTCFullYear()
  : r.year;
export const isOpeningBalance = (r) => /^\s*opening balance/i.test(r.tournamentName || '');

export const juniorAgeCap = (category) => {
  const m = /^(?:boys|girls)_(\d+)u$/.exec(category || '');
  return m ? Number(m[1]) : null;
};

const norm = (s) => String(s || '').trim().toLowerCase();
const validZpin = (z) => z && z !== 'PENDING';

const resultKey = (r) => JSON.stringify([
  r.tournamentName, r.year, r.points, r.upsetBonus || 0, r.position || '',
  r.tournamentDate ? new Date(r.tournamentDate).toISOString() : '',
]);
const sameResults = (a, b) => {
  const ka = a.map(resultKey).sort(), kb = b.map(resultKey).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i]);
};

const copyResult = (r) => ({
  tournamentName: r.tournamentName,
  tournamentDate: r.tournamentDate,
  points: r.points,
  position: r.position,
  upsetBonus: r.upsetBonus || 0,
  year: r.year,
  carriedOver: true,
});

/**
 * Work out what has to change in year `year` so that its rows carry exactly
 * the eligible results of year-1.
 *
 * @param {object} args
 * @param {number} args.year
 * @param {Array} args.prevRows  active rows of period year-1 (plain objects or docs)
 * @param {Array} args.curRows   active rows of period year
 * @param {(row) => (Date|string|null)} args.dobFor  player's date of birth, or null if unknown
 * @returns {{ updates: Array<{row, tournamentResults}>, creates: Array<object>, deletes: Array<object>, skippedAgedOut: Array<object> }}
 */
export const planCarryOver = ({ year, prevRows, curRows, dobFor }) => {
  const updates = [], creates = [], deletes = [], skippedAgedOut = [];

  // Index the current rows per category the same way points are awarded:
  // player account first, then ZPIN, then name.
  const index = new Map();
  for (const row of curRows) {
    const c = index.get(row.category) || { id: new Map(), zpin: new Map(), name: new Map() };
    index.set(row.category, c);
    if (row.playerId) c.id.set(String(row.playerId), row);
    if (validZpin(row.playerZpin)) c.zpin.set(row.playerZpin, row);
    // Name matching only pairs rows that are both unlinked, so a duplicate
    // name-only row stays separate (as it was last year) until an admin merges it.
    if (!row.playerId && !validZpin(row.playerZpin)) c.name.set(norm(row.playerName), row);
  }
  const findCurrent = (prev) => {
    const c = index.get(prev.category);
    if (!c) return null;
    return (prev.playerId && c.id.get(String(prev.playerId)))
      || (validZpin(prev.playerZpin) && c.zpin.get(prev.playerZpin))
      || (!prev.playerId && !validZpin(prev.playerZpin) && c.name.get(norm(prev.playerName)))
      || null;
  };

  const desired = new Map(); // current row -> carried results it should hold

  for (const prev of prevRows) {
    const carried = (prev.tournamentResults || [])
      .filter(r => !isOpeningBalance(r) && resultYear(r) === year - 1).map(copyResult);

    const cap = juniorAgeCap(prev.category);
    const dob = cap != null ? dobFor(prev) : null;
    const agedOut = cap != null && dob && (year - new Date(dob).getFullYear()) > cap;
    if (agedOut) {
      if (carried.length) skippedAgedOut.push(prev);
      continue;
    }

    const cur = findCurrent(prev);
    if (cur) {
      desired.set(cur, [...(desired.get(cur) || []), ...carried]);
    } else if (carried.length) {
      const row = {
        playerId: prev.playerId || undefined,
        playerName: prev.playerName,
        playerZpin: prev.playerZpin,
        club: prev.club || '',
        category: prev.category,
        rank: 0,
        rankingPeriod: String(year),
        isActive: true,
        tournamentResults: carried,
        primaryAgeGroup: !!prev.primaryAgeGroup,
        primaryAgeGroupFrom: prev.primaryAgeGroupFrom,
      };
      creates.push(row);
      // Two previous rows for one player (e.g. a ZPIN row and a name row)
      // land in the same new row.
      const c = index.get(row.category) || { id: new Map(), zpin: new Map(), name: new Map() };
      index.set(row.category, c);
      if (row.playerId) c.id.set(String(row.playerId), row);
      if (validZpin(row.playerZpin)) c.zpin.set(row.playerZpin, row);
      if (!row.playerId && !validZpin(row.playerZpin)) c.name.set(norm(row.playerName), row);
      desired.set(row, carried);
    }
  }

  for (const row of creates) row.tournamentResults = desired.get(row);

  for (const row of curRows) {
    const own = (row.tournamentResults || []).filter(r => !r.carriedOver);
    const had = (row.tournamentResults || []).filter(r => r.carriedOver);
    const want = desired.get(row) || [];
    if (sameResults(had, want)) continue;
    if (!own.length && !want.length && !row.primaryAgeGroup) deletes.push(row);
    else updates.push({ row, tournamentResults: [...own, ...want] });
  }

  return { updates, creates, deletes, skippedAgedOut };
};
