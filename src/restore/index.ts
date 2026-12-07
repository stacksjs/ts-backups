import type {
  BackupConfig,
  FileConfig,
  RestoreOptions,
  RestoreResult,
  RestoreScanFinding,
  RestoreScanPolicy,
  RestoreScanSummary,
  RestoreSummary,
} from '../types'
import { Buffer } from 'node:buffer'
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { chmod, mkdir, readdir, readFile, unlink, utimes, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { BackupType } from '../types'
import { ARCHIVE_EXTENSION } from '../constants'

export { createZavScanner } from './scanner'
export type { ZavEngineLike } from './scanner'

/** A single file entry decoded from a directory archive. */
interface ArchiveEntry {
  relativePath: string
  content: Buffer
  /** Present only when the backup was taken with `preserveMetadata`. */
  mode?: number
  mtime?: number
}

/** Minimal verbose-gated logger (avoids a hard dependency for restore). */
function makeLogger(verbose: boolean) {
  return {
    info: (msg: string) => {
      if (verbose)
        console.warn(msg)
    },
    error: (msg: string) => console.error(msg),
  }
}

/**
 * Restores file and directory backups produced by `BackupManager`.
 *
 * Database snapshots are intentionally NOT auto-restored — replaying a SQL dump
 * is destructive and should be done deliberately with the database's native
 * tooling (`psql < dump.sql`, `mysql < dump.sql`, `sqlite3 db < dump.sql`). They
 * are reported as `skipped` so the summary stays honest.
 */
export class RestoreManager {
  private logger: ReturnType<typeof makeLogger>

  constructor(
    private config: BackupConfig,
    private options: RestoreOptions = {},
  ) {
    this.logger = makeLogger(this.verbose)
  }

  private get verbose(): boolean {
    return this.options.verbose ?? this.config.verbose
  }

  private get scanPolicy(): RestoreScanPolicy {
    return this.options.scanPolicy ?? 'abort'
  }

  async restore(): Promise<RestoreSummary> {
    const startTime = performance.now()
    const outputPath = this.config.outputPath || './backups'

    if (!existsSync(outputPath))
      throw new Error(`Backup directory not found: ${outputPath}`)

    this.logger.info(`🔄 Restoring from ${outputPath}...`)

    const results: RestoreResult[] = []

    // Files & directories - the data we can safely restore.
    const fileTargets = this.options.only
      ? this.config.files.filter(f => this.options.only!.includes(f.name))
      : this.config.files

    for (const fileConfig of fileTargets) {
      try {
        const result = await this.restoreFile(fileConfig, outputPath)
        results.push(result)
        if (!result.success && result.scan && result.scan.refused > 0 && this.scanPolicy === 'abort')
          break
      }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        results.push({
          name: fileConfig.name,
          type: BackupType.FILE,
          snapshot: '',
          restoredPath: this.options.targetPath ?? fileConfig.path,
          size: 0,
          duration: 0,
          success: false,
          error: message,
        })
        this.logger.error(`❌ Failed to restore ${fileConfig.name}: ${message}`)
      }
    }

    // Databases - report as skipped with guidance.
    const dbTargets = this.options.only
      ? this.config.databases.filter(d => this.options.only!.includes(d.name))
      : this.config.databases

    for (const db of dbTargets) {
      results.push({
        name: db.name,
        type: db.type,
        snapshot: '',
        restoredPath: '',
        size: 0,
        duration: 0,
        success: false,
        skipped: true,
        error: 'Database restore is manual - load the dump with the database\'s native client.',
      })
      this.logger.info(`⏭️  Skipping database '${db.name}' - restore manually with its native client.`)
    }

    const scanSummary: RestoreScanSummary | undefined = this.options.scanner
      ? results.reduce<RestoreScanSummary>(
          (acc, r) => {
            if (r.scan) {
              acc.scanned += r.scan.scanned
              acc.clean += r.scan.clean
              acc.refused += r.scan.refused
              acc.refusedEntries.push(...r.scan.refusedEntries)
            }
            return acc
          },
          { scanned: 0, clean: 0, refused: 0, refusedEntries: [] },
        )
      : undefined

    const summary: RestoreSummary = {
      results,
      totalDuration: performance.now() - startTime,
      successCount: results.filter(r => r.success).length,
      failureCount: results.filter(r => !r.success && !r.skipped).length,
      skippedCount: results.filter(r => r.skipped).length,
      ...(scanSummary ? { scan: scanSummary } : {}),
    }

    this.logger.info(
      `\n✅ Restore complete: ${summary.successCount} restored, `
      + `${summary.failureCount} failed, ${summary.skippedCount} skipped.`,
    )

    return summary
  }

  private async restoreFile(config: FileConfig, outputPath: string): Promise<RestoreResult> {
    const startTime = performance.now()
    const base = config.filename || config.name

    const snapshot = this.options.snapshot ?? await findLatestSnapshot(outputPath, base)
    if (!snapshot)
      throw new Error(`No snapshot found for '${config.name}' in ${outputPath}`)

    const snapshotPath = join(outputPath, snapshot)
    if (!existsSync(snapshotPath))
      throw new Error(`Snapshot not found: ${snapshotPath}`)

    let content = await readFile(snapshotPath)
    let name = snapshot
    if (name.endsWith('.gz')) {
      content = gunzipSync(content)
      name = name.slice(0, -'.gz'.length)
    }

    // Multi-file archives are this tool's own container format. `.tsbak` is the
    // current name; `.tar` is what older archives were misleadingly called, and
    // they still have to restore.
    if (name.endsWith(ARCHIVE_EXTENSION) || name.endsWith('.tar'))
      return this.restoreDirectory(config, snapshot, content, startTime)

    return this.restoreSingleFile(config, snapshot, content, startTime)
  }

  private async restoreSingleFile(
    config: FileConfig,
    snapshot: string,
    content: Buffer,
    startTime: number,
  ): Promise<RestoreResult> {
    const dest = this.options.targetPath
      ? join(this.options.targetPath, basename(config.path))
      : config.path

    if (existsSync(dest) && !this.options.overwrite)
      throw new Error(`Destination exists: ${dest} (use --overwrite to replace)`)

    let scan: RestoreScanSummary | undefined
    if (this.options.scanner) {
      const entryPath = basename(config.path)
      const verdict = await this.options.scanner(content, {
        path: entryPath,
        backupName: config.name,
        snapshot,
      })
      if (!verdict.clean) {
        const finding: RestoreScanFinding = {
          path: entryPath,
          ...(verdict.signature !== undefined ? { signature: verdict.signature } : {}),
          ...(verdict.reason !== undefined ? { reason: verdict.reason } : {}),
        }
        scan = { scanned: 1, clean: 0, refused: 1, refusedEntries: [finding] }
        const detail = verdict.signature ?? verdict.reason ?? 'malware detected'
        if (this.scanPolicy === 'skip') {
          this.logger.info(`  ↷ refused infected snapshot ${entryPath}: ${detail}`)
          return {
            name: config.name,
            type: BackupType.FILE,
            snapshot,
            restoredPath: dest,
            size: 0,
            duration: performance.now() - startTime,
            success: false,
            skipped: true,
            error: `Skipped infected snapshot '${entryPath}': ${detail}`,
            scan,
          }
        }
        const error = `Restore aborted: malware detected in '${entryPath}' (${detail})`
        this.logger.error(`❌ ${error}`)
        return {
          name: config.name,
          type: BackupType.FILE,
          snapshot,
          restoredPath: dest,
          size: 0,
          duration: performance.now() - startTime,
          success: false,
          error,
          scan,
        }
      }
      scan = { scanned: 1, clean: 1, refused: 0, refusedEntries: [] }
    }

    await mkdir(dirname(dest), { recursive: true })
    await writeFile(dest, content)
    this.logger.info(`  ✓ restored ${config.name} → ${dest}`)

    return {
      name: config.name,
      type: BackupType.FILE,
      snapshot,
      restoredPath: dest,
      size: content.length,
      duration: performance.now() - startTime,
      success: true,
      ...(scan ? { scan } : {}),
    }
  }

  private async restoreDirectory(
    config: FileConfig,
    snapshot: string,
    archive: Buffer,
    startTime: number,
  ): Promise<RestoreResult> {
    const destBase = this.options.targetPath ?? config.path
    const entries = parseArchive(archive)
    let bytes = 0
    let written = 0

    const scanner = this.options.scanner
    const policy = this.scanPolicy
    const scan: RestoreScanSummary | undefined = scanner
      ? { scanned: 0, clean: 0, refused: 0, refusedEntries: [] }
      : undefined

    // In abort mode, scan every entry before touching the filesystem so a
    // detection anywhere in the archive leaves nothing written on disk.
    let entriesToWrite = entries
    if (scanner && scan) {
      if (policy === 'abort') {
        for (const entry of entries) {
          scan.scanned++
          const verdict = await scanner(entry.content, {
            path: entry.relativePath,
            backupName: config.name,
            snapshot,
          })
          if (!verdict.clean) {
            const finding: RestoreScanFinding = {
              path: entry.relativePath,
              ...(verdict.signature !== undefined ? { signature: verdict.signature } : {}),
              ...(verdict.reason !== undefined ? { reason: verdict.reason } : {}),
            }
            scan.refused++
            scan.refusedEntries.push(finding)
            const detail = verdict.signature ?? verdict.reason ?? 'malware detected'
            const error = `Restore aborted: malware detected in '${entry.relativePath}' (${detail})`
            this.logger.error(`❌ ${error}`)
            return {
              name: config.name,
              type: BackupType.DIRECTORY,
              snapshot,
              restoredPath: destBase,
              size: 0,
              fileCount: 0,
              duration: performance.now() - startTime,
              success: false,
              error,
              scan,
            }
          }
          scan.clean++
        }
      }
      else {
        entriesToWrite = []
        for (const entry of entries) {
          scan.scanned++
          const verdict = await scanner(entry.content, {
            path: entry.relativePath,
            backupName: config.name,
            snapshot,
          })
          if (!verdict.clean) {
            const finding: RestoreScanFinding = {
              path: entry.relativePath,
              ...(verdict.signature !== undefined ? { signature: verdict.signature } : {}),
              ...(verdict.reason !== undefined ? { reason: verdict.reason } : {}),
            }
            scan.refused++
            scan.refusedEntries.push(finding)
            const detail = verdict.signature ?? verdict.reason ?? 'malware detected'
            this.logger.info(`  ↷ refused infected entry ${entry.relativePath}: ${detail}`)
            continue
          }
          scan.clean++
          entriesToWrite.push(entry)
        }
      }
    }

    if (entriesToWrite.length > 0 || !scanner) {
      await mkdir(destBase, { recursive: true })
    }
    const realBase = existsSync(destBase) ? realpathSync(destBase) : resolve(destBase)

    for (const entry of entriesToWrite) {
      const dest = resolveInside(destBase, entry.relativePath)
      if (existsSync(dest) && !this.options.overwrite) {
        this.logger.info(`  ↷ exists, skipping ${dest} (use --overwrite)`)
        continue
      }
      // A directory inside the target may be a symlink to somewhere else (already on disk, or left
      // by an earlier entry). Check the nearest existing ancestor before creating anything under it,
      // then the real parent once it exists.
      assertInside(realBase, realpathSync(nearestExistingAncestor(dirname(dest))), entry.relativePath, true)
      await mkdir(dirname(dest), { recursive: true })
      assertInside(realBase, realpathSync(dirname(dest)), entry.relativePath, true)
      // Never write through a symlink sitting at the destination itself.
      if (lstatSync(dest, { throwIfNoEntry: false })?.isSymbolicLink())
        await unlink(dest)
      await writeFile(dest, entry.content, { flag: this.options.overwrite ? 'w' : 'wx' })
      // Restore permission bits but never setuid or setgid from an archive.
      if (entry.mode !== undefined)
        await chmod(dest, entry.mode & 0o1777).catch(() => {})
      if (entry.mtime !== undefined) {
        const t = new Date(entry.mtime)
        await utimes(dest, t, t).catch(() => {})
      }
      bytes += entry.content.length
      written++
    }

    this.logger.info(`  ✓ restored ${written} file(s) → ${destBase}`)

    return {
      name: config.name,
      type: BackupType.DIRECTORY,
      snapshot,
      restoredPath: destBase,
      size: bytes,
      fileCount: written,
      duration: performance.now() - startTime,
      success: true,
      ...(scan ? { scan } : {}),
    }
  }
}

