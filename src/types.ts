export enum BackupType {
  SQLITE = 'sqlite',
  POSTGRESQL = 'postgresql',
  MYSQL = 'mysql',
  DIRECTORY = 'directory',
  FILE = 'file',
}

export interface BackupConfig {
  verbose: boolean
  databases: DatabaseConfig[]
  files: FileConfig[]
  outputPath?: string
  retention?: RetentionConfig
  /** Off-machine destinations every produced backup is uploaded to. */
  destinations?: BackupDestination[]
  /**
   * Delete each local snapshot after all configured off-machine uploads for
   * that file succeed and pass size verification. Useful on hosts with large
   * multi-GB databases where S3 is the durable store.
   */
  cleanupLocalAfterUpload?: boolean
}

export interface RetentionConfig {
  /** Number of backups to keep */
  count?: number
  /** Age in days after which backups are deleted */
  maxAge?: number
}

export type BackupDestination = S3Destination

export interface S3Destination {
  type: 's3'
  /** Target bucket. */
  bucket: string
  /** Key prefix within the bucket (e.g. "mail/"). */
  prefix?: string
  /** AWS region (falls back to AWS_REGION / AWS_DEFAULT_REGION env). */
  region?: string
  /**
   * Custom S3-compatible endpoint (e.g. for Cloudflare R2, MinIO, Hetzner
   * Object Storage). Omit for AWS.
   */
  endpoint?: string
  /**
   * Credentials for this destination alone.
   *
   * Without them Bun's S3Client reads AWS_ACCESS_KEY_ID and friends from the
   * environment, which is right for AWS and wrong for a second provider: an
   * app whose env already holds AWS keys (for its own uploads) would send
   * those to Hetzner or R2 and be refused. Name the provider's own keys here.
   */
  credentials?: {
    accessKeyId: string
    secretAccessKey: string
    sessionToken?: string
  }
  /**
   * Resolve temporary AWS credentials from the EC2 instance metadata service
   * (IMDSv2) when static credentials are not set. Keeps EC2 hosts free of
   * long-lived AWS keys on disk.
   */
  useInstanceProfile?: boolean
  /**
   * Days to keep uploads under this prefix. After each upload, objects under
   * the prefix whose last-modified is older than this are deleted, so the
   * bucket does not grow forever. Omit to keep everything (or when a bucket
   * lifecycle rule already expires them).
   */
  keepDays?: number
  /**
   * Skip silently when credentials are absent rather than failing the
   * backup run. Default true — a backup that ran locally shouldn't be
   * reported as failed just because the off-site copy couldn't upload.
   */
  optional?: boolean
  /** Client-side authenticated encryption; the key stays outside the config. */
  encryption?: { keyEnv: string }
}

export type DatabaseConfig = SQLiteConfig | PostgreSQLConfig | MySQLConfig

export interface BaseDbConfig {
  /** Unique identifier for this database backup */
  name: string
  /** Whether to enable verbose logging for this database */
  verbose?: boolean
  /** Whether to compress the backup */
  compress?: boolean
  /** Compression algorithm when `compress` is true (default: 'gzip') */
  compression?: 'gzip' | 'zstd'
  /** Custom output filename (without extension) */
  filename?: string
}

export interface FileConfig {
  /** Unique identifier for this file backup */
  name: string
  /** Path to the file or directory to backup */
  path: string
  /** Whether to enable verbose logging for this file backup */
  verbose?: boolean
  /** Whether to compress the backup */
  compress?: boolean
  /** Compression algorithm when `compress` is true (default: 'gzip') */
  compression?: 'gzip' | 'zstd'
  /** Custom output filename (without extension) */
  filename?: string
  /** Whether to preserve file permissions and timestamps */
  preserveMetadata?: boolean
  /**
   * When true, a missing source path is reported as *skipped* rather than
   * *failed*, so a config shared across machines isn't marked failed just
   * because an app/credential isn't installed on this one.
   */
  optional?: boolean

  // Directory-specific options (ignored if path is a file)
  /** Glob patterns to include (if not specified, all files are included) */
  include?: string[]
  /** Glob patterns to exclude */
  exclude?: string[]
  /** Whether to follow symbolic links */
  followSymlinks?: boolean
  /** Maximum file size to include (in bytes) */
  maxFileSize?: number
}

export interface SQLiteConfig extends BaseDbConfig {
  type: BackupType.SQLITE
  /** Path to the SQLite database file */
  path: string
  /**
   * How the database is captured.
   *
   * `sql` (default) writes portable INSERT statements, which restore into any
   * SQLite and are readable by eye.
   *
   * `file` uses SQLite's own `VACUUM INTO` to produce a compact binary copy.
   * Prefer it for anything large or busy: the SQL dump holds every row of every
   * table in memory at once and concatenates the script into a single string,
   * so a database of a few hundred MB turns into a far larger string and can
   * fail outright. `VACUUM INTO` streams through SQLite, is transactionally
   * consistent against concurrent writers, and restores by copying the file
   * back rather than replaying a script.
   */
  mode?: 'sql' | 'file'
  /**
   * Run `PRAGMA quick_check` on the binary snapshot after `VACUUM INTO` in
   * `file` mode, failing closed and deleting the snapshot if corrupt.
   */
  verify?: boolean
}

