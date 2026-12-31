/**
 * Orca 模型指纹插件 Worker 主入口（trusted-worker）。
 * 负责：Dubias 本地离线计分、多通道并发抽检、ModelBank 双库复核、
 * 底部状态栏判定灯实时更新、历史持久化与可选自动抽检。
 */

import { generateChallenges, loadDetector, parseNumbers } from './vendor/lmfpd-sdk.mjs'
import {
  buildBankReply,
  DUBIAS_URL,
  evaluateProbe,
  extractModelEffort,
  MAX_HISTORY,
  MODEL_BANK_URL,
  parseModelBankTask,
  parsePastedSamples,
  PROBE_COUNT,
  statusBarForState,
  targetStats,
  validApiBaseUrl,
  validProxyUrl,
} from './verdict.mjs'
import {
  applyProcessProxy,
  detectLocalEnvironment,
  fetchAgyModels,
  fetchApiModels,
  ProbeFailure,
  readCodexConfig,
  readCodexModels,
  resolveCodexHome,
  runProbeBatch,
} from './probers.mjs'
import { detectBrowser, openModelBankSession } from './modelbank.mjs'
import { checkAndUpdateDubiasBank, readLocalBankInfo, resolveDubiasCachePath, verifyStagedBankSha256 } from './bank-updater.mjs'

const HISTORY_KEY = 'fingerprint.history.v1'
const AUTO_META_KEY = 'fingerprint.autoMeta.v1'
const API_KEY_SECRET = 'fingerprint.apiKey'

const DEFAULT_SETTINGS = {
  backend: 'codex',
  targetModel: '',
  effort: 'medium',
  apiBaseUrl: '',
  apiKind: 'responses',
  httpProxy: '',
  dubiasUpdateIntervalHours: 24,
  autoCleanCliHistory: true,
  autoProbeOnFirstDaily: false,
  autoProbeOnNewSession: false,
  autoProbeRandomPercent: 0,
  autoModelBankRecheck: false,
}

let activeAbort = null
let bankTimer = null

