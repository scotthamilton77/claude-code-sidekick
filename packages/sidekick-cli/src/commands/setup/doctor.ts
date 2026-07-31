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
  killZombieDaemons,
  tryReadYaml,
  USER_STATUS_FILENAME,
  type ApiKeySource,
  type PluginInstallationStatus,
  toErrorMessage,
  type PluginLivenessStatus,
  configGet,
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
] as const
export type DoctorCheckName = (typeof DOCTOR_CHECK_NAMES)[number]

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
 * Apply targeted fixes for unhealthy doctor items.
 * When filter is null (unfiltered), runs all fixes and reports unfixable items.
 * When filter is provided, only runs fixes for the specified checks.
 */
async function runDoctorFixes(
  projectDir: string,
  logger: Logger,
  stdout: NodeJS.WritableStream,
  context: {
    homeDir: string
    filter: Set<DoctorCheckName> | null
    doctorResult: DoctorCheckResultType | null
    gitignore: string | null
    pluginStatus: PluginInstallationStatus | null
    liveness: PluginLivenessStatus | null
    legacyState: string[]
    legacyConfig: LegacyConfigFile[]
  }
): Promise<SetupCommandResult> {
  const { homeDir, filter, doctorResult, gitignore, pluginStatus, liveness, legacyState, legacyConfig } = context
  const isFullMode = filter === null
  const shouldFix = (check: DoctorCheckName): boolean => isFullMode || filter.has(check)

  logger.info('Starting doctor fix mode', { homeDir, isFullMode, gitignore, pluginStatus, liveness })
  stdout.write('\nFixing detected issues...\n\n')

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
    if (gitignore === 'legacy') {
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
      const hasLegacy = await detectLegacyGitignoreSection(projectDir)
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
  if (shouldFix('legacy-state') && legacyState.length > 0) {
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
  if (shouldFix('legacy-config')) {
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
  } else if (!isFullMode) {
    stdout.write('No fixable issues found.\n')
  }
  if (unfixable.length > 0) {
    stdout.write('\nRequires manual action:\n')
    for (const msg of unfixable) {
      stdout.write(`  → ${msg}\n`)
    }
  }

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
 * false warning at every plugin-channel user — whose statusline renders
 * perfectly and whose command appears in no settings file, because the plugin
 * ships it in `hooks.json`. That is precisely the proxy error the gate itself
 * was rebuilt to avoid. So this reuses {@link ClaudeCodeStatuslineProbe}, the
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
        }

        if (shouldRun('liveness') && isPluginPresent(status)) {
          logger.info('Starting plugin liveness check')
          liveness = await setupService.detectPluginLiveness()
          const livenessIcon = getLivenessIcon(liveness)
          const livenessLabel = getLivenessLabel(liveness)
          stdout.write(`${livenessIcon} Plugin Liveness: ${livenessLabel}\n`)
          logger.info('Plugin liveness check reported', { status: liveness })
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
    let ss: {
      enabled?: boolean
      settings?: { snarkyMessages?: boolean; resumeMessages?: boolean; gateMessagesOnStatusline?: boolean }
    } = {}
    try {
      const ssResult = configGet('features.session-summary', { projectRoot: projectDir, homeDir })
      ss = (ssResult?.value as typeof ss) ?? {}
    } catch {
      // config absent or invalid — doctor must remain resilient; fall through with defaults
    }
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
    const overallIcon = isHealthy ? '✓' : '⚠'
    stdout.write(`${overallIcon} Overall: ${isHealthy ? 'healthy' : 'needs attention'}\n`)

    if (!isHealthy && options?.fix) {
      return runDoctorFixes(projectDir, logger, stdout, {
        homeDir,
        filter: null,
        doctorResult: doctorResult!,
        gitignore: gitignore!,
        pluginStatus: pluginStatus!,
        liveness,
        legacyState,
        legacyConfig,
      })
    }

    if (!isHealthy) {
      stdout.write("\nRun 'sidekick doctor --fix' to auto-fix, or 'sidekick setup' to configure interactively.\n")
    }

    return { exitCode: isHealthy ? 0 : 1 }
  }

  // Filtered fix mode (--only + --fix)
  if (options?.fix) {
    return runDoctorFixes(projectDir, logger, stdout, {
      homeDir,
      filter,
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