/**
 * Resolve an archive entry path against the restore target, refusing anything that would land
 * outside it: absolute paths, drive or UNC prefixes, `..` segments that climb out, and NUL bytes.
 * Archive headers are untrusted input; a tampered archive must never write elsewhere.
 */
export function resolveInside(base: string, entryPath: string): string {
  if (entryPath.length === 0 || entryPath.includes('\0'))
    throw new Error(`Refusing archive entry with an invalid path: ${JSON.stringify(entryPath)}`)
  const normalized = entryPath.replace(/\\/g, '/')
  if (isAbsolute(normalized) || /^[a-z]:/i.test(normalized) || normalized.startsWith('//'))
    throw new Error(`Refusing archive entry with an absolute path: ${JSON.stringify(entryPath)}`)
  const root = resolve(base)
  const dest = resolve(root, normalized)
  assertInside(root, dest, entryPath)
  return dest
}

function nearestExistingAncestor(path: string): string {
  let current = path
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return current
}

function assertInside(root: string, candidate: string, entryPath: string, allowRoot = false): void {
  const rel = relative(root, candidate)
  if ((rel === '' && !allowRoot) || rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel))
    throw new Error(`Refusing archive entry outside the restore target: ${JSON.stringify(entryPath)}`)
}

/**
 * Find the most recent snapshot for a backup whose files are named
 * `<base>_<ISO-timestamp>...`. ISO-8601 timestamps sort chronologically, so a
 * lexicographic sort suffices.
 */
