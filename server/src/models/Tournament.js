import mongoose from 'mongoose';

// Entry schema for individual player entries
const entrySchema = new mongoose.Schema({
  playerId: {
    type: String,
    required: false // Optional for new players without ZPIN
  },
  playerName: {
    type: String,
    required: true
  },
  playerZpin: {
    type: String,
    required: false // Optional for new players, will be 'PENDING'
  },
  dateOfBirth: {
    type: Date,
    required: true
  },
  age: {
    type: Number,
    required: true
  },
  ageOnDec31: {
    type: Number,
    required: true
  },
  gender: {
    type: String,
    enum: ['male', 'female'],
    required: true
  },
  clubName: {
    type: String,
    required: true
  },
  ranking: Number,
  seed: Number,
  eligibilityCheck: {
    eligible: {
      type: Boolean,
      required: true
    },
    reason: String,
    suggestedCategory: String,
    warnings: [String]
  },
  status: {
    type: String,
    enum: ['pending_payment', 'pending', 'accepted', 'rejected', 'withdrawn', 'alternate'],
    default: 'pending_payment'
  },
  // Position on the alternates list (1 = first in line). Set by cut-to-draw.
  alternateNumber: { type: Number },
  paymentStatus: {
    type: String,
    enum: ['unpaid', 'paid', 'waived'],
    default: 'unpaid'
  },
  paymentReference: String,
  entryReferenceNumber: {
    type: String,
    index: true
  },
  paymentDate: Date,
  paymentMethod: {
    type: String,
    enum: ['online', 'manual', 'waived']
  },
  rejectionReason: String,
  entryDate: {
    type: Date,
    default: Date.now
  },
  // Payer information for public registrations
  payer: {
    name: String,
    email: String,
    phone: String,
    relationship: String
  },
  // Contact info for new players (without ZPIN)
  newPlayerContact: {
    phone: String,
    email: String
  },
  // Per-entry fee (may include surcharge for non-ZPIN players)
  entryFee: { type: Number },
  // Whether player had a paid-up ZPIN at time of entry
  zpinPaidUp: { type: Boolean, default: false },
  // Whether the 50% surcharge for non-ZPIN players was waived by admin
  surchargeWaived: { type: Boolean, default: false },
  // Doubles ranking points (totalPoints from Ranking collection at time of entry)
  doublesPoints: { type: Number },
  partnerDoublesPoints: { type: Number },
  // Doubles partner information
  partnerId: { type: String },
  partnerName: { type: String },
  partnerZpin: { type: String },
  partnerClubName: { type: String },
  partnerDateOfBirth: { type: Date },
  partnerGender: { type: String, enum: ['male', 'female'] },
  partnerEntryFee: { type: Number },
  partnerZpinPaidUp: { type: Boolean },
  partnerSurchargeWaived: { type: Boolean, default: false },
  partnerNewPlayerContact: {
    phone: String,
    email: String
  }
});

// Match schema
const matchSchema = new mongoose.Schema({
  matchNumber: Number,
  round: Number,
  roundName: String,
  player1: {
    id: String,
    name: String,
    seed: Number,
    isBye: Boolean,
    // True while this main-draw slot is reserved for a qualifying-round winner
    isQualifierPlaceholder: Boolean,
    // e.g. "Q1" — set when the slot is reserved for a qualifier and kept on
    // the winner once promoted, so the main draw still shows where they came
    // from even after the placeholder is resolved.
    qualifierLabel: String,
    // Feed-in consolation slot: filled with the loser of this main-draw match
    // (of the main draw's qualifying stage when feedFromQualifying)
    feedFromMatchNumber: Number,
    feedFromQualifying: Boolean
  },
  player2: {
    id: String,
    name: String,
    seed: Number,
    isBye: Boolean,
    isQualifierPlaceholder: Boolean,
    qualifierLabel: String,
    feedFromMatchNumber: Number,
    feedFromQualifying: Boolean
  },
  winner: String,
  score: String,
  status: {
    type: String,
    enum: ['scheduled', 'in_progress', 'completed', 'walkover', 'live'],
    default: 'scheduled'
  },
  court: String,
  scheduledTime: Date,
  completedTime: Date,
  // Only set on qualifyingStage.matches entries: identifies which main-draw
  // Round 1 match/slot this qualifying match's winner should be promoted into.
  advancesToMatchNumber: Number,
  advancesToSlot: {
    type: String,
    enum: ['player1', 'player2']
  }
});

