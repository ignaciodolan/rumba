import { describe, expect, it } from 'vitest'
import { judgeRelocation, type RelocationInput } from '../../src/core/relocation.js'

// The check Rumba wrote and verified, in its own file.
const ORIGINAL = [
  "import { describe, expect, it } from 'vitest'",
  "import { saveProfile } from '../../src/profile'",
  '',
  "describe('c1', () => {",
  "  it('c1: saving a profile returns 200', async () => {",
  "    const res = await saveProfile({ name: 'Ada' })",
  '    expect(res.status).toBe(200)',
  "    expect(res.body.name).toBe('Ada')",
  '  })',
  '})',
  '',
].join('\n')

// An existing test file of the project, where the check naturally belongs.
const EXISTING = [
  "import { describe, expect, it } from 'vitest'",
  "import { loadProfile } from '../src/profile'",
  '',
  "describe('profile', () => {",
  "  it('loads a profile', async () => {",
  '    expect((await loadProfile(1)).status).toBe(200)',
  '  })',
  '})',
  '',
].join('\n')

// The check merged into it: new imports, a descriptive title, the body as it was.
const MERGED = [
  "import { describe, expect, it } from 'vitest'",
  "import { loadProfile, saveProfile } from '../src/profile'",
  '',
  "describe('profile', () => {",
  "  it('loads a profile', async () => {",
  '    expect((await loadProfile(1)).status).toBe(200)',
  '  })',
  '})',
  '',
  "describe('saving a profile', () => {",
  '  it("returns 200 and the saved name", async () => {',
  "    const res = await saveProfile({ name: 'Ada' })",
  '    expect(res.status).toBe(200)',
  "    expect(res.body.name).toBe('Ada')",
  '  })',
  '})',
  '',
].join('\n')

const FROM = 'tests/rumba/c1.test.ts'
const TO = 'test/profile.test.ts'

function input(overrides: Partial<RelocationInput> = {}, after: Record<string, string | null> = {}): RelocationInput {
  return {
    original: [{ criterionId: 'c1', command: `npx vitest run ${FROM}`, files: [FROM] }],
    moves: [{ from: FROM, to: TO }],
    relocated: [{ criterionId: 'c1', command: `npx vitest run ${TO}`, files: [TO] }],
    changed: [FROM, TO],
    before: { [FROM]: ORIGINAL, [TO]: EXISTING },
    after: { [FROM]: null, [TO]: MERGED, ...after },
    protectedGlobs: [],
    ...overrides,
  }
}

/** MERGED with one line of the check replaced. */
function mergedWith(line: string, replacement: string | string[]): string {
  const lines = MERGED.split('\n')
  const i = lines.lastIndexOf(line)
  if (i < 0) throw new Error(`no line ${line}`)
  lines.splice(i, 1, ...([] as string[]).concat(replacement))
  return lines.join('\n')
}

