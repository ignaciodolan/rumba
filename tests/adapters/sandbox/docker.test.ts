import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { DockerSandbox, type DockerRunner, SANDBOX_IMAGE, dockerArgs, dockerRunner } from '../../../src/adapters/sandbox/docker.js'

type RunnerCall = { args: string[]; env: Record<string, string> }

function recordingRunner(calls: RunnerCall[], respond: (args: string[]) => Promise<{ exitCode: number; output: string }>): DockerRunner {
  return (args, o) => {
    calls.push({ args, env: o.env })
    return respond(args)
  }
}

function valueAfter(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag)
  return i === -1 ? undefined : args[i + 1]
}

describe('dockerArgs', () => {
  it('builds docker arguments with only the names of the given env', () => {
    expect(dockerArgs({ workdir: '/w', command: ['echo', 'hi'], env: { A: '1' }, image: 'img' }))
      .toEqual(['run', '--rm', '-v', '/w:/work', '-w', '/work', '-e', 'A', 'img', 'echo', 'hi'])
  })

  it('never puts an env value in the arguments', () => {
    const args = dockerArgs({ workdir: '/w', command: ['true'], env: { ANTHROPIC_API_KEY: 'sk-secret-value', B: 'other-secret' }, image: 'img' })
    for (const arg of args) {
      expect(arg).not.toContain('sk-secret-value'); expect(arg).not.toContain('other-secret')
    }
  })

  it('adds the user and the container name when given', () => {
    expect(dockerArgs({ workdir: '/w', command: ['true'], env: {}, image: 'img', user: '501:20', name: 'rumba-1' }))
      .toEqual(['run', '--rm', '--user', '501:20', '--name', 'rumba-1', '-v', '/w:/work', '-w', '/work', 'img', 'true'])
  })

  it('adds the hardening flags when asked', () => {
    expect(dockerArgs({ workdir: '/w', command: ['true'], env: {}, image: 'img', harden: true }))
      .toEqual(['run', '--rm', '--cap-drop=ALL', '--security-opt=no-new-privileges', '-v', '/w:/work', '-w', '/work', 'img', 'true'])
  })

  it('adds more folders of the host after the working copy, read-only when asked', () => {
    const mounts = [{ source: '/tmp/a/ask', target: '/rumba/ask' }, { source: '/tmp/a/answers', target: '/rumba/answers', readOnly: true }]
    expect(dockerArgs({ workdir: '/w', command: ['true'], env: {}, image: 'img', mounts }))
      .toEqual(['run', '--rm', '-v', '/w:/work', '-v', '/tmp/a/ask:/rumba/ask', '-v', '/tmp/a/answers:/rumba/answers:ro', '-w', '/work', 'img', 'true'])
  })

  it('names the local sandbox image', () => {
    expect(SANDBOX_IMAGE).toBe('rumba-sandbox:local')
  })
})