export interface PostgreSQLConfig extends BaseDbConfig {
  type: BackupType.POSTGRESQL
  /** Connection URL or individual connection parameters */
  connection: string | {
    hostname?: string
    port?: number
    database: string
    username?: string
    password?: string
    ssl?: boolean | 'disable' | 'prefer' | 'require' | 'verify-ca' | 'verify-full'
  }
  /** Tables to include in backup (if not specified, all tables are backed up) */
  tables?: string[]
  /** Tables to exclude from backup */
  excludeTables?: string[]
  /** Whether to include schema in backup */
  includeSchema?: boolean
  /** Whether to include data in backup */
  includeData?: boolean
}

export interface MySQLConfig extends BaseDbConfig {
  type: BackupType.MYSQL
  /** Connection URL or individual connection parameters */
  connection: string | {
    hostname?: string
    port?: number
    database: string
    username?: string
    password?: string
    ssl?: boolean
  }
  /** Tables to include in backup (if not specified, all tables are backed up) */
  tables?: string[]
  /** Tables to exclude from backup */
  excludeTables?: string[]
  /** Whether to include schema in backup */
  includeSchema?: boolean
  /** Whether to include data in backup */
  includeData?: boolean
}

export interface BackupResult {
  name: string
  type: BackupType
  filename: string
  size: number
  duration: number
  success: boolean
  error?: string
  /** Number of files included (for file backups) */
  fileCount?: number
  /** True when an optional source was absent and intentionally not backed up. */
  skipped?: boolean
}

export interface BackupSummary {
  results: BackupResult[]
  totalDuration: number
  successCount: number
  failureCount: number
  /** Breakdown by backup type */
  databaseBackups: BackupResult[]
  fileBackups: BackupResult[]
  /** Off-machine upload results, when destinations are configured. */
  uploads?: UploadResult[]
}

export interface UploadResult {
  /** Destination kind ("s3"). */
  destination: string
  /** The backup file that was uploaded. */
  filename: string
  /** Remote URI it was uploaded to (e.g. s3://bucket/prefix/file). */
  target: string
  success: boolean
  /** True when skipped because credentials were absent and optional=true. */
  skipped?: boolean
  error?: string
  /** Bytes uploaded, when the upload succeeded. */
  bytes?: number
  /** Old objects deleted under the prefix by `keepDays`. */
  pruned?: string[]
}

export interface RestoreScanFinding {
  /** Entry path inside the archive, or the filename for a single-file snapshot. */
  path: string
  /** Matched signature returned by the scanner, if any. */
  signature?: string
  /** Optional scanner detail message. */
  reason?: string
}

export interface RestoreScanVerdict {
  clean: boolean
  signature?: string
  reason?: string
}

export interface RestoreScanContext {
  /** Entry path inside an archive, or the filename for a single-file snapshot. */
  path: string
  /** Name of the backup entry being restored. */
  backupName: string
  /** Snapshot filename being restored. */
  snapshot: string
}

export type RestoreScanner = (
  content: Uint8Array,
  context: RestoreScanContext,
) => RestoreScanVerdict | Promise<RestoreScanVerdict>

export type RestoreScanPolicy = 'abort' | 'skip'

export interface RestoreScanSummary {
  /** Total number of entries scanned. */
  scanned: number
  /** Number of entries that scanned clean. */
  clean: number
  /** Number of entries refused by the scanner. */
  refused: number
  /** Details for each refused entry. */
  refusedEntries: RestoreScanFinding[]
}

export interface RestoreOptions {
  /** Restore only these named backups (default: every file backup in the config). */
  only?: string[]
  /** Restore from a specific snapshot filename instead of the most recent one. */
  snapshot?: string
  /** Restore to this base path instead of each backup's original `path`. */
  targetPath?: string
  /** Overwrite files that already exist at the destination (default: false). */
  overwrite?: boolean
  /** Enable verbose logging (defaults to the config's `verbose`). */
  verbose?: boolean
  /** Optional malware scanner invoked after decompression and before writing files. */
  scanner?: RestoreScanner
  /** Action on a detection: 'abort' stops the restore and writes nothing (default); 'skip' omits infected entries. */
  scanPolicy?: RestoreScanPolicy
}

export interface RestoreResult {
  /** The backup entry's name (matches the FileConfig that produced the snapshot). */
  name: string
  type: BackupType
  /** The snapshot file the data was restored from. */
  snapshot: string
  /** Where the data was written. */
  restoredPath: string
  /** Bytes written (sum of all files for a directory restore). */
  size: number
  /** Number of files written (for directory restores). */
  fileCount?: number
  duration: number
  success: boolean
  /** True when the entry was intentionally not restored (e.g. databases). */
  skipped?: boolean
  error?: string
  /** Scan summary for this entry when a restore scanner is configured. */
  scan?: RestoreScanSummary
}

export interface RestoreSummary {
  results: RestoreResult[]
  totalDuration: number
  successCount: number
  failureCount: number
  skippedCount: number
  /** Aggregate scan summary across all file/directory restores when a scanner is configured. */
  scan?: RestoreScanSummary
}
