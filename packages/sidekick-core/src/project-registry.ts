import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { basename, join } from 'node:path'
import { ProjectRegistryEntrySchema, type ProjectRegistryEntry, type Logger } from '@sidekick/types'
import { encodeProjectPath } from './claude-paths.js'
import { toErrorMessage } from './error-utils.js'

/**
 * Encode an absolute project path to a registry directory name.
 *
 * Alias for the canonical {@link encodeProjectPath} encoder so the registry dir
 * and the per-project state dir (`projectStateDir`) always agree: both resolve
 * to `~/.sidekick/projects/<encoded-path>`.
 *
 * Note: This encoding is lossy — paths containing literal dashes cannot be
 * decoded back. The canonical path is always read from registry.json, not
 * reconstructed from the directory name.
 */
export const encodeProjectDir = encodeProjectPath

export interface PruneOptions {
  retentionDays: number
}

export interface PruneResult {
  path: string
  reason: 'path-missing' | 'age-exceeded'
}

const REGISTRY_FILE = 'registry.json'

/**
 * Manages the project registry at ~/.sidekick/projects/.
 * Each registered project gets a subdirectory named by its encoded path,
 * containing a registry.json with metadata.
 */
export class ProjectRegistryService {
  constructor(
    private readonly registryRoot: string,
    private readonly logger?: Logger
  ) {}

  /**
   * Read and validate a single registry entry, returning null when it cannot
   * be used.
   *
   * Two unreadable cases are deliberately distinguished:
   * - **Missing** `registry.json` (ENOENT) is expected: a CLI hook can create
   *   the project dir with live runtime state (sessions/, state/, logs/) before
   *   the daemon writes registry.json. Logged at debug only — routine, not a
   *   fault.
   * - **Corrupt** (unreadable/unparseable/schema-invalid) is unexpected and
   *   warned: a persistently-bad registry.json silently excludes the dir from
   *   both listing and pruning, so it must leave a trace.
   *
   * Callers treat null as "skip this dir" — never as "safe to delete".
   */
  private async readEntry(entryFile: string): Promise<ProjectRegistryEntry | null> {
    let raw: string
    try {
      raw = await fs.readFile(entryFile, 'utf-8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.logger?.debug('Project registry dir has no registry.json; skipping', { entryFile })
      } else {
        this.logger?.warn('Failed to read project registry entry; skipping', {
          entryFile,
          error: toErrorMessage(err),
        })
      }
      return null
    }

    try {
      return ProjectRegistryEntrySchema.parse(JSON.parse(raw))
    } catch (err) {
      this.logger?.warn('Project registry entry is corrupt; skipping', {
        entryFile,
        error: toErrorMessage(err),
      })
      return null
    }
  }

  /**
   * Register or update a project in the registry.
   * Creates the directory and writes registry.json with current timestamp.
   */
  async register(projectDir: string): Promise<void> {
    const encoded = encodeProjectDir(projectDir)
    const entryDir = join(this.registryRoot, encoded)
    const entryFile = join(entryDir, REGISTRY_FILE)

    await fs.mkdir(entryDir, { recursive: true })

    const entry: ProjectRegistryEntry = {
      path: projectDir,
      displayName: basename(projectDir),
      lastActive: new Date().toISOString(),
    }

    // Atomic write: temp file + rename (random suffix to avoid collision)
    const tmpPath = `${entryFile}.${randomBytes(6).toString('hex')}.tmp`
    try {
      await fs.writeFile(tmpPath, JSON.stringify(entry, null, 2), 'utf-8')
      await fs.rename(tmpPath, entryFile)
    } catch (err) {
      // Best-effort cleanup of temp file on failure
      await fs.unlink(tmpPath).catch(() => {})
      throw err
    }
  }

  /**
   * List all valid registered projects.
   * Skips entries with missing/invalid registry.json.
   */
  async list(): Promise<ProjectRegistryEntry[]> {
    if (!existsSync(this.registryRoot)) {
      return []
    }

    const entries: ProjectRegistryEntry[] = []
    const dirents = await fs.readdir(this.registryRoot, { withFileTypes: true })

    for (const dirent of dirents) {
      if (!dirent.isDirectory()) continue

      const entryFile = join(this.registryRoot, dirent.name, REGISTRY_FILE)
      const entry = await this.readEntry(entryFile)
      if (entry) entries.push(entry)
    }

    return entries
  }

  /**
   * Prune stale registry entries.
   * Removes entries where the project path no longer exists
   * or lastActive is older than retentionDays.
   */
  async prune(options: PruneOptions): Promise<PruneResult[]> {
    if (!existsSync(this.registryRoot)) {
      return []
    }

    const pruned: PruneResult[] = []
    const cutoff = Date.now() - options.retentionDays * 24 * 60 * 60 * 1000
    const dirents = await fs.readdir(this.registryRoot, { withFileTypes: true })

    for (const dirent of dirents) {
      if (!dirent.isDirectory()) continue

      const entryDir = join(this.registryRoot, dirent.name)
      const entryFile = join(entryDir, REGISTRY_FILE)

      // Missing/corrupt registry.json yields null — we cannot identify this as a
      // stale entry, and the dir may hold live runtime state (sessions/, state/,
      // logs/) a CLI hook created before the daemon wrote registry.json. Skip it
      // rather than risk deleting live state. (readEntry logs the corrupt case.)
      const entry = await this.readEntry(entryFile)
      if (!entry) continue

      let reason: PruneResult['reason'] | null = null

      if (!existsSync(entry.path)) {
        reason = 'path-missing'
      } else if (new Date(entry.lastActive).getTime() < cutoff) {
        reason = 'age-exceeded'
      }

      if (reason) {
        await fs.rm(entryDir, { recursive: true, force: true })
        pruned.push({ path: entry.path, reason })
      }
    }

    return pruned
  }
}
