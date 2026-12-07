import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BackupManager, backupSQLite, clearImdsCredentialsCache, resolveImdsCredentials } from '../src/backups'
import { BackupType } from '../src/types'

describe('ts-backups production enhancements', () => {
  const dirs: string[] = []

  afterEach(async () => {
    clearImdsCredentialsCache()
    for (const d of dirs.splice(0)) {
      await rm(d, { recursive: true, force: true })
    }
  })

  it('resolves temporary IAM role credentials via IMDSv2 and caches them', async () => {
    let calls = 0
    const imds = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url)
        calls++
        if (req.method === 'PUT' && url.pathname === '/latest/api/token') {
          expect(req.headers.get('x-aws-ec2-metadata-token-ttl-seconds')).toBe('21600')
          return new Response('imds-token-abc')
        }
        if (url.pathname === '/latest/meta-data/iam/security-credentials/') {
          expect(req.headers.get('x-aws-ec2-metadata-token')).toBe('imds-token-abc')
          return new Response('hq-production-box\n')
        }
        if (url.pathname === '/latest/meta-data/iam/security-credentials/hq-production-box') {
          return Response.json({
            AccessKeyId: 'ASIATESTIMDSKEY',
            SecretAccessKey: 'imds-secret-key',
            Token: 'imds-session-token',
            Expiration: new Date(Date.now() + 3600_000).toISOString(),
          })
        }
        return new Response('not found', { status: 404 })
      },
    })

    try {
      const base = `http://127.0.0.1:${imds.port}`
      const first = await resolveImdsCredentials(base)
      expect(first).toEqual({
        accessKeyId: 'ASIATESTIMDSKEY',
        secretAccessKey: 'imds-secret-key',
        sessionToken: 'imds-session-token',
      })
      expect(calls).toBe(3)

      // Second call hits the in-memory cache
      const second = await resolveImdsCredentials(base)
      expect(second).toEqual(first)
      expect(calls).toBe(3)
    }
    finally {
      imds.stop(true)
    }
  })

  it('verifies and compresses SQLite file-mode snapshots', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ts-backups-sqlite-comp-'))
    dirs.push(dir)
    const dbPath = join(dir, 'sample.sqlite')
    const outDir = join(dir, 'out')
    await Bun.$`mkdir -p ${outDir}`

    const db = new Database(dbPath)
    db.run('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)')
    db.run('INSERT INTO items (name) VALUES (?), (?)', ['alpha', 'beta'])
    db.close()

    const result = await backupSQLite({
      type: BackupType.SQLITE,
      name: 'sample',
      path: dbPath,
      mode: 'file',
      verify: true,
      compress: true,
      compression: 'gzip',
    }, outDir)

    expect(result.success).toBe(true)
    expect(result.filename).toEndWith('.sqlite.gz')
    expect(result.size).toBeGreaterThan(0)
    expect(existsSync(join(outDir, result.filename))).toBe(true)
    // Uncompressed intermediate .sqlite should no longer exist
    expect(existsSync(join(outDir, result.filename.replace(/\.gz$/, '')))).toBe(false)
  })

  it('removes local snapshot after verified S3 upload when cleanupLocalAfterUpload is true', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ts-backups-cleanup-'))
    dirs.push(dir)
    const dbPath = join(dir, 'app.sqlite')
    const outDir = join(dir, 'out')

    const db = new Database(dbPath)
    db.run('CREATE TABLE logs (id INTEGER PRIMARY KEY, msg TEXT)')
    db.run('INSERT INTO logs (msg) VALUES (?)', ['hello'])
    db.close()

    const objects = new Map<string, Uint8Array>()
    const s3 = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        const [, , ...rest] = url.pathname.split('/')
        const key = decodeURIComponent(rest.join('/'))
        if (req.method === 'PUT') {
          objects.set(key, new Uint8Array(await req.arrayBuffer()))
          return new Response(null, { status: 200, headers: { etag: '"ok"' } })
        }
        if (req.method === 'HEAD') {
          const buf = objects.get(key)
          return buf
            ? new Response(null, { status: 200, headers: { 'content-length': String(buf.length) } })
            : new Response(null, { status: 404 })
        }
        return new Response('unsupported', { status: 400 })
      },
    })

    try {
      const manager = new BackupManager({
        verbose: false,
        outputPath: outDir,
        cleanupLocalAfterUpload: true,
        databases: [{
          type: BackupType.SQLITE,
          name: 'app',
          path: dbPath,
          mode: 'file',
          verify: true,
          compress: true,
        }],
        files: [],
        destinations: [{
          type: 's3',
          bucket: 'test-backups',
          prefix: 'db-backups',
          region: 'us-east-1',
          endpoint: `http://127.0.0.1:${s3.port}`,
          credentials: { accessKeyId: 'TESTKEY', secretAccessKey: 'test-secret' },
          optional: false,
        }],
      })

      const summary = await manager.createBackup()
      expect(summary.successCount).toBe(1)
      expect(summary.failureCount).toBe(0)
      expect(summary.uploads?.[0]?.success).toBe(true)
      expect(objects.size).toBe(1)
      // Local snapshot cleaned up after verified upload
      expect(existsSync(join(outDir, summary.results[0].filename))).toBe(false)
    }
    finally {
      s3.server?.stop?.(true)
      s3.stop(true)
    }
  })
})
