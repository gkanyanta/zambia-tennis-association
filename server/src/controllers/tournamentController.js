import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import Tournament from '../models/Tournament.js';
import Ranking from '../models/Ranking.js';
import User from '../models/User.js';
import sendEmail from '../utils/sendEmail.js';
import {
  calculateTennisAge,
  calculateAgeOnDec31,
  checkCategoryEligibility,
  getEligibleCategories,
  validateTournamentEntry,
  getCategoryDetails,
  getAllJuniorCategories
} from '../utils/tournamentEligibility.js';
import { generateDrawPDF } from '../utils/generateDrawPDF.js';
import { loadPartnerLogos } from '../utils/pdfBranding.js';
import { getPoints, roundToPosition, rankingCategoryFor } from '../utils/rankingPoints.js';
import { syncFeedInConsolation, consolationHasResults, rebuildLinkedConsolation } from '../utils/feedInConsolation.js';
import { generateBudgetPDF, generateFinanceReportPDF } from '../utils/generateFinancePDF.js';
import { generateOrderOfPlayPDF } from '../utils/generateOrderOfPlayPDF.js';
import MembershipSubscription from '../models/MembershipSubscription.js';
import { generateEntryReference } from '../utils/generateEntryReference.js';
import { enqueueCategory } from '../services/wtn/syncWorker.js';

// Automatically advance tournament status based on dates.
// Does not override statuses that are already correctly set or manually advanced.
const syncTournamentStatus = async (tournament) => {
  const now = new Date();
  const current = tournament.status;
  let next = current;

  if (now > new Date(tournament.endDate)) {
    next = 'completed';
  } else if (now >= new Date(tournament.startDate)) {
    if (['upcoming', 'entries_open', 'entries_closed'].includes(current)) next = 'in_progress';
  } else if (tournament.entryDeadline && now > new Date(tournament.entryDeadline)) {
    if (current === 'entries_open') next = 'entries_closed';
  }

  if (next !== current) {
    tournament.status = next;
    await tournament.save();
    console.log(`Tournament "${tournament.name}" status auto-updated: ${current} → ${next}`);
  }
  return tournament;
};

// Withdrawn and rejected entries no longer hold a place, so they must not stop
// the player entering this or another category again.
const isLiveEntry = e => !['withdrawn', 'rejected'].includes(e.status);

// True if the ZPIN appears on the entry as either the player or the doubles
// partner. A partner is just as entered as the player who named them.
const entryHasZpin = (e, zpin) =>
  !!zpin && zpin !== 'PENDING' && (e.playerZpin === zpin || e.partnerZpin === zpin);

