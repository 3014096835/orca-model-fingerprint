/**
 * Dubias (lmfpd) 本地参考库元数据读取、增量检查与原子热更新模块。
 * - 先比对远端 bundle.json 的 sha256，未变更时零流量仅刷新检查时间；
 * - 有新版时下载到临时 staging 缓存文件，校验通过后原子替换主缓存并热切换检测器。
 */

import { createHash, randomBytes } from 'node:crypto'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { DEFAULT_DATA_URLS, loadDetector } from './vendor/lmfpd-sdk.mjs'
import { applyProcessProxy } from './probers.mjs'

const DETECTOR_KEY = 'shared_detector.bin'
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i

/**
 * 与 lmfpd-sdk 保持完全一致的本地缓存路径。
 */
export function resolveDubiasCachePath() {
  const env = process.env
  let root
  if (process.platform === 'win32') {
    root = path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'lmfpd')
  } else if (process.platform === 'darwin') {
    root = path.join(os.homedir(), 'Library', 'Caches', 'lmfpd')
  } else {
    root = path.join(env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'lmfpd')
  }
  return path.join(root, 'data.bin')
}

/**
 * 快速读取本地 data.bin 头部元数据（无需反序列化 7.5 MB 权重矩阵）。
 */
export async function readLocalBankInfo(cachePath = resolveDubiasCachePath()) {
  try {
    const [fh, st] = await Promise.all([fsp.open(cachePath, 'r'), fsp.stat(cachePath)])
    try {
      const lenBuf = Buffer.alloc(4)
      const { bytesRead } = await fh.read(lenBuf, 0, 4, 0)
      if (bytesRead < 4) return null
      const bundleLen = lenBuf.readUInt32LE(0)
      if (!bundleLen || bundleLen > 16 * 1024 * 1024) return null
      const bundleBuf = Buffer.alloc(bundleLen)
      const res = await fh.read(bundleBuf, 0, bundleLen, 4)
      if (res.bytesRead < bundleLen) return null
      const bundle = JSON.parse(bundleBuf.toString('utf8'))
      return {
        builtAt: String(bundle.built_at || ''),
        modelsCount: Array.isArray(bundle.models) ? bundle.models.length : null,
        sha256: String(bundle.files?.[DETECTOR_KEY]?.sha256 || ''),
        checkedAt: Math.round(st.mtimeMs),
        sizeBytes: st.size,
      }
    } finally {
      await fh.close()
    }
  } catch {
    return null
  }
}

async function fetchRemoteBundle(sources) {
  const failures = []
  for (const source of sources) {
    try {
      const url = `${source}bundle.json`
      const resp = await fetch(url, { signal: AbortSignal.timeout(12_000) })
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
      const bundle = await resp.json()
      const sha256 = String(bundle?.files?.[DETECTOR_KEY]?.sha256 || '').trim().toLowerCase()
      if (!SHA256_HEX_RE.test(sha256)) throw new Error('无效的 bundle.json（缺少合法 sha256）')
      return { source, bundle, sha256 }
    } catch (err) {
      failures.push(`${source} (${err?.message || '请求失败'})`)
    }
  }
  throw new Error(`无法连接 Dubias 更新源：${failures.join(' ; ')}`)
}

/**
 * 校验缓存文件内 shared_detector.bin 原始字节的 SHA-256，并与 bundle.json（及可选预期值）比对。
 */
export async function verifyStagedBankSha256(filePath, expectedSha256 = '') {
  const raw = await fsp.readFile(filePath)
  if (raw.length < 8) {
    throw new Error('Dubias 参考库缓存文件不完整，已拒绝替换。')
  }
  const bundleLen = raw.readUInt32LE(0)
  if (!bundleLen || bundleLen > 16 * 1024 * 1024 || 4 + bundleLen >= raw.length) {
    throw new Error('Dubias 参考库缓存头长度异常，已拒绝替换。')
  }
  const bundle = JSON.parse(raw.subarray(4, 4 + bundleLen).toString('utf8'))
  const bundledSha = String(bundle?.files?.[DETECTOR_KEY]?.sha256 || '').trim().toLowerCase()
  if (!SHA256_HEX_RE.test(bundledSha)) {
    throw new Error('Dubias 参考库元数据缺少合法 SHA-256，已拒绝替换。')
  }
  if (expectedSha256) {
    const expected = String(expectedSha256).trim().toLowerCase()
    if (!SHA256_HEX_RE.test(expected) || bundledSha !== expected) {
      throw new Error('Dubias 参考库元数据哈希与远端 bundle.json 不一致，已拒绝替换。')
    }
  }
  const actualSha = createHash('sha256').update(raw.subarray(4 + bundleLen)).digest('hex')
  if (actualSha !== bundledSha) {
    throw new Error(`Dubias 参考库完整性校验失败（期望 ${bundledSha.slice(0, 12)}，实际 ${actualSha.slice(0, 12)}），已拒绝替换。`)
  }
  return { sha256: actualSha, bundle }
}

/**
 * 检查上游 Dubias 参考库版本，若有更新则原子下载、校验 SHA-256 后返回可直接热切换的新 detector 实例。
 */
export async function checkAndUpdateDubiasBank({
  proxy = '',
  cachePath = resolveDubiasCachePath(),
  sources = DEFAULT_DATA_URLS,
} = {}) {
  applyProcessProxy(proxy)
  const local = await readLocalBankInfo(cachePath)
  const { source, bundle, sha256 } = await fetchRemoteBundle(sources)
  const now = Date.now()

  if (local && local.sha256 && local.sha256 === sha256) {
    const dt = new Date(now)
    await fsp.utimes(cachePath, dt, dt).catch(() => {})
    return {
      updated: false,
      detector: null,
      source,
      info: {
        builtAt: local.builtAt || String(bundle.built_at || ''),
        modelsCount: local.modelsCount ?? (Array.isArray(bundle.models) ? bundle.models.length : null),
        sha256,
        checkedAt: now,
      },
      message: '已是最新参考库，无需下载',
    }
  }

  // 上游有新版：下载到临时 staging 文件，校验解码与 SHA-256 通过后再原子替换主缓存
  await fsp.mkdir(path.dirname(cachePath), { recursive: true })
  const stagingPath = `${cachePath}.update-${randomBytes(6).toString('hex')}`
  try {
    const detector = await loadDetector({
      source: [source, ...sources.filter((s) => s !== source)],
      cache: stagingPath,
      ttl: Number.MAX_SAFE_INTEGER,
    })
    await verifyStagedBankSha256(stagingPath, sha256)
    await fsp.rename(stagingPath, cachePath)
    const freshInfo = (await readLocalBankInfo(cachePath)) || {
      builtAt: detector.builtAt || String(bundle.built_at || ''),
      modelsCount: Array.isArray(bundle.models) ? bundle.models.length : null,
      sha256,
      checkedAt: Date.now(),
    }
    return {
      updated: true,
      detector,
      source,
      info: freshInfo,
      message: `已更新至新版参考库（${freshInfo.builtAt ? freshInfo.builtAt.slice(0, 10) : '最新'}）`,
    }
  } catch (err) {
    await fsp.rm(stagingPath, { force: true }).catch(() => {})
    throw err
  }
}
