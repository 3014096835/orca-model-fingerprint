/**
 * Orca 模型指纹右侧边栏面板前端逻辑。
 * 通过 window.orca.plugin.request / on 与 worker/main.mjs 通信。
 */

const $ = (id) => document.getElementById(id)

const state = {
  snap: null,
  selectedId: null,
  manualResult: null,
  showRaw: false,
  dirtyProbe: false,
  dirtyNet: false,
  dirtyAuto: false,
  syncingBackend: '',
  selectedModelByBackend: {},
  selectedEffortByBackend: {},
}

const CUSTOM_MODEL_VALUE = '__custom__'
const MODEL_EFFORT_SUFFIX_RE = /-(none|minimal|low|medium|high|xhigh|max|ultra)$/i

const EFFORT_LABELS = {
  '': '默认（不指定）',
  low: '低 · Low',
  medium: '中 · Medium',
  high: '高 · High',
  xhigh: '超高 · XHigh',
  max: '极高 · Max',
  ultra: '极致 · Ultra',
}

const BACKEND_LABELS = {
  codex: 'Codex',
  antigravity: 'Antigravity',
  api: 'HTTP API',
  local: '本地离线',
}

function extractModelEffort(raw) {
  const m = String(raw || '').trim().match(MODEL_EFFORT_SUFFIX_RE)
  return m ? m[1].toLowerCase() : ''
}

function canonicalModelKey(raw) {
  let s = String(raw || '').trim().toLowerCase()
  if (!s) return ''
  if (s.includes('/') && !s.includes('gpt-6-astra/')) {
    const parts = s.split('/')
    s = parts[parts.length - 1]
  }
  s = s.replace(MODEL_EFFORT_SUFFIX_RE, '')
  s = s.replace(/^(claude-(?:opus|sonnet|haiku|fable)-)(\d+)-(\d+)$/i, '$1$2.$3')
  return s
}

function currentBackend() {
  return $('probe-backend').value || 'codex'
}

function getChannelMeta(backend) {
  return state.snap?.channelModels?.[backend] || { models: [], syncedAt: 0, error: '' }
}

function currentTargetModel() {
  const sel = $('probe-model-select')
  if (!sel || sel.value === CUSTOM_MODEL_VALUE) {
    return $('probe-model-custom').value.trim()
  }
  return sel.value.trim()
}

function currentEffortValue() {
  const sel = $('probe-effort')
  if (!sel || sel.disabled) return ''
  return sel.value
}

function renderEffortControl(backend, modelId) {
  const sel = $('probe-effort')
  const hint = $('effort-hint')
  const meta = getChannelMeta(backend)
  const models = Array.isArray(meta.models) ? meta.models : []

  if (backend === 'antigravity') {
    const embedded = extractModelEffort(modelId)
    if (embedded) {
      sel.textContent = ''
      const opt = document.createElement('option')
      opt.value = ''
      opt.textContent = `由模型自带 (${EFFORT_LABELS[embedded] || embedded})`
      sel.append(opt)
      sel.value = ''
      sel.disabled = true
      hint.textContent = '模型内置'
      return
    }
    const choices = ['', 'low', 'medium', 'high', 'xhigh', 'max']
    const prev = state.selectedEffortByBackend.antigravity ?? ''
    sel.disabled = false
    sel.textContent = ''
    for (const c of choices) {
      const opt = document.createElement('option')
      opt.value = c
      opt.textContent = EFFORT_LABELS[c] || c
      sel.append(opt)
    }
    sel.value = choices.includes(prev) ? prev : ''
    hint.textContent = '可选'
    return
  }

  if (backend === 'codex') {
    const effectiveId = modelId || state.snap?.env?.codex?.defaultModel || ''
    const found = models.find((m) => m.id === effectiveId)
    const supported =
      Array.isArray(found?.efforts) && found.efforts.length ? found.efforts : ['low', 'medium', 'high', 'xhigh', 'max']
    const choices = [...supported, '']
    const saved =
      state.selectedEffortByBackend.codex !== undefined
        ? state.selectedEffortByBackend.codex
        : state.snap?.settings?.effort ?? 'medium'
    sel.disabled = false
    sel.textContent = ''
    for (const c of choices) {
      const opt = document.createElement('option')
      opt.value = c
      opt.textContent = EFFORT_LABELS[c] || c
      sel.append(opt)
    }
    sel.value = choices.includes(saved) ? saved : supported.includes('medium') ? 'medium' : supported[0]
    hint.textContent = found?.efforts?.length ? `支持 ${supported.length} 档` : ''
    return
  }

  const choices = ['', 'low', 'medium', 'high', 'xhigh', 'max']
  const saved = state.selectedEffortByBackend.api !== undefined ? state.selectedEffortByBackend.api : ''
  sel.disabled = false
  sel.textContent = ''
  for (const c of choices) {
    const opt = document.createElement('option')
    opt.value = c
    opt.textContent = c === '' ? '默认（不传，推荐）' : EFFORT_LABELS[c] || c
    sel.append(opt)
  }
  sel.value = choices.includes(saved) ? saved : ''
  hint.textContent = '兼容端点建议默认'
}