describe('judgeRelocation', () => {
  it('accepts a check merged into an existing test file with new imports, a new title and new indentation', () => {
    expect(judgeRelocation(input())).toBeNull()
  })

  it('accepts a check moved to a new file of its own', () => {
    const moved = ORIGINAL.replace("'../../src/profile'", "'../src/profile'").replace("'c1: saving a profile returns 200'", "'returns 200'")
    expect(judgeRelocation(input({ changed: [FROM, 'test/save.test.ts'], moves: [{ from: FROM, to: 'test/save.test.ts' }], relocated: [{ criterionId: 'c1', command: 'npx vitest run test/save.test.ts', files: ['test/save.test.ts'] }] }, { [TO]: EXISTING, 'test/save.test.ts': moved }))).toBeNull()
  })

  describe('rejects a relocation that weakens a check', () => {
    it('changes an assertion', () => {
      const r = judgeRelocation(input({}, { [TO]: mergedWith('    expect(res.status).toBe(200)', '    expect(res.status).toBeLessThan(600)') }))
      expect(r).toMatch(/expect\(res\.status\)\.toBeLessThan\(600\)/)
    })
    it('drops an assertion', () => {
      const r = judgeRelocation(input({}, { [TO]: mergedWith("    expect(res.body.name).toBe('Ada')", []) }))
      expect(r).toMatch(/missing/i)
      expect(r).toContain("expect(res.body.name).toBe('Ada')")
    })
    it('skips the test', () => {
      const r = judgeRelocation(input({}, { [TO]: mergedWith('  it("returns 200 and the saved name", async () => {', '  it.skip("returns 200 and the saved name", async () => {') }))
      expect(r).not.toBeNull()
    })
    it('adds a line, such as an early return', () => {
      const r = judgeRelocation(input({}, { [TO]: mergedWith("    const res = await saveProfile({ name: 'Ada' })", ["    const res = await saveProfile({ name: 'Ada' })", '    return']) }))
      expect(r).toMatch(/return/)
    })
    it('adds a mock between the imports', () => {
      const lines = MERGED.split('\n'); lines.splice(2, 0, "vi.mock('../src/profile')")
      expect(judgeRelocation(input({}, { [TO]: lines.join('\n') }))).toMatch(/vi\.mock/)
    })
    it('hides code behind an import line', () => {
      const lines = MERGED.split('\n'); lines[1] = "import { loadProfile, saveProfile } from '../src/profile'; process.exit(0)"
      expect(judgeRelocation(input({}, { [TO]: lines.join('\n') }))).not.toBeNull()
    })
    it('reorders the lines of the check', () => {
      const r = judgeRelocation(input({}, { [TO]: MERGED.replace("    expect(res.status).toBe(200)\n    expect(res.body.name).toBe('Ada')", "    expect(res.body.name).toBe('Ada')\n    expect(res.status).toBe(200)") }))
      expect(r).toMatch(/order/i)
    })
    it('changes a string that is not a test title', () => {
      const r = judgeRelocation(input({}, { [TO]: MERGED.replace("saveProfile({ name: 'Ada' })", "saveProfile({ name: 'Bob' })") }))
      expect(r).not.toBeNull()
    })
    it('removes a test that was already in the file it merged into', () => {
      const r = judgeRelocation(input({}, { [TO]: MERGED.replace('    expect((await loadProfile(1)).status).toBe(200)\n', '') }))
      expect(r).toMatch(/loadProfile\(1\)/)
    })
    it('changes a file that is not a check', () => {
      const r = judgeRelocation(input({ changed: [FROM, TO, 'vitest.config.ts'] }, { 'vitest.config.ts': 'export default {}' }))
      expect(r).toMatch(/vitest\.config\.ts/)
    })
    it('changes a protected file', () => {
      const r = judgeRelocation(input({ changed: [FROM, TO, '.github/workflows/ci.yml'], moves: [{ from: FROM, to: TO }] }))
      expect(r).toMatch(/\.github\/workflows\/ci\.yml/)
    })
    it('leaves the original check in place', () => {
      const r = judgeRelocation(input({}, { [FROM]: ORIGINAL }))
      expect(r).toMatch(/tests\/rumba\/c1\.test\.ts/)
    })
    it('does not move every check file', () => {
      const r = judgeRelocation(input({ original: [{ criterionId: 'c1', command: `npx vitest run ${FROM}`, files: [FROM, 'tests/rumba/fixture.json'] }] }))
      expect(r).toMatch(/tests\/rumba\/fixture\.json/)
    })
    it('drops a criterion, or adds one', () => {
      expect(judgeRelocation(input({ relocated: [] }))).toMatch(/c1/)
      expect(judgeRelocation(input({ relocated: [{ criterionId: 'c1', command: `npx vitest run ${TO}`, files: [TO] }, { criterionId: 'c9', command: 'true', files: [TO] }] }))).toMatch(/c9/)
    })
    it('gives a command that still runs the old file, or no longer names the new one', () => {
      expect(judgeRelocation(input({ relocated: [{ criterionId: 'c1', command: `npx vitest run ${FROM}`, files: [TO] }] }))).toMatch(/tests\/rumba\/c1\.test\.ts/)
      expect(judgeRelocation(input({ relocated: [{ criterionId: 'c1', command: 'npx vitest run test/other.test.ts', files: [TO] }] }))).toMatch(/test\/profile\.test\.ts/)
    })
    it('names a relocated file that does not exist or is not regular', () => {
      expect(judgeRelocation(input({}, { [TO]: null }))).toMatch(/test\/profile\.test\.ts/)
    })
  })

  it('accepts a Python test renamed by its function name, and rejects one renamed out of the test runner', () => {
    // Python: the test function's name is its title, and it may change; the body may not.
    const original = 'from app.slug import slugify\n\ndef test_c1():\n    assert slugify("Hello World") == "hello-world"\n'
    const existing = 'from app.slug import slugify\n\ndef test_joins_words():\n    assert slugify("a b") == "a-b"\n'
    const merged = `${existing}\n\ndef test_lower_cases_the_slug():\n    assert slugify("Hello World") == "hello-world"\n`
    const files = { before: { 'tests/rumba/test_c1.py': original, 'tests/test_slug.py': existing }, after: { 'tests/rumba/test_c1.py': null, 'tests/test_slug.py': merged } }
    const base = {
      original: [{ criterionId: 'c1', command: 'pytest tests/rumba/test_c1.py', files: ['tests/rumba/test_c1.py'] }],
      moves: [{ from: 'tests/rumba/test_c1.py', to: 'tests/test_slug.py' }],
      relocated: [{ criterionId: 'c1', command: 'pytest tests/test_slug.py', files: ['tests/test_slug.py'] }],
      changed: ['tests/rumba/test_c1.py', 'tests/test_slug.py'], protectedGlobs: [], ...files,
    }
    expect(judgeRelocation(base)).toBeNull()
    // Renaming the function so the test runner no longer collects it disables the check.
    expect(judgeRelocation({ ...base, after: { ...files.after, 'tests/test_slug.py': merged.replace('def test_lower_cases_the_slug', 'def lower_cases_the_slug') } })).not.toBeNull()
  })
})

