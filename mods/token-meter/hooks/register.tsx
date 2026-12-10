import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Limit, ModelRow, Point, Report, Totals } from '../types'

const PANE = 'token-meter'
const TITLE = 'Token usage'
const REFRESH_MS = 5 * 60 * 1000
const MIN_GAP_MS = 60 * 1000

const report = atom({ plugin: 'token-meter', key: 'report' } as const, null)
const limits = atom({ plugin: 'token-meter', key: 'limits' } as const, [])
const error = atom({ plugin: 'token-meter', key: 'error' } as const, null)
const weeklyBudget = atom({ plugin: 'token-meter', key: 'weeklyBudget' } as const, null)

const PYTHONS: string[][] = [['python'], ['py', '-3']]

function fmt(n: number): string {
  if (n >= 1e9) return (n / 1e9).toFixed(1) + 'B'
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M'
  if (n >= 1e3) return Math.round(n / 1e3) + 'K'
  return String(n)
}

// What the subscription limits weigh most: everything but cache reads.
const fresh = (t: Totals) => t.input + t.output + t.cacheWrite

function limitName(kind: string): string {
  return kind === 'five_hour' ? '5-hour' : kind === 'seven_day' ? '7-day' : kind
}

function resetLabel(iso?: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  return isNaN(d.getTime()) ? '' : ` (resets ${d.toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })})`
}

function bar(value: number, max: number, width = 24): string {
  const n = max > 0 ? Math.round((value / max) * width) : 0
  return '█'.repeat(n) + '·'.repeat(width - n)
}

let lastRun = 0
let lastReset = ''

// Which copy drew the band. VERSION matches plugin.json (a test holds them
// together); the tag is new on every load, so two loads show two tags.
const VERSION = '0.4.4'
const INSTANCE = Math.random().toString(36).slice(2, 5)
const versionTag = () => `v${VERSION} #${INSTANCE}`

// The 7-day limit window starts seven days before it resets.
function windowStart(ls: Limit[]): string | null {
  const week = ls.find(l => l.kind === 'seven_day')
  if (!week?.resetsAt) return null
  const reset = new Date(week.resetsAt)
  return isNaN(reset.getTime()) ? null : new Date(reset.getTime() - 7 * 864e5).toISOString()
}

type Row = {
  label: string
  used: number
  resets: string
  pace: number | null
  status: 'under' | 'on' | 'over' | null
}

// With no budget set, the busiest of the four whole weeks before this one.
function weeklyTokens(r: Report, custom: number | null): number {
  if (custom && custom > 0) return custom
  return Math.max(0, ...(r.past_weeks ?? []).map(fresh))
}

function resetText(iso: string | undefined, now: Date): string {
  const d = iso ? new Date(iso) : null
  if (!d || isNaN(d.getTime())) return ''
  const sameDay = d.toDateString() === now.toDateString()
  const opts: Intl.DateTimeFormatOptions = sameDay
    ? { hour: '2-digit', minute: '2-digit' }
    : { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }
  return `Resets ${d.toLocaleString('en-GB', opts)}`
}

const LIMIT_LABELS: Record<string, string> = { five_hour: 'Current session', seven_day: 'Weekly limit' }
const LIMIT_ORDER = ['five_hour', 'seven_day']

// A per-model weekly limit, such as seven_day_opus, reads 'Weekly Opus'.
function rowName(kind: string): string {
  const model = kind.match(/^seven_day_(.+)$/)?.[1]
  return model ? `Weekly ${model.charAt(0).toUpperCase()}${model.slice(1)}` : kind
}

