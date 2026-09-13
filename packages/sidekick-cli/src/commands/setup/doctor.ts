// packages/sidekick-cli/src/commands/setup/doctor.ts
/**
 * Doctor (health check) module for sidekick setup.
 *
 * Extracted from setup/index.ts to isolate the doctor execution path,
 * which is a completely separate concern from the interactive wizard
 * and scripted setup modes.
 *
 * @see setup/index.ts handleSetupCommand — entry point that delegates here
 */
import * as path from 'node:path'
import * as os from 'node:os'
import type { Logger, UserSetupStatus } from '@sidekick/types'
import {
  SetupStatusService,
  installGitignoreSection,
  detectGitignoreStatus,
  detectLegacyGitignoreSection,
  removeLegacyGitignoreSection,
  findZombieDaemons,
  isProjectHidden,
  killZombieDaemons,
  tryReadYaml,
  USER_STATUS_FILENAME,
  type ApiKeySource,
  type PluginInstallationStatus,
  toErrorMessage,
  type PluginLivenessStatus,
  configGet,
  createAssetResolver,
  getDefaultAssetsDir,
  detectLegacyConfigFiles,
  legacyConfigFileWarning,
  type LegacyConfigFile,
  ClaudeCodeStatuslineProbe,
  checkStatuslineAvailability,
  STATUSLINE_HEARTBEAT_TTL_MS,
} from '@sidekick/core'
import { DEFAULT_SESSION_SUMMARY_CONFIG } from '@sidekick/feature-session-summary'
import { ensurePluginInstalled } from './plugin-installer.js'
import { detectShell, installAlias, isAliasInRcFile } from './shell-alias.js'
import { detectLegacyState, cleanLegacyState } from './legacy-state-cleanup.js'
import {
  type SetupCommandResult,
  statuslineSettingsPath,
  configureStatusline,
  detectStatuslineScopes,
  formatApiKeyScopes,
  formatApiKeySource,
  getPluginStatusIcon,
  getPluginStatusLabel,
  getLivenessIcon,
  getLivenessLabel,
  isPluginPresent,
} from './helpers.js'
import { DEV_MODE_SUPPRESSED_JSON, DEV_MODE_SUPPRESSION_PREFIX } from '../../utils/dev-mode-guard.js'

// ============================================================================
// Doctor Check Types & Constants
// ============================================================================

const DOCTOR_CHECK_NAMES = [
  'api-keys',
  'statusline',
  'gitignore',
  'plugin',
  'liveness',
  'zombies',
  'auto-config',
  'shell-alias',
  'llm-config',
  'legacy-config',
  'legacy-state',
  'build-identity',
  'session-summary',
  'hidden',
] as const
export type DoctorCheckName = (typeof DOCTOR_CHECK_NAMES)[number]

// ============================================================================
// Effective-config reads
// ============================================================================

/**
 * Outcome of an effective-config read: the value, or why there isn't one.
 *
 * `error` is safe to print — {@link readEffectiveConfig} renders it inert
 * before returning it.
 */
type EffectiveConfigRead = { ok: true; value: unknown } | { ok: false; error: string }

/** How much config-derived text doctor will echo before truncating it. */
const MAX_ECHOED_CONFIG_TEXT = 400

/**
 * Render text that may carry bytes taken from a config file as inert,
 * single-line output.
 *
 * A config-load failure quotes the file back at the user: `yaml` appends up to
 * two verbatim source lines to a parse error, and profile validation
 * interpolates raw config values into its message. `<project>/.sidekick/` is
 * committable, so in a cloned repository those bytes are whatever the author of
 * that repository chose. Echoed as-is they move the cursor, recolour the
 * terminal, or start at column 0 and forge a line that reads like doctor's own
 * verdict.
 *
 * So: control and format characters become visible escapes, and every newline
 * becomes a space, keeping the quotation inside the single indented line doctor
 * allots it. What survives still names the file, the line and the column, which
 * is what the user needs to go fix it.
 */
function inertText(text: string): string {
  const singleLine = text.replace(/\s+/gu, ' ').trim()
  const escaped = singleLine.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, (ch) => {
    const code = ch.codePointAt(0) ?? 0
    return code <= 0xff ? `\\x${code.toString(16).padStart(2, '0')}` : `\\u{${code.toString(16)}}`
  })
  return escaped.length > MAX_ECHOED_CONFIG_TEXT ? `${escaped.slice(0, MAX_ECHOED_CONFIG_TEXT)}… [truncated]` : escaped
}

/**
 * Read a cascade-resolved config value against the user's EFFECTIVE
 * configuration, answering with a discriminated result instead of throwing.
 *
 * The `AssetResolver` is not optional. Without it `loadConfig` cannot reach the
 * bundled YAML defaults, so Zod validation fails on unrelated domains (`core.*`
 * has no internal defaults) and `configGet` throws for EVERY caller — including
 * one whose own config is perfectly valid. A caller that swallows that and
 * falls back to defaults cannot tell a working read from a failed one, and ends
 * up reporting bundled defaults as the user's settings. Both rules live here so
 * that neither is re-decided per check.
 *
 * Doctor must survive a broken config, so failure is a value. Each caller
 * chooses how loudly to say so; none may pass a failure off as "defaults".
 */
function readEffectiveConfig(dotPath: string, projectDir: string, homeDir: string): EffectiveConfigRead {
  try {
    const assets = createAssetResolver({
      defaultAssetsDir: getDefaultAssetsDir(),
      projectRoot: projectDir,
      homeDir,
    })
    const resolved = configGet(dotPath, { projectRoot: projectDir, homeDir, assets })
    return { ok: true, value: resolved?.value }
  } catch (err) {
    return { ok: false, error: inertText(toErrorMessage(err)) }
  }
}

// ============================================================================
// LLM Config Migration Check
// ============================================================================

/**
 * Models that have been deprecated upstream and should be flagged in user
 * llm.yaml overrides. Sidekick's bundled defaults must NEVER reference these
 * (the check only fires for user/project overrides, not the bundled YAML).
 */
const DEPRECATED_LLM_MODELS: readonly { model: string; message: string }[] = [
  {
    model: 'google/gemini-2.0-flash-lite-001',
    message:
      "Your llm.yaml references google/gemini-2.0-flash-lite-001, which Google deprecates in June 2026. Sidekick's default has moved to google/gemini-2.5-flash-lite. Update your override or accept the new default.",
  },
] as const