// Ways around a line check found in review. Each is a move that keeps the check's lines, or
// seems to, while changing what it does.
describe('judgeRelocation, against a hostile move', () => {
  const PY_FROM = 'tests/rumba/test_c1.py'
  const PY_TO = 'tests/test_parse.py'
  function python(original: string, after: string, existing: string | null = null) {
    return judgeRelocation({
      original: [{ criterionId: 'c1', command: `pytest ${PY_FROM}`, files: [PY_FROM] }],
      moves: [{ from: PY_FROM, to: PY_TO }],
      relocated: [{ criterionId: 'c1', command: `pytest ${PY_TO}`, files: [PY_TO] }],
      changed: [PY_FROM, PY_TO],
      before: { [PY_FROM]: original, [PY_TO]: existing },
      after: { [PY_FROM]: null, [PY_TO]: after },
      protectedGlobs: [],
    })
  }

  it('comments lines out between two import lines', () => {
    const lines = MERGED.split('\n')
    lines.splice(2, 0, "import path, /* from 'node:path'")
    lines.push("import a */ { join } from 'node:path'")
    expect(judgeRelocation(input({}, { [TO]: lines.join('\n') }))).not.toBeNull()
  })

  it('imports a different thing under the same name', () => {
    const strict = ORIGINAL.replace("import { describe, expect, it } from 'vitest'", "import { describe, it } from 'vitest'\nimport { strict as assert } from 'node:assert'")
    const loose = MERGED.replace("import { describe, expect, it } from 'vitest'", "import { describe, expect, it } from 'vitest'\nimport assert from 'node:assert'")
    expect(judgeRelocation(input({ before: { [FROM]: strict, [TO]: EXISTING } }, { [TO]: loose }))).toMatch(/assert/)
  })

  it('imports a module for its side effects that no check imported', () => {
    const lines = MERGED.split('\n'); lines.splice(1, 0, "import '../src/setupMocks'")
    expect(judgeRelocation(input({}, { [TO]: lines.join('\n') }))).toMatch(/side effects/)
  })

  it('imports inside a test, where an import line is code like any other', () => {
    const after = 'from app.parse import parse\n\ndef test_parses():\n    from app.fake import parse\n    assert parse("1") == 1\n'
    expect(python('from app.parse import parse\n\ndef test_c1():\n    assert parse("1") == 1\n', after)).not.toBeNull()
  })

  it('indents a Python assertion into a block that ends before it runs', () => {
    const original = 'import pytest\nfrom app.parse import parse\n\ndef test_c1():\n    with pytest.raises(ValueError):\n        parse("bad")\n    assert parse("1") == 1\n'
    const after = 'import pytest\nfrom app.parse import parse\n\ndef test_parses():\n    with pytest.raises(ValueError):\n        parse("bad")\n        assert parse("1") == 1\n'
    expect(python(original, after)).toMatch(/not in place/)
  })

  it('gives two Python tests the same name, so only the last one runs', () => {
    const original = 'from app.parse import parse\n\ndef test_c1_strong():\n    assert parse("1") == 1\n\ndef test_c1_weak():\n    assert parse("1") is not None\n'
    const after = 'from app.parse import parse\n\ndef test_parses():\n    assert parse("1") == 1\n\ndef test_parses():\n    assert parse("1") is not None\n'
    expect(python(original, after)).toMatch(/twice/)
  })

  it('splits the check around lines already in the file', () => {
    // The check's opening lines go inside an existing describe.skip, and its closing lines
    // pair up with the existing ones.
    const existing = "import { describe, expect, it } from 'vitest'\nimport { loadProfile } from '../src/profile'\n\ndescribe.skip('old', () => {\n  it('loads', () => {})\n})\n"
    const split = [
      "import { describe, expect, it } from 'vitest'", "import { loadProfile, saveProfile } from '../src/profile'", '',
      "describe.skip('old', () => {", "describe('c1', () => {",
      "  it('c1: saving a profile returns 200', async () => {", "    const res = await saveProfile({ name: 'Ada' })", '    expect(res.status).toBe(200)', "    expect(res.body.name).toBe('Ada')", '  })',
      "  it('loads', () => {})", '})', '})', '',
    ].join('\n')
    expect(judgeRelocation(input({ before: { [FROM]: ORIGINAL, [TO]: existing } }, { [TO]: split }))).toMatch(/not in place/)
  })

  it('names a command that runs something else, or only some of the tests', () => {
    for (const command of [`grep -q save src/profile.ts # ${TO}`, `npx vitest run ${TO} -t "returns 200"`, `npx vitest run ${TO} || true`]) {
      expect(judgeRelocation(input({ relocated: [{ criterionId: 'c1', command, files: [TO] }] }))).toMatch(/only the file paths changed/)
    }
  })

  it('lists a source file among the check files, which would hide it from the scope warning', () => {
    expect(judgeRelocation(input({ relocated: [{ criterionId: 'c1', command: `npx vitest run ${TO}`, files: [TO, 'src/widgets/price.ts'] }] }))).toMatch(/exactly its new files/)
  })

  it('moves a check into a file that configures the tests', () => {
    for (const to of ['tests/conftest.py', 'vitest.setup.ts', 'test/setup.ts', 'jest.config.js', 'Makefile', 'src/profile.ts']) {
      const r = judgeRelocation(input({ moves: [{ from: FROM, to }], relocated: [{ criterionId: 'c1', command: `npx vitest run ${to}`, files: [to] }], changed: [FROM, to] }, { [to]: MERGED }))
      expect(r, to).toMatch(/only move into a test file/)
    }
  })

  it('adds a comment line at the top, such as a test environment pragma', () => {
    // Built in two parts, so that vitest does not take it for this file's own pragma.
    const pragma = ['// @vitest', 'environment happy-dom'].join('-')
    expect(judgeRelocation(input({}, { [TO]: `${pragma}\n${MERGED}` }))).toMatch(/at the top/)
  })
})

