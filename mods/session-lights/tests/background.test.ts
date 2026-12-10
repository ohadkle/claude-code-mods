import { expect, mock, test } from 'claude-code/testing'

// The mod writes the session's state with $.fs.write after finding the home
// folder with $.process.run; the test answers both and keeps the last write.
function world(on: Parameters<Parameters<typeof test>[1]>[1]) {
  const writes: string[] = []
  mock.clock(on)
  on('session.start', async (_$, e) => ({ cwd: e.cwd }) as never)
  on('turn.start', async (_$, e) => ({ turnId: e.turnId }))
  on('session.id', async () => ({ value: 'test-session' }) as never)
  on('command.register', async (_$, e) => ({ value: { command: e.name } }) as never)
  on('process.run', async () => ({ value: { exitCode: 0, stdout: 'C:\\Users\\t\r\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }) as never)
  on('fs.write', async (_$, e) => {
    writes.push(e.text)
    return { value: undefined } as never
  })
  return () => JSON.parse(writes[writes.length - 1] ?? '{}') as { state: string; background: number }
}

const started = (id: string) => async () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: id } as never })

test('a background command keeps the session lit until its end notice', async ($, on) => {
  const last = world(on)
  on('tool.call', { tool: 'Bash' }, started('b1'))
  await $.session.start({ cwd: 'C:\\work\\proj', surface: null, isInteractive: true })
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call({ tool: 'Bash', command: 'sleep 40', run_in_background: true })
  expect(last().background).toBe(1)

  // A notice for a task still running leaves it counted.
  await $.turn.start({ text: '<task-notification>\n<task-id>b1</task-id>\n<status>running</status>\n</task-notification>', turnId: 't2' })
  expect(last().background).toBe(1)

  await $.turn.start({ text: '<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>u</tool-use-id>\n<status>completed</status>\n</task-notification>', turnId: 't3' })
  expect(last().background).toBe(0)
})

// A command that ends while the session is busy: its notice is queued and
// joins the running turn as an attachment row, with no turn.start of its own.
const queuedNotice = (id: string, status: string) => ({
  message: {
    type: 'attachment' as const,
    name: 'queued_command',
    role: 'user' as const,
    isMeta: true as const,
    content: [{ type: 'text', text: `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>\n</task-notification>` }],
  },
  door: 'attachment' as const,
  origin: { kind: 'engine' } as never,
  uuid: `row-${id}-${status}`,
}) as never

test('a notice that arrives mid-turn takes the command off the count', async ($, on) => {
  const last = world(on)
  on('tool.call', { tool: 'Bash' }, started('b3'))
  await $.session.start({ cwd: 'C:\\work\\proj', surface: null, isInteractive: true })
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call({ tool: 'Bash', command: 'npm test', run_in_background: true })
  expect(last().background).toBe(1)

  await $.session.append(queuedNotice('b3', 'running'))
  expect(last().background).toBe(1)
  await $.session.append(queuedNotice('b3', 'failed'))
  expect(last().background).toBe(0)
})

test('a notice submitted into a running turn takes the command off the count', async ($, on) => {
  const last = world(on)
  on('tool.call', { tool: 'Bash' }, started('b4'))
  on('prompt.submit', async (_$, e) => ({ text: e.text }) as never)
  await $.session.start({ cwd: 'C:\\work\\proj', surface: null, isInteractive: true })
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call({ tool: 'Bash', command: 'npm test', run_in_background: true })
  expect(last().background).toBe(1)
  await $.prompt.submit({ text: '<task-notification>\n<task-id>b4</task-id>\n<status>completed</status>\n</task-notification>' } as never)
  expect(last().background).toBe(0)
})

test('TaskStop takes the command off the count', async ($, on) => {
  const last = world(on)
  on('tool.call', { tool: 'PowerShell' }, started('p1'))
  on('tool.call', { tool: 'TaskStop' }, async () => ({ result: { message: 'stopped', task_id: 'p1', task_type: 'local_bash' } as never }))
  await $.session.start({ cwd: 'C:\\work\\proj', surface: null, isInteractive: true })
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call({ tool: 'PowerShell', command: 'npm run dev', run_in_background: true })
  expect(last().background).toBe(1)
  await $.tool.call({ tool: 'TaskStop', task_id: 'p1' })
  expect(last().background).toBe(0)
})

test("a subagent's own background command is not counted for the session", async ($, on) => {
  const last = world(on)
  on('tool.call', { tool: 'Bash' }, started('b2'))
  await $.session.start({ cwd: 'C:\\work\\proj', surface: null, isInteractive: true })
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call({ tool: 'Bash', command: 'sleep 40', run_in_background: true, agentId: 'a1' })
  expect(last().background ?? 0).toBe(0)
})
