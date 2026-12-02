import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { execa } from 'execa'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GitWorkspace } from '../../../src/adapters/workspace/git.js'

async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await execa('git', ['-c', 'user.name=rumba', '-c', 'user.email=rumba@users.noreply.github.com', '-c', 'init.defaultBranch=main', ...args], { cwd, stdin: 'ignore' })
  return r.stdout.trim()
}

async function write(dir: string, rel: string, content: string): Promise<void> {
  const file = path.join(dir, rel)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, content)
}

// A snapshot is what a trial run tests: the agent's working copy as it is, without touching its branch.
describe('GitWorkspace.snapshot', () => {
  let root: string
  let clone: string
  let ws: GitWorkspace
  const BRANCH = 'rumba/shop/1'

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'rumba-snapshot-test-')))
    const remote = path.join(root, 'remote.git')
    await mkdir(remote)
    await git(remote, 'init', '-q', '--bare')
    await git(root, 'clone', '-q', remote, 'clone')
    clone = path.join(root, 'clone')
    await write(clone, 'src/months.js', "export const first = 'jan'\n")
    await write(clone, 'src/old.js', 'gone soon\n')
    await write(clone, '.gitignore', 'node_modules/\n.env\n')
    await git(clone, 'add', '.')
    await git(clone, 'commit', '-q', '-m', 'initial')
    await git(clone, 'push', '-q', 'origin', 'HEAD:refs/heads/main')
    await git(clone, 'fetch', '-q', 'origin')
    ws = new GitWorkspace({ repoRoot: clone, defaultBranch: 'main' })
  })

  afterEach(async () => {
    await ws.cleanupAll()
    await rm(root, { recursive: true, force: true })
  })

  it('checks out the working copy as it is now, in a folder of its own', async () => {
    const { workdir } = await ws.prepare(BRANCH, { fresh: true })
    await write(workdir, 'src/months.js', "export const first = 'Jan'\n"); await write(workdir, 'src/new.js', 'new\n'); await rm(path.join(workdir, 'src/old.js'))
    const snap = await ws.snapshot(workdir)
    expect(snap.workdir).not.toBe(workdir); expect(path.dirname(snap.workdir)).not.toBe(path.dirname(workdir)); expect(snap.sha).toMatch(/^[0-9a-f]{40}$/)
    expect(await readFile(path.join(snap.workdir, 'src/months.js'), 'utf8')).toBe("export const first = 'Jan'\n")
    expect(await readFile(path.join(snap.workdir, 'src/new.js'), 'utf8')).toBe('new\n'); expect(existsSync(path.join(snap.workdir, 'src/old.js'))).toBe(false)
  })

  it('leaves out what a commit leaves out: ignored files and .rumba-out', async () => {
    const { workdir } = await ws.prepare(BRANCH, { fresh: true })
    await write(workdir, 'node_modules/dep/index.js', 'dep'); await write(workdir, '.env', 'KEY=1'); await write(workdir, '.rumba-out/result.json', '{}'); await write(workdir, 'a.txt', 'a')
    const snap = await ws.snapshot(workdir)
    expect(existsSync(path.join(snap.workdir, 'a.txt'))).toBe(true)
    for (const left of ['node_modules', '.env', '.rumba-out']) expect(existsSync(path.join(snap.workdir, left))).toBe(false)
  })

  it('leaves the branch, its head and what a later commit holds as they were', async () => {
    const { workdir, baseSha } = await ws.prepare(BRANCH, { fresh: true })
    await write(workdir, 'a.txt', 'first')
    const snap = await ws.snapshot(workdir)
    expect(await ws.head(workdir)).toBe(baseSha); expect(await git(clone, 'rev-parse', `refs/heads/${BRANCH}`)).toBe(baseSha)
    expect(await git(clone, 'branch', '--contains', snap.sha)).toBe('')
    // The agent goes on, and the commit of the attempt holds everything, as without a snapshot.
    await write(workdir, 'b.txt', 'second')
    const sha = await ws.commit(workdir, 'fix: a')
    expect(await ws.changedFiles(workdir, baseSha)).toEqual(['a.txt', 'b.txt']); expect(await git(clone, 'rev-parse', `${sha}^`)).toBe(baseSha)
    expect(existsSync(path.join(snap.workdir, 'b.txt'))).toBe(false)
  })

  it('takes a second snapshot of a working copy that changed again', async () => {
    const { workdir } = await ws.prepare(BRANCH, { fresh: true })
    await write(workdir, 'a.txt', 'first'); const one = await ws.snapshot(workdir)
    await write(workdir, 'a.txt', 'second'); const two = await ws.snapshot(workdir)
    expect(await readFile(path.join(one.workdir, 'a.txt'), 'utf8')).toBe('first'); expect(await readFile(path.join(two.workdir, 'a.txt'), 'utf8')).toBe('second')
    expect(two.sha).not.toBe(one.sha)
  })

  it('can be compared with a commit, hashed and cleaned up like any checkout', async () => {
    const { workdir, baseSha } = await ws.prepare(BRANCH, { fresh: true })
    await write(workdir, 'src/months.js', 'changed\n'); await write(workdir, '.github/workflows/ci.yml', 'on: push\n')
    const snap = await ws.snapshot(workdir)
    expect(await ws.changedFiles(snap.workdir, baseSha)).toEqual(['.github/workflows/ci.yml', 'src/months.js'])
    expect(Object.keys(await ws.hashFiles(snap.workdir, ['src/months.js', 'src/missing.js']))).toEqual(['src/months.js'])
    await ws.cleanup(snap.workdir)
    expect(existsSync(snap.workdir)).toBe(false); expect(existsSync(workdir)).toBe(true)
    // The branch's own worktree is still the one a later step gets.
    expect((await ws.prepare(BRANCH, { fresh: false })).workdir).toBe(workdir)
  })

  it('still gives host commands a checkout of the default branch for the fix branch', async () => {
    const { workdir, baseSha } = await ws.prepare(BRANCH, { fresh: true })
    await write(workdir, 'compose.yml', 'services: {}\n')
    await ws.snapshot(workdir)
    const trusted = await ws.trustedCheckout(BRANCH)
    expect(await git(trusted, 'rev-parse', 'HEAD')).toBe(baseSha); expect(existsSync(path.join(trusted, 'compose.yml'))).toBe(false)
  })

  it('refuses a working copy that holds a git repository, as a commit does', async () => {
    const { workdir } = await ws.prepare(BRANCH, { fresh: true })
    await mkdir(path.join(workdir, 'vendor/lib'), { recursive: true }); await git(path.join(workdir, 'vendor/lib'), 'init', '-q')
    await expect(ws.snapshot(workdir)).rejects.toThrow(/git repository inside it \(vendor\/lib\/\.git\)/)
  })

  it('refuses a symbolic link that leads outside the repository, as a commit does', async () => {
    const { workdir } = await ws.prepare(BRANCH, { fresh: true })
    await symlink('/etc', path.join(workdir, 'host-etc'))
    await expect(ws.snapshot(workdir)).rejects.toThrow(/symbolic links that lead outside the repository: host-etc/)
    // Nothing was staged in the working copy's own index on the way.
    expect(await git(workdir, 'diff', '--cached', '--name-only')).toBe('')
  })

  it('ignores a GIT_INDEX_FILE the Rumba process inherited', async () => {
    const { workdir } = await ws.prepare(BRANCH, { fresh: true })
    await write(workdir, 'a.txt', 'a')
    const before = process.env.GIT_INDEX_FILE
    process.env.GIT_INDEX_FILE = path.join(root, 'elsewhere-index')
    try {
      const snap = await ws.snapshot(workdir)
      expect(await readFile(path.join(snap.workdir, 'a.txt'), 'utf8')).toBe('a'); expect(existsSync(path.join(root, 'elsewhere-index'))).toBe(false)
    } finally {
      if (before === undefined) delete process.env.GIT_INDEX_FILE
      else process.env.GIT_INDEX_FILE = before
    }
  })
})
