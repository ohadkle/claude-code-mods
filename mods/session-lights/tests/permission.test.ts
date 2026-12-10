import { expect, mock, test } from 'claude-code/testing'

type On = Parameters<Parameters<typeof test>[1]>[1]

// The engine's own answers the mod needs, a clock the test moves, and the
// state the mod wrote last.
function world(on: On, verdict: 'ask' | 'allow') {
  const writes: string[] = []
  const clock = mock.clock(on)
  on('session.start', async (_$, e) => ({ cwd: e.cwd }) as never)
  on('turn.start', async (_$, e) => ({ turnId: e.turnId }))
  on('session.id', async () => ({ value: 'test-session' }) as never)
  on('command.register', async (_$, e) => ({ value: { command: e.name } }) as never)
  on('process.run', async () => ({ value: { exitCode: 0, stdout: 'C:\\Users\\t\r\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }) as never)
  on('fs.write', async (_$, e) => {
    writes.push(e.text)
    return { value: undefined } as never
  })
  on('tool.check', async () => ({ decision: verdict }))
  on('tool.run', async () => ({ result: { stdout: '', stderr: '', interrupted: false } as never }))
  const state = () => (JSON.parse(writes[writes.length - 1] ?? '{}') as { state?: string }).state
  return { clock, state }
}

const call = { tool: 'Bash', input: { command: 'rm -rf build' }, tool_use_id: 'u1' } as const

test('a prompt to the person turns the light red, and the allowed run turns it back', async ($, on) => {
  const { clock, state } = world(on, 'ask')
  await $.session.start({ cwd: 'C:\\work\\proj', surface: null, isInteractive: true })
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.check(call as never)
  expect(state()).toBe('working')
  await clock.advance(1600)
  expect(state()).toBe('needs-you')
  await $.tool.run({ tool: 'Bash', command: 'rm -rf build', tool_use_id: 'u1' } as never)
  expect(state()).toBe('working')
})

test("auto mode's classifier answering the ask keeps the light amber", async ($, on) => {
  const { clock, state } = world(on, 'ask')
  on('tool.judge', async () => ({ decision: 'allow' }))
  await $.session.start({ cwd: 'C:\\work\\proj', surface: null, isInteractive: true })
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.check(call as never)
  await $.tool.judge(call as never)
  await clock.advance(5000)
  expect(state()).toBe('working')
})

test("the classifier's own ask goes to the person: red", async ($, on) => {
  const { state } = world(on, 'ask')
  on('tool.judge', async () => ({ decision: 'ask' }))
  await $.session.start({ cwd: 'C:\\work\\proj', surface: null, isInteractive: true })
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.check(call as never)
  await $.tool.judge(call as never)
  expect(state()).toBe('needs-you')
})

test('an allowed call never turns red', async ($, on) => {
  const { clock, state } = world(on, 'allow')
  await $.session.start({ cwd: 'C:\\work\\proj', surface: null, isInteractive: true })
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.check(call as never)
  await clock.advance(5000)
  expect(state()).toBe('working')
})
