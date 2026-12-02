/**
 * Runs `fn` while nothing in the agent's sandbox can write to the working copy, as after an
 * agent call. Throws, without running `fn`, when the sandbox cannot be held still.
 */
export type Still = <T>(fn: () => Promise<T>) => Promise<T>

/**
 * A trial run: Rumba runs the checks and the project's own tests in the project's environment,
 * against the agent's working copy as it is now, and returns what they printed for the agent
 * to read. `exitCode` is 0 when everything passed, 1 when something failed and 2 when the run
 * could not be carried out. It is advice to the agent: Rumba's own verification after the agent
 * finishes is the only thing that decides. Never throws.
 */
export type Trial = (still: Still) => Promise<{ exitCode: number; output: string }>

/** The command an agent runs in its sandbox to ask for a trial run. */
export const TRIAL_COMMAND = 'rumba-try'