function renderModelSelector(backend, preferredModel = null) {
  const select = $('probe-model-select')
  const customInput = $('probe-model-custom')
  const hint = $('model-sync-hint')
  const syncBtn = $('btn-sync-models')

  const meta = getChannelMeta(backend)
  const models = Array.isArray(meta.models) ? meta.models : []
  const codexDefault = backend === 'codex' ? state.snap?.env?.codex?.defaultModel || '' : ''

  if (state.syncingBackend === backend) {
    hint.textContent = '同步中…'
    syncBtn.disabled = true
  } else {
    syncBtn.disabled = false
    if (models.length) {
      hint.textContent = `已同步 ${models.length} 个`
    } else if (backend === 'api' && !state.snap?.settings?.apiBaseUrl) {
      hint.textContent = '可手动输入'
    } else if (meta.error) {
      hint.textContent = meta.error
    } else {
      hint.textContent = '点击同步'
    }
  }

  const desired =
    preferredModel !== null
      ? preferredModel
      : state.selectedModelByBackend[backend] !== undefined
        ? state.selectedModelByBackend[backend]
        : backend === (state.snap?.settings?.backend || 'codex')
          ? state.snap?.settings?.targetModel || ''
          : ''

  select.textContent = ''
  if (backend === 'codex') {
    const autoOpt = document.createElement('option')
    autoOpt.value = ''
    autoOpt.textContent = codexDefault ? `跟随 Codex 默认 (${codexDefault})` : '跟随 Codex 默认配置'
    select.append(autoOpt)
  }

  const validIds = new Set(models.map((m) => m.id))
  for (const m of models) {
    const opt = document.createElement('option')
    opt.value = m.id
    opt.textContent = m.label || m.id
    select.append(opt)
  }

  const customOpt = document.createElement('option')
  customOpt.value = CUSTOM_MODEL_VALUE
  customOpt.textContent = '手动输入其他模型…'
  select.append(customOpt)

  if (backend === 'codex' && !desired) {
    select.value = ''
    customInput.hidden = true
  } else if (desired && validIds.has(desired)) {
    select.value = desired
    customInput.hidden = true
  } else if (!desired && models.length > 0 && backend !== 'codex') {
    select.value = models[0].id
    state.selectedModelByBackend[backend] = models[0].id
    customInput.hidden = true
  } else if (desired && !validIds.has(desired)) {
    if (state.selectedModelByBackend[backend] === desired || backend === (state.snap?.settings?.backend || 'codex')) {
      select.value = CUSTOM_MODEL_VALUE
      customInput.value = desired
      customInput.hidden = false
    } else if (backend === 'codex') {
      select.value = ''
      customInput.hidden = true
    } else if (models.length > 0) {
      select.value = models[0].id
      customInput.hidden = true
    } else {
      select.value = CUSTOM_MODEL_VALUE
      customInput.value = ''
      customInput.hidden = false
    }
  } else {
    select.value = CUSTOM_MODEL_VALUE
    customInput.value = ''
    customInput.hidden = false
  }

  renderEffortControl(backend, currentTargetModel())
}

function request(name, input = {}, timeoutMs = 60000) {
  if (!window.orca?.plugin?.request) {
    return Promise.reject(new Error('当前环境缺少 Orca 插件宿主接口。'))
  }
  return window.orca.plugin.request(name, input, { timeoutMs })
}

function openExternal(url) {
  if (!url) return
  if (window.orca?.shell?.openExternal) {
    window.orca.shell.openExternal(url).catch(() => {})
  }
}

function showError(msg) {
  const el = $('banner-error')
  if (!msg) {
    el.hidden = true
    el.textContent = ''
    return
  }
  el.textContent = String(msg)
  el.hidden = false
}

