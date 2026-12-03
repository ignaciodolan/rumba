import { AgentError, type AgentResult, type AgentTask } from '../../ports/agent.js'
import type { Sandbox } from '../../ports/sandbox.js'
import type { Trial } from '../../ports/trial.js'
import { clearAgentResult, readAgentResult } from './result.js'

const OUTPUT_TAIL = 2000
/** How much of what the CLI printed is kept with the result, for the run's records. */
const TRANSCRIPT_TAIL = 20_000

/** Shared by the CLI agents: clear the old result, run the CLI in the sandbox, read the new result. */
export async function runCliAgent(o: {
  sandbox: Sandbox
  name: string
  command: string[]
  env: Record<string, string>
  timeoutMs: number
  task: AgentTask
  workdir: string
  /** When given, the CLI can ask for trial runs from inside the sandbox. */
  trial?: Trial
}): Promise<AgentResult> {
  await clearAgentResult(o.workdir)
  // The agent's own limit, or the time the ticket has left, whichever is shorter.
  const timeoutMs = Math.min(o.timeoutMs, o.task.timeoutMs ?? Infinity)
  const { exitCode, output } = await o.sandbox.run({ workdir: o.workdir, command: o.command, env: o.env, timeoutMs, ...(o.trial === undefined ? {} : { trial: o.trial }) })
  if (exitCode !== 0) {
    const reason = exitCode === 124 ? `timed out after ${timeoutMs} ms` : `exited with code ${exitCode}`
    throw new AgentError(`${o.name} ${reason}:\n${output === '' ? '(no output)' : output.slice(-OUTPUT_TAIL)}`)
  }
  const result = await readAgentResult(o.workdir, o.task.kind)
  return output === '' ? result : { ...result, transcript: output.slice(-TRANSCRIPT_TAIL) }
}
