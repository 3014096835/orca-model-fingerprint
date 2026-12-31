# 模型指纹 · Model Fingerprint（Orca 插件）

将 [Astra Take Me Away](https://github.com/zhaotingding/Astra_Take_me_away) 的**模型指纹测量与双库复核**核心能力原生移植到 **Orca**（Manifest v2，`trusted-worker`），专注模型行为指纹监测，去除浮窗皮肤、测速、上下文统计与额度守护等非指纹模块。

## 核心功能

- **底部状态栏判定灯**：实时呈现当前模型指纹判定状态（深绿/浅绿一致、黄存疑/双库冲突/可重试、淡红疑似不一致、大红不一致、抽测进度），点击直达面板。
- **Dubias (`lmfpd-sdk`) 本地离线计分与定期热更新**：
  - 内置开源未混淆 ESM 版 `lmfpd-sdk@0.4.0`（上游源码见 [Ikaleio/dubias](https://github.com/Ikaleio/dubias)）；
  - 支持后台按周期（每 24 小时 / 每 3 天 / 每 7 天 / 关闭）比对上游 `bundle.json` 校验和，仅在有新模型收录时增量下载并热切换，也支持面板一键手动更新；
  - 支持粘贴 1–3 组数字 0 额度本地离线计分，以及一键复制单题手动测试任意聊天。
- **顺序独立对话抽检（3 组互不共享上下文）**：
  - **Codex CLI**：优先调用本机原生 `codex.exe`，符号链接隔离临时 `CODEX_HOME`、`--ignore-user-config`、`--ephemeral` 不落盘会话、`--no-read-memories`、关闭 shell/plugins/subagents/web_search，模型列表实时同步自 `models_cache.json` / `config.toml` 并按模型动态匹配推理档位；
  - **Antigravity CLI (`agy`)**：实时同步 `agy models`，自带档位后缀的模型自动锁定由模型自带（不重复传 `--effort`），每组独立新对话完成后按精确 `conversation_id` 自动清理测试对话；
  - **HTTP API**：支持 OpenAI Responses / Chat Completions / Anthropic Messages，API Key 通过 Orca `secrets` 加密存储在系统密钥链，支持同步 `/models` 列表。
- **ModelBank 交叉复核（零第三方依赖）**：基于本机 Microsoft Edge / Google Chrome + Node 原生 WebSocket CDP，隔离用户目录与网络白名单，自动获取 3 道原题并回填计分，也支持离线题组粘贴与回复 JSON 导出。
- **自动抽检默认全部关闭**：不会在后台私自消耗你的模型额度，所有自动规则均由用户在「设置与环境」中按需开启。

## 安装方式

### 方式一：通过 Orca 插件市场安装
在 Orca 中进入 **Settings → Plugins**，在社区插件市场搜索 **Model Fingerprint**（`3014096835.model-fingerprint`）并安装启用。

### 方式二：通过 Orca CLI 直接安装
```sh
orca plugin install 3014096835/orca-model-fingerprint
```

### 方式三：本地开发加载
1. 克隆仓库到本地目录；
2. 打开 Orca **Settings → Plugins** → 开启 **Turn on plugins** → **Development folders…** 选择仓库根目录；
3. 审核权限并启用。

## 外部网络访问、本地缓存与环境读取说明

为确保行为完全透明，插件涉及的外部域名、缓存落盘与本机环境读取范围如下：

### 1. 外部网络端点
| 目标地址 | 用途 | 触发时机 |
| :--- | :--- | :--- |
| `https://lm.ikale.io/data/` | Dubias (`lmfpd`) 参考库主更新源（获取 `bundle.json` 与模型指纹分片，落盘前校验 SHA-256） | 首次加载参考库、按「Dubias 参考库定期检查周期」触发、或手动点击更新 |
| `https://cdn.jsdmirror.com/npm/lmfpd-data@latest/` | Dubias 参考库备用镜像源（主源不可达时自动回退） | 同上 |
| `https://modelbank.ai` | ModelBank 交叉复核（通过隔离用户目录与 GET 白名单 CDP 获取 3 道原题并回填数字序列计分） | 仅在用户主动触发 ModelBank 抽测/复核，或手动开启自动复核开关时 |
| 用户自填的 HTTP API 基址 | 同步 `/models` 列表（禁止重定向转发凭据）及发送数字取样请求 | 仅在选用「HTTP API」通道并主动同步或抽测时 |

### 2. Dubias 参考库首次下载与缓存位置
- 首次加载参考库时会自动从上述 Dubias 源下载约 **7.5–8 MB** 压缩分片（解压缓存约 13.5 MB），并校验 `shared_detector.bin` 的 SHA-256 后原子写入本机缓存文件：
  - **Linux**：`~/.cache/lmfpd/data.bin`（若设置了 `XDG_CACHE_HOME` 则位于 `$XDG_CACHE_HOME/lmfpd/data.bin`）
  - **macOS**：`~/Library/Caches/lmfpd/data.bin`
  - **Windows**：`%LOCALAPPDATA%\lmfpd\data.bin`
- 将设置中的 **「Dubias 参考库定期检查周期」** 设为 `0`（关闭定期更新）后，插件将彻底停止后台自动版本检查与刷新（已有本地缓存时完全离线加载；无缓存时仅在用户手动触发抽测/计分/更新时按需下载）。

### 3. 插件激活时的本机环境探测
- **Antigravity CLI**：执行 `agy models` 实时同步当前登录账号可用模型列表（抽测时默认启用 `--sandbox` 沙箱，并优先调用原生 `agy.exe`，拒绝通过 Windows `cmd.exe` 传递提示词）。
- **Codex 运行目录**：检查 `$CODEX_HOME`、`ORCA_USER_DATA_PATH/codex-runtime-home/home` 与 `~/.codex`，仅读取 `config.toml` 与 `models_cache.json` 以识别默认模型和可用型号，并仅检测 `auth.json` 文件是否存在（**绝不读取或复制 `auth.json` 正文**）。
- **本机浏览器**：仅探测系统默认安装的 Edge / Chrome 可执行文件路径，供按需触发 ModelBank 复核时使用。

## 隐私与判定边界说明

- 插件不采集任何遥测或用户聊天正文，不读取或复制 Codex `auth.json` 正文，不搭建任何反代/中转服务；
- 独立抽测会向你选择的通道发送 3 道纯数字取样题并消耗对应账号或 API 额度；
- 数字指纹排名仅反映独立采样在参考库内的相对相似度，仅供参考，无法证明服务端实际推理模型身份。

## 致谢与开源许可

本项目采用 [MIT License](LICENSE) 开源发布。按上游 MIT 署名要求完整致谢以下项目：

> 原作 — [Codex TokenY1 Usage Meter](https://github.com/yydmw7/codex-tokeny1-meter) by **yydmw7**  
> 二次开发参考 — [Astra Take Me Away](https://github.com/zhaotingding/Astra_Take_me_away) by **zhaotingding**  
> 指纹算法与参考库 — [Dubias / lmfpd](https://github.com/Ikaleio/dubias) by **Ikaleio**（`worker/vendor/lmfpd-sdk.mjs` 源自 npm `lmfpd-sdk@0.4.0`，完整许可保留于 [worker/vendor/LICENSE.lmfpd](worker/vendor/LICENSE.lmfpd)）
