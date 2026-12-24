import type { RumbaConfig } from '../../config/load.js'
import type { AgentTask } from '../../ports/agent.js'
import type { Deps } from '../../ports/deps.js'
import type { EnvHandle } from '../../ports/environment.js'
import type { Still, Trial } from '../../ports/trial.js'
import { timeLeft } from '../budget.js'
import { changedChecks, overwrittenReason, protectedViolations } from '../guards.js'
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
  /**
   * The checks are being written: Rumba does not know them yet and nothing is locked, so a
   * trial run runs only the project's tests, which show whether the project's own format, lint
   * and type rules accept the check files before they are locked.
   */
  writingChecks?: boolean
}

type Outcome = { exitCode: number; output: string }

const ADVICE = 'This is advice to you. Rumba verifies the change again after you finish, and only that decides.'
/** Exit codes of a command that could not execute (126) or was not found (127): they say nothing about the change. */
const COULD_NOT_RUN = [126, 127]
/** After this many runs that could not be carried out in one call, no more are tried. */
const MAX_BROKEN = 2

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
  // With no checks known yet, a run without the project's tests would run nothing.
  if (c.writingChecks === true && rumba.verify.test === undefined) return { task: {} }
  let used = 0
  /** Runs that could not be carried out. They are not counted as used, but only MAX_BROKEN are tried. */
  let broken = 0
  const trial: Trial = async (still) => {
    if (used >= max) {
      return { exitCode: 2, output: `No trial runs are left for this call: all ${max} are used. Finish the change as well as you can. Rumba verifies it after you finish.` }
    }
    if (broken >= MAX_BROKEN) {
      return { exitCode: 2, output: `Trial runs do not work in this call: ${broken} could not be carried out. Finish the change without them. Rumba verifies it after you finish.` }
    }
    const title = `Trial run ${used + 1} of ${max}`
    try {
      const outcome = await run(deps, rumba, workdir, c, still, title)
      used += 1
      return outcome
    } catch (e) {
      broken += 1
      const why = cleanOutput(e instanceof Error ? e.message : String(e), deps.secrets, MAX_REASON)
      return { exitCode: 2, output: `${title} could not be carried out, so it says nothing about your change and does not count as one of your runs:\n${why}\n\n${ADVICE}` }
    }
  }
  return { task: { trialRuns: max, ...(rumba.verify.test === undefined ? {} : { projectTestCommand: rumba.verify.test }) }, trial }
}

/**
 * One trial run, isolated as a verification is: the working copy is committed apart from the
 * branch while nothing can write to it, that commit is checked out fresh, and the environment
 * comes up on the checkout, runs every check and the project's tests, and goes down again.
 * As in a verification, no environment comes up on a change Rumba would reject unseen.
 */
async function run(deps: Deps, rumba: RumbaConfig, workdir: string, c: TrialContext, still: Still, title: string): Promise<Outcome> {
  // Only the commit needs the sandbox held still; the checkout is made from the commit.
  const sha = await still(() => deps.workspace.snapshot(workdir))
  const checkout = await deps.workspace.checkoutDetached(sha)
  try {
    const guard = await guards(deps, rumba, checkout, c)
    if (guard.refused.length > 0) {
      return { exitCode: 1, output: [`${title}: Rumba ran nothing, because it rejects a change like the one in your working copy before it runs anything.`, ...guard.refused, ADVICE].join('\n\n') }
    }
    const handle = await deps.environment.up({ branch: c.branch, sha, role: c.writingChecks === true ? 'before' : 'after', timeoutMs: timeLeft(deps) }, checkout)
    try {
      return await report(deps, rumba, c, handle, title, guard.notes)
    } finally {
      await downQuietly(deps.environment, handle)
    }
  } finally {
    await cleanupQuietly(deps.workspace, checkout)
  }
}

/**
 * What Rumba's verification rejects before it runs anything, judged the same way here.
 * `refused`: a protected path changed, or, in a fix, a locked check file, or, while the checks
 * are written, a file that was already in the repository; no environment comes
 * up on such a working copy, in a trial run either. `notes`: in a review round a reviewer may
 * have asked for a check to change, so a changed check runs, and the agent is told what Rumba
 * will ask of it.
 */