function formatTime(ts) {
  if (!ts) return '—'
  const d = new Date(ts)
  const now = new Date()
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  if (d.toDateString() === now.toDateString()) return `${hh}:${mm}:${ss}`
  return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`
}

function formatPct(val, isRatio = true) {
  if (typeof val !== 'number' || Number.isNaN(val)) return '—'
  const p = isRatio ? val * 100 : val
  return `${p.toFixed(1)}%`
}

function slotLabel(s) {
  if (!s) return '排队中'
  switch (s.state) {
    case 'queued':
      return s.note || '排队中'
    case 'waiting':
      return '新对话请求中…'
    case 'streaming':
      return `接收 ${s.count}/${s.expectedCount}`
    case 'retrying':
      return s.note || '重试中…'
    case 'complete':
      return `完成 · ${s.count}`
    case 'truncated':
      return `有效 · ${s.count}/${s.expectedCount}`
    case 'cancelled':
      return '已取消'
    case 'failed':
      return '失败'
    default:
      return s.state || '—'
  }
}

function activeRecord() {
  if (state.manualResult) return state.manualResult
  const list = state.snap?.history || []
  if (!list.length) return null
  if (state.selectedId) {
    const found = list.find((item) => item.id === state.selectedId)
    if (found) return found
  }
  return list[0]
}

function renderHeroChips(items) {
  const wrap = $('hero-chips')
  wrap.textContent = ''
  if (!items.length) {
    wrap.hidden = true
    return
  }
  wrap.hidden = false
  for (const { label, value } of items) {
    const chip = document.createElement('span')
    chip.className = 'meta-chip'
    const strong = document.createElement('strong')
    strong.textContent = value
    chip.append(`${label} `, strong)
    wrap.append(chip)
  }
}

function renderHero() {
  const snap = state.snap
  const run = snap?.activeRun
  const rec = activeRecord()

  const heroCard = $('hero-card')
  const lampEl = $('hero-lamp')
  const brandLamp = $('brand-lamp')
  const verdictEl = $('hero-verdict')
  const subEl = $('hero-sub')
  const timeEl = $('hero-time')
  const progressGrid = $('progress-grid')

  const bank = snap?.detector
  const bankBadge = $('bank-badge')
  if (bank?.updating) {
    bankBadge.textContent = 'Dubias 参考库更新中…'
  } else if (bank?.loaded) {
    const dateTag = bank.builtAt ? ` · ${bank.builtAt.slice(0, 10)}` : ''
    bankBadge.textContent = bank.modelsCount ? `Dubias · ${bank.modelsCount} 模型${dateTag}` : `Dubias 已就绪${dateTag}`
  } else if (bank?.error) {
    bankBadge.textContent = '参考库未就绪'
  } else {
    bankBadge.textContent = '参考库加载中…'
  }

  const busy = Boolean(run)
  $('btn-dubias').disabled = busy
  $('btn-modelbank').disabled = busy
  $('btn-run-bank-task').disabled = busy
  $('btn-stop').hidden = !busy

  if (run) {
    heroCard.dataset.lamp = 'running'
    lampEl.dataset.lamp = 'running'
    brandLamp.dataset.lamp = 'running'
    verdictEl.textContent = run.phaseShort || '抽测中…'
    subEl.textContent = run.phase || '正在顺序独立抽测'
    timeEl.textContent = formatTime(run.startedAt)
    renderHeroChips([
      { label: '通道', value: BACKEND_LABELS[run.backend] || run.backend },
      { label: '目标', value: run.target || '自动' },
      ...(run.effort ? [{ label: '档位', value: run.effort }] : []),
    ])
    progressGrid.hidden = false
    for (let i = 0; i < 3; i++) {
      const pill = progressGrid.querySelector(`[data-slot="${i}"]`)
      const s = run.samples?.[i]
      if (!pill) continue
      pill.querySelector('.slot-state').textContent = slotLabel(s)
      pill.classList.toggle('active', s?.state === 'waiting' || s?.state === 'streaming' || s?.state === 'retrying')
      pill.classList.toggle('ok', s?.state === 'complete' || s?.state === 'truncated')
      pill.classList.toggle('err', s?.state === 'failed')
    }
    return
  }

  progressGrid.hidden = true
  if (!rec) {
    heroCard.dataset.lamp = 'idle'
    lampEl.dataset.lamp = 'idle'
    brandLamp.dataset.lamp = 'idle'
    verdictEl.textContent = '等待首次抽测'
    subEl.textContent = '点击下方顺序独立抽测 3 组，或在下方粘贴数字本地离线计分'
    timeEl.textContent = '—'
    renderHeroChips([])
    return
  }

  const ev = rec.eval || {}
  const lamp = ev.lamp || 'idle'
  heroCard.dataset.lamp = lamp
  lampEl.dataset.lamp = lamp
  brandLamp.dataset.lamp = lamp
  verdictEl.textContent = ev.verdict || rec.status || '—'
  if (!rec.winner && rec.detail) {
    subEl.textContent = rec.detail
  } else if (ev.decisionModel) {
    const confStr = typeof ev.decisionConfidence === 'number' ? ` · 置信度 ${formatPct(ev.decisionConfidence)}` : ''
    subEl.textContent = `指纹首选 ${ev.decisionModel}${confStr}`
  } else {
    subEl.textContent = rec.detail || ''
  }
  timeEl.textContent = formatTime(rec.finishedAt)

  const chips = []
  if (rec.target) chips.push({ label: '目标', value: rec.target })
  if (rec.backend) chips.push({ label: '通道', value: BACKEND_LABELS[rec.backend] || rec.backend })
  if (rec.effort) chips.push({ label: '档位', value: rec.effort })
  if (typeof rec.used === 'number') chips.push({ label: '有效', value: `${rec.used}/3` })
  renderHeroChips(chips)
}

function renderResultCard() {
  const rec = activeRecord()
  const card = $('result-card')
  if (!rec) {
    card.hidden = true
    return
  }
  card.hidden = false
  const ev = rec.eval || {}
  $('result-title').textContent = state.manualResult
    ? '离线计分结果（未计入历史）'
    : `${rec.reason || '抽检结果'} · 有效 ${rec.used ?? 0}/3`

  $('btn-latest').hidden = !state.selectedId && !state.manualResult
  $('btn-recheck').hidden =
    Boolean(state.snap?.activeRun) ||
    Boolean(state.manualResult) ||
    rec.backend === 'local' ||
    !rec.winner ||
    rec.mode === 'modelbank'
  $('btn-copy-bank-reply').hidden = !rec.bankReply

  // Dubias 指标卡
  const ts = rec.targetStats
  if (ts && ts.rank) {
    const rankStr = `#${ts.rank}${ts.total ? `/${ts.total}` : ''}`
    const pctStr = typeof ts.percent === 'number' ? ` · ${formatPct(ts.percent, false)}` : ''
    $('cmp-dubias-target').textContent = `${rankStr}${pctStr}${ts.shared ? ' 共用' : ''}`
  } else if (rec.target) {
    $('cmp-dubias-target').textContent = '目标未收录'
  } else {
    $('cmp-dubias-target').textContent = '未指定目标'
  }
  $('cmp-dubias-winner').textContent = rec.winner || '—'
  $('cmp-dubias-conf').textContent = rec.confidence != null ? `置信度 ${formatPct(rec.confidence)}` : '仅候选排名'

  // ModelBank 指标卡
  const bs = rec.bankScore
  if (bs && bs.model) {
    const bts = bs.targetStats
    if (bts && bts.rank) {
      $('cmp-bank-target').textContent = `#${bts.rank}${bts.total ? `/${bts.total}` : ''} · ${formatPct(bts.percent, false)}`
    } else if (rec.target) {
      $('cmp-bank-target').textContent = bts?.shown ? `未进前 ${bts.shown}` : '未确认'
    } else {
      $('cmp-bank-target').textContent = '未指定目标'
    }
    $('cmp-bank-winner').textContent = bs.model
    $('cmp-bank-conf').textContent = `置信度 ${formatPct(bs.percent, false)}${bs.uncertain ? ' (低)' : ''}`
  } else if (bs && bs.error) {
    $('cmp-bank-target').textContent = '异常'
    $('cmp-bank-winner').textContent = '未出分'
    $('cmp-bank-conf').textContent = bs.error
  } else {
    $('cmp-bank-target').textContent = '未触发'
    $('cmp-bank-winner').textContent = '此批未测'
    $('cmp-bank-conf').textContent = '—'
  }

  const detailEl = $('result-detail')
  const notes = [ev.decisionBlock, rec.detail].filter(Boolean)
  if (notes.length) {
    detailEl.hidden = false
    detailEl.textContent = notes.join(' · ')
  } else {
    detailEl.hidden = true
  }

  // Top-5 候选分布条
  const bars = $('ranked-bars')
  bars.textContent = ''
  const targetCanon = canonicalModelKey(rec.target)
  const list = (rec.ranked || []).slice(0, 5)
  list.forEach((row, index) => {
    const div = document.createElement('div')
    const isTarget = Boolean(targetCanon && canonicalModelKey(row.model) === targetCanon)
    div.className = `bar-row${isTarget ? ' is-target' : ''}`

    const rank = document.createElement('span')
    rank.className = 'bar-rank'
    rank.textContent = `#${index + 1}`

    const name = document.createElement('span')
    name.className = 'bar-name'
    name.append(row.model)
    if (isTarget) {
      const pill = document.createElement('span')
      pill.className = 'target-pill'
      pill.textContent = '目标'
      name.append(pill)
    }

    const score = document.createElement('span')
    score.className = 'bar-score'
    score.textContent = row.probability != null ? formatPct(row.probability) : '候选'

    const track = document.createElement('div')
    track.className = 'bar-track'
    const fill = document.createElement('div')
    fill.className = 'bar-fill'
    fill.style.width = `${Math.max(4, Math.min(100, (row.probability ?? Math.max(0.12, 0.55 - index * 0.1)) * 100))}%`
    track.append(fill)

    div.append(rank, name, score, track)
    bars.append(div)
  })
}

