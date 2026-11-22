export type DrawType = 'single_elimination' | 'round_robin' | 'feed_in' | 'mixer'

// Labels shown wherever an admin picks a draw format. Formats are per
// category, so a small category can run a round robin while a larger one
// runs a knockout.
export const DRAW_TYPE_LABELS: Record<DrawType, string> = {
  single_elimination: 'Single Elimination (Knockout)',
  round_robin: 'Round Robin (Everyone plays everyone)',
  feed_in: 'Feed-in (Compass Draw)',
  mixer: 'Mixer (Social Doubles with A/B Pairs)'
}
// A main draw with a linked feed-in consolation category (server:
// utils/feedInConsolation.js) is stored as single elimination, but is shown as
// feed-in so officials recognise the format.
export function hasLinkedConsolation(category: any, categories?: any[]): boolean {
  return !!category?._id && !!categories?.some(c => c?.consolationOf && String(c.consolationOf) === String(category._id))
}

export function drawFormatLabel(category: any, categories?: any[]): string {
  if (category?.consolationOf) return category.consolationType === 'third_place' ? '3rd place playoff' : 'Feed-in consolation'
  if (hasLinkedConsolation(category, categories)) return 'Feed-in (with consolation)'
  return (category?.draw?.type || category?.drawType || '').replace('_', ' ')
}

export type CategoryType = 'junior' | 'senior' | 'madalas'
export type Gender = 'boys' | 'girls' | 'mens' | 'womens' | 'mixed'
export type AgeGroup = 'U10' | 'U12' | 'U14' | 'U16' | 'U18' | 'Open' | '35+' | '45+' | '55+' | '65+'

export interface TournamentCategory {
  id: string
  name: string
  categoryCode?: string
  type: CategoryType
  gender: Gender
  ageGroup?: AgeGroup
  minAge?: number
  maxAge?: number
  ageCalculationDate?: string
  drawType: DrawType
  entryFee?: number
  format?: 'singles' | 'doubles' | 'mixed_doubles'
  /** TODS match format sent to World Tennis; empty = worked out from the scores */
  matchUpFormat?: string
  maxEntries: number
  drawSize?: number
  entries: TournamentEntry[]
  draw?: Draw
  specialRules?: string[] // e.g., "Outside top 20 in rankings"
  mixerRatings?: MixerRating[]
}

export interface TournamentEntry {
  id: string
  playerId: string
  playerName: string
  playerZpin: string
  dateOfBirth: string
  age: number
  gender: 'male' | 'female'
  clubName: string
  ranking?: number
  seed?: number
  status: 'pending_payment' | 'pending' | 'accepted' | 'rejected' | 'withdrawn' | 'alternate'
  alternateNumber?: number
  paymentStatus?: 'unpaid' | 'paid' | 'waived'
  paymentReference?: string
  paymentDate?: string
  paymentMethod?: 'online' | 'manual' | 'waived'
  payer?: {
    name: string
    email: string
    phone: string
    relationship?: string
  }
  rejectionReason?: string
  entryDate: string
  entryFee?: number
  zpinPaidUp?: boolean
  surchargeWaived?: boolean
  // Doubles partner fields
  partnerId?: string
  partnerName?: string
  partnerZpin?: string
  partnerClubName?: string
  partnerEntryFee?: number
  partnerZpinPaidUp?: boolean
  partnerSurchargeWaived?: boolean
}

export interface Match {
  id: string
  matchNumber: number
  round: number
  roundName: string // "Round 1", "Quarter Finals", etc.
  player1?: MatchPlayer
  player2?: MatchPlayer
  winner?: string // player ID
  score?: string
  status: 'scheduled' | 'in_progress' | 'completed' | 'walkover' | 'live'
  court?: string
  scheduledTime?: string
  completedTime?: string
  // Only set on qualifyingStage matches: which main-draw Round 1 match/slot
  // this qualifying match's winner should be promoted into.
  advancesToMatchNumber?: number
  advancesToSlot?: 'player1' | 'player2'
}

export interface MatchPlayer {
  id: string
  name: string
  seed?: number
  isBye?: boolean
  // True while this main-draw slot is reserved for a qualifying-round winner
  isQualifierPlaceholder?: boolean
  // e.g. "Q1" — persists on the winner once promoted, so the main draw still
  // shows which qualifying slot they came through.
  qualifierLabel?: string
}

export interface Draw {
  type: DrawType
  matches: Match[]
  roundRobinGroups?: RoundRobinGroup[]
  bracketSize?: number // 4, 8, 16, 32, 64, 128
  numberOfRounds?: number
  generatedAt: string
  finalized?: boolean
  finalizedAt?: string
  standings?: {
    champion?: { id: string; name: string }
    runnerUp?: { id: string; name: string }
    semiFinalists?: Array<{ id: string; name: string }>
    overallWinner?: { id: string; name: string; gamesWon: number }
    ladiesWinner?: { id: string; name: string; gamesWon: number }
  }
  mixerRounds?: MixerRound[]
  mixerStandings?: MixerStanding[]
  qualifyingStage?: {
    label?: string
    matches: Match[]
    numberOfRounds?: number
    generatedAt?: string
    status?: 'pending' | 'in_progress' | 'completed'
  }
}