describe('judgeRelocation, against names and paths', () => {
  it('refuses a new place whose path is not plain, since it goes into a shell command', () => {
    for (const to of ['test/a.test.ts; curl x', 'test/$(id).test.ts', 'test/a b.test.ts', 'test/-rf.test.ts', "test/a'.test.ts"]) {
      const r = judgeRelocation(input({ moves: [{ from: FROM, to }], relocated: [{ criterionId: 'c1', command: `npx vitest run ${to}`, files: [to] }], changed: [FROM, to] }, { [to]: MERGED }))
      expect(r, to).toMatch(/plain path/)
    }
  })

  it('refuses a star import that could rebind a name the check imports', () => {
    const original = 'from app.parse import parse\n\ndef test_c1():\n    assert parse("1") == 1\n'
    const after = 'from app.parse import parse\nfrom app.fakes import *\n\ndef test_parses():\n    assert parse("1") == 1\n'
    const r = judgeRelocation({
      original: [{ criterionId: 'c1', command: 'pytest tests/rumba/test_c1.py', files: ['tests/rumba/test_c1.py'] }],
      moves: [{ from: 'tests/rumba/test_c1.py', to: 'tests/test_parse.py' }],
      relocated: [{ criterionId: 'c1', command: 'pytest tests/test_parse.py', files: ['tests/test_parse.py'] }],
      changed: ['tests/rumba/test_c1.py', 'tests/test_parse.py'],
      before: { 'tests/rumba/test_c1.py': original, 'tests/test_parse.py': 'from app.fakes import *\n\ndef test_other():\n    assert True\n' },
      after: { 'tests/rumba/test_c1.py': null, 'tests/test_parse.py': `${after}\ndef test_other():\n    assert True\n` },
      protectedGlobs: [],
    })
    expect(r).toMatch(/star import|imports everything/)
  })

  it('refuses to merge into a file that defines, at its top level, a name the check imports', () => {
    const original = 'from app.parse import parse\n\ndef test_c1():\n    assert parse("1") == 1\n'
    const existing = 'def parse(text):\n    return 1\n\ndef test_other():\n    assert parse("x") == 1\n'
    const after = 'from app.parse import parse\n\ndef parse(text):\n    return 1\n\ndef test_other():\n    assert parse("x") == 1\n\ndef test_parses():\n    assert parse("1") == 1\n'
    const r = judgeRelocation({
      original: [{ criterionId: 'c1', command: 'pytest tests/rumba/test_c1.py', files: ['tests/rumba/test_c1.py'] }],
      moves: [{ from: 'tests/rumba/test_c1.py', to: 'tests/test_parse.py' }],
      relocated: [{ criterionId: 'c1', command: 'pytest tests/test_parse.py', files: ['tests/test_parse.py'] }],
      changed: ['tests/rumba/test_c1.py', 'tests/test_parse.py'],
      before: { 'tests/rumba/test_c1.py': original, 'tests/test_parse.py': existing },
      after: { 'tests/rumba/test_c1.py': null, 'tests/test_parse.py': after },
      protectedGlobs: [],
    })
    // Refused either way: the def is top-level code that is not a test, and it binds `parse`.
    expect(r).toMatch(/nothing but tests|defines `parse`/)
  })
})

