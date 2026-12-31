/**
 * ModelBank 交叉复核模块（零第三方依赖：基于本机 Edge/Chrome + Node 24 原生 WebSocket CDP）。
 * 移植自 Astra Take Me Away (hud/modelbank_pipe.py & dubias/modelbank.cjs)。
 * 隔离策略：临时用户目录、无 Cookie/登录态、无剪贴板、仅放行 https://modelbank.ai 的 GET 请求。
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { MODEL_BANK_URL, parseModelBankTask, targetStats, validProxyUrl } from './verdict.mjs'

const IS_WIN = process.platform === 'win32'

export const BANK_ERRORS = {
  browser: '无法启动隔离浏览器，请检查本机是否安装 Microsoft Edge 或 Google Chrome。',
  connect: '隔离浏览器已启动，但无法建立调试连接。',
  page: '未能打开 ModelBank 手动检测页，请检查网络或代理设置。',
  task: '未能从 ModelBank 获取可信格式的三道原题，尚未请求模型。',
  import: 'ModelBank 官网未接受本批回复 JSON，未追加请求。',
  rank: '未取得 ModelBank 排名，已保留本批数字与 Dubias 评分。',
  samples: '没有取得三条可用的纯数字回复，无法提交 ModelBank。',
  cancelled: 'ModelBank 复核已取消。',
}

function fileExists(p) {
  try {
    return Boolean(p) && fs.statSync(p).isFile()
  } catch {
    return false
  }
}

export function detectBrowser() {
  const candidates = []
  if (IS_WIN) {
    const pf = process.env.PROGRAMFILES || 'C:\\Program Files'
    const pf86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)'
    const local = process.env.LOCALAPPDATA || ''
    candidates.push(
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    )
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    )
  } else {
    candidates.push('/usr/bin/microsoft-edge', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser')
  }
  const found = candidates.find(fileExists) || null
  return {
    available: Boolean(found),
    path: found,
    name: found ? (found.toLowerCase().includes('edge') ? 'Microsoft Edge' : 'Google Chrome') : '',
  }
}

/**
 * 解析 ModelBank 页面可见排名文本（完整对齐 dubias/modelbank.cjs parseRanking）。
 */
export function parseModelBankRanking(text, target = '') {
  const match = String(text || '').match(
    /最像的模型\s+([a-z0-9][a-z0-9_.+:/-]{0,99})\s+.{0,70}?\s+(\d+(?:\.\d+)?)%\s*置信度/is,
  )
  if (!match) return null
  const score = {
    model: match[1],
    percent: Number(match[2]),
    uncertain: String(text).includes('置信度不足'),
  }
  const totalMatch = String(text).match(/指纹库收录\s*(\d+)\s*个模型/)
  const total = totalMatch ? Number(totalMatch[1]) : null
  const listPart = String(text).split('按库内匹配度排序')[1] || ''
  const rows = []
  const rowRe = /(?:^|\n)\s*(\d+)\s+([a-z0-9][a-z0-9_.+:/-]{0,99})\s+[^\n]{1,70}?\s+(\d+(?:\.\d+)?)%/gi
  for (const m of listPart.matchAll(rowRe)) {
    const rank = Number(m[1])
    const pct = Number(m[3])
    if (rank !== rows.length + 1 || pct > 100) break
    rows.push({ model: m[2], percent: pct })
  }
  if (rows.length && rows[0].model === score.model && rows[0].percent === score.percent) {
    score.rows = rows
    score.total = total
    if (target) {
      score.targetStats = targetStats(
        target,
        rows.map((r) => [r.model, r.percent]),
        total,
      )
    }
  }
  return score
}

