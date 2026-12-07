import type { RestoreScanner, RestoreScanVerdict } from '../types'

/** Minimal structural type matching `@zig-utils/anti-virus`'s `ZavEngine`. */
export interface ZavEngineLike {
  scanBuffer: (bytes: Uint8Array) => { verdict: string, signature?: string | null }
}

/**
 * Ready-made restore scanner adapter over `@zig-utils/anti-virus` (`ZavEngine`).
 * Structurally typed so `ts-backups` carries no hard dependency on it.
 */
export function createZavScanner(engine: ZavEngineLike): RestoreScanner {
  return (content: Uint8Array): RestoreScanVerdict => {
    const res = engine.scanBuffer(content)
    if (res.verdict === 'clean')
      return { clean: true }

    return {
      clean: false,
      signature: res.signature ?? undefined,
      reason: res.verdict === 'infected'
        ? `malware detected: ${res.signature ?? 'unknown'}`
        : `scan verdict: ${res.verdict}`,
    }
  }
}
