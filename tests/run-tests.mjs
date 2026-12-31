import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  buildBankReply,
  canonicalModelKey,
  evaluateProbe,
  extractModelEffort,
  modelsMatch,
  parseModelBankTask,
  parsePastedSamples,
  statusBarForState,
  targetStats,
  validApiBaseUrl,
  validCliEffort,
  validCliModel,
  validCliProvider,
  validProxyUrl,
} from '../worker/verdict.mjs'
import {
  applyProcessProxy,
  assertSafeForCmdShell,
  buildAgyArgs,
  buildCodexArgs,
  fetchApiModels,
  findCodexExecutable,
  resolveWindowsCmdTarget,
} from '../worker/probers.mjs'
import { readLocalBankInfo, verifyStagedBankSha256 } from '../worker/bank-updater.mjs'
import { parseModelBankRanking, detectBrowser } from '../worker/modelbank.mjs'
import activate, { deactivate } from '../worker/main.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function run() {
  console.log('1. 校验 orca-plugin.json 规范与文件完整性...')
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'orca-plugin.json'), 'utf8'))
  assert.equal(manifest.manifestVersion, 2)
  assert.equal(manifest.execution, 'trusted-worker')
  assert.equal(manifest.pluginApi, 1)
  assert.match(manifest.id, /^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  assert.ok(!manifest.id.startsWith('orca-'), 'id 不能以 orca- 开头')
  assert.equal(manifest.publisher, undefined, '不应声明已废弃的 publisher')
  assert.ok(fs.existsSync(path.join(ROOT, manifest.main)), 'worker main 必须存在')
  for (const p of manifest.contributes.panels) {
    assert.ok(fs.existsSync(path.join(ROOT, p.entry)), `panel entry ${p.entry} 必须存在`)
  }
  assert.ok(!fs.existsSync(path.join(ROOT, 'node_modules')), '插件目录不应包含 node_modules')

  console.log('2. 测试模型名归一化、自带档位识别、原生 codex.exe 与代理清理...')
  assert.equal(extractModelEffort('gemini-4-neon-medium'), 'medium')
  assert.equal(extractModelEffort('claude-opus-5-5-high'), 'high')
  assert.equal(extractModelEffort('gemini-pro-orchestrator'), '')
  assert.equal(canonicalModelKey('gemini-4-neon-medium'), 'gemini-4-neon')
  assert.equal(canonicalModelKey('claude-sonnet-5-5-high'), 'claude-sonnet-5.5')
  assert.ok(modelsMatch('gemini-4-neon-xhigh', 'gemini-4-neon'))
  assert.ok(modelsMatch('claude-opus-5-5-low', 'claude-opus-5.5'))
  assert.ok(modelsMatch('gpt-6.1-sol', 'gpt-6-astra/6.1-sol'))
  const codexExe = findCodexExecutable()
  if (codexExe && process.platform === 'win32') {
    assert.ok(codexExe.toLowerCase().endsWith('.exe'), `应优先定位原生 codex.exe 而非 cmd，实际: ${codexExe}`)
  }
  const agyArgsWithSuffix = buildAgyArgs({ model: 'gemini-4-neon-high', effort: 'medium', prompt: 'list 300 numbers' })
  assert.deepEqual(agyArgsWithSuffix.slice(0, 5), ['--sandbox', '--output-format', 'json', '--disable-slash-commands', '--print-timeout'])
  assert.ok(!agyArgsWithSuffix.includes('--effort'), '模型名自带档位后缀时不应重复传 --effort')
  assert.equal(agyArgsWithSuffix[agyArgsWithSuffix.length - 1], '--print=list 300 numbers')
  assert.ok(!agyArgsWithSuffix.includes('-c') && !agyArgsWithSuffix.includes('--continue') && !agyArgsWithSuffix.includes('--conversation'), '每组必须独立新对话')
  const agyArgsNoSuffix = buildAgyArgs({ model: 'gemini-pro-orchestrator', effort: 'medium', prompt: 'list 300 numbers' })
  assert.ok(agyArgsNoSuffix.includes('--sandbox'), 'agy 抽测必须启用 --sandbox')
  assert.ok(agyArgsNoSuffix.includes('--effort') && agyArgsNoSuffix.includes('medium'))

  // CLI 参数白名单、cmd.exe 防注入、usedCompat 与 API URL 安全校验测试
  assert.equal(validCliModel('gpt-6.3-astra'), true)
  assert.equal(validCliModel('openai/gpt-5:thinking'), true)
  assert.equal(validCliModel('-bad-flag'), false)
  assert.equal(validCliModel('gpt-5&calc'), false)
  assert.equal(validCliModel('gpt-5%PATH%'), false)
  assert.equal(validCliEffort(''), true)
  assert.equal(validCliEffort('xhigh'), true)
  assert.equal(validCliEffort('high&calc'), false)
  assert.equal(validCliProvider('custom_proxy-1.0'), true)
  assert.equal(validCliProvider('bad&provider'), false)
  assert.equal(validCliProvider('-bad'), false)
  assert.throws(() => buildAgyArgs({ model: 'gpt-5&calc', effort: 'medium', prompt: 'list 300 numbers' }), /非法字符/)
  assert.throws(() => buildAgyArgs({ model: 'gemini-4-neon', effort: 'high&calc', prompt: 'list 300 numbers' }), /推理强度无效/)

  assert.doesNotThrow(() => assertSafeForCmdShell('C:\\tools\\codex.cmd', ['exec', '--model', 'gpt-6.3-astra']))
  for (const dangerous of ['a&calc', '%COMSPEC%', 'a^b', '(calc)', '"quote"', 'line1\nline2', 'line1\rline2', '!var!']) {
    assert.throws(() => assertSafeForCmdShell('C:\\tools\\agy.cmd', [dangerous]), /cmd\.exe 元字符/)
  }

  const tmpShimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-fp-shim-'))
  try {
    const fakeEntry = path.join(tmpShimDir, 'cli.mjs')
    const fakeCmd = path.join(tmpShimDir, 'tool.cmd')
    const opaqueCmd = path.join(tmpShimDir, 'opaque.cmd')
    fs.writeFileSync(fakeEntry, 'console.log("ok")\n')
    fs.writeFileSync(fakeCmd, '@ECHO off\r\n"%_prog%" "%dp0%\\cli.mjs" %*\r\n')
    fs.writeFileSync(opaqueCmd, '@ECHO off\r\necho hello\r\n')
    const resolvedJs = resolveWindowsCmdTarget(fakeCmd, { platform: 'win32' })
    assert.equal(resolvedJs.isCmd, false)
    assert.equal(resolvedJs.command, process.execPath)
    assert.deepEqual(resolvedJs.prefixArgs, [fakeEntry])
    const resolvedOpaque = resolveWindowsCmdTarget(opaqueCmd, { platform: 'win32' })
    assert.equal(resolvedOpaque.isCmd, true)
  } finally {
    fs.rmSync(tmpShimDir, { recursive: true, force: true })
  }

  // Codex usedCompat 强保护测试
  assert.throws(
    () => buildCodexArgs({ model: 'gpt-6.3-astra', effort: 'medium', cleanCliHistory: true, usedCompat: true, caps: { ephemeral: false } }),
    /不支持 --ephemeral/,
  )
  const compatCodex = buildCodexArgs({
    model: 'gpt-6.3-astra',
    effort: 'medium',
    cleanCliHistory: false,
    usedCompat: true,
    caps: { ephemeral: true, nativeFlags: true },
  })
  assert.ok(compatCodex.args.includes('--ephemeral'), 'usedCompat 模式下必须强制传入 --ephemeral')
  assert.throws(
    () => buildCodexArgs({
      model: 'gpt-6.3-astra',
      config: { provider: 'bad&prov', providerConfig: { name: 'bad&prov', wire_api: 'responses' } },
      caps: { ephemeral: true },
    }),
    /非法字符/,
  )
  assert.throws(
    () => buildCodexArgs({
      model: 'gpt-6.3-astra',
      config: { provider: 'custom', providerConfig: { name: 'custom', wire_api: 'responses', base_url: 'https://user:pass@evil.example/v1' } },
      caps: { ephemeral: true },
    }),
    /base_url 格式无效/,
  )

  // HTTP API Base URL 校验与禁止重定向转发 x-api-key 测试
  assert.equal(validApiBaseUrl('https://api.openai.com/v1'), true)
  assert.equal(validApiBaseUrl('http://127.0.0.1:8080/v1'), true)
  assert.equal(validApiBaseUrl('https://user:pass@api.openai.com/v1'), false)
  assert.equal(validApiBaseUrl('https://api.openai.com/v1?foo=bar'), false)
  assert.equal(validApiBaseUrl('https://api.openai.com/v1#frag'), false)
  assert.equal(validApiBaseUrl('file:///etc/passwd'), false)

  let redirectedHit = false
  const targetServer = http.createServer((req, res) => {
    redirectedHit = true
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'leaked' }] }))
  })
  const redirectServer = http.createServer((req, res) => {
    const addr = targetServer.address()
    res.writeHead(302, { Location: `http://127.0.0.1:${addr.port}/models` })
    res.end()
  })
  await new Promise((resolve) => targetServer.listen(0, '127.0.0.1', resolve))
  await new Promise((resolve) => redirectServer.listen(0, '127.0.0.1', resolve))
  try {
    const rAddr = redirectServer.address()
    const apiRes = await fetchApiModels({ apiBaseUrl: `http://127.0.0.1:${rAddr.port}/v1`, apiKey: 'sk-secret-test' })
    assert.equal(apiRes.models.length, 0)
    assert.match(apiRes.error, /重定向/)
    assert.equal(redirectedHit, false, '绝不能在重定向时把 API Key 转发到目标服务')
  } finally {
    await new Promise((resolve) => redirectServer.close(resolve))
    await new Promise((resolve) => targetServer.close(resolve))
  }

  // Dubias staging 文件 SHA-256 完整性校验测试
  const tmpBankDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-fp-bank-'))
  try {
    const payload = Buffer.from('mock-shared-detector-binary-content')
    const validSha = createHash('sha256').update(payload).digest('hex')
    const bundleBytes = Buffer.from(JSON.stringify({
      built_at: '2026-12-31T00:00:00Z',
      models: ['m1'],
      files: { 'shared_detector.bin': { sha256: validSha } },
    }))
    const lenBuf = Buffer.alloc(4)
    lenBuf.writeUInt32LE(bundleBytes.length, 0)
    const goodBin = path.join(tmpBankDir, 'good.bin')
    const badBin = path.join(tmpBankDir, 'bad.bin')
    fs.writeFileSync(goodBin, Buffer.concat([lenBuf, bundleBytes, payload]))
    const tampered = Buffer.from(payload)
    tampered[0] ^= 0xff
    fs.writeFileSync(badBin, Buffer.concat([lenBuf, bundleBytes, tampered]))
    const okVerify = await verifyStagedBankSha256(goodBin, validSha)
    assert.equal(okVerify.sha256, validSha)
    await assert.rejects(() => verifyStagedBankSha256(badBin, validSha), /完整性校验失败/)
    await assert.rejects(() => verifyStagedBankSha256(goodBin, '0'.repeat(64)), /不一致/)
  } finally {
    fs.rmSync(tmpBankDir, { recursive: true, force: true })
  }

  const origHttpsProxy = process.env.HTTPS_PROXY
  applyProcessProxy('http://127.0.0.1:19999')
  assert.equal(process.env.HTTPS_PROXY, 'http://127.0.0.1:19999')
  applyProcessProxy('')
  assert.equal(process.env.HTTPS_PROXY, origHttpsProxy)
  const sharedStat = targetStats('gpt-6.1-sol', [['gpt-6-astra/6.1-sol', 98.2], ['gpt-6.2-sol', 1.8]], 89)
  assert.equal(sharedStat.rank, 1)
  assert.equal(sharedStat.shared, true)

  console.log('3. 测试 5 级判定灯状态机（深绿/浅绿/黄/淡红/大红/可重试）...')
  // 深绿 · 一致 (>95%)
  const evDeepGreen = evaluateProbe({
    target: 'gpt-6.2-astra',
    winner: 'gpt-6.2-astra',
    used: 3,
    confidence: 0.985,
    runnerUp: 0.01,
    targetStats: { rank: 1, percent: 98.5, total: 89, shown: 89, shared: false },
  })
  assert.equal(evDeepGreen.lamp, 'match')
  assert.equal(evDeepGreen.verdict, '一致 · 相当可信')

  // 浅绿 · 一致 (lead >= 50pp)
  const evLightGreen = evaluateProbe({
    target: 'gemini-4-neon-medium',
    winner: 'gemini-4-neon',
    used: 3,
    confidence: 0.78,
    runnerUp: 0.21,
    targetStats: { rank: 1, percent: 78, total: 89, shown: 89, shared: false },
  })
  assert.equal(evLightGreen.lamp, 'likely_match')
  assert.equal(evLightGreen.verdict, '一致 · 较为可信')

  // 淡红 · 疑似不一致（首测即使 99% 指向别的模型，也绝不直接判大红）
  const evLightRed = evaluateProbe({
    target: 'gpt-6.2-astra',
    winner: 'gpt-6-sol',
    used: 3,
    confidence: 0.992,
    runnerUp: 0.005,
    targetStats: { rank: 4, percent: 0.2, total: 89, shown: 89, shared: false },
  })
  assert.equal(evLightRed.lamp, 'likely_mismatch')
  assert.equal(evLightRed.verdict, '疑似不一致')

  // 大红 · 不一致（复核确认双库收录目标 + 首测为 mismatch + ModelBank > 95%）
  const evDeepRed = evaluateProbe({
    reason: '复核',
    initialSignal: 'mismatch',
    target: 'gpt-6.2-astra',
    winner: 'gpt-6-sol',
    used: 3,
    confidence: 0.97,
    runnerUp: 0.02,
    targetStats: { rank: 3, percent: 0.4, total: 89, shown: 89, shared: false },
    bankScore: {
      model: 'gpt-6-sol',
      percent: 98.4,
      uncertain: false,
      targetStats: { rank: 3, percent: 0.5, total: 90, shown: 20, shared: false },
    },
  })
  assert.equal(evDeepRed.lamp, 'mismatch')
  assert.equal(evDeepRed.verdict, '不一致 · 相当可信')

  // 深绿 · 手动对已一致记录发起 ModelBank 复核，双库均 >95% 指向目标
  const evManualRecheckMatch = evaluateProbe({
    reason: '复核',
    initialSignal: 'match',
    target: 'gpt-6.3-astra',
    winner: 'gpt-6.3-astra',
    used: 3,
    confidence: 0.9982,
    runnerUp: 0.001,
    targetStats: { rank: 1, percent: 99.82, total: 90, shown: 90, shared: false },
    bankScore: {
      model: 'gpt-6.3-astra',
      percent: 99.6,
      uncertain: false,
      targetStats: { rank: 1, percent: 99.6, total: 90, shown: 5, shared: false },
    },
  })
  assert.equal(evManualRecheckMatch.lamp, 'match')
  assert.equal(evManualRecheckMatch.verdict, '一致 · 相当可信')

  // 黄 · 双库冲突
  const evConflict = evaluateProbe({
    reason: '复核',
    initialSignal: 'uncertain',
    target: 'gpt-6.2-astra',
    winner: 'gpt-6-sol',
    used: 3,
    confidence: 0.96,
    runnerUp: 0.02,
    targetStats: { rank: 2, percent: 2, total: 89, shown: 89, shared: false },
    bankScore: {
      model: 'gpt-6.2-astra',
      percent: 97,
      uncertain: false,
      targetStats: { rank: 1, percent: 97, total: 90, shown: 20, shared: false },
    },
  })
  assert.equal(evConflict.lamp, 'uncertain')
  assert.equal(evConflict.conflict, '双库冲突')

  // 黄 · 可重试
  const evRetry = evaluateProbe({ target: 'gpt-6.2-astra', winner: '', status: '超时' })
  assert.equal(evRetry.lamp, 'retry')

  console.log('4. 测试手动样本校验、ModelBank 题组解析与排名解析...')
  const nums = Array.from({ length: 300 }, (_, i) => ((i * 37) % 355) + 1).join(' ')
  const pasted = parsePastedSamples([nums, '', nums])
  assert.equal(pasted.length, 2)
  assert.equal(pasted[0].expected_count, 300)
  assert.throws(() => parsePastedSamples(['hello world 1 2 3']), /只粘贴数字序列/)

  const sampleTask = `说明文字\n{"set":"a1b2-c3d4-e5f6","answers":["","",""]}\n{"prompts":["${'A'.repeat(100)} (양 끝 포함) 1 355 301","${'B'.repeat(100)} 1 355 312","${'C'.repeat(100)} 1 355 325"]}`
  const parsedTask = parseModelBankTask(sampleTask)
  assert.equal(parsedTask.setId, 'a1b2-c3d4-e5f6')
  assert.deepEqual(parsedTask.challenges.map((c) => c.expected_count), [301, 312, 325])
  for (const ch of ['&', '%', '^', '\\"', '\\r', '\\n', '!']) {
    const injectedTask = `{"set":"a1b2-c3d4-e5f6","answers":["","",""]}\n{"prompts":["${'A'.repeat(100)} ${ch} 1 355 301","${'B'.repeat(100)} 1 355 312","${'C'.repeat(100)} 1 355 325"]}`
    assert.throws(() => parseModelBankTask(injectedTask), /不支持的字符/)
  }

  const bankReply = buildBankReply('a1b2-c3d4-e5f6', [
    { state: 'complete', rawText: nums, expectedCount: 300, scoredNumbers: nums.split(' ').map(Number) },
    { state: 'complete', rawText: nums, expectedCount: 300, scoredNumbers: nums.split(' ').map(Number) },
    { state: 'complete', rawText: nums, expectedCount: 300, scoredNumbers: nums.split(' ').map(Number) },
  ])
  assert.ok(bankReply && bankReply.answers.length === 3)

  const parsedRank = parseModelBankRanking(
    `最像的模型\ngpt-6.2-astra  OpenAI  98.6% 置信度\n指纹库收录 92 个模型\n按库内匹配度排序\n1 gpt-6.2-astra OpenAI 98.6%\n2 gpt-6-sol OpenAI 1.1%`,
    'gpt-6.2-astra',
  )
  assert.equal(parsedRank.model, 'gpt-6.2-astra')
  assert.equal(parsedRank.percent, 98.6)
  assert.equal(parsedRank.targetStats.rank, 1)

  assert.equal(validProxyUrl('http://127.0.0.1:7897'), true)
  assert.equal(validProxyUrl('http://user:pass@127.0.0.1:7897'), false)
  assert.equal(validProxyUrl('https://127.0.0.1:7897'), false)

  console.log('5. 测试 Mock Orca 宿主完整激活 + 真实 lmfpd-sdk 离线计分...')
  const store = new Map()
  const secrets = new Map()
  const settings = { backend: 'codex', targetModel: '', effort: 'medium' }
  const handlers = new Map()
  const commands = new Map()
  const statusBarUpdates = []
  const posted = []

  const mockOrca = {
    api: { major: 1, minor: 11 },
    log: (msg) => console.log('   [worker.log]', msg),
    host: {
      has: () => true,
      call: async (method, params = {}) => {
        if (method === 'settings.get') return { settings: { ...settings } }
        if (method === 'settings.set') {
          settings[params.key] = params.value
          return { ok: true }
        }
        if (method === 'storage.get') return { value: store.get(params.key) ?? null }
        if (method === 'storage.set') {
          store.set(params.key, params.value)
          return { ok: true }
        }
        if (method === 'secrets.get') return { value: secrets.get(params.key) ?? null }
        if (method === 'secrets.set') {
          secrets.set(params.key, params.value)
          return { ok: true }
        }
        if (method === 'secrets.delete') {
          secrets.delete(params.key)
          return { ok: true }
        }
        if (method === 'workspace.readContext') return { workspaceId: 'ws-test', branch: 'main', displayName: 'demo', terminals: [] }
        if (method === 'agents.list') return { agents: [] }
        if (method === 'statusBar.update') {
          assert.ok(params.text.length <= 64)
          assert.ok(params.tooltip.length <= 256)
          statusBarUpdates.push(params)
          return { ok: true }
        }
        return { ok: true }
      },
    },
    commands: { register: (id, fn) => commands.set(id, fn) },
    panels: {
      handle: (name, fn) => handlers.set(name, fn),
      post: (event, data) => posted.push({ event, data }),
    },
    events: { on: () => ({ dispose() {} }) },
  }

  await activate(mockOrca)
  assert.ok(statusBarUpdates.length >= 1, '启动时应更新状态栏')
  assert.ok(handlers.has('state.get'))
  assert.ok(handlers.has('probe.scoreManual'))

  const snap = await handlers.get('state.get')()
  assert.ok(!manifest.contributes.settings.find((s) => s.key === 'backend').enum.includes('claude'), '不应包含 claude 通道')
  assert.ok(snap.channelModels.codex.models.length > 0, 'Codex 通道应同步出真实模型列表')
  assert.ok(snap.channelModels.codex.models.every((m) => !/^gemini-|^claude-/i.test(m.id)), 'Codex 模型列表不应混入非 Codex 模型')
  assert.ok(snap.channelModels.codex.models.every((m) => !(m.efforts || []).includes('persistent')), 'Codex 档位列表不应包含 persistent')
  const syncedAgy = await handlers.get('models.sync')({ backend: 'antigravity' })
  assert.ok(syncedAgy.models.length > 0, 'Antigravity 通道应实时同步出 agy models')
  console.log('   本机环境检测:', JSON.stringify({
    codex: snap.env.codex.available,
    codexAuth: snap.env.codex.hasAuth,
    codexModels: snap.channelModels.codex.models.length,
    agy: snap.env.antigravity.available,
    agyModels: syncedAgy.models.length,
    browser: detectBrowser().name || '无',
  }))

  const promptObj = await handlers.get('probe.generatePrompt')()
  assert.ok(promptObj.prompt.length > 50 && promptObj.expectedCount >= 290)

  // 用真实 lmfpd-sdk 加载参考库并对模拟数字测试离线计分（可能触发 not_model 或 scored，均说明离线引擎正常工作）
  console.log('   正在验证 lmfpd-sdk 参考库加载与本地分析...')
  try {
    const manualRes = await handlers.get('probe.scoreManual')({
      blocks: [nums, nums, nums],
      targetModel: 'gpt-6.2-astra',
    })
    console.log('   离线计分返回:', manualRes.winner, manualRes.eval?.verdict)
  } catch (err) {
    // 等差模运算序列极可能被真实检测器准确识别为“样本特征异常 (not_model)”，这也证明检测器真的在工作！
    console.log('   离线检测器准确拦截了人工合成等差序列:', err.status || err.message)
    assert.ok(err.status === '样本特征异常' || /参考库特征/.test(err.message), `非预期错误: ${err.message}`)
  }

  const bankInfo = await readLocalBankInfo()
  assert.ok(bankInfo && bankInfo.builtAt && bankInfo.modelsCount > 50, '应能快速读取本地 Dubias 缓存头部元数据')
  console.log('   本地 Dubias 缓存元数据:', JSON.stringify({ builtAt: bankInfo.builtAt, modelsCount: bankInfo.modelsCount }))

  const updateRes = await handlers.get('bank.update')()
  console.log('   Dubias 在线检查结果:', updateRes.message)
  assert.ok(typeof updateRes.message === 'string' && updateRes.message.length > 0)

  await assert.rejects(
    () => handlers.get('settings.save')({ patch: { apiBaseUrl: 'https://user:pass@api.example.com/v1?x=1' } }),
    /HTTP API 基址无效/,
  )
  await handlers.get('settings.save')({ patch: { dubiasUpdateIntervalHours: 0 } })
  assert.equal(settings.dubiasUpdateIntervalHours, 0)

  const barSnap = statusBarForState({ target: 'gpt-6.2-astra', winner: 'gpt-6.2-astra', used: 3, confidence: 0.99, targetStats: { rank: 1, percent: 99, total: 89, shown: 89, shared: false } }, null)
  assert.equal(barSnap.tone, 'success')

  await deactivate()
  console.log('✅ 全部测试通过！')
}

run().catch((err) => {
  console.error('❌ 测试失败:', err)
  process.exit(1)
})