export async function findLatestSnapshot(outputPath: string, base: string): Promise<string | null> {
  const prefix = `${base}_`
  const all = await readdir(outputPath)
  // Ignore sidecar metadata files written next to single-file backups.
  const matches = all.filter(f => f.startsWith(prefix) && !f.endsWith('.meta')).sort()
  return matches.length ? matches[matches.length - 1] : null
}

/**
 * Decode the archive written by `backupDirectory`.
 *
 * Layout (repeated per file): a 4-byte big-endian header length, that many bytes
 * of JSON (`{ path, size, mtime?, mode?, uid?, gid? }`), then `size` bytes of
 * raw file content. This matches `createFileHeader` in `src/backups/directory.ts`.
 */
export function parseArchive(buffer: Buffer): ArchiveEntry[] {
  const entries: ArchiveEntry[] = []
  let offset = 0

  while (offset < buffer.length) {
    if (offset + 4 > buffer.length)
      throw new Error('Corrupt archive: truncated header length')

    const headerSize = buffer.readUInt32BE(offset)
    offset += 4

    if (headerSize <= 0 || offset + headerSize > buffer.length)
      throw new Error('Corrupt archive: invalid header size')

    const headerJson = buffer.subarray(offset, offset + headerSize).toString('utf-8')
    offset += headerSize

    let header: { path?: string, size?: number, mtime?: number, mode?: number }
    try {
      header = JSON.parse(headerJson)
    }
    catch {
      throw new Error('Corrupt archive: header is not valid JSON')
    }

    if (typeof header.path !== 'string' || typeof header.size !== 'number')
      throw new Error('Corrupt archive: header missing path/size')

    if (!Number.isInteger(header.size) || header.size < 0 || offset + header.size > buffer.length)
      throw new Error('Corrupt archive: entry size runs past the end of the archive')

    const content = buffer.subarray(offset, offset + header.size)
    offset += header.size

    entries.push({
      relativePath: header.path,
      content: Buffer.from(content),
      mode: header.mode,
      mtime: header.mtime,
    })
  }

  return entries
}

/** Restore using a loaded config (the entry point used by `backups restore`). */
export async function restoreFromConfig(
  config: BackupConfig,
  options: RestoreOptions = {},
): Promise<RestoreSummary> {
  return new RestoreManager(config, options).restore()
}
