import { describe, expect, it } from 'vitest'
import { build } from '../../../src/core/steps/build.js'
import { revise } from '../../../src/core/steps/revise.js'
import { trialRuns } from '../../../src/core/steps/trial.js'
import { InfrastructureError } from '../../../src/ports/environment.js'
import type { Still } from '../../../src/ports/trial.js'
import { changesRequested, failing, makeDeps, makeRumba, makeTicket } from '../../../src/testing/fakes.js'

const H = { 'tests/rumba/c1.test.ts': 'h1' }
const CHECKS = [{ criterionId: 'c1', command: 'npm test -- c1', files: ['tests/rumba/c1.test.ts'] }]
const still: Still = (fn) => fn()

function trying(runs = 2, test: string | null = 'npm test') {
  return makeRumba({ verify: { ...(test === null ? {} : { test }), trialRuns: runs } })
}

function context(d: ReturnType<typeof makeDeps>) {
  d.workspace.hashes = H
  return { branch: 'rumba/shop/123', checks: CHECKS, lock: { files: Object.keys(H), hashes: H, resetTo: 'sha1' }, since: 'sha1' }
}

describe('trialRuns', () => {
  it('offers nothing when the rumba sets no trial runs', () => {
    const d = makeDeps()
    expect(trialRuns(d, makeRumba({ verify: { test: 'npm test' } }), '/work', context(d))).toEqual({ task: {} })
  })

  it('offers nothing for an environment that is not docker', () => {
    const d = makeDeps()
    const rumba = makeRumba({ environment: { kind: 'vercel-preview', protected: [] }, verify: { trialRuns: 2 } })
    expect(trialRuns(d, rumba, '/work', context(d))).toEqual({ task: {} })
  })

  it('tells the task how many runs there are and what the project tests are', () => {
    const d = makeDeps()
    const t = trialRuns(d, trying(3), '/work', context(d))
    expect(t.task).toEqual({ trialRuns: 3, projectTestCommand: 'npm test' }); expect(t.trial).toBeTypeOf('function')
    expect(trialRuns(d, trying(1, null), '/work', context(d)).task).toEqual({ trialRuns: 1 })
  })

  it('runs the checks and the project tests on a snapshot of the working copy, and takes the environment down', async () => {
    const d = makeDeps(); d.environment.passes = () => true; d.environment.commandOutput = '12 tests passed'
    const { trial } = trialRuns(d, trying(), '/work', context(d))
    const r = await trial!(still)
    expect(r.exitCode).toBe(0)
    expect(r.output).toContain('Trial run 1 of 2'); expect(r.output).toContain('Check c1 (`npm test -- c1`): passed')
    expect(r.output).toContain('Project tests (`npm test`): passed'); expect(r.output).toContain('only that decides')
    expect(d.workspace.log).toEqual(['snapshot /work', 'detached snap1 /fake/detached/snap1', 'cleanup /fake/detached/snap1'])
    expect(d.environment.ups).toEqual([{ branch: 'rumba/shop/123', sha: 'snap1', role: 'after' }]); expect(d.environment.upWorkdirs).toEqual(['/fake/detached/snap1'])
    expect(d.environment.downs).toBe(1); expect(d.environment.commandsRun).toEqual(['npm test'])
    // A trial run never moves the branch and never commits.
    expect(d.workspace.commits).toEqual([]); expect(d.workspace.resets).toEqual([])
  })

  it('holds the sandbox still for the commit of the working copy, and for nothing else', async () => {
    const d = makeDeps(); d.environment.passes = () => true
    const held: string[] = []
    const holding: Still = async (fn) => {
      held.push('still'); const before = d.workspace.log.length
      try { return await fn() } finally { held.push(...d.workspace.log.slice(before), `ups ${d.environment.ups.length}`, 'moving') }
    }
    await trialRuns(d, trying(), '/work', context(d)).trial!(holding)
    expect(held).toEqual(['still', 'snapshot /work', 'ups 0', 'moving'])
    // The checkout of that commit, and everything after, happens while the agent's container runs again.
    expect(d.workspace.log.slice(1)).toEqual(['detached snap1 /fake/detached/snap1', 'cleanup /fake/detached/snap1'])
  })

  it('shows a failing check with its output, and still runs the project tests', async () => {
    const d = makeDeps(); d.environment.checkResults = [{ passed: false, exitCode: 1, output: "expected 'Jan' but got 'jan'" }]
    d.environment.commandResults = [{ exitCode: 1, output: '2 tests failed: they expect the old month labels' }]
    const r = await trialRuns(d, trying(), '/work', context(d)).trial!(still)
    expect(r.exitCode).toBe(1)
    expect(r.output).toContain('Check c1 (`npm test -- c1`): failed (exit 1)'); expect(r.output).toContain("expected 'Jan' but got 'jan'")
    expect(r.output).toContain('Project tests (`npm test`): failed (exit 1)'); expect(r.output).toContain('2 tests failed: they expect the old month labels')
    expect(d.environment.downs).toBe(1)
  })

  it('keeps known secrets out of what the agent is shown', async () => {
    const d = makeDeps({ secrets: ['s3cret-value'] }); d.environment.checkResults = [{ passed: false, output: 'token s3cret-value leaked' }]
    d.environment.commandResults = [{ exitCode: 1, output: 'again s3cret-value' }]
    const r = await trialRuns(d, trying(), '/work', context(d)).trial!(still)
    expect(r.output).not.toContain('s3cret-value'); expect(r.output).toContain('[redacted]')
  })

  it('brings no environment up on a working copy that changes a protected path, as a verification would not', async () => {
    const d = makeDeps(); d.environment.passes = () => true
    const c = context(d); d.workspace.changed = ['Dockerfile', '.github/workflows/ci.yml', 'src/a.ts']
    const rumba = makeRumba({ environment: { ...makeRumba().environment, protected: ['Dockerfile*'] }, verify: { test: 'npm test', trialRuns: 2 } })
    const r = await trialRuns(d, rumba, '/work', c).trial!(still)
    expect(r.exitCode).toBe(1)
    expect(r.output).toMatch(/protected paths: Dockerfile, \.github\/workflows\/ci\.yml\./); expect(r.output).toMatch(/ran nothing/); expect(r.output).toMatch(/Put them back as they were/)
    expect(r.output).not.toContain('src/a.ts')
    expect(d.environment.ups).toEqual([]); expect(d.environment.checksRun).toEqual([]); expect(d.environment.commandsRun).toEqual([])
    expect(d.workspace.log.at(-1)).toBe('cleanup /fake/detached/snap1')
  })

  it('brings no environment up for a fix whose working copy changes a locked check file', async () => {
    const d = makeDeps(); d.environment.passes = () => true
    const c = context(d); d.workspace.hashes = { 'tests/rumba/c1.test.ts': 'CHANGED' }
    const r = await trialRuns(d, trying(), '/work', c).trial!(still)
    expect(r.exitCode).toBe(1)
    expect(r.output).toMatch(/locked check files: tests\/rumba\/c1\.test\.ts\./); expect(r.output).toMatch(/ran nothing/); expect(r.output).toMatch(/Put them back as they were/)
    expect(d.environment.ups).toEqual([])
  })

  it('in a review round, runs a changed check and only says what Rumba will ask of it', async () => {
    const d = makeDeps(); d.environment.passes = () => true
    const c = { ...context(d), revise: true }; d.workspace.hashes = { 'tests/rumba/c1.test.ts': 'CHANGED' }
    const r = await trialRuns(d, trying(), '/work', c).trial!(still)
    // A reviewer may have asked for the change, so it is no failure and nothing is to be put back.
    expect(r.exitCode).toBe(0)
    expect(r.output).toMatch(/changes check files: tests\/rumba\/c1\.test\.ts\./); expect(r.output).toMatch(/only when a reviewer asked for it and you declare it in "checkChanges"/)
    expect(r.output).not.toMatch(/Put them back/)
    expect(d.environment.ups).toHaveLength(1); expect(d.environment.checksRun).toEqual(['c1'])
  })

  it('in a review round too, brings no environment up on a changed protected path', async () => {
    const d = makeDeps(); const c = { ...context(d), revise: true }; d.workspace.changed = ['.rumba/shop/rumba.yml']
    const r = await trialRuns(d, trying(), '/work', c).trial!(still)
    expect(r.exitCode).toBe(1); expect(r.output).toMatch(/protected paths: \.rumba\/shop\/rumba\.yml/); expect(d.environment.ups).toEqual([])
  })

  it('says that a command that could not run says nothing about the change', async () => {
    const d = makeDeps(); d.environment.checkResults = [{ passed: false, exitCode: 127, output: 'sh: 1: vitest: not found' }]
    d.environment.commandResults = [{ exitCode: 126, output: 'permission denied' }]
    const r = await trialRuns(d, trying(), '/work', context(d)).trial!(still)
    expect(r.exitCode).toBe(2)
    expect(r.output).toContain('Check c1 (`npm test -- c1`): could not run (exit 127)'); expect(r.output).toContain('vitest: not found')
    expect(r.output).toContain('Project tests (`npm test`): could not run (exit 126)'); expect(r.output).toMatch(/says nothing about your change/)
    expect(r.output).not.toMatch(/Every check passed/)
  })

  it('counts a real failure before a command that could not run', async () => {
    const d = makeDeps(); d.environment.checkResults = [{ passed: false, exitCode: 1, output: 'assertion failed' }]
    d.environment.commandResults = [{ exitCode: 127, output: 'npm: not found' }]
    const r = await trialRuns(d, trying(), '/work', context(d)).trial!(still)
    expect(r.exitCode).toBe(1); expect(r.output).toContain('1 of 1 checks failed')
  })

  it('refuses once the runs are used up, without touching the environment', async () => {
    const d = makeDeps(); d.environment.passes = () => true
    const { trial } = trialRuns(d, trying(1), '/work', context(d))
    expect((await trial!(still)).exitCode).toBe(0)
    const second = await trial!(still)
    expect(second.exitCode).toBe(2); expect(second.output).toMatch(/No trial runs are left/)
    expect(d.environment.ups).toHaveLength(1); expect(d.workspace.log.filter((l) => l.startsWith('snapshot'))).toHaveLength(1)
  })

  it('never throws: an environment that does not come up is reported to the agent', async () => {
    const d = makeDeps(); d.environment.upError = new InfrastructureError('Another Rumba process held the environment too long')
    const r = await trialRuns(d, trying(), '/work', context(d)).trial!(still)
    expect(r.exitCode).toBe(2); expect(r.output).toMatch(/could not be carried out.*Another Rumba process/s)
    expect(d.workspace.log).toEqual(['snapshot /work', 'detached snap1 /fake/detached/snap1', 'cleanup /fake/detached/snap1'])
  })

  it('never throws: a sandbox that cannot be held still means no commit and no environment', async () => {
    const d = makeDeps()
    const r = await trialRuns(d, trying(), '/work', context(d)).trial!(async () => { throw new Error('the container is gone') })
    expect(r.exitCode).toBe(2); expect(r.output).toContain('the container is gone')
    expect(d.environment.ups).toEqual([]); expect(d.workspace.log).toEqual([])
  })

  it('does not count a run that could not be carried out', async () => {
    const d = makeDeps(); d.environment.passes = () => true
    d.environment.upError = new Error('environment up failed (exit 1): the registry timed out')
    const { trial } = trialRuns(d, trying(1), '/work', context(d))
    const broken = await trial!(still)
    expect(broken.exitCode).toBe(2); expect(broken.output).toMatch(/Trial run 1 of 1 could not be carried out/); expect(broken.output).toMatch(/does not count/)
    d.environment.upError = null
    const again = await trial!(still)
    expect(again.exitCode).toBe(0); expect(again.output).toContain('Trial run 1 of 1')
    expect((await trial!(still)).output).toMatch(/No trial runs are left/)
  })

  it('stops trying after two runs that could not be carried out', async () => {
    const d = makeDeps(); d.environment.upError = new Error('environment up failed (exit 1)')
    const { trial } = trialRuns(d, trying(5), '/work', context(d))
    expect((await trial!(still)).output).toMatch(/could not be carried out/); expect((await trial!(still)).output).toMatch(/could not be carried out/)
    const third = await trial!(still)
    expect(third.exitCode).toBe(2); expect(third.output).toMatch(/Trial runs do not work in this call/)
    expect(d.workspace.log.filter((l) => l.startsWith('snapshot'))).toHaveLength(2)
  })

  it('says so when a check died of the machine, and does not blame the change', async () => {
    const d = makeDeps(); d.environment.checkResults = [{ passed: false, exitCode: 137, output: 'Killed', infrastructure: 'the machine ran out of memory' }]
    const r = await trialRuns(d, trying(), '/work', context(d)).trial!(still)
    expect(r.exitCode).toBe(2); expect(r.output).toMatch(/the machine ran out of memory/); expect(r.output).toMatch(/not your change/)
    expect(d.environment.commandsRun).toEqual([]); expect(d.environment.downs).toBe(1)
  })

  it('gives the environment the time the ticket has left', async () => {
    const d = makeDeps({ deadline: new Date('2026-01-01T00:05:00Z') }); d.environment.passes = () => true
    await trialRuns(d, trying(), '/work', context(d)).trial!(still)
    expect(d.environment.upTimeouts).toEqual([5 * 60_000])
  })
})

