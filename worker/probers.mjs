/**
 * 多后端隔离采样适配器（Codex CLI / Antigravity CLI / HTTP API）。
 * 重点移植 Astra 的 Codex 严格隔离参数、拒绝后换语言补测与异常分类逻辑，
 * 并提供按通道严格隔离的模型列表实时同步能力。
 */

import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { parseNumbers, requestSample } from './vendor/lmfpd-sdk.mjs'
import {
  extractModelEffort,
  validApiBaseUrl,
  validCliEffort,
  validCliModel,
  validCliProvider,
  validProxyUrl,
} from './verdict.mjs'

const execFileAsync = promisify(execFile)
const REQUEST_TIMEOUT_MS = 180_000
const IS_WIN = process.platform === 'win32'
const VALID_CODEX_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
const CMD_META_RE = /[&|%<>^()"\r\n!\x00-\x1f]/

const INITIAL_ENV_PROXY = {
  HTTP_PROXY: process.env.HTTP_PROXY,
  HTTPS_PROXY: process.env.HTTPS_PROXY,
  NO_PROXY: process.env.NO_PROXY,
  NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY,
}

/**
 * 安全设置或恢复当前 Worker 进程级代理变量（供 fetch / lmfpd-sdk 使用），
 * 清空代理时能准确恢复到插件启动时的初始环境，不残留旧值。
 */
export function applyProcessProxy(proxy = '') {
  const trimmed = String(proxy || '').trim()
  if (trimmed) {
    if (!validProxyUrl(trimmed)) {
      throw new ProbeFailure('配置异常', '抽检 HTTP 代理格式无效，请使用 http://host:port（不含凭据或路径）。')
    }
    process.env.HTTP_PROXY = trimmed
    process.env.HTTPS_PROXY = trimmed
    process.env.NODE_USE_ENV_PROXY = '1'
    const baseNoProxy = INITIAL_ENV_PROXY.NO_PROXY || ''
    process.env.NO_PROXY = baseNoProxy ? `${baseNoProxy},localhost,127.0.0.1,::1` : 'localhost,127.0.0.1,::1'
    return
  }
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY']) {
    if (INITIAL_ENV_PROXY[key] === undefined) delete process.env[key]
    else process.env[key] = INITIAL_ENV_PROXY[key]
  }
}

export class ProbeFailure extends Error {
  constructor(status, message, extra = {}) {
    super(message)
    this.status = status
    Object.assign(this, extra)
  }
}

function fileExists(p) {
  try {
    return Boolean(p) && fs.statSync(p).isFile()
  } catch {
    return false
  }
}

function dirExists(p) {
  try {
    return Boolean(p) && fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function killProcessTree(proc) {
  if (!proc || proc.killed || !proc.pid) return
  try {
    if (IS_WIN) {
      spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
    } else {
      proc.kill('SIGKILL')
    }
  } catch {}
}

/**
 * 构建干净的子进程环境变量，仅透传必要系统项与可选代理。
 */
function cleanEnv(proxy = '', extra = {}) {
  const allow = new Set([
    'SYSTEMROOT',
    'WINDIR',
    'PATH',
    'PATHEXT',
    'COMSPEC',
    'USERPROFILE',
    'USERNAME',
    'HOME',
    'USER',
    'LOGNAME',
    'APPDATA',
    'LOCALAPPDATA',
    'PROGRAMDATA',
    'PROGRAMFILES',
    'PROGRAMFILES(X86)',
    'HOMEDRIVE',
    'HOMEPATH',
    'TEMP',
    'TMP',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'NODE_EXTRA_CA_CERTS',
    'SSL_CERT_FILE',
  ])
  const env = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (allow.has(k.toUpperCase()) && v !== undefined) env[k] = v
  }
  if (proxy && proxy.trim()) {
    if (!validProxyUrl(proxy)) {
      throw new ProbeFailure('配置异常', '抽检 HTTP 代理格式无效，请使用 http://host:port（不含凭据或路径）。')
    }
    env.HTTP_PROXY = proxy.trim()
    env.HTTPS_PROXY = proxy.trim()
    env.NODE_USE_ENV_PROXY = '1'
    const noProxy = env.NO_PROXY ? `${env.NO_PROXY},localhost,127.0.0.1,::1` : 'localhost,127.0.0.1,::1'
    env.NO_PROXY = noProxy
  }
  return { ...env, ...extra }
}

/**
 * 在 PATH 与常见安装目录中查找可执行文件。
 */
function findInPath(names) {
  const pathEnv = process.env.PATH || ''
  const sep = IS_WIN ? ';' : ':'
  const dirs = pathEnv.split(sep).filter(Boolean)
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name)
      if (fileExists(candidate)) return candidate
    }
  }
  return null
}

/**
 * 定位原生 Codex 可执行文件（优先 Orca 运行时 / WindowsApps / npm 原生 exe / PATH）。
 */