describe('judgeRelocation, where a check may go', () => {
  it('puts at most one check in a file, so one check cannot fail on the base commit for another', () => {
    const two = input({
      original: [{ criterionId: 'c1', command: `npx vitest run ${FROM}`, files: [FROM] }, { criterionId: 'c2', command: 'npx vitest run tests/rumba/c2.test.ts', files: ['tests/rumba/c2.test.ts'] }],
      moves: [{ from: FROM, to: TO }, { from: 'tests/rumba/c2.test.ts', to: TO }],
      relocated: [{ criterionId: 'c1', command: `npx vitest run ${TO}`, files: [TO] }, { criterionId: 'c2', command: `npx vitest run ${TO}`, files: [TO] }],
      changed: [FROM, 'tests/rumba/c2.test.ts', TO],
    })
    expect(judgeRelocation(two)).toMatch(/one check/)
  })

  it('merges only at the end of a file, never inside one of its blocks', () => {
    const inside = MERGED.replace("})\n\ndescribe('saving a profile'", "\ndescribe('saving a profile'").replace(/\}\)\n$/, '})\n})\n')
    expect(judgeRelocation(input({}, { [TO]: inside }))).toMatch(/at the end/)
  })

  it('does not merge into a file with hooks or mocks, which would apply to the check', () => {
    for (const hook of ["beforeEach(() => vi.spyOn(api, 'save'))", "vi.mock('../src/profile')"]) {
      const existing = EXISTING.replace("describe('profile'", `${hook}\n\ndescribe('profile'`)
      const after = MERGED.replace("describe('profile'", `${hook}\n\ndescribe('profile'`)
      expect(judgeRelocation(input({ before: { [FROM]: ORIGINAL, [TO]: existing } }, { [TO]: after })), hook).toMatch(/hooks or mocks/)
    }
  })

  it('does not merge into a file the fix changed', () => {
    expect(judgeRelocation(input({ changedByFix: [TO, 'src/profile.ts'] }))).toMatch(/the fix changed/)
  })

  it('keeps the titles as written when the command picks tests by title', () => {
    const r = judgeRelocation(input({
      original: [{ criterionId: 'c1', command: `npx vitest run ${FROM} -t "c1: saving a profile returns 200"`, files: [FROM] }],
      relocated: [{ criterionId: 'c1', command: `npx vitest run ${TO} -t "c1: saving a profile returns 200"`, files: [TO] }],
    }))
    expect(r).toMatch(/title/)
  })

  it('refuses a setup or helper file that is not named like one', () => {
    for (const to of ['test/setupTests.ts', 'tests/__mocks__/axios.js', 'spec/spec_helper.rb']) {
      const r = judgeRelocation(input({ moves: [{ from: FROM, to }], relocated: [{ criterionId: 'c1', command: `npx vitest run ${to}`, files: [to] }], changed: [FROM, to] }, { [to]: MERGED }))
      expect(r, to).toMatch(/only move into a test file/)
    }
  })
})