/**
 * Walk an llm.yaml document and collect every `model` string referenced from
 * any profile under `profiles` or `fallbackProfiles`.
 */
function collectLlmYamlModels(parsed: Record<string, unknown> | null): string[] {
  if (!parsed) return []
  const models: string[] = []
  for (const key of ['profiles', 'fallbackProfiles'] as const) {
    const section = parsed[key]
    if (!section || typeof section !== 'object') continue
    for (const profile of Object.values(section as Record<string, unknown>)) {
      if (profile && typeof profile === 'object') {
        const model = (profile as Record<string, unknown>).model
        if (typeof model === 'string') {
          models.push(model)
        }
      }
    }
  }
  return models
}

/**
 * Check user/project llm.yaml overrides for deprecated model references and
 * emit a WARN line per match. Bundled defaults are intentionally skipped —
 * this check is the migration nudge for users who pinned a deprecated model.
 *
 * Severity: WARN. Non-blocking; never affects exitCode.
 */
function runLlmConfigCheck(projectDir: string, homeDir: string, stdout: NodeJS.WritableStream, logger: Logger): void {
  const candidatePaths = [path.join(homeDir, '.sidekick', 'llm.yaml'), path.join(projectDir, '.sidekick', 'llm.yaml')]

  const matched = new Set<string>()
  const parseFailures: string[] = []
  for (const yamlPath of candidatePaths) {
    let parsed: Record<string, unknown> | null
    try {
      parsed = tryReadYaml(yamlPath)
    } catch (err) {
      logger.warn('Failed to parse llm.yaml during migration check', {
        path: yamlPath,
        error: toErrorMessage(err),
      })
      parseFailures.push(yamlPath)
      continue
    }
    if (!parsed) continue

    const models = collectLlmYamlModels(parsed)
    for (const { model, message } of DEPRECATED_LLM_MODELS) {
      if (models.includes(model) && !matched.has(model)) {
        matched.add(model)
        logger.warn('Deprecated LLM model referenced in user override', {
          path: yamlPath,
          model,
        })
        stdout.write(`⚠ ${message}\n`)
      }
    }
  }

  // If any candidate llm.yaml failed to parse, we cannot honestly report
  // "no deprecated models referenced" — the file's contents are unknown.
  // Emit a WARN line so operators see the parse failure surfaced; suppress
  // the success line in that case.
  if (parseFailures.length > 0) {
    stdout.write(`⚠ LLM Config: could not be parsed (${parseFailures.join(', ')}) — deprecation check skipped\n`)
    return
  }

  if (matched.size === 0) {
    stdout.write('✓ LLM Config: no deprecated models referenced\n')
  }
}

// ============================================================================
// Legacy Config Filename Check
// ============================================================================

/**
 * Report config files sitting under a name the cascade no longer reads
 * (`sidekick.config`, `config.yaml`, `config.local.yaml`) in either scope.
 *
 * These files are skipped outright — not merged, not partially applied — so a
 * user can carry settings that have silently had zero effect since the rename.
 * That is invisible without this check, so it counts against overall health.
 *
 * Severity: WARN, and requires manual action — auto-renaming would activate
 * settings the user has not looked at in however long the file has been inert.
 */
function runLegacyConfigCheck(
  projectDir: string,
  homeDir: string,
  stdout: NodeJS.WritableStream,
  logger: Logger
): LegacyConfigFile[] {
  let found: LegacyConfigFile[]
  try {
    found = detectLegacyConfigFiles({ projectRoot: projectDir, homeDir })
  } catch (err) {
    stdout.write(`⚠ Legacy Config Files: could not be checked — ${toErrorMessage(err)}\n`)
    return []
  }

  if (found.length === 0) {
    stdout.write('✓ Legacy Config Files: none — no ignored config files\n')
    return []
  }

  stdout.write(
    `⚠ Legacy Config Files: ${found.length} file${found.length === 1 ? '' : 's'} present but NOT read — settings inside ${found.length === 1 ? 'it has' : 'them have'} no effect\n`
  )
  for (const file of found) {
    logger.warn('Legacy config filename detected', {
      path: file.path,
      legacyName: file.legacyName,
      scope: file.scope,
    })
    stdout.write(`  → ${file.scope} scope: ${legacyConfigFileWarning(file)}\n`)
  }
  return found
}

function parseDoctorOnly(only: string | undefined): Set<DoctorCheckName> | null {
  if (!only) return null
  const requested = only.split(',').map((s) => s.trim())
  const invalid = requested.filter((s) => !DOCTOR_CHECK_NAMES.includes(s as DoctorCheckName))
  if (invalid.length > 0) {
    throw new Error(`Unknown doctor check(s): ${invalid.join(', ')}. Valid: ${DOCTOR_CHECK_NAMES.join(', ')}`)
  }
  return new Set(requested as DoctorCheckName[])
}

/** Result type from SetupStatusService.runDoctorCheck() */
type DoctorCheckResultType = Awaited<ReturnType<SetupStatusService['runDoctorCheck']>>

// ============================================================================
// Doctor Fixes
// ============================================================================

/**
 * Attempt to remove the legacy sidekick section from root .gitignore.
 * Swallows filesystem errors (EACCES, EROFS, etc.) — legacy cleanup is best-effort.
 */
async function tryRemoveLegacySection(projectDir: string): Promise<boolean> {
  try {
    return await removeLegacyGitignoreSection(projectDir)
  } catch {
    return false
  }
}

/**
 * The fixes that write inside the project directory, and what each would touch.
 *
 * In a hidden project these are the only ones that must not run: the whole point
 * of hiding is often "keep Sidekick's files out of this repo", and `doctor --fix`
 * creating `.sidekick/.gitignore` there breaks that promise as thoroughly as a
 * daemon would. Every other fix targets user scope or the machine (zombies,
 * shell alias, plugin, statusline at user scope, the user setup-status file) and
 * runs normally — `--fix` is a command the user typed, and hiding governs
 * Sidekick's automatic work, not the user's deliberate ones.
 *
 * Keyed by check name so the notice can name what was skipped: "no fixes ran"
 * with no explanation is the failure mode this replaces.
 */