export function findCodexExecutable() {
  const localAppData = process.env.LOCALAPPDATA || ''
  const appData = process.env.APPDATA || ''
  const home = os.homedir()
  const candidates = []

  if (IS_WIN) {
    const npmRoot = path.join(appData, 'npm', 'node_modules', '@openai')
    // 1. 优先原生 codex.exe（避开 cmd.exe 参数转义问题）
    candidates.push(
      path.join(npmRoot, 'codex', 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe'),
      path.join(npmRoot, 'codex', 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'codex', 'codex.exe'),
      path.join(npmRoot, 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe'),
      path.join(npmRoot, 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'codex', 'codex.exe'),
      path.join(npmRoot, 'codex', 'node_modules', '@openai', 'codex-win32-arm64', 'vendor', 'aarch64-pc-windows-msvc', 'bin', 'codex.exe'),
      path.join(npmRoot, 'codex', 'node_modules', '@openai', 'codex-win32-arm64', 'vendor', 'aarch64-pc-windows-msvc', 'codex', 'codex.exe'),
      path.join(npmRoot, 'codex', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe'),
      path.join(npmRoot, 'codex', 'vendor', 'x86_64-pc-windows-msvc', 'codex', 'codex.exe'),
      path.join(npmRoot, 'codex', 'bin', 'codex.exe'),
      path.join(localAppData, 'Programs', 'Codex', 'resources', 'codex.exe'),
      path.join(home, '.codex', 'bin', 'codex.exe'),
    )
    // 2. PATH 中的 exe / cmd 兜底
    const inPath = findInPath(['codex.exe', 'codex.cmd'])
    if (inPath) candidates.push(inPath)
  } else {
    const inPath = findInPath(['codex'])
    if (inPath) candidates.push(inPath)
    candidates.push(path.join(home, '.local', 'bin', 'codex'), '/opt/homebrew/bin/codex', '/usr/local/bin/codex')
  }

  for (const c of candidates) {
    if (fileExists(c)) return c
  }
  return null
}

export function findAgyExecutable() {
  const localAppData = process.env.LOCALAPPDATA || ''
  const home = os.homedir()
  const candidates = IS_WIN
    ? [
        // 优先原生 agy.exe，避免命中 cmd.exe 包装脚本
        findInPath(['agy.exe']),
        path.join(localAppData, 'agy', 'bin', 'agy.exe'),
        path.join(home, '.local', 'bin', 'agy.exe'),
        findInPath(['agy.cmd']),
      ]
    : [
        findInPath(['agy']),
        path.join(home, '.local', 'bin', 'agy'),
        '/opt/homebrew/bin/agy',
        '/usr/local/bin/agy',
      ]
  return candidates.find(fileExists) || null
}

/**
 * 在 Windows 上解析 .cmd/.bat shim 背后的原生 .exe 或 Node JS 入口，避免经过 cmd.exe。
 */
export function resolveWindowsCmdTarget(executable, { platform = process.platform } = {}) {
  const isWin = platform === 'win32'
  if (!isWin || !/\.(cmd|bat)$/i.test(String(executable || ''))) {
    return { command: executable, prefixArgs: [], isCmd: false }
  }
  try {
    const stat = fs.statSync(executable)
    if (stat.isFile() && stat.size > 0 && stat.size <= 64 * 1024) {
      const content = fs.readFileSync(executable, 'utf8')
      const baseDir = path.dirname(executable)
      // 匹配 npm/yarn/pnpm 生成的 shim："%~dp0\...\entry.js" 或 "%dp0%\...\entry.mjs"
      const jsMatch = content.match(/["']%(?:~dp0|dp0)%[\\/]([^"'\r\n]+?\.(?:m?js|cjs))["']/i)
      if (jsMatch) {
        const scriptPath = path.resolve(baseDir, jsMatch[1].replace(/[\\/]+/g, path.sep))
        if (fileExists(scriptPath)) {
          return { command: process.execPath, prefixArgs: [scriptPath], isCmd: false }
        }
      }
      // 匹配指向同目录或相对路径原生 .exe 的薄封装脚本
      const exeMatch = content.match(/["']%(?:~dp0|dp0)%[\\/]([^"'\r\n]+?\.exe)["']/i)
      if (exeMatch) {
        const exePath = path.resolve(baseDir, exeMatch[1].replace(/[\\/]+/g, path.sep))
        if (fileExists(exePath)) {
          return { command: exePath, prefixArgs: [], isCmd: false }
        }
      }
    }
  } catch {}
  return { command: executable, prefixArgs: [], isCmd: true }
}

/**
 * 校验准备传给 Windows cmd.exe /c 的可执行路径与参数，杜绝任何 shell 元字符注入。
 */
export function assertSafeForCmdShell(executable, args = []) {
  if (CMD_META_RE.test(String(executable || ''))) {
    throw new ProbeFailure('配置异常', '可执行文件路径包含不安全的命令行元字符，已阻止执行。')
  }
  for (const arg of args) {
    if (CMD_META_RE.test(String(arg ?? ''))) {
      throw new ProbeFailure('配置异常', 'CLI 参数包含不安全的 cmd.exe 元字符，已阻止执行。')
    }
  }
}

async function execCli(executable, args, options = {}) {
  const target = resolveWindowsCmdTarget(executable)
  if (target.isCmd) {
    assertSafeForCmdShell(target.command, args)
    return execFileAsync('cmd.exe', ['/c', target.command, ...args], options)
  }
  return execFileAsync(target.command, [...target.prefixArgs, ...args], options)
}

/**
 * 寻找 Codex 登录目录：优先 Orca 托管的 codex-runtime-home（如存在 auth.json），否则 ~/.codex。
 */
export function resolveCodexHome() {
  const appData = process.env.APPDATA || ''
  const orcaUserData = process.env.ORCA_USER_DATA_PATH || (appData ? path.join(appData, 'Orca') : '')
  const candidates = []
  if (process.env.CODEX_HOME) candidates.push(process.env.CODEX_HOME)
  if (orcaUserData) candidates.push(path.join(orcaUserData, 'codex-runtime-home', 'home'))
  candidates.push(path.join(os.homedir(), '.codex'))
  for (const dir of candidates) {
    if (fileExists(path.join(dir, 'auth.json'))) return dir
  }
  return candidates.find(dirExists) || path.join(os.homedir(), '.codex')
}

/**
 * 轻量解析 Codex config.toml 的基础字段（model、model_provider、base_url 等）。
 */
export function readCodexConfig(codexHome) {
  const cfgPath = path.join(codexHome, 'config.toml')
  const info = { model: '', provider: 'openai', reasoningEffort: '', respectSystemProxy: false, providerConfig: null }
  if (!fileExists(cfgPath)) return info
  let text = ''
  try {
    text = fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, '')
  } catch {
    return info
  }
  let section = ''
  const providers = {}
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim()
    if (!line) continue
    const secMatch = line.match(/^\[([^\]]+)\]$/)
    if (secMatch) {
      section = secMatch[1].trim()
      continue
    }
    const kv = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/)
    if (!kv) continue
    const [, key, rawVal] = kv
    const strVal = rawVal.replace(/^["']|["']$/g, '')
    if (!section) {
      if (key === 'model') info.model = strVal
      else if (key === 'model_provider') info.provider = strVal
      else if (key === 'model_reasoning_effort') info.reasoningEffort = strVal
    } else if (section === 'features' && key === 'respect_system_proxy') {
      info.respectSystemProxy = rawVal === 'true'
    } else if (section.startsWith('model_providers.')) {
      const name = section.slice('model_providers.'.length)
      providers[name] ||= { name }
      if (rawVal === 'true' || rawVal === 'false') providers[name][key] = rawVal === 'true'
      else providers[name][key] = strVal
    }
  }
  if (info.provider && info.provider !== 'openai' && providers[info.provider]) {
    info.providerConfig = providers[info.provider]
  }
  return info
}

const codexCapabilitiesCache = new Map()
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function getCodexCapabilities(executable) {
  if (codexCapabilitiesCache.has(executable)) return codexCapabilitiesCache.get(executable)
  const caps = { nativeFlags: false, ephemeral: false, noReadMemories: false }
  try {
    const { stdout } = await execCli(executable, ['exec', '--help'], { timeout: 5000, windowsHide: true })
    caps.nativeFlags = /^\s*--web-search\s/m.test(stdout) && /^\s*--effort\s/m.test(stdout)
    caps.ephemeral = /^\s*--ephemeral\b/m.test(stdout)
    caps.noReadMemories = /^\s*--no-read-memories\b/m.test(stdout)
  } catch {}
  codexCapabilitiesCache.set(executable, caps)
  return caps
}

/**
 * 为本次 Codex 抽检创建隔离 CODEX_HOME（仅符号链接 auth.json 与 rules，不复制凭据）。
 */
async function createIsolatedCodexHome(codexHome, tempRoot) {
  const profileDir = path.join(tempRoot, 'profile')
  await fsp.mkdir(profileDir, { recursive: true })
  const authSrc = path.join(codexHome, 'auth.json')
  if (!fileExists(authSrc)) {
    throw new ProbeFailure('登录异常', `未检测到 Codex 登录文件（${codexHome}），请先登录 Codex。`)
  }
  try {
    await fsp.symlink(authSrc, path.join(profileDir, 'auth.json'), 'file')
    const rulesSrc = path.join(codexHome, 'rules')
    if (dirExists(rulesSrc)) {
      await fsp.symlink(rulesSrc, path.join(profileDir, 'rules'), IS_WIN ? 'junction' : 'dir')
    }
    return { homeDir: profileDir, usedCompat: false }
  } catch {
    // Windows 未开启开发者模式时符号链接可能报 EPERM，按 Astra 规则自动降级复用原目录
    try {
      await fsp.unlink(path.join(profileDir, 'auth.json'))
    } catch {}
    return { homeDir: codexHome, usedCompat: true }
  }
}

function spawnCollected(executable, args, { cwd, env, stdinText, timeoutMs, signal, onLine, forbidCmdShell = false }) {
  return new Promise((resolve) => {
    const target = resolveWindowsCmdTarget(executable)
    if (target.isCmd) {
      if (forbidCmdShell) {
        return resolve({
          code: null,
          stdout: '',
          stderr: '',
          timedOut: false,
          cancelled: false,
          spawnError: '出于安全限制，不支持在 Windows 上经由 cmd.exe 包装脚本传递抽检提示词，请安装原生可执行文件。',
        })
      }
      try {
        assertSafeForCmdShell(target.command, args)
      } catch (err) {
        return resolve({
          code: null,
          stdout: '',
          stderr: '',
          timedOut: false,
          cancelled: false,
          spawnError: err?.message || 'CLI 参数包含不安全的 cmd.exe 元字符。',
        })
      }
    }
    const cmd = target.isCmd ? 'cmd.exe' : target.command
    const finalArgs = target.isCmd ? ['/c', target.command, ...args] : [...target.prefixArgs, ...args]

    const child = spawn(cmd, finalArgs, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    let stdout = ''
    let stderr = ''
    let lineBuf = ''
    let timedOut = false
    let settled = false

    const finish = (code, errMsg = '') => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve({ code, stdout, stderr, timedOut, cancelled: Boolean(signal?.aborted), spawnError: errMsg })
    }

    const onAbort = () => {
      killProcessTree(child)
      finish(null)
    }

    if (signal?.aborted) {
      killProcessTree(child)
      return finish(null)
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => {
      timedOut = true
      killProcessTree(child)
    }, timeoutMs)

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      if (onLine) {
        lineBuf += chunk
        const lines = lineBuf.split(/\r?\n/)
        lineBuf = lines.pop() || ''
        for (const line of lines) {
          if (line.trim()) onLine(line)
        }
      }
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })

    child.on('error', (err) => finish(null, err.message))
    child.on('close', (code) => {
      if (onLine && lineBuf.trim()) onLine(lineBuf)
      finish(code)
    })

    try {
      child.stdin.end(stdinText || '')
    } catch {}
  })
}

