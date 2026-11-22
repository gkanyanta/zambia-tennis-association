import { useState, useMemo } from 'react'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Grid3x3, RefreshCw, Eye, AlertCircle, FileDown, Trophy } from 'lucide-react'
import { DrawBracket } from '@/components/DrawBracket'
import { MixerRatingAssignment } from '@/components/MixerRatingAssignment'
import { MixerDrawView } from '@/components/MixerDrawView'
import { MatchResultDialog } from '@/components/MatchResultDialog'
import {
  generateSingleEliminationDraw,
  generateRoundRobinDraw,
  generateFeedInDraw,
  generateMixerDraw,
  maxItfSeeds
} from '@/utils/drawGenerator'
import { tournamentService } from '@/services/tournamentService'
import { withPartnerNames } from '@/utils/doublesNames'
import type { TournamentCategory, Draw, Match, MixerRating, DrawType } from '@/types/tournament'
import { DRAW_TYPE_LABELS, drawFormatLabel, hasLinkedConsolation, getNextPowerOfTwo } from '@/types/tournament'

// TODS match format codes (World Tennis). '' = work it out from the scores.
const MATCH_FORMATS = [
  { code: '', label: 'Automatic (from scores)' },
  { code: 'SET3-S:6/TB7', label: 'Best of 3 sets' },
  { code: 'SET3-S:6/TB7-F:TB10', label: '2 sets + match tiebreak' },
  { code: 'SET3-S:4/TB7', label: 'Best of 3 short sets (to 4)' },
  { code: 'SET3-S:4/TB7-F:TB10', label: '2 short sets + match tiebreak' },
  { code: 'SET1-S:8/TB7', label: 'One 8-game pro set' },
  { code: 'SET1-S:6/TB7', label: 'One set' },
]

interface DrawGenerationProps {
  category: TournamentCategory
  tournamentId?: string
  categoryId?: string
  onGenerateDraw: (draw: Draw) => Promise<void>
  // All categories of the tournament — used to spot a linked feed-in consolation draw
  categories?: any[]
  onUpdateMatch?: (matchId: string, result: { winner: string; score: string; status?: string }) => Promise<void>
  onRefresh?: () => Promise<void>
}

