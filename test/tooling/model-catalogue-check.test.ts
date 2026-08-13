import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import {
  CATALOGUE_URL,
  DOCUMENTED_TABLE_FILES,
  FETCH_TIMEOUT_MS,
  PROFILE_FILE,
  checkDocumentedRows,
  checkProfileModels,
  describeFetchFailure,
  extractPriceTableRows,
  extractProfileModels,
  indexCatalogue,
} from '../../scripts/check-model-catalogue.mjs'

/**
 * Unit tests for the pure half of `pnpm check:models` (see
 * scripts/check-model-catalogue.mjs). Everything here runs offline against
 * synthetic catalogues plus the repo's own committed tables — the network fetch
 * is the script's job, not this suite's.
 *
 * The two failure modes worth guarding are both under-reporting: a table row
 * whose delimiters are ASCII pipes rather than box-drawing characters must
 * still be checked, and a provider routing slug (`deepinfra/fp8`) must never be
 * mistaken for a model id and reported as delisted.
 */

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

function readRepoFile(relativePath: string): string {
  return readFileSync(join(repoRoot, relativePath), 'utf8')
}

interface CatalogueEntry {
  id: string
  /** USD per million prompt tokens. */
  input?: number
  /** USD per million completion tokens. */
  output?: number
  context?: number
}

/** Builds the catalogue index from $/M figures, as the live payload would. */
function catalogue(entries: CatalogueEntry[]) {
  return indexCatalogue({
    data: entries.map((entry) => ({
      id: entry.id,
      pricing: {
        prompt: String((entry.input ?? 0) / 1e6),
        completion: String((entry.output ?? 0) / 1e6),
      },
      context_length: entry.context ?? 128000,
    })),
  })
}

function row(model: string, input: string, output: string, context: string) {
  return { file: 'fixture.md', line: 1, model, input, output, context }
}

describe('extractPriceTableRows', () => {
  it('reads every OpenRouter row out of the box-drawing table in llm.defaults.yaml', () => {
    const rows = extractPriceTableRows(readRepoFile(PROFILE_FILE), PROFILE_FILE)

    expect(rows.map((entry) => entry.model)).toEqual([
      'deepseek/deepseek-v3.2',
      'google/gemma-3-4b-it',
      'google/gemma-3-27b-it',
      'google/gemini-2.5-flash-lite',
      'google/gemini-3-flash-preview',
      'mistralai/mistral-small-2603',
      'gryphe/mythomax-l2-13b',
      'openai/gpt-oss-20b',
      'openai/gpt-5-nano',
      'qwen/qwen3-235b-a22b-2507',
    ])
  })

  it('carries the values and source line of each row it reads', () => {
    const rows = extractPriceTableRows(readRepoFile(PROFILE_FILE), PROFILE_FILE)
    const flashLite = rows.find((entry) => entry.model === 'google/gemini-2.5-flash-lite')

    expect(flashLite).toMatchObject({
      file: PROFILE_FILE,
      input: '$0.10',
      output: '$0.40',
      context: '1049k',
    })
    expect(flashLite?.line).toBeGreaterThan(0)
  })

  it('reads the markdown table in LLM.md', () => {
    const file = 'packages/sidekick-plugin/skills/sidekick-setup/resources/LLM.md'
    const rows = extractPriceTableRows(readRepoFile(file), file)

    expect(rows.map((entry) => entry.model)).toEqual([
      'google/gemma-3-4b-it',
      'google/gemini-2.5-flash-lite',
      'mistralai/mistral-small-2603',
      'deepseek/deepseek-v3.2',
      'qwen/qwen3-235b-a22b-2507',
    ])
  })

  it('reads a row whose delimiters are ASCII pipes inside a box-drawing table', () => {
    const table = [
      '# ┌──────────────────────────────────┐',
      '# │ AVAILABLE MODELS                 │',
      '# ├─────────────┬──────────┬─────────┤',
      '# │ Model       │ Input$/M │ Context │',
      '# ├─────────────┼──────────┼─────────┤',
      '# │ vendor/box  │    $0.10 │     10k │',
      '# | vendor/ascii|    $0.20 |     20k |',
      '# └─────────────┴──────────┴─────────┘',
    ].join('\n')

    // The header has no Output column, so only input and context are checkable;
    // the point of the fixture is that both rows are seen at all.
    const rows = extractPriceTableRows(table, 'fixture.yaml')

    expect(rows.map((entry) => entry.model)).toEqual(['vendor/box', 'vendor/ascii'])
    expect(rows[1]).toMatchObject({ input: '$0.20', context: '20k' })
  })

  it('ignores rows that do not name a vendor/model id', () => {
    const rows = extractPriceTableRows(readRepoFile(PROFILE_FILE), PROFILE_FILE)

    // The Claude CLI and OpenAI API rows of the same table are not OpenRouter
    // catalogue entries and have nothing to be checked against.
    expect(rows.map((entry) => entry.model)).not.toContain('haiku (4.5)')
    expect(rows.map((entry) => entry.model)).not.toContain('gpt-4o-mini')
  })

  it('never reports a provider routing slug as a documented model', () => {
    const slugs = ['deepinfra/fp8', 'deepinfra/fp4', 'deepinfra/bf16', 'nebius/fp8', 'novita/bf16']

    for (const file of DOCUMENTED_TABLE_FILES) {
      const models = extractPriceTableRows(readRepoFile(file), file).map((entry) => entry.model)
      for (const slug of slugs) {
        expect(models, `${file} must not treat ${slug} as a model`).not.toContain(slug)
      }
    }
  })

  it('ignores allowlist tables and prose, where routing slugs live', () => {
    const text = [
      '# Legacy model-specific allowlists (for reference):',
      '#   google/gemma-3-12b-it:  providerAllowlist: ["deepinfra/bf16"]',
      '',
      '| Model | Suggested allowlist |',
      '|-------|---------------------|',
      '| `google/gemma-3-27b-it` | `nebius/fp8`, `deepinfra/fp8` |',
    ].join('\n')

    // Only the Model column of a table that also prices its models is read, so
    // a `vendor/name` string anywhere else cannot be mistaken for a model id.
    expect(extractPriceTableRows(text, 'fixture.md')).toEqual([])
  })
})