export interface RoundRobinGroup {
  groupName: string // "Group A", "Group B", etc.
  players: MatchPlayer[]
  matches: Match[]
  standings?: RoundRobinStanding[]
}

export interface MixerCourt {
  courtNumber: number
  pair1A: { playerId: string; playerName: string }
  pair1B: { playerId: string; playerName: string }
  pair2A: { playerId: string; playerName: string }
  pair2B: { playerId: string; playerName: string }
  pair1GamesWon: number | null
  pair2GamesWon: number | null
  status: 'scheduled' | 'completed'
}

export interface MixerRound {
  roundNumber: number
  courts: MixerCourt[]
}

export interface MixerStanding {
  playerId: string
  playerName: string
  gender: 'male' | 'female'
  rating: 'A' | 'B'
  roundsPlayed: number
  totalGamesWon: number
  totalGamesLost: number
}

export interface MixerRating {
  playerId: string
  playerName: string
  gender: string
  rating: 'A' | 'B'
}

export interface RoundRobinStanding {
  playerId: string
  playerName: string
  played: number
  won: number
  lost: number
  setsWon: number
  setsLost: number
  gamesWon: number
  gamesLost: number
  points: number
}

export interface Tournament {
  id: string
  name: string
  description: string
  startDate: string
  endDate: string
  venue: string
  city: string
  province: string
  entryDeadline: string
  entryFee: number
  categories: TournamentCategory[]
  status: 'upcoming' | 'entries_open' | 'entries_closed' | 'in_progress' | 'completed'
  organizer: string
  contactEmail: string
  contactPhone: string
  maxParticipants?: number
  rules?: string
  prizes?: string
  tournamentLevel?: 'club' | 'regional' | 'national' | 'international'
  allowPublicRegistration?: boolean
  allowMultipleCategories?: boolean
  requirePaymentUpfront?: boolean
  courts?: string[]
  createdAt: string
  updatedAt: string
}

// Helper function to calculate age from date of birth
export function calculateAge(dateOfBirth: string): number {
  const today = new Date()
  const birthDate = new Date(dateOfBirth)
  let age = today.getFullYear() - birthDate.getFullYear()
  const monthDiff = today.getMonth() - birthDate.getMonth()

  if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < birthDate.getDate())) {
    age--
  }

  return age
}

/**
 * Calculate tennis age for a tournament year.
 * Tennis age = tournamentYear - birthYear (age on Dec 31 of that year).
 * No birthday-occurrence adjustment — always simple year subtraction.
 */
export function calculateTennisAge(dateOfBirth: string, tournamentYear: number): number {
  const birthYear = new Date(dateOfBirth).getFullYear()
  return tournamentYear - birthYear
}

// Eligibility validation functions
export function validateJuniorEligibility(
  age: number,
  ageGroup: AgeGroup
): { eligible: boolean; reason?: string } {
  const maxAges: Record<AgeGroup, number> = {
    'U10': 10,
    'U12': 12,
    'U14': 14,
    'U16': 16,
    'U18': 18,
    'Open': 999,
    '35+': 999,
    '45+': 999,
    '55+': 999,
    '65+': 999
  }

  const maxAge = maxAges[ageGroup]

  if (age > maxAge) {
    return {
      eligible: false,
      reason: `Player is ${age} years old, maximum age for ${ageGroup} is ${maxAge}`
    }
  }

  return { eligible: true }
}

export function validateSeniorEligibility(
  age: number
): { eligible: boolean; reason?: string } {
  if (age < 14) {
    return {
      eligible: false,
      reason: 'Player must be at least 14 years old for senior categories'
    }
  }

  return { eligible: true }
}

export function validateMadalasEligibility(
  age: number,
  gender: 'male' | 'female',
  ranking?: number
): { eligible: boolean; reason?: string } {
  // For women: 16+ years
  if (gender === 'female') {
    if (age < 16) {
      return {
        eligible: false,
        reason: 'Female player must be at least 16 years old for Madalas'
      }
    }
    return { eligible: true }
  }

  // For men: 35+ years AND outside top 20
  if (gender === 'male') {
    if (age < 35) {
      return {
        eligible: false,
        reason: 'Male player must be at least 35 years old for Madalas'
      }
    }

    if (ranking !== undefined && ranking <= 20) {
      return {
        eligible: false,
        reason: 'Male player must be outside top 20 in rankings for Madalas'
      }
    }

    return { eligible: true }
  }

  return { eligible: false, reason: 'Invalid gender' }
}

// Draw size calculation
export function getNextPowerOfTwo(entries: number): number {
  const sizes = [4, 8, 16, 32, 64, 128]
  return sizes.find(size => size >= entries) || 128
}

// Round names for single elimination
export function getRoundName(round: number, totalRounds: number): string {
  const roundsFromEnd = totalRounds - round

  switch (roundsFromEnd) {
    case 0:
      return 'Final'
    case 1:
      return 'Semi Finals'
    case 2:
      return 'Quarter Finals'
    case 3:
      return 'Round of 16'
    case 4:
      return 'Round of 32'
    case 5:
      return 'Round of 64'
    case 6:
      return 'Round of 128'
    default:
      return `Round ${round}`
  }
}
