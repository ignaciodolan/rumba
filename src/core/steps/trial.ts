import type { RumbaConfig } from '../../config/load.js'
import type { AgentTask } from '../../ports/agent.js'
import type { Deps } from '../../ports/deps.js'
import type { EnvHandle } from '../../ports/environment.js'
import type { Still, Trial } from '../../ports/trial.js'
import { timeLeft } from '../budget.js'
import { changedChecks, protectedViolations } from '../guards.js'
import { checkOutputMax, cleanOutput } from '../redact.js'
import type { Check } from '../types.js'
import { cleanupQuietly, downQuietly } from './teardown.js'

/** The most of the project tests' output a trial run shows: its end, which says most about a failure. */
const MAX_TEST_OUTPUT = 12_000
const MAX_REASON = 2000

/** What a trial run needs to know about the attempt it serves. */
export interface TrialContext {
  /** The fix branch. The environment's host commands run in checkouts of the commit it started from. */
  branch: string
  checks: Check[]
  /** The check files and the hashes they must keep. */
  lock: { files: string[]; hashes: Record<string, string> }
  /** The commit a protected path must not differ from. */
  since: string
  /** A review round, where a reviewer may ask for a check to change. */
  revise?: boolean
}

type Outcome = { exitCode: number; output: string }

const ADVICE = 'This is advice to you. Rumba verifies the change again after you finish, and only that decides.'

/**
 * Trial runs for one fix or revise call, when the rumba allows them (`verify.trial_runs`) and
 * its environment can run commands: what the task says about them, and the trial the agent may
 * call. Without them, an empty task part and no trial, so the call is as it always was.
 *
 * A trial run changes nothing that decides the ticket: it commits nothing on the branch,
 * records nothing on the ticket and costs no fix attempt. Its time is the ticket's.
 */
export function trialRuns(deps: Deps, rumba: RumbaConfig, workdir: string, c: TrialContext): { task: Pick<AgentTask, 'trialRuns' | 'projectTestCommand'>; trial?: Trial } {
  const max = rumba.verify.trialRuns ?? 0
  if (max <= 0 || rumba.environment.kind !== 'docker') return { task: {} }
  let used = 0
  const trial: Trial = async (still) => {
    if (used >= max) {
      return { exitCode: 2, output: `No trial runs are left for this call: all ${max} are used. Finish the change as well as you can. Rumba verifies it after you finish.` }
    }
    used += 1
    const title = `Trial run ${used} of ${max}`
    try {
      return await run(deps, rumba, workdir, c, still, title)
    } catch (e) {
      const why = cleanOutput(e instanceof Error ? e.message : String(e), deps.secrets, MAX_REASON)
      return { exitCode: 2, output: `${title} could not be carried out, so it says nothing about your change:\n${why}\n\n${ADVICE}` }
    }
  }
  return { task: { trialRuns: max, ...(rumba.verify.test === undefined ? {} : { projectTestCommand: rumba.verify.test }) }, trial }
}

/**
 * One trial run, isolated as a verification is: the working copy is committed apart from the
 * branch while nothing can write to it, that commit is checked out fresh, and the environment
 * comes up on the checkout, runs every check and the project's tests, and goes down again.
 */
async function run(deps: Deps, rumba: RumbaConfig, workdir: string, c: TrialContext, still: Still, title: string): Promise<Outcome> {
  const snapshot = await still(() => deps.workspace.snapshot(workdir))
  try {
    const notes = await guardNotes(deps, rumba, snapshot.workdir, c)
    const handle = await deps.environment.up({ branch: c.branch, sha: snapshot.sha, role: 'after', timeoutMs: timeLeft(deps) }, snapshot.workdir)
    try {
      return await report(deps, rumba, c, handle, title, notes)
    } finally {
      await downQuietly(deps.environment, handle)
    }
  } finally {
    await cleanupQuietly(deps.workspace, snapshot.workdir)
  }
}

/** What Rumba's verification would reject before it ran anything, said now so the agent can undo it. */
async function guardNotes(deps: Deps, rumba: RumbaConfig, snapshotDir: string, c: TrialContext): Promise<string[]> {
  const notes: string[] = []
  const edited = changedChecks(c.lock.hashes, await deps.workspace.hashFiles(snapshotDir, c.lock.files))
  if (edited.length > 0) {
    const unless = c.revise === true ? ' unless a reviewer asked for it and you declare it in "checkChanges"' : ''
    notes.push(`Your working copy changes or deletes locked check files: ${edited.join(', ')}. Rumba rejects a change that does so${unless}. Put them back as they were.`)
  }
  const touched = protectedViolations(await deps.workspace.changedFiles(snapshotDir, c.since), rumba.environment.protected)
  if (touched.length > 0) notes.push(`Your working copy changes protected paths: ${touched.join(', ')}. Rumba rejects a change that does so. Put them back as they were.`)
  return notes
}

async function report(deps: Deps, rumba: RumbaConfig, c: TrialContext, handle: EnvHandle, title: string, notes: string[]): Promise<Outcome> {
  const parts = [`${title}: Rumba ran the checks${rumba.verify.test === undefined ? '' : " and the project's tests"} in the project's environment, against your working copy as it is now.`]
  const machine = (what: string, why: string, output: string): Outcome => ({
    exitCode: 2,
    output: [...parts, `${what} died of the machine, not your change (${why}), so this run says nothing about your change.${output === '' ? '' : `\n${output}`}`, ADVICE].join('\n\n'),
  })

  const max = checkOutputMax(c.checks.length)
  let failed = 0
  for (const check of c.checks) {
    const r = await deps.environment.runCheck(handle, check)
    const output = cleanOutput(r.output, deps.secrets, max)
    const name = `Check ${check.criterionId} (\`${check.command}\`)`
    if (!r.passed && r.infrastructure) return machine(name, r.infrastructure, output)
    if (r.passed) {
      parts.push(`${name}: passed`)
    } else {
      failed += 1
      parts.push(`${name}: failed (exit ${r.exitCode})\n${output}`)
    }
  }

  let tests: 'passed' | 'failed' | 'none' = 'none'
  if (rumba.verify.test !== undefined) {
    const ran = await deps.environment.runCommand(handle, rumba.verify.test)
    if (ran !== null) {
      const output = cleanOutput(ran.output, deps.secrets, MAX_TEST_OUTPUT)
      const name = `Project tests (\`${rumba.verify.test}\`)`
      if (ran.exitCode !== 0 && ran.infrastructure) return machine(name, ran.infrastructure, output)
      tests = ran.exitCode === 0 ? 'passed' : 'failed'
      parts.push(tests === 'passed' ? `${name}: passed` : `${name}: failed (exit ${ran.exitCode})\n${output}`)
    }
  }

  parts.push(...notes)
  const checks = failed === 0 ? `Every check passed` : `${failed} of ${c.checks.length} checks failed`
  const and = tests === 'none' ? '' : tests === 'passed' ? ", and the project's tests passed" : ", and the project's tests failed"
  parts.push(`Result: ${checks}${and}. ${ADVICE}`)
  const ok = failed === 0 && tests !== 'failed' && notes.length === 0
  return { exitCode: ok ? 0 : 1, output: parts.join('\n\n') }
}
