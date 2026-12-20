import { describe, expect, it } from 'vitest'
import { buildPrompt } from '../../../src/adapters/agent/prompts.js'
import type { AgentTask } from '../../../src/ports/agent.js'
import { makeTicket } from '../../../src/testing/fakes.js'

// Check files are locked once written: no fix may change them. So the agent that writes them is
// told to write them as the project writes its own code, or every fix would fail on them.

const EXEC = 'docker compose exec -T app'
const task = (o: Partial<AgentTask> = {}): AgentTask => ({
  kind: 'write-checks', ticket: makeTicket(), context: '', environmentKind: 'docker', criteria: [{ id: 'c1', text: 'C1', checkable: true }], ...o,
})

describe('the prompt for writing checks', () => {
  it("asks for check files the project's formatter accepts, run with the project's own settings", () => {
    const p = buildPrompt(task())
    expect(p).toContain("the project's formatter and linter accept it as it is")
    expect(p).toContain('.prettierrc')
    expect(p).toContain("When the project has a formatter, run it on each check file before you finish")
  })

  it('forbids `any` and switching a lint rule off, and offers `unknown` or a concrete type instead', () => {
    const p = buildPrompt(task())
    expect(p).toContain('Never use `any`')
    expect(p).toContain('use `unknown` and narrow it, or a concrete type')
    expect(p).toContain('Do not switch a lint rule off with a comment.')
  })

  it("forbids a stand-in for a program on PATH, so the project's real code runs", () => {
    const p = buildPrompt(task())
    expect(p).toContain('Never put a stand-in for a program (node, npm, npx, python, sh, git or any other) on PATH')
    expect(p).toContain('never put a folder of your own ahead of the real ones on PATH')
  })

  it("names the project's tests the check files must pass once the ticket is fixed", () => {
    expect(buildPrompt(task({ projectTestCommand: 'npm run lint && npm test' }))).toContain("The project's own tests (`npm run lint && npm test`) run with the check files in place")
    expect(buildPrompt(task())).toContain("The project's own tests run with the check files in place")
  })

  it("with trial runs, says they run the project's tests, and that a failure of the checks themselves is expected", () => {
    const p = buildPrompt(task({ execPrefix: EXEC, trialRuns: 2, projectTestCommand: 'npm test' }))
    expect(p).toContain("Rumba runs the project's tests for you while you work: run `rumba-try`")
    expect(p).toContain("Rumba then runs the project's tests (`npm test`) in the project's environment")
    expect(p).toContain("whether the project's format, lint or type checks reject your check files")
    expect(p).toContain('You have 2 trial runs in this call.')
  })

  it('without trial runs, or without project tests to run, offers no trial run', () => {
    for (const p of [buildPrompt(task({ execPrefix: EXEC })), buildPrompt(task({ execPrefix: EXEC, trialRuns: 2 }))]) {
      expect(p).toContain('You cannot run the checks there yourself.')
      expect(p).not.toContain('rumba-try')
    }
  })

  it('in a review round, holds a check a reviewer asked to change to the same rules', () => {
    const p = buildPrompt({ ...task(), kind: 'revise', feedback: [], diff: '' })
    expect(p).toContain("A check you change must still pass the project's format and lint rules, and must never use `any` or put a stand-in for a program on PATH.")
  })

  it('leaves the fix prompt without the rules for writing checks', () => {
    expect(buildPrompt({ ...task(), kind: 'fix' })).not.toContain('Never use `any`')
  })
})
