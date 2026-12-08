import Ranking from '../models/Ranking.js';
import User from '../models/User.js';
import Tournament from '../models/Tournament.js';
import { ensureRankingRollover, currentRankingYear } from '../services/rankingRollover.js';

// Make sure this year's ranking already carries last year's results before
// serving it. A failure here must not take the rankings page down.
const rollover = () => ensureRankingRollover().catch(err =>
  console.error('[rankings] carry-over failed:', err.message));

const CARRIED_MESSAGE = (ranking) =>
  `This result was carried over from the ${Number(ranking.rankingPeriod) - 1} rankings. ` +
  `Change it there; this year's ranking follows automatically.`;

// @desc    Get rankings by category
// @route   GET /api/rankings/:category
// @access  Public
export const getRankingsByCategory = async (req, res) => {
  try {
    const { category } = req.params;
    await rollover();
    // One year at a time: the current year unless another is asked for.
    const period = String(req.query.period || currentRankingYear());

    const query = { category, isActive: true, rankingPeriod: period };

    // Public endpoint: only non-sensitive player fields
    const rankings = await Ranking.find(query)
      .sort({ rank: 1 })
      .populate('playerId', 'firstName lastName zpin club');

    // A linked player's club comes from their player record, which is kept up
    // to date; the club stored on the ranking row is only a fallback for
    // players not linked to an account.
    const data = rankings.map(r => {
      const row = r.toObject();
      if (row.playerId?.club) row.club = row.playerId.club;
      return row;
    });

    res.status(200).json({
      success: true,
      count: data.length,
      data
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// @desc    Ranking years that can be viewed, newest first
// @route   GET /api/rankings/periods/all
// @access  Public
export const getRankingPeriods = async (req, res) => {
  try {
    await rollover();
    const current = currentRankingYear();
    const periods = (await Ranking.distinct('rankingPeriod', { isActive: true }))
      .filter(p => /^\d{4}$/.test(p) && Number(p) <= current)
      .sort((a, b) => Number(b) - Number(a));
    if (!periods.includes(String(current))) periods.unshift(String(current));
    res.status(200).json({ success: true, current: String(current), data: periods });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Get all ranking categories
// @route   GET /api/rankings/categories/all
// @access  Public
export const getAllCategories = async (req, res) => {
  try {
    const categories = await Ranking.distinct('category');
    
    res.status(200).json({
      success: true,
      data: categories
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// @desc    Get player's ranking across all categories
// @route   GET /api/rankings/player/:playerId
// @access  Public
export const getPlayerRankings = async (req, res) => {
  try {
    const { playerId } = req.params;
    const { zpin } = req.query;

    await rollover();
    const rankingPeriod = String(req.query.period || currentRankingYear());
    const orClauses = [{ playerId, isActive: true, rankingPeriod }];
    if (zpin) orClauses.push({ playerZpin: zpin.toUpperCase(), isActive: true, rankingPeriod });

    const rankings = await Ranking.find({ $or: orClauses })
      .sort({ category: 1 });

    // Deduplicate by category (prefer the record with playerId set)
    const byCategory = new Map();
    for (const r of rankings) {
      const existing = byCategory.get(r.category);
      if (!existing || r.playerId) byCategory.set(r.category, r);
    }

    res.status(200).json({
      success: true,
      count: byCategory.size,
      data: Array.from(byCategory.values())
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// @desc    Create or update ranking
// @route   POST /api/rankings
// @access  Private/Admin
export const createOrUpdateRanking = async (req, res) => {
  try {
    const {
      playerName,
      playerZpin,
      club,
      category,
      rank,
      tournamentResults,
      rankingPeriod
    } = req.body;

    // Try to find existing ranking
    let ranking = await Ranking.findOne({
      playerName,
      category,
      rankingPeriod,
      isActive: true
    });

    if (ranking) {
      // Update existing ranking
      ranking.club = club;
      ranking.rank = rank;
      ranking.tournamentResults = tournamentResults;
      ranking.calculateTotalPoints();
      ranking.lastUpdated = Date.now();
    } else {
      // Create new ranking
      ranking = new Ranking({
        playerName,
        playerZpin,
        club,
        category,
        rank,
        tournamentResults,
        rankingPeriod
      });
      ranking.calculateTotalPoints();
    }

    await ranking.save();

    res.status(201).json({
      success: true,
      data: ranking
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// @desc    Update tournament points for a player
// @route   PUT /api/rankings/:id/tournament
// @access  Private/Admin
export const updateTournamentPoints = async (req, res) => {
  try {
    const { id } = req.params;
    const { tournamentName, tournamentDate, points, position, year } = req.body;

    const ranking = await Ranking.findById(id);

    if (!ranking) {
      return res.status(404).json({
        success: false,
        message: 'Ranking not found'
      });
    }

    // Check if tournament result already exists
    const existingResultIndex = ranking.tournamentResults.findIndex(
      result => result.tournamentName === tournamentName && result.year === year
    );

    if (existingResultIndex >= 0 && ranking.tournamentResults[existingResultIndex].carriedOver) {
      return res.status(400).json({ success: false, message: CARRIED_MESSAGE(ranking) });
    }

    if (existingResultIndex >= 0) {
      // Update existing result
      ranking.tournamentResults[existingResultIndex] = {
        tournamentName,
        tournamentDate,
        points,
        position,
        year
      };
    } else {
      // Add new result
      ranking.tournamentResults.push({
        tournamentName,
        tournamentDate,
        points,
        position,
        year
      });
    }

    ranking.calculateTotalPoints();
    ranking.lastUpdated = Date.now();
    await ranking.save();

    // Recalculate rankings for the category
    await Ranking.updateRankings(ranking.category, ranking.rankingPeriod);

    res.status(200).json({
      success: true,
      data: ranking
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// @desc    Delete a single tournament result from a ranking record
// @route   DELETE /api/rankings/:id/tournament/:resultId
// @access  Private/Admin
export const deleteTournamentResult = async (req, res) => {
  try {
    const { id, resultId } = req.params;

    const ranking = await Ranking.findById(id);
    if (!ranking) {
      return res.status(404).json({ success: false, message: 'Ranking not found' });
    }

    if (ranking.tournamentResults.find(r => r._id.toString() === resultId)?.carriedOver) {
      return res.status(400).json({ success: false, message: CARRIED_MESSAGE(ranking) });
    }

    const before = ranking.tournamentResults.length;
    ranking.tournamentResults = ranking.tournamentResults.filter(
      r => r._id.toString() !== resultId
    );

    if (ranking.tournamentResults.length === before) {
      return res.status(404).json({ success: false, message: 'Tournament result not found' });
    }

    ranking.calculateTotalPoints();
    ranking.lastUpdated = Date.now();
    await ranking.save();

    await Ranking.updateRankings(ranking.category, ranking.rankingPeriod);

    res.status(200).json({ success: true, data: ranking });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Bulk import rankings from CSV data
// @route   POST /api/rankings/import
// @access  Private/Admin
export const importRankings = async (req, res) => {
  try {
    const { category, rankingPeriod, data } = req.body;

    const results = {
      created: 0,
      updated: 0,
      errors: []
    };

    for (const row of data) {
      try {
        const ranking = await Ranking.findOneAndUpdate(
          {
            playerName: row.playerName,
            category,
            rankingPeriod,
            isActive: true
          },
          {
            playerName: row.playerName,
            playerZpin: row.playerZpin,
            club: row.club,
            category,
            rank: row.rank,
            tournamentResults: row.tournamentResults,
            totalPoints: row.totalPoints,
            rankingPeriod,
            lastUpdated: Date.now()
          },
          {
            upsert: true,
            new: true,
            setDefaultsOnInsert: true
          }
        );

        if (ranking.createdAt === ranking.updatedAt) {
          results.created++;
        } else {
          results.updated++;
        }
      } catch (error) {
        results.errors.push({
          player: row.playerName,
          error: error.message
        });
      }
    }

    res.status(200).json({
      success: true,
      message: `Import completed: ${results.created} created, ${results.updated} updated`,
      results
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// @desc    Delete ranking
// @route   DELETE /api/rankings/:id
// @access  Private/Admin
export const deleteRanking = async (req, res) => {
  try {
    const ranking = await Ranking.findById(req.params.id);

    if (!ranking) {
      return res.status(404).json({
        success: false,
        message: 'Ranking not found'
      });
    }

    ranking.isActive = false;
    await ranking.save();

    res.status(200).json({
      success: true,
      message: 'Ranking archived successfully'
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// @desc    Link a ranking record to a registered player account by ZPIN
// @route   PATCH /api/rankings/:id/link-player
// @access  Private/Admin
export const linkPlayerToRanking = async (req, res) => {
  try {
    const ranking = await Ranking.findById(req.params.id);
    if (!ranking) {
      return res.status(404).json({ success: false, message: 'Ranking not found' });
    }

    const { zpin } = req.body;
    if (!zpin) {
      return res.status(400).json({ success: false, message: 'ZPIN is required' });
    }

    const user = await User.findOne({ zpin: zpin.trim().toUpperCase() });
    if (!user) {
      return res.status(404).json({ success: false, message: `No player found with ZPIN ${zpin}` });
    }

    // A player may only hold one active ranking row per category and period.
    // Imported lists often carry the same person under a slightly different
    // spelling, so linking can collide with a row that is already theirs.
    const conflict = await Ranking.findOne({
      _id: { $ne: ranking._id },
      playerId: user._id,
      category: ranking.category,
      rankingPeriod: ranking.rankingPeriod,
      isActive: true
    });

    if (conflict && !req.body.merge) {
      return res.status(409).json({
        success: false,
        code: 'RANKING_EXISTS',
        message: `${user.firstName} ${user.lastName} (${user.zpin}) already has a ${ranking.category} ranking for ${ranking.rankingPeriod}: "${conflict.playerName}" with ${conflict.totalPoints} points from ${conflict.tournamentResults.length} result(s). Merge the two rows to combine their results.`,
        data: {
          conflictId: conflict._id,
          conflictName: conflict.playerName,
          conflictPoints: conflict.totalPoints,
          conflictResults: conflict.tournamentResults.length,
          thisName: ranking.playerName,
          thisPoints: ranking.totalPoints,
          thisResults: ranking.tournamentResults.length
        }
      });
    }

    let mergedResults = 0;
    if (conflict) {
      // Fold the other row's results into this one, keyed on tournament and
      // year so a result held by both is not counted twice.
      const keyOf = (r) => `${(r.tournamentName || '').trim().toLowerCase()}|${r.year}`;
      const byKey = new Map(ranking.tournamentResults.map(r => [keyOf(r), r]));

      for (const result of conflict.tournamentResults) {
        const key = keyOf(result);
        const existing = byKey.get(key);
        if (!existing) {
          const copy = result.toObject ? result.toObject() : { ...result };
          delete copy._id;
          ranking.tournamentResults.push(copy);
          byKey.set(key, copy);
          mergedResults++;
        } else if ((result.points || 0) + (result.upsetBonus || 0) > (existing.points || 0) + (existing.upsetBonus || 0)) {
          // Same tournament recorded twice — keep the better record
          existing.points = result.points;
          existing.position = result.position;
          existing.upsetBonus = result.upsetBonus;
          existing.tournamentDate = result.tournamentDate;
          mergedResults++;
        }
      }

      // Retire the other row first: the unique index only counts active rows,
      // so it has to let go of the player before this row can take them. The
      // row itself is kept, not deleted, so nothing is lost.
      conflict.isActive = false;
      await conflict.save();

      ranking.calculateTotalPoints();
    }

    ranking.playerId = user._id;
    ranking.playerZpin = user.zpin;
    ranking.playerName = `${user.firstName} ${user.lastName}`;
    await ranking.save();

    if (conflict) {
      await Ranking.updateRankings(ranking.category, ranking.rankingPeriod);
    }

    res.status(200).json({
      success: true,
      message: conflict
        ? `Linked to ${user.firstName} ${user.lastName} (${user.zpin}) and merged "${conflict.playerName}" into this row (${mergedResults} result(s) added, ${ranking.totalPoints} points total).`
        : `Linked to ${user.firstName} ${user.lastName} (${user.zpin})`,
      data: ranking
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Get doubles pair rankings (combined points per pair) from tournament entries
// @route   GET /api/rankings/pairs/:category  (men_doubles | women_doubles | mixed_doubles)
// @access  Public
export const getDoublesPairRankings = async (req, res) => {
  try {
    const { category } = req.params;

    const formatMap = {
      men_doubles: { format: 'doubles', gender: 'mens' },
      women_doubles: { format: 'doubles', gender: 'womens' },
      mixed_doubles: { format: 'mixed_doubles', gender: 'mixed' },
    };
    const spec = formatMap[category];
    if (!spec) return res.status(400).json({ success: false, message: 'Invalid doubles category' });

    const tournaments = await Tournament.find({
      'categories.format': spec.format,
    }).select('name categories');

    const pairMap = new Map();

    for (const tournament of tournaments) {
      for (const cat of tournament.categories) {
        if (cat.format !== spec.format) continue;
        if (spec.gender !== 'mixed' && cat.gender !== spec.gender) continue;

        for (const entry of cat.entries) {
          if (!entry.playerZpin || !entry.partnerZpin) continue;
          if (entry.playerZpin === 'PENDING' || entry.partnerZpin === 'PENDING') continue;

          const combined = (entry.doublesPoints || 0) + (entry.partnerDoublesPoints || 0);
          const key = [entry.playerZpin, entry.partnerZpin].sort().join('|');

          if (!pairMap.has(key) || pairMap.get(key).combinedPoints < combined) {
            pairMap.set(key, {
              playerName: entry.playerName,
              playerZpin: entry.playerZpin,
              partnerName: entry.partnerName,
              partnerZpin: entry.partnerZpin,
              playerPoints: entry.doublesPoints || 0,
              partnerPoints: entry.partnerDoublesPoints || 0,
              combinedPoints: combined,
            });
          }
        }
      }
    }

    const pairs = Array.from(pairMap.values())
      .sort((a, b) => b.combinedPoints - a.combinedPoints)
      .map((p, i) => ({ ...p, rank: i + 1 }));

    res.status(200).json({ success: true, count: pairs.length, data: pairs });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Recalculate rankings for a category
// @route   POST /api/rankings/recalculate/:category
// @access  Private/Admin
export const recalculateRankings = async (req, res) => {
  try {
    const { category } = req.params;
    const { rankingPeriod } = req.body;

    const rankings = await Ranking.updateRankings(category, rankingPeriod);

    res.status(200).json({
      success: true,
      message: 'Rankings recalculated successfully',
      data: rankings
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};