async function guards(deps: Deps, rumba: RumbaConfig, checkout: string, c: TrialContext): Promise<{ refused: string[]; notes: string[] }> {
  const refused: string[] = []
  const notes: string[] = []
  const changed = await deps.workspace.changedFiles(checkout, c.since)
  const touched = protectedViolations(changed, rumba.environment.protected)
  if (touched.length > 0) refused.push(`Your working copy changes protected paths: ${touched.join(', ')}. Put them back as they were.`)
  if (c.writingChecks === true) {
    const overwritten = await deps.workspace.existingAt(checkout, c.since, changed)
    if (overwritten.length > 0) refused.push(`${overwrittenReason(overwritten)} Put them back as they were, and write each check in a new file of its own.`)
  }
  const edited = changedChecks(c.lock.hashes, await deps.workspace.hashFiles(checkout, c.lock.files))
  if (edited.length > 0 && c.revise === true) {
    notes.push(`Note: your working copy changes check files: ${edited.join(', ')}. Rumba keeps such a change only when a reviewer asked for it and you declare it in "checkChanges".`)
  } else if (edited.length > 0) {
    refused.push(`Your working copy changes or deletes locked check files: ${edited.join(', ')}. Put them back as they were.`)
  }
  return { refused, notes }
}

async function report(deps: Deps, rumba: RumbaConfig, c: TrialContext, handle: EnvHandle, title: string, notes: string[]): Promise<Outcome> {
  const whatRan = c.writingChecks === true ? "the project's tests" : `the checks${rumba.verify.test === undefined ? '' : " and the project's tests"}`
  const parts = [`${title}: Rumba ran ${whatRan} in the project's environment, against your working copy as it was when you asked.`]
  const machine = (what: string, why: string, output: string): Outcome => ({
    exitCode: 2,
    output: [...parts, `${what} died of the machine, not your change (${why}), so this run says nothing about your change.${output === '' ? '' : `\n${output}`}`, ADVICE].join('\n\n'),
  })

  const max = checkOutputMax(c.checks.length)
  type Result = 'passed' | 'failed' | 'not run'
  /** How one command did, and what to say of it. A command that could not execute, or was not found, did not run. */
  const judge = (name: string, exitCode: number, output: string): { result: Result; text: string } => {
    if (exitCode === 0) return { result: 'passed', text: `${name}: passed` }
    if (COULD_NOT_RUN.includes(exitCode)) return { result: 'not run', text: `${name}: could not run (exit ${exitCode}). A command that cannot run says nothing about your change.\n${output}` }
    return { result: 'failed', text: `${name}: failed (exit ${exitCode})\n${output}` }
  }

  const checks: Result[] = []
  for (const check of c.checks) {
    const r = await deps.environment.runCheck(handle, check)
    const output = cleanOutput(r.output, deps.secrets, max)
    const name = `Check ${check.criterionId} (\`${check.command}\`)`
    if (!r.passed && r.infrastructure) return machine(name, r.infrastructure, output)
    const judged = judge(name, r.passed ? 0 : r.exitCode === 0 ? 1 : r.exitCode, output)
    checks.push(judged.result)
    parts.push(judged.text)
  }

  let tests: Result | 'none' = 'none'
  if (rumba.verify.test !== undefined) {
    const ran = await deps.environment.runCommand(handle, rumba.verify.test)
    if (ran !== null) {
      const output = cleanOutput(ran.output, deps.secrets, MAX_TEST_OUTPUT)
      const name = `Project tests (\`${rumba.verify.test}\`)`
      if (ran.exitCode !== 0 && ran.infrastructure) return machine(name, ran.infrastructure, output)
      const judged = judge(name, ran.exitCode, output)
      tests = judged.result
      parts.push(judged.text)
    }
  }

  parts.push(...notes)
  const count = (r: Result): number => checks.filter((x) => x === r).length
  if (c.writingChecks === true) {
    parts.push(`Result: the project's tests ${tests === 'none' ? 'did not run' : tests}. Your checks are meant to fail on this code, so a failure of their own is expected; look above for any complaint of the project's format, lint or type checks about a check file, and fix it. ${ADVICE}`)
    return { exitCode: tests === 'failed' ? 1 : tests === 'passed' ? 0 : 2, output: parts.join('\n\n') }
  }
  const ofChecks = count('failed') > 0 ? `${count('failed')} of ${checks.length} checks failed`
    : count('not run') > 0 ? `${count('not run')} of ${checks.length} checks could not run`
      : 'Every check passed'
  const ofTests = tests === 'none' ? '' : tests === 'not run' ? ", and the project's tests could not run" : `, and the project's tests ${tests}`
  parts.push(`Result: ${ofChecks}${ofTests}. ${ADVICE}`)
  const all = [...checks, ...(tests === 'none' ? [] : [tests])]
  return { exitCode: all.includes('failed') ? 1 : all.includes('not run') ? 2 : 0, output: parts.join('\n\n') }
}
