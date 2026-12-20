import { describe, expect, it } from 'vitest'
import { newState, transition } from '../../../src/core/states.js'
import { reproduce } from '../../../src/core/steps/reproduce.js'
import type { Still } from '../../../src/ports/trial.js'
import { makeDeps, makeRumba, makeTicket } from '../../../src/testing/fakes.js'

// The check files are locked once written, so the agent that writes them may ask for the
// project's own tests to judge them first: a format or lint rule they break would otherwise
// make every fix fail, since no fix may change them.

const still: Still = (fn) => fn()
type TrialOutcome = { exitCode: number; output: string }
const CHECKS = { kind: 'write-checks' as const, checks: [{ criterionId: 'c1', command: 'npm test -- c1', files: ['tests/acme/c1.test.ts'] }] }

const ready = (d: ReturnType<typeof makeDeps>) => ({
  ...transition(transition(newState('shop', d.clock()), 'triaged', d.clock()), 'criteria_ready', d.clock()), kind: 'bug' as const,
  criteria: [{ id: 'c1', text: 'C1', checkable: true }],
})

function writing(d: ReturnType<typeof makeDeps>, onTrial: (outcome: TrialOutcome) => void): void {
  d.agent.script['write-checks'] = CHECKS
  d.workspace.hashes = { 'tests/acme/c1.test.ts': 'h1' }
  d.agent.onRun = async (task, _w, trial) => { if (task.kind === 'write-checks') onTrial(await trial!(still)) }
}

describe('trial runs while the checks are written', () => {
  it("runs only the project's tests on the working copy, so the agent sees a format complaint about a check file", async () => {
    const d = makeDeps()
    d.environment.commandResults = [{ exitCode: 1, output: '[warn] tests/acme/c1.test.ts\nCode style issues found in the above file. Run Prettier with --write to fix.' }]
    const outcomes: TrialOutcome[] = []
    writing(d, (o) => outcomes.push(o))
    const s = await reproduce(d, makeRumba({ verify: { test: 'npm run format:check && npm test', trialRuns: 2 } }), makeTicket({ id: '123' }), ready(d))
    expect(s.state).toBe('checks_failing')
    expect(d.agent.calls[0]).toMatchObject({ kind: 'write-checks', trialRuns: 2, projectTestCommand: 'npm run format:check && npm test' })
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0]!.exitCode).toBe(1)
    expect(outcomes[0]!.output).toContain("Rumba ran the project's tests in the project's environment")
    expect(outcomes[0]!.output).toContain('Code style issues found')
    expect(outcomes[0]!.output).toContain('Your checks are meant to fail on this code')
    expect(outcomes[0]!.output).not.toContain('Check c1')
    // The trial ran on a snapshot as the code before the fix, then the before-run on the checks commit.
    expect(d.environment.ups).toEqual([
      { branch: 'rumba/shop/123', sha: 'snap1', role: 'before' },
      { branch: 'rumba/shop/123', sha: 'sha1', role: 'before' },
    ])
    expect(d.environment.commandsRun).toEqual(['npm run format:check && npm test'])
    expect(d.environment.downs).toBe(2)
  })

  it('brings no environment up on a working copy that changes a protected path, as in a fix', async () => {
    const d = makeDeps(); d.workspace.changed = ['docker-compose.yml']
    const outcomes: TrialOutcome[] = []
    writing(d, (o) => outcomes.push(o))
    const base = makeRumba({ verify: { test: 'npm test', trialRuns: 1 } })
    const rumba = { ...base, environment: { ...base.environment, protected: ['docker-compose*.y*ml'] } }
    // The commit afterwards is refused for the same path; only the trial run matters here.
    await reproduce(d, rumba, makeTicket(), ready(d)).catch(() => undefined)
    expect(outcomes[0]!.output).toContain('protected paths: docker-compose.yml')
    expect(d.environment.ups.filter((u) => u.sha.startsWith('snap'))).toEqual([])
  })

  it('offers no trial when the rumba has no project tests, since there would be nothing to run', async () => {
    const d = makeDeps(); d.agent.script['write-checks'] = CHECKS; d.workspace.hashes = { 'tests/acme/c1.test.ts': 'h1' }
    await reproduce(d, makeRumba({ verify: { trialRuns: 2 } }), makeTicket(), ready(d))
    expect(d.agent.trials).toEqual([undefined]); expect(d.agent.calls[0]!.trialRuns).toBeUndefined()
  })

  it('offers no trial when the rumba sets none, but still tells the agent which project tests must accept the check files', async () => {
    const d = makeDeps(); d.agent.script['write-checks'] = CHECKS; d.workspace.hashes = { 'tests/acme/c1.test.ts': 'h1' }
    await reproduce(d, makeRumba({ verify: { test: 'npm test' } }), makeTicket(), ready(d))
    expect(d.agent.trials).toEqual([undefined])
    expect(d.agent.calls[0]!.trialRuns).toBeUndefined(); expect(d.agent.calls[0]!.projectTestCommand).toBe('npm test')
  })
})
