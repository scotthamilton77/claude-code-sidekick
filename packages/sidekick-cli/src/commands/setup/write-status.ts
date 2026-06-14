// packages/sidekick-cli/src/commands/setup/write-status.ts
import os from 'node:os'
import type { Logger } from '@sidekick/types'
import type { UserSetupStatus, ProjectSetupStatus } from '@sidekick/types'
import { SetupStatusService } from '@sidekick/core'
import type { SetupCommandResult } from './helpers.js'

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
      OPENROUTER_API_KEY: setupService.buildUserApiKeyStatus(orDetection),
      OPENAI_API_KEY: setupService.buildUserApiKeyStatus(openAIDetection),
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
      OPENROUTER_API_KEY: setupService.buildProjectApiKeyStatus(orDetection),
      OPENAI_API_KEY: setupService.buildProjectApiKeyStatus(openAIDetection),
    },
    gitignore: existingProject?.gitignore ?? 'unknown',
    ...(existingProject?.pluginDetected !== undefined && { pluginDetected: existingProject.pluginDetected }),
    ...(existingProject?.devMode !== undefined && { devMode: existingProject.devMode }),
  }
  await setupService.writeProjectStatus(projectStatus)

  stdout.write(`Wrote user + project setup-status.json (no config changed). statusline=${statusline}\n`)
  return { exitCode: 0 }
}