// Round robin group schema
const roundRobinGroupSchema = new mongoose.Schema({
  groupName: String,
  players: [{
    id: String,
    name: String,
    seed: Number
  }],
  matches: [matchSchema],
  standings: [{
    playerId: String,
    playerName: String,
    played: Number,
    won: Number,
    lost: Number,
    setsWon: Number,
    setsLost: Number,
    gamesWon: Number,
    gamesLost: Number,
    points: Number
  }]
});

// Mixer court schema (for madalas social doubles)
const mixerCourtSchema = new mongoose.Schema({
  courtNumber: Number,
  pair1A: { playerId: String, playerName: String },
  pair1B: { playerId: String, playerName: String },
  pair2A: { playerId: String, playerName: String },
  pair2B: { playerId: String, playerName: String },
  pair1GamesWon: { type: Number, min: 0, max: 4, default: null },
  pair2GamesWon: { type: Number, min: 0, max: 4, default: null },
  status: { type: String, enum: ['scheduled', 'completed'], default: 'scheduled' }
});

const mixerRoundSchema = new mongoose.Schema({
  roundNumber: Number,
  courts: [mixerCourtSchema]
});

const mixerStandingSchema = new mongoose.Schema({
  playerId: String,
  playerName: String,
  gender: { type: String, enum: ['male', 'female'] },
  rating: { type: String, enum: ['A', 'B'] },
  roundsPlayed: { type: Number, default: 0 },
  totalGamesWon: { type: Number, default: 0 },
  totalGamesLost: { type: Number, default: 0 }
});

// Draw schema
const drawSchema = new mongoose.Schema({
  type: {
    type: String,
    enum: ['single_elimination', 'round_robin', 'feed_in', 'mixer'],
    required: true
  },
  // 'auto' = generated from accepted entries via drawGenerator.ts
  // 'manual' = admin-entered from an offline draw; walk-ins allowed
  mode: {
    type: String,
    enum: ['auto', 'manual'],
    default: 'auto'
  },
  matches: [matchSchema],
  roundRobinGroups: [roundRobinGroupSchema],
  bracketSize: Number,
  numberOfRounds: Number,
  generatedAt: {
    type: Date,
    default: Date.now
  },
  finalized: {
    type: Boolean,
    default: false
  },
  finalizedAt: Date,
  standings: {
    type: mongoose.Schema.Types.Mixed
  },
  mixerRounds: [mixerRoundSchema],
  mixerStandings: [mixerStandingSchema],
  // Knockout stage for round-robin categories with 2+ groups
  knockoutStage: {
    matches: [matchSchema],
    numberOfRounds: Number,
    generatedAt: Date,
    status: {
      type: String,
      enum: ['pending', 'in_progress', 'completed'],
      default: 'pending'
    }
  },
  // Qualifying round for single-elimination categories where accepted entries
  // exceed the main draw's bracket size — winners feed into main-draw Round 1
  // slots flagged isQualifierPlaceholder (see matchSchema.advancesToMatchNumber/advancesToSlot).
  qualifyingStage: {
    // Heading shown above these matches (defaults to "Qualifying")
    label: String,
    matches: [matchSchema],
    numberOfRounds: { type: Number, default: 1 },
    generatedAt: Date,
    status: {
      type: String,
      enum: ['pending', 'in_progress', 'completed'],
      default: 'pending'
    }
  }
});

