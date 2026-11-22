import crypto from 'crypto';
import User from '../models/User.js';
import Tournament from '../models/Tournament.js';
import WtnSyncItem, { WtnState } from '../models/WtnSyncItem.js';
import { isWtnEnabled, missingWtnConfig } from '../services/wtn/client.js';
import { runSync, pullRatings, enqueuePlayer, enqueueCategory } from '../services/wtn/syncWorker.js';
import { buildHistoricExport } from '../services/wtn/historic.js';

// @desc    Sync status: counts by status, items needing attention, config state
// @route   GET /api/wtn/status
export const getStatus = async (req, res) => {
  try {
    const counts = await WtnSyncItem.aggregate([{ $group: { _id: { kind: '$kind', status: '$status' }, n: { $sum: 1 } } }]);
    const problems = await WtnSyncItem.find({ $or: [{ status: 'failed' }, { status: 'pending', lastError: { $ne: null } }] })
      .sort({ updatedAt: -1 }).limit(200).lean();
    const ratings = await WtnState.findById('ratingsPulledAt').lean();
    const withTennisId = await User.countDocuments({ 'wtn.tennisId': { $nin: [null, ''] } });
    res.json({
      success: true,
      data: {
        enabled: isWtnEnabled(),
        missingConfig: missingWtnConfig(),
        counts: counts.map((c) => ({ kind: c._id.kind, status: c._id.status, count: c.n })),
        problems,
        ratingsPulledAt: ratings?.value || null,
        playersWithTennisId: withTennisId,
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Retry one item now
// @route   POST /api/wtn/items/:id/retry
export const retryItem = async (req, res) => {
  try {
    const item = await WtnSyncItem.findByIdAndUpdate(req.params.id,
      { $set: { status: 'pending', attempts: 0, nextAttemptAt: new Date() } }, { new: true });
    if (!item) return res.status(404).json({ success: false, message: 'Item not found' });
    runSync().catch(() => {});
    res.json({ success: true, data: item });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Queue every player with a ZPIN and every finalized draw (first switch-on)
// @route   POST /api/wtn/enqueue-all
export const enqueueAll = async (req, res) => {
  try {
    if (!isWtnEnabled()) return res.status(400).json({ success: false, message: 'WTN sync is not enabled' });
    const users = await User.find({ zpin: { $nin: [null, ''] } }).select('zpin firstName lastName').lean();
    for (const u of users) await enqueuePlayer(u);
    const tournaments = await Tournament.find({ startDate: { $gte: new Date('2024-01-01') } })
      .select('name categories._id categories.name categories.draw.finalized').lean();
    let categories = 0;
    for (const t of tournaments) {
      for (const c of t.categories || []) {
        if (c.draw?.finalized) { await enqueueCategory(t, c); categories++; }
      }
    }
    res.json({ success: true, data: { players: users.length, categories } });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Run the sync now (admin button, or the nightly GitHub Action with the shared secret)
// @route   POST /api/wtn/run
export const runNow = async (req, res) => {
  try {
    const sync = await runSync();
    const ratings = req.query.ratings === '1' ? await pullRatings() : undefined;
    res.json({ success: true, data: { sync, ratings } });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Download the historic files for World Tennis
// @route   GET /api/wtn/export/:file   (players.csv | matches.csv | report.txt)
export const downloadExport = async (req, res) => {
  try {
    const files = { 'players.csv': 'playersCsv', 'matches.csv': 'matchesCsv', 'report.txt': 'report' };
    const field = files[req.params.file];
    if (!field) return res.status(404).json({ success: false, message: 'Unknown file' });
    const out = await buildHistoricExport();
    const isCsv = req.params.file.endsWith('.csv');
    res.setHeader('Content-Type', isCsv ? 'text/csv; charset=utf-8' : 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="ZTA-WTN-${req.params.file}"`);
    res.send((isCsv ? '﻿' : '') + out[field]);
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/** Lets the nightly GitHub Action call /run with a shared secret instead of a login. */
export const allowRunSecret = (req, res, next) => {
  const secret = process.env.WTN_RUN_SECRET;
  const given = req.get('x-wtn-run-secret');
  if (secret && given && given.length === secret.length
      && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(secret))) {
    req.wtnRunViaSecret = true;
  }
  next();
};
