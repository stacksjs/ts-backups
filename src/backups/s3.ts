import type { S3Destination, UploadResult } from '../types'
import { basename } from 'node:path'
import { join } from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import process from 'node:process'
import { S3Client } from 'bun'
import { Logger } from '@stacksjs/clarity'
import { encryptBackupFile } from '../encryption'

const logger = new Logger('ts-backups:s3')

export interface ResolvedS3Credentials {
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
}

let cachedImdsCreds: { creds: ResolvedS3Credentials, expiresAt: number } | undefined

/**
 * Fetch temporary IAM role credentials from EC2 IMDSv2. Cached until 5 minutes
 * before expiration so multi-database backup runs issue only one metadata call.
 */
export async function resolveImdsCredentials(baseUrl = 'http://169.254.169.254'): Promise<ResolvedS3Credentials> {
  if (cachedImdsCreds && cachedImdsCreds.expiresAt - Date.now() > 300_000)
    return cachedImdsCreds.creds

  const tokenRes = await fetch(`${baseUrl}/latest/api/token`, {
    method: 'PUT',
    headers: { 'X-aws-ec2-metadata-token-ttl-seconds': '21600' },
    signal: AbortSignal.timeout(1500),
  })
  if (!tokenRes.ok)
    throw new Error(`IMDSv2 token request failed with HTTP ${tokenRes.status}`)
  const token = (await tokenRes.text()).trim()
  const headers = { 'X-aws-ec2-metadata-token': token }

  const roleRes = await fetch(`${baseUrl}/latest/meta-data/iam/security-credentials/`, {
    headers,
    signal: AbortSignal.timeout(1500),
  })
  if (!roleRes.ok)
    throw new Error(`IMDSv2 role lookup failed with HTTP ${roleRes.status}`)
  const role = (await roleRes.text()).trim().split('\n')[0]?.trim()
  if (!role)
    throw new Error('IMDSv2 returned no IAM role attached to this instance')

  const credRes = await fetch(`${baseUrl}/latest/meta-data/iam/security-credentials/${encodeURIComponent(role)}`, {
    headers,
    signal: AbortSignal.timeout(1500),
  })
  if (!credRes.ok)
    throw new Error(`IMDSv2 credential fetch failed with HTTP ${credRes.status}`)
  const payload = await credRes.json() as { AccessKeyId?: string, SecretAccessKey?: string, Token?: string, Expiration?: string }
  if (!payload.AccessKeyId || !payload.SecretAccessKey)
    throw new Error('IMDSv2 returned incomplete IAM credentials')

  const creds: ResolvedS3Credentials = {
    accessKeyId: payload.AccessKeyId,
    secretAccessKey: payload.SecretAccessKey,
    ...(payload.Token ? { sessionToken: payload.Token } : {}),
  }
  const expiresAt = payload.Expiration ? Date.parse(payload.Expiration) : Date.now() + 900_000
  cachedImdsCreds = { creds, expiresAt: Number.isFinite(expiresAt) ? expiresAt : Date.now() + 900_000 }
  return creds
}

export function clearImdsCredentialsCache(): void {
  cachedImdsCreds = undefined
}

function hasCredentials(dest: S3Destination): boolean {
  // Bun's S3Client reads AWS_ACCESS_KEY_ID/SECRET (and S3_* aliases) from
  // env; we only need to know whether *some* credential source exists so an
  // optional destination can skip cleanly instead of throwing.
  if (dest.credentials)
    return Boolean(dest.credentials.accessKeyId && dest.credentials.secretAccessKey)
  if (dest.useInstanceProfile)
    return true
  return Boolean(
    process.env.AWS_ACCESS_KEY_ID
    || process.env.S3_ACCESS_KEY_ID
    || process.env.AWS_PROFILE
    || process.env.AWS_ROLE_ARN
    // Endpoint-based providers (R2/MinIO) commonly use the generic keys above;
    // treat a custom endpoint with no creds as still worth attempting so a
    // misconfiguration surfaces rather than silently skipping.
    || dest.endpoint,
  )
}

function region(dest: S3Destination): string | undefined {
  return dest.region || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION
}

/** The key prefix with exactly one trailing slash, or '' for none. */
function keyPrefix(dest: S3Destination): string {
  const prefix = (dest.prefix ?? '').replace(/^\/+|\/+$/g, '')
  return prefix ? `${prefix}/` : ''
}

/**
 * The client for one destination. Its own credentials when it names them,
 * so a second provider is never handed the environment's AWS keys.
 */