function classifyCliError(details, target) {
  const low = String(details || '').toLowerCase()
  if (low.includes('model_not_found') || low.includes('model is not supported')) {
    return new ProbeFailure(
      '模型不可用',
      `当前登录线路不支持模型 ${target || '(未指定)'} 或无访问权限（model_not_found）。`,
      { errorCode: 'model_not_found' },
    )
  }
  if (low.includes('unexpected argument') || low.includes('unrecognized option') || low.includes('unknown option')) {
    return new ProbeFailure('参数不兼容', '当前本机 CLI 版本不支持抽检隔离参数，请更新 CLI 后重试。')
  }
  if (low.includes('timed out') || low.includes('deadline exceeded')) {
    return new ProbeFailure('超时', '抽测请求超时，未获得完整样本。')
  }
  if (/(rate[_ ]limit|usage limit|quota|status 429|429 too many)/i.test(low)) {
    return new ProbeFailure('额度或限流', '抽测受额度或频率限制，未自动重试。')
  }
  if (/(not logged in|unauthorized|sign in|log in|status 401)/i.test(low)) {
    return new ProbeFailure('登录异常', 'CLI 登录状态不可用，请先检查登录状态。')
  }
  if (/(status 403|403 forbidden)/i.test(low)) {
    return new ProbeFailure('访问被拒', '服务端返回 HTTP 403，请核对当前线路与模型权限。')
  }
  if (/(connection refused|connection reset|failed to connect|dns error|stream disconnected|502|503|504)/i.test(low)) {
    return new ProbeFailure('网络异常', '无法连接服务或连接中断，请检查网络与代理设置。')
  }
  return new ProbeFailure('无有效排名', details ? String(details).slice(0, 220) : '未取得有效数字样本。')
}