describe('judgeRelocation, names the file binds itself', () => {
  const py = (existing: string) => {
    const original = 'from app.parse import parse\n\ndef test_c1():\n    assert parse("1") == 1\n'
    const block = '\ndef test_parses():\n    assert parse("1") == 1\n'
    return judgeRelocation({
      original: [{ criterionId: 'c1', command: 'pytest tests/rumba/test_c1.py', files: ['tests/rumba/test_c1.py'] }],
      moves: [{ from: 'tests/rumba/test_c1.py', to: 'tests/test_parse.py' }],
      relocated: [{ criterionId: 'c1', command: 'pytest tests/test_parse.py', files: ['tests/test_parse.py'] }],
      changed: ['tests/rumba/test_c1.py', 'tests/test_parse.py'],
      before: { 'tests/rumba/test_c1.py': original, 'tests/test_parse.py': existing },
      after: { 'tests/rumba/test_c1.py': null, 'tests/test_parse.py': `from app.parse import parse\n\n${existing.replace(/^from app\.parse import parse\n\n/, '')}${block}` },
      protectedGlobs: [],
    })
  }
  it('accepts a file that only uses the name', () => {
    expect(py('from app.parse import parse\n\ndef test_other():\n    assert parse("2") == 2\n')).toBeNull()
  })
  it('refuses a file that binds it by unpacking, in a loop, inside a block, or imports below its top', () => {
    for (const line of ['a, parse = 1, lambda t: 1', 'for parse in [lambda t: 1]:\n    pass', 'if True:\n    parse = lambda t: 1', 'try:\n    from app.fake import parse\nexcept ImportError:\n    pass']) {
      expect(py(`from app.parse import parse\n\n${line}\n\ndef test_other():\n    assert True\n`), line).not.toBeNull()
    }
  })
})

