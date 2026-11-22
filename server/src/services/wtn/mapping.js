/**
 * Convert ZTA records into World Tennis Number (WTN) rows.
 *
 * Column names follow the templates World Tennis sent (PlayerTemplate.csv,
 * MatchTemplate.csv). These are pure functions — no database access — so
 * the historic export, the live sync and the tests all share one mapping.
 *
 * Enum values follow the WTN GraphQL API (docs.worldtennisnumber.com/api-docs):
 * SexEnum M/F, MatchUpGenderEnum M/F/X, DrawStructureEnum KO/RR/FI/OT,
 * StandardGradeEnum INT/NAT/REG/CLB, SurfaceCategoryEnum HARD/CLAY/GRASS/ARTIFICIAL.
 * The CSV templates use the same values. Points still to confirm with
 * World Tennis are marked "WTN-CONFIRM".
 */
import { iterDrawMatches } from '../../utils/iterDrawMatches.js';
import { parseScore, setWinner } from './scoreParser.js';

export const PLAYER_COLUMNS = [
  'NationalPlayerID', 'FamilyName', 'GivenName', 'FullName', 'NationalityCode', 'BirthDate', 'Sex',
  'EmailAddress', 'StandardFamilyName', 'StandardGivenName', 'NationalRating', 'AddressCity',
  'AddressState', 'AddressPostalCode', 'AddressCountryCode', 'SecondaryEmailAddress', 'IsDeceased',
  'IPIN', 'OptedOutOfPublicDataConsent', 'SecondaryNationalPlayerID',
];

export const MATCH_COLUMNS = [
  'MatchUpID', 'Side1Player1ID', 'Side1Player2ID', 'Side2Player1ID', 'Side2Player2ID', 'WinningSide',
  'Score', 'MatchUpStatus', 'MatchUpType', 'TournamentID', 'TournamentName', 'MatchUpStartDate',
  'TournamentStartDate', 'TournamentEndDate', 'AgeCategoryCode', 'TournamentLevel', 'MatchUpFormat',
  'Gender', 'IndoorOutdoor', 'RoundNumber', 'RoundPosition', 'DrawStructure', 'SurfaceCategory',
  'SurfaceType', 'Pace', 'CourtLatitude', 'CourtLongitude', 'DrawID', 'DrawName', 'VenueID',
  'VenueName', 'VenueAddress', 'CourtName', 'Duration',
];

const isoDate = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '');

/** "Mwansa Chileshe-Banda" → "MWANSA CHILESHE-BANDA": plain ASCII, upper case. */
export const standardName = (s) =>
  String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z' -]/g, '').trim().toUpperCase();

const slug = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// ─── Players ────────────────────────────────────────────────────────────────

/** Nationality for WTN: explicit code, else ZMB for local players, else blank (must be fixed). */
export const nationalityOf = (user) => user.nationalityCode || (user.isInternational ? '' : 'ZMB');

export function toWtnPlayer(user) {
  const sex = user.gender === 'male' ? 'M' : user.gender === 'female' ? 'F' : '';
  return {
    NationalPlayerID: user.zpin,
    FamilyName: user.lastName,
    GivenName: user.firstName,
    FullName: `${user.firstName} ${user.lastName}`.trim(),
    NationalityCode: nationalityOf(user),
    BirthDate: isoDate(user.dateOfBirth),
    Sex: sex,
    EmailAddress: user.email || '',
    StandardFamilyName: standardName(user.lastName),
    StandardGivenName: standardName(user.firstName),
    NationalRating: '',
    AddressCity: '',
    AddressState: '',
    AddressPostalCode: '',
    AddressCountryCode: 'ZMB',
    SecondaryEmailAddress: user.parentGuardianEmail && user.parentGuardianEmail !== user.email ? user.parentGuardianEmail : '',
    IsDeceased: 'FALSE',
    IPIN: user.ipin || '',
    OptedOutOfPublicDataConsent: user.wtnConsent?.optedOut ? 'TRUE' : 'FALSE',
    SecondaryNationalPlayerID: '',
  };
}

/** WTN only accepts people aged 9 or over (PersonDate). */
export const MIN_WTN_AGE = 9;
export const ageOn = (dob, on = new Date()) => {
  const b = new Date(dob), d = new Date(on);
  let a = d.getUTCFullYear() - b.getUTCFullYear();
  if (d.getUTCMonth() < b.getUTCMonth() || (d.getUTCMonth() === b.getUTCMonth() && d.getUTCDate() < b.getUTCDate())) a--;
  return a;
};

