<p align="center">
  <img src="../../apps/desktop/icon.svg" width="80" height="80" alt="Verre 图标">
</p>

<h1 align="center">Verre Handoff</h1>

<p align="center">
  在同一段对话里切换电脑上已经装好的编程代理。
</p>

<p align="center">
  <a href="#相对上游的改动"><strong>相对上游的改动</strong></a> ·
  <a href="#安装">安装</a> ·
  <a href="../remote.md">远程访问</a> ·
  <a href="../ARCHITECTURE.md">架构说明</a> ·
  <a href="../../CONTRIBUTING.md">参与贡献</a>
</p>

<p align="center">
  <a href="../../README.md">English</a> ·
  <strong>简体中文</strong> ·
  <a href="README.zh-Hant.md">繁體中文</a> ·
  <a href="README.ja.md">日本語</a> ·
  <a href="README.ko.md">한국어</a> ·
  <a href="README.es.md">Español</a> ·
  <a href="README.de.md">Deutsch</a> ·
  <a href="README.fr.md">Français</a>
</p>

<p align="center">
  <img src="../images/zh/hero.webp" width="100%" alt="T3 Chat 深色主题下的 Verre，展示 Codex 会话与工具日志">
</p>

**Verre Handoff** 是 [EveningStudy/verre](https://github.com/EveningStudy/verre) 的衍生分支，保留原项目的轻量原生界面，内置 **22 个编程代理入口**，包括 Claude Code、Codex、Pi 和 19 个 ACP 预设，也支持自定义 [Agent Client Protocol](https://agentclientprotocol.com)（ACP）代理。这个分支的主要新增能力是让多个原生代理接续同一段对话。

## 为什么叫「玻璃」

- **保留原生代理行为。** 普通消息直接交给选中的原生代理，继续使用它自己的指令、配置、hooks、skills、工具、MCP 和登录状态。原始通信日志可随时查看。主动跨代理接续时，可以带上经过筛选的对话上下文。
- **原生轻量体验。** 单 Rust 核心（约 14 MB）搭配系统 WebView（空闲内存约 40 MB，无 Electron 与 Node），内置只读 Git Diff、10 套可定制主题、可选离线语音输入和 8 种界面语言。
- **零侵入，退出即净。** 所有自身数据只写在 `~/.verre`（可用 `VERRE_HOME` 改目录），只读打开各家历史库，绝不往项目里塞隐藏配置，退出时清理整棵子进程树；删掉应用和 `~/.verre` 即彻底卸载。
- **跨代理同一侧边栏。** 统一浏览 Verre、官方桌面端和 CLI 的本地会话，支持中英文全文检索，并直接点开代理调用产生的关联子会话（例如 Claude Code 启动的 `codex exec`）。
- **手机与网页私密远控。** 默认监听本机回环地址，也可按需通过 Tailscale Serve、自备 HTTPS 反代或局域网直连配对，随时审批权限并中途插话。

## 相对上游的改动

对照基线是此分支实际合入的上游 [Verre v0.5.1](https://github.com/EveningStudy/verre/tree/223dd7d47eeedfbf2df0ffa397ccededce1f8177)。这里汇总分支当前保留的全部主要新增和优化。[查看完整代码差异](https://github.com/VirgoooooX/verre/compare/223dd7d47eeedfbf2df0ffa397ccededce1f8177...main)。

### 跨代理接续

- **在同一段对话里切换代理。** 在输入框选择目标代理和模型，发送下一条消息即可接续。对话地址、草稿和侧栏入口保持稳定。服务端按需创建或恢复目标原生会话，切回时优先复用之前的可写会话。导入的只读历史可以作为接续起点，并关联一段新的可写会话。
- **按预算增量交接上下文。** 优先携带最近、仍相关的消息、决定和工具结果，为当前请求预留空间，过滤疑似凭据，并排除历史附件、原始工具载荷和隐藏推理。目标历史里仍有交接标记时，可以跳过已传递的内容。
- **保留接续记录。** 服务端持久化会话组和投递回执，重试时可恢复已确认的投递结果，避免重复发送。合并时间线展示交接分隔线和可展开的多代理活动，原生会话视图保留原始转录。正在运行的回合、待审批、队列消息或活跃的 Codex 目标可以阻止切换。
- **交接由用户发起。** 切换时，便携上下文会随用户下一条消息发给目标代理。ACP 和 Pi 需要先发送一条普通消息完成交接，再执行原生斜杠命令。[接续流程与边界](../harness-handoff.md)。

### 原生代理、命令和额度

- **Pi 直连。** 用本机的 `pi --mode rpc` 接入原生 Pi，取代上游的 `pi-acp` 预设。读取原生会话及当前分支，支持恢复会话、展示工具调用和推理、从已完成回合分叉、克隆完整会话及压缩上下文，并沿用 Pi 自身的模型和设置。
- **原生命令和技能发现。** Codex 技能来自原生目录，并通过专用技能输入传递。ACP 和 Pi 显示各自运行时公布的命令。Codex 输入框接入 `/model`、`/usage-limits`、`/goal`、`/feedback`、`/plan`、`/diff`、`/fork` 和 `/compact`。反馈上传需单独确认。`/status` 可查看当前会话状态和可用用量。
- **跟随模型查看额度。** Antigravity 通过原生 `/usage` 限频刷新并缓存额度，详情区分 Gemini 与 Claude/GPT 池，输入框跟随所选模型展示对应额度。Codex 支持按需读取原生账户额度，具体数值取决于运行时报告。

### 输入框、默认配置和移动端布局

- **统一代理和模型选择器。** 新建和已有对话共用支持搜索、跨代理收藏、推理与权限配置的选择器。切换时输入框位置保持稳定。模型按系列显示图标，支持 Gemini、Claude、GPT、DeepSeek、Qwen、Kimi、GLM、MiniMax、Llama、Mistral 等，无法识别的系列沿用运行入口图标。
- **显式管理会话默认值。** 可以按代理设置默认模型和支持的选项，按模型保存推理档位。新会话优先采用本次显式选择，其次是项目权限覆盖和代理默认值。未设置的项沿用原生默认，会话恢复后保留自己的选择。
- **移动端可见额度和精简模型标签。** 直接显示短周期和周额度百分比，更窄的屏幕上下排列，点开可看上下文使用量及重置时间。模型名称居中显示，推理和权限在菜单内调整。

### 项目、搜索和侧栏

- **按项目聚焦。** 侧栏可切换到单个项目并记住选择。命令面板默认跟随项目搜索，也可切回全局，在命令面板新建会话时沿用所选项目。桌面侧栏支持拖动或键盘调整宽度、记住宽度及双击复位。
- **项目图标。** 自动发现项目里的 favicon 或标志，也可搜索项目图片或选择本地文件。侧栏、项目选择器和会话标题可显示同一项目图标。项目内图片搜索和读取受工作区边界约束。
- **会话组角标。** 同一组接续会话按统一入口计算未读或待审批角标。从托盘恢复窗口时重新应用当前角标。

### 活动、历史和稳定性

- **统一活动摘要。** 原生与合并时间线都可折叠中间推理和工具调用，统计去重后的改动文件和失败步骤，并保持当前活动可见。失败数使用低不透明度的红色，浅色 40%、深色 38%。计时跟随当前回合，向上加载历史时保留阅读位置。
- **更清楚的子会话跟踪。** Codex 协作活动显示更清晰的操作名和角色。子会话关联利用原生 ID、启动回执和提示词证据，改进 Antigravity 并行子代理及 Pi CLI 子会话的识别。新发生的异步子任务能显示运行状态，结束后跟随状态更新。Antigravity 只为准备配置而生成的空会话从历史列表过滤。
- **更新更及时的原生历史。** 打开导入的桌面会话或子会话时按需刷新原生转录。Antigravity 复用已经扫描的日志内容并感知新提交的步骤。Codex 历史能恢复受支持的图片附件和协作活动。
- **检查能力和交互稳定性。** 已发送图片可点开查看大图，Windows Markdown 文件链接可正确处理盘符，大文件工具差异显示真实变更块和增删行数。审批处理可以避开发送操作的等待，Codex 原生回退和选项更新会同步会话状态。

### 局域网和 Android

- **可选的局域网直连。** 允许主机在私有 IPv4 地址上开启监听并记住设置。仍需一次性配对，服务端检查请求的 Host 和 Origin。局域网 HTTP 未加密，适合可信的本地网络。[远程访问指南](../remote.md)。
- **Android 客户端。** 使用系统 WebView 打开已配对主机的界面，支持配对链接、左缘滑开会话抽屉、返回键处理和附件选择。局域网连接可记住配对，凭据由 Android Keystore 加密，并限定在对应主机来源。[Android 使用与构建](../../apps/android/README.md)。

### 打包和回归覆盖

- 桌面客户端使用 **Verre Handoff** 产品名和独立应用标识，更新检查指向分支仓库的 Releases。Android 从 Rust 工作区版本生成应用版本。
- 新增接续和大文件差异测试，补充原生协议夹具，以及桌面和移动端的模型选择器、时间线、项目和侧栏浏览器场景。分支还更新了界面翻译和 README 截图，并移除了上游定时 ACP 注册表漂移检查及配套脚本。

## 界面一览

**10 套内置与自定义主题**

![外观设置页展示全部 10 套内置主题](../images/zh/themes.webp)

<details>
<summary>展开更多截图：原始通信日志、权限审批、关联子会话与手机端</summary>

#### 原始通信日志与启动命令行

![Codex 会话旁展开的原始通信日志面板](../images/zh/raw-log.webp)

#### 权限审批卡片与暖白纸感主题

![Devin 权限请求与暖白纸感浅色主题](../images/zh/permission.webp)

#### Claude Code 发起的关联子会话

![Claude Code 会话右侧展开的 Codex 子会话](../images/zh/linked-child.webp)

#### 手机与网页远程审批

<p align="center">
  <img src="../images/zh/phone.webp" width="300" alt="手机端布局中的交互式选项卡片">
</p>

</details>

## 支持的代理

Verre 直接按各家官方协议拉起代理，并完整保留你本机的配置、登录态与可用功能：

| 代理 | 接入协议 | 完整保留的本机配置 |
|---|---|---|
| **Claude Code** | `claude -p`（双向 `stream-json`） | `CLAUDE.md`、hooks、skills、插件、MCP、登录态 |
| **Codex** | `codex app-server` | `~/.codex/config.toml`、ChatGPT / API 登录、自定义网关、MCP |
| **Pi** | `pi --mode rpc` | Pi 自身的设置、模型、登录、扩展和原生会话 |
| **19 个内置 ACP 代理**<br>Cursor、Antigravity、Gemini CLI、GitHub Copilot、DeepSeek Harness、Grok、OpenCode、Cline、CodeBuddy / WorkBuddy、Qwen Code、Kimi Code、Kiro、Devin、Goose、Factory Droid、Amp、Auggie、Mistral Vibe、Kilo | 官方 ACP（`acp` / `--acp` / `--profile acp`） | 各代理自身的工具、设置与认证状态 |
| **自定义 ACP** | 任意 stdio ACP 命令 | 在**设置 → 代理**中自行添加 |

## 安装

可按[下文的源码构建步骤](#从源码构建)构建 Verre Handoff。若有发布产物，可在 [Verre Handoff Releases](https://github.com/VirgoooooX/verre/releases) 查看。原版产物见[上游 Releases](https://github.com/EveningStudy/verre/releases)。

桌面构建支持以下形式：

- **Windows：** NSIS 安装包（`*-setup.exe`）与独立 `verre` CLI。
- **macOS：** Apple Silicon 与 Intel 版本的 `.dmg` / `.app` 与 `verre` CLI。
- **Linux：** `.deb` 与 `.AppImage`（x86_64）及 `verre` CLI。

本地构建未使用平台代码签名时，系统可能提示验证：

- **Windows SmartScreen：** 点击**更多信息** → **仍要运行**。
- **macOS Gatekeeper：** 如提示未验证开发者，在终端运行 `xattr -cr "/Applications/Verre Handoff.app"`。

### 无窗口模式（Headless）

不启桌面窗口，直接在浏览器里使用同一个本地核心：

```sh
verre serve --open
```

常用命令：`verre agents`、`verre threads`、`verre show <thread-id>` 与 `verre probe`。开始前请确保本机已装好并登录至少一个受支持的代理。

## 从源码构建

需要稳定版 Rust（见 [rust-toolchain.toml](../../rust-toolchain.toml)）、Node.js 24 与 pnpm 10（Linux 系统依赖见 [docs/desktop.md](../desktop.md)）。

```sh
# 1. 构建 Web 界面（编译期自动内嵌进 Rust 核心）
pnpm --dir apps/web install --frozen-lockfile
pnpm --dir apps/web build

# 2. 打包桌面客户端（或仅编译下方的无窗口 CLI）
cd apps/desktop
pnpm dlx @tauri-apps/cli build

# 仅编译无窗口 CLI
cargo build --release -p verre-cli --features claude,codex,acp,antigravity-store
./target/release/verre serve --open
```

提交 PR 前请确认以下检查全部通过：

```sh
pnpm --dir apps/web check:i18n
pnpm --dir apps/web typecheck
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

## 文档

- [跨代理接续](../harness-handoff.md) — 原生会话复用、上下文选择、投递回执与适用边界（英文）
- [Android 客户端](../../apps/android/README.md) — 手机配对、页面导航和 APK 构建（英文）
- [远程访问指南](../remote.md) — Tailscale Serve、HTTPS 反向代理与配对权限边界
- [架构说明](../ARCHITECTURE.md) — 核心设计、目录结构与可验证测试（英文）
- [WebSocket / RPC 协议](../API.md) — 前后端通信接口契约（英文）
- [桌面端说明](../desktop.md) — Tauri 2 构建、多平台打包与图标生成（英文）
- [安全与数据边界](../../SECURITY.md) — 脱敏规则、存储清单与漏洞反馈（英文）
- [Antigravity 说明](../agents/antigravity.md) & [验收清单](../ACCEPTANCE.md)（英文）

## 致谢

- [T3 Code](https://github.com/pingdotgg/t3code) — 界面与交互设计基准；遵循 MIT 许可移植的展示层组件列于 [THIRD_PARTY_NOTICES.md](../../apps/web/THIRD_PARTY_NOTICES.md)。
- [Agent Client Protocol](https://agentclientprotocol.com) — 让单个客户端统一接入各类编程代理。
- [LINUX DO](https://linux.do/)

## 许可证

[MIT](../../LICENSE)
