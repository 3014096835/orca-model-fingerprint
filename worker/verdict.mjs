/**
 * 模型指纹判定引擎与数据校验模块。
 * 移植自 Astra Take Me Away (hud/auto_probe.py & hud/dubias_local.py) 的双库判定规则。
 */

export const PROBE_COUNT = 3
export const HIGH_CONFIDENCE = 0.95
export const MIN_LEAD = 0.50
export const MAX_HISTORY = 30

export const DUBIAS_URL = 'https://lm.ikale.io/'
export const MODEL_BANK_URL = 'https://modelbank.ai/zh/verify?mode=manual'

const SET_ID_RE = /^[0-9a-fA-F]{1,8}(?:-[0-9a-fA-F]{1,8}){2}$/
const NUMBER_TEXT_RE = /^[0-9\s,，、\[\];；]+$/
const PROXY_URL_RE = /^http:\/\/(?:[a-zA-Z0-9][a-zA-Z0-9.-]*|\[[0-9a-fA-F:]+\]):[0-9]{1,5}$/
const SAFE_CLI_MODEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/
const SAFE_CLI_PROVIDER_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const SAFE_CLI_EFFORTS = new Set(['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'])

export const RETRYABLE_STATUSES = new Set([
  '样本特征异常',
  '超时',
  '样本不足',
  '额度或限流',
  '网络异常',
  '无有效排名',
  '报告异常',
  '取题失败',
])

const MODEL_EFFORT_SUFFIX_RE = /-(none|minimal|low|medium|high|xhigh|max|ultra)$/i

/**
 * 提取模型 ID 尾部自带的推理档位后缀（例如 Antigravity 的 `gemini-4-neon-medium` -> `medium`）。
 */
export function extractModelEffort(raw) {
  const m = String(raw || '').trim().match(MODEL_EFFORT_SUFFIX_RE)
  return m ? m[1].toLowerCase() : ''
}

/**
 * 将各端模型 ID 归一化，便于与 Dubias / ModelBank 参考库中的候选名对齐。
 * 例如 agy CLI 的 `gemini-4-neon-medium` -> `gemini-4-neon`，`claude-sonnet-5-5-high` -> `claude-sonnet-5.5`。
 */
export function canonicalModelKey(raw) {
  let s = String(raw || '').trim().toLowerCase()
  if (!s) return ''
  // 去掉常见的 provider/ 前缀
  if (s.includes('/') && !s.includes('gpt-6-astra/')) {
    const parts = s.split('/')
    s = parts[parts.length - 1]
  }
  // 去掉 agy CLI 附带的推理档位后缀
  s = s.replace(MODEL_EFFORT_SUFFIX_RE, '')
  // claude-opus-5-5 / claude-sonnet-5-5 -> claude-opus-5.5 / claude-sonnet-5.5
  s = s.replace(/^(claude-(?:opus|sonnet|haiku|fable)-)(\d+)-(\d+)$/i, '$1$2.$3')
  return s
}

export function modelsMatch(a, b) {
  if (!a || !b) return false
  const ka = canonicalModelKey(a)
  const kb = canonicalModelKey(b)
  if (!ka || !kb) return false
  if (ka === kb) return true
  const sharedGroup = new Set(['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-astra/6.1-sol'])
  return sharedGroup.has(ka) && sharedGroup.has(kb)
}

/**
 * 统计目标模型在候选列表中的排名与匹配概率（0–100）。
 * candidates: Array<[modelName: string, percent: number | null]>
 */
export function targetStats(target, candidates, total) {
  if (!target || !Array.isArray(candidates) || candidates.length === 0) return null
  const targetKey = canonicalModelKey(target)
  const sharedTargets = new Set(['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-astra/6.1-sol'])
  const sharedKeys = new Set(['gpt-6-astra', 'gpt-6-astra/6.1-sol'])

  for (let i = 0; i < candidates.length; i++) {
    const [name, percent] = candidates[i]
    const key = canonicalModelKey(name)
    const rawKey = String(name || '').trim().toLowerCase()
    const shared = (sharedKeys.has(rawKey) || sharedKeys.has(key)) && sharedTargets.has(targetKey)
    if (key === targetKey || rawKey === targetKey || shared) {
      return {
        rank: i + 1,
        percent: percent ?? null,
        total: Number.isInteger(total) ? total : null,
        shown: candidates.length,
        shared,
      }
    }
  }
  return {
    rank: null,
    percent: null,
    total: Number.isInteger(total) ? total : null,
    shown: candidates.length,
    shared: false,
  }
}