function killProc(proc) {
  if (!proc || proc.killed || !proc.pid) return
  try {
    if (IS_WIN) {
      spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } else {
      proc.kill('SIGKILL')
    }
  } catch {}
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

class CdpSession {
  constructor(wsUrl, onEvent) {
    this.wsUrl = wsUrl
    this.onEvent = onEvent
    this.nextId = 1
    this.pending = new Map()
    this.ws = null
  }

  async connect(timeoutMs = 12000) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), timeoutMs)
      const ws = new WebSocket(this.wsUrl)
      this.ws = ws
      ws.addEventListener('open', () => {
        clearTimeout(timer)
        resolve()
      })
      ws.addEventListener('error', (err) => {
        clearTimeout(timer)
        reject(new Error(err?.message || 'CDP WebSocket 连接失败'))
      })
      ws.addEventListener('close', () => {
        for (const { reject: rej } of this.pending.values()) {
          rej(new Error('CDP 连接已关闭'))
        }
        this.pending.clear()
      })
      ws.addEventListener('message', (ev) => {
        let msg
        try {
          msg = JSON.parse(String(ev.data))
        } catch {
          return
        }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej } = this.pending.get(msg.id)
          this.pending.delete(msg.id)
          if (msg.error) rej(new Error(msg.error.message || 'CDP error'))
          else res(msg.result)
        } else if (msg.method && this.onEvent) {
          this.onEvent(msg.method, msg.params || {})
        }
      })
    })
  }

  send(method, params = {}, timeoutMs = 20000) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP 未连接'))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP ${method} 超时`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer)
          resolve(val)
        },
        reject: (err) => {
          clearTimeout(timer)
          reject(err)
        },
      })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async evalJs(expression, timeoutMs = 15000) {
    const res = await this.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      timeoutMs,
    )
    if (res?.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || '页面脚本执行异常')
    }
    return res?.result?.value
  }

  async waitUntil(expression, timeoutMs = 20000, signal = null) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('cancelled')
      const val = await this.evalJs(expression).catch(() => null)
      if (val) return val
      await sleep(220)
    }
    return null
  }

  close() {
    try {
      this.ws?.close()
    } catch {}
  }
}

/**
 * 打开隔离无头浏览器，从 ModelBank 抓取 3 道原题，并返回可用于回填计分的会话句柄。
 */