/**
 * 构造并校验 Codex 隔离抽检参数；在符号链接降级复用托管目录（usedCompat）时强制要求 --ephemeral。
 */
export function buildCodexArgs({ config = {}, model, effort = '', cleanCliHistory = true, usedCompat = false, caps = {}, homeDir = '', tempRoot = '' }) {
  const cleanModel = String(model || '').trim()
  if (!validCliModel(cleanModel)) {
    throw new ProbeFailure('配置异常', `目标模型 ID 包含非法字符：${cleanModel || '(空)'}`)
  }
  const cleanEffort = String(effort || '').trim().toLowerCase()
  if (!validCliEffort(cleanEffort)) {
    throw new ProbeFailure('配置异常', `抽检推理强度无效：${effort}`)
  }
  if (usedCompat && !caps.ephemeral) {
    throw new ProbeFailure(
      '参数不兼容',
      '当前环境无法建立符号链接隔离目录，且本机 Codex CLI 不支持 --ephemeral；为避免向 Codex/Orca 运行目录写入测试会话已中止抽检，请升级 Codex CLI 或开启 Windows 开发者模式。',
    )
  }

  const native = Boolean(caps.nativeFlags)
  const args = [
    'exec',
    '--strict-config',
    '--ignore-user-config',
    '-c',
    'project_doc_max_bytes=0',
    '--json',
    '--skip-git-repo-check',
    '--sandbox',
    'read-only',
    '--model',
    cleanModel,
    ...(native ? ['--web-search', 'disabled'] : ['-c', 'web_search="disabled"']),
  ]
  if ((cleanCliHistory || usedCompat) && caps.ephemeral) args.push('--ephemeral')
  if (caps.noReadMemories) args.push('--no-read-memories')
  if (cleanEffort) {
    args.push(...(native ? ['--effort', cleanEffort] : ['-c', `model_reasoning_effort=${JSON.stringify(cleanEffort)}`]))
  }
  args.push('--no-subagents', '-c', 'features.shell_tool=false', '-c', 'features.plugins=false')

  const extraEnv = { CODEX_HOME: homeDir, TEMP: tempRoot, TMP: tempRoot }
  if (config.provider && config.provider !== 'openai' && config.providerConfig) {
    const providerId = String(config.provider).trim()
    if (!validCliProvider(providerId)) {
      throw new ProbeFailure('配置异常', `Codex config.toml 中的 model_provider 包含非法字符：${providerId}`)
    }
    const p = { ...config.providerConfig }
    const wireApi = String(p.wire_api || 'responses').trim()
    if (!validCliProvider(wireApi)) {
      throw new ProbeFailure('配置异常', `Codex provider 的 wire_api 无效：${wireApi}`)
    }
    const fields = []
    if (p.name) {
      const pName = String(p.name).trim()
      if (!validCliProvider(pName)) {
        throw new ProbeFailure('配置异常', `Codex provider 名称包含非法字符：${pName}`)
      }
      fields.push(`name=${JSON.stringify(pName)}`)
    }
    fields.push(`wire_api=${JSON.stringify(wireApi)}`)
    if (typeof p.requires_openai_auth === 'boolean') fields.push(`requires_openai_auth=${p.requires_openai_auth}`)
    if (p.base_url) {
      const pBaseUrl = String(p.base_url).trim()
      if (!validApiBaseUrl(pBaseUrl)) {
        throw new ProbeFailure('配置异常', `Codex provider 的 base_url 格式无效：${pBaseUrl}`)
      }
      fields.push(`base_url=${JSON.stringify(pBaseUrl)}`)
    }
    if (p.env_key && process.env[p.env_key]) {
      fields.push(`env_key="ORCA_FP_PROVIDER_KEY"`)
      extraEnv.ORCA_FP_PROVIDER_KEY = process.env[p.env_key]
    }
    args.push('-c', `model_provider=${JSON.stringify(providerId)}`, '-c', `model_providers.${providerId}={${fields.join(',')}}`)
  }
  args.push('-')
  return { args, extraEnv }
}