export function validProxyUrl(proxy) {
  if (!proxy) return true
  if (typeof proxy !== 'string') return false
  const trimmed = proxy.trim()
  if (!trimmed) return true
  if (!PROXY_URL_RE.test(trimmed)) return false
  try {
    const parsed = new URL(trimmed)
    const port = Number(parsed.port)
    return Number.isInteger(port) && port >= 1 && port <= 65535
  } catch {
    return false
  }
}

/**
 * 校验自定义 HTTP API 基址：仅允许干净的 http(s) URL（不含凭据、查询参数、锚点或控制字符）。
 */
export function validApiBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false
  const trimmed = rawUrl.trim()
  if (!trimmed || /[\s?#\x00-\x1f]/.test(trimmed)) return false
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    if (!parsed.hostname) return false
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return false
    return true
  } catch {
    return false
  }
}

/**
 * 校验传入子进程 CLI 的模型 ID，仅允许安全字符且不能以连字符开头（防参数注入）。
 */
export function validCliModel(model) {
  if (typeof model !== 'string') return false
  const trimmed = model.trim()
  return Boolean(trimmed) && SAFE_CLI_MODEL_RE.test(trimmed)
}

/**
 * 校验传入子进程 CLI 的推理档位。
 */
export function validCliEffort(effort) {
  if (effort === undefined || effort === null) return true
  if (typeof effort !== 'string') return false
  return SAFE_CLI_EFFORTS.has(effort.trim().toLowerCase())
}

/**
 * 校验 Codex config.toml 中的 provider / wire_api 等安全标识符。
 */
export function validCliProvider(provider) {
  if (typeof provider !== 'string') return false
  const trimmed = provider.trim()
  return Boolean(trimmed) && SAFE_CLI_PROVIDER_RE.test(trimmed)
}

/**
 * 校验用户手动粘贴的 1–3 组数字样本。
 */
export function parsePastedSamples(blocks) {
  if (!Array.isArray(blocks)) throw new Error('请至少粘贴一组数字。')
  const result = []
  for (let i = 0; i < blocks.length; i++) {
    const block = String(blocks[i] || '').trim()
    if (!block) continue
    if (!NUMBER_TEXT_RE.test(block) || block.length > 12000) {
      throw new Error(`样本 ${i + 1} 请只粘贴数字序列，去掉说明文字。`)
    }
    const digits = block.match(/\d+/g) || []
    if (
      digits.length < 80 ||
      digits.length > 1000 ||
      digits.some((s) => s.length > 3 || Number(s) < 1 || Number(s) > 355)
    ) {
      throw new Error(`样本 ${i + 1} 需含 80 至 1000 个整数，每个在 1 到 355 之间。`)
    }
    result.push({ text: digits.join(' '), expected_count: digits.length })
  }
  if (!result.length) throw new Error('请至少粘贴一组数字。')
  return result
}

/**
 * 解析 ModelBank 官网「精准 · 3 题 → 下载离线任务 / 复制整组任务」文本。
 */
