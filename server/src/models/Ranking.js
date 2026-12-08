import mongoose from 'mongoose';

const tournamentResultSchema = new mongoose.Schema({
  tournamentName: { type: String, required: true },
  tournamentDate: { type: Date, required: true },
  points: { type: Number, required: true },
  position: { type: String },
  upsetBonus: { type: Number, default: 0 }, // +3 per seeded/ranked upset caused
  year: { type: Number, required: true },
  // Copied from the previous year's ranking (two-year window); the original
  // lives in that year's row and is the one to edit.
  carriedOver: { type: Boolean, default: false }
}, { _id: true });

const rankingSchema = new mongoose.Schema({
  playerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  },
  playerName: {
    type: String,
    required: true
  },
  playerZpin: {
    type: String
  },
  club: {
    type: String,
    default: ''
  },
  category: {
    type: String,
    required: true,
    enum: [
      'men_senior',
      'women_senior',
      'boys_10u',
      'boys_12u',
      'boys_14u',
      'boys_16u',
      'boys_18u',
      'girls_10u',
      'girls_12u',
      'girls_14u',
      'girls_16u',
      'girls_18u',
      'men_doubles',
      'women_doubles',
      'mixed_doubles',
      'madalas_overall',
      'madalas_ladies'
    ]
  },
  rank: {
    type: Number,
    required: true
  },
  previousRank: {
    type: Number
  },
  tournamentResults: [tournamentResultSchema],
  totalPoints: {
    type: Number,
    required: true,
    default: 0
  },
  rankingPeriod: {
    type: String,
    required: true
  },
  isActive: {
    type: Boolean,
    default: true
  },
  // Junior's home age group for this ranking period, set by an admin.
  primaryAgeGroup: {
    type: Boolean,
    default: false
  },
  // Tournaments starting on/after this date follow the home age group strictly;
  // earlier results in other age groups are kept.
  primaryAgeGroupFrom: {
    type: Date
  }
}, {
  timestamps: true
});

// Indexes for efficient querying
rankingSchema.index({ category: 1, rankingPeriod: 1, rank: 1 });
rankingSchema.index({ playerId: 1, category: 1 });
rankingSchema.index({ playerName: 1 });
rankingSchema.index({ isActive: 1 });
rankingSchema.index({ playerZpin: 1, category: 1, rankingPeriod: 1 });

// Compound index for common queries
rankingSchema.index({ category: 1, rankingPeriod: 1, isActive: 1 });

// Prevent duplicate active ranking records for the same player/category/period,
// which previously arose from a find-or-create race in the points-award flow
// and caused stale/incorrect ranks to surface on tournament entries.
rankingSchema.index(
  { playerId: 1, category: 1, rankingPeriod: 1 },
  { unique: true, partialFilterExpression: { isActive: true, playerId: { $type: 'objectId' } } }
);

rankingSchema.methods.calculateTotalPoints = function () {
  this.totalPoints = this.tournamentResults.reduce((sum, r) => sum + (r.points || 0) + (r.upsetBonus || 0), 0);
};

rankingSchema.statics.updateRankings = async function (category, rankingPeriod) {
  const all = await this.find({ category, rankingPeriod, isActive: true }).sort({ totalPoints: -1 });
  // ITF standard: players with equal points share the same rank;
  // the next rank skips over the tied positions (1224 ranking).
  let rank = 1;
  for (let i = 0; i < all.length; i++) {
    if (i > 0 && all[i].totalPoints !== all[i - 1].totalPoints) {
      rank = i + 1;
    }
    all[i].previousRank = all[i].rank;
    all[i].rank = rank;
    await all[i].save();
  }
  // The next year's ranking carries this year's results: keep it in step.
  if (/^\d{4}$/.test(String(rankingPeriod))) {
    const next = String(Number(rankingPeriod) + 1);
    if (await this.exists({ rankingPeriod: next, isActive: true })) {
      const { carryOverRankings } = await import('../services/rankingRollover.js');
      await carryOverRankings(Number(next), { category });
    }
  }
  return all;
};

export default mongoose.models.Ranking || mongoose.model('Ranking', rankingSchema);