describe('trial runs in a fix attempt', () => {
  it('gives the fixing agent a trial that runs against its own working copy', async () => {
    const d = makeDeps(); d.agent.script.fix = { kind: 'fix', summary: 'fixed' }; d.workspace.hashes = H
    d.environment.passes = () => true
    const seen: string[] = []
    d.agent.onRun = async (task, workdir, trial) => {
      seen.push(`${task.kind} runs=${task.trialRuns} tests=${task.projectTestCommand}`)
      const r = await trial!(still)
      seen.push(`${r.exitCode} ${d.workspace.log.find((l) => l.startsWith('snapshot'))} from ${workdir}`)
    }
    const s = await build(d, trying(2), makeTicket(), failing(d))
    expect(s.state).toBe('verified')
    expect(seen).toEqual(['fix runs=2 tests=npm test', '0 snapshot /fake/1/rumba/shop/123 from /fake/1/rumba/shop/123'])
    // One environment for the trial run, taken down before the one of the verification comes up.
    expect(d.environment.ups.map((u) => u.sha)).toEqual(['snap1', 'sha1']); expect(d.environment.downs).toBe(2)
    expect(d.workspace.commits).toEqual(['fix: A ticket (#123)'])
  })

  it('gives no trial to a rumba that sets none', async () => {
    const d = makeDeps(); d.agent.script.fix = { kind: 'fix', summary: 'fixed' }; d.workspace.hashes = H
    d.environment.passes = () => true
    await build(d, makeRumba({ verify: { test: 'npm test' } }), makeTicket(), failing(d))
    expect(d.agent.trials).toEqual([undefined]); expect(d.agent.calls[0]!.trialRuns).toBeUndefined(); expect(d.agent.calls[0]!.projectTestCommand).toBeUndefined()
  })

  it('counts each attempt its own runs', async () => {
    const d = makeDeps(); d.agent.script.fix = { kind: 'fix', summary: 'try' }; d.workspace.hashes = H
    d.environment.passes = () => false
    const codes: number[] = []
    d.agent.onRun = async (_t, _w, trial) => { codes.push((await trial!(still)).exitCode, (await trial!(still)).exitCode) }
    const s = await build(d, trying(1), makeTicket(), failing(d))
    expect(s.state).toBe('fix_failed'); expect(codes).toEqual([1, 2, 1, 2])
  })
})

describe('trial runs in a review round', () => {
  it('gives the revising agent a trial too', async () => {
    const d = makeDeps(); d.workspace.hashes = H; d.environment.passes = () => true
    d.agent.script.revise = { kind: 'revise', summary: 'renamed', replies: [{ item: 1, reply: 'Done.' }] }
    d.agent.script['distill-lesson'] = { kind: 'distill-lesson', none: 'only this change' }
    const outputs: string[] = []
    d.agent.onRun = async (task, _w, trial) => { if (task.kind === 'revise') outputs.push((await trial!(still)).output) }
    const s = await revise(d, trying(2), makeTicket(), changesRequested(d))
    expect(s.state).toBe('pr_open'); expect(outputs).toHaveLength(1); expect(outputs[0]).toContain('Trial run 1 of 2')
    expect(d.agent.calls.find((c) => c.kind === 'revise')).toMatchObject({ trialRuns: 2, projectTestCommand: 'npm test' })
    expect(d.agent.calls.find((c) => c.kind === 'distill-lesson')?.trialRuns).toBeUndefined()
  })
})