describe('DockerSandbox', () => {
  it('gives env values to the docker client through its environment, not its arguments', async () => {
    const calls: RunnerCall[] = []
    const sandbox = new DockerSandbox({ image: 'img', runner: recordingRunner(calls, async () => ({ exitCode: 0, output: 'ok' })) })
    const result = await sandbox.run({ workdir: '/w', command: ['true'], env: { ANTHROPIC_API_KEY: 'sk-secret' }, timeoutMs: 1000 })
    expect(result).toEqual({ exitCode: 0, output: 'ok' })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.env).toEqual({ ANTHROPIC_API_KEY: 'sk-secret' })
    expect(calls[0]!.args.join(' ')).not.toContain('sk-secret')
    expect(calls[0]!.args).toContain('ANTHROPIC_API_KEY')
    expect(calls[0]!.args).toContain('--cap-drop=ALL'); expect(calls[0]!.args).toContain('--security-opt=no-new-privileges')
  })

  it('kills the named container on timeout and returns 124 with the output so far', async () => {
    const calls: RunnerCall[] = []
    let finishRun: (r: { exitCode: number; output: string }) => void = () => {}
    const runner = recordingRunner(calls, async (args) => {
      if (args[0] === 'run') return new Promise((resolve) => { finishRun = resolve })
      finishRun({ exitCode: 137, output: 'started' })
      return { exitCode: 0, output: '' }
    })
    const result = await new DockerSandbox({ image: 'img', runner }).run({ workdir: '/w', command: ['sleep', '60'], env: {}, timeoutMs: 20 })
    expect(result).toEqual({ exitCode: 124, output: 'started' })
    const name = valueAfter(calls[0]!.args, '--name')
    expect(name).toMatch(/^rumba-/)
    expect(calls[1]!.args).toEqual(['kill', name])
  })

  it('still reports the timeout when the kill fails', async () => {
    const calls: RunnerCall[] = []
    const runner = recordingRunner(calls, async (args) => {
      if (args[0] === 'run') return new Promise(() => {})
      throw new Error('kill failed')
    })
    const sandbox = new DockerSandbox({ image: 'img', runner, killGraceMs: 20 })
    const result = await sandbox.run({ workdir: '/w', command: ['sleep', '60'], env: {}, timeoutMs: 20 })
    expect(result.exitCode).toBe(124)
    expect(calls[1]!.args[0]).toBe('kill')
  })
})

describe('DockerSandbox image', () => {
  const run = { workdir: '/w', command: ['true'], env: {}, timeoutMs: 1000 }
  const ok = { exitCode: 0, output: '' }

  it('checks the image once, before the first run, and not again', async () => {
    const calls: RunnerCall[] = []
    const sandbox = new DockerSandbox({ image: 'img', dockerfileDir: '/pkg/sandbox', runner: recordingRunner(calls, async () => ok) })
    await sandbox.run(run); await sandbox.run(run)
    expect(calls.map((c) => c.args[0])).toEqual(['image', 'run', 'run'])
    expect(calls[0]!.args).toEqual(['image', 'inspect', 'img'])
  })

  it('checks nothing when the sandbox is never used', () => {
    const calls: RunnerCall[] = []
    new DockerSandbox({ image: 'img', dockerfileDir: '/pkg/sandbox', runner: recordingRunner(calls, async () => ok) })
    expect(calls).toEqual([])
  })

  it('builds a missing image from the folder before the first run', async () => {
    const calls: RunnerCall[] = []
    const runner = recordingRunner(calls, async (args) => (args[0] === 'image' ? { exitCode: 1, output: 'No such image' } : ok))
    await new DockerSandbox({ image: 'img', dockerfileDir: '/pkg/sandbox', runner }).run(run)
    expect(calls.map((c) => c.args)).toEqual([['image', 'inspect', 'img'], ['build', '-t', 'img', '/pkg/sandbox'], expect.arrayContaining(['run', 'img'])])
  })

  it('throws on a failed build, and tries again on the next run', async () => {
    const calls: RunnerCall[] = []
    let builds = 0
    const runner = recordingRunner(calls, async (args) => {
      if (args[0] === 'image') return { exitCode: 1, output: '' }
      if (args[0] === 'build') return ++builds === 1 ? { exitCode: 1, output: 'no space left on device' } : ok
      return ok
    })
    const sandbox = new DockerSandbox({ image: 'img', dockerfileDir: '/pkg/sandbox', runner })
    await expect(sandbox.run(run)).rejects.toThrow(/docker build -t img failed:\nno space left on device/)
    expect(calls.some((c) => c.args[0] === 'run')).toBe(false)
    await expect(sandbox.run(run)).resolves.toEqual(ok)
    expect(calls.map((c) => c.args[0])).toEqual(['image', 'build', 'image', 'build', 'run'])
  })

  it('checks no image without a dockerfileDir', async () => {
    const calls: RunnerCall[] = []
    await new DockerSandbox({ image: 'img', runner: recordingRunner(calls, async () => ok) }).run(run)
    expect(calls.map((c) => c.args[0])).toEqual(['run'])
  })
})

