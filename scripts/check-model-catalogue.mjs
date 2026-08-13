#!/usr/bin/env node
/**
 * Checks this repo's hand-maintained OpenRouter model documentation against the
 * live catalogue at https://openrouter.ai/api/v1/models.
 *
 * Run it with `pnpm check:models`. It is a maintainer command, deliberately
 * outside `pnpm build`, `pnpm test` and `pnpm lint`, so that nothing routine
 * depends on a third-party endpoint being reachable — see the "OpenRouter
 * catalogue drift" section of docs/DEVELOPER-GUIDE.md for the reasoning.
 *
 * Two things are checked, and the second one is the reason the first exists:
 *
 *   1. Every documented price/context row in DOCUMENTED_TABLE_FILES, against
 *      the catalogue's pricing and context_length.
 *   2. Every model a shipped profile or fallbackProfile is pinned to. A model
 *      that has left the catalogue is a live 404 for anyone running the
 *      defaults, not merely a stale menu.
 *
 * Exit status: 0 clean, 1 drift found, 2 the catalogue could not be read.
 *
 * Usage:
 *   pnpm check:models                       # fetch the live catalogue
 *   pnpm check:models --catalogue=<file>    # read a saved payload instead
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { parse as parseYaml } from 'yaml'

export const CATALOGUE_URL = 'https://openrouter.ai/api/v1/models'

/**
 * Wall-clock budget for the whole fetch — connect, headers and the ~670KB body,
 * which the abort signal covers to the last byte. Without it a stalled endpoint
 * wedges the command indefinitely instead of failing.
 *
 * 15s, not the 2s that `fetchOpenRouterAccountState` spends on a 1KB response:
 * this payload is three orders of magnitude larger, and 2s would demand ~2.7Mbps
 * sustained, false-failing on any merely slow link. 15s clears a ~360Kbps link
 * while still bounding a wedge to something a maintainer will wait through. The
 * fetch takes ~0.1s on a healthy connection, so the budget is pure headroom.
 */
export const FETCH_TIMEOUT_MS = 15000

/** The shipped defaults, and the only place profiles are declared. */
export const PROFILE_FILE = 'assets/sidekick/defaults/llm.defaults.yaml'

/** Files holding a hand-maintained model price table, repo-root relative. */
export const DOCUMENTED_TABLE_FILES = [PROFILE_FILE, 'packages/sidekick-plugin/skills/sidekick-setup/resources/LLM.md']

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Cell delimiters. Both ASCII and box-drawing forms are accepted in the same
 * table: a row that switched to `|` once escaped an audit that grepped for `│`
 * alone, and a checker that repeats that mistake under-reports in silence.
 */
const CELL_DELIMITER = /[│|┃]/

/** Rules, borders and separators — skipped without closing the table. */
const BORDER_LINE = /^[\s\-–—─═:+|│┃┌┬┐├┼┤└┴┘╔╦╗╠╬╣╚╩╝]+$/

/** An OpenRouter model id. Anything else in a Model column is not ours. */
const MODEL_ID = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:-]*$/i

// ---------------------------------------------------------------------------
// Catalogue
// ---------------------------------------------------------------------------

/**
 * Indexes a catalogue payload by model id. Throws rather than returning an
 * empty index, so a payload whose shape has changed fails loudly instead of
 * reporting every documented model as delisted.
 */
export function indexCatalogue(payload) {
  const data = payload?.data
  if (!Array.isArray(data)) {
    throw new Error('catalogue payload has no `data` array — the endpoint shape has changed')
  }
  if (data.length === 0) {
    throw new Error('catalogue payload is empty')
  }

  const index = new Map()
  for (const model of data) {
    if (typeof model?.id === 'string') index.set(model.id, model)
  }
  if (index.size === 0) {
    throw new Error('catalogue payload contains no model ids — the endpoint shape has changed')
  }
  return index
}

/**
 * Renders a fetch rejection as one actionable line. An abort must name its
 * budget: `AbortError` on its own tells a maintainer nothing about why the
 * command stopped, or how long it waited. Anything else passes through, so a
 * non-2xx status keeps its own message.
 */
export function describeFetchFailure(error, timeoutMs = FETCH_TIMEOUT_MS, url = CATALOGUE_URL) {
  const names = [error?.name, error?.cause?.name]
  if (names.includes('TimeoutError') || names.includes('AbortError')) {
    return new Error(`GET ${url} timed out after ${timeoutMs}ms — the endpoint is unreachable or stalled`)
  }
  return error instanceof Error ? error : new Error(String(error))
}