/**
 * ZPIN → reason for every player who can't be sent to WTN, so their
 * matches are left out (and reported) instead of being refused by WTN.
 */
export function excludedPlayers(users, on = new Date()) {
  const out = new Map();
  for (const u of users) {
    if (!u.zpin) continue;
    if (u.wtnConsent?.optedOut) out.set(u.zpin, 'opted out of publication');
    else {
      const p = playerProblems(u, on);
      if (p.length) out.set(u.zpin, p.join('; '));
    }
  }
  return out;
}

/** Problems that stop a player row being usable, for the validation report. */
export function playerProblems(user, on = new Date()) {
  const p = [];
  if (!user.zpin) p.push('no ZPIN');
  if (!user.dateOfBirth) p.push('no date of birth');
  else if (ageOn(user.dateOfBirth, on) < MIN_WTN_AGE) p.push(`under ${MIN_WTN_AGE}: WTN does not accept them yet`);
  if (!['male', 'female'].includes(user.gender)) p.push('no gender');
  if (!nationalityOf(user)) p.push('international player without nationality');
  return p;
}

// ─── Scores ─────────────────────────────────────────────────────────────────

/**
 * Orient a parsed score to side 1 and render it, e.g. "6-4 3-6 [10-8]".
 * `side1Won` comes from the recorded winner, which is reliable even when
 * the typed score isn't.
 * @returns {{ score: string, sets: Array, warning?: string, error?: string }}
 */
export function orientScore(parsed, side1Won) {
  let leftWins = 0, rightWins = 0;
  for (const s of parsed.sets) {
    const w = setWinner(s);
    if (w === 'left') leftWins++;
    if (w === 'right') rightWins++;
  }

  let leftIsWinner, warning;
  if (leftWins !== rightWins) leftIsWinner = leftWins > rightWins;
  else if (parsed.retired || parsed.defaulted) {
    // Unfinished: can't tell from sets. Assume the score was typed winner-first.
    leftIsWinner = true;
    warning = 'unfinished match: assumed score was typed winner-first';
  } else if (parsed.sets.some((s) => s.singleSidedTiebreak !== undefined)) {
    // "4-2 2-4 [7]": one set each and only the loser's tiebreak points.
    // The order can't be read from the score; assume winner-first.
    leftIsWinner = true;
    warning = 'only one side of the match tiebreak was typed: assumed winner-first';
  } else {
    return { score: '', sets: [], error: 'score does not show who won' };
  }

  // Sets as winner/loser, filling in single-sided match tiebreaks ("[7]" → 10-7)
  const wl = parsed.sets.map((s) => {
    if (s.singleSidedTiebreak !== undefined) {
      const lose = s.singleSidedTiebreak;
      return { w: Math.max(10, lose + 2), l: lose, matchTiebreak: true };
    }
    const w = leftIsWinner ? s.left : s.right;
    const l = leftIsWinner ? s.right : s.left;
    return { w, l, tiebreakLoser: s.tiebreakLoser, matchTiebreak: !!s.matchTiebreak };
  });

  // Completed matches: the recorded winner must have won more sets
  if (!parsed.retired && !parsed.defaulted) {
    const wWins = wl.filter((s) => s.w > s.l).length;
    if (wWins * 2 <= wl.length) return { score: '', sets: [], error: 'score does not match the recorded winner' };
  }

  const sets = wl.map((s) => (side1Won
    ? { s1: s.w, s2: s.l, tiebreakLoser: s.tiebreakLoser, matchTiebreak: s.matchTiebreak }
    : { s1: s.l, s2: s.w, tiebreakLoser: s.tiebreakLoser, matchTiebreak: s.matchTiebreak }));

  const score = sets.map((s) => (s.matchTiebreak
    ? `[${s.s1}-${s.s2}]`
    : `${s.s1}-${s.s2}${s.tiebreakLoser !== undefined ? `(${s.tiebreakLoser})` : ''}`)).join(' ');

  // A retirement or default can be typed from either side; flag it for a human check
  if (!warning && (parsed.retired || parsed.defaulted)) warning = 'unfinished match: check which side the score is written from';
  return { score, sets, ...(warning ? { warning } : {}) };
}

