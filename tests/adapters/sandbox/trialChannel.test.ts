import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { execa } from 'execa'
import { afterEach, describe, expect, it } from 'vitest'
import { openTrialChannel, type TrialChannel } from '../../../src/adapters/sandbox/trialChannel.js'
import { TRIAL_COMMAND, type Still, type Trial } from '../../../src/ports/trial.js'

const still: Still = (fn) => fn()
let open: TrialChannel[] = []

async function channel(trial: Trial, held: Still = still): Promise<TrialChannel> {
  const c = await openTrialChannel({ trial, still: held, pollMs: 5 })
  open.push(c)
  return c
}

function dirs(c: TrialChannel): { ask: string; answers: string; script: string } {
  const at = (target: string) => c.mounts.find((m) => m.target === target)!.source
  return { ask: at('/rumba/ask'), answers: at('/rumba/answers'), script: at(`/usr/local/bin/${TRIAL_COMMAND}`) }
}

async function until(done: () => boolean | Promise<boolean>, ms = 3000): Promise<void> {
  const end = Date.now() + ms
  while (!(await done())) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 5))
  }
}

/** Runs the real script as the sandbox would, with its two folders pointed at the channel's. */
function runScript(c: TrialChannel) {
  const d = dirs(c)
  return execa('sh', [d.script], { env: { RUMBA_ASK_DIR: d.ask, RUMBA_ANSWERS_DIR: d.answers }, reject: false, all: true, stdin: 'ignore' })
}

afterEach(async () => {
  for (const c of open) await c.close()
  open = []
})

