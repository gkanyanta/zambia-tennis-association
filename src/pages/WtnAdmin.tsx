import { useCallback, useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useAuth } from '@/context/AuthContext'
import { Hero } from '@/components/Hero'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Download, Loader2, RefreshCw, Send, AlertTriangle, CheckCircle2 } from 'lucide-react'
import { wtnService, type WtnStatus } from '@/services/wtnService'

const KIND_LABEL = { person: 'Players', category: 'Draws' } as const

export function WtnAdmin() {
  const { isAdmin, isAuthenticated } = useAuth()
  const navigate = useNavigate()
  const [status, setStatus] = useState<WtnStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    if (!isAuthenticated) navigate('/login')
    else if (!isAdmin) navigate('/')
  }, [isAuthenticated, isAdmin, navigate])

  const load = useCallback(async () => {
    try {
      setStatus(await wtnService.getStatus())
      setError('')
    } catch (err: any) {
      setError(err.message || 'Failed to load WTN status')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { if (isAdmin) load() }, [isAdmin, load])

  const act = async (key: string, fn: () => Promise<unknown>, done: string) => {
    setBusy(key)
    setMessage('')
    setError('')
    try {
      await fn()
      setMessage(done)
      await load()
    } catch (err: any) {
      setError(err.message || 'Something went wrong')
    } finally {
      setBusy(null)
    }
  }

  const count = (kind: 'person' | 'category', s: 'pending' | 'sent' | 'failed') =>
    status?.counts.find((c) => c.kind === kind && c.status === s)?.count ?? 0

  if (!isAdmin) return null

  return (
    <div className="flex flex-col">
      <Hero title="World Tennis Number" description="Sending ZTA players and results to the ITF's World Tennis Number" />

      <section className="py-8">
        <div className="container mx-auto px-4 max-w-5xl space-y-6">
          {error && <div className="p-3 rounded-md bg-destructive/10 text-destructive text-sm">{error}</div>}
          {message && <div className="p-3 rounded-md bg-green-500/10 text-green-700 dark:text-green-400 text-sm">{message}</div>}

          {/* Connection */}
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                Connection
                {status && (status.enabled
                  ? <Badge className="bg-green-600">On</Badge>
                  : <Badge variant="secondary">Off</Badge>)}
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3 text-sm">
              {loading && <Loader2 className="h-5 w-5 animate-spin" />}
              {status && !status.enabled && (
                <p className="text-muted-foreground">
                  Automatic sending is off. It is switched on with the server setting <code>WTN_ENABLED=true</code> once
                  World Tennis has accepted the historic files and issued API credentials.
                </p>
              )}
              {status && status.missingConfig.length > 0 && (
                <p className="text-amber-700 dark:text-amber-400">
                  Missing server settings: {status.missingConfig.join(', ')}
                </p>
              )}
              {status && (
                <p className="text-muted-foreground">
                  {status.playersWithTennisId} players have a WTN Tennis ID.
                  {' '}Ratings last updated: {status.ratingsPulledAt ? new Date(status.ratingsPulledAt).toLocaleString() : 'never'}.
                </p>
              )}
              {status?.enabled && (
                <div className="flex flex-wrap gap-2 pt-2">
                  <Button size="sm" disabled={!!busy}
                    onClick={() => act('run', () => wtnService.runNow(true), 'Sync finished.')}>
                    {busy === 'run' ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Send className="h-4 w-4 mr-2" />}
                    Send now and update ratings
                  </Button>
                  <Button size="sm" variant="outline" disabled={!!busy}
                    onClick={() => {
                      if (!confirm('Queue every player with a ZPIN and every finished draw since 2024 for sending to World Tennis?')) return
                      act('all', async () => {
                        const r = await wtnService.enqueueAll()
                        setMessage(`Queued ${r.players} players and ${r.categories} draws.`)
                      }, 'Queued everything for sending.')
                    }}>
                    {busy === 'all' && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                    Queue all players and results
                  </Button>
                </div>
              )}
            </CardContent>
          </Card>

          {/* Counts */}
          {status?.enabled && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {(['person', 'category'] as const).map((kind) => (
                <Card key={kind}>
                  <CardHeader className="pb-2"><CardTitle className="text-base">{KIND_LABEL[kind]}</CardTitle></CardHeader>
                  <CardContent className="grid grid-cols-3 gap-2 text-center">
                    <div><div className="text-2xl font-bold">{count(kind, 'sent')}</div><div className="text-xs text-muted-foreground">Sent</div></div>
                    <div><div className="text-2xl font-bold">{count(kind, 'pending')}</div><div className="text-xs text-muted-foreground">Waiting</div></div>
                    <div><div className="text-2xl font-bold text-destructive">{count(kind, 'failed')}</div><div className="text-xs text-muted-foreground">Need attention</div></div>
                  </CardContent>
                </Card>
              ))}
            </div>
          )}

          {/* Problems */}
          {status?.enabled && (
            <Card>
              <CardHeader className="flex flex-row items-center justify-between">
                <CardTitle className="text-base flex items-center gap-2">
                  <AlertTriangle className="h-4 w-4 text-amber-500" /> Needs attention
                </CardTitle>
                <Button size="sm" variant="ghost" onClick={load} disabled={!!busy}><RefreshCw className="h-4 w-4" /></Button>
              </CardHeader>
              <CardContent>
                {status.problems.length === 0 ? (
                  <p className="text-sm text-muted-foreground flex items-center gap-2">
                    <CheckCircle2 className="h-4 w-4 text-green-600" /> Nothing waiting on a fix.
                  </p>
                ) : (
                  <div className="divide-y">
                    {status.problems.map((p) => (
                      <div key={p._id} className="py-3 flex flex-col md:flex-row md:items-start gap-2">
                        <div className="flex-1 min-w-0">
                          <div className="font-medium text-sm">
                            {p.label || p.key}{' '}
                            <Badge variant="outline" className="ml-1">{KIND_LABEL[p.kind]}</Badge>
                            <Badge variant={p.status === 'failed' ? 'destructive' : 'secondary'} className="ml-1">
                              {p.status === 'failed' ? 'Stopped' : `Retrying (attempt ${p.attempts})`}
                            </Badge>
                          </div>
                          <div className="text-xs text-muted-foreground break-words mt-1">{p.lastError}</div>
                        </div>
                        <Button size="sm" variant="outline" disabled={!!busy}
                          onClick={() => act(p._id, () => wtnService.retry(p._id), 'Retrying now.')}>
                          {busy === p._id && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                          Retry
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
                <p className="text-xs text-muted-foreground mt-3">
                  "Needs fixing" means a player's record is missing something WTN requires (for example an
                  international player's nationality). Fix it in Player Management and it is sent again automatically.
                </p>
              </CardContent>
            </Card>
          )}

          {/* Historic files */}
          <Card>
            <CardHeader><CardTitle className="text-base">Historic files for World Tennis</CardTitle></CardHeader>
            <CardContent className="space-y-3 text-sm">
              <p className="text-muted-foreground">
                The player and match files in World Tennis's templates, covering 2024 onwards, plus a report of
                everything that could not be included and why. Fix what the report lists, then download again.
              </p>
              <div className="flex flex-wrap gap-2">
                {(['players.csv', 'matches.csv', 'report.txt'] as const).map((f) => (
                  <Button key={f} size="sm" variant="outline" disabled={!!busy}
                    onClick={() => act(f, () => wtnService.downloadExport(f), `Downloaded ${f}.`)}>
                    {busy === f ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Download className="h-4 w-4 mr-2" />}
                    {f}
                  </Button>
                ))}
              </div>
            </CardContent>
          </Card>
        </div>
      </section>
    </div>
  )
}