async function runCodexOne({ executable, codexHome, config, model, effort, cleanCliHistory, challenge, proxy, signal, tempRoot, onProgress }) {
  const { homeDir, usedCompat } = await createIsolatedCodexHome(codexHome, tempRoot)
  const caps = await getCodexCapabilities(executable)
  const { args, extraEnv } = buildCodexArgs({
    config,
    model,
    effort,
    cleanCliHistory,
    usedCompat,
    caps,
    homeDir,
    tempRoot,
  })

  const env = cleanEnv(proxy, extraEnv)
  const startedAt = Date.now()
  let finalText = ''
  let turnCompleted = false
  let promptRejected = false
  let errorCode = ''
  const errors = []

  const res = await spawnCollected(executable, args, {
    cwd: tempRoot,
    env,
    stdinText: challenge.prompt,
    timeoutMs: REQUEST_TIMEOUT_MS,
    signal,
    onLine: (line) => {
      let ev
      try {
        ev = JSON.parse(line)
      } catch {
        return
      }
      if (!ev || typeof ev !== 'object') return
      if (ev.type === 'turn.completed') {
        turnCompleted = true
      } else if (ev.type === 'turn.failed' || ev.type === 'error') {
        const errObj = ev.error && typeof ev.error === 'object' ? ev.error : {}
        const code = errObj.code || errObj.codex_error_info || ev.code || ev.codex_error_info || ''
        if (code === 'model_not_found') errorCode = 'model_not_found'
        if (code === 'invalid_prompt') promptRejected = true
        const msg = errObj.message || ev.message || ''
        if (msg && !/^Reconnecting(?:\.{3}|…)?\s+\d+\/\d+/i.test(msg)) {
          errors.push(msg)
        }
      } else if (ev.type === 'item.completed') {
        const item = ev.item || {}
        if (item.type === 'agent_message' && typeof item.text === 'string') {
          finalText = item.text
          const nums = parseNumbers(finalText)
          onProgress?.({ state: 'streaming', count: nums.length })
        }
      }
    },
  })

  if (res.cancelled) {
    return { state: 'cancelled', expectedCount: challenge.expected_count, count: 0, text: '', rawText: '', scoredNumbers: [], usedCompat }
  }
  if (res.spawnError) {
    return { state: 'failed', expectedCount: challenge.expected_count, count: 0, error: res.spawnError, usedCompat }
  }
  if (res.timedOut) {
    return { state: 'failed', expectedCount: challenge.expected_count, count: 0, error: 'Timed out waiting for codex exec.', usedCompat }
  }

  const numbers = parseNumbers(finalText)
  const scoredNumbers = numbers.slice(0, challenge.expected_count)
  if (!turnCompleted && !finalText && errors.some((m) => /^invalid[ _]prompt\b/i.test(m))) {
    promptRejected = true
  }
  if (errorCode === 'model_not_found' || errors.some((m) => /model_not_found|model is not supported/i.test(m))) {
    return {
      state: 'failed',
      expectedCount: challenge.expected_count,
      count: 0,
      errorCode: 'model_not_found',
      error: 'model_not_found',
      usedCompat,
    }
  }
  if (res.code !== 0 || !finalText) {
    const msg = [...new Set(errors)].join(' ') || res.stderr.trim() || `codex exec exited with ${res.code}`
    return {
      state: 'failed',
      expectedCount: challenge.expected_count,
      count: numbers.length,
      rawText: finalText,
      promptRejected,
      error: msg,
      usedCompat,
    }
  }

  const minNeeded = Math.max(80, Math.ceil(challenge.expected_count * 0.55))
  if (numbers.length < minNeeded) {
    return {
      state: 'failed',
      expectedCount: challenge.expected_count,
      count: numbers.length,
      rawText: finalText,
      error: `too few valid numbers (${numbers.length}/${challenge.expected_count})`,
      usedCompat,
    }
  }

  return {
    state: numbers.length >= challenge.expected_count ? 'complete' : 'truncated',
    expectedCount: challenge.expected_count,
    count: scoredNumbers.length,
    text: scoredNumbers.join(' '),
    rawText: finalText,
    scoredNumbers,
    elapsedMs: Date.now() - startedAt,
    usedCompat,
    cleanedConversation: Boolean((caps.ephemeral && (cleanCliHistory || usedCompat)) || (cleanCliHistory && !usedCompat)),
  }
}

export function buildAgyArgs({ model, effort, prompt }) {
  const cleanModel = String(model || '').trim()
  if (cleanModel && !validCliModel(cleanModel)) {
    throw new ProbeFailure('配置异常', `Antigravity 目标模型 ID 包含非法字符：${cleanModel}`)
  }
  const cleanEffort = String(effort || '').trim().toLowerCase()
  if (!validCliEffort(cleanEffort)) {
    throw new ProbeFailure('配置异常', `抽检推理强度无效：${effort}`)
  }
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw new ProbeFailure('配置异常', '抽检提示词为空。')
  }
  // 使用 --sandbox 限制终端工具能力，--output-format json 以拿到精确的 conversation_id（用于测试后精准删除）和纯净的 response 字段；
  // 不传 --continue / --conversation，确保每组都是完全独立的新对话。
  const args = ['--sandbox', '--output-format', 'json', '--disable-slash-commands', '--print-timeout', '180s']
  if (cleanModel) args.push('--model', cleanModel)
  const embeddedEffort = extractModelEffort(cleanModel)
  if (cleanEffort && !embeddedEffort) args.push('--effort', cleanEffort)
  args.push(`--print=${prompt}`)
  return args
}

async function deleteAgyConversation(executable, conversationId, proxy) {
  if (!conversationId || !UUID_RE.test(conversationId)) return false
  try {
    const env = cleanEnv(proxy)
    await execCli(executable, ['conversations', 'clean', '-y', conversationId], {
      timeout: 10_000,
      env,
      windowsHide: true,
    })
    return true
  } catch {
    return false
  }
}

