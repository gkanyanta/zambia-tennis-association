import { describe, it, expect } from '@jest/globals';
import { parseScore } from '../services/wtn/scoreParser.js';
import {
  orientScore, inferMatchUpFormat, toWtnPlayer, playerProblems, toWtnMatchUps, excludedPlayers,
  ageCategoryCode, standardName, toCsv, MATCH_COLUMNS,
} from '../services/wtn/mapping.js';

const scoreFor = (raw, side1Won) => orientScore(parseScore(raw), side1Won);

describe('parseScore', () => {
  it('reads plain and slash-separated sets', () => {
    expect(parseScore('6-2 6-0').sets).toEqual([{ left: 6, right: 2 }, { left: 6, right: 0 }]);
    expect(parseScore('4/2  4/1 ').sets).toEqual([{ left: 4, right: 2 }, { left: 4, right: 1 }]);
    expect(parseScore('6–3 6–4').sets).toEqual([{ left: 6, right: 3 }, { left: 6, right: 4 }]); // en dash
  });

  it('attaches tiebreak points to the tiebreak set', () => {
    expect(parseScore('7-6(3) 6-2').sets[0]).toEqual({ left: 7, right: 6, tiebreakLoser: 3 });
    expect(parseScore('4/3 (5) 4/1').sets[0]).toEqual({ left: 4, right: 3, tiebreakLoser: 5 });
    expect(parseScore('7-6 (7/5) 6-1').sets[0]).toEqual({ left: 7, right: 6, tiebreakLoser: 5 });
  });

  it('recognises match tiebreaks in all the ways they are typed', () => {
    expect(parseScore('2-4 4-0 10-5').sets[2]).toEqual({ left: 10, right: 5, matchTiebreak: true });
    expect(parseScore('6-4 3-6 [10-8]').sets[2]).toEqual({ left: 10, right: 8, matchTiebreak: true });
    expect(parseScore('4-2 2-4 (10-6)').sets[2]).toEqual({ left: 10, right: 6, matchTiebreak: true });
    expect(parseScore('4/2 2/4 [7]').sets[2]).toMatchObject({ matchTiebreak: true, singleSidedTiebreak: 7 });
  });

  it('flags walkovers, retirements and defaults', () => {
    expect(parseScore('W/O').kind).toBe('walkover');
    expect(parseScore('w/o ').kind).toBe('walkover');
    expect(parseScore('6-1 2-0 Ret.').retired).toBe(true);
    expect(parseScore('6-4 6-6 (Ret)').retired).toBe(true);
    expect(parseScore('6-3 def.').defaulted).toBe(true);
  });

  it('reports text it cannot read instead of guessing', () => {
    expect(parseScore('six love').error).toBeTruthy();
    expect(parseScore('').error).toBeTruthy();
  });
});

describe('orientScore', () => {
  it('writes the score from side 1, whichever way it was typed', () => {
    // Typed from player 1's side, player 2 won
    expect(scoreFor('2-4 2-4', false).score).toBe('2-4 2-4');
    // Typed winner-first, player 2 won
    expect(scoreFor('4-0 4-2', false).score).toBe('0-4 2-4');
    // Typed winner-first, player 1 won
    expect(scoreFor('6-2 6-0', true).score).toBe('6-2 6-0');
  });

  it('keeps tiebreaks and match tiebreaks', () => {
    expect(scoreFor('7-6(3) 6-2', false).score).toBe('6-7(3) 2-6');
    expect(scoreFor('2-4 4-0 10-5', false).score).toBe('4-2 0-4 [5-10]');
    expect(scoreFor('6-4 3-6 [10-8]', true).score).toBe('6-4 3-6 [10-8]');
  });

  it('fills in a match tiebreak where only the loser points were typed', () => {
    const o = scoreFor('4/2 2/4 [7]', true);
    expect(o.score).toBe('4-2 2-4 [10-7]');
    expect(o.warning).toBeTruthy();
  });

  it('warns on unfinished matches', () => {
    const o = scoreFor('6-1 2-0 Ret.', true);
    expect(o.score).toBe('6-1 2-0');
    expect(o.warning).toMatch(/unfinished/);
  });

  it('rejects a completed score that does not show a winner', () => {
    expect(scoreFor('6-4 4-6', true).error).toBeTruthy();
  });
});

describe('inferMatchUpFormat', () => {
  const sets = (raw) => scoreFor(raw, true).sets;
  it('detects short sets, standard sets and match tiebreaks', () => {
    expect(inferMatchUpFormat(sets('4-2 4-1'))).toBe('SET3-S:4/TB7');
    expect(inferMatchUpFormat(sets('4-2 2-4 [10-7]'))).toBe('SET3-S:4/TB7-F:TB10');
    expect(inferMatchUpFormat(sets('6-4 6-3'))).toBe('SET3-S:6/TB7');
    expect(inferMatchUpFormat(sets('6-4 3-6 [10-8]'))).toBe('SET3-S:6/TB7-F:TB10');
    expect(inferMatchUpFormat(sets('8-5'))).toBe('SET1-S:8/TB7');
  });
});