// @desc    Get all tournaments
// @route   GET /api/tournaments
// @access  Public
export const getTournaments = async (req, res) => {
  try {
    const tournaments = await Tournament.find()
      .select('-budget -expenses -manualIncome')
      .sort({ createdAt: -1 });

    await Promise.all(tournaments.map(t => syncTournamentStatus(t)));

    res.status(200).json({
      success: true,
      count: tournaments.length,
      data: tournaments
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// @desc    Get single tournament
// @route   GET /api/tournaments/:id
// @access  Public
export const getTournament = async (req, res) => {
  try {
    const tournament = await Tournament.findById(req.params.id);

    if (!tournament) {
      return res.status(404).json({
        success: false,
        message: 'Tournament not found'
      });
    }

    await syncTournamentStatus(tournament);

    res.status(200).json({
      success: true,
      data: tournament
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// @desc    Create tournament
// @route   POST /api/tournaments
// @access  Private/Admin
export const createTournament = async (req, res) => {
  try {
    console.log('=== CREATE TOURNAMENT REQUEST ===');
    console.log('Request body:', JSON.stringify(req.body, null, 2));
    console.log('Body keys:', Object.keys(req.body));

    const tournament = await Tournament.create(req.body);

    res.status(201).json({
      success: true,
      data: tournament
    });
  } catch (error) {
    console.error('Tournament creation error:', error.message);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// @desc    Update tournament
// @route   PUT /api/tournaments/:id
// @access  Private/Admin
export const updateTournament = async (req, res) => {
  try {
    const tournament = await Tournament.findById(req.params.id);

    if (!tournament) {
      return res.status(404).json({
        success: false,
        message: 'Tournament not found'
      });
    }

    // If the request includes categories, merge them carefully so that
    // existing entries, draws, seeds, and match results are preserved.
    if (req.body.categories && tournament.categories?.length > 0) {
      const existingByCode = new Map();
      for (const cat of tournament.categories) {
        if (cat.categoryCode) existingByCode.set(cat.categoryCode, cat);
      }

      const hasAnyEntries = tournament.categories.some(c => c.entries?.length > 0);

      if (hasAnyEntries) {
        // Merge: preserve existing categories that have entries/draws,
        // update metadata (name, fees, etc.) from incoming data
        const mergedCategories = req.body.categories.map((incoming) => {
          const existing = existingByCode.get(incoming.categoryCode);
          if (existing && existing.entries?.length > 0) {
            // Keep all existing data (entries, draw, seeds, matches),
            // only update safe metadata fields
            existing.name = incoming.name || existing.name;
            existing.drawType = incoming.drawType || existing.drawType;
            existing.maxEntries = incoming.maxEntries ?? existing.maxEntries;
            if (incoming.drawSize !== undefined) existing.drawSize = incoming.drawSize || null;
            if (incoming.entryFee !== undefined) existing.entryFee = incoming.entryFee;
            return existing;
          }
          // New category or empty existing — use incoming as-is
          return incoming;
        });

        // Also keep any existing categories not in the incoming list that have entries
        for (const [code, existing] of existingByCode) {
          if (existing.entries?.length > 0 && !req.body.categories.find(c => c.categoryCode === code)) {
            mergedCategories.push(existing);
          }
        }

        req.body.categories = mergedCategories;
      }
    }

    const before = {
      rankingTournament: !!tournament.rankingTournament,
      grade: tournament.grade,
      name: tournament.name,
      year: new Date(tournament.startDate).getFullYear()
    };
    // Details World Tennis holds for every match of this tournament
    const wtnSnapshot = (t) => JSON.stringify([t.name, t.startDate, t.endDate, t.venue, t.city,
      t.tournamentLevel, t.surfaceCategory, t.indoorOutdoor]);
    const wtnBefore = wtnSnapshot(tournament);

    // Apply all fields from req.body (never the WTN id, which only the sync sets)
    const { wtnTournamentId: _ignored, ...updates } = req.body;
    Object.assign(tournament, updates);
    await tournament.save();

    // Re-send finalized results to World Tennis if those details changed
    if (wtnSnapshot(tournament) !== wtnBefore) {
      for (const c of tournament.categories) if (c.draw?.finalized) enqueueCategory(tournament, c);
    }

    // Points are normally awarded when a category is finalized. If the ranking
    // settings change afterwards, re-apply them to the finalized categories.
    const rankingSettingsChanged =
      before.rankingTournament !== !!tournament.rankingTournament ||
      (tournament.rankingTournament && (
        before.grade !== tournament.grade ||
        before.name !== tournament.name ||
        before.year !== new Date(tournament.startDate).getFullYear()
      ));
    if (rankingSettingsChanged && tournament.categories.some(c => c.draw?.finalized)) {
      if (before.year !== new Date(tournament.startDate).getFullYear()) {
        // Moved to another ranking year — clear the old year's results too
        await syncTournamentRankingPoints(
          { ...tournament.toObject(), name: before.name, startDate: new Date(`${before.year}-06-01`), rankingTournament: false }
        );
      }
      await syncTournamentRankingPoints(tournament, { previousName: before.name });
    }

    res.status(200).json({
      success: true,
      data: tournament
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// @desc    Register for tournament
// @route   POST /api/tournaments/:id/register
// @access  Private
export const registerForTournament = async (req, res) => {
  try {
    const tournament = await Tournament.findById(req.params.id);

    if (!tournament) {
      return res.status(404).json({
        success: false,
        message: 'Tournament not found'
      });
    }

    // Check if already registered
    const alreadyRegistered = tournament.registrations.find(
      reg => reg.user.toString() === req.user.id
    );

    if (alreadyRegistered) {
      return res.status(400).json({
        success: false,
        message: 'Already registered for this tournament'
      });
    }

    // Check if tournament is full
    if (tournament.maxParticipants && tournament.registrations.length >= tournament.maxParticipants) {
      return res.status(400).json({
        success: false,
        message: 'Tournament is full'
      });
    }

    // Add registration
    tournament.registrations.push({
      user: req.user.id,
      category: req.body.category,
      amount: tournament.entryFee,
      paymentStatus: tournament.entryFee > 0 ? 'pending' : 'paid'
    });

    await tournament.save();

    // Send confirmation email
    try {
      await sendEmail({
        email: req.user.email,
        subject: `Tournament Registration - ${tournament.name}`,
        html: `
          <h1>Registration Confirmed!</h1>
          <p>Dear ${req.user.firstName},</p>
          <p>You have successfully registered for <strong>${tournament.name}</strong>.</p>
          <p><strong>Details:</strong></p>
          <ul>
            <li>Date: ${tournament.date}</li>
            <li>Location: ${tournament.location}</li>
            <li>Category: ${req.body.category}</li>
            ${tournament.entryFee > 0 ? `<li>Entry Fee: K${tournament.entryFee} (Payment ${tournament.entryFee > 0 ? 'Pending' : 'Not Required'})</li>` : ''}
          </ul>
          <p>See you at the tournament!</p>
        `
      });
    } catch (emailError) {
      console.error('Email sending failed:', emailError);
    }

    res.status(200).json({
      success: true,
      message: 'Successfully registered for tournament',
      data: tournament
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// @desc    Delete tournament
// @route   DELETE /api/tournaments/:id
// @access  Private/Admin
export const deleteTournament = async (req, res) => {
  try {
    const tournament = await Tournament.findByIdAndDelete(req.params.id);

    if (!tournament) {
      return res.status(404).json({
        success: false,
        message: 'Tournament not found'
      });
    }

    res.status(200).json({
      success: true,
      message: 'Tournament deleted successfully'
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// @desc    Submit entry for tournament category
// @route   POST /api/tournaments/:tournamentId/categories/:categoryId/entries
// @access  Private
export const submitEntry = async (req, res) => {
  try {
    const { tournamentId, categoryId } = req.params;
    const { playerId } = req.body;

    const tournament = await Tournament.findById(tournamentId);

    if (!tournament) {
      return res.status(404).json({
        success: false,
        message: 'Tournament not found'
      });
    }

    const category = tournament.categories.id(categoryId);

    if (!category) {
      return res.status(404).json({
        success: false,
        message: 'Category not found'
      });
    }

    if (category.consolationOf) {
      return res.status(400).json({
        success: false,
        message: 'Players cannot enter a consolation draw directly'
      });
    }

    // Get player information
    const player = await User.findById(playerId);

    if (!player) {
      return res.status(404).json({
        success: false,
        message: 'Player not found'
      });
    }

    // Check if player has required fields
    if (!player.dateOfBirth) {
      return res.status(400).json({
        success: false,
        message: 'Player date of birth is required for tournament entry'
      });
    }

    if (!player.gender) {
      return res.status(400).json({
        success: false,
        message: 'Player gender is required for tournament entry'
      });
    }

    // Check if entries are still open
    if (tournament.status === 'entries_closed' || tournament.status === 'in_progress' || tournament.status === 'completed') {
      return res.status(400).json({
        success: false,
        message: 'Entries are closed for this tournament'
      });
    }

    // Check entry deadline
    if (new Date() > new Date(tournament.entryDeadline)) {
      return res.status(400).json({
        success: false,
        message: 'Entry deadline has passed'
      });
    }

    // Check if category is full
    if (category.entries.length >= category.maxEntries) {
      return res.status(400).json({
        success: false,
        message: 'This category is full'
      });
    }

    // Check if player already entered in this category
    const existingEntry = category.entries.find(e => entryHasZpin(e, player.zpin) && isLiveEntry(e));
    if (existingEntry) {
      return res.status(400).json({
        success: false,
        message: 'Player already entered in this category'
      });
    }

    // Check if player is already entered in another category of the same format
    // (when multiple categories not allowed). Scoped by format rather than a
    // blanket one-category-per-tournament rule, so a player can hold one singles
    // entry and one doubles entry at the same time — the normal case for club
    // tournaments — while still blocking e.g. entering two singles categories.
    if (!tournament.allowMultipleCategories) {
      const otherCategory = tournament.categories.find(cat =>
        cat._id.toString() !== categoryId &&
        cat.format === category.format &&
        cat.entries.some(e => entryHasZpin(e, player.zpin) && isLiveEntry(e))
      );
      if (otherCategory) {
        return res.status(400).json({
          success: false,
          message: `Player is already entered in category '${otherCategory.name}'. This tournament does not allow multiple entries of the same format.`
        });
      }
    }

    // Validate tournament entry eligibility for junior categories
    let eligibilityCheck = { eligible: true, reason: 'Eligible', warnings: [], errors: [] };

    if (category.type === 'junior' && category.categoryCode) {
      const validation = validateTournamentEntry(player, category.categoryCode, tournament.startDate);

      if (!validation.eligible) {
        return res.status(400).json({
          success: false,
          message: 'Player is not eligible for this category',
          errors: validation.errors,
          info: validation.info
        });
      }

      eligibilityCheck = {
        eligible: validation.eligible,
        reason: validation.info.ageCalculationDate
          ? `Player will be ${validation.info.playerAge} years old on ${validation.info.ageCalculationDate}`
          : 'Eligible',
        suggestedCategory: validation.info.suggestedCategory,
        warnings: validation.warnings
      };
    }

    // Senior-eligibility gate: under-14s (tennis age) are ineligible.
    // 14+ juniors may enter senior categories with any ZPIN tier.
    if (category.type === 'senior') {
      const tournamentYear = new Date(tournament.startDate).getFullYear();
      const playerTennisAge = calculateTennisAge(player.dateOfBirth, tournamentYear);
      if (playerTennisAge < 14) {
        return res.status(403).json({
          success: false,
          code: 'TOO_YOUNG_FOR_SENIOR',
          message: `${player.firstName} ${player.lastName} must be at least 14 years old (tennis age) to enter a senior category.`,
          data: { playerId: player._id, playerName: `${player.firstName} ${player.lastName}` }
        });
      }
    }

    // Calculate tennis age (year subtraction — official Dec 31 rule)
    const tournamentYear = new Date(tournament.startDate).getFullYear();
    const ageOnDec31 = calculateTennisAge(player.dateOfBirth, tournamentYear);
    const currentAge = Math.floor((new Date() - new Date(player.dateOfBirth)) / (365.25 * 24 * 60 * 60 * 1000));

    // Block entry if player does not have a paid-up ZPIN
    const activeSub = await MembershipSubscription.findOne({ entityId: new mongoose.Types.ObjectId(player._id.toString()), entityType: 'player', status: 'active' });
    const isActiveMember = activeSub !== null || player.membershipStatus === 'active';
    if (!isActiveMember) {
      return res.status(403).json({
        success: false,
        code: 'ZPIN_NOT_PAID',
        message: `${player.firstName} ${player.lastName} does not have a paid-up ZPIN. Please pay for your ZPIN membership before submitting a tournament entry.`,
        data: { playerId: player._id, playerName: `${player.firstName} ${player.lastName}` }
      });
    }

    // Calculate fee and ZPIN status
    const baseFee = category.entryFee ?? tournament.entryFee ?? 0;
    const isJuniorSub = activeSub?.membershipTypeCode === 'zpin_junior';
    const zpinPaidUp = category.type !== 'senior' || !isJuniorSub;
    const entryFee = zpinPaidUp ? baseFee : Math.ceil(baseFee * 1.5);

    // Generate a reference number for this entry so the player can pay later
    const entryReferenceNumber = generateEntryReference();

    // Look up player's current ranking for this category
    let playerRank = null;
    if (player.zpin) {
      const rankingCat = rankingCategoryFor(category);
      if (rankingCat) {
        const rankingYear = String(tournamentYear);
        const rankDoc = await Ranking.findOne({ playerZpin: player.zpin, category: rankingCat, rankingPeriod: rankingYear, isActive: true }).sort({ createdAt: 1 }).select('rank');
        if (rankDoc) {
          playerRank = rankDoc.rank;
        } else {
          const nameDoc = await Ranking.findOne({
            playerName: { $regex: new RegExp(`^${player.firstName}\\s+${player.lastName}$`, 'i') },
            category: rankingCat, rankingPeriod: rankingYear, isActive: true
          }).select('rank');
          playerRank = nameDoc?.rank ?? null;
        }
      }
    }

    // Create entry data
    const entryData = {
      playerId: player._id.toString(),
      playerName: `${player.firstName} ${player.lastName}`,
      playerZpin: player.zpin || null,
      dateOfBirth: player.dateOfBirth,
      age: currentAge,
      ageOnDec31,
      gender: player.gender,
      clubName: player.club || 'Independent',
      eligibilityCheck,
      status: 'pending_payment',
      paymentStatus: 'unpaid',
      entryFee,
      zpinPaidUp,
      entryReferenceNumber,
      ranking: playerRank,
      payer: { name: `${player.firstName} ${player.lastName}`, email: player.email, phone: player.phone || null, relationship: 'self' }
    };

    // Add entry
    category.entries.push(entryData);
    category.entryCount = category.entries.length;
    await tournament.save();

    // Send confirmation email
    try {
      const webBaseUrl = process.env.WEB_BASE_URL || 'https://zambiatennisassociation.com';
      await sendEmail({
        email: player.email,
        subject: `Tournament Entry Submitted – ${tournament.name}`,
        html: `
          <h2>Entry Submitted</h2>
          <p>Dear ${player.firstName},</p>
          <p>Your entry for <strong>${tournament.name}</strong> has been submitted.</p>
          <ul>
            <li><strong>Category:</strong> ${category.name}</li>
            <li><strong>Date:</strong> ${new Date(tournament.startDate).toLocaleDateString()} – ${new Date(tournament.endDate).toLocaleDateString()}</li>
            <li><strong>Venue:</strong> ${tournament.venue}, ${tournament.city}</li>
          </ul>
          ${baseFee > 0 ? `
          <p><strong>Entry Fee:</strong> K${entryFee}${!zpinPaidUp ? ' (includes 50% surcharge — activate your ZPIN to pay K' + baseFee + ')' : ''}</p>
          <p><strong>Reference Number: ${entryReferenceNumber}</strong></p>
          <p>Please use this reference number when paying. You can pay online at <a href="${webBaseUrl}/pay/tournament">${webBaseUrl}/pay/tournament</a>.</p>
          ` : '<p>No entry fee is required for this category.</p>'}
          <p>Thank you!</p>
        `
      });
    } catch (emailError) {
      console.error('Email sending failed for submitEntry:', emailError);
    }

    res.status(201).json({
      success: true,
      message: 'Entry submitted successfully',
      data: { ...entryData, entryReferenceNumber },
      warnings: eligibilityCheck.warnings
    });
  } catch (error) {
    console.error('Submit entry error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// @desc    Bulk entry actions (approve, confirm payment, waive payment)
// @route   POST /api/tournaments/:tournamentId/entries/bulk
// @access  Private (Admin/Staff)
export const bulkEntryAction = async (req, res) => {
  try {
    const { tournamentId } = req.params;
    const { entryIds, action, categoryId } = req.body;

    if (!entryIds || !Array.isArray(entryIds) || entryIds.length === 0) {
      return res.status(400).json({ success: false, message: 'entryIds array is required' });
    }

    const validActions = ['APPROVE', 'CONFIRM_PAYMENT', 'WAIVE_PAYMENT', 'WAIVE_SURCHARGE', 'WAIVE_PARTNER_SURCHARGE'];
    if (!validActions.includes(action)) {
      return res.status(400).json({ success: false, message: `action must be one of: ${validActions.join(', ')}` });
    }

    const tournament = await Tournament.findById(tournamentId);
    if (!tournament) {
      return res.status(404).json({ success: false, message: 'Tournament not found' });
    }

    const category = tournament.categories.id(categoryId);
    if (!category) {
      return res.status(404).json({ success: false, message: 'Category not found' });
    }

    const results = [];

    for (const entryId of entryIds) {
      const entry = category.entries.id(entryId);
      if (!entry) {
        results.push({ entryId, success: false, error: 'Entry not found' });
        continue;
      }

      try {
        switch (action) {
          case 'APPROVE':
            if (entry.status !== 'pending') {
              results.push({ entryId, success: false, error: `Cannot approve entry with status "${entry.status}"` });
              continue;
            }
            entry.status = 'accepted';
            break;

          case 'CONFIRM_PAYMENT':
            if (entry.status !== 'pending_payment') {
              results.push({ entryId, success: false, error: `Cannot confirm payment for entry with status "${entry.status}"` });
              continue;
            }
            entry.paymentStatus = 'paid';
            entry.paymentDate = new Date();
            entry.paymentMethod = 'manual';
            entry.status = 'pending';
            break;

          case 'WAIVE_PAYMENT':
            if (entry.status !== 'pending_payment') {
              results.push({ entryId, success: false, error: `Cannot waive payment for entry with status "${entry.status}"` });
              continue;
            }
            entry.paymentStatus = 'waived';
            entry.paymentDate = new Date();
            entry.paymentMethod = 'waived';
            entry.status = 'pending';
            break;

          case 'WAIVE_SURCHARGE':
            if (entry.status !== 'pending_payment') {
              results.push({ entryId, success: false, error: `Cannot waive surcharge for entry with status "${entry.status}"` });
              continue;
            }
            if (entry.zpinPaidUp !== false) {
              results.push({ entryId, success: false, error: 'Entry does not have a surcharge (player ZPIN is paid up)' });
              continue;
            }
            if (entry.surchargeWaived === true) {
              results.push({ entryId, success: false, error: 'Surcharge already waived for this entry' });
              continue;
            }
            // Use per-category fee if set, otherwise fall back to tournament fee
            entry.entryFee = category.entryFee ?? tournament.entryFee ?? 0;
            entry.surchargeWaived = true;
            break;

          case 'WAIVE_PARTNER_SURCHARGE':
            if (entry.status !== 'pending_payment') {
              results.push({ entryId, success: false, error: `Cannot waive partner surcharge for entry with status "${entry.status}"` });
              continue;
            }
            if (!entry.partnerName) {
              results.push({ entryId, success: false, error: 'Entry has no doubles partner' });
              continue;
            }
            if (entry.partnerZpinPaidUp !== false) {
              results.push({ entryId, success: false, error: 'Partner does not have a surcharge (partner ZPIN is paid up)' });
              continue;
            }
            if (entry.partnerSurchargeWaived === true) {
              results.push({ entryId, success: false, error: 'Partner surcharge already waived' });
              continue;
            }
            entry.partnerEntryFee = category.entryFee ?? tournament.entryFee ?? 0;
            entry.partnerSurchargeWaived = true;
            break;
        }

        results.push({ entryId, success: true, playerName: entry.playerName });
      } catch (err) {
        results.push({ entryId, success: false, error: err.message });
      }
    }

    await tournament.save();

    const succeeded = results.filter(r => r.success).length;
    const failed = results.filter(r => !r.success).length;

    res.status(200).json({
      success: true,
      message: `${succeeded} entries updated, ${failed} failed`,
      data: { results, succeeded, failed }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Update entry status (accept/reject)
// @route   PUT /api/tournaments/:tournamentId/categories/:categoryId/entries/:entryId
// @access  Private (Admin only)
export const updateEntryStatus = async (req, res) => {
  try {
    const { tournamentId, categoryId, entryId } = req.params;
    const { status, rejectionReason, seed, paymentStatus, paymentReference, waiveSurcharge,
            clubName, partnerName, partnerZpin, partnerClubName } = req.body;

    const tournament = await Tournament.findById(tournamentId);

    if (!tournament) {
      return res.status(404).json({
        success: false,
        message: 'Tournament not found'
      });
    }

    const category = tournament.categories.id(categoryId);

    if (!category) {
      return res.status(404).json({
        success: false,
        message: 'Category not found'
      });
    }

    const entry = category.entries.id(entryId);

    if (!entry) {
      return res.status(404).json({
        success: false,
        message: 'Entry not found'
      });
    }

    // Handle waive surcharge
    if (waiveSurcharge) {
      if (entry.status === 'pending_payment' && entry.zpinPaidUp === false && entry.surchargeWaived !== true) {
        entry.entryFee = category.entryFee ?? tournament.entryFee ?? 0;
        entry.surchargeWaived = true;
      }
    }

    // Update entry
    if (status) entry.status = status;
    if (rejectionReason) entry.rejectionReason = rejectionReason;
    if (seed !== undefined) {
      if (seed === null || seed === 0) {
        entry.seed = undefined;
      } else if (Number.isInteger(seed) && seed >= 1) {
        entry.seed = seed;
      }
    }
    if (paymentStatus) {
      entry.paymentStatus = paymentStatus;
      entry.paymentDate = new Date();
      entry.paymentMethod = paymentStatus === 'waived' ? 'waived' : 'manual';
    }
    if (paymentReference) entry.paymentReference = paymentReference;

    // Editable submission fields
    if (clubName !== undefined) entry.clubName = clubName;
    if (partnerName !== undefined) entry.partnerName = partnerName;
    if (partnerZpin !== undefined) entry.partnerZpin = partnerZpin;
    if (partnerClubName !== undefined) entry.partnerClubName = partnerClubName;

    await tournament.save();

    res.status(200).json({
      success: true,
      data: entry
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// @desc    Bulk update seeds for a category
// @route   PUT /api/tournaments/:tournamentId/categories/:categoryId/seeds
// @access  Private (Admin/Staff)
export const bulkUpdateSeeds = async (req, res) => {
  try {
    const { tournamentId, categoryId } = req.params;
    const { seeds } = req.body;

    if (!seeds || !Array.isArray(seeds)) {
      return res.status(400).json({ success: false, message: 'seeds array is required' });
    }

    const tournament = await Tournament.findById(tournamentId);
    if (!tournament) {
      return res.status(404).json({ success: false, message: 'Tournament not found' });
    }

    const category = tournament.categories.id(categoryId);
    if (!category) {
      return res.status(404).json({ success: false, message: 'Category not found' });
    }

    // Validate: no duplicate seed numbers (ignore 0/null/undefined which mean "unseed")
    const seedNumbers = seeds.filter(s => s.seedNumber != null && s.seedNumber > 0).map(s => s.seedNumber);
    const uniqueSeeds = new Set(seedNumbers);
    if (uniqueSeeds.size !== seedNumbers.length) {
      return res.status(400).json({ success: false, message: 'Duplicate seed numbers are not allowed' });
    }

    // Validate: seed range — must be integer >= 1, or 0/null/undefined to unseed
    const acceptedCount = category.entries.filter(e => e.status === 'accepted').length;
    const maxSeed = Math.min(32, acceptedCount);
    for (const { seedNumber } of seeds) {
      // 0, null, undefined all mean "remove seed" — skip validation
      if (seedNumber == null || seedNumber === 0) continue;
      // Must be positive integer in range
      if (!Number.isInteger(seedNumber) || seedNumber < 1 || seedNumber > maxSeed) {
        return res.status(400).json({ success: false, message: `Seed numbers must be between 1 and ${maxSeed}` });
      }
    }

    const errors = [];

    // Clear existing seeds first
    category.entries.forEach(entry => {
      if (entry.status === 'accepted') {
        entry.seed = undefined;
      }
    });

    // Apply new seeds
    for (const { entryId, seedNumber } of seeds) {
      const entry = category.entries.id(entryId);
      if (!entry) {
        errors.push({ entryId, error: 'Entry not found' });
        continue;
      }
      if (entry.status !== 'accepted') {
        errors.push({ entryId, error: 'Only accepted entries can be seeded' });
        continue;
      }
      if (seedNumber > 0) {
        entry.seed = seedNumber;
      }
    }

    await tournament.save();

    res.status(200).json({
      success: true,
      message: `Seeds updated${errors.length > 0 ? ` (${errors.length} errors)` : ''}`,
      data: category,
      errors
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Auto-seed category based on rankings
// @route   POST /api/tournaments/:tournamentId/categories/:categoryId/auto-seed
// @access  Private (Admin only)
export const autoSeedCategory = async (req, res) => {
  try {
    const { tournamentId, categoryId } = req.params;

    const tournament = await Tournament.findById(tournamentId);

    if (!tournament) {
      return res.status(404).json({
        success: false,
        message: 'Tournament not found'
      });
    }

    const category = tournament.categories.id(categoryId);

    if (!category) {
      return res.status(404).json({
        success: false,
        message: 'Category not found'
      });
    }

    // Get accepted entries with rankings
    const acceptedEntries = category.entries.filter(
      e => e.status === 'accepted' && e.ranking
    );

    if (acceptedEntries.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No accepted entries with rankings to seed'
      });
    }

    // Sort by ranking (lower number = better player)
    acceptedEntries.sort((a, b) => a.ranking - b.ranking);

    // ITF seed count by draw size: 8 → 2, 16 → 4, 32 → 8, 64 and 128 → 16.
    // Draw size comes from all accepted entries, not just the ranked ones.
    const allAccepted = category.entries.filter(e => e.status === 'accepted');
    const drawSize = Math.pow(2, Math.ceil(Math.log2(Math.max(2, allAccepted.length))));
    const maxSeeds = drawSize >= 64 ? 16 : Math.max(1, drawSize / 4);
    const numSeeds = Math.min(acceptedEntries.length, maxSeeds);

    // Clear previous seeds so a re-run never leaves stale seed numbers behind
    allAccepted.forEach(e => { e.seed = undefined; });
    for (let i = 0; i < numSeeds; i++) {
      acceptedEntries[i].seed = i + 1;
    }

    await tournament.save();

    res.status(200).json({
      success: true,
      message: `Successfully seeded top ${numSeeds} players`,
      data: category
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// @desc    Generate draw for category
// @route   POST /api/tournaments/:tournamentId/categories/:categoryId/draw
// @access  Private (Admin only)
// The linked feed-in consolation category, if it already has results (a new
// main draw would orphan them).
const playedLinkedConsolation = (tournament, category) =>
  tournament.categories.find(c => c.consolationOf?.toString() === category._id.toString() && consolationHasResults(c)) || null;

export const generateDraw = async (req, res) => {
  try {
    const { tournamentId, categoryId } = req.params;
    const { draw } = req.body;

    const tournament = await Tournament.findById(tournamentId);

    if (!tournament) {
      return res.status(404).json({
        success: false,
        message: 'Tournament not found'
      });
    }

    const category = tournament.categories.id(categoryId);

    if (!category) {
      return res.status(404).json({
        success: false,
        message: 'Category not found'
      });
    }

    // Check if there are accepted entries
    const acceptedEntries = category.entries.filter(e => e.status === 'accepted');
    if (acceptedEntries.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No accepted entries to generate draw'
      });
    }

    if (playedLinkedConsolation(tournament, category)) {
      return res.status(409).json({ success: false, message: `${playedLinkedConsolation(tournament, category).name} already has results — the main draw can no longer be replaced` });
    }

    // Set the draw (and rebuild a linked feed-in consolation draw to match)
    category.draw = draw;
    rebuildLinkedConsolation(tournament, category);
    await tournament.save();

    res.status(200).json({
      success: true,
      data: category
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// @desc    Save a manually-entered draw (admin recording an offline draw)
// @route   POST /api/tournaments/:tournamentId/categories/:categoryId/draw/manual
// @access  Private (Admin only)
//
// Accepts the same draw payload shape as generateDraw() but skips the
// "accepted entries required" check so walk-in players (no playerId) and
// paper-drawn brackets can be recorded. Players with an empty id are
// treated as walk-ins and rendered from `name` alone.
//
// Overwrite protection: if a draw already exists for the category and any
// of its matches have recorded results (winner set or status !== 'scheduled'),
// the caller must pass `confirmOverwrite: true`, otherwise we refuse.
export const saveManualDraw = async (req, res) => {
  try {
    const { tournamentId, categoryId } = req.params;
    const { draw, confirmOverwrite } = req.body;

    if (!draw || !draw.type) {
      return res.status(400).json({
        success: false,
        message: 'Draw payload is required and must include a type'
      });
    }

    // Validate that every non-bye player slot has a non-empty, unique id.
    // Downstream scoring, RR standings and bracket progression all key off
    // player.id — an empty or duplicated id silently breaks those paths.
    const collectPlayers = () => {
      const all = [];
      for (const m of draw.matches || []) {
        if (m?.player1) all.push({ player: m.player1, where: `match ${m.matchNumber || ''} player1` });
        if (m?.player2) all.push({ player: m.player2, where: `match ${m.matchNumber || ''} player2` });
      }
      for (const g of draw.roundRobinGroups || []) {
        for (const p of g.players || []) all.push({ player: p, where: `group ${g.groupName || ''} roster` });
        for (const m of g.matches || []) {
          if (m?.player1) all.push({ player: m.player1, where: `group ${g.groupName || ''} match player1` });
          if (m?.player2) all.push({ player: m.player2, where: `group ${g.groupName || ''} match player2` });
        }
      }
      for (const m of (draw.knockoutStage && draw.knockoutStage.matches) || []) {
        if (m?.player1) all.push({ player: m.player1, where: `knockout match ${m.matchNumber || ''} player1` });
        if (m?.player2) all.push({ player: m.player2, where: `knockout match ${m.matchNumber || ''} player2` });
      }
      for (const m of (draw.qualifyingStage && draw.qualifyingStage.matches) || []) {
        if (m?.player1) all.push({ player: m.player1, where: `qualifying match ${m.matchNumber || ''} player1` });
        if (m?.player2) all.push({ player: m.player2, where: `qualifying match ${m.matchNumber || ''} player2` });
      }
      return all;
    };
    const slots = collectPlayers();
    const seenIds = new Map();
    for (const { player, where } of slots) {
      if (!player || player.isBye) continue;
      if (!player.id || String(player.id).trim() === '') {
        return res.status(400).json({
          success: false,
          message: `Every non-bye player slot must have a non-empty id (missing at ${where}). Walk-ins should use a synthetic id such as "walkin-<uuid>".`
        });
      }
      if (!player.name || String(player.name).trim() === '') {
        return res.status(400).json({
          success: false,
          message: `Every non-bye player slot must have a name (missing at ${where})`
        });
      }
      const id = String(player.id);
      if (seenIds.has(id) && seenIds.get(id) !== player.name) {
        return res.status(400).json({
          success: false,
          message: `Player id "${id}" appears with two different names ("${seenIds.get(id)}" vs "${player.name}"). Each player needs a unique id.`
        });
      }
      seenIds.set(id, player.name);
    }

    // Every "reserved for a qualifier" slot in the main draw must be fed by
    // exactly one qualifying match, and every qualifying match must feed
    // exactly one such slot — catch dangling references in either direction.
    const placeholderSlots = new Set();
    for (const m of draw.matches || []) {
      if (m?.player1?.isQualifierPlaceholder) placeholderSlots.add(`${m.matchNumber}:player1`);
      if (m?.player2?.isQualifierPlaceholder) placeholderSlots.add(`${m.matchNumber}:player2`);
    }
    const feedTargets = new Set();
    for (const m of (draw.qualifyingStage && draw.qualifyingStage.matches) || []) {
      if (m.advancesToMatchNumber == null || !m.advancesToSlot) {
        return res.status(400).json({
          success: false,
          message: `Qualifying match ${m.matchNumber || ''} must specify advancesToMatchNumber and advancesToSlot`
        });
      }
      const key = `${m.advancesToMatchNumber}:${m.advancesToSlot}`;
      if (feedTargets.has(key)) {
        return res.status(400).json({
          success: false,
          message: `Two qualifying matches both target main draw match ${m.advancesToMatchNumber} (${m.advancesToSlot})`
        });
      }
      feedTargets.add(key);
    }
    if (placeholderSlots.size !== feedTargets.size || [...placeholderSlots].some(k => !feedTargets.has(k))) {
      return res.status(400).json({
        success: false,
        message: 'Qualifier placeholder slots in the main draw must exactly match the qualifying matches that feed them (found a mismatch between placeholders and qualifying-match targets)'
      });
    }

    // A player can't be both a direct main-draw entrant and a qualifying
    // entrant — that would silently duplicate one entrant and drop another
    // from the draw. Backend backstop for the same check the UI enforces.
    const mainDrawPlayerIds = new Set(
      (draw.matches || [])
        .flatMap(m => [m?.player1, m?.player2])
        .filter(p => p && !p.isBye && !p.isQualifierPlaceholder)
        .map(p => String(p.id))
    );
    for (const m of (draw.qualifyingStage && draw.qualifyingStage.matches) || []) {
      for (const p of [m.player1, m.player2]) {
        if (p && !p.isBye && mainDrawPlayerIds.has(String(p.id))) {
          return res.status(400).json({
            success: false,
            message: `${p.name} is placed in both a main-draw slot and a qualifying match`
          });
        }
      }
    }

    const tournament = await Tournament.findById(tournamentId);
    if (!tournament) {
      return res.status(404).json({ success: false, message: 'Tournament not found' });
    }

    const category = tournament.categories.id(categoryId);
    if (!category) {
      return res.status(404).json({ success: false, message: 'Category not found' });
    }

    // Refuse to silently wipe scored matches
    const existing = category.draw;
    if (existing) {
      const hasScoredMatch = [
        ...(existing.matches || []),
        ...((existing.roundRobinGroups || []).flatMap(g => g.matches || [])),
        ...((existing.knockoutStage && existing.knockoutStage.matches) || []),
        ...((existing.qualifyingStage && existing.qualifyingStage.matches) || [])
      ].some(m => m && (m.winner || (m.status && m.status !== 'scheduled')));

      if (hasScoredMatch && !confirmOverwrite) {
        return res.status(409).json({
          success: false,
          code: 'DRAW_HAS_RESULTS',
          message: 'An existing draw for this category has recorded results. Pass confirmOverwrite: true to replace it.'
        });
      }
    }

    if (playedLinkedConsolation(tournament, category)) {
      return res.status(409).json({ success: false, message: `${playedLinkedConsolation(tournament, category).name} already has results — the main draw can no longer be replaced` });
    }

    // Stamp as manual and persist; do not require accepted entries
    category.draw = {
      ...draw,
      mode: 'manual',
      generatedAt: draw.generatedAt || new Date()
    };
    rebuildLinkedConsolation(tournament, category);
    await tournament.save();

    res.status(200).json({
      success: true,
      data: category
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// @desc    Update the round-1 slots of an existing manual draw while
//          preserving match _ids and scores.
// @route   PUT /api/tournaments/:tournamentId/categories/:categoryId/draw/manual/slots
// @access  Private (Admin only)
//
// Body: { slots: [ { id, name, seed?, isBye? }, ... ] }
// Length must equal draw.bracketSize. slots[0] vs slots[1] -> match 1, etc.
//
// For each round-1 match whose player ids would change:
//   - if the match has a recorded result (winner set or status != 'scheduled'),
//     the request is refused with a clear message. The admin must clear the
//     result first (or do a full replace via POST /draw/manual with
//     confirmOverwrite) to avoid silent data loss.
//   - otherwise the player slots are updated in place; match._id is preserved
//     so live scoring, scheduling and any already-advanced winner references
//     stay intact for matches that are not touched.
// Round 2+ slots are not edited directly here — they are populated by
// advancement as results come in.
export const updateManualDrawSlots = async (req, res) => {
  try {
    const { tournamentId, categoryId } = req.params;
    const { slots } = req.body || {};

    if (!Array.isArray(slots) || slots.length === 0) {
      return res.status(400).json({ success: false, message: 'slots array is required' });
    }

    const tournament = await Tournament.findById(tournamentId);
    if (!tournament) return res.status(404).json({ success: false, message: 'Tournament not found' });
    const category = tournament.categories.id(categoryId);
    if (!category) return res.status(404).json({ success: false, message: 'Category not found' });
    if (!category.draw) return res.status(400).json({ success: false, message: 'No draw exists for this category' });
    if (category.draw.type !== 'single_elimination') {
      return res.status(400).json({ success: false, message: 'Slot editing is currently only supported for single-elimination draws' });
    }
    if (category.draw.bracketSize && slots.length !== category.draw.bracketSize) {
      return res.status(400).json({
        success: false,
        message: `Expected ${category.draw.bracketSize} slots, received ${slots.length}`
      });
    }

    // Normalise a slot into a player object
    const toPlayer = (slot) => {
      if (!slot || slot.isBye || !slot.id || !String(slot.id).trim()) {
        return { id: 'bye', name: 'BYE', isBye: true };
      }
      return {
        id: String(slot.id),
        name: slot.name ? String(slot.name).trim() : '',
        seed: slot.seed || undefined,
      };
    };

    const newPlayers = slots.map(toPlayer);

    // Validate non-bye slots have names and unique ids
    const seenIds = new Map();
    for (let i = 0; i < newPlayers.length; i++) {
      const p = newPlayers[i];
      if (p.isBye) continue;
      if (!p.name) {
        return res.status(400).json({
          success: false,
          message: `Slot ${i + 1}: a non-bye player requires a name`
        });
      }
      if (seenIds.has(p.id) && seenIds.get(p.id) !== p.name) {
        return res.status(400).json({
          success: false,
          message: `Slot ${i + 1}: id "${p.id}" is already used by "${seenIds.get(p.id)}"`
        });
      }
      seenIds.set(p.id, p.name);
    }

    // Pair slots into proposed round-1 matches
    const round1 = category.draw.matches.filter(m => m.round === 1).sort((a, b) => a.matchNumber - b.matchNumber);
    const bracketHalf = Math.floor(newPlayers.length / 2);
    if (round1.length !== bracketHalf) {
      return res.status(400).json({
        success: false,
        message: `Expected ${bracketHalf} round-1 matches, found ${round1.length}. The draw appears inconsistent; do a full replace.`
      });
    }

    // First pass: detect refusals before mutating anything
    const changed = [];
    for (let i = 0; i < round1.length; i++) {
      const match = round1[i];
      const p1 = newPlayers[i * 2];
      const p2 = newPlayers[i * 2 + 1];
      const oldP1Id = match.player1?.id || '';
      const oldP2Id = match.player2?.id || '';
      const idsDiffer = oldP1Id !== p1.id || oldP2Id !== p2.id;
      if (!idsDiffer) continue;
      const hasResult = match.winner || (match.status && match.status !== 'scheduled');
      if (hasResult) {
        return res.status(409).json({
          success: false,
          code: 'MATCH_HAS_RESULT',
          message: `Match ${match.matchNumber} already has a recorded result. Clear the result first, or use the full-replace action to rebuild the draw.`
        });
      }
      changed.push({ match, p1, p2 });
    }

    // Second pass: apply updates. Match _id is preserved because we mutate
    // the subdocument in place rather than replacing it.
    for (const { match, p1, p2 } of changed) {
      match.player1 = p1;
      match.player2 = p2;
      // Recompute bye auto-advancement for this match
      const bothByes = p1.isBye && p2.isBye;
      const hasBye = p1.isBye || p2.isBye;
      const realPlayer = p1.isBye ? (p2.isBye ? undefined : p2) : p1;
      if (bothByes) {
        match.status = 'completed';
        match.winner = undefined;
      } else if (hasBye && realPlayer) {
        match.status = 'completed';
        match.winner = realPlayer.id;
      } else {
        match.status = 'scheduled';
        match.winner = undefined;
      }
    }

    // Propagate bye-advanced winners into round 2 for matches we just changed.
    // For each changed round-1 match at index i, its round-2 target is at
    // floor(i / 2) and it takes player1 vs player2 depending on i's parity.
    const round2 = category.draw.matches.filter(m => m.round === 2).sort((a, b) => a.matchNumber - b.matchNumber);
    for (const { match } of changed) {
      const idxInRound = round1.findIndex(m => m._id.toString() === match._id.toString());
      if (idxInRound === -1) continue;
      const nextIdx = Math.floor(idxInRound / 2);
      const isFirst = idxInRound % 2 === 0;
      const r2 = round2[nextIdx];
      if (!r2) continue;
      if (r2.winner || (r2.status && r2.status !== 'scheduled')) continue; // don't touch scored r2
      if (match.winner) {
        const w = match.player1?.id === match.winner ? match.player1 : match.player2;
        if (w) {
          const advanced = { id: w.id, name: w.name, seed: w.seed, isBye: false };
          if (isFirst) r2.player1 = advanced;
          else r2.player2 = advanced;
        }
      } else {
        // No winner — clear whatever was auto-advanced previously from this slot
        if (isFirst) r2.player1 = undefined;
        else r2.player2 = undefined;
      }
    }

    // Round-1 slot changes alter who feeds a linked consolation draw
    syncFeedInConsolation(tournament, category);

    await tournament.save();
    res.status(200).json({ success: true, data: category });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Update match result
// @route   PUT /api/tournaments/:tournamentId/categories/:categoryId/matches/:matchId
// @access  Private (Admin only)
export const updateMatchResult = async (req, res) => {
  try {
    const { tournamentId, categoryId, matchId } = req.params;
    const { winner, score, status } = req.body;

    const tournament = await Tournament.findById(tournamentId);

    if (!tournament) {
      return res.status(404).json({
        success: false,
        message: 'Tournament not found'
      });
    }

    const category = tournament.categories.id(categoryId);

    if (!category) {
      return res.status(404).json({
        success: false,
        message: 'Category not found'
      });
    }

    if (!category.draw) {
      return res.status(400).json({
        success: false,
        message: 'Draw not generated yet'
      });
    }

    // Find and update match — search draw.matches, roundRobinGroups, knockoutStage, then qualifyingStage
    let match = category.draw.matches.id(matchId);
    let matchGroup = null;
    let matchSource = 'draw'; // 'draw' | 'roundRobin' | 'knockout' | 'qualifying'

    if (!match && category.draw.roundRobinGroups) {
      for (const group of category.draw.roundRobinGroups) {
        match = group.matches.id(matchId);
        if (match) {
          matchGroup = group;
          matchSource = 'roundRobin';
          break;
        }
      }
    }

    if (!match && category.draw.knockoutStage?.matches) {
      match = category.draw.knockoutStage.matches.id(matchId);
      if (match) matchSource = 'knockout';
    }

    if (!match && category.draw.qualifyingStage?.matches) {
      match = category.draw.qualifyingStage.matches.id(matchId);
      if (match) matchSource = 'qualifying';
    }

    if (!match) {
      return res.status(404).json({
        success: false,
        message: 'Match not found'
      });
    }

    match.winner = winner;
    match.score = score;
    match.status = status || 'completed';
    match.completedTime = new Date();

    // For single elimination, advance winner to next round (not applicable to
    // qualifying matches, which promote into the main draw via a separate
    // cross-bracket block below instead of same-bracket round advancement)
    if (category.draw.type === 'single_elimination' && matchSource !== 'qualifying') {
      const nextRound = match.round + 1;

      // Find this match's position WITHIN its round (not global matchNumber)
      const currentRoundMatches = category.draw.matches
        .filter(m => m.round === match.round)
        .sort((a, b) => a.matchNumber - b.matchNumber);
      const positionInRound = currentRoundMatches.findIndex(
        m => m._id.toString() === match._id.toString()
      );
      const nextMatchIndex = Math.floor(positionInRound / 2);
      const isFirstPlayer = positionInRound % 2 === 0;

      const nextMatches = category.draw.matches
        .filter(m => m.round === nextRound)
        .sort((a, b) => a.matchNumber - b.matchNumber);
      if (nextMatches[nextMatchIndex]) {
        const winnerPlayer = match.player1.id === match.winner ? match.player1 : match.player2;

        if (isFirstPlayer) {
          nextMatches[nextMatchIndex].player1 = winnerPlayer;
        } else {
          nextMatches[nextMatchIndex].player2 = winnerPlayer;
        }
      }
    }

    // For knockout stage, advance winner to next round
    if (matchSource === 'knockout' && category.draw.knockoutStage) {
      const koMatches = category.draw.knockoutStage.matches;
      const nextRound = match.round + 1;
      const currentRoundMatches = koMatches
        .filter(m => m.round === match.round)
        .sort((a, b) => a.matchNumber - b.matchNumber);
      const positionInRound = currentRoundMatches.findIndex(
        m => m._id.toString() === match._id.toString()
      );
      const nextMatchIndex = Math.floor(positionInRound / 2);
      const isFirstPlayer = positionInRound % 2 === 0;
      const nextMatches = koMatches
        .filter(m => m.round === nextRound)
        .sort((a, b) => a.matchNumber - b.matchNumber);
      if (nextMatches[nextMatchIndex]) {
        const winnerPlayer = match.player1.id === match.winner ? match.player1 : match.player2;
        if (isFirstPlayer) nextMatches[nextMatchIndex].player1 = winnerPlayer;
        else nextMatches[nextMatchIndex].player2 = winnerPlayer;
      }
    }

    // For a qualifying match, promote the winner into their reserved main-draw
    // slot (a different, cross-bracket advancement from the same-bracket cases
    // above). Only overwrites a slot still flagged isQualifierPlaceholder, so
    // a manual edit of that slot elsewhere is never silently clobbered.
    if (matchSource === 'qualifying' && match.winner && match.advancesToMatchNumber != null && match.advancesToSlot) {
      const targetMatch = category.draw.matches.find(m => m.matchNumber === match.advancesToMatchNumber);
      if (targetMatch) {
        const winnerPlayer = match.player1.id === match.winner ? match.player1 : match.player2;
        const currentSlot = targetMatch[match.advancesToSlot];
        if (currentSlot?.isQualifierPlaceholder) {
          targetMatch[match.advancesToSlot] = {
            id: winnerPlayer.id,
            name: winnerPlayer.name,
            seed: winnerPlayer.seed,
            // Carry the "Q1"/"Q2" marker over from the placeholder so the main
            // draw still shows where this player came from once resolved.
            qualifierLabel: currentSlot.qualifierLabel
          };
        }
      }
    }

    // For round robin, recompute group standings after each result
    if (matchGroup) {
      recomputeRoundRobinStandings(matchGroup);
    }

    // Feed main-draw losers into a linked feed-in consolation draw, and
    // auto-advance consolation players who meet a BYE
    syncFeedInConsolation(tournament, category);

    // Round-robin: also sync result to the OTHER copy of the match.
    // Matches exist in both draw.matches and roundRobinGroups[].matches.
    // Ensure both copies have the result so the PDF (which reads groups) works.
    if (category.draw.type === 'round_robin' && match.player1?.id && match.player2?.id) {
      const key = [match.player1.id, match.player2.id].sort().join('|');
      // Sync from draw.matches → group matches
      if (!matchGroup && category.draw.roundRobinGroups) {
        for (const group of category.draw.roundRobinGroups) {
          for (const gMatch of group.matches) {
            if (gMatch.winner || gMatch.score) continue;
            if (!gMatch.player1?.id || !gMatch.player2?.id) continue;
            const gKey = [gMatch.player1.id, gMatch.player2.id].sort().join('|');
            if (gKey === key) {
              gMatch.winner = winner;
              gMatch.score = score;
              gMatch.status = status || 'completed';
              gMatch.completedTime = new Date();
              recomputeRoundRobinStandings(group);
              break;
            }
          }
        }
      }
      // Sync from group matches → draw.matches
      if (matchGroup) {
        for (const dMatch of category.draw.matches) {
          if (dMatch.winner || dMatch.score) continue;
          if (!dMatch.player1?.id || !dMatch.player2?.id) continue;
          const dKey = [dMatch.player1.id, dMatch.player2.id].sort().join('|');
          if (dKey === key) {
            dMatch.winner = winner;
            dMatch.score = score;
            dMatch.status = status || 'completed';
            dMatch.completedTime = new Date();
            break;
          }
        }
      }
    }

    await tournament.save();

    // A correction after results were finalized must reach World Tennis too
    if (category.draw?.finalized) enqueueCategory(tournament, category);

    res.status(200).json({
      success: true,
      data: match
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

/**
 * Recompute round-robin group standings from match results.
 * Called after each match result so standings stay up-to-date in the PDF.
 */
/**
 * Enrich doubles draw player names with partner names (Full Name / Full Name format).
 * Modifies category.draw in place for PDF rendering. Does NOT save to database.
 */
function enrichDoublesNames(category) {
  const entries = category.entries || [];
  const partnerMap = {};
  for (const entry of entries) {
    if (entry.partnerName && entry.playerId) {
      partnerMap[entry.playerId] = entry.partnerName;
    }
    if (entry.partnerName && entry.playerZpin) {
      partnerMap[entry.playerZpin] = entry.partnerName;
    }
  }
  if (Object.keys(partnerMap).length === 0) return;

  const enrichPlayer = (p) => {
    if (!p || !p.id || p.isBye || p.isQualifierPlaceholder) return;
    const partner = partnerMap[p.id];
    if (partner) {
      p.name = `${p.name} / ${partner}`;
    }
  };

  const enrichMatches = (matches) => {
    if (!matches) return;
    for (const m of matches) {
      enrichPlayer(m.player1);
      enrichPlayer(m.player2);
    }
  };

  enrichMatches(category.draw.matches);
  if (category.draw.roundRobinGroups) {
    for (const g of category.draw.roundRobinGroups) {
      enrichMatches(g.matches);
      // Also enrich player names in the players array (used for RR table rows)
      if (g.players) {
        for (const p of g.players) {
          enrichPlayer(p);
        }
      }
    }
  }
  if (category.draw.knockoutStage?.matches) {
    enrichMatches(category.draw.knockoutStage.matches);
  }
  if (category.draw.qualifyingStage?.matches) {
    enrichMatches(category.draw.qualifyingStage.matches);
  }
}

function recomputeRoundRobinStandings(group) {
  const standings = {};
  group.players.forEach(p => {
    standings[p.id] = { playerId: p.id, playerName: p.name, played: 0, won: 0, lost: 0, points: 0 };
  });

  group.matches.forEach(m => {
    if (m.winner && m.player1 && m.player2) {
      if (standings[m.player1.id]) { standings[m.player1.id].played++; }
      if (standings[m.player2.id]) { standings[m.player2.id].played++; }
      if (standings[m.winner]) {
        standings[m.winner].won++;
        standings[m.winner].points += 2;
      }
      const loserId = m.player1.id === m.winner ? m.player2.id : m.player1.id;
      if (standings[loserId]) { standings[loserId].lost++; }
    }
  });

  group.standings = Object.values(standings).sort((a, b) => b.points - a.points || b.won - a.won);
}

// @desc    Finalize draw results — lock matches, compute standings
// @route   POST /api/tournaments/:tournamentId/categories/:categoryId/results/finalize
// @access  Private (Admin/Staff)
// @desc    Generate knockout stage from round-robin group results
// @route   POST /api/tournaments/:tournamentId/categories/:categoryId/draw/knockout
// @access  Private (Admin/Staff)
export const generateKnockoutStage = async (req, res) => {
  try {
    const { tournamentId, categoryId } = req.params;

    const tournament = await Tournament.findById(tournamentId);
    if (!tournament) return res.status(404).json({ success: false, message: 'Tournament not found' });

    const category = tournament.categories.id(categoryId);
    if (!category) return res.status(404).json({ success: false, message: 'Category not found' });
    if (!category.draw) return res.status(400).json({ success: false, message: 'No draw generated' });
    if (category.draw.type !== 'round_robin') {
      return res.status(400).json({ success: false, message: 'Knockout stage is only for round-robin categories' });
    }

    const groups = category.draw.roundRobinGroups || [];
    if (groups.length < 2) {
      return res.status(400).json({ success: false, message: 'Knockout stage requires at least 2 groups. Single-group categories determine winner by standings.' });
    }

    // Check if knockout already exists
    if (category.draw.knockoutStage?.matches?.length > 0) {
      return res.status(400).json({ success: false, message: 'Knockout stage already generated' });
    }

    // Validate all group matches are completed
    for (const group of groups) {
      const incomplete = group.matches.find(m => m.status !== 'completed' && m.status !== 'walkover');
      if (incomplete) {
        return res.status(400).json({
          success: false,
          message: `${group.groupName} has incomplete matches. Complete all group matches first.`
        });
      }
      // Recompute standings to ensure they're up-to-date
      recomputeRoundRobinStandings(group);
    }

    // Extract winners and runners-up from each group
    const qualifiers = groups.map(group => {
      const standings = group.standings || [];
      return {
        groupName: group.groupName,
        winner: standings[0] ? { id: standings[0].playerId, name: standings[0].playerName } : null,
        runnerUp: standings[1] ? { id: standings[1].playerId, name: standings[1].playerName } : null
      };
    });

    // Validate we have enough qualifiers
    if (qualifiers.some(q => !q.winner || !q.runnerUp)) {
      return res.status(400).json({ success: false, message: 'Could not determine winners and runners-up from all groups' });
    }

    // Generate crossover semi-final + final bracket for 2 groups
    // Semi 1: Group A winner vs Group B runner-up
    // Semi 2: Group B winner vs Group A runner-up
    const knockoutMatches = [];
    let matchNumber = 1;

    if (groups.length === 2) {
      // Semi-finals
      knockoutMatches.push({
        matchNumber: matchNumber++,
        round: 1,
        roundName: 'Semi-Final',
        player1: { id: qualifiers[0].winner.id, name: qualifiers[0].winner.name },
        player2: { id: qualifiers[1].runnerUp.id, name: qualifiers[1].runnerUp.name },
        status: 'scheduled'
      });
      knockoutMatches.push({
        matchNumber: matchNumber++,
        round: 1,
        roundName: 'Semi-Final',
        player1: { id: qualifiers[1].winner.id, name: qualifiers[1].winner.name },
        player2: { id: qualifiers[0].runnerUp.id, name: qualifiers[0].runnerUp.name },
        status: 'scheduled'
      });
      // Final (players TBD — filled when semi-finals complete)
      knockoutMatches.push({
        matchNumber: matchNumber++,
        round: 2,
        roundName: 'Final',
        player1: { id: null, name: 'TBD' },
        player2: { id: null, name: 'TBD' },
        status: 'scheduled'
      });

      category.draw.knockoutStage = {
        matches: knockoutMatches,
        numberOfRounds: 2,
        generatedAt: new Date(),
        status: 'in_progress'
      };
    } else {
      // 3+ groups: take top 2 from each, seed into a bracket
      const allQualifiers = [];
      for (const q of qualifiers) {
        allQualifiers.push({ ...q.winner, seed: 1 });
        allQualifiers.push({ ...q.runnerUp, seed: 2 });
      }

      // Determine bracket size (next power of 2)
      const totalPlayers = allQualifiers.length;
      const bracketSize = Math.pow(2, Math.ceil(Math.log2(totalPlayers)));
      const numberOfRounds = Math.log2(bracketSize);

      // Seed: alternate group winners and runners-up
      // Winners get top seeds, runners-up get bottom seeds
      const seeded = [];
      const winners = allQualifiers.filter(q => q.seed === 1);
      const runnersUp = allQualifiers.filter(q => q.seed === 2);
      for (let i = 0; i < winners.length; i++) seeded.push(winners[i]);
      for (let i = 0; i < runnersUp.length; i++) seeded.push(runnersUp[i]);

      // Create first round matches
      for (let i = 0; i < bracketSize / 2; i++) {
        const p1 = seeded[i] || null;
        const p2 = seeded[bracketSize - 1 - i] || null;
        knockoutMatches.push({
          matchNumber: matchNumber++,
          round: 1,
          roundName: numberOfRounds === 1 ? 'Final' : numberOfRounds === 2 ? 'Semi-Final' : `Round 1`,
          player1: p1 ? { id: p1.id, name: p1.name } : { id: null, name: 'BYE', isBye: true },
          player2: p2 ? { id: p2.id, name: p2.name } : { id: null, name: 'BYE', isBye: true },
          status: 'scheduled'
        });
      }

      // Create subsequent round placeholders
      for (let r = 2; r <= numberOfRounds; r++) {
        const matchesInRound = bracketSize / Math.pow(2, r);
        const roundName = r === numberOfRounds ? 'Final' : r === numberOfRounds - 1 ? 'Semi-Final' : `Round ${r}`;
        for (let i = 0; i < matchesInRound; i++) {
          knockoutMatches.push({
            matchNumber: matchNumber++,
            round: r,
            roundName,
            player1: { id: null, name: 'TBD' },
            player2: { id: null, name: 'TBD' },
            status: 'scheduled'
          });
        }
      }

      category.draw.knockoutStage = {
        matches: knockoutMatches,
        numberOfRounds,
        generatedAt: new Date(),
        status: 'in_progress'
      };
    }

    await tournament.save();

    res.status(200).json({
      success: true,
      message: `Knockout stage generated: ${knockoutMatches.length} matches`,
      data: {
        qualifiers,
        matches: knockoutMatches.map(m => ({
          matchNumber: m.matchNumber,
          round: m.round,
          roundName: m.roundName,
          player1: m.player1?.name,
          player2: m.player2?.name
        }))
      }
    });
  } catch (error) {
    console.error('Generate knockout error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

const JUNIOR_AGE_GROUPS = [10, 12, 14, 16, 18];

// Drop one tournament's result from a ranking record. A record left with no
// results at all only existed for that tournament, so it is removed.
const removeTournamentResult = async (ranking, tournamentName, year) => {
  const before = ranking.tournamentResults.length;
  ranking.tournamentResults = ranking.tournamentResults.filter(
    r => !(r.tournamentName === tournamentName && r.year === year)
  );
  if (ranking.tournamentResults.length === before) return false;
  // Keep an emptied row that marks a junior's home age group — it holds the flag.
  if (ranking.tournamentResults.length === 0 && !ranking.primaryAgeGroup) {
    await Ranking.deleteOne({ _id: ranking._id });
  } else {
    ranking.calculateTotalPoints();
    await ranking.save();
  }
  return true;
};

// Bring the rankings in line with a tournament's current settings for categories
// that were finalized earlier — e.g. the "ranking tournament" toggle was switched
// on (or off) or the grade changed after results were already finalized.
export const syncTournamentRankingPoints = async (tournament, { previousName } = {}) => {
  const year = new Date(tournament.startDate).getFullYear();
  const rankingPeriod = String(year);
  const finalized = tournament.categories.filter(c =>
    c.draw?.finalized && ['single_elimination', 'round_robin'].includes(c.draw.type) && rankingCategoryFor(c)
  );
  const touched = new Set(finalized.map(c => rankingCategoryFor(c)));

  // Clear this tournament's existing results first so a re-run (or a switch-off)
  // leaves no stale points behind.
  const names = [...new Set([tournament.name, previousName].filter(Boolean))];
  const existing = await Ranking.find({
    rankingPeriod, isActive: true,
    tournamentResults: { $elemMatch: { tournamentName: { $in: names }, year } }
  });
  for (const ranking of existing) {
    touched.add(ranking.category);
    for (const name of names) await removeTournamentResult(ranking, name, year);
  }

  if (tournament.rankingTournament) {
    for (const category of finalized) await awardRankingPoints(tournament, category);
  }
  for (const cat of touched) await Ranking.updateRankings(cat, rankingPeriod);

  return { categories: finalized.length, rankingCategories: [...touched] };
};

// A junior with an admin-set home age group (Ranking.primaryAgeGroup) only
// earns points there in tournaments from Ranking.primaryAgeGroupFrom onwards;
// every other age group they play is a walk-in. Their former ranking stays.
// Otherwise, a junior who enters more than one age group in a tournament only
// earns ranking points in ONE of them — their usual age group; the others are
// walk-ins (no points). A junior who enters a single age group (even an older
// one) earns points there as normal.
// The usual group is, among the groups entered here, the junior ranking
// category holding most of their results from other tournaments this year;
// with no earlier results it is their natural age group (by tennis age) if
// entered, otherwise the youngest group entered.
const primaryJuniorRankingCategory = async (tournament, rankingCat, pid, playerZpin, entry, playerName) => {
  const genderPrefix = rankingCat.split('_')[0]; // 'boys' | 'girls'
  const juniorCats = JUNIOR_AGE_GROUPS.map(a => `${genderPrefix}_${a}u`);
  const tournamentYear = new Date(tournament.startDate).getFullYear();

  const or = [];
  if (mongoose.Types.ObjectId.isValid(pid)) or.push({ playerId: pid });
  if (playerZpin && playerZpin !== 'PENDING') or.push({ playerZpin });

  // An admin-set home age group always wins for tournaments from the date it
  // was set: every other age group is a walk-in. Earlier tournaments keep the
  // normal rules, except the home group is preferred when they entered it.
  let home = null;
  if (or.length) {
    home = await Ranking.findOne({
      $or: or, category: { $in: juniorCats }, rankingPeriod: String(tournamentYear),
      isActive: true, primaryAgeGroup: true
    });
    if (home && (!home.primaryAgeGroupFrom || new Date(tournament.startDate) >= home.primaryAgeGroupFrom)) {
      return home.category;
    }
  }

  const isSamePlayer = e =>
    (e.playerId && e.playerId.toString() === pid) ||
    (playerZpin && playerZpin !== 'PENDING' && e.playerZpin === playerZpin);
  // Walk-ins added straight into a draw have no entry, only a named draw slot.
  const sameName = n => playerName && n && n.trim().toLowerCase() === playerName.trim().toLowerCase();
  const inDraw = c => [
    ...(c.draw?.matches || []),
    ...(c.draw?.roundRobinGroups || []).flatMap(g => g.matches || [])
  ].some(m => [m.player1, m.player2].some(p => p && !p.isBye && (p.id === pid || sameName(p.name))));
  const entered = tournament.categories
    .filter(c => c.type === 'junior' && c.format === 'singles')
    .filter(c =>
      (c.entries || []).some(e => isSamePlayer(e) && !['withdrawn', 'rejected'].includes(e.status)) || inDraw(c))
    .map(c => rankingCategoryFor(c))
    .filter(c => juniorCats.includes(c));
  if (entered.length <= 1) return rankingCat;
  if (home && entered.includes(home.category)) return home.category;

  if (or.length) {
    const docs = await Ranking.find({
      $or: or, category: { $in: entered }, rankingPeriod: String(tournamentYear), isActive: true
    });
    let best = null;
    for (const doc of docs) {
      const others = doc.tournamentResults.filter(
        r => !(r.tournamentName === tournament.name && r.year === tournamentYear)
      );
      if (!others.length) continue;
      const pts = others.reduce((s, r) => s + (r.points || 0) + (r.upsetBonus || 0), 0);
      if (!best || others.length > best.count || (others.length === best.count && pts > best.pts)) {
        best = { category: doc.category, count: others.length, pts };
      }
    }
    if (best) return best.category;
  }

  const tennisAge = entry?.ageOnDec31
    ?? (entry?.dateOfBirth ? calculateTennisAge(entry.dateOfBirth, tournamentYear) : null);
  const naturalAge = tennisAge != null ? JUNIOR_AGE_GROUPS.find(a => tennisAge <= a) : null;
  const natural = naturalAge ? `${genderPrefix}_${naturalAge}u` : null;
  if (natural && entered.includes(natural)) return natural;
  return entered.sort((a, b) => juniorCats.indexOf(a) - juniorCats.indexOf(b))[0];
};

// Award ranking points to all participants in a single_elimination or round_robin category.
// Only called when tournament.rankingTournament === true.
const awardRankingPoints = async (tournament, category) => {
  const rankingCat = rankingCategoryFor(category);
  if (!rankingCat) return;

  const grade = tournament.grade || 'B';
  const tournamentYear = new Date(tournament.startDate).getFullYear();
  const rankingPeriod = String(tournamentYear);
  const tournamentName = tournament.name;
  const tournamentDate = tournament.startDate;

  // Build map: playerId → { playerName, playerZpin, position }
  const playerPositions = {};

  if (category.draw.type === 'single_elimination') {
    const totalRounds = category.draw.numberOfRounds;
    const completedMatches = category.draw.matches.filter(m => m.status === 'completed' && m.winner);
    const walkoverMatches  = category.draw.matches.filter(m => m.status === 'walkover'  && m.winner);

    // Players who won at least one completed match — they "earned" their round.
    // A walkover loss only counts if the loser has actually played and won before.
    const playersWithCompletedWins = new Set(completedMatches.map(m => m.winner));
    const matches = [
      ...completedMatches,
      ...walkoverMatches.filter(m => {
        const loserId = m.player1?.id === m.winner ? m.player2?.id : m.player1?.id;
        return loserId && playersWithCompletedWins.has(loserId);
      }),
    ];

    for (const match of matches) {
      // Loser exits at this round
      const loserId = match.player1?.id === match.winner ? match.player2?.id : match.player1?.id;
      const loser   = match.player1?.id === match.winner ? match.player2 : match.player1;
      if (loserId && loser && !loser.isBye) {
        const pos = roundToPosition(match.round, totalRounds);
        if (pos && !playerPositions[loserId]) {
          playerPositions[loserId] = { playerName: loser.name, position: pos };
        }
      }
    }

    // Winner of the final
    const finalMatch = matches.find(m => m.round === totalRounds);
    if (finalMatch?.winner) {
      const winner = finalMatch.player1?.id === finalMatch.winner ? finalMatch.player1 : finalMatch.player2;
      if (winner) {
        playerPositions[finalMatch.winner] = { playerName: winner.name, position: 'W' };
      }
    }
  }

  if (category.draw.type === 'round_robin') {
    // Use group standings: 1st in group → QF equivalent based on draw size
    // Simple mapping: overall group position 1 = W, 2 = F, 3/4 = SF etc.
    const allStandings = [];
    for (const group of (category.draw.roundRobinGroups || [])) {
      for (let i = 0; i < (group.standings || []).length; i++) {
        // Standings are mongoose subdocuments — spreading one copies its internals,
        // not its fields, so convert to a plain object first.
        const s = group.standings[i];
        allStandings.push({ ...(s.toObject ? s.toObject() : s), groupRank: i + 1 });
      }
    }
    // Sort overall by points then wins
    allStandings.sort((a, b) => (b.points - a.points) || (b.won - a.won));
    const posMap = ['W', 'F', 'SF', 'SF', 'QF', 'QF', 'QF', 'QF'];
    for (let i = 0; i < allStandings.length; i++) {
      const s = allStandings[i];
      if (s.playerId) {
        playerPositions[s.playerId] = { playerName: s.playerName, position: posMap[i] || 'R16' };
      }
    }
  }

  // For doubles/mixed_doubles: expand playerPositions to include each partner.
  // The draw only tracks the "main" player of each pair; the partner is stored
  // on the entry as partnerId / partnerZpin / partnerName.
  const isDoubles = category.format === 'doubles' || category.format === 'mixed_doubles';
  // Hoisted so it is accessible when propagating upset counts to partners below.
  const partnerByMainId = {};
  if (isDoubles) {
    const partnerZpinById = {};   // partnerId → zpin (for later lookup)
    for (const entry of (category.entries || [])) {
      if (entry.playerId && entry.partnerId) {
        partnerByMainId[entry.playerId.toString()] = {
          id:   entry.partnerId.toString(),
          name: entry.partnerName || '',
          zpin: entry.partnerZpin || null
        };
        if (entry.partnerId && entry.partnerZpin) {
          partnerZpinById[entry.partnerId.toString()] = entry.partnerZpin;
        }
      }
    }

    const expansions = {};
    for (const [pid, { position }] of Object.entries(playerPositions)) {
      const partner = partnerByMainId[pid];
      if (partner?.id && !playerPositions[partner.id] && !expansions[partner.id]) {
        expansions[partner.id] = { playerName: partner.name, position, _partnerZpin: partner.zpin };
      }
    }
    for (const [pid, data] of Object.entries(expansions)) {
      playerPositions[pid] = data;
    }

    // Expose partner ZPINs so the points loop can resolve them
    category._partnerZpinById = partnerZpinById;
  }

  // Look up ZPINs and seeding/ranking from entries
  const entryByPlayerId = {};
  for (const entry of (category.entries || [])) {
    if (entry.playerId) entryByPlayerId[entry.playerId.toString()] = entry;
  }

  // Count upsets per winner: +3 pts for each seeded/ranked player beaten by a worse-seeded/ranked player
  const upsetCounts = {}; // playerId → number of upsets caused
  const allMatches = [
    ...(category.draw.matches || []),
    ...(category.draw.roundRobinGroups || []).flatMap(g => g.matches || []),
    ...(category.draw.knockoutStage?.matches || [])
  ].filter(m => m.winner && !m.player1?.isBye && !m.player2?.isBye);

  for (const match of allMatches) {
    const winnerId = match.winner;
    const winner = match.player1?.id === winnerId ? match.player1 : match.player2;
    const loser  = match.player1?.id === winnerId ? match.player2 : match.player1;
    if (!winner || !loser) continue;

    const winnerSeed = winner.seed ?? entryByPlayerId[winner.id]?.seed ?? null;
    const loserSeed  = loser.seed  ?? entryByPlayerId[loser.id]?.seed  ?? null;
    const winnerRank = entryByPlayerId[winner.id]?.ranking ?? null;
    const loserRank  = entryByPlayerId[loser.id]?.ranking  ?? null;

    // Upset conditions (lower seed number = better seeded):
    // 1. Seeded loser beaten by unseeded winner
    // 2. Loser has a better (lower) seed number than winner
    // 3. No seeds: loser has a better (lower) rank number than winner
    const isUpset =
      (loserSeed && !winnerSeed) ||
      (loserSeed && winnerSeed && loserSeed < winnerSeed) ||
      (!loserSeed && !winnerSeed && loserRank && winnerRank && loserRank < winnerRank);

    if (isUpset) {
      upsetCounts[winner.id] = (upsetCounts[winner.id] || 0) + 1;
    }
  }

  // In doubles the draw winner.id is always the main player; propagate their
  // upset count to their partner so both players receive the same bonus.
  if (isDoubles) {
    for (const [mainId, partner] of Object.entries(partnerByMainId)) {
      if (upsetCounts[mainId] && partner?.id) {
        upsetCounts[partner.id] = (upsetCounts[partner.id] || 0) + upsetCounts[mainId];
      }
    }
  }

  // Walk-ins added straight into a draw carry a synthetic "walkin-…" id. When
  // the same name has an entry elsewhere in this tournament, it is that player.
  const entryIdsByName = {};
  if (category.type === 'junior') {
    for (const c of tournament.categories) {
      if (c.type !== 'junior' || c.gender !== category.gender) continue;
      for (const e of c.entries || []) {
        if (!e.playerId || !e.playerName) continue;
        const key = e.playerName.trim().toLowerCase();
        (entryIdsByName[key] ||= new Map()).set(e.playerId.toString(), e);
      }
    }
  }

  for (let [pid, { playerName, position }] of Object.entries(playerPositions)) {
    const pts = getPoints(grade, position);
    if (pts <= 0) continue;

    let walkinEntry = null;
    if (!mongoose.Types.ObjectId.isValid(pid)) {
      const matches = entryIdsByName[playerName?.trim().toLowerCase()];
      if (matches?.size === 1) {
        const [[realId, e]] = [...matches];
        upsetCounts[realId] = upsetCounts[pid];
        pid = realId;
        walkinEntry = e;
      }
    }

    // Resolve ZPIN: main player from entries, partner from the _partnerZpinById map
    const playerZpin = entryByPlayerId[pid]?.playerZpin
      || walkinEntry?.playerZpin
      || category._partnerZpinById?.[pid]
      || null;
    const validPlayerId = mongoose.Types.ObjectId.isValid(pid) ? pid : null;
    const query = validPlayerId
      ? { playerId: validPlayerId, category: rankingCat, rankingPeriod, isActive: true }
      : playerZpin
        ? { playerZpin, category: rankingCat, rankingPeriod, isActive: true }
        : { playerName, category: rankingCat, rankingPeriod, isActive: true };

    if (category.type === 'junior' && category.format === 'singles') {
      const primary = await primaryJuniorRankingCategory(tournament, rankingCat, pid, playerZpin, entryByPlayerId[pid] || walkinEntry, playerName);
      if (primary !== rankingCat) {
        console.log(`  Walk-in: ${playerName} plays ${primary} this year — no ${rankingCat} points`);
        // Undo points from an earlier award run, if any
        const stale = await Ranking.findOne(query).sort({ createdAt: 1 });
        if (stale) await removeTournamentResult(stale, tournamentName, tournamentYear);
        continue;
      }
    }

    const upsets = upsetCounts[pid] || 0;
    const upsetBonus = upsets * 3;

    const tournamentResult = {
      tournamentName,
      tournamentDate,
      points: pts,
      position,
      upsetBonus,
      year: tournamentYear
    };

    // Find or create ranking record. Prefer matching by playerId when we have
    // a real one (pid is only a valid ObjectId for registered players — draw
    // slots for unregistered "new player" entries carry null/synthetic ids),
    // falling back to zpin then name so legacy records without playerId still match.
    let ranking = await Ranking.findOne(query).sort({ createdAt: 1 });
    if (!ranking) {
      ranking = new Ranking({
        playerId: validPlayerId || undefined,
        playerName,
        playerZpin,
        category: rankingCat,
        rank: 9999,
        totalPoints: 0,
        rankingPeriod,
        tournamentResults: [],
        isActive: true
      });
    } else if (validPlayerId && !ranking.playerId) {
      // Backfill playerId on legacy records so future lookups are deterministic.
      ranking.playerId = validPlayerId;
    }

    // Replace existing result for this tournament (idempotent) or push new
    const existingIdx = ranking.tournamentResults.findIndex(
      r => r.tournamentName === tournamentName && r.year === tournamentYear
    );
    if (existingIdx >= 0) {
      ranking.tournamentResults[existingIdx] = tournamentResult;
    } else {
      ranking.tournamentResults.push(tournamentResult);
    }

    ranking.calculateTotalPoints();
    await ranking.save();
    if (upsetBonus > 0) {
      console.log(`  Upset bonus: ${playerName} +${upsetBonus} pts (${upsets} upset${upsets > 1 ? 's' : ''})`);
    }
  }

  // Re-sort ranks for this category
  await Ranking.updateRankings(rankingCat, rankingPeriod);
};

export const finalizeResults = async (req, res) => {
  try {
    const { tournamentId, categoryId } = req.params;

    const tournament = await Tournament.findById(tournamentId);
    if (!tournament) {
      return res.status(404).json({ success: false, message: 'Tournament not found' });
    }

    const category = tournament.categories.id(categoryId);
    if (!category) {
      return res.status(404).json({ success: false, message: 'Category not found' });
    }

    if (!category.draw) {
      return res.status(400).json({ success: false, message: 'No draw to finalize' });
    }

    if (category.draw.finalized) {
      return res.status(400).json({ success: false, message: 'Results already finalized' });
    }

    // For single elimination, check the final is completed
    if (category.draw.type === 'single_elimination') {
      const finalMatch = category.draw.matches
        .filter(m => m.round === category.draw.numberOfRounds)
        .find(m => m.status !== 'completed');

      if (finalMatch) {
        return res.status(400).json({ success: false, message: 'All matches must be completed before finalizing' });
      }

      // Compute standings
      const finalRound = category.draw.matches.filter(m => m.round === category.draw.numberOfRounds);
      const semiRound = category.draw.matches.filter(m => m.round === category.draw.numberOfRounds - 1);

      const champion = finalRound[0]?.winner;
      const championPlayer = finalRound[0]?.player1?.id === champion ? finalRound[0].player1 : finalRound[0]?.player2;
      const runnerUp = finalRound[0]?.player1?.id === champion ? finalRound[0].player2 : finalRound[0]?.player1;

      // Semi-final losers
      const semiLosers = semiRound
        .filter(m => m.winner)
        .map(m => m.player1?.id === m.winner ? m.player2 : m.player1)
        .filter(Boolean);

      category.draw.standings = {
        champion: championPlayer ? { id: championPlayer.id, name: championPlayer.name } : null,
        runnerUp: runnerUp ? { id: runnerUp.id, name: runnerUp.name } : null,
        semiFinalists: semiLosers.map(p => ({ id: p.id, name: p.name }))
      };

      if (tournament.rankingTournament) {
        await awardRankingPoints(tournament, category);
      }
    }

    // For mixer (madalas), verify all courts completed and compute winners
    if (category.draw.type === 'mixer') {
      for (const round of category.draw.mixerRounds) {
        for (const court of round.courts) {
          if (court.status !== 'completed') {
            return res.status(400).json({
              success: false,
              message: `Round ${round.roundNumber}, Court ${court.courtNumber} is not completed`
            });
          }
        }
      }

      // Standings are already computed from court results, just find winners
      const sortedStandings = [...category.draw.mixerStandings].sort((a, b) => b.totalGamesWon - a.totalGamesWon);
      const overallWinner = sortedStandings[0];

      const ladiesStandings = sortedStandings.filter(s => s.gender === 'female');
      const ladiesWinner = ladiesStandings[0] || null;

      category.draw.standings = {
        overallWinner: overallWinner ? { id: overallWinner.playerId, name: overallWinner.playerName, gamesWon: overallWinner.totalGamesWon } : null,
        ladiesWinner: ladiesWinner ? { id: ladiesWinner.playerId, name: ladiesWinner.playerName, gamesWon: ladiesWinner.totalGamesWon } : null
      };

      // Auto-update madalas rankings
      const tournamentYear = new Date(tournament.startDate).getFullYear();
      const rankingPeriod = String(tournamentYear);

      for (const standing of category.draw.mixerStandings) {
        if (standing.roundsPlayed === 0) continue;

        // Update madalas_overall
        let overallRanking = await Ranking.findOne({
          playerName: standing.playerName,
          category: 'madalas_overall',
          rankingPeriod
        });

        const tournamentResult = {
          tournamentName: tournament.name,
          tournamentDate: tournament.startDate,
          points: standing.totalGamesWon,
          position: standing.playerId === overallWinner?.playerId ? 'Winner' : null,
          year: tournamentYear
        };

        if (!overallRanking) {
          overallRanking = await Ranking.create({
            playerName: standing.playerName,
            category: 'madalas_overall',
            rank: 999,
            totalPoints: standing.totalGamesWon,
            rankingPeriod,
            tournamentResults: [tournamentResult],
            isActive: true
          });
        } else {
          overallRanking.tournamentResults.push(tournamentResult);
          overallRanking.totalPoints = overallRanking.tournamentResults.reduce((sum, r) => sum + r.points, 0);
          await overallRanking.save();
        }

        // Update madalas_ladies for female players
        if (standing.gender === 'female') {
          let ladiesRanking = await Ranking.findOne({
            playerName: standing.playerName,
            category: 'madalas_ladies',
            rankingPeriod
          });

          const ladiesResult = {
            ...tournamentResult,
            position: standing.playerId === ladiesWinner?.playerId ? 'Winner' : null
          };

          if (!ladiesRanking) {
            ladiesRanking = await Ranking.create({
              playerName: standing.playerName,
              category: 'madalas_ladies',
              rank: 999,
              totalPoints: standing.totalGamesWon,
              rankingPeriod,
              tournamentResults: [ladiesResult],
              isActive: true
            });
          } else {
            ladiesRanking.tournamentResults.push(ladiesResult);
            ladiesRanking.totalPoints = ladiesRanking.tournamentResults.reduce((sum, r) => sum + r.points, 0);
            await ladiesRanking.save();
          }
        }
      }

      // Recalculate ranks for both categories
      for (const cat of ['madalas_overall', 'madalas_ladies']) {
        const rankings = await Ranking.find({ category: cat, rankingPeriod, isActive: true })
          .sort({ totalPoints: -1 });
        for (let i = 0; i < rankings.length; i++) {
          rankings[i].previousRank = rankings[i].rank;
          rankings[i].rank = i + 1;
          await rankings[i].save();
        }
      }
    }

    // For round robin, compute from group standings
    if (category.draw.type === 'round_robin' && category.draw.roundRobinGroups) {
      for (const group of category.draw.roundRobinGroups) {
        const incompleteMatch = group.matches.find(m => m.status !== 'completed');
        if (incompleteMatch) {
          return res.status(400).json({
            success: false,
            message: `${group.groupName} has incomplete matches`
          });
        }

        // Compute standings for this group
        const standings = {};
        group.players.forEach(p => {
          standings[p.id] = { playerId: p.id, playerName: p.name, played: 0, won: 0, lost: 0, points: 0 };
        });

        group.matches.forEach(m => {
          if (m.winner && m.player1 && m.player2) {
            if (standings[m.player1.id]) { standings[m.player1.id].played++; }
            if (standings[m.player2.id]) { standings[m.player2.id].played++; }
            if (standings[m.winner]) {
              standings[m.winner].won++;
              standings[m.winner].points += 2;
            }
            const loserId = m.player1.id === m.winner ? m.player2.id : m.player1.id;
            if (standings[loserId]) { standings[loserId].lost++; }
          }
        });

        group.standings = Object.values(standings).sort((a, b) => b.points - a.points || b.won - a.won);
      }

      if (tournament.rankingTournament) {
        await awardRankingPoints(tournament, category);
      }
    }

    category.draw.finalized = true;
    category.draw.finalizedAt = new Date();
    await tournament.save();

    // Send this draw's results to World Tennis (no-op unless WTN_ENABLED)
    enqueueCategory(tournament, category);

    res.status(200).json({
      success: true,
      message: 'Results finalized successfully',
      data: category.draw
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Check player eligibility for a category
// @route   GET /api/tournaments/:tournamentId/categories/:categoryId/check-eligibility/:playerId
// @access  Public
export const checkEligibility = async (req, res) => {
  try {
    const { tournamentId, categoryId, playerId } = req.params;

    const tournament = await Tournament.findById(tournamentId);

    if (!tournament) {
      return res.status(404).json({
        success: false,
        message: 'Tournament not found'
      });
    }

    const category = tournament.categories.id(categoryId);

    if (!category) {
      return res.status(404).json({
        success: false,
        message: 'Category not found'
      });
    }

    const player = await User.findById(playerId);

    if (!player) {
      return res.status(404).json({
        success: false,
        message: 'Player not found'
      });
    }

    // Validate eligibility
    const validation = validateTournamentEntry(player, category.categoryCode, tournament.startDate);

    res.status(200).json({
      success: true,
      data: {
        eligible: validation.eligible,
        errors: validation.errors,
        warnings: validation.warnings,
        info: validation.info
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// @desc    Get all eligible categories for a player in a tournament
// @route   GET /api/tournaments/:tournamentId/eligible-categories/:playerId
// @access  Public
export const getPlayerEligibleCategories = async (req, res) => {
  try {
    const { tournamentId, playerId } = req.params;

    const tournament = await Tournament.findById(tournamentId);

    if (!tournament) {
      return res.status(404).json({
        success: false,
        message: 'Tournament not found'
      });
    }

    const player = await User.findById(playerId);

    if (!player) {
      return res.status(404).json({
        success: false,
        message: 'Player not found'
      });
    }

    if (!player.dateOfBirth) {
      return res.status(400).json({
        success: false,
        message: 'Player date of birth is required'
      });
    }

    if (!player.gender) {
      return res.status(400).json({
        success: false,
        message: 'Player gender is required'
      });
    }

    // If multiple categories not allowed, check if player is already entered in any category
    if (!tournament.allowMultipleCategories) {
      const enteredCategory = tournament.categories.find(cat =>
        cat.entries.some(e => entryHasZpin(e, player.zpin) && isLiveEntry(e))
      );
      if (enteredCategory) {
        return res.status(200).json({
          success: true,
          data: [],
          message: `Player is already entered in category '${enteredCategory.name}'. This tournament does not allow multiple category entries.`
        });
      }
    }

    // Get available category codes
    const availableCategoryCodes = tournament.categories
      .filter(cat => cat.type === 'junior')
      .map(cat => cat.categoryCode);

    const tournamentYear = new Date(tournament.startDate).getFullYear();

    // Get eligible categories
    const eligibleCategories = getEligibleCategories(
      player.dateOfBirth,
      player.gender,
      availableCategoryCodes,
      tournamentYear
    );

    // Map to full category details
    const categoriesWithDetails = eligibleCategories.map(eligCat => {
      const category = tournament.categories.find(cat => cat.categoryCode === eligCat.categoryCode);
      return {
        ...eligCat,
        categoryId: category ? category._id : null,
        categoryName: category ? category.name : eligCat.categoryCode,
        maxEntries: category ? category.maxEntries : null,
        currentEntries: category ? category.entries.length : 0,
        isFull: category ? category.entries.length >= category.maxEntries : false
      };
    });

    res.status(200).json({
      success: true,
      data: categoriesWithDetails
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// @desc    Get all standard junior categories
// @route   GET /api/tournaments/junior-categories
// @access  Public
export const getJuniorCategories = async (req, res) => {
  try {
    const categories = getAllJuniorCategories();

    res.status(200).json({
      success: true,
      count: categories.length,
      data: categories
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// @desc    Public tournament registration (no login required)
// @route   POST /api/tournaments/:id/public-register
// @access  Public
export const publicRegister = async (req, res) => {
  try {
    const { entries, payer, payNow } = req.body;

    if (!entries || !Array.isArray(entries) || entries.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'At least one entry is required'
      });
    }

    if (!payer || !payer.name || !payer.email || !payer.phone) {
      return res.status(400).json({
        success: false,
        message: 'Payer name, email, and phone are required'
      });
    }

    const tournament = await Tournament.findById(req.params.id);

    if (!tournament) {
      return res.status(404).json({
        success: false,
        message: 'Tournament not found'
      });
    }

    // Check if public registration is allowed
    if (!tournament.allowPublicRegistration) {
      return res.status(400).json({
        success: false,
        message: 'Public registration is not allowed for this tournament'
      });
    }

    // Block completely if closed or completed
    if (tournament.status === 'entries_closed' || tournament.status === 'completed') {
      return res.status(400).json({
        success: false,
        message: 'Entries are closed for this tournament'
      });
    }

    // Check entry deadline (only for normal entries_open flow; bypass when category override is set)
    const deadlinePassed = tournament.entryDeadline && new Date() > new Date(tournament.entryDeadline);
    if (deadlinePassed && tournament.status !== 'in_progress') {
      return res.status(400).json({
        success: false,
        message: 'Entry deadline has passed'
      });
    }

    const results = [];
    const errors = [];
    let totalFee = 0;

    // Process each entry
    for (const entry of entries) {
      const { playerId, categoryId, isNewPlayer, newPlayerData, partnerId, isNewPartner, newPartnerData } = entry;

      // Get the category first
      const category = tournament.categories.id(categoryId);
      if (!category) {
        errors.push({ playerId, error: 'Category not found' });
        continue;
      }

      // Consolation draws are filled from the main draw, never by entry
      if (category.consolationOf) {
        errors.push({ playerId, error: 'Players cannot enter a consolation draw directly' });
        continue;
      }

      // When tournament is in_progress, only allow categories explicitly opened by admin
      if (tournament.status === 'in_progress' && !category.registrationOpen) {
        errors.push({ playerId, error: 'Registration is closed for this category' });
        continue;
      }

      // Check if category is full
      if (category.entries.length >= category.maxEntries) {
        errors.push({ playerId, playerName: isNewPlayer ? `${newPlayerData?.firstName} ${newPlayerData?.lastName}` : 'Unknown', error: 'Category is full' });
        continue;
      }

      let playerData;
      let isNewPlayerEntry = false;

      if (isNewPlayer && newPlayerData) {
        // Handle new player registration
        if (!newPlayerData.firstName || !newPlayerData.lastName || !newPlayerData.dateOfBirth || !newPlayerData.gender) {
          errors.push({
            playerId: 'new',
            playerName: `${newPlayerData.firstName || ''} ${newPlayerData.lastName || ''}`.trim() || 'Unknown',
            error: 'New player requires first name, last name, date of birth, and gender'
          });
          continue;
        }

        playerData = {
          firstName: newPlayerData.firstName,
          lastName: newPlayerData.lastName,
          dateOfBirth: new Date(newPlayerData.dateOfBirth),
          gender: newPlayerData.gender,
          club: newPlayerData.club || 'Independent',
          phone: newPlayerData.phone,
          email: newPlayerData.email,
          zpin: null // Will be assigned upon approval
        };
        isNewPlayerEntry = true;
      } else {
        // Get existing player
        const player = await User.findById(playerId);
        if (!player) {
          errors.push({ playerId, error: 'Player not found' });
          continue;
        }

        // Check if player has required fields
        if (!player.dateOfBirth) {
          errors.push({ playerId, playerName: `${player.firstName} ${player.lastName}`, error: 'Player date of birth is required' });
          continue;
        }

        if (!player.gender) {
          errors.push({ playerId, playerName: `${player.firstName} ${player.lastName}`, error: 'Player gender is required' });
          continue;
        }

        // Check if player already entered in this category
        const existingEntry = category.entries.find(e => entryHasZpin(e, player.zpin) && isLiveEntry(e));
        if (existingEntry) {
          errors.push({ playerId, playerName: `${player.firstName} ${player.lastName}`, error: 'Player already entered in this category' });
          continue;
        }

        // Check if player is already entered in another category of the same format
        // (when multiple categories not allowed) — see submitEntry for rationale.
        if (!tournament.allowMultipleCategories) {
          const otherCategory = tournament.categories.find(cat =>
            cat._id.toString() !== categoryId &&
            cat.format === category.format &&
            cat.entries.some(e => entryHasZpin(e, player.zpin) && isLiveEntry(e))
          );
          if (otherCategory) {
            errors.push({
              playerId,
              playerName: `${player.firstName} ${player.lastName}`,
              error: `Player is already entered in category '${otherCategory.name}'. This tournament does not allow multiple entries of the same format.`
            });
            continue;
          }
        }

        playerData = {
          _id: player._id,
          firstName: player.firstName,
          lastName: player.lastName,
          dateOfBirth: player.dateOfBirth,
          gender: player.gender,
          club: player.club || 'Independent',
          zpin: player.zpin
        };
      }

      // Block entry if player does not have a paid-up ZPIN
      const baseFee = category.entryFee ?? tournament.entryFee ?? 0;
      let zpinPaidUp = false;
      if (isNewPlayerEntry) {
        errors.push({
          playerName: `${playerData.firstName} ${playerData.lastName}`,
          code: 'ZPIN_NOT_PAID',
          error: `${playerData.firstName} ${playerData.lastName} does not have a paid-up ZPIN. Please pay for ZPIN membership before submitting a tournament entry.`
        });
        continue;
      } else {
        const activeSub = await MembershipSubscription.findOne({
          entityId: new mongoose.Types.ObjectId(playerData._id.toString()),
          entityType: 'player',
          status: 'active'
        });
        const memberPlayer = await User.findById(playerData._id).select('membershipStatus').lean();
        const isActiveMember = activeSub !== null || memberPlayer?.membershipStatus === 'active';
        if (!isActiveMember) {
          errors.push({
            playerId: playerData._id,
            playerName: `${playerData.firstName} ${playerData.lastName}`,
            code: 'ZPIN_NOT_PAID',
            error: `${playerData.firstName} ${playerData.lastName} does not have a paid-up ZPIN. Please pay for ZPIN membership before submitting a tournament entry.`
          });
          continue;
        }
        const isJuniorSub = activeSub?.membershipTypeCode === 'zpin_junior';
        zpinPaidUp = category.type !== 'senior' || !isJuniorSub;
      }
      let entryFee = zpinPaidUp ? baseFee : Math.ceil(baseFee * 1.5);

      // Senior-eligibility gate: under-14s (tennis age) are ineligible.
      // 14+ juniors may enter senior categories with any ZPIN tier.
      if (category.type === 'senior' && !isNewPlayerEntry && playerData._id) {
        const tournamentYear = new Date(tournament.startDate).getFullYear();
        const playerTennisAge = calculateTennisAge(playerData.dateOfBirth, tournamentYear);
        if (playerTennisAge < 14) {
          errors.push({
            playerId: playerData._id,
            playerName: `${playerData.firstName} ${playerData.lastName}`,
            code: 'TOO_YOUNG_FOR_SENIOR',
            error: `${playerData.firstName} ${playerData.lastName} must be at least 14 years old (tennis age) to enter a senior category.`
          });
          continue;
        }
      }

      // Process doubles partner if this is a doubles/mixed_doubles category
      let partnerInfo = {};
      let partnerFee = 0;
      const isDoublesCategory = category.format === 'doubles' || category.format === 'mixed_doubles';

      if (isDoublesCategory) {
        if (!partnerId && !isNewPartner) {
          errors.push({
            playerId,
            playerName: `${playerData.firstName} ${playerData.lastName}`,
            error: `A doubles partner is required for category "${category.name}"`
          });
          continue;
        }

        let partnerData;
        let isNewPartnerEntry = false;

        if (isNewPartner && newPartnerData) {
          isNewPartnerEntry = true;
          partnerData = {
            firstName: newPartnerData.firstName,
            lastName: newPartnerData.lastName,
            dateOfBirth: new Date(newPartnerData.dateOfBirth),
            gender: newPartnerData.gender,
            club: newPartnerData.club || 'Independent',
            zpin: 'PENDING'
          };
        } else if (partnerId) {
          const partner = await User.findById(partnerId);
          if (!partner) {
            errors.push({ playerId, playerName: `${playerData.firstName} ${playerData.lastName}`, error: 'Doubles partner not found' });
            continue;
          }
          partnerData = {
            _id: partner._id,
            firstName: partner.firstName,
            lastName: partner.lastName,
            dateOfBirth: partner.dateOfBirth,
            gender: partner.gender,
            club: partner.club || 'Independent',
            zpin: partner.zpin
          };

          const partnerName = `${partner.firstName} ${partner.lastName}`;
          if ((playerData._id && partner._id.equals(playerData._id)) || (partner.zpin && partner.zpin === playerData.zpin)) {
            errors.push({ playerId, playerName: `${playerData.firstName} ${playerData.lastName}`, error: 'A player cannot be their own doubles partner' });
            continue;
          }

          // The partner must not already be in this category, either as a
          // player or as someone else's partner.
          if (category.entries.some(e => entryHasZpin(e, partner.zpin) && isLiveEntry(e))) {
            errors.push({ playerId, playerName: `${playerData.firstName} ${playerData.lastName}`, error: `Doubles partner ${partnerName} is already entered in this category` });
            continue;
          }

          if (!tournament.allowMultipleCategories) {
            const otherCategory = tournament.categories.find(cat =>
              cat._id.toString() !== categoryId &&
              cat.format === category.format &&
              cat.entries.some(e => entryHasZpin(e, partner.zpin) && isLiveEntry(e))
            );
            if (otherCategory) {
              errors.push({
                playerId,
                playerName: `${playerData.firstName} ${playerData.lastName}`,
                error: `Doubles partner ${partnerName} is already entered in category '${otherCategory.name}'. This tournament does not allow multiple entries of the same format.`
              });
              continue;
            }
          }
        }

        // Calculate partner fee with independent surcharge check
        // zpin_junior holders pay surcharge in senior categories
        let partnerZpinPaidUp = false;
        if (!isNewPartnerEntry && partnerData._id) {
          const partnerActiveSub = await MembershipSubscription.findOne({
            entityId: new mongoose.Types.ObjectId(partnerData._id.toString()),
            entityType: 'player',
            status: 'active'
          });
          partnerZpinPaidUp = partnerActiveSub
            ? category.type !== 'senior' || partnerActiveSub.membershipTypeCode !== 'zpin_junior'
            : false;
        }
        partnerFee = partnerZpinPaidUp ? baseFee : Math.ceil(baseFee * 1.5);

        // Same senior-eligibility gate for the doubles partner
        if (category.type === 'senior' && !isNewPartnerEntry && partnerData._id) {
          const tournamentYear = new Date(tournament.startDate).getFullYear();
          const partnerTennisAge = calculateTennisAge(partnerData.dateOfBirth, tournamentYear);
          if (partnerTennisAge < 14) {
            errors.push({
              playerId: playerData._id,
              playerName: `${playerData.firstName} ${playerData.lastName}`,
              code: 'TOO_YOUNG_FOR_SENIOR',
              error: `Doubles partner ${partnerData.firstName} ${partnerData.lastName} must be at least 14 years old (tennis age) to enter a senior category.`
            });
            continue;
          }
        }

        // Look up doubles ranking points for both player and partner
        const rankingCatForDoubles = rankingCategoryFor(category);
        const rankingYear = String(new Date(tournament.startDate).getFullYear());
        let doublesPoints = null;
        let partnerDoublesPoints = null;
        if (rankingCatForDoubles) {
          if (!isNewPlayerEntry && playerData.zpin) {
            const pDoc = await Ranking.findOne({ playerZpin: playerData.zpin, category: rankingCatForDoubles, rankingPeriod: rankingYear, isActive: true }).select('totalPoints');
            doublesPoints = pDoc?.totalPoints ?? null;
          }
          if (!isNewPartnerEntry && partnerData.zpin && partnerData.zpin !== 'PENDING') {
            const qDoc = await Ranking.findOne({ playerZpin: partnerData.zpin, category: rankingCatForDoubles, rankingPeriod: rankingYear, isActive: true }).select('totalPoints');
            partnerDoublesPoints = qDoc?.totalPoints ?? null;
          }
        }

        partnerInfo = {
          partnerId: isNewPartnerEntry ? null : partnerData._id?.toString(),
          partnerName: `${partnerData.firstName} ${partnerData.lastName}`,
          partnerZpin: partnerData.zpin || 'PENDING',
          partnerClubName: partnerData.club,
          partnerDateOfBirth: partnerData.dateOfBirth,
          partnerGender: partnerData.gender,
          partnerEntryFee: partnerFee,
          partnerZpinPaidUp,
          partnerNewPlayerContact: isNewPartnerEntry ? {
            phone: newPartnerData.phone,
            email: newPartnerData.email
          } : null,
          doublesPoints,
          partnerDoublesPoints
        };
      }

      // Validate eligibility for junior categories (skip for new players without full validation)
      let eligibilityCheck = { eligible: true, reason: isNewPlayerEntry ? 'Pending verification' : 'Eligible', warnings: [], errors: [] };

      if (!isNewPlayerEntry && category.type === 'junior' && category.categoryCode) {
        const player = await User.findById(playerId);
        const validation = validateTournamentEntry(player, category.categoryCode, tournament.startDate);

        if (!validation.eligible) {
          errors.push({
            playerId,
            playerName: `${playerData.firstName} ${playerData.lastName}`,
            error: `Not eligible for ${category.name}: ${validation.errors.join(', ')}`
          });
          continue;
        }

        eligibilityCheck = {
          eligible: validation.eligible,
          reason: validation.info.ageCalculationDate
            ? `Player will be ${validation.info.playerAge} years old on ${validation.info.ageCalculationDate}`
            : 'Eligible',
          suggestedCategory: validation.info.suggestedCategory,
          warnings: validation.warnings
        };
      }

      // Calculate tennis age (year subtraction — official Dec 31 rule)
      const tournamentYear = new Date(tournament.startDate).getFullYear();
      const ageOnDec31 = calculateTennisAge(playerData.dateOfBirth, tournamentYear);
      const currentAge = Math.floor((new Date() - new Date(playerData.dateOfBirth)) / (365.25 * 24 * 60 * 60 * 1000));

      // Look up player's current ranking for this category
      let playerRank = null;
      if (!isNewPlayerEntry && playerData.zpin) {
        const rankingCat = rankingCategoryFor(category);
        if (rankingCat) {
          const rankingYear = String(new Date(tournament.startDate).getFullYear());
          const rankDoc = await Ranking.findOne({
            playerZpin: playerData.zpin,
            category: rankingCat,
            rankingPeriod: rankingYear,
            isActive: true
          }).sort({ createdAt: 1 }).select('rank');
          // Fall back to searching by name if no ZPIN match
          if (!rankDoc) {
            const nameDoc = await Ranking.findOne({
              playerName: { $regex: new RegExp(`^${playerData.firstName}\\s+${playerData.lastName}$`, 'i') },
              category: rankingCat,
              rankingPeriod: rankingYear,
              isActive: true
            }).select('rank');
            playerRank = nameDoc?.rank ?? null;
          } else {
            playerRank = rankDoc.rank;
          }
        }
      }

      // Each entry gets its own reference so Pay Now charges only that individual entry
      const entryReferenceNumber = generateEntryReference();

      // Create entry data
      const entryData = {
        playerId: isNewPlayerEntry ? null : playerData._id.toString(),
        playerName: `${playerData.firstName} ${playerData.lastName}`,
        playerZpin: playerData.zpin || 'PENDING',
        dateOfBirth: playerData.dateOfBirth,
        age: currentAge,
        ageOnDec31,
        gender: playerData.gender,
        clubName: playerData.club,
        eligibilityCheck,
        status: isNewPlayerEntry ? 'pending_payment' : 'pending_payment',
        paymentStatus: 'unpaid',
        payer: {
          name: payer.name,
          email: payer.email,
          phone: payer.phone,
          relationship: payer.relationship || 'self'
        },
        entryDate: new Date(),
        // Store new player contact info for ZPIN creation
        newPlayerContact: isNewPlayerEntry ? {
          phone: newPlayerData.phone,
          email: newPlayerData.email
        } : null,
        entryFee,
        zpinPaidUp,
        entryReferenceNumber,
        ranking: playerRank,
        ...partnerInfo
      };

      // Add entry
      category.entries.push(entryData);
      category.entryCount = category.entries.length;
      // For doubles, total = player fee + partner fee
      const entryTotalFee = entryFee + partnerFee;
      totalFee += entryTotalFee;

      results.push({
        playerId: isNewPlayerEntry ? 'new' : playerId,
        playerName: `${playerData.firstName} ${playerData.lastName}`,
        partnerName: partnerInfo.partnerName || null,
        categoryName: category.name,
        status: isNewPlayerEntry ? 'pending_approval' : 'registered',
        isNewPlayer: isNewPlayerEntry,
        entryFee,
        partnerFee: partnerFee || 0,
        entryTotalFee,
        zpinPaidUp,
        entryReferenceNumber
      });
    }

    await tournament.save();

    // If payNow is true and there's a fee, return payment info
    let paymentInfo = null;
    if (payNow && totalFee > 0) {
      paymentInfo = {
        amount: totalFee,
        entriesCount: results.length,
        // Payment link will be generated by frontend
      };
    }

    // Generate pay-later token and link if there's a fee. Even on a Pay Now
    // registration the payer may close the payment widget, so the email must
    // always carry a way back to complete payment.
    let payLaterLink = '';
    if (totalFee > 0) {
      const payLaterToken = jwt.sign(
        { tournamentId: tournament._id, purpose: 'PAY_LATER', payerEmail: payer.email, amount: totalFee },
        process.env.JWT_SECRET,
        { expiresIn: '30d' }
      );
      const webBaseUrl = process.env.WEB_BASE_URL || 'https://zambiatennisassociation.com';
      payLaterLink = `${webBaseUrl}/pay/complete?token=${payLaterToken}`;
    }

    // Send confirmation email
    if (results.length > 0) {
      try {
        await sendEmail({
          email: payer.email,
          subject: `Tournament Registration - ${tournament.name}`,
          html: `
            <h1>Registration Submitted</h1>
            <p>Dear ${payer.name},</p>
            <p>Your registration for <strong>${tournament.name}</strong> has been submitted.</p>
            <p><strong>Registered Players:</strong></p>
            <ul>
              ${results.map(r => `<li>${r.playerName} — ${r.categoryName}${r.entryFee > 0 ? ` (K${r.entryFee}, Ref: <strong>${r.entryReferenceNumber}</strong>)` : ''}</li>`).join('')}
            </ul>
            <p><strong>Tournament Details:</strong></p>
            <ul>
              <li>Date: ${new Date(tournament.startDate).toLocaleDateString()} - ${new Date(tournament.endDate).toLocaleDateString()}</li>
              <li>Venue: ${tournament.venue}</li>
              <li>City: ${tournament.city}</li>
            </ul>
            ${totalFee > 0 ? `
            <p><strong>Payment:</strong></p>
            <p>Total Entry Fee: K${totalFee}</p>
            <p>Each player has an individual reference number shown above. You can pay for each entry separately.</p>
            <p>Status: ${payNow ? 'Payment Pending' : 'Pay Later — Entries will be confirmed upon payment'}</p>
            <p><a href="${payLaterLink}" style="display:inline-block;padding:12px 24px;background:#2563eb;color:#fff;text-decoration:none;border-radius:6px;font-weight:bold;">Complete Payment Now</a></p>
            <p style="font-size:12px;color:#666;">You can also pay by visiting <a href="${process.env.WEB_BASE_URL || 'https://zambiatennisassociation.com'}/pay/tournament">zambiatennisassociation.com/pay/tournament</a> and entering each player's individual reference number.</p>
            ` : ''}
            ${errors.length > 0 ? `
            <p><strong>Note:</strong> Some entries could not be processed:</p>
            <ul>
              ${errors.map(e => `<li>${e.playerName || e.playerId}: ${e.error}</li>`).join('')}
            </ul>
            ` : ''}
            <p>Thank you for registering!</p>
          `
        });
      } catch (emailError) {
        console.error('Email sending failed:', emailError);
      }
    }

    res.status(201).json({
      success: true,
      message: `Successfully registered ${results.length} entries`,
      data: {
        registered: results,
        errors: errors,
        totalFee,
        paymentInfo,
        tournamentName: tournament.name
      }
    });
  } catch (error) {
    console.error('Public registration error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// =============================================
// MIXER (MADALAS) MODULE
// =============================================

// @desc    Update mixer A/B ratings for a category
// @route   PUT /api/tournaments/:tournamentId/categories/:categoryId/mixer/ratings
// @access  Private (Admin/Staff)
export const updateMixerRatings = async (req, res) => {
  try {
    const { tournamentId, categoryId } = req.params;
    const { ratings } = req.body;

    if (!ratings || !Array.isArray(ratings)) {
      return res.status(400).json({ success: false, message: 'ratings array is required' });
    }

    const tournament = await Tournament.findById(tournamentId);
    if (!tournament) {
      return res.status(404).json({ success: false, message: 'Tournament not found' });
    }

    const category = tournament.categories.id(categoryId);
    if (!category) {
      return res.status(404).json({ success: false, message: 'Category not found' });
    }

    // Validate roughly equal A/B count
    const aCount = ratings.filter(r => r.rating === 'A').length;
    const bCount = ratings.filter(r => r.rating === 'B').length;
    if (Math.abs(aCount - bCount) > 1) {
      return res.status(400).json({
        success: false,
        message: `A/B ratings are unbalanced: ${aCount} A-rated, ${bCount} B-rated. They should be roughly equal.`
      });
    }

    category.mixerRatings = ratings;
    await tournament.save();

    res.status(200).json({
      success: true,
      message: `Saved ${ratings.length} ratings (${aCount} A, ${bCount} B)`,
      data: category.mixerRatings
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Update mixer court result
// @route   PUT /api/tournaments/:tournamentId/categories/:categoryId/mixer/rounds/:roundNumber/courts/:courtNumber
// @access  Private (Admin/Staff)
export const updateMixerCourtResult = async (req, res) => {
  try {
    const { tournamentId, categoryId, roundNumber, courtNumber } = req.params;
    const { pair1GamesWon, pair2GamesWon } = req.body;

    // Validate scores
    if (pair1GamesWon < 0 || pair2GamesWon < 0) {
      return res.status(400).json({ success: false, message: 'Games won cannot be negative' });
    }
    if (pair1GamesWon + pair2GamesWon !== 4) {
      return res.status(400).json({ success: false, message: 'Total games must equal 4' });
    }

    const tournament = await Tournament.findById(tournamentId);
    if (!tournament) {
      return res.status(404).json({ success: false, message: 'Tournament not found' });
    }

    const category = tournament.categories.id(categoryId);
    if (!category || !category.draw) {
      return res.status(404).json({ success: false, message: 'Category or draw not found' });
    }

    // Find the round and court
    const round = category.draw.mixerRounds.find(r => r.roundNumber === Number(roundNumber));
    if (!round) {
      return res.status(404).json({ success: false, message: 'Round not found' });
    }

    const court = round.courts.find(c => c.courtNumber === Number(courtNumber));
    if (!court) {
      return res.status(404).json({ success: false, message: 'Court not found' });
    }

    court.pair1GamesWon = pair1GamesWon;
    court.pair2GamesWon = pair2GamesWon;
    court.status = 'completed';

    // Recompute standings
    const standingsMap = {};
    for (const s of category.draw.mixerStandings) {
      standingsMap[s.playerId] = {
        playerId: s.playerId,
        playerName: s.playerName,
        gender: s.gender,
        rating: s.rating,
        roundsPlayed: 0,
        totalGamesWon: 0,
        totalGamesLost: 0
      };
    }

    for (const r of category.draw.mixerRounds) {
      for (const c of r.courts) {
        if (c.status !== 'completed' || c.pair1GamesWon === null || c.pair2GamesWon === null) continue;

        const p1g = c.pair1GamesWon;
        const p2g = c.pair2GamesWon;

        for (const player of [c.pair1A, c.pair1B]) {
          if (standingsMap[player.playerId]) {
            standingsMap[player.playerId].roundsPlayed++;
            standingsMap[player.playerId].totalGamesWon += p1g;
            standingsMap[player.playerId].totalGamesLost += p2g;
          }
        }
        for (const player of [c.pair2A, c.pair2B]) {
          if (standingsMap[player.playerId]) {
            standingsMap[player.playerId].roundsPlayed++;
            standingsMap[player.playerId].totalGamesWon += p2g;
            standingsMap[player.playerId].totalGamesLost += p1g;
          }
        }
      }
    }

    category.draw.mixerStandings = Object.values(standingsMap)
      .sort((a, b) => b.totalGamesWon - a.totalGamesWon);

    await tournament.save();

    res.status(200).json({
      success: true,
      data: {
        court,
        standings: category.draw.mixerStandings
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// =============================================
// FINANCE MODULE
// =============================================

// @desc    Get tournament finance summary
// @route   GET /api/tournaments/:tournamentId/finance
// @access  Private (Admin/Staff)
export const getTournamentFinanceSummary = async (req, res) => {
  try {
    const tournament = await Tournament.findById(req.params.tournamentId);
    if (!tournament) {
      return res.status(404).json({ success: false, message: 'Tournament not found' });
    }

    // Auto-calculate entry fee income from category entries
    const entryFeeBreakdown = [];
    let totalEntryFeePaid = 0;
    let totalEntryFeeWaived = 0;
    let totalEntryFeeUnpaid = 0;
    let totalSurchargeWaived = 0;

    for (const category of tournament.categories) {
      const catBaseFee = category.entryFee ?? tournament.entryFee ?? 0;
      const surchargeAmount = Math.ceil(catBaseFee * 1.5) - catBaseFee;
      const paid = { count: 0, amount: 0 };
      const waived = { count: 0, amount: 0 };
      const unpaid = { count: 0, amount: 0 };

      for (const entry of category.entries) {
        // Total fee for this entry = player fee + partner fee (for doubles)
        const playerFee = entry.entryFee || catBaseFee || 0;
        const partnerFee = entry.partnerEntryFee || 0;
        const fee = playerFee + partnerFee;
        if (entry.paymentStatus === 'paid') {
          paid.count++;
          paid.amount += fee;
        } else if (entry.paymentStatus === 'waived') {
          waived.count++;
          waived.amount += fee;
        } else {
          unpaid.count++;
          unpaid.amount += fee;
        }

        if (entry.surchargeWaived) {
          totalSurchargeWaived += surchargeAmount;
        }
        if (entry.partnerSurchargeWaived) {
          totalSurchargeWaived += surchargeAmount;
        }
      }

      entryFeeBreakdown.push({
        categoryId: category._id,
        categoryName: category.name,
        paid,
        waived,
        unpaid,
        total: { count: category.entries.length, amount: paid.amount + waived.amount + unpaid.amount }
      });

      totalEntryFeePaid += paid.amount;
      totalEntryFeeWaived += waived.amount;
      totalEntryFeeUnpaid += unpaid.amount;
    }

    // Compute summary
    const budgetedIncome = tournament.budget
      .filter(b => b.type === 'income')
      .reduce((sum, b) => sum + b.budgetedAmount, 0);
    const budgetedExpenses = tournament.budget
      .filter(b => b.type === 'expense')
      .reduce((sum, b) => sum + b.budgetedAmount, 0);

    const actualIncome = totalEntryFeePaid +
      tournament.manualIncome.reduce((sum, i) => sum + i.amount, 0);
    const actualExpenses = tournament.expenses.reduce((sum, e) => sum + e.amount, 0);

    res.status(200).json({
      success: true,
      data: {
        budget: tournament.budget,
        expenses: tournament.expenses,
        manualIncome: tournament.manualIncome,
        entryFeeIncome: {
          byCategory: entryFeeBreakdown,
          totals: {
            paid: totalEntryFeePaid,
            waived: totalEntryFeeWaived,
            unpaid: totalEntryFeeUnpaid,
            total: totalEntryFeePaid + totalEntryFeeWaived + totalEntryFeeUnpaid,
            surchargeWaived: totalSurchargeWaived
          }
        },
        summary: {
          budgetedIncome,
          budgetedExpenses,
          projectedProfit: budgetedIncome - budgetedExpenses,
          actualIncome,
          actualExpenses,
          actualProfit: actualIncome - actualExpenses,
          incomeVariance: actualIncome - budgetedIncome,
          expenseVariance: actualExpenses - budgetedExpenses
        }
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Add budget line
// @route   POST /api/tournaments/:tournamentId/finance/budget
// @access  Private (Admin/Staff)
export const addBudgetLine = async (req, res) => {
  try {
    const tournament = await Tournament.findById(req.params.tournamentId);
    if (!tournament) {
      return res.status(404).json({ success: false, message: 'Tournament not found' });
    }

    tournament.budget.push(req.body);
    await tournament.save();

    res.status(201).json({
      success: true,
      data: tournament.budget[tournament.budget.length - 1]
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Update budget line
// @route   PUT /api/tournaments/:tournamentId/finance/budget/:budgetLineId
// @access  Private (Admin/Staff)
export const updateBudgetLine = async (req, res) => {
  try {
    const tournament = await Tournament.findById(req.params.tournamentId);
    if (!tournament) {
      return res.status(404).json({ success: false, message: 'Tournament not found' });
    }

    const line = tournament.budget.id(req.params.budgetLineId);
    if (!line) {
      return res.status(404).json({ success: false, message: 'Budget line not found' });
    }

    Object.assign(line, req.body);
    await tournament.save();

    res.status(200).json({ success: true, data: line });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Delete budget line
// @route   DELETE /api/tournaments/:tournamentId/finance/budget/:budgetLineId
// @access  Private (Admin/Staff)
export const deleteBudgetLine = async (req, res) => {
  try {
    const tournament = await Tournament.findById(req.params.tournamentId);
    if (!tournament) {
      return res.status(404).json({ success: false, message: 'Tournament not found' });
    }

    const line = tournament.budget.id(req.params.budgetLineId);
    if (!line) {
      return res.status(404).json({ success: false, message: 'Budget line not found' });
    }

    line.deleteOne();
    await tournament.save();

    res.status(200).json({ success: true, message: 'Budget line deleted' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Add expense
// @route   POST /api/tournaments/:tournamentId/finance/expenses
// @access  Private (Admin/Staff)
export const addExpense = async (req, res) => {
  try {
    const tournament = await Tournament.findById(req.params.tournamentId);
    if (!tournament) {
      return res.status(404).json({ success: false, message: 'Tournament not found' });
    }

    tournament.expenses.push(req.body);
    await tournament.save();

    res.status(201).json({
      success: true,
      data: tournament.expenses[tournament.expenses.length - 1]
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Update expense
// @route   PUT /api/tournaments/:tournamentId/finance/expenses/:expenseId
// @access  Private (Admin/Staff)
export const updateExpense = async (req, res) => {
  try {
    const tournament = await Tournament.findById(req.params.tournamentId);
    if (!tournament) {
      return res.status(404).json({ success: false, message: 'Tournament not found' });
    }

    const expense = tournament.expenses.id(req.params.expenseId);
    if (!expense) {
      return res.status(404).json({ success: false, message: 'Expense not found' });
    }

    Object.assign(expense, req.body);
    await tournament.save();

    res.status(200).json({ success: true, data: expense });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Delete expense
// @route   DELETE /api/tournaments/:tournamentId/finance/expenses/:expenseId
// @access  Private (Admin/Staff)
export const deleteExpense = async (req, res) => {
  try {
    const tournament = await Tournament.findById(req.params.tournamentId);
    if (!tournament) {
      return res.status(404).json({ success: false, message: 'Tournament not found' });
    }

    const expense = tournament.expenses.id(req.params.expenseId);
    if (!expense) {
      return res.status(404).json({ success: false, message: 'Expense not found' });
    }

    expense.deleteOne();
    await tournament.save();

    res.status(200).json({ success: true, message: 'Expense deleted' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Add manual income
// @route   POST /api/tournaments/:tournamentId/finance/income
// @access  Private (Admin/Staff)
export const addManualIncome = async (req, res) => {
  try {
    const tournament = await Tournament.findById(req.params.tournamentId);
    if (!tournament) {
      return res.status(404).json({ success: false, message: 'Tournament not found' });
    }

    tournament.manualIncome.push(req.body);
    await tournament.save();

    res.status(201).json({
      success: true,
      data: tournament.manualIncome[tournament.manualIncome.length - 1]
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Update manual income
// @route   PUT /api/tournaments/:tournamentId/finance/income/:incomeId
// @access  Private (Admin/Staff)
export const updateManualIncome = async (req, res) => {
  try {
    const tournament = await Tournament.findById(req.params.tournamentId);
    if (!tournament) {
      return res.status(404).json({ success: false, message: 'Tournament not found' });
    }

    const income = tournament.manualIncome.id(req.params.incomeId);
    if (!income) {
      return res.status(404).json({ success: false, message: 'Income record not found' });
    }

    Object.assign(income, req.body);
    await tournament.save();

    res.status(200).json({ success: true, data: income });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Delete manual income
// @route   DELETE /api/tournaments/:tournamentId/finance/income/:incomeId
// @access  Private (Admin/Staff)
export const deleteManualIncome = async (req, res) => {
  try {
    const tournament = await Tournament.findById(req.params.tournamentId);
    if (!tournament) {
      return res.status(404).json({ success: false, message: 'Tournament not found' });
    }

    const income = tournament.manualIncome.id(req.params.incomeId);
    if (!income) {
      return res.status(404).json({ success: false, message: 'Income record not found' });
    }

    income.deleteOne();
    await tournament.save();

    res.status(200).json({ success: true, message: 'Income record deleted' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Export budget as PDF
// @route   GET /api/tournaments/:tournamentId/finance/export/budget-pdf
// @access  Private (Admin/Staff)
export const exportBudgetPDF = async (req, res) => {
  try {
    const tournament = await Tournament.findById(req.params.tournamentId);
    if (!tournament) {
      return res.status(404).json({ success: false, message: 'Tournament not found' });
    }

    // Gather finance data (same logic as getTournamentFinanceSummary)
    const budgetedIncome = tournament.budget
      .filter(b => b.type === 'income')
      .reduce((sum, b) => sum + b.budgetedAmount, 0);
    const budgetedExpenses = tournament.budget
      .filter(b => b.type === 'expense')
      .reduce((sum, b) => sum + b.budgetedAmount, 0);

    const financeData = {
      budget: tournament.budget,
      summary: {
        budgetedIncome,
        budgetedExpenses,
        projectedProfit: budgetedIncome - budgetedExpenses,
      },
    };

    const pdfBuffer = await generateBudgetPDF(tournament, financeData);

    const safeName = (str) => str.replace(/[^a-zA-Z0-9_-]/g, '_');
    const filename = `Budget-${safeName(tournament.name)}.pdf`;

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': pdfBuffer.length,
    });

    res.send(pdfBuffer);
  } catch (error) {
    console.error('Budget PDF generation error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Export finance report as PDF
// @route   GET /api/tournaments/:tournamentId/finance/export/report-pdf
// @access  Private (Admin/Staff)
export const exportFinanceReportPDF = async (req, res) => {
  try {
    const tournament = await Tournament.findById(req.params.tournamentId);
    if (!tournament) {
      return res.status(404).json({ success: false, message: 'Tournament not found' });
    }

    // Gather full finance data (same logic as getTournamentFinanceSummary)
    const entryFeeBreakdown = [];
    let totalEntryFeePaid = 0;
    let totalEntryFeeWaived = 0;
    let totalEntryFeeUnpaid = 0;

    for (const category of tournament.categories) {
      const paid = { count: 0, amount: 0 };
      const waived = { count: 0, amount: 0 };
      const unpaid = { count: 0, amount: 0 };

      for (const entry of category.entries) {
        const fee = entry.entryFee || tournament.entryFee || 0;
        if (entry.paymentStatus === 'paid') {
          paid.count++;
          paid.amount += fee;
        } else if (entry.paymentStatus === 'waived') {
          waived.count++;
          waived.amount += fee;
        } else {
          unpaid.count++;
          unpaid.amount += fee;
        }
      }

      entryFeeBreakdown.push({
        categoryId: category._id,
        categoryName: category.name,
        paid,
        waived,
        unpaid,
        total: { count: category.entries.length, amount: paid.amount + waived.amount + unpaid.amount },
      });

      totalEntryFeePaid += paid.amount;
      totalEntryFeeWaived += waived.amount;
      totalEntryFeeUnpaid += unpaid.amount;
    }

    const budgetedIncome = tournament.budget
      .filter(b => b.type === 'income')
      .reduce((sum, b) => sum + b.budgetedAmount, 0);
    const budgetedExpenses = tournament.budget
      .filter(b => b.type === 'expense')
      .reduce((sum, b) => sum + b.budgetedAmount, 0);

    const actualIncome = totalEntryFeePaid +
      tournament.manualIncome.reduce((sum, i) => sum + i.amount, 0);
    const actualExpenses = tournament.expenses.reduce((sum, e) => sum + e.amount, 0);

    const financeData = {
      budget: tournament.budget,
      expenses: tournament.expenses,
      manualIncome: tournament.manualIncome,
      entryFeeIncome: {
        byCategory: entryFeeBreakdown,
        totals: {
          paid: totalEntryFeePaid,
          waived: totalEntryFeeWaived,
          unpaid: totalEntryFeeUnpaid,
          total: totalEntryFeePaid + totalEntryFeeWaived + totalEntryFeeUnpaid,
        },
      },
      summary: {
        budgetedIncome,
        budgetedExpenses,
        projectedProfit: budgetedIncome - budgetedExpenses,
        actualIncome,
        actualExpenses,
        actualProfit: actualIncome - actualExpenses,
        incomeVariance: actualIncome - budgetedIncome,
        expenseVariance: actualExpenses - budgetedExpenses,
      },
    };

    const pdfBuffer = await generateFinanceReportPDF(tournament, financeData);

    const safeName = (str) => str.replace(/[^a-zA-Z0-9_-]/g, '_');
    const filename = `Finance-Report-${safeName(tournament.name)}.pdf`;

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': pdfBuffer.length,
    });

    res.send(pdfBuffer);
  } catch (error) {
    console.error('Finance report PDF generation error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Verify pay-later token and return payment info
// @route   GET /api/tournaments/pay-later/verify
// @access  Public
export const verifyPayLaterToken = async (req, res) => {
  try {
    const { token } = req.query;

    if (!token) {
      return res.status(400).json({ success: false, message: 'Token is required' });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch (err) {
      if (err.name === 'TokenExpiredError') {
        return res.status(401).json({ success: false, message: 'Payment link has expired. Please contact the organizer.' });
      }
      return res.status(401).json({ success: false, message: 'Invalid payment link' });
    }

    if (decoded.purpose !== 'PAY_LATER') {
      return res.status(400).json({ success: false, message: 'Invalid token purpose' });
    }

    const tournament = await Tournament.findById(decoded.tournamentId);
    if (!tournament) {
      return res.status(404).json({ success: false, message: 'Tournament not found' });
    }

    // Check if entries with pending_payment exist for this payer
    const pendingEntries = [];
    for (const category of tournament.categories) {
      for (const entry of category.entries) {
        if (entry.status === 'pending_payment' && entry.payer?.email === decoded.payerEmail) {
          pendingEntries.push({
            entryId: entry._id,
            categoryId: category._id,
            categoryName: category.name,
            playerName: entry.playerName,
            entryFee: entry.entryFee,
            partnerName: entry.partnerName,
            partnerFee: entry.partnerEntryFee,
            status: entry.status,
            paymentStatus: entry.paymentStatus,
            entryReferenceNumber: entry.entryReferenceNumber
          });
        }
      }
    }

    if (pendingEntries.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'All entries are already paid or no longer pending'
      });
    }

    res.status(200).json({
      success: true,
      data: {
        tournamentId: tournament._id,
        tournamentName: tournament.name,
        amount: decoded.amount,
        payerEmail: decoded.payerEmail,
        entries: pendingEntries,
        entryFee: tournament.entryFee,
        entryReferenceNumber: pendingEntries[0]?.entryReferenceNumber || null
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Look up pending tournament entries by reference number or payer email
// @route   GET /api/tournaments/pay-later/lookup
// @access  Public
export const lookupPendingEntries = async (req, res) => {
  try {
    const { ref, email } = req.query;

    if (!ref && !email) {
      return res.status(400).json({ success: false, message: 'Reference number or email is required' });
    }

    // Build the entry match criteria
    const entryMatch = { status: 'pending_payment', paymentStatus: 'unpaid' };
    if (ref) entryMatch.entryReferenceNumber = ref.toUpperCase().trim();
    if (email) entryMatch['payer.email'] = email.toLowerCase().trim();

    // Search across all tournaments for matching pending_payment entries
    const matchQuery = { 'categories.entries': { $elemMatch: entryMatch } };
    const tournaments = await Tournament.find(matchQuery).select('name startDate endDate venue city entryFee categories');

    // Collect matching entries grouped by tournament + reference number
    const groups = {};
    for (const tournament of tournaments) {
      for (const category of tournament.categories) {
        for (const entry of category.entries) {
          if (entry.status !== 'pending_payment' || entry.paymentStatus !== 'unpaid') continue;
          if (ref && entry.entryReferenceNumber !== ref.toUpperCase().trim()) continue;
          if (email && entry.payer?.email?.toLowerCase() !== email.toLowerCase().trim()) continue;

          const key = `${tournament._id}-${entry.entryReferenceNumber || entry.payer?.email}`;
          if (!groups[key]) {
            groups[key] = {
              tournamentId: tournament._id,
              tournamentName: tournament.name,
              tournamentStartDate: tournament.startDate,
              tournamentVenue: tournament.venue,
              tournamentCity: tournament.city,
              entryReferenceNumber: entry.entryReferenceNumber,
              payerEmail: entry.payer?.email,
              payerName: entry.payer?.name,
              entries: [],
              totalAmount: 0
            };
          }
          const entryTotalFee = (entry.entryFee || 0) + (entry.partnerEntryFee || 0);
          groups[key].entries.push({
            entryId: entry._id,
            categoryId: category._id,
            categoryName: category.name,
            playerName: entry.playerName,
            entryFee: entry.entryFee,
            partnerName: entry.partnerName,
            partnerFee: entry.partnerEntryFee
          });
          groups[key].totalAmount += entryTotalFee;
        }
      }
    }

    const results = Object.values(groups);
    if (results.length === 0) {
      return res.status(404).json({ success: false, message: 'No pending entries found for this reference or email' });
    }

    res.status(200).json({ success: true, data: results });
  } catch (error) {
    console.error('Lookup pending entries error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Download draw as PDF
// @route   GET /api/tournaments/:tournamentId/categories/:categoryId/draw/pdf
// @access  Public
export const downloadDrawPDF = async (req, res) => {
  try {
    const { tournamentId, categoryId } = req.params;

    const tournament = await Tournament.findById(tournamentId);
    if (!tournament) {
      return res.status(404).json({ success: false, message: 'Tournament not found' });
    }

    const category = tournament.categories.id(categoryId);
    if (!category) {
      return res.status(404).json({ success: false, message: 'Category not found' });
    }

    if (!category.draw) {
      return res.status(400).json({ success: false, message: 'No draw generated for this category' });
    }

    // For doubles categories, enrich player names with partner names.
    // Convert to plain object first so property assignments work (Mongoose subdocs
    // don't reliably allow deep nested property mutation).
    let categoryForPdf = category.toObject();
    const isDoubles = categoryForPdf.format === 'doubles' || categoryForPdf.format === 'mixed_doubles';
    if (isDoubles) {
      enrichDoublesNames(categoryForPdf);
    }

    // A main draw with a feed-in consolation / 3rd place playoff prints those pages too
    const linked = tournament.categories
      .filter(c => c.consolationOf?.toString() === category._id.toString() && c.draw)
      .sort((a, b) => (a.consolationType === 'third_place') - (b.consolationType === 'third_place'))
      .map(c => c.toObject());
    const partnerLogos = await loadPartnerLogos(tournament.partnerLogos || []);
    const pdfBuffer = await generateDrawPDF(tournament, categoryForPdf, linked, { partnerLogos });

    const safeName = (str) => str.replace(/[^a-zA-Z0-9_-]/g, '_');
    const filename = `${safeName(tournament.name)}-${safeName(category.name)}-Draw.pdf`;

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': pdfBuffer.length
    });

    res.send(pdfBuffer);
  } catch (error) {
    console.error('Draw PDF generation error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Diagnostic: dump raw draw data for a category (debug PDF issues)
// @route   GET /api/tournaments/:tournamentId/categories/:categoryId/draw/debug
// @access  Public (temporary)
export const debugDrawData = async (req, res) => {
  try {
    const { tournamentId, categoryId } = req.params;
    const tournament = await Tournament.findById(tournamentId);
    if (!tournament) return res.status(404).json({ success: false, message: 'Tournament not found' });

    const category = tournament.categories.id(categoryId);
    if (!category) return res.status(404).json({ success: false, message: 'Category not found' });
    if (!category.draw) return res.status(400).json({ success: false, message: 'No draw' });

    const draw = category.draw;
    const summary = {
      type: draw.type,
      finalized: draw.finalized,
      numberOfRounds: draw.numberOfRounds,
      bracketSize: draw.bracketSize,
      matchesCount: (draw.matches || []).length,
      matchesWithResults: (draw.matches || []).filter(m => m.winner || m.score).length,
      roundRobinGroupsCount: (draw.roundRobinGroups || []).length,
      roundRobinGroups: (draw.roundRobinGroups || []).map(g => ({
        groupName: g.groupName,
        playersCount: (g.players || []).length,
        players: (g.players || []).map(p => ({ id: p.id, name: p.name })),
        matchesCount: (g.matches || []).length,
        matchesWithResults: (g.matches || []).filter(m => m.winner || m.score).length,
        matches: (g.matches || []).map(m => ({
          _id: m._id,
          player1: m.player1?.name,
          player2: m.player2?.name,
          winner: m.winner,
          score: m.score,
          status: m.status
        })),
        standings: g.standings
      })),
      drawMatches: (draw.matches || []).map(m => ({
        _id: m._id,
        round: m.round,
        matchNumber: m.matchNumber,
        player1: m.player1?.name,
        player2: m.player2?.name,
        winner: m.winner,
        score: m.score,
        status: m.status
      }))
    };

    res.status(200).json({ success: true, data: summary });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Sync round-robin results from draw.matches into roundRobinGroups and recompute standings
// @route   POST /api/tournaments/sync-round-robin
// @access  Private (Admin)
export const syncRoundRobinResults = async (req, res) => {
  try {
    const tournaments = await Tournament.find({});
    const results = [];
    let totalSynced = 0;

    for (const tournament of tournaments) {
      for (const category of tournament.categories) {
        if (!category.draw || category.draw.type !== 'round_robin') continue;
        if (!category.draw.roundRobinGroups?.length) continue;

        const drawMatches = category.draw.matches || [];
        const resultsMap = new Map();

        for (const m of drawMatches) {
          if (!m.winner && !m.score) continue;
          if (!m.player1?.id || !m.player2?.id) continue;
          const key = [m.player1.id, m.player2.id].sort().join('|');
          resultsMap.set(key, { winner: m.winner, score: m.score, status: m.status, completedTime: m.completedTime });
        }

        if (resultsMap.size === 0) continue;

        let categorySynced = 0;

        for (const group of category.draw.roundRobinGroups) {
          for (const gMatch of group.matches) {
            if (gMatch.winner || gMatch.score) continue;
            if (!gMatch.player1?.id || !gMatch.player2?.id) continue;

            const key = [gMatch.player1.id, gMatch.player2.id].sort().join('|');
            const result = resultsMap.get(key);
            if (!result) continue;

            gMatch.winner = result.winner;
            gMatch.score = result.score;
            gMatch.status = result.status || 'completed';
            gMatch.completedTime = result.completedTime;
            categorySynced++;

            const winnerName = gMatch.player1.id === result.winner ? gMatch.player1.name : gMatch.player2.name;
            results.push({
              tournament: tournament.name,
              category: category.name,
              group: group.groupName,
              match: `${gMatch.player1.name} vs ${gMatch.player2.name}`,
              score: result.score,
              winner: winnerName
            });
          }

          // Recompute standings
          recomputeRoundRobinStandings(group);
        }

        if (categorySynced > 0) {
          await tournament.save();
          totalSynced += categorySynced;
        }
      }
    }

    res.status(200).json({
      success: true,
      message: `Synced ${totalSynced} round-robin results from draw.matches to group matches`,
      data: { totalSynced, results }
    });
  } catch (error) {
    console.error('Sync round-robin error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Update tournament umpire pool
// @route   PUT /api/tournaments/:tournamentId/umpire-pool
// @access  Private (Admin/Staff)
export const updateUmpirePool = async (req, res) => {
  try {
    const { umpirePool } = req.body;

    if (!Array.isArray(umpirePool)) {
      return res.status(400).json({ success: false, message: 'umpirePool array is required' });
    }

    const tournament = await Tournament.findById(req.params.tournamentId);
    if (!tournament) {
      return res.status(404).json({ success: false, message: 'Tournament not found' });
    }

    tournament.umpirePool = umpirePool;
    await tournament.save();

    res.status(200).json({
      success: true,
      data: tournament.umpirePool
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Bulk-schedule matches (assign court + time)
// @route   PUT /api/tournaments/:tournamentId/schedule
// @access  Private (Admin/Staff)
export const scheduleMatches = async (req, res) => {
  try {
    const { tournamentId } = req.params;
    const { schedules } = req.body;

    if (!schedules || !Array.isArray(schedules) || schedules.length === 0) {
      return res.status(400).json({ success: false, message: 'schedules array is required' });
    }

    const tournament = await Tournament.findById(tournamentId);
    if (!tournament) {
      return res.status(404).json({ success: false, message: 'Tournament not found' });
    }

    let updated = 0;
    for (const { categoryId, matchId, court, scheduledTime } of schedules) {
      const category = tournament.categories.id(categoryId);
      if (!category || !category.draw) continue;

      // Validate court against tournament courts list (if defined)
      if (court && tournament.courts.length > 0 && !tournament.courts.includes(court)) {
        return res.status(400).json({
          success: false,
          message: `Court "${court}" is not in the tournament courts list`
        });
      }

      // Search in draw.matches
      let match = category.draw.matches.id(matchId);

      // If not found, search in roundRobinGroups
      if (!match && category.draw.roundRobinGroups) {
        for (const group of category.draw.roundRobinGroups) {
          match = group.matches.id(matchId);
          if (match) break;
        }
      }

      if (!match) continue;

      if (court !== undefined) match.court = court;
      if (scheduledTime !== undefined) match.scheduledTime = scheduledTime ? new Date(scheduledTime) : null;
      updated++;
    }

    await tournament.save();

    res.status(200).json({
      success: true,
      message: `Updated ${updated} match schedule(s)`,
      data: { updated }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Save order of play
// @route   PUT /api/tournaments/:tournamentId/order-of-play
// @access  Private (admin/staff)
export const saveOrderOfPlay = async (req, res) => {
  try {
    const { tournamentId } = req.params;
    const { orderOfPlay } = req.body;

    if (!orderOfPlay || !Array.isArray(orderOfPlay)) {
      return res.status(400).json({ success: false, message: 'orderOfPlay array is required' });
    }

    const tournament = await Tournament.findById(tournamentId);
    if (!tournament) {
      return res.status(404).json({ success: false, message: 'Tournament not found' });
    }

    // Validate courts exist on tournament
    for (const slot of orderOfPlay) {
      if (tournament.courts.length > 0 && !tournament.courts.includes(slot.court)) {
        return res.status(400).json({
          success: false,
          message: `Court "${slot.court}" is not in the tournament courts list`
        });
      }
    }

    tournament.orderOfPlay = orderOfPlay;
    await tournament.save();

    res.status(200).json({
      success: true,
      message: 'Order of play saved',
      data: tournament.orderOfPlay
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Download order of play as PDF
// @route   GET /api/tournaments/:tournamentId/order-of-play/pdf
// @access  Public (opened via window.open)
export const downloadOrderOfPlayPDF = async (req, res) => {
  try {
    const tournament = await Tournament.findById(req.params.tournamentId);
    if (!tournament) {
      return res.status(404).json({ success: false, message: 'Tournament not found' });
    }

    if (!tournament.orderOfPlay || tournament.orderOfPlay.length === 0) {
      return res.status(400).json({ success: false, message: 'No order of play data to export' });
    }

    const partnerLogos = await loadPartnerLogos(tournament.partnerLogos || []);
    const pdfBuffer = await generateOrderOfPlayPDF(tournament, { partnerLogos });

    const safeName = (str) => str.replace(/[^a-zA-Z0-9_-]/g, '_');
    const filename = `${safeName(tournament.name)}-Order-of-Play.pdf`;

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': pdfBuffer.length
    });

    res.send(pdfBuffer);
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Link a tournament entry to a registered player account by ZPIN
// @route   PATCH /api/tournaments/:tournamentId/categories/:categoryId/entries/:entryId/link-player
// @access  Private/Admin
export const linkEntryToPlayer = async (req, res) => {
  try {
    const { tournamentId, categoryId, entryId } = req.params;
    const { zpin } = req.body;

    if (!zpin) {
      return res.status(400).json({ success: false, message: 'ZPIN is required' });
    }

    const tournament = await Tournament.findById(tournamentId);
    if (!tournament) {
      return res.status(404).json({ success: false, message: 'Tournament not found' });
    }

    const category = tournament.categories.id(categoryId);
    if (!category) {
      return res.status(404).json({ success: false, message: 'Category not found' });
    }

    const entry = category.entries.id(entryId);
    if (!entry) {
      return res.status(404).json({ success: false, message: 'Entry not found' });
    }

    const user = await User.findOne({ zpin: zpin.trim().toUpperCase() });
    if (!user) {
      return res.status(404).json({ success: false, message: `No player found with ZPIN ${zpin.trim().toUpperCase()}` });
    }

    entry.playerId = user._id;
    entry.playerZpin = user.zpin;
    entry.playerName = `${user.firstName} ${user.lastName}`;

    // Determine correct zpinPaidUp via subscription lookup (same logic as submitEntry)
    const linkedSub = await MembershipSubscription.findOne({
      entityId: new mongoose.Types.ObjectId(user._id.toString()),
      entityType: 'player',
      status: 'active'
    });
    const linkedIsActiveMember = linkedSub !== null || user.membershipStatus === 'active';
    const linkedIsJuniorSub = linkedSub?.membershipTypeCode === 'zpin_junior';
    const linkedZpinPaidUp = linkedIsActiveMember ? category.type !== 'senior' || !linkedIsJuniorSub : false;
    entry.zpinPaidUp = linkedZpinPaidUp;

    // Always correct the fee: if paid-up, ensure no surcharge; if not paid-up, ensure surcharge applied
    if (entry.paymentStatus === 'unpaid') {
      const catBaseFee = category.entryFee ?? tournament.entryFee ?? 0;
      entry.entryFee = linkedZpinPaidUp ? catBaseFee : Math.ceil(catBaseFee * 1.5);
    }

    // Look up and attach the player's current ranking
    const rankingCat = rankingCategoryFor(category);
    if (rankingCat && user.zpin) {
      const rankingYear = String(new Date(tournament.startDate).getFullYear());
      const rankDoc = await Ranking.findOne({ playerZpin: user.zpin, category: rankingCat, rankingPeriod: rankingYear, isActive: true }).select('rank');
      if (rankDoc) {
        entry.ranking = rankDoc.rank;
      } else {
        const nameDoc = await Ranking.findOne({
          playerName: { $regex: new RegExp(`^${user.firstName}\\s+${user.lastName}$`, 'i') },
          category: rankingCat, rankingPeriod: rankingYear, isActive: true
        }).select('rank');
        entry.ranking = nameDoc?.rank ?? null;
      }
    }

    await tournament.save();

    res.status(200).json({
      success: true,
      message: `Linked to ${user.firstName} ${user.lastName} (${user.zpin})`,
      data: entry
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Cut accepted entries down to draw size, marking overflow as alternates
// @route   POST /api/tournaments/:tournamentId/categories/:categoryId/cut-to-draw
// @access  Private (Admin/Staff)
export const cutToDrawSize = async (req, res) => {
  try {
    const { tournamentId, categoryId } = req.params;

    const tournament = await Tournament.findById(tournamentId);
    if (!tournament) return res.status(404).json({ success: false, message: 'Tournament not found' });

    const category = tournament.categories.id(categoryId);
    if (!category) return res.status(404).json({ success: false, message: 'Category not found' });

    const drawSize = category.drawSize || category.maxEntries;

    // Only consider accepted entries (leave pending, rejected, withdrawn untouched)
    const accepted = category.entries.filter(e => e.status === 'accepted');

    if (accepted.length <= drawSize) {
      return res.status(400).json({
        success: false,
        message: `Only ${accepted.length} accepted entries — draw size is ${drawSize}. No cut needed.`
      });
    }

    // Sort: seeded players first (lowest seed number), then by ranking (lower = better),
    // then by entry date (earlier = priority)
    accepted.sort((a, b) => {
      if (a.seed && b.seed) return a.seed - b.seed;
      if (a.seed) return -1;
      if (b.seed) return 1;
      if (a.ranking && b.ranking) return a.ranking - b.ranking;
      if (a.ranking) return -1;
      if (b.ranking) return 1;
      return new Date(a.entryDate) - new Date(b.entryDate);
    });

    const mainDraw = accepted.slice(0, drawSize);
    const alternates = accepted.slice(drawSize);

    const mainDrawIds = new Set(mainDraw.map(e => e._id.toString()));

    let alternateNumber = 1;
    for (const entry of category.entries) {
      const id = entry._id.toString();
      if (mainDrawIds.has(id)) {
        entry.status = 'accepted';
        entry.alternateNumber = undefined;
      } else if (alternates.some(a => a._id.toString() === id)) {
        entry.status = 'alternate';
        entry.alternateNumber = alternateNumber++;
      }
      // All other statuses (pending_payment, pending, rejected, withdrawn) untouched
    }

    await tournament.save();

    res.status(200).json({
      success: true,
      message: `Draw cut to ${drawSize}. ${alternates.length} player(s) moved to alternates list.`,
      data: {
        drawSize,
        mainDrawCount: mainDraw.length,
        alternatesCount: alternates.length,
        mainDraw: mainDraw.map(e => ({ playerName: e.playerName, seed: e.seed, ranking: e.ranking })),
        alternates: alternates.map((e, i) => ({ alternateNumber: i + 1, playerName: e.playerName, ranking: e.ranking }))
      }
    });
  } catch (error) {
    console.error('Cut to draw error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Promote an alternate into the main draw (replaces a withdrawn player)
// @route   POST /api/tournaments/:tournamentId/categories/:categoryId/entries/:entryId/promote
// @access  Private (Admin/Staff)
export const promoteAlternate = async (req, res) => {
  try {
    const { tournamentId, categoryId, entryId } = req.params;

    const tournament = await Tournament.findById(tournamentId);
    if (!tournament) return res.status(404).json({ success: false, message: 'Tournament not found' });

    const category = tournament.categories.id(categoryId);
    if (!category) return res.status(404).json({ success: false, message: 'Category not found' });

    const entry = category.entries.id(entryId);
    if (!entry) return res.status(404).json({ success: false, message: 'Entry not found' });

    if (entry.status !== 'alternate') {
      return res.status(400).json({ success: false, message: 'Entry is not an alternate' });
    }

    const drawSize = category.drawSize || category.maxEntries;
    const mainDrawCount = category.entries.filter(e => e.status === 'accepted').length;

    if (mainDrawCount >= drawSize) {
      return res.status(400).json({
        success: false,
        message: `Main draw is already full (${mainDrawCount}/${drawSize}). Withdraw a player first.`
      });
    }

    const promotedAlternateNumber = entry.alternateNumber;
    entry.status = 'accepted';
    entry.alternateNumber = undefined;

    // Re-number remaining alternates
    category.entries
      .filter(e => e.status === 'alternate' && e.alternateNumber > promotedAlternateNumber)
      .forEach(e => { e.alternateNumber -= 1; });

    await tournament.save();

    res.status(200).json({
      success: true,
      message: `${entry.playerName} promoted to main draw`,
      data: entry
    });
  } catch (error) {
    console.error('Promote alternate error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Move a main draw entry back to alternates list
// @route   POST /api/tournaments/:tournamentId/categories/:categoryId/entries/:entryId/demote
// @access  Private (Admin/Staff)
export const demoteToAlternate = async (req, res) => {
  try {
    const { tournamentId, categoryId, entryId } = req.params;

    const tournament = await Tournament.findById(tournamentId);
    if (!tournament) return res.status(404).json({ success: false, message: 'Tournament not found' });

    const category = tournament.categories.id(categoryId);
    if (!category) return res.status(404).json({ success: false, message: 'Category not found' });

    const entry = category.entries.id(entryId);
    if (!entry) return res.status(404).json({ success: false, message: 'Entry not found' });

    if (entry.status !== 'accepted') {
      return res.status(400).json({ success: false, message: 'Only accepted (main draw) entries can be demoted' });
    }

    const highestAltNum = Math.max(
      0,
      ...category.entries.filter(e => e.status === 'alternate').map(e => e.alternateNumber || 0)
    );

    entry.status = 'alternate';
    entry.alternateNumber = highestAltNum + 1;

    await tournament.save();

    res.status(200).json({
      success: true,
      message: `${entry.playerName} moved to alternates (position ${entry.alternateNumber})`,
      data: entry
    });
  } catch (error) {
    console.error('Demote to alternate error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Toggle registration open/closed for a specific category
// @route   PATCH /api/tournaments/:tournamentId/categories/:categoryId/toggle-registration
// @access  Private (Admin/Staff)
// @desc    Update a single category's draw settings (format, sizes)
// @route   PATCH /api/tournaments/:tournamentId/categories/:categoryId/settings
// @access  Private (Admin/Staff)
export const updateCategorySettings = async (req, res) => {
  try {
    const { tournamentId, categoryId } = req.params;
    const { drawType, maxEntries, drawSize, confirmClearDraw, matchUpFormat } = req.body;

    const tournament = await Tournament.findById(tournamentId);
    if (!tournament) return res.status(404).json({ success: false, message: 'Tournament not found' });

    const category = tournament.categories.id(categoryId);
    if (!category) return res.status(404).json({ success: false, message: 'Category not found' });

    const linkedToConsolation = category.consolationOf ||
      tournament.categories.some(c => c.consolationOf?.toString() === category._id.toString());
    if (linkedToConsolation && drawType !== undefined && drawType !== category.drawType) {
      return res.status(400).json({ success: false, message: 'This draw is part of a feed-in draw with a consolation draw — its format cannot be changed' });
    }

    const validDrawTypes = ['single_elimination', 'round_robin', 'feed_in', 'mixer'];
    if (drawType !== undefined && !validDrawTypes.includes(drawType)) {
      return res.status(400).json({ success: false, message: `Invalid draw format: ${drawType}` });
    }

    // Changing the format invalidates an existing draw, so only allow it while
    // nothing has been played. BYEs auto-advance without being played, so they
    // must not count as results.
    const drawTypeChanged = drawType !== undefined && drawType !== category.drawType;
    if (drawTypeChanged && category.draw) {
      const isRealMatch = (m) => !m.player1?.isBye && !m.player2?.isBye;
      const played =
        (category.draw.matches || []).some(m => isRealMatch(m) && (m.winner || m.score)) ||
        (category.draw.roundRobinGroups || []).some(g => (g.matches || []).some(m => isRealMatch(m) && (m.winner || m.score))) ||
        (category.draw.mixerRounds || []).some(r => (r.courts || []).some(c => c.status === 'completed'));

      if (played) {
        return res.status(400).json({
          success: false,
          message: 'Results have already been recorded for this category. Clear the results before changing the draw format.'
        });
      }

      // An unplayed draw would no longer match the new format, but discarding
      // it must be a deliberate choice — never a side effect of this call.
      if (!confirmClearDraw) {
        return res.status(409).json({
          success: false,
          code: 'DRAW_EXISTS',
          message: `${category.name} already has a ${category.draw.type.replace('_', ' ')} draw. Confirm to discard it and regenerate in the new format.`
        });
      }

      category.draw = undefined;
    }

    // Only draw settings are touched — entries, seeds and payments are left
    // exactly as they are.
    if (drawType !== undefined) category.drawType = drawType;
    if (maxEntries !== undefined) category.maxEntries = Number(maxEntries);
    if (drawSize !== undefined) category.drawSize = drawSize === null || drawSize === '' ? undefined : Number(drawSize);
    if (matchUpFormat !== undefined) {
      if (matchUpFormat && !/^SET\d+-S:\d+(\/TB\d+)?(-F:(TB\d+|\d+(\/TB\d+)?))?$/.test(matchUpFormat)) {
        return res.status(400).json({ success: false, message: `Invalid match format: ${matchUpFormat}` });
      }
      category.matchUpFormat = matchUpFormat || undefined;
    }

    await tournament.save();

    // Results already sent to World Tennis must carry the corrected format
    if (matchUpFormat !== undefined && category.draw?.finalized) enqueueCategory(tournament, category);

    res.status(200).json({
      success: true,
      message: `Settings updated for ${category.name}`,
      data: {
        categoryId: category._id,
        drawType: category.drawType,
        maxEntries: category.maxEntries,
        drawSize: category.drawSize,
        matchUpFormat: category.matchUpFormat,
        drawCleared: drawTypeChanged
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

export const toggleCategoryRegistration = async (req, res) => {
  try {
    const { tournamentId, categoryId } = req.params;
    const tournament = await Tournament.findById(tournamentId);
    if (!tournament) return res.status(404).json({ success: false, message: 'Tournament not found' });

    const category = tournament.categories.id(categoryId);
    if (!category) return res.status(404).json({ success: false, message: 'Category not found' });

    category.registrationOpen = !category.registrationOpen;
    await tournament.save();

    res.status(200).json({
      success: true,
      message: `Registration ${category.registrationOpen ? 'opened' : 'closed'} for ${category.name}`,
      data: { registrationOpen: category.registrationOpen }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