async function runAgyOne({ executable, model, effort, cleanCliHistory, challenge, proxy, signal, tempRoot }) {
  const args = buildAgyArgs({ model, effort, prompt: challenge.prompt })

  const env = cleanEnv(proxy, { TEMP: tempRoot, TMP: tempRoot })
  const startedAt = Date.now()
  const res = await spawnCollected(executable, args, {
    cwd: tempRoot,
    env,
    stdinText: '',
    timeoutMs: REQUEST_TIMEOUT_MS,
    signal,
    forbidCmdShell: true,
  })

  let conversationId = ''
  let finalText = ''
  let parsedStatus = ''
  const rawOut = res.stdout.trim()
  if (rawOut) {
    try {
      const parsed = JSON.parse(rawOut)
      if (typeof parsed?.conversation_id === 'string' && UUID_RE.test(parsed.conversation_id)) {
        conversationId = parsed.conversation_id
      }
      if (typeof parsed?.status === 'string') parsedStatus = parsed.status
      if (typeof parsed?.response === 'string') {
        finalText = parsed.response.trim()
      }
    } catch {
      // 若非 JSON（如极少数 CLI 报错文本），绝不把包含元数据的 JSON 片段送进 parseNumbers
      if (!rawOut.startsWith('{')) finalText = rawOut
    }
  }

  let cleanedConversation = false
  if (cleanCliHistory && conversationId) {
    cleanedConversation = await deleteAgyConversation(executable, conversationId, proxy)
  }

  if (res.cancelled) {
    return {
      state: 'cancelled',
      expectedCount: challenge.expected_count,
      count: 0,
      text: '',
      rawText: '',
      scoredNumbers: [],
      cleanedConversation,
    }
  }
  if (res.spawnError || res.timedOut) {
    return {
      state: 'failed',
      expectedCount: challenge.expected_count,
      count: 0,
      error: res.timedOut ? 'Timed out waiting for agy CLI.' : res.spawnError,
      cleanedConversation,
    }
  }

  if ((res.code !== 0 || (parsedStatus && parsedStatus !== 'SUCCESS')) && !finalText) {
    return {
      state: 'failed',
      expectedCount: challenge.expected_count,
      count: 0,
      error: res.stderr.trim() || `agy exited with ${res.code ?? parsedStatus}`,
      cleanedConversation,
    }
  }

  const numbers = parseNumbers(finalText)
  const scoredNumbers = numbers.slice(0, challenge.expected_count)
  const minNeeded = Math.max(80, Math.ceil(challenge.expected_count * 0.55))
  if (numbers.length < minNeeded) {
    return {
      state: 'failed',
      expectedCount: challenge.expected_count,
      count: numbers.length,
      rawText: finalText,
      error: `too few valid numbers (${numbers.length}/${challenge.expected_count})`,
      cleanedConversation,
    }
  }
  return {
    state: numbers.length >= challenge.expected_count ? 'complete' : 'truncated',
    expectedCount: challenge.expected_count,
    count: scoredNumbers.length,
    text: scoredNumbers.join(' '),
    rawText: finalText,
    scoredNumbers,
    elapsedMs: Date.now() - startedAt,
    cleanedConversation,
    note: 'agy CLI 包含内置系统指令',
  }
}