describe('dockerRunner', () => {
  it('returns the start failure message when the docker binary cannot start', async () => {
    const result = await dockerRunner('rumba-no-such-docker-binary')(['version'], { env: {} })
    expect(result.exitCode).not.toBe(0)
    expect(result.output).toContain('ENOENT')
  })

  it('passes env values to the client process', async () => {
    const result = await dockerRunner('sh')(['-c', 'printf %s "$RUMBA_TEST_VALUE"'], { env: { RUMBA_TEST_VALUE: 'from-env' } })
    expect(result).toEqual({ exitCode: 0, output: 'from-env' })
  })
})

describe('DockerSandbox trial runs', () => {
  const ok = { exitCode: 0, output: '' }
  /** The host folder mounted at `target` in a `docker run`. */
  function mounted(args: string[], target: string): string {
    const spec = args.filter((a, i) => args[i - 1] === '-v').find((a) => a.split(':')[1] === target)
    if (spec === undefined) throw new Error(`nothing is mounted at ${target}`)
    return spec.split(':')[0]!
  }
  /** What the command in the container does: asks for a trial run and waits for the answer. */
  async function askAndWait(args: string[], n = 1): Promise<string> {
    await writeFile(path.join(mounted(args, '/rumba/ask'), `${n}.ask`), '')
    const code = path.join(mounted(args, '/rumba/answers'), `${n}.code`)
    while (!existsSync(code)) await new Promise((r) => setTimeout(r, 5))
    return readFile(path.join(mounted(args, '/rumba/answers'), `${n}.out`), 'utf8')
  }

  it('mounts nothing more, and never pauses, when no trial is given', async () => {
    const calls: RunnerCall[] = []
    await new DockerSandbox({ image: 'img', runner: recordingRunner(calls, async () => ok) }).run({ workdir: '/w', command: ['true'], env: {}, timeoutMs: 1000 })
    expect(calls.map((c) => c.args[0])).toEqual(['run'])
    expect(calls[0]!.args.filter((a, i) => calls[0]!.args[i - 1] === '-v')).toEqual(['/w:/work'])
  })

  it('answers the command with the trial, and holds the container still only while the trial asks for it', async () => {
    const calls: RunnerCall[] = []
    const seen: string[] = []
    const runner = recordingRunner(calls, async (args) => {
      if (args[0] !== 'run') { seen.push(args.join(' ')); return ok }
      return { exitCode: 0, output: await askAndWait(args) }
    })
    const sandbox = new DockerSandbox({ image: 'img', runner, trialPollMs: 5 })
    const result = await sandbox.run({
      workdir: '/w', command: ['agent'], env: { KEY: 'k' }, timeoutMs: 5000,
      trial: async (still) => {
        seen.push('trial starts')
        await still(async () => { seen.push('copying the working copy') })
        seen.push('environment runs')
        return { exitCode: 1, output: 'Check c1: failed' }
      },
    })
    expect(result).toEqual({ exitCode: 0, output: 'Check c1: failed\n' })
    const run = calls[0]!.args
    const name = valueAfter(run, '--name')
    expect(seen).toEqual(['trial starts', `pause ${name}`, 'copying the working copy', `unpause ${name}`, 'environment runs'])
    expect(run.filter((a, i) => run[i - 1] === '-v').map((v) => v.split(':').slice(1).join(':'))).toEqual(['/work', '/rumba/ask', '/rumba/answers:ro', '/usr/local/bin/rumba-try:ro'])
    // Nothing of the trial reaches the container but those folders: no variable, no other flag.
    expect(run.filter((a, i) => run[i - 1] === '-e')).toEqual(['KEY'])
    expect(existsSync(mounted(run, '/rumba/ask'))).toBe(false)
  })

  it('does not copy the working copy when the container cannot be paused', async () => {
    const calls: RunnerCall[] = []
    let copied = false
    let reason = ''
    const runner = recordingRunner(calls, async (args) => {
      if (args[0] === 'pause') return { exitCode: 1, output: 'Error response from daemon: container is not running' }
      if (args[0] !== 'run') return ok
      await askAndWait(args)
      return ok
    })
    await new DockerSandbox({ image: 'img', runner, trialPollMs: 5 }).run({
      workdir: '/w', command: ['agent'], env: {}, timeoutMs: 5000,
      trial: async (still) => {
        await still(async () => { copied = true }).catch((e: Error) => { reason = e.message })
        return { exitCode: 2, output: reason }
      },
    })
    expect(copied).toBe(false); expect(reason).toMatch(/could not be held still.*container is not running/s)
    expect(calls.map((c) => c.args[0])).toEqual(['run', 'pause'])
  })

  it('lets the container run again when the copy fails', async () => {
    const calls: RunnerCall[] = []
    const runner = recordingRunner(calls, async (args) => {
      if (args[0] !== 'run') return ok
      await askAndWait(args)
      return ok
    })
    await new DockerSandbox({ image: 'img', runner, trialPollMs: 5 }).run({
      workdir: '/w', command: ['agent'], env: {}, timeoutMs: 5000,
      trial: async (still) => {
        await still(async () => { throw new Error('refused') }).catch(() => undefined)
        return { exitCode: 2, output: '' }
      },
    })
    expect(calls.map((c) => c.args[0])).toEqual(['run', 'pause', 'unpause'])
  })

  it('returns only once a trial that is still running has ended, when the command ends first', async () => {
    const calls: RunnerCall[] = []
    let started: () => void = () => {}
    const trialStarted = new Promise<void>((r) => { started = r })
    let release: () => void = () => {}
    let ended = false
    const runner = recordingRunner(calls, async (args) => {
      if (args[0] !== 'run') return ok
      await writeFile(path.join(mounted(args, '/rumba/ask'), '1.ask'), '')
      await trialStarted
      return { exitCode: 0, output: 'the agent did not wait' }
    })
    let returned = false
    const running = new DockerSandbox({ image: 'img', runner, trialPollMs: 5 }).run({
      workdir: '/w', command: ['agent'], env: {}, timeoutMs: 5000,
      trial: async () => { started(); await new Promise<void>((r) => { release = r }); ended = true; return { exitCode: 0, output: '' } },
    }).then((r) => { returned = true; return r })
    await trialStarted
    await new Promise((r) => setTimeout(r, 40))
    expect(returned).toBe(false)
    release()
    expect(await running).toEqual({ exitCode: 0, output: 'the agent did not wait' }); expect(ended).toBe(true)
  })

  it('on timeout, lets a copy in progress end before it kills the container, then waits for the trial', async () => {
    const calls: RunnerCall[] = []
    const order: string[] = []
    let finishRun: (r: { exitCode: number; output: string }) => void = () => {}
    const runner = recordingRunner(calls, async (args) => {
      if (args[0] === 'run') {
        await writeFile(path.join(mounted(args, '/rumba/ask'), '1.ask'), '')
        return new Promise((resolve) => { finishRun = resolve })
      }
      order.push(args[0]!)
      if (args[0] === 'kill') finishRun({ exitCode: 137, output: 'killed' })
      return ok
    })
    const result = await new DockerSandbox({ image: 'img', runner, trialPollMs: 5 }).run({
      workdir: '/w', command: ['agent'], env: {}, timeoutMs: 60,
      trial: async (still) => {
        await still(async () => { order.push('copy starts'); await new Promise((r) => setTimeout(r, 150)); order.push('copy ends') })
        // The environment of the trial run is still up here.
        await new Promise((r) => setTimeout(r, 60))
        order.push('trial ends')
        return { exitCode: 0, output: '' }
      },
    })
    expect(result).toEqual({ exitCode: 124, output: 'killed' })
    expect(order).toEqual(['pause', 'copy starts', 'copy ends', 'unpause', 'kill', 'trial ends'])
  })
})