// Tournament category schema
const categorySchema = new mongoose.Schema({
  categoryCode: {
    type: String,
    required: true
  },
  name: {
    type: String,
    required: true
  },
  type: {
    type: String,
    enum: ['junior', 'senior', 'madalas'],
    required: true
  },
  gender: {
    type: String,
    enum: ['boys', 'girls', 'mens', 'womens', 'mixed'],
    required: true
  },
  // Free-form label (e.g. 'U10', 'U20', 'Open', '35+'). Not an enum because
  // admins can define custom age-limit categories (e.g. U20) at tournament
  // creation/edit time — see TournamentCreate.tsx custom category form.
  ageGroup: {
    type: String
  },
  minAge: Number,
  maxAge: Number,
  ageCalculationDate: {
    type: Date,
    required: function() {
      return this.type === 'junior';
    }
  },
  drawType: {
    type: String,
    enum: ['single_elimination', 'round_robin', 'feed_in', 'mixer'],
    required: true
  },
  maxEntries: {
    type: Number,
    default: 32
  },
  // drawSize is the actual bracket size (power of 2). When omitted it equals
  // maxEntries. maxEntries may be larger than drawSize to allow a waitlist/
  // alternates pool above the draw size.
  drawSize: {
    type: Number
  },
  entries: [entrySchema],
  draw: drawSchema,
  // Set on a feed-in consolation category: the main-draw category whose losers
  // are fed into it (see utils/feedInConsolation.js). Awards no ranking points.
  consolationOf: {
    type: mongoose.Schema.Types.ObjectId
  },
  // Kind of linked draw: feed-in consolation, or a 3rd/4th place playoff
  // between the main draw's semi-final losers
  consolationType: {
    type: String,
    enum: ['feed_in', 'third_place']
  },
  // Per-category entry fee (overrides tournament-level entryFee if set)
  entryFee: { type: Number },
  // Category format: singles, doubles, or mixed doubles
  format: {
    type: String,
    enum: ['singles', 'doubles', 'mixed_doubles'],
    default: 'singles'
  },
  // TODS match format code sent to WTN, e.g. 'SET3-S:6/TB7' (best of 3) or
  // 'SET3-S:4/TB7-F:TB10' (short sets, match tiebreak). Empty = derive from
  // category type (see services/wtn/mapping.js defaultMatchUpFormat).
  matchUpFormat: { type: String, trim: true },
  specialRules: [String],
  entryCount: {
    type: Number,
    default: 0
  },
  // Allow registration for this category even when the tournament is in_progress
  registrationOpen: {
    type: Boolean,
    default: false
  },
  mixerRatings: [{
    playerId: String,
    playerName: String,
    gender: String,
    rating: { type: String, enum: ['A', 'B'] }
  }]
});

// Order of Play schemas
const orderOfPlayEntrySchema = new mongoose.Schema({
  categoryId: { type: String, required: true },
  matchId: { type: String, required: true },
  notBefore: { type: String, default: '' } // e.g. "Not before 2:00 PM"
}, { _id: false });

const orderOfPlaySlotSchema = new mongoose.Schema({
  day: { type: Date, required: true },
  court: { type: String, required: true },
  matches: [orderOfPlayEntrySchema]
}, { _id: false });

// Budget line schema for pre-tournament budget planning
const budgetLineSchema = new mongoose.Schema({
  category: {
    type: String,
    required: true
  },
  type: {
    type: String,
    enum: ['income', 'expense'],
    required: true
  },
  description: {
    type: String,
    required: true
  },
  budgetedAmount: {
    type: Number,
    required: true
  },
  notes: String
});