describe('players', () => {
  const base = {
    zpin: 'ZTAJ0049', firstName: 'Mutale', lastName: 'Mulenga', gender: 'female',
    dateOfBirth: new Date('2012-03-04T00:00:00Z'), email: 'p@example.com',
  };

  it('maps a local player with ZMB nationality', () => {
    const row = toWtnPlayer(base);
    expect(row).toMatchObject({
      NationalPlayerID: 'ZTAJ0049', FamilyName: 'Mulenga', GivenName: 'Mutale', FullName: 'Mutale Mulenga',
      NationalityCode: 'ZMB', BirthDate: '2012-03-04', Sex: 'F', OptedOutOfPublicDataConsent: 'FALSE',
    });
    expect(playerProblems(base, new Date('2026-11-20'))).toEqual([]);
    expect(playerProblems({ ...base, dateOfBirth: new Date('2018-01-01') }, new Date('2026-11-20')))
      .toContain('under 9: WTN does not accept them yet');
  });

  it('needs a nationality for international players', () => {
    expect(playerProblems({ ...base, isInternational: true })).toContain('international player without nationality');
    expect(toWtnPlayer({ ...base, isInternational: true, nationalityCode: 'ZWE' }).NationalityCode).toBe('ZWE');
  });

  it('lists players who cannot be sent, with the reason', () => {
    const ex = excludedPlayers([
      base,
      { ...base, zpin: 'Z2', wtnConsent: { optedOut: true } },
      { ...base, zpin: 'Z3', dateOfBirth: new Date('2019-06-01') },
    ], new Date('2026-11-20'));
    expect([...ex.keys()]).toEqual(['Z2', 'Z3']);
    expect(ex.get('Z3')).toMatch(/under 9/);
  });

  it('standardises names to plain upper-case letters', () => {
    expect(standardName('Chishimba-Mwansa José')).toBe('CHISHIMBA-MWANSA JOSE');
  });

  it('maps age groups', () => {
    expect(ageCategoryCode('U14')).toBe('U14');
    expect(ageCategoryCode('Open')).toBe('OPEN');
    expect(ageCategoryCode('35+')).toBe('35O');
  });
});