/**
 * Match format from the sets actually played (TODS codes), used when the
 * category has no explicit matchUpFormat. WTN-CONFIRM the exact codes.
 */
export function inferMatchUpFormat(sets) {
  const regular = sets.filter((s) => !s.matchTiebreak);
  const hasMatchTb = sets.some((s) => s.matchTiebreak);
  const maxGames = Math.max(0, ...regular.map((s) => Math.max(s.s1, s.s2)));
  if (!regular.length) return '';
  if (regular.length === 1 && !hasMatchTb && maxGames >= 8) return 'SET1-S:8/TB7';
  const setTo = maxGames <= 5 ? 4 : 6;
  return `SET3-S:${setTo}/TB7${hasMatchTb ? '-F:TB10' : ''}`;
}

// ─── Matches ────────────────────────────────────────────────────────────────

const GENDER = { boys: 'M', mens: 'M', girls: 'F', womens: 'F', mixed: 'X' };
const LEVEL = { international: 'INT', national: 'NAT', regional: 'REG', club: 'CLB' };

/** "U14" → "U14", "Open" → "OPEN", "35+" → "35O" (35 and over). WTN-CONFIRM */
export const ageCategoryCode = (ageGroup) => {
  const g = String(ageGroup ?? '').trim();
  if (/^u\d+$/i.test(g)) return g.toUpperCase();
  const over = g.match(/^(\d+)\s*\+$/);
  if (over) return `${over[1]}O`;
  return g ? g.toUpperCase() : 'OPEN';
};

const drawStructure = (category, stage) => {
  if (stage.startsWith('group:')) return 'RR';
  if (category.draw?.type === 'feed_in' || category.consolationType === 'feed_in') return 'FI';
  return 'KO';
};

const sideInput = (sideNumber, zpins) => ({
  sideNumber,
  players: zpins.filter(Boolean).map((z, i) => ({ personId: { identifier: z, type: 'NationalID' }, playerNumber: i + 1 })),
});

/** Winner-first structured score for the API (SetInput / superTiebreak). */
const scoreInput = (sets, side1Won) => {
  const wl = sets.map((s) => (side1Won ? { w: s.s1, l: s.s2, tb: s.tiebreakLoser, mtb: s.matchTiebreak }
    : { w: s.s2, l: s.s1, tb: s.tiebreakLoser, mtb: s.matchTiebreak }));
  const regular = wl.filter((s) => !s.mtb).map((s) => ({
    winnerGamesWon: s.w,
    loserGamesWon: s.l,
    ...(s.tb !== undefined ? {
      // Points are from the match winner's side. The set winner took the
      // tiebreak; only the tiebreak loser's points were typed.
      tiebreaker: s.w > s.l
        ? { winnerPointsWon: Math.max(7, s.tb + 2), loserPointsWon: s.tb }
        : { winnerPointsWon: s.tb, loserPointsWon: Math.max(7, s.tb + 2) },
    } : {}),
  }));
  const mtb = wl.find((s) => s.mtb);
  return {
    sets: regular,
    ...(mtb ? { superTiebreak: { winnerPointsWon: Math.max(mtb.w, mtb.l), loserPointsWon: Math.min(mtb.w, mtb.l) } } : {}),
  };
};

/** PersonInput for createBatchPersons / updatePerson. */
export function toPersonInput(user) {
  const row = toWtnPlayer(user);
  return {
    nationalID: row.NationalPlayerID,
    nativeFamilyName: String(row.FamilyName || '').trim().slice(0, 40),
    nativeGivenName: String(row.GivenName || '').trim().slice(0, 40),
    nationalityCode: row.NationalityCode,
    birthDate: row.BirthDate,
    sex: row.Sex,
    ...(row.EmailAddress ? { emailAddress: row.EmailAddress } : {}),
    ...(row.SecondaryEmailAddress ? { secondaryEmailAddress: row.SecondaryEmailAddress } : {}),
    isDeceased: false,
    optedOutOfPublicDataConsent: row.OptedOutOfPublicDataConsent === 'TRUE',
  };
}

/** TournamentInput for upsertBatchTournaments. */
export function toTournamentInput(tournament) {
  return {
    providerTournamentId: `ZTA-${tournament._id}`,
    name: String(tournament.name || '').trim(),
    start: new Date(tournament.startDate).toISOString(),
    end: new Date(tournament.endDate || tournament.startDate).toISOString(),
    hostCountryCode: 'ZM',
    localTimeZone: 'Africa/Lusaka',
    level: LEVEL[tournament.tournamentLevel] || '',
    indoorOutdoor: tournament.indoorOutdoor || 'OUTDOOR',
    surfaceCategory: tournament.surfaceCategory || 'HARD',
  };
}

