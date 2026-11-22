/**
 * Sends queued players and finished draws to World Tennis, and pulls
 * players' WTN ratings back.
 *
 * Order matters (docs: creating-objects.md): persons first, then the
 * tournament, then its matchUps. Everything is idempotent on WTN's side
 * (persons are matched on nationalID; tournaments and matchUps are upserted
 * on our provider ids), so a retry never creates duplicates.
 */
import crypto from 'crypto';
import User from '../../models/User.js';
import Tournament from '../../models/Tournament.js';
import WtnSyncItem, { WtnState } from '../../models/WtnSyncItem.js';
import {
  isWtnEnabled, wtnGraphql, WtnRetryableError, WTN_MAX_BATCH,
  CREATE_BATCH_PERSONS, UPDATE_PERSON, UPSERT_BATCH_TOURNAMENTS, UPSERT_BATCH_MATCHUPS, PERSONS_AND_RATINGS,
} from './client.js';
import { toPersonInput, toTournamentInput, toWtnMatchUps, playerProblems, excludedPlayers } from './mapping.js';

const MAX_ATTEMPTS = 8;
const hash = (obj) => crypto.createHash('sha1').update(JSON.stringify(obj)).digest('hex');
const chunk = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));
const log = (...a) => console.log('[wtn]', ...a);

// ─── Queueing (called from controllers; never throws, never blocks the request) ──

async function enqueue(kind, key, ref, label) {
  if (!isWtnEnabled()) return;
  try {
    await WtnSyncItem.updateOne(
      { kind, key },
      { $set: { ref, label, status: 'pending', attempts: 0, nextAttemptAt: new Date(), lastError: null } },
      { upsert: true },
    );
    kick();
  } catch (err) {
    console.error('[wtn] enqueue failed', kind, key, err.message);
  }
}

/** Queue a player (new, changed, or consent changed). */
export const enqueuePlayer = (user) => (user?.zpin
  ? enqueue('person', user.zpin, user._id, `${user.firstName} ${user.lastName}`)
  : Promise.resolve());

/** Queue all matches of a finalized category (also used after a correction). */
export const enqueueCategory = (tournament, category) => enqueue(
  'category', `${tournament._id}:${category._id}`, tournament._id,
  `${String(tournament.name || '').trim()} / ${category.name}`,
);

// ─── Running ────────────────────────────────────────────────────────────────

let running = null;
let kickTimer = null;

/** Run the worker shortly after something is queued (debounced). */
export function kick(delayMs = 5000) {
  if (!isWtnEnabled()) return;
  clearTimeout(kickTimer);
  kickTimer = setTimeout(() => { runSync().catch((e) => console.error('[wtn] sync error', e.message)); }, delayMs);
  kickTimer.unref?.();
}

/** Process everything due. Safe to call concurrently: overlapping calls share one run. */
export function runSync() {
  if (!isWtnEnabled()) return Promise.resolve({ skipped: 'WTN_ENABLED is not true' });
  if (!running) {
    running = (async () => {
      const persons = await syncPersons();
      const categories = await syncCategories();
      return { persons, categories };
    })().finally(() => { running = null; });
  }
  return running;
}

async function markRetry(item, err) {
  const attempts = item.attempts + 1;
  const giveUp = attempts >= MAX_ATTEMPTS;
  await WtnSyncItem.updateOne({ _id: item._id }, {
    $set: {
      attempts,
      status: giveUp ? 'failed' : 'pending',
      lastError: String(err?.message || err).slice(0, 2000),
      // 10 min, 20 min, 40 min … capped at a day
      nextAttemptAt: new Date(Date.now() + Math.min(2 ** (attempts - 1) * 10 * 60000, 24 * 3600000)),
    },
  });
}

const markFailed = (item, reason) => WtnSyncItem.updateOne({ _id: item._id }, {
  $set: { status: 'failed', lastError: reason, attempts: item.attempts + 1 },
});

const markSent = (item, payloadHash, extra = {}) => WtnSyncItem.updateOne({ _id: item._id }, {
  $set: { status: 'sent', sentAt: new Date(), lastError: null, attempts: 0, ...(payloadHash ? { payloadHash } : {}), ...extra },
});

const due = (kind) => WtnSyncItem.find({ kind, status: 'pending', nextAttemptAt: { $lte: new Date() } })
  .sort({ nextAttemptAt: 1 }).limit(500);

// ─── Persons ────────────────────────────────────────────────────────────────

