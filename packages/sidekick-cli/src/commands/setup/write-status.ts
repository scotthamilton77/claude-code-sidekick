// packages/sidekick-cli/src/commands/setup/write-status.ts
import os from 'node:os'
import type { Logger, UserSetupStatus, ProjectSetupStatus, UserApiKeyValue, ProjectApiKeyValue } from '@sidekick/types'
import { SetupStatusService } from '@sidekick/core'
import type { SetupCommandResult } from './helpers.js'

/** Extract the overall status from an api-key entry that may be a legacy string or new object format. */
function apiKeyStatusOf(entry: UserApiKeyValue | ProjectApiKeyValue | undefined): string | undefined {
  if (entry === undefined) return undefined
  return typeof entry === 'string' ? entry : entry.status
}

/**
 * 'not-required' is a user opt-out preference and 'user' is a project→user delegation marker.
 * Neither is a detection result — a detect-only command must preserve them rather than clobber.
 */
function shouldPreserveApiKey(existing: UserApiKeyValue | ProjectApiKeyValue | undefined): boolean {
  const status = apiKeyStatusOf(existing)
  return status === 'not-required' || status === 'user'
}

/**
 * Detect current state and write the user + project setup-status.json files
 * WITHOUT mutating any config (no plugin install, statusline, gitignore, alias).
 * Preserves fields owned by other subsystems (notably the dev-mode flag).
 */
export async function runWriteStatus(
  projectDir: string,
  logger: Logger,
  stdout: NodeJS.WritableStream,
  options: { homeDir?: string }
): Promise<SetupCommandResult> {
  const homeDir = options.homeDir ?? os.homedir()
  const setupService = new SetupStatusService(projectDir, { homeDir, logger })

  // Detect actual configuration state (skip network validation)
  const statusline = await setupService.detectActualStatusline()
  const [orDetection, openAIDetection] = await Promise.all([
    setupService.detectAllApiKeys('OPENROUTER_API_KEY', true),
    setupService.detectAllApiKeys('OPENAI_API_KEY', true),
  ])

  // Read existing status to preserve managed fields
  const [existingUser, existingProject] = await Promise.all([
    setupService.getUserStatus(),
    setupService.getProjectStatus(),
  ])
  const now = new Date().toISOString()

  const userStatus: UserSetupStatus = {
    version: 1,
    lastUpdatedAt: now,
    preferences: existingUser?.preferences ?? {
      autoConfigureProjects: true,
      defaultStatuslineScope: 'user',
      defaultApiKeyScope: 'user',
    },
    statusline,
    apiKeys: {
      OPENROUTER_API_KEY: shouldPreserveApiKey(existingUser?.apiKeys?.OPENROUTER_API_KEY)
        ? existingUser!.apiKeys.OPENROUTER_API_KEY
        : setupService.buildUserApiKeyStatus(orDetection),
      OPENAI_API_KEY: shouldPreserveApiKey(existingUser?.apiKeys?.OPENAI_API_KEY)
        ? existingUser!.apiKeys.OPENAI_API_KEY
        : setupService.buildUserApiKeyStatus(openAIDetection),
    },
    ...(existingUser?.pluginDetected !== undefined && { pluginDetected: existingUser.pluginDetected }),
  }
  await setupService.writeUserStatus(userStatus)

  const projectStatus: ProjectSetupStatus = {
    version: 1,
    lastUpdatedAt: now,
    autoConfigured: existingProject?.autoConfigured ?? false,
    statusline,
    apiKeys: {
      OPENROUTER_API_KEY: shouldPreserveApiKey(existingProject?.apiKeys?.OPENROUTER_API_KEY)
        ? existingProject!.apiKeys.OPENROUTER_API_KEY
        : setupService.buildProjectApiKeyStatus(orDetection),
      OPENAI_API_KEY: shouldPreserveApiKey(existingProject?.apiKeys?.OPENAI_API_KEY)
        ? existingProject!.apiKeys.OPENAI_API_KEY
        : setupService.buildProjectApiKeyStatus(openAIDetection),
    },
    gitignore: existingProject?.gitignore ?? 'unknown',
    ...(existingProject?.pluginDetected !== undefined && { pluginDetected: existingProject.pluginDetected }),
    ...(existingProject?.devMode !== undefined && { devMode: existingProject.devMode }),
  }
  await setupService.writeProjectStatus(projectStatus)

  stdout.write(`Wrote user + project setup-status.json (no config changed). statusline=${statusline}\n`)
  return { exitCode: 0 }
}
