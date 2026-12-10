import type { EngineInterface, Register } from 'claude-code'

// Writes this session's state to ~/.claude/session-lights/<id>.json for the
// session-lights window (hooks/lights.ps1), which shows it outside Claude.
type Light = 'working' | 'needs-you' | 'done' | 'error' | 'ended'

const HEARTBEAT_MS = 60_000

// ~/.claude/session-lights of whoever runs the session (Windows: the window
// is a PowerShell script), found once at start.
let dir = ''
let sessionId = ''
let label = ''
let cwd = ''
let state: Light = 'done'
let since = 0

// Subagents of this session still at work: the main turn can end while one
// runs on in the background, and the window should not call the session done.
// Each subagent run is one turn, its start and end carrying its id; the
// session's agent list covers what those events missed (a stopped run), but
// not a workflow's agents, which only the turn events show.
const AGENT_CHECK_MS = 15_000
const BUSY = ['pending', 'running', 'waiting']
const running = new Set<string>()
let agents = 0
// Commands and monitors the main loop started in the background, by task id.
// The tool call that starts one answers its id; its end comes back as a
// <task-notification> naming the id and a final status: in the prompt of the
// turn it wakes, or, when it ends while the session is busy, queued into the
// running turn as an attachment row (session.append). TaskStop names the id
// it stopped. (The Stop event lists
// background work too, but a security plugin ahead of this one does not pass
// that event on, so it never reaches here.)
// The pending switch to red for a call whose check said 'ask' (see tool.check).
const ASK_DELAY_MS = 1500
let askTimer: { cancel: () => void } | undefined

const backgroundTasks = new Set<string>()
let background = 0
const NOTICE = /<task-notification>[\s\S]*?<task-id>([^<]+)<\/task-id>[\s\S]*?<status>([^<]+)<\/status>/g
const STILL_RUNNING = ['running', 'pending']

function dropEnded(text: string) {
  for (const [, id, status] of text.matchAll(NOTICE)) {
    if (id && status && !STILL_RUNNING.includes(status.trim())) backgroundTasks.delete(id.trim())
  }
}

async function countBackground($: EngineInterface) {
  if (backgroundTasks.size !== background) {
    background = backgroundTasks.size
    await write($)
  }
}

async function write($: EngineInterface, next?: Light) {
  if (!sessionId || !dir) return
  const now = await $.clock.now()
  if (next && next !== state) {
    state = next
    since = now
  }
  const body = { id: sessionId, label: label || cwd, cwd, state, since, agents, background, updatedAt: now }
  await $.fs.write(`${dir}/${sessionId}.json`, JSON.stringify(body)).catch(() => {})
}

async function countAgents($: EngineInterface) {
  const listed = await $.agent.list().catch(() => [])
  const ids = new Set(running)
  for (const a of listed) {
    if (BUSY.includes(a.status)) ids.add(a.id)
    else running.delete(a.id)
  }
  const n = ids.size
  if (n !== agents) {
    agents = n
    await write($)
  }
}

async function findDir($: EngineInterface): Promise<string> {
  const { exitCode, stdout } = await $.process
    .run(['powershell', '-NoProfile', '-NonInteractive', '-Command', '$env:USERPROFILE'], { timeoutMs: 15_000 })
    .catch(() => ({ exitCode: 1, stdout: '' }))
  const home = stdout.trim().replace(/\\/g, '/')
  return exitCode === 0 && home ? `${home}/.claude/session-lights` : ''
}

