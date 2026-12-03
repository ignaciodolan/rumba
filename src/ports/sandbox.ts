import type { Trial } from './trial.js'

export interface Sandbox {
  run(o: {
    workdir: string
    command: string[]
    env: Record<string, string>
    timeoutMs: number
    /**
     * When given, the command can ask the Rumba process for a trial run, with `rumba-try`. The
     * calls are made one at a time, and `run` returns only once the last of them has ended.
     */
    trial?: Trial
  }): Promise<{ exitCode: number; output: string }>
}