describe('checkDocumentedRows', () => {
  it('reports nothing when every documented value matches', () => {
    const findings = checkDocumentedRows(
      [row('vendor/model', '$0.10', '$0.40', '1049k')],
      catalogue([{ id: 'vendor/model', input: 0.1, output: 0.4, context: 1048576 }])
    )

    expect(findings).toEqual([])
  })

  it('accepts a price rounded to the precision the row states', () => {
    const findings = checkDocumentedRows(
      [row('vendor/model', '$0.27', '$0.40', '164k')],
      catalogue([{ id: 'vendor/model', input: 0.269, output: 0.4, context: 163840 }])
    )

    expect(findings).toEqual([])
  })

  it('names the row and the correct value when an input price has drifted', () => {
    const findings = checkDocumentedRows(
      [row('vendor/model', '$0.10', '$0.40', '131k')],
      catalogue([{ id: 'vendor/model', input: 0.25, output: 0.4, context: 131072 }])
    )

    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({
      kind: 'row-drift',
      model: 'vendor/model',
      field: 'input $/M',
      documented: '$0.10',
      actual: '$0.25',
    })
  })

  it('catches a row advertising FREE output for a model that bills', () => {
    const findings = checkDocumentedRows(
      [row('vendor/model', '$0.50', 'FREE', '1049k')],
      catalogue([{ id: 'vendor/model', input: 0.5, output: 3, context: 1048576 }])
    )

    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({ field: 'output $/M', actual: '$3.00' })
  })

  it('compares context against round(context_length / 1000)', () => {
    const findings = checkDocumentedRows(
      [row('vendor/model', '$0.10', '$0.40', '128k')],
      catalogue([{ id: 'vendor/model', input: 0.1, output: 0.4, context: 1048576 }])
    )

    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({ field: 'context', documented: '128k', actual: '1049k' })
  })

  it('reports a documented model that is no longer in the catalogue', () => {
    const findings = checkDocumentedRows(
      [row('vendor/gone', '$0.10', '$0.40', '131k')],
      catalogue([{ id: 'vendor/other', input: 0.1, output: 0.4, context: 131072 }])
    )

    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({ kind: 'row-delisted', model: 'vendor/gone' })
  })

  it('reports a cell it cannot read rather than skipping it', () => {
    const findings = checkDocumentedRows(
      [row('vendor/model', 'cheap', '$0.40', '131k')],
      catalogue([{ id: 'vendor/model', input: 0.1, output: 0.4, context: 131072 }])
    )

    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({ kind: 'unreadable', field: 'input $/M', documented: 'cheap' })
  })
})

