// Live runs: the checks of an earlier ticket were merged as tests/rumba/c1.test.ts. The next
// ticket's agent gave its check the same name, so the earlier test was replaced in the new pull
// request, and the relocation then took the ticket's own check for a file that was there before.
//
// Checks never change a file the base commit has. These tests run on a real git repository.
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { execa } from 'execa'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GitWorkspace } from '../../src/adapters/workspace/git.js'
import { newState, transition } from '../../src/core/states.js'
import { build } from '../../src/core/steps/build.js'
import { relocateChecks } from '../../src/core/steps/relocateChecks.js'
import { reproduce } from '../../src/core/steps/reproduce.js'
import type { TicketState } from '../../src/core/types.js'
import { AgentError, type AgentTask } from '../../src/ports/agent.js'
import type { Deps } from '../../src/ports/deps.js'
import type { Trial } from '../../src/ports/trial.js'
import { type FakeDeps, makeDeps, makeRumba, makeTicket } from '../../src/testing/fakes.js'

const OLD = 'tests/rumba/c1.test.ts'
const HELPER = 'tests/helpers/cart.ts'
const LOGO = 'assets/logo.bin'
const OWN = 'tests/cart-discount/applies-the-discount-once.test.ts'
const MOVED = 'tests/cart/discount.test.ts'
const BRANCH = 'rumba/shop/123'
const OLD_TEXT = "import { expect, it } from 'vitest'\n\nit('ships to every country', () => {\n  expect(1).toBe(1)\n})\n"
const OWN_TEXT = "import { expect, it } from 'vitest'\nimport { total } from '../../src/cart'\n\nit('applies the discount once', () => {\n  expect(total(100)).toBe(90)\n})\n"

async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await execa('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'init.defaultBranch=main', ...args], { cwd, stdin: 'ignore', stripFinalNewline: false })
  return r.stdout
}

async function write(dir: string, rel: string, content: string | Buffer): Promise<void> {
  const file = path.join(dir, rel)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, content)
}