// Starts the window once, detached so it outlives this session; the window
// itself refuses a second copy.
async function launchWindow($: EngineInterface) {
  const script = `${$.plugin.root}/hooks/lights.ps1`.replace(/\//g, '\\')
  const start = `Start-Process powershell -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-STA','-File','${script}'`
  await $.process.run(['powershell', '-NoProfile', '-NonInteractive', '-Command', start], { timeoutMs: 15_000 }).catch(() => {})
}

// A light that fails to update never blocks the prompt or the tool call.
export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    sessionId = await $.session.id()
    dir = await findDir($)
    cwd = e.cwd.split(/[\\/]/).filter(Boolean).pop() ?? e.cwd
    since = await $.clock.now()
    await write($)
    await $.command.register({ name: 'lights', description: 'Open the session lights window (outside Claude)' })
    void launchWindow($)
    $.clock.every(HEARTBEAT_MS, () => void write($))
    $.clock.every(AGENT_CHECK_MS, () => void (agents || running.size ? countAgents($) : undefined))
    return started
  })

  on('command.run', { command: 'lights' }, async $ => {
    await launchWindow($)
    return { text: 'Session lights window opened, or brought back on top if it was hidden (outside Claude; right-click it to exit).' }
  })

  // The first prompt names the session in the window until the app gives it a
  // title (the window reads that from the transcript).
  on('prompt.submit', async ($, e, next) => {
    // The desktop app puts <system-reminder> blocks into the prompt text, and
    // wraps pasted text in <pasted_content> tags: name the session by the
    // person's own words, or by the paste when there are none.
    const text = e.text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    const typed = text.replace(/<pasted_content[^>]*>[\s\S]*?<\/pasted_content>/g, '').replace(/<[^>]*>/g, '').trim()
    const own = typed || text.replace(/<[^>]*>/g, '').trim()
    if (!label && own) label = own.replace(/\s+/g, ' ').slice(0, 40)
    // A background task's end notice delivered into a running turn passes here
    // too (as well as at session.append): either one takes it off the count.
    if (backgroundTasks.size && e.text.includes('<task-notification>')) {
      dropEnded(e.text)
      await countBackground($)
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('turn.start', async ($, e, next) => {
    if (!e.agentId) {
      dropEnded(e.text)
      background = backgroundTasks.size
      await write($, 'working')
    } else {
      running.add(e.agentId)
      await countAgents($)
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (!e.agentId) await write($, e.reason === 'error' ? 'error' : 'done')
    else {
      running.delete(e.agentId)
      await countAgents($)
    }
    return done
  })

  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    if (e.agentId) return next(e)
    await write($, 'needs-you')
    const answered = await next(e)
    await write($, 'working')
    return answered
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'ExitPlanMode' }, async ($, e, next) => {
    if (e.agentId) return next(e)
    await write($, 'needs-you')
    const answered = await next(e)
    await write($, 'working')
    return answered
  }).catch(($, e, next) => next(e))

  // A permission prompt. The PermissionRequest event would say exactly when
  // one is put to the person, but a security plugin ahead of this one does not
  // pass it on. So: the engine's verdict at tool.check is 'ask'; in auto mode
  // the classifier (tool.judge) answers most asks itself, and only its own
  // 'ask' reaches the person. A short wait keeps a call the classifier is
  // about to take, or the person's rule about to allow, from flashing red.
  on('tool.check', async ($, e, next) => {
    const verdict = await next(e)
    if (!e.agentId && verdict.decision === 'ask') {
      askTimer?.cancel()
      askTimer = $.clock.after(ASK_DELAY_MS, () => void write($, 'needs-you'))
    }
    return verdict
  }).catch(($, e, next) => next(e))

  on('tool.judge', async ($, e, next) => {
    if (e.agentId) return next(e)
    askTimer?.cancel()
    askTimer = undefined
    const verdict = await next(e)
    if (verdict.decision === 'ask') await write($, 'needs-you')
    return verdict
  }).catch(($, e, next) => next(e))

  // Allowed and about to run: whatever asked has been answered.
  on('tool.run', async ($, e, next) => {
    if (!e.agentId) {
      askTimer?.cancel()
      askTimer = undefined
      if (state === 'needs-you') await write($, 'working')
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    if (!e.agentId) {
      askTimer?.cancel()
      askTimer = undefined
    }
    if (!e.agentId && state === 'needs-you') await write($, 'working')
    // A subagent's own background work is covered by counting the subagent.
    if (!e.agentId && ran.result && !ran.isError) {
      const r = ran.result as Record<string, unknown>
      const started = typeof r.backgroundTaskId === 'string' ? r.backgroundTaskId
        : e.tool === 'Monitor' && typeof r.taskId === 'string' ? r.taskId : undefined
      if (started) backgroundTasks.add(started)
      if (e.tool === 'TaskStop' && typeof r.task_id === 'string') backgroundTasks.delete(r.task_id)
      await countBackground($)
    }
    return ran
  }).catch(($, e, next) => next(e))

  // A notice queued into a running turn: its queue record (door 'queue') as
  // the task ends, then its row in the turn (door 'delivery'). Only rows the
  // engine injects: a tool result that merely quotes a notice is not one.
  on('session.append', { door: ['attachment', 'queue', 'delivery'] }, async ($, e, next) => {
    const kept = await next(e)
    if (!e.agentId && backgroundTasks.size) {
      for (const block of e.message.content) {
        if (block.type === 'text' && typeof block.text === 'string') dropEnded(block.text)
      }
      await countBackground($)
    }
    return kept
  }).catch(($, e, next) => next(e))

  on('session.end', async ($, e, next) => {
    backgroundTasks.clear()
    background = 0
    await write($, 'ended')
    return next(e)
  })
}