export function DrawGeneration({ category, categories, tournamentId, categoryId, onGenerateDraw, onUpdateMatch, onRefresh }: DrawGenerationProps) {
  const [previewDraw, setPreviewDraw] = useState<Draw | null>(null)
  const [loading, setLoading] = useState(false)
  const [showPreview, setShowPreview] = useState(false)
  const [selectedMatch, setSelectedMatch] = useState<Match | null>(null)
  const [showMatchDialog, setShowMatchDialog] = useState(false)
  const [changingFormat, setChangingFormat] = useState(false)
  // Round-robin group size: '' means auto (one group for a small category,
  // groups of 5 once it gets large)
  const [rrGroupSize, setRrGroupSize] = useState<number | ''>('')

  const acceptedEntries = category.entries.filter(e => e.status === 'accepted')
  const seededEntries = acceptedEntries.filter(e => e.seed).length
  const canGenerateDraw = acceptedEntries.length >= 4
  // Seeds the ITF table can place for this draw size; higher seeds are drawn as unseeded
  const itfSeedLimit = maxItfSeeds(getNextPowerOfTwo(Math.max(2, acceptedEntries.length)))
  const seedNumbers = acceptedEntries.map(e => e.seed).filter((s): s is number => !!s)
  const seedsOverLimit = seedNumbers.filter(s => s > itfSeedLimit).length
  const duplicateSeeds = [...new Set(seedNumbers.filter((s, i) => seedNumbers.indexOf(s) !== i))]

  // Check if any matches have results — prevent accidental regeneration.
  // BYE auto-advances set `winner` without a real match being played, so they
  // must not count towards this — otherwise any draw with a BYE in round 1
  // becomes permanently un-regenerable.
  const hasPlayedMatches = (() => {
    if (!category.draw) return false
    const drawMatches = (category.draw as any).matches || []
    const rrGroups = (category.draw as any).roundRobinGroups || []
    const mixerRounds = (category.draw as any).mixerRounds || []
    const isRealMatch = (m: any) => !m.player1?.isBye && !m.player2?.isBye
    const hasDrawResults = drawMatches.some((m: any) => isRealMatch(m) && (m.winner || m.score))
    const hasRRResults = rrGroups.some((g: any) => (g.matches || []).some((m: any) => isRealMatch(m) && (m.winner || m.score)))
    const hasMixerResults = mixerRounds.some((r: any) => (r.courts || []).some((c: any) => c.status === 'completed'))
    return hasDrawResults || hasRRResults || hasMixerResults
  })()

  const mixerRatings = (category as any).mixerRatings as MixerRating[] | undefined
  const hasMixerRatings = mixerRatings && mixerRatings.length > 0
  const isMixer = category.drawType === 'mixer'
  // The format can be switched from here while nothing has been played
  // A feed-in pair (main draw + linked consolation) is built together, so its
  // format can't be switched and it can't be regenerated from here
  const isFeedInPair = !!(category as any).consolationOf || hasLinkedConsolation(category, categories)
  const canEditFormat = !!tournamentId && !!categoryId && !hasPlayedMatches && !isFeedInPair
  // Up to 6 players everyone plays everyone; beyond that the draw splits into
  // groups of 5 so the number of matches stays manageable (a knockout stage
  // can then be generated from the group winners).
  const effectiveRrGroupSize = rrGroupSize === ''
    ? (acceptedEntries.length <= 6 ? acceptedEntries.length : 5)
    : rrGroupSize
  const canGenerateMixer = isMixer && hasMixerRatings

  const handleSaveMixerRatings = async (ratings: MixerRating[]) => {
    if (!tournamentId || !categoryId) return
    await tournamentService.updateMixerRatings(tournamentId, categoryId, ratings)
    if (onRefresh) await onRefresh()
  }

  const handleMixerCourtResult = async (roundNumber: number, courtNumber: number, pair1GamesWon: number, pair2GamesWon: number) => {
    if (!tournamentId || !categoryId) return
    await tournamentService.updateMixerCourtResult(tournamentId, categoryId, roundNumber, courtNumber, { pair1GamesWon, pair2GamesWon })
    if (onRefresh) await onRefresh()
  }

  const [savingMatchFormat, setSavingMatchFormat] = useState(false)
  const handleChangeMatchFormat = async (code: string) => {
    if (!tournamentId || !categoryId) return
    setSavingMatchFormat(true)
    try {
      await tournamentService.updateCategorySettings(tournamentId, categoryId, { matchUpFormat: code })
      if (onRefresh) await onRefresh()
    } catch (error: any) {
      alert(error.message || 'Failed to save the match format')
    } finally {
      setSavingMatchFormat(false)
    }
  }

  // Draw format is per category, so it can be switched here once the entry
  // count is known (e.g. round robin for a small category).
  const handleChangeDrawType = async (newType: DrawType) => {
    if (!tournamentId || !categoryId || newType === category.drawType) return

    const hasDraw = !!category.draw
    if (hasDraw && !confirm(
      `Change the draw format to ${DRAW_TYPE_LABELS[newType]}? The current draw for ${category.name} will be discarded and must be regenerated. Entries, seeds and payments are not affected.`
    )) return

    setChangingFormat(true)
    try {
      await tournamentService.updateCategorySettings(tournamentId, categoryId, {
        drawType: newType,
        confirmClearDraw: hasDraw
      })
      setPreviewDraw(null)
      setShowPreview(false)
      if (onRefresh) await onRefresh()
    } catch (error: any) {
      alert(error.message || 'Failed to change the draw format')
    } finally {
      setChangingFormat(false)
    }
  }

  const handleGeneratePreview = () => {
    let draw: Draw

    switch (category.drawType) {
      case 'single_elimination':
        draw = generateSingleEliminationDraw(acceptedEntries)
        break
      case 'round_robin':
        draw = generateRoundRobinDraw(acceptedEntries, effectiveRrGroupSize)
        break
      case 'feed_in':
        draw = generateFeedInDraw(acceptedEntries)
        break
      case 'mixer':
        if (!mixerRatings) return
        draw = generateMixerDraw(acceptedEntries, mixerRatings)
        break
      default:
        return
    }

    setPreviewDraw(draw)
    setShowPreview(true)
  }

  const handleSaveDraw = async () => {
    if (!previewDraw) return

    setLoading(true)
    try {
      await onGenerateDraw(previewDraw)
      setShowPreview(false)
    } catch (error) {
      console.error('Error saving draw:', error)
    } finally {
      setLoading(false)
    }
  }

  const handleRegenerateDraw = async () => {
    const confirmed = confirm(
      'Are you sure you want to regenerate the draw? This will replace the existing draw and all match results will be lost.'
    )

    if (!confirmed) return

    handleGeneratePreview()
  }

  const [generatingKnockout, setGeneratingKnockout] = useState(false)

  // Check if knockout can be generated (RR with 2+ groups, all group matches done, no knockout yet)
  const rrGroups = (category.draw as any)?.roundRobinGroups || []
  const canGenerateKnockout = category.draw?.type === 'round_robin' &&
    rrGroups.length >= 2 &&
    !(category.draw as any)?.knockoutStage?.matches?.length &&
    rrGroups.every((g: any) => (g.matches || []).every((m: any) => m.status === 'completed' || m.status === 'walkover'))

  const handleGenerateKnockout = async () => {
    if (!tournamentId || !categoryId) return
    const confirmed = confirm('Generate knockout stage (semi-finals + final) from group winners and runners-up?')
    if (!confirmed) return

    setGeneratingKnockout(true)
    try {
      await tournamentService.generateKnockoutStage(tournamentId, categoryId)
      if (onRefresh) await onRefresh()
    } catch (error: any) {
      alert(error.message || 'Failed to generate knockout stage')
    } finally {
      setGeneratingKnockout(false)
    }
  }

  // For doubles categories, show each team as "Player / Partner"
  const enrichedDraw = useMemo(
    () => withPartnerNames(category.draw, category.format, category.entries),
    [category.draw, category.format, category.entries]
  )

  const handleMatchResultSubmit = async (result: { winner: string; score: string; status?: string }) => {
    if (!selectedMatch || !onUpdateMatch) return

    try {
      const matchId = (selectedMatch as any)._id || selectedMatch.id
      await onUpdateMatch(matchId, result)
    } catch (error) {
      console.error('Error submitting match result:', error)
      throw error
    }
  }

  if (category.draw && !showPreview) {
    // Mixer draw has its own view
    if (category.draw.type === 'mixer') {
      return (
        <div className="space-y-6">
          <Card>
            <CardHeader>
              <div className="flex justify-between items-center">
                <div>
                  <CardTitle>Mixer Draw Generated</CardTitle>
                  <p className="text-sm text-muted-foreground mt-1">
                    Generated on {new Date(category.draw.generatedAt).toLocaleString()}
                    {' '}&bull; {category.draw.mixerRounds?.length || 0} rounds
                  </p>
                </div>
                <Button variant="outline" onClick={handleRegenerateDraw} disabled={hasPlayedMatches} title={hasPlayedMatches ? 'Cannot regenerate — matches have been played' : ''}>
                  <RefreshCw className="h-4 w-4 mr-2" />
                  Regenerate Draw
                </Button>
              </div>
            </CardHeader>
          </Card>
          <MixerDrawView
            rounds={(category.draw as any).mixerRounds || []}
            standings={(category.draw as any).mixerStandings || []}
            finalized={category.draw.finalized}
            finalStandings={category.draw.standings as any}
            onCourtResult={handleMixerCourtResult}
          />
        </div>
      )
    }

    return (
      <div className="space-y-6">
        <Card>
          <CardHeader>
            <div className="flex justify-between items-center">
              <div>
                <CardTitle>Draw Generated</CardTitle>
                <p className="text-sm text-muted-foreground mt-1">
                  Generated on {new Date(category.draw.generatedAt).toLocaleString()}
                </p>
              </div>
              <div className="flex gap-2">
                {tournamentId && categoryId && (
                  <Button
                    variant="outline"
                    onClick={() => {
                      const apiUrl = import.meta.env.VITE_API_URL || ''
                      window.open(`${apiUrl}/api/tournaments/${tournamentId}/categories/${categoryId}/draw/pdf`, '_blank')
                    }}
                  >
                    <FileDown className="h-4 w-4 mr-2" />
                    Export PDF
                  </Button>
                )}
                {canEditFormat && (
                  <select
                    value={category.drawType}
                    disabled={changingFormat}
                    onChange={(e) => handleChangeDrawType(e.target.value as DrawType)}
                    title="Change the draw format for this category"
                    className="h-10 rounded-md border border-input bg-background px-3 py-2 text-sm disabled:opacity-50"
                  >
                    {(Object.keys(DRAW_TYPE_LABELS) as DrawType[])
                      .filter(t => t !== 'mixer' || category.type === 'madalas' || category.drawType === 'mixer')
                      .map(t => (
                        <option key={t} value={t}>{DRAW_TYPE_LABELS[t]}</option>
                      ))}
                  </select>
                )}
                {!isFeedInPair && (
                <Button variant="outline" onClick={handleRegenerateDraw} disabled={hasPlayedMatches} title={hasPlayedMatches ? 'Cannot regenerate — matches have been played' : ''}>
                  <RefreshCw className="h-4 w-4 mr-2" />
                  Regenerate Draw
                </Button>
                )}
                {category.draw?.type === 'round_robin' && rrGroups.length >= 2 && (
                  <Button
                    onClick={handleGenerateKnockout}
                    disabled={!canGenerateKnockout || generatingKnockout}
                    title={!canGenerateKnockout ? ((category.draw as any)?.knockoutStage?.matches?.length ? 'Knockout already generated' : 'Complete all group matches first') : 'Generate semi-finals + final from group results'}
                  >
                    <Trophy className="h-4 w-4 mr-2" />
                    {generatingKnockout ? 'Generating...' : ((category.draw as any)?.knockoutStage?.matches?.length ? 'Knockout Generated' : 'Generate Knockout')}
                  </Button>
                )}
              </div>
            </div>
          </CardHeader>
          <CardContent>
            <div className="mb-4 flex gap-4 text-sm">
              <div>
                <span className="text-muted-foreground">Draw Type:</span>
                <Badge variant="outline" className="ml-2">
                  {drawFormatLabel(category, categories)}
                </Badge>
              </div>
              {category.draw.bracketSize && (
                <div>
                  <span className="text-muted-foreground">Bracket Size:</span>
                  <Badge variant="outline" className="ml-2">
                    {category.draw.bracketSize} players
                  </Badge>
                </div>
              )}
              <div>
                <span className="text-muted-foreground">Total Matches:</span>
                <Badge variant="outline" className="ml-2">
                  {category.draw.matches.length}
                </Badge>
              </div>
            </div>
            <DrawBracket draw={enrichedDraw || category.draw} onMatchClick={(match) => {
              if (onUpdateMatch && match.player1 && match.player2 && !match.player1.isBye && !match.player2.isBye) {
                setSelectedMatch(match)
                setShowMatchDialog(true)
              }
            }} />
          </CardContent>
        </Card>

        <MatchResultDialog
          match={selectedMatch}
          open={showMatchDialog}
          onOpenChange={setShowMatchDialog}
          onSubmit={handleMatchResultSubmit}
        />
      </div>
    )
  }

  if (showPreview && previewDraw) {
    return (
      <div className="space-y-6">
        <Card className="border-primary">
          <CardHeader>
            <div className="flex justify-between items-center">
              <CardTitle>{previewDraw.type === 'mixer' ? 'Mixer Draw Preview' : 'Draw Preview'}</CardTitle>
              <div className="flex gap-2">
                <Button variant="outline" onClick={() => setShowPreview(false)}>
                  Cancel
                </Button>
                <Button onClick={handleSaveDraw} disabled={loading}>
                  {loading ? 'Saving...' : 'Save Draw'}
                </Button>
              </div>
            </div>
          </CardHeader>
          <CardContent>
            <Alert className="mb-4">
              <AlertCircle className="h-4 w-4" />
              <AlertDescription>
                Review the draw carefully before saving. Once saved, the draw will be published to players.
              </AlertDescription>
            </Alert>
            {previewDraw.type === 'mixer' ? (
              <MixerDrawView
                rounds={previewDraw.mixerRounds || []}
                standings={previewDraw.mixerStandings || []}
              />
            ) : (
              <DrawBracket draw={withPartnerNames(previewDraw, category.format, category.entries)} />
            )}
          </CardContent>
        </Card>
      </div>
    )
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>Draw Generation</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <div className="text-center p-4 border rounded-lg">
              <div className="text-2xl font-bold">{acceptedEntries.length}</div>
              <div className="text-sm text-muted-foreground">Accepted Entries</div>
            </div>
            <div className="text-center p-4 border rounded-lg">
              <div className="text-2xl font-bold">{seededEntries}</div>
              <div className="text-sm text-muted-foreground">Seeded Players</div>
            </div>
            <div className="text-center p-4 border rounded-lg">
              {canEditFormat ? (
                <>
                  <select
                    value={category.drawType}
                    disabled={changingFormat}
                    onChange={(e) => handleChangeDrawType(e.target.value as DrawType)}
                    className="w-full rounded-md border border-input bg-background px-2 py-1 text-sm font-medium disabled:opacity-50"
                  >
                    {(Object.keys(DRAW_TYPE_LABELS) as DrawType[])
                      .filter(t => t !== 'mixer' || category.type === 'madalas' || category.drawType === 'mixer')
                      .map(t => (
                        <option key={t} value={t}>{DRAW_TYPE_LABELS[t]}</option>
                      ))}
                  </select>
                  <div className="text-sm text-muted-foreground mt-1">
                    {changingFormat ? 'Updating…' : 'Draw Format'}
                  </div>
                </>
              ) : (
                <>
                  <div className="text-2xl font-bold capitalize">{drawFormatLabel(category, categories)}</div>
                  <div className="text-sm text-muted-foreground">Draw Type</div>
                </>
              )}
            </div>
            <div className="text-center p-4 border rounded-lg">
              <div className="text-2xl font-bold">{category.maxEntries}</div>
              <div className="text-sm text-muted-foreground">Max Entries</div>
            </div>
          </div>

          {/* Match format reported to World Tennis */}
          {tournamentId && categoryId && category.drawType !== 'mixer' && (
            <div className="p-4 border rounded-lg flex flex-col md:flex-row md:items-center gap-3">
              <div className="flex-1">
                <h4 className="font-semibold text-sm">Match format</h4>
                <p className="text-xs text-muted-foreground">
                  Sent to World Tennis with each result. Leave on automatic to work it out from the scores.
                </p>
              </div>
              <select
                value={category.matchUpFormat || ''}
                disabled={savingMatchFormat}
                onChange={(e) => handleChangeMatchFormat(e.target.value)}
                className="rounded-md border border-input bg-background px-2 py-1 text-sm disabled:opacity-50"
              >
                {MATCH_FORMATS.map(f => <option key={f.code} value={f.code}>{f.label}</option>)}
              </select>
            </div>
          )}

          {/* Round-robin grouping */}
          {category.drawType === 'round_robin' && !category.draw && canGenerateDraw && (
            <div className="p-4 border rounded-lg bg-muted/50 flex flex-col md:flex-row md:items-center gap-3">
              <div className="flex-1">
                <h4 className="font-semibold text-sm">Round Robin Grouping</h4>
                <p className="text-xs text-muted-foreground">
                  One group means every player plays every other player — best for small categories.
                  {' '}This draw will have {Math.max(1, Math.ceil(acceptedEntries.length / Math.max(2, Math.min(effectiveRrGroupSize || 5, acceptedEntries.length || 2))))} group(s).
                </p>
              </div>
              <select
                value={rrGroupSize}
                onChange={(e) => setRrGroupSize(e.target.value === '' ? '' : Number(e.target.value))}
                className="h-10 rounded-md border border-input bg-background px-3 py-2 text-sm md:w-64"
              >
                <option value="">
                  {acceptedEntries.length <= 6
                    ? `Auto — one group of ${acceptedEntries.length}`
                    : 'Auto — groups of 5'}
                </option>
                <option value={acceptedEntries.length}>One group ({acceptedEntries.length} players)</option>
                <option value="3">Groups of 3</option>
                <option value="4">Groups of 4</option>
                <option value="5">Groups of 5</option>
                <option value="6">Groups of 6</option>
              </select>
            </div>
          )}

          {/* Mixer Rating Assignment */}
          {isMixer && canGenerateDraw && (
            <MixerRatingAssignment
              entries={category.entries}
              existingRatings={mixerRatings}
              onSave={handleSaveMixerRatings}
            />
          )}

          {category.drawType !== 'round_robin' && !isMixer && (seedsOverLimit > 0 || duplicateSeeds.length > 0) && (
            <Alert variant="destructive">
              <AlertCircle className="h-4 w-4" />
              <AlertDescription>
                {duplicateSeeds.length > 0 && (
                  <div>Seed number{duplicateSeeds.length > 1 ? 's' : ''} {duplicateSeeds.join(', ')} {duplicateSeeds.length > 1 ? 'are' : 'is'} used more than once. Fix the seeds before generating.</div>
                )}
                {seedsOverLimit > 0 && (
                  <div>The ITF seeding table places at most {itfSeedLimit} seeds in a draw of {getNextPowerOfTwo(Math.max(2, acceptedEntries.length))}. {seedsOverLimit} player{seedsOverLimit > 1 ? 's' : ''} seeded above {itfSeedLimit} will be drawn as unseeded.</div>
                )}
              </AlertDescription>
            </Alert>
          )}

          {!canGenerateDraw ? (
            <Alert variant="destructive">
              <AlertCircle className="h-4 w-4" />
              <AlertDescription>
                You need at least 4 accepted entries to generate a draw. Currently have {acceptedEntries.length}.
              </AlertDescription>
            </Alert>
          ) : (
            <Alert>
              <AlertCircle className="h-4 w-4" />
              <AlertDescription>
                <strong>Before generating the draw:</strong>
                <ul className="list-disc list-inside mt-2 space-y-1">
                  <li>Ensure all eligible entries have been accepted</li>
                  <li>Assign seeds to top players based on national rankings</li>
                  <li>Verify player information is correct</li>
                  <li>Check that the draw type is appropriate for the number of entries</li>
                </ul>
              </AlertDescription>
            </Alert>
          )}

          {seededEntries > 0 && (
            <div className="p-4 border rounded-lg bg-muted/50">
              <h4 className="font-semibold mb-3">Seeded Players</h4>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                {acceptedEntries
                  .filter(e => e.seed)
                  .sort((a, b) => (a.seed || 99) - (b.seed || 99))
                  .map(entry => (
                    <div key={entry.id} className="flex items-center gap-2 text-sm">
                      <Badge variant="default">Seed {entry.seed}</Badge>
                      <span className="font-medium">{entry.playerName}</span>
                      {entry.ranking && (
                        <span className="text-muted-foreground">(Rank #{entry.ranking})</span>
                      )}
                    </div>
                  ))}
              </div>
            </div>
          )}

          <div className="flex gap-4 pt-4">
            <Button
              onClick={handleGeneratePreview}
              disabled={!canGenerateDraw || loading || (isMixer && !canGenerateMixer)}
              size="lg"
            >
              <Grid3x3 className="h-5 w-5 mr-2" />
              {isMixer ? 'Generate Mixer Draw' : 'Generate Draw'}
            </Button>
            <Button
              variant="outline"
              onClick={handleGeneratePreview}
              disabled={!canGenerateDraw || (isMixer && !canGenerateMixer)}
            >
              <Eye className="h-4 w-4 mr-2" />
              Preview Draw
            </Button>
          </div>
          {isMixer && !hasMixerRatings && canGenerateDraw && (
            <Alert>
              <AlertCircle className="h-4 w-4" />
              <AlertDescription>
                Assign A/B ratings to all players above before generating the mixer draw.
              </AlertDescription>
            </Alert>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