export async function openModelBankSession({ proxy = '', target = '', signal = null, onPhase } = {}) {
  const browserInfo = detectBrowser()
  if (!browserInfo.available) {
    throw new Error(BANK_ERRORS.browser)
  }
  if (proxy && !validProxyUrl(proxy)) {
    throw new Error('抽检代理地址格式无效。')
  }

  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-fp-bank-'))
  const profileDir = path.join(tempRoot, 'profile')
  const downloadDir = path.join(tempRoot, 'downloads')
  await fsp.mkdir(profileDir, { recursive: true })
  await fsp.mkdir(downloadDir, { recursive: true })

  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-extensions',
    '--disable-sync',
    '--disable-gpu',
    '--lang=zh-CN',
    ...(proxy && proxy.trim() ? [`--proxy-server=${proxy.trim()}`] : []),
    'about:blank',
  ]

  let proc = null
  let cdp = null
  let closed = false

  const close = async () => {
    if (closed) return
    closed = true
    signal?.removeEventListener('abort', onAbort)
    cdp?.close()
    killProc(proc)
    await sleep(120)
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {})
  }

  const onAbort = () => {
    close().catch(() => {})
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    onPhase?.('正在启动隔离无头浏览器')
    proc = spawn(browserInfo.path, args, {
      cwd: tempRoot,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    })

    const debugPort = await new Promise((resolve, reject) => {
      let buf = ''
      const timer = setTimeout(() => reject(new Error(BANK_ERRORS.browser)), 15000)
      proc.stderr.setEncoding('utf8')
      proc.stderr.on('data', (chunk) => {
        buf += chunk
        const m = buf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//)
        if (m) {
          clearTimeout(timer)
          resolve(Number(m[1]))
        }
      })
      proc.on('exit', () => {
        clearTimeout(timer)
        reject(new Error(BANK_ERRORS.browser))
      })
      proc.on('error', () => {
        clearTimeout(timer)
        reject(new Error(BANK_ERRORS.browser))
      })
    })

    if (signal?.aborted) throw new Error(BANK_ERRORS.cancelled)

    // 读取页面 target 的 WebSocket 地址
    let pageWsUrl = ''
    for (let i = 0; i < 15; i++) {
      const targets = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then((r) => r.json()).catch(() => [])
      const pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
      if (pageTarget) {
        pageWsUrl = pageTarget.webSocketDebuggerUrl
        break
      }
      await sleep(150)
    }
    if (!pageWsUrl) throw new Error(BANK_ERRORS.connect)

    let scoringFence = false
    cdp = new CdpSession(pageWsUrl, (method, params) => {
      if (method === 'Fetch.requestPaused') {
        const reqUrl = params.request?.url || ''
        const reqMethod = params.request?.method || 'GET'
        let allow = false
        try {
          const u = new URL(reqUrl)
          if (u.origin === 'https://modelbank.ai' && reqMethod === 'GET') {
            if (!scoringFence) {
              allow = true
            } else {
              // 计分阶段仅允许加载官网静态计分资产，禁止外发或统计请求
              allow = /^\/static\/verify\/(?:bank\.[a-f0-9]+\.json|rk\.[a-f0-9]+\.bin)$/.test(u.pathname) && !u.search
            }
          }
        } catch {}
        if (allow) {
          cdp.send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {})
        } else {
          cdp.send('Fetch.failRequest', { requestId: params.requestId, errorReason: 'BlockedByClient' }).catch(() => {})
        }
      }
    })
    await cdp.connect()

    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    await cdp.send('Network.enable')
    await cdp.send('Network.setBlockedURLs', { urls: ['wss://*', 'ws://*'] }).catch(() => {})
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] })
    await cdp.send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: downloadDir,
      eventsEnabled: true,
    }).catch(() =>
      cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir }).catch(() => {}),
    )

    onPhase?.('正在加载 ModelBank 手动检测页')
    let loaded = false
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal?.aborted) throw new Error(BANK_ERRORS.cancelled)
      await cdp.send('Page.navigate', { url: MODEL_BANK_URL })
      const ok = await cdp.waitUntil(
        `document.readyState === 'complete' && (document.body?.innerText || '').includes('交给 Agent')`,
        attempt === 0 ? 15000 : 25000,
        signal,
      )
      if (ok) {
        loaded = true
        break
      }
      if (attempt === 0) {
        onPhase?.('正在重试加载 ModelBank（1/1）')
        await sleep(800)
      }
    }
    if (!loaded) throw new Error(BANK_ERRORS.page)

    onPhase?.('正在从 ModelBank 获取 3 道原题')
    const selectPreciseAgent = () =>
      cdp.evalJs(`(() => {
        const radios = [...document.querySelectorAll('[role="radio"], input[type="radio"], button')];
        const precise = radios.find(el => /精准.*3/.test(el.textContent || el.getAttribute('aria-label') || ''));
        if (precise) precise.click();
        const all = [...document.querySelectorAll('button, [role="tab"], a, span, div')];
        const agentTab = all.find(el => (el.textContent || '').trim() === '交给 Agent');
        if (agentTab) agentTab.click();
        return true;
      })()`)

    const clickDownload = () =>
      cdp.evalJs(`(() => {
        const btn = [...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === '下载离线任务' && !b.disabled);
        if (btn) { btn.click(); return true; }
        return false;
      })()`)

    // 选择「精准 · 3 题」并点击「交给 Agent」，等待前端水合并切到 3 题态
    await selectPreciseAgent()
    let dlBtnReady = await cdp.waitUntil(
      `(() => {
        const btns = [...document.querySelectorAll('button')];
        return btns.some(b => (b.textContent || '').trim() === '下载离线任务' && !b.disabled) &&
               btns.some(b => (b.textContent || '').trim() === '第 3 题');
      })()`,
      3000,
      signal,
    )
    if (!dlBtnReady) {
      // 若首次点击时前端事件监听器尚未挂载完成，再补点一次并等待就绪
      await selectPreciseAgent()
      dlBtnReady = await cdp.waitUntil(
        `(() => {
          const btns = [...document.querySelectorAll('button')];
          return btns.some(b => (b.textContent || '').trim() === '下载离线任务' && !b.disabled) &&
                 btns.some(b => (b.textContent || '').trim() === '第 3 题');
        })()`,
        10000,
        signal,
      )
    }
    if (!dlBtnReady) throw new Error(BANK_ERRORS.task)

    await clickDownload()

    // 等待离线任务文件下载完成（若 2.5s 内无文件落地，自动补点最多 2 次）
    let taskText = ''
    const dlStart = Date.now()
    const dlDeadline = dlStart + 15000
    let dlClicks = 1
    while (Date.now() < dlDeadline) {
      if (signal?.aborted) throw new Error(BANK_ERRORS.cancelled)
      const files = await fsp.readdir(downloadDir).catch(() => [])
      const readyFile = files.find((f) => !f.endsWith('.crdownload') && !f.endsWith('.tmp'))
      if (readyFile) {
        const full = path.join(downloadDir, readyFile)
        const stat = await fsp.stat(full).catch(() => null)
        if (stat && stat.size > 100 && stat.size <= 24000) {
          taskText = await fsp.readFile(full, 'utf8')
          break
        }
      }
      if (!files.length && dlClicks < 3 && Date.now() - dlStart >= dlClicks * 2500) {
        dlClicks++
        await clickDownload().catch(() => {})
      }
      await sleep(200)
    }
    if (!taskText) throw new Error(BANK_ERRORS.task)

    const { setId, challenges } = parseModelBankTask(taskText)

    // 提前打开「导入回复」输入框确认页面就绪
    await cdp.evalJs(`(() => {
      const btn = [...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === '导入回复');
      if (btn) btn.click();
    })()`)

    const inputReady = await cdp.waitUntil(
      `Boolean(document.querySelector('textarea, input[type="text"]'))`,
      10000,
      signal,
    )
    if (!inputReady) throw new Error(BANK_ERRORS.task)

    return {
      setId,
      challenges,
      taskText,
      async submitReply(replyObj) {
        try {
          scoringFence = true
          onPhase?.('正在回填 3 组数字并读取 ModelBank 排名')
          const payloadJson = JSON.stringify(replyObj)
          const filled = await cdp.evalJs(`(() => {
            const box = document.querySelector('textarea') || document.querySelector('input[type="text"]');
            if (!box) return false;
            const proto = box.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) setter.call(box, ${JSON.stringify(payloadJson)});
            else box.value = ${JSON.stringify(payloadJson)};
            box.dispatchEvent(new Event('input', { bubbles: true }));
            box.dispatchEvent(new Event('change', { bubbles: true }));
            const btn = [...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === '检查并填入');
            if (!btn) return false;
            btn.click();
            return true;
          })()`)
          if (!filled) return { error: BANK_ERRORS.import }

          const valid3 = await cdp.waitUntil(
            `/有效回复\\s*3\\s*\\/\\s*3/.test(document.body?.innerText || '')`,
            15000,
            signal,
          )
          if (!valid3) return { error: BANK_ERRORS.import }

          await cdp.evalJs(`(() => {
            const btn = [...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === '查看检测结果');
            if (btn) btn.click();
          })()`)

          const text = await cdp.waitUntil(
            `(() => {
              const t = document.body?.innerText || '';
              return t.includes('最像的模型') && /\\d+(?:\\.\\d+)?%\\s*置信度/.test(t) ? t : null;
            })()`,
            55000,
            signal,
          )
          if (!text) return { error: BANK_ERRORS.rank }

          const parsed = parseModelBankRanking(text, target)
          return parsed || { error: BANK_ERRORS.rank }
        } catch (err) {
          return { error: err?.message || BANK_ERRORS.rank }
        } finally {
          await close()
        }
      },
      close,
    }
  } catch (err) {
    await close()
    throw err
  }
}