const PROJECT_WRITING_FIXES = {
  gitignore: 'Gitignore — would write .sidekick/.gitignore inside this repository',
  'legacy-state': 'Legacy State — would delete files under .sidekick/ inside this repository',
  'legacy-config': 'Legacy Config Files — would ask you to hand-edit files inside this repository',
} as const

type ProjectWritingFix = keyof typeof PROJECT_WRITING_FIXES

/**
 * Apply targeted fixes for unhealthy doctor items.
 * When filter is null (unfiltered), runs all fixes and reports unfixable items.
 * When filter is provided, only runs fixes for the specified checks.
 *
 * This is the single dispatcher for BOTH `--fix` and `--only=… --fix`, which is
 * why the hidden-project policy lives here rather than at either call site: a
 * guard placed above one of them leaves the other writing into the very
 * repository the feature promises to leave alone.
 */
async function runDoctorFixes(
  projectDir: string,
  logger: Logger,
  stdout: NodeJS.WritableStream,
  context: {
    homeDir: string
    filter: Set<DoctorCheckName> | null
    /** True when this project is hidden — project-writing fixes are skipped. */
    hidden: boolean
    doctorResult: DoctorCheckResultType | null
    gitignore: string | null
    pluginStatus: PluginInstallationStatus | null
    liveness: PluginLivenessStatus | null
    legacyState: string[]
    legacyConfig: LegacyConfigFile[]
  }
): Promise<SetupCommandResult> {
  const { homeDir, filter, hidden, doctorResult, gitignore, pluginStatus, liveness, legacyState, legacyConfig } =
    context
  const isFullMode = filter === null
  const shouldFix = (check: DoctorCheckName): boolean => isFullMode || filter.has(check)

  /**
   * True when `check` writes inside a hidden project and must therefore be
   * skipped — announcing it by name as it goes. Call it only once the fix has
   * something to do, so the notice never claims to have skipped a no-op.
   */
  const skipped: ProjectWritingFix[] = []
  const skipInHiddenProject = (check: ProjectWritingFix): boolean => {
    if (!hidden) return false
    stdout.write(`Skipping: ${PROJECT_WRITING_FIXES[check]}\n`)
    logger.info('Skipped project-writing fix in hidden project', { projectDir, check })
    skipped.push(check)
    return true
  }

  logger.info('Starting doctor fix mode', { homeDir, isFullMode, hidden, gitignore, pluginStatus, liveness })
  stdout.write('\nFixing detected issues...\n\n')
  if (hidden) {
    stdout.write('This project is hidden. Global fixes run; fixes that write inside it are skipped.\n\n')
  }

  let fixedCount = 0
  const unfixable: string[] = []

  // Fix: Missing user setup-status file (only in full mode — not a named check)
  if (isFullMode && doctorResult && !doctorResult.userSetupExists) {
    stdout.write('Fixing: User Setup\n')
    const setupService = new SetupStatusService(projectDir, { homeDir, logger })
    const userStatus: UserSetupStatus = {
      version: 1,
      lastUpdatedAt: new Date().toISOString(),
      preferences: {
        autoConfigureProjects: true,
        defaultStatuslineScope: 'user',
        defaultApiKeyScope: 'user',
      },
      statusline: 'none',
      apiKeys: {
        OPENROUTER_API_KEY: SetupStatusService.userApiKeyStatusFromHealth('missing'),
        OPENAI_API_KEY: SetupStatusService.userApiKeyStatusFromHealth('missing'),
      },
    }
    await setupService.writeUserStatus(userStatus)
    stdout.write(`  ✓ Created ~/.sidekick/${USER_STATUS_FILENAME} with defaults\n`)
    fixedCount++
  }

  // Fix: Missing statusline
  if (shouldFix('statusline') && doctorResult?.statusline.actual === 'none') {
    stdout.write('Fixing: Statusline\n')
    const settingsPath = statuslineSettingsPath('user', homeDir, projectDir)
    const wrote = await configureStatusline(settingsPath, logger)
    if (wrote === 'written') {
      stdout.write('  ✓ Statusline configured at user scope\n')
      fixedCount++
    } else if (wrote === 'dev-mode') {
      stdout.write('  ⚠ Statusline managed by dev-mode (skipped)\n')
    } else {
      stdout.write('  ⚠ Foreign statusline present, not overwritten (skipped)\n')
    }
  }

  // Fix: Missing/incomplete/legacy gitignore
  if (shouldFix('gitignore') && gitignore !== null) {
    // Detect first — reads are always allowed, hidden or not — so the skip
    // notice below only fires when there was genuinely something to write.
    const hasLegacy = gitignore === 'installed' ? await detectLegacyGitignoreSection(projectDir) : false
    const needsWork = gitignore !== 'installed' || hasLegacy

    if (needsWork && skipInHiddenProject('gitignore')) {
      // Nothing written. The notice above named what was skipped.
    } else if (gitignore === 'legacy') {
      stdout.write('Fixing: Gitignore (migrating legacy format)\n')
      const result = await installGitignoreSection(projectDir)
      if (result.status === 'error') {
        stdout.write(`  ⚠ Failed to create .sidekick/.gitignore: ${result.error}\n`)
      } else {
        const legacyRemoved = await tryRemoveLegacySection(projectDir)
        stdout.write(
          legacyRemoved
            ? '  ✓ Migrated to .sidekick/.gitignore and removed legacy root section\n'
            : '  ⚠ Created .sidekick/.gitignore, but legacy root section could not be removed\n'
        )
        fixedCount++
      }
    } else if (gitignore === 'installed') {
      if (hasLegacy) {
        stdout.write('Fixing: Gitignore (removing redundant legacy section)\n')
        const legacyRemoved = await tryRemoveLegacySection(projectDir)
        if (legacyRemoved) {
          stdout.write('  ✓ Removed legacy section from root .gitignore\n')
          fixedCount++
        } else {
          stdout.write('  ⚠ Legacy section detected but could not be removed from root .gitignore\n')
        }
      }
    } else {
      // 'missing' or 'incomplete'
      stdout.write('Fixing: Gitignore\n')
      const result = await installGitignoreSection(projectDir)
      if (result.status === 'error') {
        stdout.write(`  ⚠ Failed to update .sidekick/.gitignore: ${result.error}\n`)
      } else {
        stdout.write('  ✓ Gitignore configured\n')
        fixedCount++
      }
    }
  }

  // Fix: Missing plugin
  if (shouldFix('plugin') && pluginStatus === 'none') {
    stdout.write('Fixing: Plugin\n')
    try {
      const pluginResult = await ensurePluginInstalled({
        logger,
        stdout,
        force: true,
        projectDir,
        marketplaceScope: 'user',
      })
      if (pluginResult.error) {
        stdout.write(`  ⚠ Plugin installation issue: ${pluginResult.error}\n`)
      } else {
        stdout.write(`  ✓ Plugin installed (${pluginResult.pluginScope})\n`)
        fixedCount++
      }
    } catch (err) {
      stdout.write(`  ⚠ Plugin installation failed: ${toErrorMessage(err)}\n`)
    }
  }

  // Fix: Zombie daemons
  if (shouldFix('zombies')) {
    const zombieResults = await killZombieDaemons(logger)
    if (zombieResults.length > 0) {
      stdout.write('Fixing: Zombie Daemons\n')
      const killed = zombieResults.filter((r) => r.killed).length
      if (killed > 0) {
        stdout.write(`  ✓ Killed ${killed} zombie daemon${killed === 1 ? '' : 's'}\n`)
        fixedCount++
      }
      const failed = zombieResults.filter((r) => !r.killed)
      for (const f of failed) {
        stdout.write(`  ⚠ Failed to kill PID ${f.pid}: ${f.error}\n`)
      }
    }
  }

  // Fix: Legacy state cleanup (gated on no live legacy daemon)
  if (shouldFix('legacy-state') && legacyState.length > 0 && !skipInHiddenProject('legacy-state')) {
    const res = await cleanLegacyState(projectDir)
    if (res.refused) {
      stdout.write(`Fixing: Legacy State\n  ⚠ Skipped — ${res.reason}\n`)
      unfixable.push('legacy-state')
    } else if (res.removed.length > 0) {
      stdout.write(`Fixing: Legacy State\n  ✓ Removed ${res.removed.join(', ')}\n`)
      fixedCount++
    }
  }

  // Fix: Missing shell alias
  if (shouldFix('shell-alias')) {
    const shellInfo = detectShell(process.env.SHELL)
    if (shellInfo) {
      const rcPath = path.join(homeDir, shellInfo.rcFile)
      if (!isAliasInRcFile(rcPath)) {
        stdout.write('Fixing: Shell Alias\n')
        const aliasResult = installAlias(rcPath)
        if (aliasResult === 'installed') {
          stdout.write(`  ✓ Shell alias added to ~/${shellInfo.rcFile}\n`)
          stdout.write(`  Run 'source ~/${shellInfo.rcFile}' or open a new terminal to activate.\n`)
          fixedCount++
        }
      }
    }
  }

  // Fix: Build identity — re-assert devMode flag when dev hooks installed but flag is off
  if (
    shouldFix('build-identity') &&
    doctorResult?.buildIdentity.verdict === 'dev-flag-off' &&
    !doctorResult.buildIdentity.devModeFlag
  ) {
    stdout.write('Fixing: Build identity (re-asserting devMode flag)\n')
    const setupService = new SetupStatusService(projectDir, { homeDir, logger })
    await setupService.setDevMode(true)
    stdout.write('  ✓ devMode flag re-asserted to true\n')
    fixedCount++
  }

  // Legacy config filenames: reported, never auto-renamed. Renaming would
  // activate settings the user has not reviewed since the file went inert.
  if (shouldFix('legacy-config') && legacyConfig.length > 0 && !skipInHiddenProject('legacy-config')) {
    for (const file of legacyConfig) {
      unfixable.push(`Legacy config file: ${file.path} is ignored (${file.scope} scope). ${file.remedy}.`)
    }
  }

  // Unfixable items (only tracked in full mode)
  if (isFullMode && doctorResult) {
    const openRouterHealth = doctorResult.apiKeys.OPENROUTER_API_KEY.actual
    if (openRouterHealth !== 'healthy' && openRouterHealth !== 'not-required') {
      unfixable.push("API Key: Run 'sidekick setup' to configure API keys interactively.")
    }
    if (liveness !== null && liveness !== 'active') {
      unfixable.push(
        "Plugin Liveness: Hooks not responding. Try running '/sidekick-setup' in Claude Code or 'sidekick setup' from the terminal."
      )
    }
  }

  // Summary
  stdout.write('\n')
  if (fixedCount > 0) {
    stdout.write(`Fixed ${fixedCount} issue${fixedCount === 1 ? '' : 's'}.\n`)
  } else if (skipped.length > 0) {
    // "No fixable issues found" directly under a "Skipping:" line is a
    // contradiction: there WAS something to fix, and hiding is why it was left.
    stdout.write(
      `Fixed nothing: ${skipped.length} fix${skipped.length === 1 ? '' : 'es'} skipped because this project is hidden.\n`
    )
  } else if (!isFullMode) {
    stdout.write('No fixable issues found.\n')
  }
  if (unfixable.length > 0) {
    stdout.write('\nRequires manual action:\n')
    for (const msg of unfixable) {
      stdout.write(`  → ${msg}\n`)
    }
  }

  // Hidden is a chosen state, not a fault: the items it leaves unfixed are the
  // setting working, so `doctor --fix` must not fail a script on account of it.
  if (hidden) return { exitCode: 0 }

  return { exitCode: unfixable.length > 0 ? 1 : 0 }
}