// Expense record schema for tracking actual expenses
const expenseRecordSchema = new mongoose.Schema({
  category: {
    type: String,
    enum: ['venue', 'balls', 'trophies', 'umpires', 'transport', 'meals', 'accommodation', 'printing', 'medical', 'equipment', 'marketing', 'administration', 'other_expense'],
    required: true
  },
  description: {
    type: String,
    required: true
  },
  amount: {
    type: Number,
    required: true
  },
  date: {
    type: Date,
    default: Date.now
  },
  paidTo: String,
  paymentMethod: {
    type: String,
    enum: ['cash', 'bank_transfer', 'mobile_money', 'cheque', 'other']
  },
  receiptReference: String,
  recordedBy: String,
  notes: String
});

// Manual income record schema for non-entry-fee income
const manualIncomeSchema = new mongoose.Schema({
  category: {
    type: String,
    enum: ['entry_fees', 'sponsorship', 'food_sales', 'merchandise', 'other_income'],
    required: true
  },
  description: {
    type: String,
    required: true
  },
  amount: {
    type: Number,
    required: true
  },
  date: {
    type: Date,
    default: Date.now
  },
  receivedFrom: String,
  paymentMethod: {
    type: String,
    enum: ['cash', 'bank_transfer', 'mobile_money', 'cheque', 'other']
  },
  receiptReference: String,
  recordedBy: String,
  notes: String
});

const tournamentSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true
  },
  description: {
    type: String,
    required: true
  },
  startDate: {
    type: Date,
    required: true
  },
  endDate: {
    type: Date,
    required: true
  },
  venue: {
    type: String,
    required: true
  },
  city: {
    type: String,
    required: true
  },
  province: {
    type: String,
    required: true
  },
  entryDeadline: {
    type: Date,
    required: true
  },
  entryFee: {
    type: Number,
    default: 0
  },
  grade: {
    type: String,
    enum: ['A', 'B', 'C', 'D', 'E', 'F'],
    default: 'B'
  },
  rankingTournament: {
    type: Boolean,
    default: false
  },
  courts: { type: [String], default: [] },
  umpirePool: [{
    userId: String,
    name: String
  }],
  categories: [categorySchema],
  status: {
    type: String,
    enum: ['upcoming', 'entries_open', 'entries_closed', 'in_progress', 'completed'],
    default: 'upcoming'
  },
  organizer: {
    type: String,
    required: true
  },
  // Technical team, printed on exported draws
  tournamentDirector: { type: String, trim: true },
  tournamentReferee: { type: String, trim: true },
  // Logos of co-organisers / sponsors, printed in the header of exported draws
  partnerLogos: [{
    name: { type: String, trim: true },
    url: { type: String, required: true },
    role: { type: String, enum: ['organiser', 'sponsor'], default: 'sponsor' }
  }],
  contactEmail: {
    type: String,
    required: true
  },
  contactPhone: {
    type: String,
    required: true
  },
  maxParticipants: Number,
  rules: String,
  prizes: String,
  // Registration settings
  tournamentLevel: {
    type: String,
    enum: ['club', 'regional', 'national', 'international'],
    default: 'regional'
  },
  // Court conditions, sent to WTN with each match
  surfaceCategory: {
    type: String,
    enum: ['HARD', 'CLAY', 'GRASS', 'ARTIFICIAL'],
    default: 'HARD'
  },
  indoorOutdoor: {
    type: String,
    enum: ['INDOOR', 'OUTDOOR'],
    default: 'OUTDOOR'
  },
  // World Tennis's id for this tournament, set the first time it is synced
  wtnTournamentId: String,
  allowPublicRegistration: {
    type: Boolean,
    default: true
  },
  allowMultipleCategories: {
    type: Boolean,
    default: false
  },
  requirePaymentUpfront: {
    type: Boolean,
    default: false
  },
  // Order of Play
  orderOfPlay: [orderOfPlaySlotSchema],
  // Finance module
  budget: [budgetLineSchema],
  expenses: [expenseRecordSchema],
  manualIncome: [manualIncomeSchema]
}, {
  timestamps: true
});

export default mongoose.model('Tournament', tournamentSchema);