async function syncPersons() {
  const items = await due('person');
  if (!items.length) return { sent: 0 };
  const users = new Map((await User.find({ _id: { $in: items.map((i) => i.ref) } }).lean()).map((u) => [String(u._id), u]));

  const toCreate = [];      // { item, user, input, h }
  let sent = 0;
  for (const item of items) {
    const user = users.get(String(item.ref));
    if (!user || user.zpin !== item.key) { await markFailed(item, 'player no longer exists or ZPIN changed'); continue; }
    const problems = playerProblems(user);
    // Opted-out players never go to WTN — but if they were sent before, tell WTN they opted out.
    if (user.wtnConsent?.optedOut && !user.wtn?.tennisId) { await markSent(item, null, { lastError: 'opted out: not sent' }); continue; }
    if (problems.length && !user.wtnConsent?.optedOut) { await markFailed(item, `needs fixing: ${problems.join('; ')}`); continue; }

    const input = toPersonInput(user);
    const h = hash(input);
    if (h === item.payloadHash) { await markSent(item, h); continue; }

    if (user.wtn?.tennisId) {
      try {
        const { errors } = await wtnGraphql(UPDATE_PERSON, { id: { identifier: user.wtn.tennisId, type: 'TennisID' }, input });
        if (errors.length) await markRetry(item, errors.map((e) => e.message).join('; '));
        else { await markSent(item, h); sent++; }
      } catch (err) { await markRetry(item, err); if (err instanceof WtnRetryableError) break; }
    } else {
      toCreate.push({ item, user, input, h });
    }
  }

  const newlyAccepted = [];
  for (const batch of chunk(toCreate, WTN_MAX_BATCH)) {
    let result;
    try {
      const { data, errors } = await wtnGraphql(CREATE_BATCH_PERSONS, { input: batch.map((b) => b.input) });
      if (!data?.createBatchPersons) throw new Error(errors.map((e) => e.message).join('; ') || 'no result');
      result = data.createBatchPersons;
    } catch (err) {
      for (const b of batch) await markRetry(b.item, err);
      if (err instanceof WtnRetryableError) break;
      continue;
    }

    // Returned persons → store their Tennis ID
    const tennisIdByZpin = new Map((result.items || []).filter(Boolean).map((p) => [p.nationalID, p.tennisID]));
    // "Person with NationalID: X already exists under TennisID: Y" → already there, take the id
    const errors = result.batchErrors || [];
    for (const e of errors) {
      const m = String(e).match(/NationalID:\s*(\S+)\s+already exists under TennisID:\s*(\S+)/i);
      if (m) tennisIdByZpin.set(m[1], m[2]);
    }
    for (const b of batch) {
      const tennisId = tennisIdByZpin.get(b.user.zpin);
      if (tennisId) {
        await User.updateOne({ _id: b.user._id }, { $set: { 'wtn.tennisId': tennisId } });
        await markSent(b.item, b.h);
        sent++;
        newlyAccepted.push(b.user);
      } else {
        const mine = errors.filter((e) => String(e).includes(b.user.zpin));
        await markRetry(b.item, mine.length ? mine.join('; ') : `not created: ${errors.join('; ') || 'no reason given'}`);
      }
    }
  }
  await requeueDrawsOf(newlyAccepted);
  if (sent) log(`persons sent: ${sent}`);
  return { sent };
}

/**
 * A player accepted by WTN for the first time (e.g. nationality just fixed,
 * or turned 9) makes their earlier, left-out matches sendable: queue again
 * the finalized draws they played in, unless a draw is already waiting.
 */
async function requeueDrawsOf(users) {
  if (!users.length) return;
  const ids = users.map((u) => String(u._id));
  const tournaments = await Tournament.find({ 'categories.entries.playerId': { $in: ids } })
    .select('name categories._id categories.name categories.draw.finalized categories.entries.playerId categories.entries.partnerId')
    .lean();
  const idSet = new Set(ids);
  for (const t of tournaments) {
    for (const c of t.categories || []) {
      if (!c.draw?.finalized) continue;
      const plays = (c.entries || []).some((e) => idSet.has(String(e.playerId)) || idSet.has(String(e.partnerId)));
      if (!plays) continue;
      const key = `${t._id}:${c._id}`;
      const existing = await WtnSyncItem.findOne({ kind: 'category', key }).select('status').lean();
      if (existing?.status !== 'pending') await enqueueCategory(t, c);
    }
  }
}

// ─── Draws (matchUps) ─────────────────────────────────────────────────────

/**
 * Create or update the tournament on WTN (upserted on our providerTournamentId),
 * so a changed name, date or surface reaches WTN with the next results sent.
 */
async function ensureWtnTournament(tournament) {
  const { data, errors } = await wtnGraphql(UPSERT_BATCH_TOURNAMENTS, { input: [toTournamentInput(tournament)] });
  const id = data?.upsertBatchTournaments?.items?.[0]?.id;
  if (!id) {
    const why = [...(data?.upsertBatchTournaments?.batchErrors || []), ...errors.map((e) => e.message)].join('; ');
    throw new Error(`tournament not accepted: ${why || 'no id returned'}`);
  }
  if (tournament.wtnTournamentId !== id) {
    await Tournament.updateOne({ _id: tournament._id }, { $set: { wtnTournamentId: id } });
    tournament.wtnTournamentId = id;
  }
  return id;
}