async function runApiOne({ apiBaseUrl, apiKind, apiKey, model, effort, proxy, challenge, signal }) {
  if (!validApiBaseUrl(apiBaseUrl)) {
    throw new ProbeFailure('配置异常', 'HTTP API 基址无效，请使用干净的 http:// 或 https:// 地址（不含凭据、查询参数或锚点）。')
  }
  applyProcessProxy(proxy)
  const startedAt = Date.now()
  const sample = await requestSample(
    {
      baseUrl: apiBaseUrl,
      apiKey,
      model,
      api: apiKind || 'responses',
      effort: effort || undefined,
      stream: true,
      timeout: REQUEST_TIMEOUT_MS / 1000,
    },
    challenge,
    { signal },
  )
  const rawText = sample.raw_text || sample.text || ''
  const numbers = parseNumbers(rawText)
  const scoredNumbers = numbers.slice(0, challenge.expected_count)
  if (sample.state === 'cancelled') {
    return { state: 'cancelled', expectedCount: challenge.expected_count, count: 0, text: '', rawText: '', scoredNumbers: [] }
  }
  if (sample.state === 'failed') {
    return {
      state: 'failed',
      expectedCount: challenge.expected_count,
      count: numbers.length,
      rawText,
      error: sample.error || 'API 请求失败',
    }
  }
  return {
    state: sample.state,
    expectedCount: challenge.expected_count,
    count: scoredNumbers.length,
    text: scoredNumbers.join(' '),
    rawText,
    scoredNumbers,
    responseModel: sample.response_model || null,
    elapsedMs: Date.now() - startedAt,
  }
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 顺序运行 3 组完全独立的新对话/请求（互不共享上下文，每组间隔 1.5–2.5 秒），
 * 并在被拒/失败时按规则补测一次。
 */
export async function runProbeBatch({
  backend,
  model,
  effort,
  cleanCliHistory = true,
  challenges,
  proxy,
  apiBaseUrl,
  apiKind,
  apiKey,
  allowLanguageRetry = false,
  retryFailedSamePrompt = false,
  generateReplacement,
  signal,
  onSample,
}) {
  let executable = null
  let codexHome = null
  let codexConfig = null
  let resolvedModel = String(model || '').trim()

  if (backend === 'codex') {
    executable = findCodexExecutable()
    if (!executable) {
      throw new ProbeFailure('配置异常', '未找到本机 Codex CLI，请先安装 Codex 或切换其他抽检通道。')
    }
    codexHome = resolveCodexHome()
    codexConfig = readCodexConfig(codexHome)
    if (!resolvedModel) resolvedModel = codexConfig.model
    if (!resolvedModel) {
      throw new ProbeFailure('配置异常', '未能从 Codex config.toml 自动识别模型，请在面板中填写目标模型 ID。')
    }
  } else if (backend === 'antigravity') {
    executable = findAgyExecutable()
    if (!executable) {
      throw new ProbeFailure('配置异常', '未找到本机 Antigravity CLI（agy），请先安装或切换抽检通道。')
    }
    if (!resolvedModel) {
      throw new ProbeFailure('配置异常', 'Antigravity 通道请先选择一个目标模型。')
    }
  } else if (backend === 'api') {
    if (!apiBaseUrl || !apiKey || !resolvedModel) {
      throw new ProbeFailure('配置异常', 'HTTP API 通道需要同时填写 Base URL、API Key 与目标模型 ID。')
    }
  } else {
    throw new ProbeFailure('配置异常', `不支持的抽检通道：${backend}`)
  }

  const batchRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-fp-'))
  const results = new Array(challenges.length)
  const replacementNotes = []
  let usedCompat = false
  let modelUnavailableError = null

  const runSingle = async (idx, ch) => {
    const slotRoot = path.join(batchRoot, `slot-${idx}-${Date.now()}`)
    await fsp.mkdir(slotRoot, { recursive: true })
    if (backend === 'codex') {
      return runCodexOne({
        executable,
        codexHome,
        config: codexConfig,
        model: resolvedModel,
        effort,
        cleanCliHistory,
        challenge: ch,
        proxy,
        signal,
        tempRoot: slotRoot,
        onProgress: (p) => onSample?.(idx, { ...p, expectedCount: ch.expected_count }),
      })
    }
    if (backend === 'antigravity') {
      return runAgyOne({ executable, model: resolvedModel, effort, cleanCliHistory, challenge: ch, proxy, signal, tempRoot: slotRoot })
    }
    return runApiOne({ apiBaseUrl, apiKind, apiKey, model: resolvedModel, effort, proxy, challenge: ch, signal })
  }

  const runSlot = async (ch, idx) => {
    if (signal?.aborted) {
      results[idx] = { state: 'cancelled', expectedCount: ch.expected_count, count: 0, text: '', rawText: '', scoredNumbers: [] }
      onSample?.(idx, results[idx])
      return
    }
    onSample?.(idx, { state: 'waiting', count: 0, expectedCount: ch.expected_count })
    let res = await runSingle(idx, ch)
    if (res.usedCompat) usedCompat = true

    if (res.errorCode === 'model_not_found') {
      modelUnavailableError = classifyCliError('model_not_found', resolvedModel)
    } else if (
      !signal?.aborted &&
      res.state === 'failed' &&
      allowLanguageRetry &&
      res.promptRejected &&
      typeof generateReplacement === 'function'
    ) {
      onSample?.(idx, { state: 'retrying', count: 0, expectedCount: ch.expected_count, note: '被拒换题重试' })
      const replacement = generateReplacement(challenges.map((c) => c.expected_count))
      const retryRes = await runSingle(idx, replacement)
      const outcome = ['complete', 'truncated'].includes(retryRes.state) ? '成功' : retryRes.promptRejected ? '再次被拒' : '失败'
      replacementNotes.push(`第${idx + 1}组 拒绝后换题 ${outcome}`)
      res = { ...retryRes, replaced: true }
    } else if (
      !signal?.aborted &&
      res.state === 'failed' &&
      retryFailedSamePrompt &&
      !/401|403|429|unauthorized|forbidden|quota|limit|model_not_found/i.test(res.error || '')
    ) {
      onSample?.(idx, { state: 'retrying', count: 0, expectedCount: ch.expected_count, note: '原题重试 1/1' })
      const retryRes = await runSingle(idx, ch)
      const outcome = ['complete', 'truncated'].includes(retryRes.state) ? '成功' : '失败'
      replacementNotes.push(`第${idx + 1}组 原题重试 ${outcome}`)
      res = { ...retryRes, retried: true }
    }

    results[idx] = res
    onSample?.(idx, res)
  }

  try {
    // 严格顺序逐组执行：每组独立新目录、新进程、新对话，不并发、不复用会话上下文
    for (let idx = 0; idx < challenges.length; idx++) {
      if (signal?.aborted || modelUnavailableError) break
      if (idx > 0) {
        const gapMs = 1500 + Math.floor(Math.random() * 1000)
        onSample?.(idx, { state: 'queued', count: 0, expectedCount: challenges[idx].expected_count, note: '等待新建独立对话…' })
        await sleepAbortable(gapMs, signal)
      }
      if (signal?.aborted || modelUnavailableError) break
      await runSlot(challenges[idx], idx)
    }
  } finally {
    await fsp.rm(batchRoot, { recursive: true, force: true }).catch(() => {})
  }

  if (modelUnavailableError) {
    throw modelUnavailableError
  }

  const allErrors = results.filter((r) => r?.error).map((r) => r.error)
  const validCount = results.filter((r) => r && ['complete', 'truncated'].includes(r.state)).length
  if (validCount === 0 && !signal?.aborted) {
    throw classifyCliError(allErrors.join(' ; '), resolvedModel)
  }

  const cleanedCount = results.filter((r) => r?.cleanedConversation).length
  return {
    resolvedModel,
    samples: results,
    usedCompat,
    cleanedCount,
    replacementNote: replacementNotes.join('，'),
  }
}

/**
 * 读取 Codex 本地 models_cache.json 与 config.toml，仅返回属于 Codex 通道的真实模型。
 */
export function readCodexModels(codexHome, codexCfg = null) {
  const cfg = codexCfg || readCodexConfig(codexHome)
  const cachePath = path.join(codexHome, 'models_cache.json')
  const items = []
  const seen = new Set()
  let fetchedAt = ''

  if (fileExists(cachePath)) {
    try {
      const data = JSON.parse(fs.readFileSync(cachePath, 'utf8'))
      fetchedAt = String(data.fetched_at || '')
      const rawModels = Array.isArray(data.models) ? data.models : []
      rawModels
        .filter((m) => m && typeof m.slug === 'string' && m.visibility !== 'hide')
        .sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999))
        .forEach((m) => {
          const id = m.slug.trim()
          if (!id || seen.has(id)) return
          seen.add(id)
          const efforts = Array.isArray(m.supported_reasoning_levels)
            ? m.supported_reasoning_levels
                .map((x) => String(x?.effort || '').toLowerCase())
                .filter((e) => VALID_CODEX_EFFORTS.has(e))
            : []
          items.push({
            id,
            label: m.display_name ? `${m.display_name} (${id})` : id,
            efforts,
          })
        })
    } catch {}
  }

  if (cfg.model && !seen.has(cfg.model)) {
    items.unshift({ id: cfg.model, label: `${cfg.model}（当前默认）`, efforts: [] })
  }

  return {
    models: items,
    source: fileExists(cachePath) ? 'models_cache.json' : 'config.toml',
    syncedAt: Date.now(),
    fetchedAt,
    error: items.length ? '' : '未在本地 Codex 缓存中发现模型，请先打开 Codex 或手动输入模型 ID。',
  }
}