function renderSamples(forceSync = false) {
  const rec = activeRecord()
  const samples = rec?.samples || []
  const hasRaw = samples.some((s) => s?.raw)
  $('btn-toggle-raw').hidden = !hasRaw
  $('btn-toggle-raw').textContent = state.showRaw ? '看计分数字' : '看原始数字'

  for (let i = 0; i < 3; i++) {
    const s = samples[i]
    const meta = $(`sample-meta-${i}`)
    if (s && s.count) {
      meta.textContent = `${s.count}/${s.expectedCount} 个有效整数`
    } else if (s && s.issue) {
      meta.textContent = `失败：${s.issue}`
    } else {
      meta.textContent = ''
    }
    if (forceSync) {
      const box = $(`sample-${i}`)
      box.value = s ? (state.showRaw && s.raw ? s.raw : s.text || '') : ''
    }
  }
}

function renderHistory() {
  const list = state.snap?.history || []
  $('history-count').textContent = String(list.length)
  const container = $('history-list')
  const empty = $('history-empty')
  container.textContent = ''
  empty.hidden = list.length > 0

  for (const item of list) {
    const ev = item.eval || {}
    const card = document.createElement('div')
    card.className = `history-item${state.selectedId === item.id ? ' selected' : ''}`
    card.dataset.lamp = ev.lamp || 'idle'
    card.onclick = () => {
      state.manualResult = null
      state.selectedId = item.id
      state.showRaw = false
      switchTab('probe')
      renderAll(true)
    }

    const top = document.createElement('div')
    top.className = 'history-top'
    const left = document.createElement('div')
    left.className = 'history-left'
    const lamp = document.createElement('span')
    lamp.className = 'mini-lamp'
    lamp.dataset.lamp = ev.lamp || 'idle'
    const title = document.createElement('span')
    title.className = 'history-model'
    title.textContent = `${item.target || '(未指定)'} → ${ev.decisionModel || item.status}`
    left.append(lamp, title)

    const del = document.createElement('button')
    del.type = 'button'
    del.className = 'link-btn'
    del.textContent = '删除'
    del.onclick = (e) => {
      e.stopPropagation()
      request('history.delete', { id: item.id }).catch((err) => showError(err.message))
    }
    top.append(left, del)

    const sub = document.createElement('div')
    sub.className = 'history-sub'
    const leftSub = document.createElement('span')
    const bankTag = item.bankScore?.model ? ` · MB:${item.bankScore.model}` : ''
    const backendTag = BACKEND_LABELS[item.backend] || item.backend
    leftSub.textContent = `${item.reason} · ${backendTag} · ${item.used ?? 0}/3 · ${ev.verdict}${bankTag}`
    const rightSub = document.createElement('span')
    rightSub.textContent = formatTime(item.finishedAt)
    sub.append(leftSub, rightSub)

    card.append(top, sub)
    container.append(card)
  }
}

