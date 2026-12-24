import { describe, expect, it } from 'vitest'
import { buildPrompt } from '../../../src/adapters/agent/prompts.js'
import type { AgentTask } from '../../../src/ports/agent.js'
import { makeTicket } from '../../../src/testing/fakes.js'

// Every prompt used to show tests/rumba/c1.test.ts as the place for a check, so every ticket's
// checks got the same names. An example is copied: no prompt may show a name like that.

const task = (o: Partial<AgentTask> = {}): AgentTask => ({
  kind: 'write-checks', ticket: makeTicket(), context: '', environmentKind: 'docker', criteria: [{ id: 'c1', text: 'C1', checkable: true }], ...o,
})

describe('the names of check files', () => {
  it.each(['write-checks', 'relocate-checks'] as const)('the %s prompt shows no file named after Rumba or a criterion', (kind) => {
    const p = buildPrompt(task({ kind, checks: [] }))
    expect(p).not.toContain('tests/rumba')
    expect(p).not.toMatch(/\/c\d+\b/)
    expect(p).toContain('Never name a file or folder after Rumba, the ticket or a criterion id')
  })

  it('asks for new files, named for what they check', () => {
    const p = buildPrompt(task())
    expect(p).toContain('named for the behaviour it checks')
    expect(p).toContain('Never change, replace, move or delete a file that is already in the repository')
  })

  it('says what was wrong with the last try, and that its files are gone', () => {
    const p = buildPrompt(task({ failures: [{ criterionId: 'guard', output: 'It changed tests/ships.test.ts.' }] }))
    expect(p).toContain('It changed tests/ships.test.ts.')
    expect(p).toContain('none of their files are left')
    expect(buildPrompt(task())).not.toContain('none of their files are left')
  })
})