function localDateKey(now = new Date()) {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function summarizeRecord(rec) {
  const ev = evaluateProbe(rec)
  return { ...rec, eval: ev }
}

/**
 * 将 lmfpd-sdk 的 Analysis 结果转为插件统一结构。
 */
function buildDubiasSummary(analysis, samples, target, totalModels) {
  if (!analysis || analysis.decision === 'not_model') {
    throw new ProbeFailure('样本特征异常', '未出分。相邻数字的变化不符合参考库特征，无法生成排名。')
  }
  const rows = Array.isArray(analysis.results) ? analysis.results : []
  if (!rows.length) {
    throw new ProbeFailure('无有效排名', 'Dubias 未能生成有效候选排名。')
  }
  const used = analysis.used_outputs ?? samples.filter((s) => ['complete', 'truncated'].includes(s.state)).length
  const calibrated = used === PROBE_COUNT && analysis.decision === 'scored' && typeof analysis.probability === 'number'
  const ranked = rows.slice(0, 5).map((r) => ({
    model: r.model,
    probability: calibrated && typeof r.probability === 'number' ? r.probability : null,
  }))
  const winner = rows[0].model
  const confidence = calibrated && typeof rows[0].probability === 'number' ? rows[0].probability : null
  const runnerUp = calibrated && rows[1] && typeof rows[1].probability === 'number' ? rows[1].probability : null
  const candidates = rows.map((r) => [r.model, calibrated && typeof r.probability === 'number' ? r.probability * 100 : null])
  const stats = targetStats(target, candidates, totalModels)
  const slots = samples.map((s) => ({
    text: s.text || '',
    raw: s.rawText && s.rawText.trim() !== (s.text || '').trim() ? s.rawText.trim() : '',
    count: s.count || 0,
    expectedCount: s.expectedCount || 300,
    state: s.state || 'failed',
    issue: s.error || '',
  }))
  return {
    used,
    winner,
    confidence,
    runnerUp,
    ranked,
    targetStats: stats,
    covered: !target || Boolean(stats && stats.rank),
    bankModels: totalModels,
    samples: slots,
  }
}

export default async function activate(orca) {
  let detectorPromise = null
  let bankUpdating = false
  let detectorMeta = {
    loaded: false,
    updating: false,
    builtAt: '',
    modelsCount: null,
    checkedAt: 0,
    lastMessage: '',
    error: '',
  }
  let history = []
  let autoMeta = { lastDailyDate: '', seenSessions: [] }
  let activeRun = null
  let workspaceAgents = []
  let workspaceContext = null
  let envCache = null
  let apiModelsMeta = { models: [], source: 'api', syncedAt: 0, error: '' }

  async function readSettings() {
    if (!orca.host.has('settings.get')) return { ...DEFAULT_SETTINGS }
    try {
      const res = await orca.host.call('settings.get', {})
      const merged = { ...DEFAULT_SETTINGS, ...(res?.settings || {}) }
      if (!['codex', 'antigravity', 'api'].includes(merged.backend)) {
        merged.backend = 'codex'
      }
      return merged
    } catch {
      return { ...DEFAULT_SETTINGS }
    }
  }

  async function loadStorage() {
    if (!orca.host.has('storage.get')) return
    try {
      const h = await orca.host.call('storage.get', { key: HISTORY_KEY })
      if (Array.isArray(h?.value)) history = h.value.slice(0, MAX_HISTORY)
    } catch {}
    try {
      const m = await orca.host.call('storage.get', { key: AUTO_META_KEY })
      if (m?.value && typeof m.value === 'object') {
        autoMeta = {
          lastDailyDate: String(m.value.lastDailyDate || ''),
          seenSessions: Array.isArray(m.value.seenSessions) ? m.value.seenSessions.slice(-100) : [],
        }
      }
    } catch {}
  }

  async function saveHistory() {
    if (!orca.host.has('storage.set')) return
    await orca.host.call('storage.set', { key: HISTORY_KEY, value: history.slice(0, MAX_HISTORY) }).catch(() => {})
  }

  async function saveAutoMeta() {
    if (!orca.host.has('storage.set')) return
    await orca.host.call('storage.set', { key: AUTO_META_KEY, value: autoMeta }).catch(() => {})
  }

  async function getDetector(proxy = '') {
    applyProcessProxy(proxy)
    if (!detectorPromise) {
      // 将 ttl 设为 Number.MAX_SAFE_INTEGER，禁止 lmfpd-sdk 内部按默认 24h 擅自后台联网，
      // 定期检查完全交由 bank-updater.mjs 按用户配置的 dubiasUpdateIntervalHours 控制。
      const cachePath = resolveDubiasCachePath()
      const hadLocalCache = Boolean(await readLocalBankInfo(cachePath))
      detectorPromise = loadDetector({ cache: cachePath, ttl: Number.MAX_SAFE_INTEGER })
        .then(async (det) => {
          if (!hadLocalCache) {
            try {
              await verifyStagedBankSha256(cachePath)
            } catch (verifyErr) {
              await import('node:fs/promises').then((m) => m.rm(cachePath, { force: true })).catch(() => {})
              throw verifyErr
            }
          }
          const info = await readLocalBankInfo(cachePath)
          detectorMeta = {
            ...detectorMeta,
            loaded: true,
            builtAt: info?.builtAt || det.builtAt || '',
            modelsCount: info?.modelsCount ?? detectorMeta.modelsCount,
            checkedAt: info?.checkedAt || Date.now(),
            error: '',
          }
          return det
        })
        .catch((err) => {
          detectorPromise = null
          detectorMeta = { ...detectorMeta, loaded: false, error: err?.message || '参考库加载失败' }
          throw err
        })
    }
    return detectorPromise
  }

  async function updateDubiasBank({ manual = false } = {}) {
    if (bankUpdating) {
      return { updated: false, message: '参考库正在检查更新中…', detector: detectorMeta }
    }
    if (!manual && activeRun) {
      return { updated: false, message: '抽测进行中，已延后定期更新', detector: detectorMeta }
    }
    const settings = await readSettings()
    bankUpdating = true
    detectorMeta = { ...detectorMeta, updating: true, error: '' }
    pushPanelUpdate()
    try {
      const res = await checkAndUpdateDubiasBank({ proxy: settings.httpProxy || '' })
      if (res.updated && res.detector) {
        detectorPromise = Promise.resolve(res.detector)
      }
      detectorMeta = {
        ...detectorMeta,
        loaded: detectorMeta.loaded || Boolean(res.detector),
        updating: false,
        builtAt: res.info?.builtAt || detectorMeta.builtAt,
        modelsCount: res.info?.modelsCount ?? detectorMeta.modelsCount,
        checkedAt: res.info?.checkedAt || Date.now(),
        lastMessage: res.message,
        error: '',
      }
      pushPanelUpdate()
      return { updated: res.updated, message: res.message, detector: detectorMeta }
    } catch (err) {
      const msg = err?.message || '参考库检查失败'
      detectorMeta = {
        ...detectorMeta,
        updating: false,
        lastMessage: msg,
        error: detectorMeta.loaded ? '' : msg,
      }
      pushPanelUpdate()
      if (manual) throw new Error(msg)
      orca.log(`Dubias bank periodic check failed: ${msg}`)
      return { updated: false, message: msg, detector: detectorMeta }
    } finally {
      bankUpdating = false
    }
  }

  async function maybePeriodicBankCheck() {
    const settings = await readSettings()
    const hours = Number(settings.dubiasUpdateIntervalHours) || 0
    if (hours <= 0 || activeRun || bankUpdating) return
    const info = await readLocalBankInfo()
    const lastChecked = Math.max(detectorMeta.checkedAt || 0, info?.checkedAt || 0)
    if (Date.now() - lastChecked >= hours * 3600_000) {
      await updateDubiasBank({ manual: false })
    }
  }

  async function updateStatusBar() {
    if (!orca.host.has('statusBar.update')) return
    const latest = history.find((item) => item.status === '完成' || item.winner) || history[0] || null
    const bar = statusBarForState(latest, activeRun)
    await orca.host
      .call('statusBar.update', {
        id: 'lamp',
        text: bar.text,
        icon: bar.icon,
        tone: bar.tone,
        tooltip: bar.tooltip,
        visible: true,
      })
      .catch(() => {})
  }

  async function getSnapshot() {
    const settings = await readSettings()
    let hasApiKey = false
    if (orca.host.has('secrets.get')) {
      try {
        const sec = await orca.host.call('secrets.get', { key: API_KEY_SECRET })
        hasApiKey = Boolean(sec?.value)
      } catch {}
    }
    return {
      settings,
      hasApiKey,
      detector: detectorMeta,
      activeRun,
      history: history.map(summarizeRecord),
      agents: workspaceAgents,
      workspace: workspaceContext,
      env: envCache,
      channelModels: {
        codex: envCache?.codex?.modelsMeta || { models: [], syncedAt: 0, error: '' },
        antigravity: envCache?.antigravity?.modelsMeta || { models: [], syncedAt: 0, error: '' },
        api: apiModelsMeta,
      },
      urls: { dubias: DUBIAS_URL, modelbank: MODEL_BANK_URL },
    }
  }

  function pushPanelUpdate() {
    getSnapshot()
      .then((snap) => orca.panels.post('state.changed', snap))
      .catch(() => {})
    updateStatusBar().catch(() => {})
  }

  async function refreshWorkspaceAndAgents() {
    if (orca.host.has('workspace.readContext')) {
      workspaceContext = await orca.host.call('workspace.readContext', {}).catch(() => null)
    }
    if (orca.host.has('agents.list')) {
      const res = await orca.host.call('agents.list', {}).catch(() => null)
      workspaceAgents = Array.isArray(res?.agents) ? res.agents : []
    }
    pushPanelUpdate()
  }

  function pushHistory(record) {
    history.unshift(record)
    if (history.length > MAX_HISTORY) history.length = MAX_HISTORY
    saveHistory()
  }

  async function notifyIfMismatch(record) {
    if (!orca.host.has('notifications.show')) return
    const ev = evaluateProbe(record)
    if (ev.lamp === 'mismatch' || ev.lamp === 'likely_mismatch') {
      await orca.host
        .call('notifications.show', {
          title: `模型指纹告警：${ev.verdict}`,
          body: `目标 ${record.target || '(自动)'}，指纹首选 ${ev.decisionModel || '未知'}`,
        })
        .catch(() => {})
    }
  }

  /**
   * 发起一批 3 组并发抽检（支持 Dubias 首测、ModelBank 一键双库抽测、或离线题组导入）。
   */
  async function startProbe({
    mode = 'dubias',
    reason = '手动抽测',
    backend: overrideBackend,
    targetModel: overrideModel,
    effort: overrideEffort,
    bankTaskText = '',
    reviewOf = 0,
    initialSignal = '',
  } = {}) {
    if (activeRun) {
      throw new Error('当前已有正在进行的抽测任务，请等待完成或先点击停止。')
    }

    const settings = await readSettings()
    const backend = overrideBackend || settings.backend || 'codex'
    const targetModel = String(overrideModel !== undefined ? overrideModel : settings.targetModel || '').trim()
    const embeddedEffort = backend === 'antigravity' ? extractModelEffort(targetModel) : ''
    const rawEffort = overrideEffort !== undefined ? overrideEffort : settings.effort
    const effort = embeddedEffort ? '' : String(rawEffort || '').trim()
    const displayEffort = embeddedEffort || effort
    const proxy = settings.httpProxy || ''
    let apiKey = ''
    if (backend === 'api' && orca.host.has('secrets.get')) {
      const sec = await orca.host.call('secrets.get', { key: API_KEY_SECRET }).catch(() => null)
      apiKey = sec?.value || ''
    }

    const controller = new AbortController()
    activeAbort = controller
    const id = `probe-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    const startedAt = Date.now()

    activeRun = {
      id,
      mode,
      reason,
      backend,
      target: targetModel || '(自动识别)',
      effort: displayEffort,
      startedAt,
      phase: mode === 'modelbank' ? '正在初始化 ModelBank 与 Dubias 参考库' : '正在加载 Dubias 参考库',
      phaseShort: '准备中…',
      samples: Array.from({ length: PROBE_COUNT }, () => ({ state: 'queued', count: 0, expectedCount: 300 })),
    }
    pushPanelUpdate()

    let bankSession = null
    try {
      const detector = await getDetector(proxy)
      let challenges
      let bankSetId = ''

      if (bankTaskText && bankTaskText.trim()) {
        const parsed = parseModelBankTask(bankTaskText)
        bankSetId = parsed.setId
        challenges = parsed.challenges
      } else if (mode === 'modelbank') {
        activeRun.phaseShort = 'ModelBank 取题中'
        pushPanelUpdate()
        bankSession = await openModelBankSession({
          proxy,
          target: targetModel,
          signal: controller.signal,
          onPhase: (phase) => {
            if (activeRun) {
              activeRun.phase = phase
              pushPanelUpdate()
            }
          },
        })
        bankSetId = bankSession.setId
        challenges = bankSession.challenges
      } else {
        challenges = generateChallenges(PROBE_COUNT)
      }

      if (controller.signal.aborted) throw new Error('已取消抽测')

      activeRun.phase = `正在通过 ${backend} 顺序独立抽测第 1/${PROBE_COUNT} 组（互不共享对话）`
      activeRun.phaseShort = `抽测中 0/${PROBE_COUNT}`
      activeRun.samples = challenges.map((c) => ({ state: 'queued', count: 0, expectedCount: c.expected_count }))
      pushPanelUpdate()

      const batch = await runProbeBatch({
        backend,
        model: targetModel,
        effort,
        cleanCliHistory: settings.autoCleanCliHistory !== false,
        challenges,
        proxy,
        apiBaseUrl: settings.apiBaseUrl,
        apiKind: settings.apiKind,
        apiKey,
        allowLanguageRetry: mode === 'dubias' && !bankSetId,
        retryFailedSamePrompt: Boolean(bankSetId),
        generateReplacement: (usedLengths) => {
          // 生成一道不与现有长度冲突的新题
          for (let i = 0; i < 6; i++) {
            const [candidate] = generateChallenges(1)
            if (!usedLengths.includes(candidate.expected_count)) return candidate
          }
          return generateChallenges(1)[0]
        },
        signal: controller.signal,
        onSample: (idx, s) => {
          if (!activeRun) return
          activeRun.samples[idx] = {
            state: s.state,
            count: s.count || 0,
            expectedCount: s.expectedCount || challenges[idx].expected_count,
            note: s.note || s.error || '',
          }
          const done = activeRun.samples.filter((x) => x.state === 'complete' || x.state === 'truncated').length
          activeRun.phase = `正在通过 ${backend} 顺序独立抽测第 ${idx + 1}/${PROBE_COUNT} 组（互不共享对话）`
          activeRun.phaseShort = `抽测中 ${done}/${PROBE_COUNT}`
          pushPanelUpdate()
        },
      })

      if (controller.signal.aborted) throw new Error('已取消抽测')

      const effectiveTarget = batch.resolvedModel || targetModel
      activeRun.target = effectiveTarget
      activeRun.phase = '正在本地计算 Dubias 指纹排名'
      activeRun.phaseShort = '本地计分中'
      pushPanelUpdate()

      const outputs = batch.samples.map((s) => ({
        text: ['complete', 'truncated'].includes(s.state) ? s.text : '',
        expected_count: s.expectedCount,
      }))
      const analysis = detector.analyze(outputs, { strict: false })
      const totalModels = Array.isArray(analysis?.results) ? analysis.results.length : null
      if (totalModels) detectorMeta.modelsCount = totalModels
      const summary = buildDubiasSummary(analysis, batch.samples, effectiveTarget, totalModels)

      let bankReply = null
      let bankScore = null
      if (bankSetId) {
        bankReply = buildBankReply(bankSetId, batch.samples)
        if (bankSession) {
          if (bankReply) {
            bankScore = await bankSession.submitReply(bankReply)
          } else {
            bankScore = { error: '没有取得三条可用的纯数字回复，无法回填 ModelBank。' }
            await bankSession.close()
          }
          bankSession = null
        }
      }

      const record = {
        id,
        mode,
        reason,
        backend,
        target: effectiveTarget,
        effort: displayEffort,
        status: '完成',
        detail: [
          batch.usedCompat ? '符号链接受限，沿用原 Codex 目录' : '',
          backend === 'antigravity' ? 'agy CLI 包含内置系统指令，分数仅供参考' : '',
          batch.cleanedCount ? `已清理 ${batch.cleanedCount} 条 CLI 测试对话` : '',
          batch.replacementNote,
        ]
          .filter(Boolean)
          .join(' · '),
        startedAt,
        finishedAt: Date.now(),
        used: summary.used,
        winner: summary.winner,
        confidence: summary.confidence,
        runnerUp: summary.runnerUp,
        ranked: summary.ranked,
        targetStats: summary.targetStats,
        covered: summary.covered,
        bankModels: summary.bankModels,
        samples: summary.samples,
        bankSetId,
        bankReply,
        bankScore,
        reviewOf,
        initialSignal,
      }

      pushHistory(record)
      activeRun = null
      activeAbort = null
      pushPanelUpdate()
      await notifyIfMismatch(record)

      // 若开启自动 ModelBank 复核，且 Dubias 首测 3/3 有效但结果存疑或不一致，自动补发一次复核
      const ev = evaluateProbe(record)
      if (
        mode === 'dubias' &&
        reason !== '复核' &&
        settings.autoModelBankRecheck &&
        record.used === PROBE_COUNT &&
        (ev.signal === 'uncertain' || ev.signal === 'mismatch') &&
        ev.covered &&
        detectBrowser().available
      ) {
        setTimeout(() => {
          startProbe({
            mode: 'modelbank',
            reason: '复核',
            backend,
            targetModel: effectiveTarget,
            effort,
            reviewOf: record.finishedAt,
            initialSignal: ev.signal,
          }).catch((err) => orca.log(`Auto ModelBank recheck failed: ${err?.message || err}`))
        }, 400)
      }

      return summarizeRecord(record)
    } catch (err) {
      if (bankSession) await bankSession.close().catch(() => {})
      const cancelled = controller.signal.aborted || err?.message === '已取消抽测'
      if (!cancelled) {
        const failedRecord = {
          id,
          mode,
          reason,
          backend,
          target: targetModel,
          effort: displayEffort,
          status: err instanceof ProbeFailure ? err.status : '抽测失败',
          detail: err?.message || '未知错误',
          startedAt,
          finishedAt: Date.now(),
          used: 0,
          winner: '',
          confidence: null,
          runnerUp: null,
          ranked: [],
          targetStats: null,
          covered: true,
          samples: activeRun?.samples || [],
          reviewOf,
          initialSignal,
        }
        pushHistory(failedRecord)
      }
      activeRun = null
      activeAbort = null
      pushPanelUpdate()
      if (!cancelled) throw err
      return { cancelled: true }
    }
  }

  function stopProbe() {
    if (activeAbort) {
      activeAbort.abort()
      activeAbort = null
      return { stopped: true }
    }
    return { stopped: false }
  }

  /**
   * 离线手动数字计分（不发送任何模型请求，零额度消耗）。
   */
  async function scoreManual({ blocks, targetModel = '' }) {
    const settings = await readSettings()
    const samplesInput = parsePastedSamples(blocks)
    const detector = await getDetector(settings.httpProxy || '')
    const analysis = detector.analyze(samplesInput, { strict: false })
    const totalModels = Array.isArray(analysis?.results) ? analysis.results.length : null
    if (totalModels) detectorMeta.modelsCount = totalModels
    const normalizedSamples = samplesInput.map((s) => {
      const nums = parseNumbers(s.text)
      return {
        state: 'complete',
        text: nums.join(' '),
        rawText: s.text,
        count: nums.length,
        expectedCount: s.expected_count,
      }
    })
    const target = String(targetModel || settings.targetModel || '').trim()
    const summary = buildDubiasSummary(analysis, normalizedSamples, target, totalModels)
    const rec = {
      id: `manual-${Date.now()}`,
      mode: 'manual',
      reason: '离线计分',
      backend: 'local',
      target,
      effort: '',
      status: '完成',
      detail: '本机 Dubias 离线计分（未发送模型请求）',
      startedAt: Date.now(),
      finishedAt: Date.now(),
      ...summary,
    }
    return summarizeRecord(rec)
  }

  // ---- 自动抽检事件逻辑（仅在用户明确开启对应开关时触发） ----
  async function maybeAutoProbe(ev) {
    if (activeRun) return
    const settings = await readSettings()
    const dailyOn = Boolean(settings.autoProbeOnFirstDaily)
    const newSessOn = Boolean(settings.autoProbeOnNewSession)
    const randPct = Number(settings.autoProbeRandomPercent) || 0
    if (!dailyOn && !newSessOn && randPct <= 0) return

    const today = localDateKey()
    const sessionId = ev?.sessionId || ev?.paneKey || ''
    let triggerReason = ''

    if (ev?.state === 'working') {
      if (dailyOn && autoMeta.lastDailyDate !== today) {
        triggerReason = '每日首轮'
        autoMeta.lastDailyDate = today
        await saveAutoMeta()
      } else if (newSessOn && sessionId && !autoMeta.seenSessions.includes(sessionId)) {
        triggerReason = '新会话首轮'
        autoMeta.seenSessions.push(sessionId)
        if (autoMeta.seenSessions.length > 100) autoMeta.seenSessions.shift()
        await saveAutoMeta()
      }
    } else if (ev?.state === 'done' && randPct > 0) {
      if (Math.random() * 100 < randPct) {
        triggerReason = `随机抽检(${randPct}%)`
      }
    }

    if (!triggerReason) return
    orca.log(`Auto probe triggered: ${triggerReason}`)
    startProbe({ mode: 'dubias', reason: triggerReason }).catch((err) => {
      orca.log(`Auto probe failed: ${err?.message || err}`)
    })
  }

  // ---- 注册 Orca 命令 ----
  orca.commands.register('openPanel', async () => {
    pushPanelUpdate()
    return '请在右侧边栏查看「模型指纹」面板'
  })

  orca.commands.register('probeNow', async () => {
    await startProbe({ mode: 'dubias', reason: '命令抽测' })
    return '已完成 Dubias 3 组顺序独立抽测'
  })

  orca.commands.register('probeModelBank', async () => {
    await startProbe({ mode: 'modelbank', reason: 'ModelBank 抽测' })
    return '已完成 ModelBank 双库抽测'
  })

  orca.commands.register('stopProbe', async () => {
    stopProbe()
    return '已请求停止当前抽测'
  })

  orca.commands.register('updateBank', async () => {
    const res = await updateDubiasBank({ manual: true })
    return res.message
  })

  async function syncChannelModels(backend) {
    const settings = await readSettings()
    const proxy = settings.httpProxy || ''
    if (backend === 'codex') {
      const codexHome = resolveCodexHome()
      const codexCfg = readCodexConfig(codexHome)
      const meta = readCodexModels(codexHome, codexCfg)
      if (envCache?.codex) {
        envCache.codex.defaultModel = codexCfg.model
        envCache.codex.defaultEffort = codexCfg.reasoningEffort
        envCache.codex.models = meta.models
        envCache.codex.modelsMeta = meta
      }
      pushPanelUpdate()
      return meta
    }
    if (backend === 'antigravity') {
      const meta = await fetchAgyModels(proxy)
      if (envCache?.antigravity) {
        envCache.antigravity.models = meta.models
        envCache.antigravity.modelsMeta = meta
      }
      pushPanelUpdate()
      return meta
    }
    if (backend === 'api') {
      let apiKey = ''
      if (orca.host.has('secrets.get')) {
        const sec = await orca.host.call('secrets.get', { key: API_KEY_SECRET }).catch(() => null)
        apiKey = sec?.value || ''
      }
      apiModelsMeta = await fetchApiModels({ apiBaseUrl: settings.apiBaseUrl, apiKey, proxy })
      pushPanelUpdate()
      return apiModelsMeta
    }
    throw new Error(`不支持的抽检通道：${backend}`)
  }

  // ---- 注册面板 RPC 处理器 ----
  orca.panels.handle('state.get', async () => {
    if (!envCache) {
      const s = await readSettings()
      envCache = { ...(await detectLocalEnvironment(s.httpProxy || '')), browser: detectBrowser() }
    }
    return getSnapshot()
  })

  orca.panels.handle('env.detect', async () => {
    const s = await readSettings()
    envCache = { ...(await detectLocalEnvironment(s.httpProxy || '')), browser: detectBrowser() }
    if (s.apiBaseUrl) {
      await syncChannelModels('api').catch(() => {})
    }
    pushPanelUpdate()
    return envCache
  })

  orca.panels.handle('models.sync', async ({ backend } = {}) => {
    const s = await readSettings()
    return syncChannelModels(backend || s.backend || 'codex')
  })

  orca.panels.handle('bank.update', async () => updateDubiasBank({ manual: true }))

  orca.panels.handle('probe.start', async (input = {}) => {
    // 后台异步启动，避免超出 panel request 120s 上限
    const { mode = 'dubias', backend, targetModel, effort, bankTaskText = '', reason } = input
    if (activeRun) throw new Error('已有进行中的抽测任务，请稍候或先停止。')
    const p = startProbe({
      mode,
      reason: reason || (bankTaskText ? '离线题组抽测' : mode === 'modelbank' ? 'ModelBank 抽测' : '手动抽测'),
      backend,
      targetModel,
      effort,
      bankTaskText,
    })
    p.catch((err) => orca.log(`Probe error: ${err?.message || err}`))
    return { started: true }
  })

  orca.panels.handle('probe.recheckModelBank', async ({ recordId } = {}) => {
    if (activeRun) throw new Error('已有进行中的抽测任务，请稍候或先停止。')
    const src = history.find((h) => h.id === recordId)
    if (!src) throw new Error('未找到对应的抽检记录。')
    const ev = evaluateProbe(src)
    const p = startProbe({
      mode: 'modelbank',
      reason: '复核',
      backend: src.backend === 'local' ? undefined : src.backend,
      targetModel: src.target,
      effort: src.effort,
      reviewOf: src.finishedAt,
      initialSignal: ev.signal,
    })
    p.catch((err) => orca.log(`Recheck error: ${err?.message || err}`))
    return { started: true }
  })

  orca.panels.handle('probe.stop', async () => stopProbe())

  orca.panels.handle('probe.scoreManual', async (input = {}) => scoreManual(input))

  orca.panels.handle('probe.generatePrompt', async () => {
    const [ch] = generateChallenges(1)
    return { prompt: ch.prompt, expectedCount: ch.expected_count }
  })

  orca.panels.handle('settings.save', async ({ patch = {} } = {}) => {
    if (!orca.host.has('settings.set')) throw new Error('当前 Orca 版本不支持写入设置。')
    for (const [key, value] of Object.entries(patch)) {
      if (key in DEFAULT_SETTINGS) {
        if (key === 'httpProxy') {
          if (value && !validProxyUrl(value)) {
            throw new Error('代理格式无效，请填写如 http://127.0.0.1:7897')
          }
          applyProcessProxy(value || '')
        }
        if (key === 'apiBaseUrl') {
          const trimmedBase = String(value || '').trim()
          if (trimmedBase && !validApiBaseUrl(trimmedBase)) {
            throw new Error('HTTP API 基址无效，请填写干净的 http:// 或 https:// 地址（不含凭据、查询参数或锚点）')
          }
        }
        await orca.host.call('settings.set', { key, value })
      }
    }
    pushPanelUpdate()
    return { ok: true, settings: await readSettings() }
  })

  orca.panels.handle('secret.saveApiKey', async ({ apiKey = '' } = {}) => {
    if (!orca.host.has('secrets.set')) throw new Error('当前 Orca 版本不支持安全凭据存储。')
    const trimmed = String(apiKey || '').trim()
    if (!trimmed) {
      await orca.host.call('secrets.delete', { key: API_KEY_SECRET })
    } else {
      await orca.host.call('secrets.set', { key: API_KEY_SECRET, value: trimmed })
    }
    pushPanelUpdate()
    return { ok: true, hasApiKey: Boolean(trimmed) }
  })

  orca.panels.handle('history.delete', async ({ id } = {}) => {
    history = history.filter((h) => h.id !== id)
    await saveHistory()
    pushPanelUpdate()
    return { ok: true }
  })

  orca.panels.handle('history.clear', async () => {
    history = []
    await saveHistory()
    pushPanelUpdate()
    return { ok: true }
  })

  // ---- 监听 Orca 工作区与 Agent 状态事件 ----
  if (orca.events?.on) {
    orca.events.on('workspace.changed', (ev) => {
      workspaceContext = ev?.context || null
      refreshWorkspaceAndAgents().catch(() => {})
    })
    orca.events.on('agent.status.changed', (ev) => {
      refreshWorkspaceAndAgents().catch(() => {})
      maybeAutoProbe(ev).catch(() => {})
    })
  }

  // ---- 初始化加载 ----
  await loadStorage()
  const initSettings = await readSettings()
  envCache = { ...(await detectLocalEnvironment(initSettings.httpProxy || '')), browser: detectBrowser() }
  if (initSettings.backend === 'api' && initSettings.apiBaseUrl) {
    syncChannelModels('api').catch(() => {})
  }
  await refreshWorkspaceAndAgents()
  await updateStatusBar()
  // 后台预热参考库（不阻塞插件启动）：
  // 若本地已有缓存则纯离线加载；若尚无缓存且用户关闭了定期更新（dubiasUpdateIntervalHours = 0），则延迟到首次抽测或手动更新时再下载。
  readSettings()
    .then(async (s) => {
      const hasCache = Boolean(await readLocalBankInfo())
      const intervalHours = Number(s.dubiasUpdateIntervalHours) || 0
      if (!hasCache && intervalHours <= 0) return
      await getDetector(s.httpProxy || '')
      pushPanelUpdate()
      if (intervalHours > 0) await maybePeriodicBankCheck()
    })
    .catch((err) => orca.log(`Dubias bank warmup skipped: ${err?.message || err}`))

  if (bankTimer) clearInterval(bankTimer)
  bankTimer = setInterval(() => {
    maybePeriodicBankCheck().catch(() => {})
  }, 30 * 60_000)
}

export async function deactivate() {
  if (bankTimer) {
    clearInterval(bankTimer)
    bankTimer = null
  }
  if (activeAbort) {
    activeAbort.abort()
    activeAbort = null
  }
}
