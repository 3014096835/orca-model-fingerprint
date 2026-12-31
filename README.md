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

## 隐私与判定边界说明

- 插件不采集任何遥测或用户聊天正文，不读取 Codex `auth.json` 正文，不搭建任何反代/中转服务；
- 独立抽测会向你选择的通道发送 3 道纯数字取样题并消耗对应账号或 API 额度；
- 数字指纹排名仅反映独立采样在参考库内的相对相似度，仅供参考，无法证明服务端实际推理模型身份。

## 致谢与开源许可

本项目采用 [MIT License](LICENSE) 开源发布。按上游 MIT 署名要求完整致谢以下项目：

> 原作 — [Codex TokenY1 Usage Meter](https://github.com/yydmw7/codex-tokeny1-meter) by **yydmw7**  
> 二次开发参考 — [Astra Take Me Away](https://github.com/zhaotingding/Astra_Take_me_away) by **zhaotingding**  
> 指纹算法与参考库 — [Dubias / lmfpd](https://github.com/Ikaleio/dubias) by **Ikaleio**（`worker/vendor/lmfpd-sdk.mjs` 源自 npm `lmfpd-sdk@0.4.0`，完整许可保留于 [worker/vendor/LICENSE.lmfpd](worker/vendor/LICENSE.lmfpd)）