describe('toWtnMatchUps', () => {
  const tournament = {
    _id: 't1', name: 'Test Open ', startDate: '2026-05-14', endDate: '2026-05-17',
    venue: 'Ndola Tennis Club', city: 'Ndola', tournamentLevel: 'national',
  };
  const entries = [
    { playerId: 'a', playerZpin: 'Z1', partnerZpin: 'Z5' },
    { playerId: 'b', playerZpin: 'Z2', partnerZpin: 'Z6' },
    { playerId: 'c', playerZpin: 'Z3' },
    { playerId: 'd' }, // no ZPIN on the entry
  ];
  const m = (n, p1, p2, winner, score, extra = {}) => ({
    matchNumber: n, round: 1, player1: { id: p1, name: p1 }, player2: { id: p2, name: p2 },
    winner, score, status: 'completed', completedTime: '2026-05-15T10:00:00Z', ...extra,
  });

  it('maps singles, skips byes and unplayed matches', () => {
    const category = {
      _id: 'c1', name: 'Boys U14', ageGroup: 'U14', gender: 'boys', format: 'singles', entries,
      draw: {
        type: 'single_elimination',
        matches: [
          m(1, 'a', 'b', 'b', '4-0 4-2'),
          m(2, 'c', 'bye', 'c', '', { player2: { id: 'bye', isBye: true } }),
          m(3, 'a', 'c', null, ''),
        ],
      },
    };
    const { rows, skipped } = toWtnMatchUps(tournament, category);
    expect(skipped).toEqual([]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      MatchUpID: 'ZTA-t1-c1-main-1', Side1Player1ID: 'Z1', Side2Player1ID: 'Z2', WinningSide: 2,
      Score: '0-4 2-4', MatchUpStatus: 'COMPLETED', MatchUpType: 'SINGLES', AgeCategoryCode: 'U14',
      Gender: 'M', TournamentName: 'Test Open', MatchUpFormat: 'SET3-S:4/TB7', DrawStructure: 'KO',
      MatchUpStartDate: '2026-05-15', TournamentLevel: 'NAT', RoundPosition: 1,
    });
  });

  it('counts round-robin matches once even though they are stored twice', () => {
    const shared = m(1, 'a', 'b', 'a', '6-1 6-1');
    const category = {
      _id: 'c2', name: 'Girls U12', ageGroup: 'U12', gender: 'girls', format: 'singles', entries,
      draw: { type: 'round_robin', matches: [shared], roundRobinGroups: [{ groupName: 'A', matches: [shared] }] },
    };
    const r = toWtnMatchUps(tournament, category);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].DrawStructure).toBe('RR');
  });

  it('builds the API input with a winner-first structured score', () => {
    const category = {
      _id: 'c6', name: 'Mens Singles', ageGroup: 'Open', gender: 'mens', format: 'singles', entries,
      draw: { type: 'single_elimination', matches: [m(1, 'a', 'b', 'b', '6-7(5) 6-3 [10-6]')] },
    };
    const r = toWtnMatchUps(tournament, category, { wtnTournamentId: 'W1' });
    expect(r.inputs[0]).toMatchObject({
      providerMatchId: 'ZTA-t1-c6-main-1', tournamentId: 'W1', winningSide: 'SIDE2', status: 'COMPLETED',
      type: 'SINGLES', gender: 'M', tournamentLevel: 'NAT', drawStructure: 'KO',
      sides: [
        { sideNumber: 'SIDE1', players: [{ personId: { identifier: 'Z1', type: 'NationalID' }, playerNumber: 1 }] },
        { sideNumber: 'SIDE2', players: [{ personId: { identifier: 'Z2', type: 'NationalID' }, playerNumber: 1 }] },
      ],
      // Typed winner-first: the winner (side 2) lost set 1 in a tiebreak 6-7(5), then won 6-3 and [10-6].
      // Set and tiebreak numbers are from the match winner's side.
      score: {
        sets: [
          { winnerGamesWon: 6, loserGamesWon: 7, tiebreaker: { winnerPointsWon: 5, loserPointsWon: 7 } },
          { winnerGamesWon: 6, loserGamesWon: 3 },
        ],
        superTiebreak: { winnerPointsWon: 10, loserPointsWon: 6 },
      },
    });
  });

  it('includes both partners for doubles', () => {
    const category = {
      _id: 'c3', name: 'Mens Doubles', ageGroup: 'Open', gender: 'mens', format: 'doubles', entries,
      draw: { type: 'single_elimination', matches: [m(1, 'a', 'b', 'a', '6-3 6-4')] },
    };
    expect(toWtnMatchUps(tournament, category).rows[0]).toMatchObject({
      Side1Player1ID: 'Z1', Side1Player2ID: 'Z5', Side2Player1ID: 'Z2', Side2Player2ID: 'Z6', MatchUpType: 'DOUBLES',
    });
  });

  it('reports matches it cannot send, with the reason', () => {
    const category = {
      _id: 'c4', name: 'X', ageGroup: 'U10', gender: 'girls', format: 'singles', entries,
      draw: {
        type: 'single_elimination',
        matches: [m(1, 'a', 'd', 'a', '4-0 4-0'), m(2, 'a', 'b', 'a', 'six love'), m(3, 'a', 'b', 'a', '6-4 4-6')],
      },
    };
    const { rows, skipped } = toWtnMatchUps(tournament, category);
    expect(rows).toHaveLength(0);
    expect(skipped.map((s) => s.reason)).toEqual([
      expect.stringMatching(/without ZPIN/), expect.stringMatching(/unreadable/), expect.stringMatching(/does not/),
    ]);
  });

  it('uses a ZPIN looked up from users when the entry has none, and honours opt-outs', () => {
    const category = {
      _id: 'c5', name: 'X', ageGroup: 'U10', gender: 'girls', format: 'singles', entries,
      draw: { type: 'single_elimination', matches: [m(1, 'a', 'd', 'a', 'W/O', { status: 'walkover' })] },
    };
    const zpinByPlayerId = new Map([['d', 'Z4']]);
    expect(toWtnMatchUps(tournament, category, { zpinByPlayerId }).rows[0])
      .toMatchObject({ Side2Player1ID: 'Z4', MatchUpStatus: 'WALKOVER', Score: '' });
    const r = toWtnMatchUps(tournament, category, { zpinByPlayerId, excludedZpins: new Map([['Z4', 'opted out of publication']]) });
    expect(r.rows).toHaveLength(0);
    expect(r.skipped[0].reason).toBe('player Z4 not sent: opted out of publication');
  });
});

describe('toCsv', () => {
  it('quotes cells that need it and keeps the template column order', () => {
    const csv = toCsv(['A', 'B'], [{ A: 'x, y', B: 'say "hi"' }]);
    expect(csv).toBe('A,B\r\n"x, y","say ""hi"""\r\n');
    expect(MATCH_COLUMNS[0]).toBe('MatchUpID');
  });
});