async function fetchCatalogue() {
  let payload
  try {
    const response = await fetch(CATALOGUE_URL, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    if (!response.ok) {
      throw new Error(`GET ${CATALOGUE_URL} returned HTTP ${response.status}`)
    }
    payload = await response.json()
  } catch (error) {
    throw describeFetchFailure(error)
  }

  const index = indexCatalogue(payload)
  if (index.size < 50) {
    throw new Error(`catalogue returned only ${index.size} models — refusing to trust it`)
  }
  return index
}

// ---------------------------------------------------------------------------
// Reading the documented tables
// ---------------------------------------------------------------------------

function stripCommentMarker(line) {
  const trimmed = line.trim()
  return trimmed.startsWith('#') ? trimmed.slice(1).trim() : trimmed
}

function splitRow(text) {
  if (!CELL_DELIMITER.test(text)) return null
  const cells = text.split(CELL_DELIMITER)
  if (cells[0].trim() === '') cells.shift()
  if (cells.length > 0 && cells[cells.length - 1].trim() === '') cells.pop()
  if (cells.length < 2) return null
  return cells.map((cell) => cell.trim())
}

function normalizeHeaderCell(cell) {
  return cell.replace(/[`*$]/g, '').replace(/\s+/g, ' ').trim().toLowerCase()
}

/**
 * Recognises the header of a price table. Requiring both a Model column and an
 * input-price column is what keeps the "Suggested allowlist" tables out: their
 * second column holds provider routing slugs such as `deepinfra/fp8`, which
 * look exactly like model ids and are correctly absent from the catalogue.
 */
function headerColumns(cells) {
  const indexOf = (pattern) => cells.findIndex((cell) => pattern.test(normalizeHeaderCell(cell)))
  const model = indexOf(/^model$/)
  const input = indexOf(/^input\b.*\/\s*m$/)
  const output = indexOf(/^output\b.*\/\s*m$/)
  const context = indexOf(/^context/)
  if (model === -1 || input === -1) return null
  return { model, input, output, context }
}

function cellAt(cells, index) {
  if (index === -1 || index === undefined) return ''
  return (cells[index] ?? '').replace(/[`*]/g, '').trim()
}

/**
 * Extracts every price-table row naming an OpenRouter model id, from either a
 * markdown table or a box-drawing table embedded in YAML comments.
 */
export function extractPriceTableRows(text, file) {
  const rows = []
  let columns = null

  text.split(/\r?\n/).forEach((rawLine, offset) => {
    const line = stripCommentMarker(rawLine)
    if (line === '') {
      columns = null
      return
    }
    if (BORDER_LINE.test(line)) return

    const cells = splitRow(line)
    if (!cells) {
      columns = null
      return
    }

    const header = headerColumns(cells)
    if (header) {
      columns = header
      return
    }
    if (!columns) return

    const model = cellAt(cells, columns.model)
    if (!MODEL_ID.test(model)) return

    rows.push({
      file,
      line: offset + 1,
      model,
      input: cellAt(cells, columns.input),
      output: cellAt(cells, columns.output),
      context: cellAt(cells, columns.context),
    })
  })

  return rows
}

// ---------------------------------------------------------------------------
// Reading the shipped profiles
// ---------------------------------------------------------------------------

/** Reads `profiles` and `fallbackProfiles` out of the shipped defaults. */
export function extractProfileModels(yamlText) {
  const document = parseYaml(yamlText)
  const profiles = []

  for (const section of ['profiles', 'fallbackProfiles']) {
    const entries = document?.[section]
    if (!entries || typeof entries !== 'object') continue

    for (const [id, profile] of Object.entries(entries)) {
      if (!profile || typeof profile !== 'object') continue
      profiles.push({ id, section, provider: profile.provider, model: profile.model })
    }
  }

  return profiles
}

// ---------------------------------------------------------------------------
// Comparing
// ---------------------------------------------------------------------------

/** Parses a documented price cell into a value and the precision it claims. */
function readPrice(cell) {
  const text = cell.replace(/[$,\s]/g, '')
  if (text === '' || text === '-' || text === '—') return { skip: true }
  if (/^free$/i.test(text)) return { value: 0, decimals: 2 }
  if (!/^\d+(\.\d+)?$/.test(text)) return { unreadable: true }
  const decimals = text.includes('.') ? text.split('.')[1].length : 0
  return { value: Number(text), decimals }
}

function readContext(cell) {
  const text = cell.replace(/\s/g, '')
  if (text === '' || text === '-' || text === '—') return { skip: true }
  const match = /^(\d+)k$/i.exec(text)
  if (!match) return { unreadable: true }
  return { value: Number(match[1]) }
}

function perMillion(price) {
  const value = Number(price)
  return Number.isFinite(value) ? value * 1e6 : undefined
}

/** Formats a $/M figure the way the tables do: at least 2 decimals, no padding. */
function formatPrice(value) {
  const trimmed = value.toFixed(6).replace(/0+$/, '').replace(/\.$/, '')
  const [whole, fraction = ''] = trimmed.split('.')
  return `$${whole}.${fraction.padEnd(2, '0')}`
}

function formatContext(contextLength) {
  return `${Math.round(contextLength / 1000)}k`
}

function comparePrice(row, field, cell, actual, findings) {
  const documented = readPrice(cell)
  if (documented.skip) return
  if (documented.unreadable || actual === undefined) {
    findings.push({ ...rowRef(row), kind: 'unreadable', field, documented: cell })
    return
  }
  if (actual.toFixed(documented.decimals) === documented.value.toFixed(documented.decimals)) return
  findings.push({
    ...rowRef(row),
    kind: 'row-drift',
    field,
    documented: cell,
    actual: formatPrice(actual),
  })
}

function rowRef(row) {
  return { file: row.file, line: row.line, model: row.model }
}

/** Compares documented rows against the catalogue. */
export function checkDocumentedRows(rows, index) {
  const findings = []

  for (const row of rows) {
    const model = index.get(row.model)
    if (!model) {
      findings.push({ ...rowRef(row), kind: 'row-delisted' })
      continue
    }

    comparePrice(row, 'input $/M', row.input, perMillion(model.pricing?.prompt), findings)
    comparePrice(row, 'output $/M', row.output, perMillion(model.pricing?.completion), findings)

    const context = readContext(row.context)
    if (context.skip) continue
    if (context.unreadable || typeof model.context_length !== 'number') {
      findings.push({ ...rowRef(row), kind: 'unreadable', field: 'context', documented: row.context })
      continue
    }
    const actual = formatContext(model.context_length)
    if (actual !== `${context.value}k`) {
      findings.push({
        ...rowRef(row),
        kind: 'row-drift',
        field: 'context',
        documented: row.context,
        actual,
      })
    }
  }

  return findings
}

/** Flags any OpenRouter model a shipped profile is pinned to that has been delisted. */
export function checkProfileModels(profiles, index) {
  return profiles
    .filter((profile) => profile.provider === 'openrouter' && typeof profile.model === 'string')
    .filter((profile) => !index.has(profile.model))
    .map((profile) => ({
      kind: 'profile-delisted',
      id: profile.id,
      section: profile.section,
      model: profile.model,
    }))
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

function describeRowFinding(finding) {
  const where = `${finding.file}:${finding.line}  ${finding.model}`
  if (finding.kind === 'row-delisted') {
    return `  DELISTED  ${where}\n            not in the catalogue — the row documents a model that no longer exists`
  }
  if (finding.kind === 'unreadable') {
    return `  UNREADABLE ${where}\n            ${finding.field}: cannot read "${finding.documented}"`
  }
  return `  DRIFT     ${where}\n            ${finding.field}: documented ${finding.documented}, catalogue ${finding.actual}`
}

function describeProfileFinding(finding) {
  return `  DELISTED  ${PROFILE_FILE}  ${finding.section}.${finding.id}\n            pinned to ${finding.model}, which is not in the catalogue — this profile 404s`
}

function report(lines) {
  process.stdout.write(`${lines.join('\n')}\n`)
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function readCatalogueArgument(argv) {
  const flag = argv.find((argument) => argument.startsWith('--catalogue='))
  return flag ? flag.slice('--catalogue='.length) : undefined
}

async function main(argv) {
  const lines = []
  const localCatalogue = readCatalogueArgument(argv)

  let index
  try {
    index = localCatalogue ? indexCatalogue(JSON.parse(readFileSync(localCatalogue, 'utf8'))) : await fetchCatalogue()
  } catch (error) {
    process.stderr.write(`Cannot read the OpenRouter catalogue: ${error.message}\n`)
    return 2
  }

  lines.push(`OpenRouter catalogue: ${index.size} models from ${localCatalogue ?? CATALOGUE_URL}`, '')

  const profiles = extractProfileModels(readFileSync(join(REPO_ROOT, PROFILE_FILE), 'utf8'))
  const openRouterProfiles = profiles.filter((profile) => profile.provider === 'openrouter')
  const profileFindings = checkProfileModels(profiles, index)

  lines.push(`Shipped profile models (${openRouterProfiles.length} on OpenRouter)`)
  if (profileFindings.length === 0) {
    lines.push('  OK        every profile and fallbackProfile model is still listed')
  } else {
    lines.push(...profileFindings.map(describeProfileFinding))
  }
  lines.push('')

  const rowFindings = []
  for (const file of DOCUMENTED_TABLE_FILES) {
    const rows = extractPriceTableRows(readFileSync(join(REPO_ROOT, file), 'utf8'), file)
    const findings = checkDocumentedRows(rows, index)
    rowFindings.push(...findings)

    lines.push(`${file} (${rows.length} model rows)`)
    lines.push(
      findings.length === 0
        ? '  OK        prices and context match the catalogue'
        : findings.map(describeRowFinding).join('\n')
    )
    lines.push('')
  }

  const total = profileFindings.length + rowFindings.length
  lines.push(total === 0 ? 'No drift.' : `${total} problem(s) found.`)
  report(lines)
  return total === 0 ? 0 : 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (error) => {
      process.stderr.write(`${error.stack ?? error}\n`)
      process.exitCode = 2
    }
  )
}