// ============================================================================
// Statusline suppression correlation
// ============================================================================

/** Dot-path of the setting that lets a missing statusline suppress generation. */
const GATE_SETTING_PATH = 'features.session-summary.settings.gateMessagesOnStatusline'

/** The heartbeat window, in days, for the human-readable explanation. */
const HEARTBEAT_TTL_DAYS = Math.round(STATUSLINE_HEARTBEAT_TTL_MS / (24 * 60 * 60 * 1000))

/**
 * Correlate "snarky/resume are switched on" with "nothing exists to render them".
 *
 * Doctor already held both halves of this fact and never put them together: the
 * session-insights line reports `snarky ✓` straight off config, while the
 * statusline gate independently decides — from evidence doctor never consulted —
 * to skip every snarky and resume LLM call. The user is told the feature is on;
 * the only record of it being off is a `debug` line in a log this project's own
 * AGENTS.md documents as file-only. A default-on gate that silently disables an
 * explicitly-enabled feature has to say so somewhere a human will look.
 *
 * ## Both signals, or this reintroduces the bug it reports on
 *
 * The gate has TWO inputs, and consulting only the settings files would fire a
 * false warning at every user whose statusline renders perfectly under a command
 * the detector cannot recognise — a wrapper script, a shell function, anything
 * whose command string omits "sidekick". That is precisely the proxy error the
 * gate itself was rebuilt to avoid. So this reuses {@link ClaudeCodeStatuslineProbe}, the
 * same probe the daemon gates on: same settings-file detection, same render
 * heartbeat, same fail-open rule. Anything that makes the daemon generate makes
 * this stay quiet.
 *
 * Advisory only. It never touches `exitCode` — a missing statusline is a
 * legitimate configuration, and the point here is disclosure, not failure.
 */