describe('extractProfileModels', () => {
  it('reads every shipped profile and fallback profile', () => {
    const profiles = extractProfileModels(readRepoFile(PROFILE_FILE))

    expect(profiles).toEqual([
      { id: 'fast-lite', section: 'profiles', provider: 'openrouter', model: 'google/gemini-2.5-flash-lite' },
      { id: 'creative', section: 'profiles', provider: 'openrouter', model: 'google/gemini-2.5-flash-lite' },
      { id: 'creative-long', section: 'profiles', provider: 'openrouter', model: 'qwen/qwen3-235b-a22b-2507' },
      {
        id: 'cheap-fallback',
        section: 'fallbackProfiles',
        provider: 'openrouter',
        model: 'mistralai/mistral-small-2603',
      },
    ])
  })
})

describe('checkProfileModels', () => {
  const shipped = [
    { id: 'fast-lite', section: 'profiles', provider: 'openrouter', model: 'vendor/live' },
    { id: 'cheap-fallback', section: 'fallbackProfiles', provider: 'openrouter', model: 'vendor/gone' },
  ]

  it('reports a fallback profile pinned to a delisted model', () => {
    const findings = checkProfileModels(shipped, catalogue([{ id: 'vendor/live' }]))

    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({
      kind: 'profile-delisted',
      id: 'cheap-fallback',
      section: 'fallbackProfiles',
      model: 'vendor/gone',
    })
  })

  it('reports nothing when every profile model is still listed', () => {
    const findings = checkProfileModels(shipped, catalogue([{ id: 'vendor/live' }, { id: 'vendor/gone' }]))

    expect(findings).toEqual([])
  })

  it('leaves profiles on other providers alone', () => {
    const findings = checkProfileModels(
      [{ id: 'local', section: 'profiles', provider: 'claude-cli', model: 'haiku' }],
      catalogue([{ id: 'vendor/live' }])
    )

    expect(findings).toEqual([])
  })
})

describe('indexCatalogue', () => {
  it('rejects a payload without a model array', () => {
    expect(() => indexCatalogue({ models: [] })).toThrow(/data/)
  })

  it('rejects an empty catalogue', () => {
    expect(() => indexCatalogue({ data: [] })).toThrow(/empty/)
  })
})

describe('describeFetchFailure', () => {
  // The shape Node actually rejects with when AbortSignal.timeout fires on a
  // fetch: a DOMException whose own message names neither the endpoint nor the
  // budget, which is why it gets rewritten rather than rethrown.
  const timeoutError = new DOMException('The operation was aborted due to timeout', 'TimeoutError')

  it('names the endpoint and the budget when the fetch times out', () => {
    const described = describeFetchFailure(timeoutError)

    expect(described.message).toContain(CATALOGUE_URL)
    expect(described.message).toContain(`${FETCH_TIMEOUT_MS}ms`)
    expect(described.message).toMatch(/timed out/)
  })

  it('recognises a timeout reported as the cause of a wrapper error', () => {
    const wrapped = new TypeError('fetch failed', { cause: timeoutError })

    expect(describeFetchFailure(wrapped).message).toMatch(/timed out after \d+ms/)
  })

  it('recognises a plain abort as well as a timeout', () => {
    const aborted = new DOMException('This operation was aborted', 'AbortError')

    expect(describeFetchFailure(aborted).message).toMatch(/timed out/)
  })

  it('leaves a non-2xx status error to speak for itself', () => {
    const httpError = new Error('GET https://openrouter.ai/api/v1/models returned HTTP 503')

    expect(describeFetchFailure(httpError)).toBe(httpError)
  })

  it('turns a non-Error rejection into an Error', () => {
    const described = describeFetchFailure('socket hang up')

    expect(described).toBeInstanceOf(Error)
    expect(described.message).toBe('socket hang up')
  })
})