// One row per limit the account reports, as Settings > Usage lists them. The
// weekly row also gets a pace: a steady week spends a seventh per day, so by
// the end of day N of the window it has spent N/7. With no limit reading, one
// row for the week's tokens against a weekly budget.
function usageRows(r: Report, ls: Limit[], custom: number | null, now: Date): { rows: Row[]; day: number | null } {
  const todayIndex = r.window.findIndex(d => d.date === r.today_date)
  const day = todayIndex >= 0 ? todayIndex + 1 : null
  const pace = day === null ? null : Math.round((day * 1000) / 7) / 10
  const status = (used: number) => (pace === null ? null : used > pace ? 'over' : used < pace - 15 ? 'under' : 'on')
  const rank = (k: string) => (LIMIT_ORDER.includes(k) ? LIMIT_ORDER.indexOf(k) : LIMIT_ORDER.length)
  const rows: Row[] = [...ls]
    .sort((x, y) => rank(x.kind) - rank(y.kind))
    .map(l => {
      const weekly = l.kind === 'seven_day'
      return {
        label: LIMIT_LABELS[l.kind] ?? rowName(l.kind),
        used: l.percentUsed,
        resets: resetText(l.resetsAt, now),
        pace: weekly ? pace : null,
        status: weekly ? status(l.percentUsed) : null,
      }
    })
  if (!rows.length) {
    const weekly = weeklyTokens(r, custom)
    if (weekly > 0) {
      const used = Math.round((r.window.reduce((n, d) => n + fresh(d), 0) / weekly) * 1000) / 10
      rows.push({ label: `Week of ${fmt(weekly)}`, used, resets: '', pace, status: status(used) })
    }
  }
  return { rows, day }
}

const STATUS = { under: 'well under pace', on: 'on pace', over: 'over pace' } as const

const BAND_W = 560
const ROW_H = 30
const BAR_X = 150
const BAR_W = 220