describe('openTrialChannel', () => {
  it('gives the container a folder to ask in, a read-only folder of answers and the command, read-only', async () => {
    const c = await channel(async () => ({ exitCode: 0, output: '' }))
    expect(c.mounts.map((m) => `${m.target}${m.readOnly === true ? ':ro' : ''}`)).toEqual(['/rumba/ask', '/rumba/answers:ro', `/usr/local/bin/${TRIAL_COMMAND}:ro`])
    const d = dirs(c)
    expect((await stat(d.script)).mode & 0o111).not.toBe(0)
    // The answers are not inside the folder the container can write to.
    expect(path.relative(d.ask, d.answers).startsWith('..')).toBe(true); expect(path.relative(d.ask, d.script).startsWith('..')).toBe(true)
  })

  it('answers a request with what the trial returned', async () => {
    const stills: Still[] = []
    const c = await channel(async (s) => { stills.push(s); return { exitCode: 1, output: 'Check c1: failed' } })
    const d = dirs(c)
    await writeFile(path.join(d.ask, '1.ask'), '')
    await until(() => existsSync(path.join(d.answers, '1.code')))
    expect(await readFile(path.join(d.answers, '1.out'), 'utf8')).toBe('Check c1: failed\n'); expect(await readFile(path.join(d.answers, '1.code'), 'utf8')).toBe('1')
    expect(stills).toEqual([still])
  })

  it('answers one request at a time, in order', async () => {
    const order: string[] = []
    let release: () => void = () => {}
    const c = await channel(async () => {
      const n = order.filter((o) => o.startsWith('start')).length + 1
      order.push(`start ${n}`)
      if (n === 1) await new Promise<void>((r) => { release = r })
      order.push(`end ${n}`)
      return { exitCode: 0, output: `run ${n}` }
    })
    const d = dirs(c)
    await writeFile(path.join(d.ask, '2.ask'), ''); await writeFile(path.join(d.ask, '1.ask'), '')
    await until(() => order.length === 1)
    await new Promise((r) => setTimeout(r, 30))
    expect(order).toEqual(['start 1'])
    release()
    await until(() => existsSync(path.join(d.answers, '2.code')))
    expect(order).toEqual(['start 1', 'end 1', 'start 2', 'end 2'])
    expect(await readFile(path.join(d.answers, '1.out'), 'utf8')).toBe('run 1\n'); expect(await readFile(path.join(d.answers, '2.out'), 'utf8')).toBe('run 2\n')
  })

  it('takes a request by its name alone, and nothing else in the folder as one', async () => {
    let runs = 0
    const c = await channel(async () => ({ exitCode: 0, output: `run ${++runs}` }))
    const d = dirs(c)
    // Whatever the container puts there is never opened: a link to a file of the host is only a name.
    await symlink('/etc/hosts', path.join(d.ask, '1.ask'))
    for (const name of ['x.ask', '0.ask', '1000.ask', '2.ask.tmp', '1.seen', '.ask', '-1.ask', '3 .ask']) await writeFile(path.join(d.ask, name), 'junk')
    await mkdir(path.join(d.ask, 'sub')); await writeFile(path.join(d.ask, 'sub', '2.ask'), '')
    await until(() => existsSync(path.join(d.answers, '1.code')))
    await new Promise((r) => setTimeout(r, 40))
    expect(runs).toBe(1); expect((await readdir(d.answers)).sort()).toEqual(['1.code', '1.out'])
    expect(await readFile(path.join(d.answers, '1.out'), 'utf8')).toBe('run 1\n')
  })

  it('answers with exit code 2 when the trial throws, and goes on answering', async () => {
    let n = 0
    const c = await channel(async () => { if (++n === 1) throw new Error('boom'); return { exitCode: 0, output: 'fine' } })
    const d = dirs(c)
    await writeFile(path.join(d.ask, '1.ask'), ''); await writeFile(path.join(d.ask, '2.ask'), '')
    await until(() => existsSync(path.join(d.answers, '2.code')))
    expect(await readFile(path.join(d.answers, '1.code'), 'utf8')).toBe('2'); expect(await readFile(path.join(d.answers, '1.out'), 'utf8')).toContain('boom')
    expect(await readFile(path.join(d.answers, '2.code'), 'utf8')).toBe('0')
  })

  it('never writes another exit code than 0, 1 or 2', async () => {
    const c = await channel(async () => ({ exitCode: 137, output: '' }))
    const d = dirs(c)
    await writeFile(path.join(d.ask, '1.ask'), '')
    await until(() => existsSync(path.join(d.answers, '1.code')))
    expect(await readFile(path.join(d.answers, '1.code'), 'utf8')).toBe('2')
  })

  it('writes an answer it could not write at first, without running the trial again', async () => {
    let runs = 0
    const c = await channel(async () => ({ exitCode: 0, output: `run ${++runs}` }))
    const d = dirs(c)
    // Rumba cannot write the answer for now (a full disk, say).
    const drafts = path.join(path.dirname(d.answers), 'drafts')
    await chmod(drafts, 0o500)
    await writeFile(path.join(d.ask, '1.ask'), '')
    await until(() => runs === 1)
    await new Promise((r) => setTimeout(r, 40))
    expect(existsSync(path.join(d.answers, '1.code'))).toBe(false)
    await chmod(drafts, 0o700)
    await until(() => existsSync(path.join(d.answers, '1.code')))
    expect(await readFile(path.join(d.answers, '1.out'), 'utf8')).toBe('run 1\n'); expect(runs).toBe(1)
  })

  it('on close, waits for the trial that is running, starts no other, and removes its folders', async () => {
    let release: () => void = () => {}
    let runs = 0
    let ended = false
    const c = await channel(async () => { runs += 1; await new Promise<void>((r) => { release = r }); ended = true; return { exitCode: 0, output: '' } })
    const d = dirs(c)
    await writeFile(path.join(d.ask, '1.ask'), ''); await writeFile(path.join(d.ask, '2.ask'), '')
    await until(() => runs === 1)
    let closed = false
    const closing = c.close().then(() => { closed = true })
    await new Promise((r) => setTimeout(r, 30))
    expect(closed).toBe(false)
    release()
    await closing
    expect(ended).toBe(true); expect(runs).toBe(1)
    expect(existsSync(d.ask)).toBe(false); expect(existsSync(d.answers)).toBe(false); expect(existsSync(path.dirname(d.ask))).toBe(false)
  })
})

