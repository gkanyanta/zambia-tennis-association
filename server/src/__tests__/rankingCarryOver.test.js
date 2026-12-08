import { describe, it, expect } from '@jest/globals';
import { planCarryOver, resultYear, isOpeningBalance } from '../utils/rankingCarryOver.js';

const res = (tournamentName, date, points, extra = {}) => ({
  tournamentName, tournamentDate: new Date(date), points, year: Number(date.slice(0, 4)), ...extra,
});
const row = (o) => ({ rankingPeriod: '2026', isActive: true, tournamentResults: [], ...o });

describe('resultYear / isOpeningBalance', () => {
  it('uses the tournament date in Lusaka time, not the stored year', () => {
    expect(resultYear({ tournamentDate: new Date('2025-12-19'), year: 2026 })).toBe(2025);
    // 31 Dec 23:00 UTC is already 1 January in Lusaka
    expect(resultYear({ tournamentDate: new Date('2026-12-31T23:00:00Z'), year: 2026 })).toBe(2027);
    expect(resultYear({ year: 2026 })).toBe(2026);
  });
  it('recognises opening balances', () => {
    expect(isOpeningBalance({ tournamentName: 'Opening Balance 2026' })).toBe(true);
    expect(isOpeningBalance({ tournamentName: 'Zambia Open 2026' })).toBe(false);
  });
});

describe('planCarryOver', () => {
  const dobs = { p1: '2015-03-01', p2: '2014-05-01', p3: null };
  const dobFor = (r) => dobs[r.playerId] ?? null;

  it('carries last year results, dropping opening balances and older results', () => {
    const prev = [row({
      playerId: 'p1', playerName: 'A', category: 'boys_12u',
      tournamentResults: [
        res('Opening Balance 2026', '2026-01-01', 200),
        res('Harare Open', '2025-12-19', 9, { year: 2026 }),
        res('Zambia Closed 2026', '2026-07-03', 36),
      ],
    })];
    const plan = planCarryOver({ year: 2027, prevRows: prev, curRows: [], dobFor });
    expect(plan.creates).toHaveLength(1);
    expect(plan.creates[0].rankingPeriod).toBe('2027');
    expect(plan.creates[0].tournamentResults.map(r => r.tournamentName)).toEqual(['Zambia Closed 2026']);
    expect(plan.creates[0].tournamentResults[0].carriedOver).toBe(true);
  });

  it('does not carry a junior who is too old for the age group (no crossing over)', () => {
    const prev = [row({ playerId: 'p2', playerName: 'B', category: 'girls_12u',
      tournamentResults: [res('Zambia Closed 2026', '2026-07-03', 60)] })];
    const plan = planCarryOver({ year: 2027, prevRows: prev, curRows: [], dobFor });
    expect(plan.creates).toHaveLength(0);
    expect(plan.skippedAgedOut).toHaveLength(1);
  });

  it('carries a junior whose date of birth is unknown', () => {
    const prev = [row({ playerId: 'p3', playerName: 'C', category: 'boys_14u',
      tournamentResults: [res('Midlands Open 2026', '2026-10-09', 18)] })];
    expect(planCarryOver({ year: 2027, prevRows: prev, curRows: [], dobFor }).creates).toHaveLength(1);
  });

  it('merges into an existing row, keeps its own results and is idempotent', () => {
    const prev = [row({ playerId: 'p1', playerName: 'A', category: 'boys_12u',
      tournamentResults: [res('Zambia Closed 2026', '2026-07-03', 36)] })];
    const cur = [row({ playerId: 'p1', playerName: 'A', category: 'boys_12u', rankingPeriod: '2027',
      tournamentResults: [res('Zambia Open 2027', '2027-02-01', 100)] })];
    const plan = planCarryOver({ year: 2027, prevRows: prev, curRows: cur, dobFor });
    expect(plan.updates).toHaveLength(1);
    const merged = plan.updates[0].tournamentResults;
    expect(merged.map(r => r.tournamentName).sort()).toEqual(['Zambia Closed 2026', 'Zambia Open 2027']);

    cur[0].tournamentResults = merged;
    const again = planCarryOver({ year: 2027, prevRows: prev, curRows: cur, dobFor });
    expect(again.updates).toHaveLength(0);
    expect(again.creates).toHaveLength(0);
  });

  it('follows a change to last year: an edited result is replaced, a removed one dropped', () => {
    const cur = [row({ playerId: 'p1', playerName: 'A', category: 'boys_12u', rankingPeriod: '2027',
      tournamentResults: [res('Zambia Closed 2026', '2026-07-03', 36, { carriedOver: true })] })];
    const edited = [row({ playerId: 'p1', playerName: 'A', category: 'boys_12u',
      tournamentResults: [res('Zambia Closed 2026', '2026-07-03', 60)] })];
    const plan = planCarryOver({ year: 2027, prevRows: edited, curRows: cur, dobFor });
    expect(plan.updates[0].tournamentResults.map(r => r.points)).toEqual([60]);

    const removed = [row({ playerId: 'p1', playerName: 'A', category: 'boys_12u', tournamentResults: [] })];
    const plan2 = planCarryOver({ year: 2027, prevRows: removed, curRows: cur, dobFor });
    expect(plan2.deletes).toHaveLength(1);
  });

  it('matches by ZPIN and by name for rows without a player account', () => {
    const prev = [
      row({ playerZpin: 'ZTAS0001', playerName: 'Z', category: 'men_senior', tournamentResults: [res('X 2026', '2026-05-01', 9)] }),
      row({ playerName: 'Walk In', category: 'men_senior', tournamentResults: [res('X 2026', '2026-05-01', 5)] }),
    ];
    const cur = [
      row({ playerZpin: 'ZTAS0001', playerName: 'Z.', category: 'men_senior', rankingPeriod: '2027' }),
      row({ playerName: 'walk in ', category: 'men_senior', rankingPeriod: '2027' }),
    ];
    const plan = planCarryOver({ year: 2027, prevRows: prev, curRows: cur, dobFor });
    expect(plan.creates).toHaveLength(0);
    expect(plan.updates).toHaveLength(2);
  });

  it('keeps a linked row and a name-only duplicate apart, stably', () => {
    const prev = [
      row({ playerName: 'Fred Siame', category: 'boys_12u', tournamentResults: [res('A 2026', '2026-08-14', 20)] }),
      row({ playerId: 'p9', playerZpin: 'ZTAJ0269', playerName: 'Fred Siame', category: 'boys_12u', tournamentResults: [res('B 2026', '2026-09-25', 30)] }),
    ];
    const first = planCarryOver({ year: 2027, prevRows: prev, curRows: [], dobFor: () => null });
    expect(first.creates).toHaveLength(2);
    const again = planCarryOver({ year: 2027, prevRows: prev, curRows: first.creates, dobFor: () => null });
    expect(again.updates).toHaveLength(0);
    expect(again.deletes).toHaveLength(0);
  });
});