async function syncCategories() {
  const items = await due('category');
  if (!items.length) return { sent: 0 };

  const users = await User.find({ zpin: { $exists: true, $nin: [null, ''] } })
    .select('zpin wtnConsent dateOfBirth gender isInternational nationalityCode').lean();
  const zpinByPlayerId = new Map(users.map((u) => [String(u._id), u.zpin]));
  const excludedZpins = excludedPlayers(users);
  const knownZpins = new Set(users.map((u) => u.zpin));

  let sent = 0;
  const wtnTournamentIds = new Map();     // one tournament upsert per run
  for (const item of items) {
    const [, categoryId] = item.key.split(':');
    const tournament = await Tournament.findById(item.ref).lean();
    const category = tournament?.categories?.find((c) => String(c._id) === categoryId);
    if (!category?.draw) { await markFailed(item, 'category or draw no longer exists'); continue; }
    if (!category.draw.finalized) { await markFailed(item, 'results not finalized yet'); continue; }

    try {
      const build = (wtnTournamentId) =>
        toWtnMatchUps(tournament, category, { zpinByPlayerId, excludedZpins, knownZpins, wtnTournamentId });
      // Nothing changed since the last send: no need to contact WTN at all
      if (tournament.wtnTournamentId && hash(build(tournament.wtnTournamentId).inputs) === item.payloadHash) {
        await markSent(item, item.payloadHash);
        continue;
      }

      const tid = String(tournament._id);
      if (!wtnTournamentIds.has(tid)) wtnTournamentIds.set(tid, await ensureWtnTournament(tournament));
      const { inputs, skipped } = build(wtnTournamentIds.get(tid));
      const h = hash(inputs);

      const batchErrors = [];
      for (const batch of chunk(inputs, WTN_MAX_BATCH)) {
        const { data, errors } = await wtnGraphql(UPSERT_BATCH_MATCHUPS, { input: batch });
        if (!data?.upsertBatchMatchUps) throw new Error(errors.map((e) => e.message).join('; ') || 'no result');
        batchErrors.push(...(data.upsertBatchMatchUps.batchErrors || []));
      }
      if (batchErrors.length) {
        await markRetry(item, `${batchErrors.length} of ${inputs.length} matches refused: ${batchErrors.slice(0, 10).join('; ')}`);
      } else {
        await markSent(item, h, { sentCount: inputs.length, skippedCount: skipped.length });
        sent += inputs.length;
      }
    } catch (err) {
      await markRetry(item, err);
      if (err instanceof WtnRetryableError) break;
    }
  }
  if (sent) log(`matchUps sent: ${sent}`);
  return { sent };
}

// ─── Ratings pull ─────────────────────────────────────────────────────────

/** Fetch WTN ratings for our players changed since the last pull. */
export async function pullRatings() {
  if (!isWtnEnabled()) return { skipped: 'WTN_ENABLED is not true' };
  const startedAt = new Date();
  const state = await WtnState.findById('ratingsPulledAt').lean();
  const after = state?.value || '2020-01-01T00:00:00Z';

  let skip = 0, updated = 0, total = 0;
  for (;;) {
    const { data, errors } = await wtnGraphql(PERSONS_AND_RATINGS, {
      pageArgs: { limit: WTN_MAX_BATCH, skip },
      filter: { providerId: process.env.WTN_PROVIDER_ID, updatedAt: { after } },
      sort: { direction: 'ASC', field: 'updatedAt' },
    });
    if (!data?.persons) throw new Error(errors.map((e) => e.message).join('; ') || 'no persons result');
    const page = data.persons.items || [];
    total = data.persons.totalItems ?? total;

    for (const p of page) {
      const rating = (type) => (p.worldTennisNumbers || []).find((w) => w.type === type);
      const s = rating('SINGLE'), d = rating('DOUBLE');
      const res = await User.updateOne(
        { $or: [{ 'wtn.tennisId': p.tennisID }, ...(p.nationalID ? [{ zpin: p.nationalID }] : [])] },
        { $set: {
          'wtn.tennisId': p.tennisID,
          'wtn.singles': s?.tennisNumber ?? null,
          'wtn.singlesConfidence': s?.confidence ?? null,
          'wtn.doubles': d?.tennisNumber ?? null,
          'wtn.doublesConfidence': d?.confidence ?? null,
          'wtn.fetchedAt': startedAt,
        } },
      );
      updated += res.modifiedCount || 0;
    }
    skip += page.length;
    if (page.length < WTN_MAX_BATCH) break;
  }

  await WtnState.updateOne({ _id: 'ratingsPulledAt' }, { $set: { value: startedAt.toISOString() } }, { upsert: true });
  log(`ratings pulled: ${updated} players updated (${total} changed since ${after})`);
  return { updated, total };
}