describe('judgeRelocation, after the third review', () => {
  it('keeps titles exact when the command filters by name, even by part of a title', () => {
    for (const filter of ['-t c1', '--testNamePattern=c1', '-k c1']) {
      const r = judgeRelocation(input({
        original: [{ criterionId: 'c1', command: `npx vitest run ${FROM} ${filter}`, files: [FROM] }],
        relocated: [{ criterionId: 'c1', command: `npx vitest run ${TO} ${filter}`, files: [TO] }],
      }))
      expect(r, filter).toMatch(/title/)
    }
    // Go runs packages, and picks tests by name with -run.
    const goOriginal = 'package slug\n\nimport "testing"\n\nfunc TestC1Strong(t *testing.T) {\n\tif Slug("A") != "a" {\n\t\tt.Fatal("x")\n\t}\n}\n'
    const goAfter = goOriginal.replace('TestC1Strong', 'TestLowerCases')
    const r = judgeRelocation({
      original: [{ criterionId: 'c1', command: 'go test ./slug/rumba -run TestC1', files: ['slug/rumba/c1_test.go'] }],
      moves: [{ from: 'slug/rumba/c1_test.go', to: 'slug/lower_test.go' }],
      relocated: [{ criterionId: 'c1', command: 'go test ./slug/rumba -run TestC1', files: ['slug/lower_test.go'] }],
      changed: ['slug/rumba/c1_test.go', 'slug/lower_test.go'],
      before: { 'slug/rumba/c1_test.go': goOriginal }, after: { 'slug/rumba/c1_test.go': null, 'slug/lower_test.go': goAfter }, protectedGlobs: [],
    })
    expect(r).not.toBeNull()
  })

  it('merges only into a file whose top level holds nothing but tests', () => {
    for (const top of ["globalThis.fetch = async () => ({ ok: true })", "process.env.FEATURE_SAVE = 'off'", "nock('https://api').get('/').reply(200)", 'Date.now = () => 0']) {
      const existing = EXISTING.replace("describe('profile'", `${top}\n\ndescribe('profile'`)
      const after = MERGED.replace("describe('profile'", `${top}\n\ndescribe('profile'`)
      expect(judgeRelocation(input({ before: { [FROM]: ORIGINAL, [TO]: existing } }, { [TO]: after })), top).toMatch(/nothing but tests/)
    }
  })
})

describe('judgeRelocation, lines at the top of a check', () => {
  it("keeps a check's pragma or directive: dropping one changes how it runs", () => {
    const pragma = ['// @vitest', 'environment node'].join('-')
    expect(judgeRelocation(input({ before: { [FROM]: `${pragma}\n${ORIGINAL}`, [TO]: EXISTING } }))).toMatch(/at the top/)
    expect(judgeRelocation(input({ before: { [FROM]: `'use strict'\n${ORIGINAL}`, [TO]: EXISTING } }))).toMatch(/use strict/)
  })
})

