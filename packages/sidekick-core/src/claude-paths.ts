/**
 * Utilities for working with Claude Code file paths and conventions.
 *
 * Claude Code stores its user-scope config (settings, transcripts, hooks) under
 * the directory named by the CLAUDE_CONFIG_DIR environment variable, falling
 * back to ~/.claude when that variable is unset. Transcripts live at:
 * {claudeConfigDir}/projects/{encoded-project-path}/{sessionId}.jsonl
 *
 * Where encoded-project-path replaces '/' with '-'
 * e.g., /Users/scott/project -> -Users-scott-project
 */

import { homedir } from 'os'
import path from 'path'

/**
 * Resolve Claude Code's user-scope config directory.
 *
 * Honors the CLAUDE_CONFIG_DIR environment variable exactly as Claude Code does:
 * when set (and non-blank) it is the config root verbatim and overrides `home`;
 * otherwise the root is `<home>/.claude`. The `home` argument is only the
 * fallback base (defaulting to os.homedir()) and lets callers/tests resolve
 * deterministically when the variable is unset.
 *
 * Only redirects USER-scope config. Per-project `<projectRoot>/.claude` paths are
 * unaffected by CLAUDE_CONFIG_DIR and must not go through this resolver.
 *
 * @param home - Fallback home directory when CLAUDE_CONFIG_DIR is unset
 * @returns Absolute path to Claude Code's user-scope config directory
 */
export function claudeConfigDir(home?: string): string {
  const override = process.env.CLAUDE_CONFIG_DIR?.trim()
  if (override) return override
  return path.join(home ?? homedir(), '.claude')
}

/**
 * Encode a project directory path to Claude Code's format.
 * Replaces '/' with '-' to create a flat directory name.
 *
 * @param projectDir - Absolute path to project directory
 * @returns Encoded path string (e.g., "-Users-scott-project")
 */
export function encodeProjectPath(projectDir: string): string {
  return projectDir.replace(/\//g, '-')
}

/**
 * Reconstruct the transcript file path for a session.
 * Uses Claude Code's convention: {claudeConfigDir}/projects/{encoded-path}/{sessionId}.jsonl
 *
 * @param projectDir - Absolute path to project directory
 * @param sessionId - Claude Code session UUID
 * @returns Absolute path to transcript file
 */
export function reconstructTranscriptPath(projectDir: string, sessionId: string): string {
  const encodedPath = encodeProjectPath(projectDir)
  return path.join(claudeConfigDir(), 'projects', encodedPath, `${sessionId}.jsonl`)
}
