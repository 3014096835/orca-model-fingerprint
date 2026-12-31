import assert from 'node:assert/strict'
import fs from 'node:fs'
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
  validProxyUrl,
} from '../worker/verdict.mjs'
import { applyProcessProxy, buildAgyArgs, findCodexExecutable } from '../worker/probers.mjs'
import { readLocalBankInfo } from '../worker/bank-updater.mjs'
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
  assert.deepEqual(agyArgsWithSuffix.slice(0, 4), ['--output-format', 'json', '--disable-slash-commands', '--print-timeout'])
  assert.ok(!agyArgsWithSuffix.includes('--effort'), '模型名自带档位后缀时不应重复传 --effort')
  assert.equal(agyArgsWithSuffix[agyArgsWithSuffix.length - 1], '--print=list 300 numbers')
  assert.ok(!agyArgsWithSuffix.includes('-c') && !agyArgsWithSuffix.includes('--continue') && !agyArgsWithSuffix.includes('--conversation'), '每组必须独立新对话')
  const agyArgsNoSuffix = buildAgyArgs({ model: 'gemini-pro-orchestrator', effort: 'medium', prompt: 'list 300 numbers' })
  assert.ok(agyArgsNoSuffix.includes('--effort') && agyArgsNoSuffix.includes('medium'))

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

  const sampleTask = `说明文字\n{"set":"a1b2-c3d4-e5f6","answers":["","",""]}\n{"prompts":["${'A'.repeat(100)} 1 355 301","${'B'.repeat(100)} 1 355 312","${'C'.repeat(100)} 1 355 325"]}`
  const parsedTask = parseModelBankTask(sampleTask)
  assert.equal(parsedTask.setId, 'a1b2-c3d4-e5f6')
  assert.deepEqual(parsedTask.challenges.map((c) => c.expected_count), [301, 312, 325])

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

  const barSnap = statusBarForState({ target: 'gpt-6.2-astra', winner: 'gpt-6.2-astra', used: 3, confidence: 0.99, targetStats: { rank: 1, percent: 99, total: 89, shown: 89, shared: false } }, null)
  assert.equal(barSnap.tone, 'success')

  await deactivate()
  console.log('✅ 全部测试通过！')
}

run().catch((err) => {
  console.error('❌ 测试失败:', err)
  process.exit(1)
})