/**
 * Build WTN match rows for one tournament category.
 *
 * @param tournament  Tournament document (plain object is fine)
 * @param category    One of tournament.categories
 * @param opts.zpinByPlayerId  Map of player id → ZPIN for players whose entry
 *                             lacks one (filled from the users collection)
 * @param opts.knownZpins     Set of ZPINs on player records; others are reported
 * @param opts.excludedZpins   Map of ZPIN → reason for players who can't be
 *                             sent (opted out, under 9, missing nationality)
 * @returns {{ rows: object[], skipped: {matchUpId: string, reason: string}[], warnings: {matchUpId: string, warning: string}[] }}
 */
export function toWtnMatchUps(tournament, category, opts = {}) {
  const { zpinByPlayerId = new Map(), excludedZpins = new Map(), knownZpins } = opts;
  const { wtnTournamentId } = opts;
  const rows = [], inputs = [], skipped = [], warnings = [];
  const draw = category.draw;
  if (!draw) return { rows, inputs, skipped, warnings };
  if (draw.type === 'mixer') {
    skipped.push({ matchUpId: `ZTA-${category._id}`, reason: 'mixer format is not a standard match' });
    return { rows, inputs, skipped, warnings };
  }

  const doubles = category.format === 'doubles' || category.format === 'mixed_doubles';
  const entries = new Map((category.entries || []).map((e) => [String(e.playerId), e]));
  // Prefer the player's current ZPIN from their record; the entry's copy can be stale
  const zpinOf = (id) => zpinByPlayerId.get(String(id)) || entries.get(String(id))?.playerZpin || '';
  const partnerZpinOf = (id) => {
    const e = entries.get(String(id));
    return (e?.partnerId ? zpinByPlayerId.get(String(e.partnerId)) : '') || e?.partnerZpin || '';
  };

  // Position of each match within its round, per stage, for RoundPosition
  const all = [...iterDrawMatches(draw)];
  const positionOf = new Map();
  const byRound = new Map();
  for (const { match, stage } of all) {
    const k = `${stage}|${match.round}`;
    if (!byRound.has(k)) byRound.set(k, []);
    byRound.get(k).push(match);
  }
  for (const list of byRound.values()) {
    list.sort((a, b) => (a.matchNumber ?? 0) - (b.matchNumber ?? 0)).forEach((m, i) => positionOf.set(m, i + 1));
  }

  for (const { match: m, stage } of all) {
    const stageKey = stage.replace(/[^a-z0-9]+/gi, '_');
    const matchUpId = `ZTA-${tournament._id}-${category._id}-${stageKey}-${m.matchNumber}`;
    if (m.player1?.isBye || m.player2?.isBye || !m.winner) continue; // byes and unplayed: not matches

    const side1Won = String(m.winner) === String(m.player1?.id);
    if (!side1Won && String(m.winner) !== String(m.player2?.id)) {
      skipped.push({ matchUpId, reason: 'winner is not one of the two players' });
      continue;
    }

    const s1p1 = zpinOf(m.player1.id), s2p1 = zpinOf(m.player2.id);
    const s1p2 = doubles ? partnerZpinOf(m.player1.id) : '';
    const s2p2 = doubles ? partnerZpinOf(m.player2.id) : '';
    const ids = doubles ? [s1p1, s1p2, s2p1, s2p2] : [s1p1, s2p1];
    if (ids.some((z) => !z)) {
      skipped.push({ matchUpId, reason: `player without ZPIN (${[m.player1.name, m.player2.name].join(' v ')})` });
      continue;
    }
    const unknown = knownZpins && ids.find((z) => !knownZpins.has(z));
    if (unknown) {
      skipped.push({ matchUpId, reason: `ZPIN ${unknown} is not on any player record` });
      continue;
    }
    const excluded = ids.find((z) => excludedZpins.has(z));
    if (excluded) {
      skipped.push({ matchUpId, reason: `player ${excluded} not sent: ${excludedZpins.get(excluded)}` });
      continue;
    }

    const parsed = parseScore(m.score);
    let status, score = '', format = category.matchUpFormat || '', orientedSets = [];
    if (m.status === 'walkover' || parsed.kind === 'walkover') {
      status = 'WALKOVER';
    } else {
      if (parsed.error) { skipped.push({ matchUpId, reason: `unreadable score "${m.score}": ${parsed.error}` }); continue; }
      const o = orientScore(parsed, side1Won);
      if (o.error) { skipped.push({ matchUpId, reason: `score "${m.score}": ${o.error}` }); continue; }
      if (o.warning) warnings.push({ matchUpId, warning: `score "${m.score}": ${o.warning}` });
      score = o.score;
      orientedSets = o.sets;
      status = parsed.retired ? 'RETIRED' : parsed.defaulted ? 'DEFAULTED' : 'COMPLETED';
      format = format || inferMatchUpFormat(o.sets);
    }

    rows.push({
      MatchUpID: matchUpId,
      Side1Player1ID: s1p1,
      Side1Player2ID: s1p2,
      Side2Player1ID: s2p1,
      Side2Player2ID: s2p2,
      WinningSide: side1Won ? 1 : 2,
      Score: score,
      MatchUpStatus: status,
      MatchUpType: doubles ? 'DOUBLES' : 'SINGLES',
      TournamentID: `ZTA-${tournament._id}`,
      TournamentName: String(tournament.name || '').trim(),
      MatchUpStartDate: isoDate(m.scheduledTime || m.completedTime || tournament.startDate),
      TournamentStartDate: isoDate(tournament.startDate),
      TournamentEndDate: isoDate(tournament.endDate),
      AgeCategoryCode: ageCategoryCode(category.ageGroup),
      TournamentLevel: LEVEL[tournament.tournamentLevel] || '',
      MatchUpFormat: format,
      Gender: GENDER[category.gender] || '',
      IndoorOutdoor: tournament.indoorOutdoor || 'OUTDOOR',
      RoundNumber: m.round ?? '',
      RoundPosition: positionOf.get(m) ?? '',
      DrawStructure: drawStructure(category, stage),
      SurfaceCategory: tournament.surfaceCategory || 'HARD',
      SurfaceType: '',
      Pace: '',
      CourtLatitude: '',
      CourtLongitude: '',
      DrawID: `ZTA-${category._id}`,
      DrawName: `${String(tournament.name || '').trim()} - ${category.name}`,
      VenueID: slug(tournament.venue),
      VenueName: String(tournament.venue || '').trim(),
      VenueAddress: [tournament.city, tournament.province].filter(Boolean).join(', '),
      CourtName: m.court || '',
      Duration: '',
    });

    const row = rows[rows.length - 1];
    inputs.push({
      providerMatchId: matchUpId,
      ...(wtnTournamentId ? { tournamentId: wtnTournamentId } : {}),
      sides: [
        sideInput('SIDE1', doubles ? [s1p1, s1p2] : [s1p1]),
        sideInput('SIDE2', doubles ? [s2p1, s2p2] : [s2p1]),
      ],
      winningSide: side1Won ? 'SIDE1' : 'SIDE2',
      ...(status === 'WALKOVER' ? {} : { score: scoreInput(orientedSets, side1Won) }),
      status,
      type: row.MatchUpType,
      ...(format ? { matchUpFormat: format } : {}),
      ageCategoryCode: row.AgeCategoryCode,
      gender: row.Gender || undefined,
      ...(row.TournamentLevel ? { tournamentLevel: row.TournamentLevel } : {}),
      surfaceCategory: row.SurfaceCategory,
      indoorOutdoor: row.IndoorOutdoor,
      start: new Date(m.scheduledTime || m.completedTime || tournament.startDate).toISOString(),
      ...(m.completedTime ? { end: new Date(m.completedTime).toISOString() } : {}),
      roundNumber: m.round ?? undefined,
      roundPosition: positionOf.get(m),
      ...(m.roundName ? { roundName: m.roundName } : {}),
      drawStructure: row.DrawStructure,
      drawId: row.DrawID,
      drawName: row.DrawName,
    });
  }
  return { rows, inputs, skipped, warnings };
}

/** RFC 4180 CSV with the given column order. */
export function toCsv(columns, rows) {
  const cell = (v) => {
    const s = v === undefined || v === null ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [columns.join(','), ...rows.map((r) => columns.map((c) => cell(r[c])).join(','))].join('\r\n') + '\r\n';
}