// Each test runs many git commands, which take seconds on a busy machine.
describe('checks written for a ticket never change a file of the base commit', { timeout: 60_000 }, () => {
  let root: string
  let clone: string
  let ws: GitWorkspace
  let d: FakeDeps
  let deps: Deps

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'rumba-overwrite-test-')))
    const remote = path.join(root, 'remote.git')
    await mkdir(remote)
    await git(remote, 'init', '-q', '--bare')
    await git(root, 'clone', '-q', remote, 'clone')
    clone = path.join(root, 'clone')
    await write(clone, OLD, OLD_TEXT)
    await write(clone, HELPER, 'export const cart = []\n')
    await write(clone, LOGO, Buffer.from([0xff, 0xfe, 0x00]))
    await write(clone, 'src/cart.ts', 'export const total = (n: number) => n\n')
    await git(clone, 'add', '-A')
    await git(clone, 'commit', '-q', '-m', 'initial')
    await git(clone, 'push', '-q', 'origin', 'HEAD:refs/heads/main')
    await git(clone, 'fetch', '-q', 'origin')
    ws = new GitWorkspace({ repoRoot: clone, defaultBranch: 'main' })
    d = makeDeps()
    deps = { ...d, workspace: ws }
  })

  afterEach(async () => {
    await ws.cleanupAll()
    await rm(root, { recursive: true, force: true })
  })

  const ticket = makeTicket({ id: '123' })
  const ready = (): TicketState => ({
    ...transition(transition(newState('shop', d.clock()), 'triaged', d.clock()), 'criteria_ready', d.clock()), kind: 'bug',
    criteria: [{ id: 'c1', text: 'The discount applies once', checkable: true }],
  })
  const checkIn = (file: string) => ({ kind: 'write-checks' as const, checks: [{ criterionId: 'c1', command: `npx vitest run ${file}`, files: [file] }] })
  type Work = (workdir: string, task: AgentTask, trial?: Trial) => Promise<void>
  /** What the agent does in each write-checks call, in order; the last one repeats. */
  const writing = (...works: Work[]): void => {
    let n = 0
    d.agent.onRun = async (task, workdir, trial) => {
      if (task.kind === 'write-checks') await works[Math.min(n++, works.length - 1)]!(workdir, task, trial)
    }
  }
  const at = (file: string) => git(clone, 'show', `${BRANCH}:${file}`)

  it('asks again when the check took the name of an existing test, and keeps that test', async () => {
    d.agent.script['write-checks'] = [checkIn(OLD), checkIn(OWN)]
    let leftover: string | undefined
    writing(
      (w) => write(w, OLD, OWN_TEXT),
      async (w) => { leftover = await readFile(path.join(w, OLD), 'utf8'); await write(w, OWN, OWN_TEXT) },
    )
    const s = await reproduce(deps, makeRumba(), ticket, ready())
    expect(s.state).toBe('checks_failing')
    expect(await at(OLD)).toBe(OLD_TEXT)
    expect(await at(OWN)).toBe(OWN_TEXT)
    expect(s.checks.flatMap((c) => c.files)).toEqual([OWN])
    expect(Object.keys(s.checkHashes)).toEqual([OWN])
    // The second call starts from the base commit again, and is told what was wrong.
    expect(leftover).toBe(OLD_TEXT)
    expect(d.agent.calls).toHaveLength(2)
    expect(d.agent.calls[0]!.failures).toBeUndefined()
    expect(d.agent.calls[1]!.failures).toEqual([{ criterionId: 'guard', output: expect.stringContaining(OLD) }])
  })

  it.each<[string, string, Work]>([
    ['overwrites a test', OLD, (w) => write(w, OLD, OWN_TEXT)],
    ['edits a file it did not declare', HELPER, async (w) => { await write(w, OWN, OWN_TEXT); await write(w, HELPER, 'export const cart = [1]\n') }],
    ['overwrites a file that is not text', LOGO, async (w) => { await write(w, OWN, OWN_TEXT); await write(w, LOGO, 'x') }],
    ['deletes a test', OLD, async (w) => { await write(w, OWN, OWN_TEXT); await rm(path.join(w, OLD)) }],
    ['puts a folder where a test was', OLD, async (w) => { await write(w, OWN, OWN_TEXT); await rm(path.join(w, OLD)); await write(w, `${OLD}/x.test.ts`, OWN_TEXT) }],
  ])('stops, running nothing, when the agent %s every time', async (_what, file, work) => {
    d.agent.script['write-checks'] = checkIn(file === OLD ? OLD : OWN)
    writing(work)
    const err = await reproduce(deps, makeRumba(), ticket, ready()).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AgentError)
    expect((err as Error).message).toContain(file)
    expect(d.agent.calls).toHaveLength(2)
    expect(d.environment.ups).toEqual([])
    // Nothing of it stays on the branch.
    expect(await git(clone, 'diff', '--name-only', 'origin/main', BRANCH)).toBe('')
  })

  it('lets a check use an existing file it leaves as it is', async () => {
    d.agent.script['write-checks'] = { kind: 'write-checks', checks: [{ criterionId: 'c1', command: `npx vitest run ${OWN}`, files: [OWN, HELPER] }] }
    writing((w) => write(w, OWN, OWN_TEXT))
    expect((await reproduce(deps, makeRumba(), ticket, ready())).state).toBe('checks_failing')
    expect(d.agent.calls).toHaveLength(1)
  })

  it('tells the agent in a trial run, before any environment comes up', async () => {
    d.agent.script['write-checks'] = [checkIn(OLD), checkIn(OWN)]
    let said = ''
    writing(
      async (w, _t, trial) => { await write(w, OLD, OWN_TEXT); said = (await trial!((fn) => fn())).output },
      (w) => write(w, OWN, OWN_TEXT),
    )
    await reproduce(deps, makeRumba({ verify: { test: 'npm test', trialRuns: 1 } }), ticket, ready())
    expect(said).toContain('Rumba ran nothing')
    expect(said).toContain(OLD)
    expect(d.environment.ups).toHaveLength(1)
  })

  it("moves the ticket's own checks into the project's tests, next to an earlier ticket's", async () => {
    d.agent.script['write-checks'] = [checkIn(OLD), checkIn(OWN)]
    d.agent.script.fix = { kind: 'fix', summary: 'fixed' }
    d.agent.script['relocate-checks'] = { kind: 'relocate-checks', moves: [{ from: OWN, to: MOVED }], checks: checkIn(MOVED).checks }
    let writes = 0
    d.agent.onRun = async (task, w) => {
      if (task.kind === 'write-checks') await write(w, writes++ === 0 ? OLD : OWN, OWN_TEXT)
      if (task.kind === 'fix') await write(w, 'src/cart.ts', 'export const total = (n: number) => n * 0.9\n')
      if (task.kind === 'relocate-checks') { await rm(path.join(w, OWN)); await write(w, MOVED, OWN_TEXT) }
    }
    const fixed = await build(deps, makeRumba(), ticket, await reproduce(deps, makeRumba(), ticket, ready()))
    const s = await relocateChecks(deps, makeRumba(), ticket, fixed)
    expect(s.relocation?.reason).toBeUndefined()
    expect(s.relocation?.status).toBe('relocated')
    expect((await git(clone, 'diff', '--name-status', '--no-renames', 'origin/main', BRANCH)).trim().split('\n')).toEqual(['M\tsrc/cart.ts', `A\t${MOVED}`])
  })

  it("lets a ticket write its own check files again when it starts over, old names included", async () => {
    const own = 'tests/rumba/c2.test.ts'
    d.agent.script['write-checks'] = checkIn(own)
    writing((w) => write(w, own, OWN_TEXT))
    expect((await reproduce(deps, makeRumba(), ticket, ready())).state).toBe('checks_failing')
    // The branch now holds the file; the base commit does not.
    const s = await reproduce(deps, makeRumba(), ticket, ready())
    expect(s.state).toBe('checks_failing')
    expect(d.agent.calls).toHaveLength(2)
    d.agent.script.fix = { kind: 'fix', summary: 'fixed' }
    d.agent.onRun = async (_t, w) => { await write(w, 'src/cart.ts', 'export const total = (n: number) => n * 0.9\n') }
    expect((await build(deps, makeRumba(), ticket, s)).state).toBe('verified')
  })
})