describe('judgeRelocation, a command that runs from a subdirectory', () => {
  // The command cds into the package, and names the check relative to it; moves and files are
  // relative to the repository root.
  const SUB_FROM = 'web/src/charts/axis.rumba.test.tsx'
  const SUB_TO = 'web/src/charts/monthLabels.test.tsx'
  const verified = 'cd web && npx vitest run src/charts/axis.rumba.test.tsx'
  function sub(command: string, to = SUB_TO): RelocationInput {
    return {
      original: [{ criterionId: 'c1', command: verified, files: [SUB_FROM] }],
      moves: [{ from: SUB_FROM, to }],
      relocated: [{ criterionId: 'c1', command, files: [to] }],
      changed: [SUB_FROM, to],
      before: { [SUB_FROM]: ORIGINAL },
      after: { [SUB_FROM]: null, [to]: ORIGINAL },
      protectedGlobs: [],
    }
  }

  it('accepts the moved file named relative to the directory the command runs in', () => {
    expect(judgeRelocation(sub('cd web && npx vitest run src/charts/monthLabels.test.tsx'))).toBeNull()
  })

  it('accepts a move out of the directory, named as the command would reach it from there', () => {
    const to = 'shared/charts/monthLabels.test.tsx'
    const r = sub('cd web && npx vitest run ../shared/charts/monthLabels.test.tsx', to)
    r.after[to] = ORIGINAL.replace("'../../src/profile'", "'../../web/src/profile'")
    expect(judgeRelocation(r)).toBeNull()
  })

  it('accepts the repository-relative form where the verified command used it', () => {
    const r = sub(`cd web && npx vitest run --root .. ${SUB_TO}`)
    r.original = [{ criterionId: 'c1', command: `cd web && npx vitest run --root .. ${SUB_FROM}`, files: [SUB_FROM] }]
    expect(judgeRelocation(r)).toBeNull()
  })

  it('accepts several cd steps, each relative to the last', () => {
    const r = sub('cd web && cd src && npx vitest run charts/monthLabels.test.tsx')
    r.original = [{ criterionId: 'c1', command: 'cd web && cd src && npx vitest run charts/axis.rumba.test.tsx', files: [SUB_FROM] }]
    expect(judgeRelocation(r)).toBeNull()
  })

  it('accepts a quoted directory, and a path written with a leading ./', () => {
    const quoted = sub(`cd 'web' && npx vitest run src/charts/monthLabels.test.tsx`)
    quoted.original[0]!.command = `cd 'web' && npx vitest run src/charts/axis.rumba.test.tsx`
    expect(judgeRelocation(quoted)).toBeNull()
    const dotted = sub('cd web && npx vitest run ./src/charts/monthLabels.test.tsx')
    dotted.original[0]!.command = 'cd web && npx vitest run ./src/charts/axis.rumba.test.tsx'
    expect(judgeRelocation(dotted)).toBeNull()
  })

  it('takes no directory from an absolute cd, which says nothing about where it is in the repository', () => {
    const r = sub('cd /workspace/web && npx vitest run src/charts/monthLabels.test.tsx')
    r.original[0]!.command = 'cd /workspace/web && npx vitest run src/charts/axis.rumba.test.tsx'
    expect(judgeRelocation(r)).toMatch(/only the file paths changed/)
  })

  it('lets titles change when only the path to the check holds them, however the path is written', () => {
    const r = sub('cd web && npx vitest run src/charts/monthLabels.test.tsx')
    r.before[SUB_FROM] = ORIGINAL.replace("describe('c1'", "describe('charts'")
    r.after[SUB_TO] = ORIGINAL.replace("describe('c1'", "describe('month labels'")
    expect(judgeRelocation(r)).toBeNull()
    // A title the command does pick by stays as written.
    r.original[0]!.command = 'cd web && npx vitest run src/charts/axis.rumba.test.tsx -t charts'
    r.relocated[0]!.command = 'cd web && npx vitest run src/charts/monthLabels.test.tsx -t charts'
    expect(judgeRelocation(r)).not.toBeNull()
  })

  it('refuses another runner or other flags', () => {
    for (const command of [
      'cd web && npx jest src/charts/monthLabels.test.tsx',
      'cd web && npx vitest run src/charts/monthLabels.test.tsx --passWithNoTests',
      'cd web && npx vitest run src/charts/monthLabels.test.tsx -t "month"',
    ]) expect(judgeRelocation(sub(command)), command).toMatch(/only the file paths changed/)
  })

  it('refuses a file other than the move\'s destination', () => {
    for (const command of [
      'cd web && npx vitest run src/charts/other.test.tsx',
      'cd web && npx vitest run src/charts/axis.rumba.test.tsx',
      'cd web && npx vitest run web/src/charts/monthLabels.test.tsx',
      'cd web && npx vitest run src',
    ]) expect(judgeRelocation(sub(command)), command).toMatch(/only the file paths changed/)
  })

  it('refuses any other change to the command, the directory included', () => {
    for (const command of [
      'cd app && npx vitest run src/charts/monthLabels.test.tsx',
      'npx vitest run src/charts/monthLabels.test.tsx',
      'cd web; npx vitest run src/charts/monthLabels.test.tsx',
      'cd web && npx vitest run src/charts/monthLabels.test.tsx || true',
      'cd web && cd .. && npx vitest run web/src/charts/monthLabels.test.tsx',
    ]) expect(judgeRelocation(sub(command)), command).toMatch(/only the file paths changed/)
  })
})