function renderEnvAndSettings() {
  const snap = state.snap
  if (!snap) return
  const env = snap.env || {}
  const grid = $('env-grid')
  grid.textContent = ''

  const chips = [
    {
      name: 'Codex CLI',
      ok: env.codex?.available,
      desc: env.codex?.available
        ? `${env.codex.hasAuth ? '已登录' : '未登录'} · ${env.codex.models?.length || 0} 个模型`
        : '未检测到',
    },
    {
      name: 'Antigravity CLI',
      ok: env.antigravity?.available,
      desc: env.antigravity?.available ? `可用 · ${env.antigravity.models?.length || 0} 个模型` : '未检测到',
    },
    {
      name: 'HTTP API 端点',
      ok: Boolean(snap.settings?.apiBaseUrl && snap.hasApiKey),
      desc: snap.settings?.apiBaseUrl ? `${snap.channelModels?.api?.models?.length || 0} 个同步模型` : '按需配置',
    },
    {
      name: 'ModelBank 浏览器',
      ok: env.browser?.available,
      desc: env.browser?.available ? env.browser.name : '未检测到 Edge/Chrome',
    },
  ]

  for (const c of chips) {
    const div = document.createElement('div')
    div.className = 'env-chip'
    const head = document.createElement('div')
    head.className = 'env-title'
    const name = document.createElement('span')
    name.textContent = c.name
    const tag = document.createElement('span')
    tag.className = c.ok ? 'ok-tag' : 'no-tag'
    tag.textContent = c.ok ? '就绪' : '未配'
    head.append(name, tag)
    const sub = document.createElement('div')
    sub.className = 'tiny-note'
    sub.textContent = c.desc
    div.append(head, sub)
    grid.append(div)
  }

  const agentsBox = $('agents-box')
  const agents = snap.agents || []
  agentsBox.textContent = agents.length
    ? `当前工作区活跃 Agent：${agents.map((a) => `${a.agent || a.title || 'Agent'} (${a.state})`).join('、')}`
    : '当前工作区暂无活跃 Agent 会话。'

  $('api-key-status').textContent = snap.hasApiKey ? '已加密保存' : '未保存'

  // Dubias 参考库状态卡片
  const bank = snap.detector || {}
  $('bank-built-at').textContent = bank.builtAt ? bank.builtAt.slice(0, 10) : '—'
  $('bank-models-count').textContent = bank.modelsCount ? `${bank.modelsCount} 个模型` : '—'
  $('bank-checked-at').textContent = bank.checkedAt ? formatTime(bank.checkedAt) : '—'
  $('bank-update-msg').textContent = bank.updating ? '正在检查…' : bank.lastMessage || (bank.loaded ? '已就绪' : '待加载')
  $('bank-update-msg').title = bank.lastMessage || ''
  $('btn-update-bank').disabled = Boolean(bank.updating)
  $('btn-update-bank').textContent = bank.updating ? '检查中…' : '立即检查更新'

  const s = snap.settings || {}
  if (!state.dirtyProbe) {
    $('probe-backend').value = ['codex', 'antigravity', 'api'].includes(s.backend) ? s.backend : 'codex'
  }
  if (!state.dirtyNet) {
    $('set-api-base').value = s.apiBaseUrl || ''
    $('set-api-kind').value = s.apiKind || 'responses'
    $('set-proxy').value = s.httpProxy || ''
    $('set-bank-interval').value = String(s.dubiasUpdateIntervalHours ?? 24)
    $('set-auto-clean').checked = s.autoCleanCliHistory !== false
  }
  if (!state.dirtyAuto) {
    $('set-auto-daily').checked = Boolean(s.autoProbeOnFirstDaily)
    $('set-auto-session').checked = Boolean(s.autoProbeOnNewSession)
    $('set-auto-recheck').checked = Boolean(s.autoModelBankRecheck)
    $('set-auto-random').value = String(s.autoProbeRandomPercent ?? 0)
  }

  renderModelSelector(currentBackend())
}