export function s3ClientFor(dest: S3Destination, overrideCredentials?: ResolvedS3Credentials): S3Client {
  const creds = overrideCredentials ?? dest.credentials
  return new S3Client({
    bucket: dest.bucket,
    region: region(dest),
    endpoint: dest.endpoint,
    ...(creds
      ? {
          accessKeyId: creds.accessKeyId,
          secretAccessKey: creds.secretAccessKey,
          ...(creds.sessionToken ? { sessionToken: creds.sessionToken } : {}),
        }
      : {}),
  })
}

/**
 * Delete objects under the destination's prefix older than `keepDays`.
 *
 * Only ever under the prefix, and never the object just written: a prefix of
 * "" with a short keepDays must not be able to empty a shared bucket of
 * anything but its own old uploads, so an empty prefix prunes nothing.
 */
export async function pruneS3(
  dest: S3Destination,
  keepDays: number,
  options: { now?: Date, keep?: string, client?: Pick<S3Client, 'list' | 'delete'> } = {},
): Promise<string[]> {
  const prefix = keyPrefix(dest)
  if (!prefix || !(keepDays > 0))
    return []

  const client = options.client ?? s3ClientFor(dest)
  const cutoff = (options.now ?? new Date()).getTime() - keepDays * 86_400_000
  const old: string[] = []

  let startAfter: string | undefined
  for (let page = 0; page < 100; page++) {
    const listing = await client.list({ prefix, maxKeys: 1000, ...(startAfter ? { startAfter } : {}) })
    const contents = listing.contents ?? []
    for (const object of contents) {
      if (!object.key || object.key === options.keep || !object.key.startsWith(prefix))
        continue
      const modified = object.lastModified ? new Date(object.lastModified).getTime() : Number.NaN
      if (Number.isFinite(modified) && modified < cutoff)
        old.push(object.key)
    }
    if (!listing.isTruncated || contents.length === 0)
      break
    startAfter = contents[contents.length - 1].key
  }

  for (const key of old)
    await client.delete(key)
  return old
}

/**
 * Upload one already-produced backup file to an S3 destination. Returns a
 * structured result rather than throwing, so one failed upload (or a
 * credential-less optional destination) doesn't abort the whole run.
 */
export async function uploadToS3(
  dest: S3Destination,
  localFile: string,
  verbose = false,
): Promise<UploadResult> {
  const key = keyPrefix(dest) + basename(localFile) + (dest.encryption ? '.enc' : '')
  const target = `s3://${dest.bucket}/${key}`

  if (dest.optional !== false && !hasCredentials(dest)) {
    if (verbose)
      logger.warn(`⏭️  Skipping S3 upload (no credentials): ${target}`)
    return { destination: 's3', filename: basename(localFile), target, success: true, skipped: true }
  }

  let temporary: string | undefined
  try {
    if (verbose)
      logger.warn(`☁️  Uploading ${basename(localFile)} → ${target}`)

    const imdsCreds = (!dest.credentials && dest.useInstanceProfile) ? await resolveImdsCredentials() : undefined
    const client = s3ClientFor(dest, imdsCreds)

    // A BunFile, not its bytes: Bun streams it up in parts, so a backup the
    // size of the database never has to fit in the memory of the box taking
    // it. This used to read the whole archive in first.
    let uploadFile = localFile
    if (dest.encryption) {
      const secret = process.env[dest.encryption.keyEnv]
      if (!secret) throw new Error('The configured backup encryption key is unavailable')
      temporary = await mkdtemp(join(tmpdir(), 'ts-backups-encrypted-'))
      uploadFile = join(temporary, 'backup.enc')
      await encryptBackupFile(localFile, uploadFile, secret)
    }
    const file = Bun.file(uploadFile)
    const bytes = file.size
    await client.write(key, file)

    // Trust, then check: an upload that reported success and left nothing,
    // or a truncated object, is a backup that is not there.
    const stored = await client.size(key)
    if (stored !== bytes)
      throw new Error(`uploaded ${bytes} bytes but the bucket holds ${stored}`)

    const pruned = dest.keepDays ? await pruneS3(dest, dest.keepDays, { keep: key, client }) : []

    if (verbose)
      logger.warn(`✅ Uploaded ${target}${pruned.length ? `, pruned ${pruned.length} older` : ''}`)
    return { destination: 's3', filename: basename(localFile), target, success: true, bytes, ...(pruned.length ? { pruned } : {}) }
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.error(`❌ S3 upload failed for ${target}: ${message}`)
    return { destination: 's3', filename: basename(localFile), target, success: false, error: message }
  }
  finally {
    if (temporary) await rm(temporary, { recursive: true, force: true })
  }
}
