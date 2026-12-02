import { chmod, mkdir, mkdtemp, readdir, realpath, rename, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { TRIAL_COMMAND, type Still, type Trial } from '../../ports/trial.js'
import { removeTree } from '../workspace/removeTree.js'

// How a command in the sandbox asks the Rumba process for a trial run, and gets the answer.
//
// The container gets no socket, no port and no credential for this. It gets two folders of
// the host, made for this one run:
// - one it can write to. A request is an empty file in it, named `<n>.ask`. Rumba lists the
//   folder and takes a request by its name alone: it never opens, reads or follows anything
//   the container put there, so a link or a huge file in it is only a name.
// - one it can only read, where Rumba writes the answers: `<n>.out`, what to print, and then
//   `<n>.code`, the exit code. Nothing in the container can change them or put a link there.
// A request carries no content, so there is nothing for the container to choose: what a trial
// run runs is fixed by Rumba.

const ASK_TARGET = '/rumba/ask'
const ANSWERS_TARGET = '/rumba/answers'
const SCRIPT_TARGET = `/usr/local/bin/${TRIAL_COMMAND}`
/** A request's name: a number from 1 to 999, as the command counts them. */
const REQUEST = /^([1-9][0-9]{0,2})\.ask$/
const DEFAULT_POLL_MS = 500

/**
 * The command, a POSIX shell script. A request whose answer was never shown, because the
 * command was stopped while it waited, is picked up by the next call, so a shell that stops a
 * long command does not cost a run. The two folders can be set from the environment, for tests.
 */
export const TRIAL_SCRIPT = `#!/bin/sh
# ${TRIAL_COMMAND}: asks Rumba for a trial run of the working copy, waits for it and prints what it found.
ask=\${RUMBA_ASK_DIR:-${ASK_TARGET}}
answers=\${RUMBA_ANSWERS_DIR:-${ANSWERS_TARGET}}
if [ ! -d "$ask" ] || [ ! -d "$answers" ]; then
  echo "${TRIAL_COMMAND}: trial runs are not available here." >&2
  exit 2
fi
id=
n=1
while [ -e "$ask/$n.ask" ] || [ -L "$ask/$n.ask" ]; do
  if [ ! -e "$ask/$n.seen" ]; then id=$n; break; fi
  n=$((n + 1))
done
if [ -z "$id" ]; then
  id=$n
  if ! : > "$ask/$id.ask"; then
    echo "${TRIAL_COMMAND}: could not ask Rumba for a trial run." >&2
    exit 2
  fi
  echo "Asked Rumba for a trial run of the working copy. This can take several minutes."
else
  echo "Picking up the trial run asked for earlier."
fi
waited=0
while [ ! -e "$answers/$id.code" ]; do
  sleep 1
  waited=$((waited + 1))
  if [ $((waited % 30)) -eq 0 ]; then echo "Still running after $waited seconds."; fi
done
cat "$answers/$id.out"
: > "$ask/$id.seen"
code=$(cat "$answers/$id.code")
case "$code" in
  0|1|2) exit "$code" ;;
  *) exit 2 ;;
esac
`

export interface Mount { source: string; target: string; readOnly?: boolean }

export interface TrialChannel {
  /** What the container must be given: the two folders and the command. */
  mounts: Mount[]
  /** Starts no further trial, waits for the one that is running, and removes the folders. Never throws. */
  close(): Promise<void>
}

function wait(ms: number): { done: Promise<void>; cancel: () => void } {
  let timer: NodeJS.Timeout | undefined
  let finish: () => void = () => {}
  const done = new Promise<void>((resolve) => { finish = resolve; timer = setTimeout(resolve, ms) })
  return { done, cancel: () => { clearTimeout(timer); finish() } }
}

/**
 * Makes the folders and answers requests until closed: one trial at a time, in the order of
 * their numbers. `still` is handed to each trial, to hold the container while it copies the
 * working copy.
 */
export async function openTrialChannel(o: { trial: Trial; still: Still; pollMs?: number }): Promise<TrialChannel> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'rumba-ask-')))
  const ask = path.join(root, 'ask')
  const answers = path.join(root, 'answers')
  const script = path.join(root, 'bin', TRIAL_COMMAND)
  // Rumba writes each answer here first, and moves it into place whole.
  const drafts = path.join(root, 'drafts')
  for (const dir of [ask, answers, drafts, path.dirname(script)]) await mkdir(dir)
  await writeFile(script, TRIAL_SCRIPT)
  // Readable whatever user the container runs as; only `ask` is mounted for writing.
  await chmod(script, 0o755)
  await chmod(answers, 0o755)

  const answered = new Set<number>()
  let closed = false
  let pause = wait(0)

  const pending = async (): Promise<number[]> => {
    const names = await readdir(ask).catch(() => [] as string[])
    const ids = names.map((name) => REQUEST.exec(name)?.[1]).filter((id): id is string => id !== undefined).map(Number)
    return ids.filter((id) => !answered.has(id)).sort((a, b) => a - b)
  }

  const answer = async (id: number): Promise<void> => {
    let result: { exitCode: number; output: string }
    try {
      result = await o.trial(o.still)
    } catch (e) {
      result = { exitCode: 2, output: `The trial run could not be carried out: ${e instanceof Error ? e.message : String(e)}` }
    }
    const code = result.exitCode === 0 || result.exitCode === 1 ? result.exitCode : 2
    const put = async (name: string, text: string): Promise<void> => {
      await writeFile(path.join(drafts, name), text, { mode: 0o644 })
      await rename(path.join(drafts, name), path.join(answers, name))
    }
    // The code last: the command waits for it, and then finds the output whole.
    await put(`${id}.out`, result.output.endsWith('\n') ? result.output : `${result.output}\n`)
    await put(`${id}.code`, String(code))
  }

  const serving = (async () => {
    while (!closed) {
      for (const id of await pending()) {
        if (closed) break
        answered.add(id)
        await answer(id).catch(() => undefined)
      }
      if (closed) break
      pause = wait(o.pollMs ?? DEFAULT_POLL_MS)
      await pause.done
    }
  })()

  return {
    mounts: [
      { source: ask, target: ASK_TARGET },
      { source: answers, target: ANSWERS_TARGET, readOnly: true },
      { source: script, target: SCRIPT_TARGET, readOnly: true },
    ],
    async close(): Promise<void> {
      closed = true
      pause.cancel()
      await serving.catch(() => undefined)
      // The container wrote to `ask`, and may not have stopped: deleted by a walk that cannot be led outside it.
      await removeTree(root).catch(() => undefined)
      await rmdir(root).catch(() => undefined)
    },
  }
}