describe(`the ${TRIAL_COMMAND} command`, () => {
  it('asks, waits, prints the answer and exits with its code', async () => {
    const c = await channel(async () => ({ exitCode: 1, output: 'Trial run 1 of 2\nCheck c1: failed (exit 1)' }))
    const r = await runScript(c)
    expect(r.exitCode).toBe(1)
    expect(r.all).toContain('Asked Rumba for a trial run'); expect(r.all).toContain('Trial run 1 of 2\nCheck c1: failed (exit 1)')
  })

  it('exits with 0 when the trial passed, and starts a new run each time it is called again', async () => {
    let runs = 0
    const c = await channel(async () => ({ exitCode: 0, output: `run ${++runs}` }))
    const first = await runScript(c); const second = await runScript(c)
    expect(first.exitCode).toBe(0); expect(first.all).toContain('run 1'); expect(second.all).toContain('run 2'); expect(second.all).not.toContain('run 1')
    expect(runs).toBe(2)
  })

  it('picks up a run it was stopped while waiting for, without starting another', async () => {
    let release: () => void = () => {}
    let runs = 0
    const c = await channel(async () => { runs += 1; await new Promise<void>((r) => { release = r }); return { exitCode: 0, output: 'the answer' } })
    const stopped = runScript(c)
    await until(() => runs === 1)
    stopped.kill('SIGKILL')
    await stopped
    const again = runScript(c)
    await new Promise((r) => setTimeout(r, 100))
    release()
    const r = await again
    expect(r.exitCode).toBe(0); expect(r.all).toContain('Picking up the trial run asked for earlier'); expect(r.all).toContain('the answer')
    // What the agent changed since it asked is not in that run, and it is told so.
    expect(r.all).toMatch(/as it was when that run was asked for.*not in it/s)
    expect(runs).toBe(1)
  })

  // The sandbox image's sh is dash, where a failed redirection of a builtin ends the script at once.
  it.each(['sh', 'dash'].filter((shell) => shell === 'sh' || existsSync('/bin/dash') || existsSync('/usr/bin/dash')))('says so, with exit code 2, when it cannot ask (%s)', async (shell) => {
    const c = await channel(async () => ({ exitCode: 0, output: '' }))
    const d = dirs(c)
    await chmod(d.ask, 0o500)
    try {
      const r = await execa(shell, [d.script], { env: { RUMBA_ASK_DIR: d.ask, RUMBA_ANSWERS_DIR: d.answers }, reject: false, all: true, stdin: 'ignore' })
      expect(r.exitCode).toBe(2); expect(r.all).toContain('could not ask Rumba for a trial run')
    } finally {
      await chmod(d.ask, 0o700)
    }
  })

  it.skipIf(!existsSync('/bin/dash') && !existsSync('/usr/bin/dash'))('asks, waits and exits with the code of the answer under dash too', async () => {
    const c = await channel(async () => ({ exitCode: 1, output: 'Check c1: failed' }))
    const d = dirs(c)
    const r = await execa('dash', [d.script], { env: { RUMBA_ASK_DIR: d.ask, RUMBA_ANSWERS_DIR: d.answers }, reject: false, all: true, stdin: 'ignore' })
    expect(r.exitCode).toBe(1); expect(r.all).toContain('Check c1: failed')
  })

  it('says so, with exit code 2, where there is nobody to ask', async () => {
    const r = await execa('sh', [dirs(await channel(async () => ({ exitCode: 0, output: '' }))).script], { env: { RUMBA_ASK_DIR: '/nonexistent/ask', RUMBA_ANSWERS_DIR: '/nonexistent/answers' }, reject: false, all: true, stdin: 'ignore' })
    expect(r.exitCode).toBe(2); expect(r.all).toContain('not available')
  })
})