// A row per limit: name, percent, a bar, and when it resets. The weekly bar
// carries a marker where a steady pace would be by today.
function bandSvg(rows: Row[], day: number | null): string {
  const week = rows.find(r => r.pace !== null)
  const footer = week && week.status && day !== null ? `Week: ${STATUS[week.status]} (day ${day} of 7, steady pace by today ${week.pace}%)` : ''
  const height = rows.length * ROW_H + 22
  const body = rows.map((r, i) => {
    const y = i * ROW_H
    const fill = Math.min(100, Math.max(0, r.used))
    const tone = r.status === 'over' || (r.status === null && r.used >= 80) ? 'over' : 'ok'
    const paceX = r.pace === null ? null : BAR_X + (BAR_W * Math.min(100, r.pace)) / 100
    return [
      `<text x="0" y="${y + 19}" class="l">${r.label}</text>`,
      `<text x="${BAR_X - 12}" y="${y + 20}" text-anchor="end" class="v ${tone}">${r.used}%</text>`,
      `<rect x="${BAR_X}" y="${y + 9}" width="${BAR_W}" height="12" rx="6" fill="var(--track)"/>`,
      fill > 0 ? `<rect x="${BAR_X}" y="${y + 9}" width="${Math.max(12, (BAR_W * fill) / 100)}" height="12" rx="6" class="${tone}"/>` : '',
      paceX === null ? '' : `<rect x="${paceX - 1}" y="${y + 5}" width="2" height="20" fill="var(--mark)"/>`,
      `<text x="${BAR_X + BAR_W + 14}" y="${y + 19}" class="r">${r.resets}</text>`,
    ].join('')
  })
  // The version ends the footer, always muted, even when the week line is red.
  const version = `<tspan class="muted">${footer ? ' · ' : ''}${versionTag()}</tspan>`
  const foot = `<text x="0" y="${rows.length * ROW_H + 14}" class="f ${week?.status === 'over' ? 'over' : 'muted'}">${footer}${version}</text>`
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${BAND_W}" height="${height}" viewBox="0 0 ${BAND_W} ${height}">
<style>
:root{--track:#e2e2e0;--ok:#2e9e4a;--over:#e5432d;--text:#1f1f1d;--muted:#7d7d78;--mark:#1f1f1d}
@media (prefers-color-scheme: dark){:root{--track:#3a3a38;--ok:#3fbf60;--over:#f0624d;--text:#f2f2ee;--muted:#a8a8a2;--mark:#f2f2ee}}
.l{font:13px system-ui,sans-serif;fill:var(--text)} .v{font:600 15px system-ui,sans-serif} .r{font:12px system-ui,sans-serif;fill:var(--muted)} .f{font:11px system-ui,sans-serif}
rect.ok{fill:var(--ok)} rect.over{fill:var(--over)} text.ok{fill:var(--ok)} text.over{fill:var(--over)} .muted{fill:var(--muted)}
</style>
${body.join('')}
${foot}
</svg>`
}

function bandText(rows: Row[]): string {
  if (!rows.length) return `Usage: no reading yet · ${versionTag()}`
  return [
    ...rows.map(r => `${r.label} ${r.used}%${r.resets ? ` (${r.resets.replace('Resets', 'resets')})` : ''}${r.status ? `, ${STATUS[r.status]}` : ''}`),
    versionTag(),
  ].join(' · ')
}

async function refresh($: EngineInterface, force = false) {
  const now = await $.clock.now()
  if (!force && now - lastRun < MIN_GAP_MS) return
  lastRun = now
  const script = `${$.plugin.root}/hooks/usage.py`
  const start = windowStart(await read($, limits))
  const args = start ? [script, start] : [script]
  for (const py of PYTHONS) {
    try {
      const { exitCode, stdout, stderr } = await $.process.run([...py, ...args], { timeoutMs: 60_000 })
      if (exitCode !== 0) {
        await update($, error, () => stderr.slice(-300) || `exit ${exitCode}`)
        return
      }
      const r = JSON.parse(stdout) as Report
      await update($, report, () => r)
      await update($, error, () => null)
      await showStatus($)
      return
    } catch (err) {
      await update($, error, () => String(err).slice(0, 300))
    }
  }
}

async function showStatus($: EngineInterface) {
  const r = await read($, report)
  const ls = await read($, limits)
  if (!r) return
  const five = ls.find(l => l.kind === 'five_hour')
  $.ui.status(
    `Tokens: hour ${fmt(fresh(r.hour))} · today ${fmt(fresh(r.today))} · week ${fmt(fresh(r.week))}` +
      (five ? ` · 5h ${five.percentUsed}%` : ''),
  )
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    const saved = (await $.store.get('limits')) as Limit[] | undefined
    if (saved?.length && !(await read($, limits)).length) await update($, limits, () => saved)
    const custom = Number(await $.store.get('weeklyBudget')) || null
    await update($, weeklyBudget, () => custom)
    await $.command.register({ name: 'tokens', description: 'Show token usage per hour, day and week' })
    await $.command.register({
      name: 'tokens-budget',
      description: 'Set the weekly token budget, in millions (empty: back to the busiest of the last 4 weeks)',
      argumentHint: '<millions>',
    })
    void refresh($, true)
    $.clock.every(REFRESH_MS, () => void refresh($, true))
    return started
  })

  on('command.run', { command: 'tokens' }, async $ => {
    await refresh($, true)
    await $.ui.open({ id: PANE, title: TITLE })
    return { text: 'Token usage pane opened.' }
  })

  on('command.run', { command: 'tokens-budget' }, async ($, e) => {
    const millions = parseFloat(e.args.trim())
    if (!e.args.trim()) {
      await $.store.delete('weeklyBudget')
      await update($, weeklyBudget, () => null)
      return { text: 'Weekly budget: the busiest of the last 4 weeks.' }
    }
    if (!(millions > 0)) return { text: 'Give the weekly budget in millions of tokens, e.g. /tokens-budget 15' }
    const tokens = Math.round(millions * 1e6)
    await $.store.set('weeklyBudget', tokens)
    await update($, weeklyBudget, () => tokens)
    return { text: `Weekly budget set to ${fmt(tokens)} tokens.` }
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (!e.agentId) void refresh($)
    return done
  })

  on('session.measure', async ($, e, next) => {
    const ls: Limit[] = e.rateLimits.map(l => ({ kind: l.kind, percentUsed: l.percentUsed, resetsAt: l.resetsAt }))
    if (ls.length) {
      await update($, limits, () => ls)
      await $.store.set('limits', ls)
      const reset = ls.find(l => l.kind === 'seven_day')?.resetsAt ?? ''
      if (reset !== lastReset) {
        lastReset = reset
        void refresh($, true)
      }
    }
    await showStatus($)
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const r = await read($, report)
    if (e.props.hasSurvey || !r) return next(e)
    const { rows, day } = usageRows(r, await read($, limits), await read($, weeklyBudget), new Date(await $.clock.now()))
    const ui = $.ui.resolve(e)
    const details = (
      <ui.Button key="token-details" label="Details" onPress={() => void $.ui.open({ id: PANE, title: TITLE })} />
    )
    if (!('Svg' in ui)) {
      return (
        <ui.Box flexDirection="row">
          <ui.Text dimColor>{bandText(rows)} </ui.Text>
          {details}
        </ui.Box>
      )
    }
    const { Svg } = ui
    return (
      <ui.Box flexDirection="row" alignItems="center">
        <Svg source={bandSvg(rows, day)} alt={bandText(rows)} />
        <ui.Box marginLeft={2}>{details}</ui.Box>
      </ui.Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const r = await read($, report)
    const ls = await read($, limits)
    const err = await read($, error)

    if (!r) {
      return (
        <Box flexDirection="column">
          <Text dimColor>{err ? `Could not read usage: ${err}` : 'Reading usage…'}</Text>
        </Box>
      )
    }

    const row = (name: string, t: Totals) => (
      <Text>
        {name.padEnd(8)} {fmt(fresh(t)).padStart(7)}   out {fmt(t.output).padStart(6)}   cache read {fmt(t.cacheRead).padStart(7)}
      </Text>
    )
    const series = (points: Point[]) => {
      const max = Math.max(...points.map(fresh), 1)
      return points.map(p => (
        <Text>
          {p.label.padEnd(6)} {bar(fresh(p), max)} {fmt(fresh(p))}
        </Text>
      ))
    }

    const byModel = (label: string, rows: ModelRow[]) => [
      <Text dimColor>{label}</Text>,
      ...(rows.length
        ? rows.map(m => (
            <Text>
              {m.name.padEnd(12)} {bar(m.percent, 100)} {`${m.percent}%`.padStart(6)} {fmt(m.fresh).padStart(7)}
            </Text>
          ))
        : [<Text dimColor>no usage</Text>]),
    ]

    return (
      <Box flexDirection="column">
        <Text dimColor>All sessions on this computer · updated {r.at}</Text>
        <Text dimColor>Tokens = input + output + cache write (cache reads shown apart)</Text>
        <Text> </Text>
        {row('Hour', r.hour)}
        {row('Today', r.today)}
        {row('7 days', r.week)}
        <Text> </Text>
        <Text bold>By model</Text>
        {r.models ? (
          [...byModel('Hour', r.models.hour), ...byModel('Today', r.models.today), ...byModel('7 days', r.models.week)]
        ) : (
          <Text dimColor>No per-model data yet (next refresh)</Text>
        )}
        <Text> </Text>
        <Text bold>Subscription limits</Text>
        {ls.length === 0 && <Text dimColor>No reading yet (after the next reply)</Text>}
        {ls.map(l => (
          <Text>
            {limitName(l.kind).padEnd(8)} {bar(l.percentUsed, 100)} {l.percentUsed}%{resetLabel(l.resetsAt)}
          </Text>
        ))}
        <Text> </Text>
        <Text bold>Last 7 days</Text>
        {series(r.daily)}
        <Text> </Text>
        <Text bold>Last 24 hours</Text>
        {series(r.hourly)}
      </Box>
    )
  })
}