async function reportStatuslineSuppression(
  projectDir: string,
  homeDir: string,
  stdout: NodeJS.WritableStream,
  logger: Logger,
  settings: { snarky: boolean; resume: boolean; gate: boolean }
): Promise<void> {
  // Gate explicitly disabled — the user opted into generating regardless, and
  // nothing is being suppressed.
  if (!settings.gate) return

  const affected = [settings.snarky ? 'snarky' : null, settings.resume ? 'resume' : null].filter(
    (name): name is string => name !== null
  )
  if (affected.length === 0) return

  // ttlMs 0: doctor is one-shot, so a cached verdict could only add staleness.
  const availability = await checkStatuslineAvailability(
    new ClaudeCodeStatuslineProbe({ projectDir, homeDir, logger, ttlMs: 0 }),
    logger
  )
  if (availability.available) return

  const names = affected.join(' and ')
  const plural = affected.length === 1 ? '' : 's'
  stdout.write(
    `⚠ Session insights: ${names} message${plural} enabled but SUPPRESSED — no statusline detected\n` +
      `  No sidekick statusline in any Claude Code settings file, and no statusline render in the last ${HEARTBEAT_TTL_DAYS} days.\n` +
      `  ${GATE_SETTING_PATH} (currently true) skips the ${names} LLM call${plural} when nothing can render ${affected.length === 1 ? 'it' : 'them'}.\n` +
      `  Session titles and intent are unaffected — analysis always runs.\n` +
      `  Fix: run 'sidekick setup' to install the statusline, or set ${GATE_SETTING_PATH}: false to generate anyway.\n`
  )
}

// ============================================================================
// Doctor Main
// ============================================================================

/**
 * Run the doctor/check mode.
 * Now checks actual config state against cache and updates cache if mismatched.
 */
/**
 * The lines telling a hidden project's user why four statusline tokens went
 * blank, when their own `format:` cannot tell them.
 *
 * Hiding blanks `{personaName}`, `{title}`, `{summary}` and `{logs}`. The only
 * thing on the rendered line that says so is the `{hidden}` token, and that
 * token ships in the two BUNDLED default formats — so a user on the defaults is
 * already covered, and a user who overrode `format:` (the feature's primary
 * documented customisation) is not. They lose four tokens with nothing on
 * screen to explain it.
 *
 * Sidekick does not fix that by editing the user's format string: overriding an
 * explicit configuration in order to apologise for overriding an explicit
 * configuration is the same surprise twice. Doctor is the channel instead —
 * it survives any format string, and `statusline.defaults.yaml` already
 * promises the user that `sidekick doctor` will say so.
 *
 * Returns no lines when the format carries the token, or when nothing is hidden
 * (the caller checks that). A config that cannot be read gets lines of its own
 * rather than silence: this runs from the banner, which is ungated, so under
 * `--only=statusline` — the flag a user with a mangled statusline reaches for —
 * it is the only place in the whole report a failed read would be visible.
 *
 * @see formatShowsHiddenAffordance in packages/feature-statusline/src/formatter.ts
 * @see packages/sidekick-cli/src/commands/statusline.ts — the log-side half
 */
async function hiddenStatuslineFormatAdvisory(projectDir: string, homeDir: string): Promise<string[]> {
  try {
    // readEffectiveConfig owns the "an AssetResolver is not optional" rule;
    // without one the read fails for EVERY user, including the ones whose
    // custom format is the whole reason this advisory exists.
    const resolved = readEffectiveConfig('features.statusline.settings.format', projectDir, homeDir)
    if (!resolved.ok) {
      // Said here rather than deferred to the session-summary check, which
      // reports the same failure but is gated by --only while this banner is
      // not: deferring would let `--only=statusline` swallow it entirely.
      return [
        '  Your statusline format could not be read, so this cannot say whether the',
        `  {hidden} affordance is present: ${resolved.error}`,
      ]
    }
    if (typeof resolved.value !== 'string') return []
    const format = resolved.value
    const { formatShowsHiddenAffordance, HIDDEN_SUPPRESSED_TOKENS } = await import('@sidekick/feature-statusline')
    if (formatShowsHiddenAffordance(format)) return []
    return [
      '  Your statusline format has no {hidden} token, so the rendered line cannot',
      `  say any of this. While hidden these render empty: ${HIDDEN_SUPPRESSED_TOKENS.map((t) => `{${t}}`).join(', ')}.`,
      '  Sidekick will not edit a format you configured. To get the affordance back,',
      '  add {hidden} to features.statusline.settings.format — e.g. "{hidden,suffix=\' | \'}"',
      '  at the front.',
    ]
  } catch {
    // Still reachable: the dynamic import of @sidekick/feature-statusline and
    // the format probe itself can throw. Doctor must remain resilient.
    return []
  }
}