/**
 * 实时调用 `agy models` 同步 Antigravity 通道可用模型列表。
 */
export async function fetchAgyModels(proxy = '') {
  const agyExe = findAgyExecutable()
  if (!agyExe) {
    return { models: [], source: 'agy', syncedAt: Date.now(), error: '未检测到本机 agy CLI。' }
  }
  try {
    const env = cleanEnv(proxy)
    const { stdout } = await execCli(agyExe, ['models'], {
      timeout: 15000,
      env,
      windowsHide: true,
    })
    const models = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('Fetching'))
      .map((l) => {
        const [id, ...labelParts] = l.split(/\t+/)
        const cleanId = (id || '').trim()
        const label = labelParts.join(' ').trim()
        return cleanId ? { id: cleanId, label: label ? `${label} (${cleanId})` : cleanId } : null
      })
      .filter(Boolean)
    return {
      models,
      source: 'agy models',
      syncedAt: Date.now(),
      error: models.length ? '' : 'agy models 未返回任何模型，请确认 Antigravity 已登录。',
    }
  } catch (err) {
    return {
      models: [],
      source: 'agy models',
      syncedAt: Date.now(),
      error: `同步 agy 模型失败：${err?.message || '超时或未登录'}`,
    }
  }
}

/**
 * 实时请求自定义 HTTP API 的 `/models` 接口，仅返回该端点支持的模型。
 */
export async function fetchApiModels({ apiBaseUrl, apiKey, proxy = '' }) {
  const base = String(apiBaseUrl || '').trim().replace(/\/+$/, '')
  if (!base) {
    return { models: [], source: 'api', syncedAt: Date.now(), error: '请先在「通道与设置」填写 HTTP API 基址。' }
  }
  if (!validApiBaseUrl(base)) {
    return {
      models: [],
      source: 'api',
      syncedAt: Date.now(),
      error: 'HTTP API 基址无效，仅支持干净的 http:// 或 https:// 地址（不含凭据、查询参数或锚点）。',
    }
  }
  if (!apiKey) {
    return { models: [], source: 'api', syncedAt: Date.now(), error: '请先在「通道与设置」保存 API Key。' }
  }
  if (proxy && !validProxyUrl(proxy)) {
    return { models: [], source: 'api', syncedAt: Date.now(), error: '抽检 HTTP 代理格式无效。' }
  }
  applyProcessProxy(proxy)
  const url = base.endsWith('/models') ? base : `${base}/models`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 12000)
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        Accept: 'application/json',
      },
      signal: controller.signal,
    })
    if (!res.ok) {
      return { models: [], source: url, syncedAt: Date.now(), error: `接口返回 HTTP ${res.status}，可手动输入模型 ID。` }
    }
    const json = await res.json()
    const rawList = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : []
    const seen = new Set()
    const models = []
    for (const item of rawList) {
      const id = String(item?.id || item?.name || '').trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      const label = item?.display_name && item.display_name !== id ? `${item.display_name} (${id})` : id
      models.push({ id, label })
    }
    models.sort((a, b) => a.id.localeCompare(b.id))
    return {
      models,
      source: url,
      syncedAt: Date.now(),
      error: models.length ? '' : '接口未返回模型列表，可手动输入模型 ID。',
    }
  } catch (err) {
    const isRedirect = /redirect/i.test(String(err?.message || '')) || /redirect/i.test(String(err?.cause?.message || ''))
    return {
      models: [],
      source: url,
      syncedAt: Date.now(),
      error: isRedirect
        ? 'API 接口返回重定向，出于安全考虑已拒绝转发 API Key，请核对最终直连基址。'
        : `同步 API 模型列表失败：${err?.message || '网络异常'}`,
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 探测本机可用的 CLI、Codex 默认配置与可用模型列表。
 */
export async function detectLocalEnvironment(proxy = '') {
  const codexExe = findCodexExecutable()
  const agyExe = findAgyExecutable()
  const codexHome = resolveCodexHome()
  const codexCfg = readCodexConfig(codexHome)
  const hasCodexAuth = fileExists(path.join(codexHome, 'auth.json'))
  const codexModels = readCodexModels(codexHome, codexCfg)
  const agyModels = agyExe ? await fetchAgyModels(proxy) : { models: [], source: 'agy', syncedAt: Date.now(), error: '未检测到 agy CLI' }

  return {
    codex: {
      available: Boolean(codexExe),
      path: codexExe,
      home: codexHome,
      hasAuth: hasCodexAuth,
      defaultModel: codexCfg.model,
      defaultEffort: codexCfg.reasoningEffort,
      provider: codexCfg.provider,
      models: codexModels.models,
      modelsMeta: codexModels,
    },
    antigravity: {
      available: Boolean(agyExe),
      path: agyExe,
      models: agyModels.models,
      modelsMeta: agyModels,
    },
  }
}