export function parseModelBankTask(text) {
  if (!text || typeof text !== 'string' || text.length > 20000) {
    throw new Error('请粘贴官网「精准 · 3 题」的整组任务。')
  }
  const firstBrace = text.indexOf('{')
  if (firstBrace < 0) {
    throw new Error('任务格式不符。请复制整组任务或粘贴离线任务全文。')
  }
  const body = text.slice(firstBrace)
  // 找到第一个完整 JSON 对象（header）与第二个 JSON 对象（payload）
  let depth = 0
  let inStr = false
  let escaped = false
  let splitAt = -1
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (inStr) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        splitAt = i + 1
        break
      }
    }
  }
  if (splitAt < 0) throw new Error('任务格式不符。无法拆分题组 JSON。')

  let header
  let payload
  try {
    header = JSON.parse(body.slice(0, splitAt))
    payload = JSON.parse(body.slice(splitAt).trim())
  } catch {
    throw new Error('任务格式不符。请复制整组任务或粘贴离线任务全文。')
  }

  const headerKeys = Object.keys(header || {}).sort().join(',')
  const payloadKeys = Object.keys(payload || {}).sort().join(',')
  if (
    headerKeys !== 'answers,set' ||
    typeof header.set !== 'string' ||
    !SET_ID_RE.test(header.set) ||
    !Array.isArray(header.answers) ||
    header.answers.length !== PROBE_COUNT ||
    header.answers.some((a) => a !== '') ||
    payloadKeys !== 'prompts' ||
    !Array.isArray(payload.prompts) ||
    payload.prompts.length !== PROBE_COUNT
  ) {
    throw new Error('需要原始三题任务，不能使用单题、历史回复或其他 JSON。')
  }

  const challenges = []
  for (let i = 0; i < payload.prompts.length; i++) {
    const prompt = payload.prompts[i]
    // 允许外语真实题面中的合法圆括号（如韩语 "(양 끝 포함)"）；
    // 所有 prompt 在 agy 端禁止走 cmd.exe、codex 端走 stdin，且 isCmd 层有独立元字符硬拦截。
    if (
      typeof prompt !== 'string' ||
      prompt.length < 100 ||
      prompt.length > 1500 ||
      /[<>{}\\/@=$`|&%^"\r\n!\x00-\x1f]/.test(prompt)
    ) {
      throw new Error(`第 ${i + 1} 题含不支持的字符或格式，未发起请求。`)
    }
    const numbers = prompt.match(/[0-9]+/g) || []
    const lengths = numbers.filter((n) => n !== '1' && n !== '355')
    if (
      lengths.length !== 1 ||
      lengths[0].length !== 3 ||
      Number(lengths[0]) < 290 ||
      Number(lengths[0]) > 340 ||
      !numbers.includes('1') ||
      !numbers.includes('355')
    ) {
      throw new Error(`第 ${i + 1} 题不是可识别的 1 至 355 整数取样题，请到官网重新复制。`)
    }
    challenges.push({
      id: `modelbank-${i + 1}`,
      prompt,
      expected_count: Number(lengths[0]),
    })
  }
  return { setId: header.set, challenges }
}

export function validBankReply(value) {
  if (!value || typeof value !== 'object') return false
  const keys = Object.keys(value).sort().join(',')
  if (
    keys !== 'answers,set' ||
    typeof value.set !== 'string' ||
    !SET_ID_RE.test(value.set) ||
    !Array.isArray(value.answers) ||
    value.answers.length !== PROBE_COUNT
  ) {
    return false
  }
  for (const answer of value.answers) {
    if (typeof answer !== 'string' || answer.length > 12000 || !NUMBER_TEXT_RE.test(answer)) {
      return false
    }
    const digits = answer.match(/[0-9]+/g) || []
    if (
      digits.length < 80 ||
      digits.length > 1000 ||
      digits.some((n) => n.length > 3 || Number(n) < 1 || Number(n) > 355)
    ) {
      return false
    }
  }
  return true
}

/**
 * 仅从纯数字回复构建可回填至 ModelBank 的回复 JSON。
 */
export function buildBankReply(bankSet, samples) {
  if (!bankSet || !Array.isArray(samples) || samples.length !== PROBE_COUNT) return null
  const answers = []
  for (const sample of samples) {
    const raw = sample.rawText || sample.raw || sample.text || ''
    if (
      !['complete', 'truncated'].includes(sample.state) ||
      typeof raw !== 'string' ||
      raw.length > 12000 ||
      !NUMBER_TEXT_RE.test(raw)
    ) {
      return null
    }
    const digits = raw.match(/[0-9]+/g) || []
    if (digits.length > 1000 || digits.some((n) => n.length > 4)) return null
    const numbers = digits.map(Number).filter((n) => n >= 1 && n <= 355)
    let answer = raw.trim()
    if (numbers.length !== digits.length || digits.some((n) => n.length > 3)) {
      const scored = sample.scoredNumbers || []
      const slice = numbers.slice(0, sample.expectedCount || scored.length)
      if (slice.length !== scored.length || slice.some((v, idx) => v !== scored[idx])) {
        return null
      }
      answer = numbers.join(' ')
    }
    answers.push(answer)
  }
  const reply = { set: bankSet, answers }
  return validBankReply(reply) ? reply : null
}

/**
 * 计算单条抽检记录的综合灯色、可信等级与判定文案（完整对齐 Astra 逻辑）。
 */
export function evaluateProbe(rec) {
  const target = String(rec.target || '').trim()
  const winner = String(rec.winner || '').trim()
  const reason = rec.reason || ''
  const bankScore = rec.bankScore && typeof rec.bankScore === 'object' ? rec.bankScore : null
  const hasBankModel = Boolean(bankScore && typeof bankScore.model === 'string' && bankScore.model)
  const reviewed = reason === '复核' && Boolean(winner && hasBankModel)
  const decisionModel = reviewed ? bankScore.model : winner
  const used = typeof rec.used === 'number' ? rec.used : null
  const confidence = typeof rec.confidence === 'number' ? rec.confidence : null
  const runnerUp = typeof rec.runnerUp === 'number' ? rec.runnerUp : null
  const targetStat = rec.targetStats || null
  const covered = !target || Boolean(targetStat && targetStat.rank)

  let conflict = ''
  if (winner && hasBankModel) {
    if (!modelsMatch(bankScore.model, winner)) {
      conflict = '双库冲突'
    } else if (reviewed && rec.initialSignal === 'mismatch' && modelsMatch(bankScore.model, target)) {
      conflict = '两次抽检冲突'
    }
  }

  let decisionBlock = ''
  if (conflict) {
    decisionBlock = conflict
  } else if (targetStat && targetStat.shared) {
    decisionBlock = '共用候选，无法区分单一型号'
  } else if (!covered) {
    decisionBlock = '目标未收录，仅显示最相似候选'
  } else if (hasBankModel) {
    const bStats = bankScore.targetStats || null
    if (bStats && bStats.shared) {
      decisionBlock = '共用候选，无法区分单一型号'
    } else if (target && !modelsMatch(bankScore.model, target) && !(bStats && bStats.rank)) {
      decisionBlock =
        bStats && bStats.total != null && bStats.total === bStats.shown
          ? 'ModelBank 未收录目标'
          : 'ModelBank 未确认收录目标'
    } else if (reviewed && (bankScore.uncertain || bankScore.percent <= HIGH_CONFIDENCE * 100)) {
      decisionBlock = 'ModelBank 未达到复核门槛'
    }
  }

  let confidenceGrade = ''
  if (winner && used === PROBE_COUNT && target && confidence !== null && !decisionBlock) {
    if (reason === '复核') {
      if (reviewed) {
        if (!modelsMatch(decisionModel, target)) {
          if (targetStat && targetStat.rank) {
            confidenceGrade = rec.initialSignal === 'mismatch' ? '相当可信' : '较为可信'
          }
        } else {
          // 手动对已一致记录发起复核，或对存疑记录复核通过且双库一致 >95% 时，均应判为相当可信
          // （若首测为 mismatch 而复核变 match，已在上面的 conflict 中判为「两次抽检冲突」）
          confidenceGrade = '相当可信'
        }
      }
    } else if (confidence > HIGH_CONFIDENCE) {
      confidenceGrade = modelsMatch(winner, target) ? '相当可信' : '较为可信'
    } else if (
      runnerUp !== null &&
      Math.round(confidence * 1e6) - Math.round(runnerUp * 1e6) >= Math.round(MIN_LEAD * 1e6)
    ) {
      confidenceGrade = '较为可信'
    }
  }

  const decisionConfidence = reviewed ? bankScore.percent / 100 : confidence

  let signal = 'idle'
  if (!winner || !target) {
    signal = RETRYABLE_STATUSES.has(rec.status) ? 'retry' : winner ? 'uncertain' : 'idle'
  } else if (!confidenceGrade) {
    signal = 'uncertain'
  } else {
    signal = modelsMatch(decisionModel, target) ? 'match' : 'mismatch'
  }

  let lamp = signal
  if ((signal === 'match' || signal === 'mismatch') && confidenceGrade === '较为可信') {
    lamp = `likely_${signal}`
  }

  let verdict = '—'
  if (lamp === 'likely_mismatch') {
    verdict = '疑似不一致'
  } else if (signal === 'match' || signal === 'mismatch') {
    verdict = `${signal === 'match' ? '一致' : '不一致'} · ${confidenceGrade}`
  } else if (signal === 'uncertain') {
    verdict = conflict || (target ? '存疑' : '已排名')
  } else if (signal === 'retry') {
    verdict = '可重试'
  } else if (rec.status && rec.status !== '完成') {
    verdict = rec.status
  }

  let explanation = rec.detail || ''
  if (winner) {
    if (decisionBlock) {
      explanation = decisionBlock
    } else if (used !== PROBE_COUNT) {
      explanation = '有效样本不足，仅显示候选排名'
    } else if (confidence === null) {
      explanation = '未获得库内校准概率'
    } else {
      explanation = verdict
    }
  }

  return {
    reviewed,
    decisionModel,
    decisionConfidence,
    conflict,
    decisionBlock,
    confidenceGrade,
    covered,
    signal,
    lamp,
    verdict,
    explanation,
  }
}

/**
 * 将当前运行状态或最新抽检记录映射为 Orca 底部状态栏条目参数。
 */
export function statusBarForState(latest, activeRun) {
  if (activeRun) {
    const done = (activeRun.samples || []).filter((s) => s.state === 'complete' || s.state === 'truncated').length
    const text = activeRun.phaseShort || `抽测中 ${done}/${PROBE_COUNT}`
    return {
      text: text.slice(0, 64),
      icon: 'refresh',
      tone: 'accent',
      tooltip: `${activeRun.phase || '正在并发抽测模型指纹'}（目标：${activeRun.target || '自动'}）`.slice(0, 256),
    }
  }

  if (!latest) {
    return {
      text: '指纹 · 待测',
      icon: 'activity',
      tone: 'neutral',
      tooltip: '模型指纹监测：点击打开面板，可手动发起 3 组并发抽测或粘贴数字离线计分',
    }
  }

  const ev = evaluateProbe(latest)
  const pct =
    typeof ev.decisionConfidence === 'number'
      ? `${(ev.decisionConfidence * 100).toFixed(ev.decisionConfidence >= 0.995 ? 1 : 0)}%`
      : ''
  const targetShort = latest.target ? latest.target.replace(/^.*\//, '') : '未指定目标'

  switch (ev.lamp) {
    case 'match':
      return {
        text: `指纹 一致 ${pct}`.trim().slice(0, 64),
        icon: 'check',
        tone: 'success',
        tooltip: `深绿 · ${ev.verdict} | 目标: ${targetShort} | 首选: ${ev.decisionModel} (${pct})`.slice(0, 256),
      }
    case 'likely_match':
      return {
        text: `指纹 一致·较可信`.slice(0, 64),
        icon: 'check',
        tone: 'success',
        tooltip: `浅绿 · ${ev.verdict} | 目标: ${targetShort} | 首选: ${ev.decisionModel} (${pct})`.slice(0, 256),
      }
    case 'likely_mismatch':
      return {
        text: `指纹 疑似不一致`.slice(0, 64),
        icon: 'warning',
        tone: 'danger',
        tooltip: `淡红 · 疑似不一致 | 目标: ${targetShort} | 首选: ${ev.decisionModel} (${pct})`.slice(0, 256),
      }
    case 'mismatch':
      return {
        text: `指纹 不一致!`.slice(0, 64),
        icon: 'error',
        tone: 'danger',
        tooltip: `大红 · ${ev.verdict} | 目标: ${targetShort} | 首选: ${ev.decisionModel} (${pct})`.slice(0, 256),
      }
    case 'uncertain':
      return {
        text: `指纹 ${ev.conflict || (latest.target ? '存疑' : '已排名')}`.slice(0, 64),
        icon: 'warning',
        tone: 'warning',
        tooltip: `黄 · ${ev.explanation} | 目标: ${targetShort} | 首选: ${ev.decisionModel || '—'}`.slice(0, 256),
      }
    case 'retry':
      return {
        text: `指纹 ${latest.status || '可重试'}`.slice(0, 64),
        icon: 'warning',
        tone: 'warning',
        tooltip: `黄 · ${latest.status}: ${latest.detail || '请点击面板重试'}`.slice(0, 256),
      }
    default:
      return {
        text: '指纹 · 待测',
        icon: 'activity',
        tone: 'neutral',
        tooltip: '模型指纹监测：点击打开面板查看详情',
      }
  }
}