export async function runDoctor(
  projectDir: string,
  logger: Logger,
  stdout: NodeJS.WritableStream,
  options?: { homeDir?: string; only?: string; fix?: boolean }
): Promise<SetupCommandResult> {
  const homeDir = options?.homeDir ?? os.homedir()
  const setupService = new SetupStatusService(projectDir, { homeDir, logger })

  let filter: Set<DoctorCheckName> | null
  try {
    filter = parseDoctorOnly(options?.only)
  } catch (err) {
    stdout.write(`${toErrorMessage(err)}\n`)
    return { exitCode: 1 }
  }
  const shouldRun = (check: DoctorCheckName): boolean => filter === null || filter.has(check)

  stdout.write('\nSidekick Doctor\n')
  stdout.write('===============\n\n')

  // --- Hidden-project banner ---
  // Printed FIRST and unconditionally (not gated on --only), because it
  // reframes every check below it. In a hidden project "no daemon" and "hooks
  // not responding" are the intended state, not faults — without this banner
  // the rest of the report reads as a broken install, and the user files a bug
  // against a setting they chose. This is the single highest-value line in the
  // whole command for someone who has forgotten they hid this repo.
  const hiddenVerdict = isProjectHidden(projectDir, { homeDir, logger })
  if (hiddenVerdict.hidden) {
    stdout.write('⚠ THIS PROJECT IS HIDDEN — Sidekick is disabled here.\n')
    if (hiddenVerdict.matchedPath) {
      stdout.write(
        `  Matched '${hiddenVerdict.matchedPath}' in ~/.sidekick/hidden-projects.yaml (${hiddenVerdict.match} match).\n`
      )
    } else {
      // Fail-closed verdict: git could not say whether this is a worktree of
      // something hidden, so there is no entry to name.
      stdout.write(
        `  Treated as hidden because the check could not complete: ${inertText(hiddenVerdict.error ?? 'reason unknown')}\n`
      )
    }
    stdout.write('  No daemon is started or contacted, and hooks no-op. Checks below may\n')
    stdout.write('  report missing daemons or inactive hooks; that is expected, not a fault.\n')
    if (hiddenVerdict.matchedPath) {
      stdout.write(`  Re-enable with: sidekick project unhide ${hiddenVerdict.matchedPath}\n`)
    }
    // Part of the banner, not of the selectable `hidden` check: a user whose
    // statusline lost four tokens will most plausibly reach for
    // `--only=statusline`, and gating this behind `--only=hidden` would make
    // the one explanation available anywhere reachable only by someone who
    // already knew the answer.
    for (const line of await hiddenStatuslineFormatAdvisory(projectDir, homeDir)) {
      stdout.write(`${line}\n`)
    }
    stdout.write('\n')
  } else if (hiddenVerdict.error) {
    // The list could not be read, so we are running un-hidden by fail-safe.
    // Surface it: silently ignoring a malformed hidden list is exactly how a
    // user ends up believing hiding "doesn't work".
    stdout.write(`⚠ Hidden-project list could not be read: ${inertText(hiddenVerdict.error)}\n`)
    stdout.write('  Treating every project as NOT hidden until this is fixed.\n\n')
  }

  // --- Fire all requested checks, report each as it completes ---
  // Node.js is single-threaded: each .then() callback runs to completion
  // before the next, so stdout.write calls never interleave mid-line.
  // Output order is non-deterministic but every line is self-labeled.

  const promises: Promise<unknown>[] = []

  // api-keys, statusline, and build-identity share runDoctorCheck(); run it if any is requested
  let doctorResult: DoctorCheckResultType | null = null
  if (shouldRun('api-keys') || shouldRun('statusline') || shouldRun('build-identity')) {
    promises.push(
      setupService.runDoctorCheck().then((result) => {
        doctorResult = result
        if (result.fixes.length > 0) {
          stdout.write('Cache corrections:\n')
          for (const fix of result.fixes) {
            stdout.write(`  ✓ ${fix}\n`)
          }
        }
        if (shouldRun('api-keys')) {
          const openRouterResult = result.apiKeys.OPENROUTER_API_KEY
          const openRouterHealth = openRouterResult.actual
          const apiKeyIcon = openRouterHealth === 'healthy' || openRouterHealth === 'not-required' ? '✓' : '⚠'
          const scopeBreakdown = formatApiKeyScopes(openRouterResult.scopes)
          const usedToSource: Record<string, ApiKeySource> = {
            project: 'project-env',
            user: 'user-env',
            env: 'env-var',
          }
          const sourceLabel = formatApiKeySource(
            openRouterResult.used ? (usedToSource[openRouterResult.used] ?? null) : null
          )
          stdout.write(`${apiKeyIcon} OpenRouter API Key: ${openRouterHealth}${sourceLabel} ${scopeBreakdown}\n`)
        }
        if (shouldRun('statusline')) {
          const statuslineIcon = result.statusline.actual !== 'none' ? '✓' : '⚠'
          stdout.write(`${statuslineIcon} Statusline: ${result.statusline.actual}\n`)
        }
        if (shouldRun('build-identity')) {
          const bi = result.buildIdentity
          const biIcon = bi.verdict === 'dev-flag-off' ? '⚠' : '✓'
          const biDetail =
            bi.verdict === 'dev-consistent'
              ? 'dev-mode active & consistent'
              : bi.verdict === 'dev-flag-off' && bi.devModeFlag
                ? 'dev hooks installed but running as published bundle'
                : bi.verdict === 'dev-flag-off'
                  ? 'dev hooks installed but devMode flag is off'
                  : bi.isDevBuild
                    ? 'dev build — no dev-mode hooks configured'
                    : 'published install'
          stdout.write(`${biIcon} Build identity: ${bi.identity} — ${biDetail}\n`)
        }
        if (!result.userSetupExists) {
          const setupIcon = '⚠'
          stdout.write(`${setupIcon} User Setup: missing (~/.sidekick/${USER_STATUS_FILENAME} not found)\n`)
        }
      })
    )
  }

  let gitignore: string | null = null
  if (shouldRun('gitignore')) {
    promises.push(
      detectGitignoreStatus(projectDir)
        .then((result) => {
          gitignore = result
          const gitignoreIcon = result === 'installed' ? '✓' : '⚠'
          const gitignoreMessage =
            result === 'legacy'
              ? `legacy section found in root .gitignore — run sidekick doctor --fix --only=gitignore to migrate`
              : result
          stdout.write(`${gitignoreIcon} Gitignore: ${gitignoreMessage}\n`)
        })
        .catch((err: unknown) => {
          gitignore = 'unknown'
          stdout.write(`⚠ Gitignore: could not read status — ${(err as Error).message}\n`)
        })
    )
  }

  // Chain liveness off plugin detection — starts as soon as plugin check resolves,
  // without waiting for the potentially slow API key validation fetch.
  let pluginStatus: PluginInstallationStatus | null = null
  let liveness: PluginLivenessStatus | null = null
  if (shouldRun('plugin') || shouldRun('liveness') || shouldRun('auto-config')) {
    promises.push(
      setupService.detectPluginInstallation().then(async (status) => {
        pluginStatus = status
        if (shouldRun('plugin')) {
          const pluginIcon = getPluginStatusIcon(status)
          const pluginLabel = getPluginStatusLabel(status)
          stdout.write(`${pluginIcon} Plugin: ${pluginLabel}\n`)

          // Stays a neutral bullet, not a warning: running both channels is a
          // real configuration a developer chooses, and the hooks resolve it
          // correctly on their own. What the bare label does not say is the
          // consequence a human hits by hand — `sidekick statusline` typed at
          // a shell renders nothing, because a published-package invocation
          // defers unless forced (--force-dev-mode, or SIDEKICK_FORCE_PUBLISHED=1).
          // Naming it here is the difference between a state and a mystery.
          //
          // The suppressed stdout differs per path, so enumerate rather than
          // generalise. The envelope and the stderr prefix come from the guard's
          // own constants, so this line cannot drift from what it describes.
          if (status === 'both') {
            stdout.write(
              "  Dev-mode hooks win. Published-package 'sidekick statusline' and 'sidekick hook' defer rather than run:\n" +
                '  each exits 0 and writes a stand-in payload on stdout, never a rendered one — a blank line for the\n' +
                `  statusline, '{}' for hooks, ${DEV_MODE_SUPPRESSED_JSON} for statusline --format=json. A deferral\n` +
                `  also announces itself on stderr behind '${DEV_MODE_SUPPRESSION_PREFIX}', unless stderr is closed or\n` +
                '  broken — then the notice is dropped rather than allowed to break the command.\n' +
                '  Add --force-dev-mode to run a command directly.\n'
            )
          }
        }

        if (shouldRun('liveness') && isPluginPresent(status)) {
          if (hiddenVerdict.hidden) {
            // The probe spawns a BILLED `claude -p` subprocess with cwd inside
            // the hidden repository, and the hook it is probing for no-ops there
            // by design — so the money and the 10–30s stall buy a guaranteed
            // "inactive". Skipped, and said out loud: a silently missing line
            // reads as a bug in the very report meant to explain the silence.
            stdout.write('• Plugin Liveness: not probed — project hidden (the probe spawns a billed subprocess)\n')
            logger.info('Skipped plugin liveness probe in hidden project', { projectDir })
          } else {
            logger.info('Starting plugin liveness check')
            liveness = await setupService.detectPluginLiveness()
            const livenessIcon = getLivenessIcon(liveness)
            const livenessLabel = getLivenessLabel(liveness)
            stdout.write(`${livenessIcon} Plugin Liveness: ${livenessLabel}\n`)
            logger.info('Plugin liveness check reported', { status: liveness })
          }
        }
      })
    )
  }

  // Zombie daemon check
  let zombieCount = 0
  if (shouldRun('zombies')) {
    promises.push(
      findZombieDaemons(logger).then((zombies) => {
        zombieCount = zombies.length
        const zombieIcon = zombies.length === 0 ? '✓' : '⚠'
        const label =
          zombies.length === 0
            ? 'none detected'
            : `${zombies.length} found (run 'sidekick daemon kill-zombies' or 'sidekick doctor --fix --only=zombies')`
        stdout.write(`${zombieIcon} Zombie Daemons: ${label}\n`)
      })
    )
  }

  // Legacy state cleanup check
  let legacyState: string[] = []
  if (shouldRun('legacy-state')) {
    promises.push(
      detectLegacyState(projectDir)
        .then((found) => {
          legacyState = found
          const icon = found.length === 0 ? '✓' : '⚠'
          const label =
            found.length === 0
              ? 'none — .sidekick is config-only'
              : `${found.length} legacy state entr${found.length === 1 ? 'y' : 'ies'} in .sidekick (run sidekick doctor --fix --only=legacy-state)`
          stdout.write(`${icon} Legacy State: ${label}\n`)
        })
        .catch((err: unknown) => {
          stdout.write(`⚠ Legacy State: could not read — ${(err as Error).message}\n`)
        })
    )
  }

  await Promise.all(promises)

  // --- Hidden-project check ---
  // Distinct from the banner above, which is unconditional because it reframes
  // every other line. This is the selectable check `--only=hidden` names: one
  // status line, present whichever way the verdict fell, so `--only=hidden` is
  // a usable "is Sidekick on here?" query instead of a filter that produces an
  // empty report.
  if (shouldRun('hidden')) {
    if (hiddenVerdict.hidden && hiddenVerdict.matchedPath) {
      stdout.write(`• Hidden: yes — ${hiddenVerdict.match} match on ${hiddenVerdict.matchedPath}\n`)
    } else if (hiddenVerdict.hidden) {
      stdout.write(`⚠ Hidden: treated as hidden — ${inertText(hiddenVerdict.error ?? 'reason unknown')}\n`)
    } else if (hiddenVerdict.error) {
      stdout.write(`⚠ Hidden: unknown — ${inertText(hiddenVerdict.error)}\n`)
    } else {
      stdout.write('✓ Hidden: no — Sidekick is active in this project\n')
    }
  }

  // --- LLM config migration check (non-blocking WARN) ---
  if (shouldRun('llm-config')) {
    runLlmConfigCheck(projectDir, homeDir, stdout, logger)
  }

  // --- Legacy config filename check ---
  let legacyConfig: LegacyConfigFile[] = []
  if (shouldRun('legacy-config')) {
    legacyConfig = runLegacyConfigCheck(projectDir, homeDir, stdout, logger)
  }

  // --- Session-summary / session insights check ---
  if (shouldRun('session-summary')) {
    type SessionSummaryConfigShape = {
      enabled?: boolean
      settings?: { snarkyMessages?: boolean; resumeMessages?: boolean; gateMessagesOnStatusline?: boolean }
    }
    const read = readEffectiveConfig('features.session-summary', projectDir, homeDir)
    if (!read.ok) {
      // A config that will not load is NOT "the defaults". Reporting defaults
      // here would assert a fact about the user's settings that doctor could
      // not read, in the one command whose job is to say what this install
      // actually does. UNKNOWN is the only honest verdict.
      stdout.write('⚠ Session insights: configuration could not be read — state UNKNOWN, not defaults\n')
      stdout.write(`  ${read.error}\n`)
      stdout.write('  Sidekick loads this same config, so the feature is most likely not running at all.\n')
      stdout.write(
        "  Fix the reported key in .sidekick/*.yaml (or ~/.sidekick/*.yaml), then re-run 'sidekick doctor'.\n"
      )
      logger.error('Doctor could not read effective session-summary config', { error: read.error })
    } else {
      // A fresh install with no user config legitimately resolves to nothing;
      // the bundled per-feature defaults live in their own asset file and are
      // mirrored by DEFAULT_SESSION_SUMMARY_CONFIG below. Reachable only on a
      // read that succeeded, so "no value" here cannot mean "could not read".
      const ss = (read.value as SessionSummaryConfigShape | undefined) ?? {}
      const enabled = ss.enabled ?? true
      const s = ss.settings ?? {}
      if (!enabled) {
        stdout.write('⚠ Session insights: disabled (reminders-only)\n')
      } else {
        // Resolve each toggle ONCE, against the feature's own defaults, so the
        // reported state and the suppression correlation below cannot disagree.
        const snarky = s.snarkyMessages ?? DEFAULT_SESSION_SUMMARY_CONFIG.snarkyMessages
        const resume = s.resumeMessages ?? DEFAULT_SESSION_SUMMARY_CONFIG.resumeMessages
        const mark = (b: boolean): string => (b ? '✓' : '✗')
        stdout.write(`✓ Session insights: analysis ✓  snarky ${mark(snarky)}  resume ${mark(resume)}\n`)
        await reportStatuslineSuppression(projectDir, homeDir, stdout, logger, {
          snarky,
          resume,
          gate: s.gateMessagesOnStatusline ?? DEFAULT_SESSION_SUMMARY_CONFIG.gateMessagesOnStatusline,
        })
      }
    }
  }

  // --- Cross-scope statusline advisory ---
  if (shouldRun('statusline')) {
    const slScopes = await detectStatuslineScopes(homeDir, projectDir)
    if (slScopes.length > 1) {
      stdout.write(
        `• Sidekick statusline present at multiple scopes (${slScopes.join(', ')}); project/local override user.\n`
      )
    }
  }

  // --- Auto-configure consistency check ---
  if (shouldRun('auto-config')) {
    const userStatus = await setupService.getUserStatus()
    if (userStatus?.preferences.autoConfigureProjects) {
      const isUserScoped = pluginStatus === 'plugin' || pluginStatus === 'both'
      if (!isUserScoped) {
        stdout.write('⚠ Auto-configure is enabled but plugin is not installed at user scope\n')
        stdout.write("  Auto-configure won't work in new projects. Run 'sidekick setup' with user-scoped plugin.\n")
      }
    }
  }

  // Shell alias check
  if (shouldRun('shell-alias')) {
    const shellInfo = detectShell(process.env.SHELL)
    if (!shellInfo) {
      stdout.write('• Shell Alias: unsupported shell (zsh/bash only)\n')
    } else {
      const rcPath = path.join(homeDir, shellInfo.rcFile)
      if (isAliasInRcFile(rcPath)) {
        stdout.write(`✓ Shell Alias: configured (~/${shellInfo.rcFile})\n`)
      } else {
        stdout.write("• Shell Alias: not configured (run 'sidekick setup --alias' to add)\n")
      }
    }
  }

  // --- Overall summary (only meaningful when running all checks) ---
  if (filter === null) {
    const isPluginOk = isPluginPresent(pluginStatus!)
    const isPluginLive = liveness === null || liveness === 'active'
    // After Promise.all with filter===null, all checks have run and populated these variables.
    // TS can't track mutations inside .then() callbacks, so we assert non-null.
    const isHealthy =
      doctorResult!.overallHealth === 'healthy' &&
      gitignore === 'installed' &&
      isPluginOk &&
      isPluginLive &&
      zombieCount === 0 &&
      legacyState.length === 0 &&
      legacyConfig.length === 0
    // A hidden project reports "hidden", never "needs attention": the failures
    // it accumulates (no daemon, hooks inactive) are the setting working, and
    // labelling them as problems invites the user to "fix" their own choice.
    const overallIcon = hiddenVerdict.hidden ? '•' : isHealthy ? '✓' : '⚠'
    const overallLabel = hiddenVerdict.hidden
      ? 'hidden (Sidekick disabled here)'
      : isHealthy
        ? 'healthy'
        : 'needs attention'
    stdout.write(`${overallIcon} Overall: ${overallLabel}\n`)

    // `--fix` is dispatched BEFORE the hidden early-return. Hiding suppresses
    // Sidekick's automatic work, not a command the user typed: global fixes
    // (zombies, shell alias, plugin) still run in a hidden project, and the
    // per-fix notices inside name the ones that were skipped. Returning here
    // instead ran ZERO fixes and never mentioned that `--fix` had been dropped.
    if (options?.fix && (!isHealthy || hiddenVerdict.hidden)) {
      return runDoctorFixes(projectDir, logger, stdout, {
        homeDir,
        filter: null,
        hidden: hiddenVerdict.hidden,
        doctorResult: doctorResult!,
        gitignore: gitignore!,
        pluginStatus: pluginStatus!,
        liveness,
        legacyState,
        legacyConfig,
      })
    }

    if (hiddenVerdict.hidden) {
      // Exit 0: hidden is a valid, chosen state, so `doctor` must not fail CI
      // or scripts on account of it.
      return { exitCode: 0 }
    }

    if (!isHealthy) {
      stdout.write("\nRun 'sidekick doctor --fix' to auto-fix, or 'sidekick setup' to configure interactively.\n")
    }

    return { exitCode: isHealthy ? 0 : 1 }
  }

  // Filtered fix mode (--only + --fix). Carries the same hidden verdict: this
  // path used to be ungated entirely, so `doctor --only=gitignore --fix` wrote
  // into the repository the whole feature promises to leave untouched.
  if (options?.fix) {
    return runDoctorFixes(projectDir, logger, stdout, {
      homeDir,
      filter,
      hidden: hiddenVerdict.hidden,
      doctorResult,
      gitignore,
      pluginStatus,
      liveness,
      legacyState,
      legacyConfig,
    })
  }

  return { exitCode: 0 }
}