function renderAll(syncSampleBoxes = false) {
  renderHero()
  renderResultCard()
  renderSamples(syncSampleBoxes)
  renderHistory()
  renderEnvAndSettings()
}

function switchTab(name) {
  for (const btn of document.querySelectorAll('.tab')) {
    const active = btn.dataset.tab === name
    btn.classList.toggle('active', active)
    btn.setAttribute('aria-selected', String(active))
  }
  for (const panel of document.querySelectorAll('.tab-panel')) {
    panel.classList.toggle('active', panel.id === `tab-${name}`)
  }
}

async function init() {
  if (window.orca?.on) {
    window.orca.on('theme', ({ colorScheme } = {}) => {
      if (colorScheme === 'light' || colorScheme === 'dark') {
        document.documentElement.dataset.theme = colorScheme
      }
    })
  }

  for (const btn of document.querySelectorAll('.tab')) {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab))
  }

  $('open-dubias').addEventListener('click', () => openExternal(state.snap?.urls?.dubias || 'https://lm.ikale.io/'))
  $('open-modelbank').addEventListener('click', () =>
    openExternal(state.snap?.urls?.modelbank || 'https://modelbank.ai/zh/verify?mode=manual'),
  )

  const triggerModelSync = async (backend) => {
    state.syncingBackend = backend
    renderModelSelector(backend)
    try {
      await request('models.sync', { backend }, 25000)
    } catch (err) {
      showError(err?.message || '同步模型列表失败')
    } finally {
      if (state.syncingBackend === backend) state.syncingBackend = ''
      renderModelSelector(currentBackend())
    }
  }

  $('probe-backend').addEventListener('change', () => {
    const nextBackend = currentBackend()
    state.dirtyProbe = true
    renderModelSelector(nextBackend, state.selectedModelByBackend[nextBackend] ?? '')
    triggerModelSync(nextBackend)
  })

  $('probe-model-select').addEventListener('change', () => {
    const backend = currentBackend()
    const val = $('probe-model-select').value
    const isCustom = val === CUSTOM_MODEL_VALUE
    $('probe-model-custom').hidden = !isCustom
    if (isCustom) {
      $('probe-model-custom').focus()
    } else {
      state.selectedModelByBackend[backend] = val
    }
    state.dirtyProbe = true
    renderEffortControl(backend, currentTargetModel())
  })

  $('probe-model-custom').addEventListener('input', () => {
    const backend = currentBackend()
    const val = $('probe-model-custom').value.trim()
    state.selectedModelByBackend[backend] = val
    state.dirtyProbe = true
    renderEffortControl(backend, val)
  })

  $('probe-effort').addEventListener('change', () => {
    state.selectedEffortByBackend[currentBackend()] = currentEffortValue()
    state.dirtyProbe = true
  })

  $('btn-sync-models').addEventListener('click', () => {
    showError('')
    triggerModelSync(currentBackend())
  })

  for (const id of ['set-api-base', 'set-api-kind', 'set-proxy']) {
    $(id).addEventListener('change', () => {
      state.dirtyNet = true
    })
  }
  for (const id of ['set-auto-daily', 'set-auto-session', 'set-auto-recheck', 'set-auto-random']) {
    $(id).addEventListener('change', () => {
      state.dirtyAuto = true
    })
  }

  const launchProbe = async (mode, bankTaskText = '') => {
    showError('')
    state.manualResult = null
    const backend = currentBackend()
    const targetModel = currentTargetModel()
    const effort = currentEffortValue()
    state.selectedModelByBackend[backend] = targetModel
    state.selectedEffortByBackend[backend] = effort
    try {
      await request('settings.save', { patch: { backend, effort, targetModel } })
      state.dirtyProbe = false
      await request('probe.start', { mode, backend, effort, targetModel, bankTaskText })
    } catch (err) {
      showError(err?.message || '启动抽测失败')
    }
  }

  $('btn-dubias').addEventListener('click', () => launchProbe('dubias'))
  $('btn-modelbank').addEventListener('click', () => launchProbe('modelbank'))
  $('btn-run-bank-task').addEventListener('click', () => {
    const taskText = $('bank-task-input').value.trim()
    if (!taskText) return showError('请先粘贴 ModelBank 离线任务全文。')
    launchProbe('dubias', taskText)
  })
  $('btn-stop').addEventListener('click', () => {
    request('probe.stop').catch((err) => showError(err.message))
  })

  $('btn-recheck').addEventListener('click', () => {
    const rec = activeRecord()
    if (!rec) return
    showError('')
    request('probe.recheckModelBank', { recordId: rec.id }).catch((err) => showError(err.message))
  })

  $('btn-latest').addEventListener('click', () => {
    state.manualResult = null
    state.selectedId = null
    state.showRaw = false
    renderAll(true)
  })

  $('btn-copy-bank-reply').addEventListener('click', async () => {
    const rec = activeRecord()
    if (!rec?.bankReply) return
    await navigator.clipboard?.writeText(JSON.stringify(rec.bankReply))
    $('btn-copy-bank-reply').textContent = '已复制'
    setTimeout(() => ($('btn-copy-bank-reply').textContent = '复制回复 JSON'), 1500)
  })

  $('btn-toggle-raw').addEventListener('click', () => {
    state.showRaw = !state.showRaw
    renderSamples(true)
  })

  $('btn-clear-samples').addEventListener('click', () => {
    for (let i = 0; i < 3; i++) $(`sample-${i}`).value = ''
    state.manualResult = null
    showError('')
  })

  $('btn-score-manual').addEventListener('click', async () => {
    showError('')
    const blocks = [0, 1, 2].map((i) => $(`sample-${i}`).value)
    const targetModel = currentTargetModel()
    try {
      const res = await request('probe.scoreManual', { blocks, targetModel })
      state.manualResult = res
      renderAll(false)
    } catch (err) {
      showError(err?.message || '本地计分失败')
    }
  })

  for (const btn of document.querySelectorAll('[data-copy-slot]')) {
    btn.addEventListener('click', async () => {
      const idx = btn.dataset.copySlot
      const text = $(`sample-${idx}`).value.trim()
      if (!text) return
      await navigator.clipboard?.writeText(text)
      btn.textContent = '已复制'
      setTimeout(() => (btn.textContent = '复制'), 1200)
    })
  }

  $('btn-gen-prompt').addEventListener('click', async () => {
    showError('')
    try {
      const { prompt } = await request('probe.generatePrompt')
      await navigator.clipboard?.writeText(prompt)
      $('btn-gen-prompt').textContent = '已复制取样题！'
      setTimeout(() => ($('btn-gen-prompt').textContent = '复制 1 道随机取样题'), 1600)
    } catch (err) {
      showError(err?.message || '生成取样题失败')
    }
  })

  $('btn-clear-history').addEventListener('click', () => {
    state.selectedId = null
    request('history.clear').catch((err) => showError(err.message))
  })

  $('btn-refresh-env').addEventListener('click', () => {
    request('env.detect').catch((err) => showError(err.message))
  })

  $('btn-update-bank').addEventListener('click', async () => {
    showError('')
    try {
      await request('bank.update', {}, 120000)
    } catch (err) {
      showError(err?.message || '检查 Dubias 参考库更新失败')
    }
  })

  $('set-bank-interval').addEventListener('change', async () => {
    showError('')
    const hours = Number($('set-bank-interval').value) || 0
    try {
      await request('settings.save', { patch: { dubiasUpdateIntervalHours: hours } })
    } catch (err) {
      showError(err?.message || '保存更新周期失败')
    }
  })

  $('set-auto-clean').addEventListener('change', async () => {
    showError('')
    const enabled = $('set-auto-clean').checked
    try {
      await request('settings.save', { patch: { autoCleanCliHistory: enabled } })
    } catch (err) {
      showError(err?.message || '保存清理设置失败')
    }
  })

  $('btn-save-net').addEventListener('click', async () => {
    showError('')
    try {
      await request('settings.save', {
        patch: {
          apiBaseUrl: $('set-api-base').value.trim(),
          apiKind: $('set-api-kind').value,
          httpProxy: $('set-proxy').value.trim(),
        },
      })
      state.dirtyNet = false
      $('btn-save-net').textContent = '已保存'
      setTimeout(() => ($('btn-save-net').textContent = '保存网络与通道设置'), 1200)
      if ($('set-api-base').value.trim()) {
        triggerModelSync('api')
      }
    } catch (err) {
      showError(err?.message || '保存设置失败')
    }
  })

  $('btn-save-key').addEventListener('click', async () => {
    showError('')
    try {
      await request('secret.saveApiKey', { apiKey: $('set-api-key').value })
      $('set-api-key').value = ''
      $('btn-save-key').textContent = '已保存'
      setTimeout(() => ($('btn-save-key').textContent = '保存 Key'), 1200)
      if ($('set-api-base').value.trim()) {
        triggerModelSync('api')
      }
    } catch (err) {
      showError(err?.message || '保存 API Key 失败')
    }
  })

  const saveAuto = async (allOff = false) => {
    showError('')
    const patch = allOff
      ? {
          autoProbeOnFirstDaily: false,
          autoProbeOnNewSession: false,
          autoProbeRandomPercent: 0,
          autoModelBankRecheck: false,
        }
      : {
          autoProbeOnFirstDaily: $('set-auto-daily').checked,
          autoProbeOnNewSession: $('set-auto-session').checked,
          autoProbeRandomPercent: Math.max(0, Math.min(100, Number($('set-auto-random').value) || 0)),
          autoModelBankRecheck: $('set-auto-recheck').checked,
        }
    try {
      await request('settings.save', { patch })
      state.dirtyAuto = false
    } catch (err) {
      showError(err?.message || '保存自动抽检规则失败')
    }
  }

  $('btn-save-auto').addEventListener('click', () => saveAuto(false))
  $('btn-auto-off').addEventListener('click', () => saveAuto(true))

  if (window.orca?.plugin?.on) {
    window.orca.plugin.on('state.changed', (snap) => {
      const prevFirst = state.snap?.history?.[0]?.id
      state.snap = snap
      const newFirst = snap?.history?.[0]?.id
      const syncBoxes = Boolean(newFirst && newFirst !== prevFirst && !state.selectedId && !state.manualResult)
      renderAll(syncBoxes)
    })
  }

  try {
    state.snap = await request('state.get')
    renderAll(true)
  } catch (err) {
    showError(err?.message || '初始化模型指纹面板失败')
  }
}

init()
