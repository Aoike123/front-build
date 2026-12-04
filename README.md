<div align="center">

<img src="assets/logo.svg" width="72" alt="Front Build logo">

# Front Build (`frontbuild`)

**让 AI 做出商业旗舰级前端界面——永远只说人话，由双层 TS MCP × Workflow 管线帮你完成风格梳理、隔离实机盲审与极速精修**

支持 **Antigravity · Claude Code · Codex** ｜ **纯 TypeScript / Node.js · 零 Python · 零运行时依赖** ｜ **Windows · macOS · Linux**

</div>

---

## 为什么用 Front Build？

让 AI 直接“优化一下页面”，最容易踩四个坑：

| 常见痛点 | Front Build 怎么解决 |
| :--- | :--- |
| **写出来全是 AI 模板脸** | 改代码前先走**「风格铆钉（`frontbuild_anchor`）」**：先梳理 `PRODUCT.md` 产品目标，再用可视化选卡定下唯一审美锚点 `style_anchor.md`。 |
| **AI 自己改自己夸，评分注水** | **物理冷启动盲审**：MCP 管线强制把图匿名打包，评委看不到源码、历史分和目标分，只看实机截图与客观测量数据打分。 |
| **改一个按钮全站慢重拍** | **复杂度自动分档 + 双泳道并发 + 动态增量剪枝**：改哪几屏重拍哪几屏，未变达标屏直接复用上轮基准。 |
| **还要用户背一堆命令行参数** | **全面去命令化**：你只管用大白话提需求，AI 自动翻译并调度后端 **6 个双层 MCP 管线工具**完成闭环。 |

---

## 快速安装（30 秒装好）

> 仓库已提交编译好的 `dist/` 与零依赖运行引导器 `bin/run-node.cjs`，安装后**无需 `npm install`、无需 Python**，开箱即用（仅需本机具备 Node.js）。

### 方式 1：Antigravity 插件直装（推荐）
```bash
agy plugin install https://github.com/Aoike123/front-build
```
或直接克隆到你的插件目录（安装后重开对话即可识别 `frontbuild` Skill 与 `frontbuild` MCP）：
- **Windows**：`git clone https://github.com/Aoike123/front-build.git "%USERPROFILE%\.gemini\config\plugins\front-build"`
- **macOS / Linux**：`git clone https://github.com/Aoike123/front-build.git ~/.gemini/config/plugins/front-build`

### 方式 2：Release 离线直装包（断网 / 免拉取二进制）
前往 [Releases](https://github.com/Aoike123/front-build/releases/latest) 下载对应系统的压缩包（已内嵌对应平台 `impeccable` 引擎），解压到插件目录使 `plugin.json` 位于根目录即可：
- **Windows (x64)**：`front-build-v*-windows-x64.zip` → `%USERPROFILE%\.gemini\config\plugins\front-build\`
- **macOS (Apple Silicon / Intel)**：`front-build-v*-darwin-arm64.tar.gz` / `darwin-x64.tar.gz` → `~/.gemini/config/plugins/front-build/`
- **Linux (x64 / arm64)**：`front-build-v*-linux-x64.tar.gz` / `linux-arm64.tar.gz` → `~/.gemini/config/plugins/front-build/`
- **轻量跨平台包**：`front-build-v*-portable.zip`（首次走新建站视觉选卡时自动下载并校验本平台引擎）

### 方式 3：Claude Code / OpenAI Codex
仓库已内置 `.claude-plugin/plugin.json`、`.codex-plugin/plugin.json` 与 `.mcp.json`，将插件指向本仓库目录即可原生加载 `./skills/frontbuild/SKILL.md` 与 TS 双层 MCP 服务。

---

## 怎么用？直接说人话（零命令记忆）

不用背任何后缀或参数，直接按你的真实想法和 AI 对话即可：

- **只看体检报告，先别改代码**：
  > “用 frontbuild 帮我体检一下当前前端页面，顺便测下弹窗和键盘焦点，只出报告别改代码”
- **存量项目全自动打磨**：
  > “用 frontbuild 帮我优化当前页面的视觉层次和设置弹窗动画，直接跑完达标再告诉我”
- **全新建站 / 彻底大改版**：
  > “用 frontbuild 从零做一个面向开发者的极简可观测性控制台，先帮我梳理定位并选风格卡片”
- **接着上次基线继续 / 收官定点复拍**：
  > “用 frontbuild 接着上次的基线继续修” / “就改了设置页深浅两屏，用 frontbuild 定点复拍对比一下收尾”

*(注：如果你习惯旧版短暗号，直接说 `frontbuild audit` / `frontbuild polish --auto` 等也依然兼容，只是不再要求记忆。)*

---

## 你会经历怎样的体验？

1. **进场定档 & 保护未提交改动**
   AI 调起 `frontbuild_session` 自动识别项目测试底座（`Tier 0 / 1 / 2`）并快照保护你本地未提交的文件。
2. **全新项目梳理 & 风格选卡（`frontbuild_anchor`）**
   新建站或大改版时，先帮你梳理目标用户与核心任务落盘 `PRODUCT.md`，检索行业配色与字体规则，再渲染真实 HTML 样稿弹窗让你挑定风格，冻结为纯审美宪章 `style_anchor.md`；存量精修则自动静默提炼。
3. **双泳道抓图 + 冷启动盲审 + 精修闭环**
   - 并发池抓图/测交互，再串行独占 CPU 测动画流畅度；
   - 每一轮你都会收到一份**三段式图文报告**（评审基准 + `carousel` 轮播实机图与量化分 + `P0/P1/P2` 源码级改造路径）；
   - 第 2 轮起自动增量剪枝，只重拍受改动影响的页面。
4. **干净收官**
   终验门禁通过后，自动把改动合回 `.frontbuild/baseline/spec.md`、清光中间轮次垃圾；仅在你明确授权后才执行本地 `git commit`（绝不 `git push`）。

---

## 五个审查席位（说人话自动按需开启）

默认启用**轻快双盲 `P1 + P2`**，你在对话里提到对应诉求时自动加开，未开席位零运行开销：

| 席位 | 审什么 | 你怎么一句话触发 |
| :--- | :--- | :--- |
| **P1 视觉美学**（默认） | 构图节奏、留白、字号层级、质感与深浅主题一致性 | 默认开启 |
| **P2 微件找茬**（默认） | 裁切、遮挡、溢出、裂图、文案泄露、对齐与细节瑕疵 | 默认开启 |
| **P3 交互与无障碍** | 弹窗焦点、防拖拽误关、`Esc` 层级、快速重开、WCAG 扫描 | “测下弹窗/抽屉/表单/键盘无障碍” |
| **P4 动效流畅度** | 进退场帧率 / LoAF 卡顿、非合成属性、5 帧轨迹与减弱动态 | “检查下过渡动画和流畅度” |
| **P5 真实任务可用性** | 无文档跑通核心流程、草稿校验、错误恢复与认知负荷 | “帮我跑一遍创建/设置主流程好不好用” |

---

<details>
<summary><b>进阶：双层 MCP 架构、开发构建与内置来源台账</b></summary>

### 双层 MCP × Workflow 架构
- **Layer 1 · 薄 MCP 网关（`dist/mcp/server.js`，经 `bin/run-node.cjs` 启动）**：零运行时依赖，仅暴露 6 个粗粒度工具以保护宿主上下文：
  - `frontbuild_session`：项目定档、脏文件锁定与会话初始化/导入
  - `frontbuild_anchor`：全新项目梳理（`brief` / `design_search` / `concept_seed` / `visual_picker` / `freeze`）
  - `frontbuild_capture`：第 2 轮+ 动态剪枝、双泳道夹具抓取、PNG 体检与盲审匿名出包
  - `frontbuild_judge`：收口 Beat 1 / 源码溯源 / P1 盲审结果并确定性算分出报
  - `frontbuild_fix_gate`：Wave A/B 互斥文件所有权校验、Fast Gate 与脏保护复检
  - `frontbuild_finish`：Spot-Verify 定点复拍签收与加锁原子归档
- **Layer 2 · TypeScript 引擎与管线（`src/workflows/` + `src/engine/`）**：纯 Node.js 标准库实现 PNG 解码像素 Diff、算分停线、BM25 设计检索引擎、脏保护与三段式报告渲染。

### 本地源码开发与测试（仅贡献者需要）
```bash
node bin/run-node.cjs --npm install
node bin/run-node.cjs --typecheck
node bin/run-node.cjs --build
node bin/run-node.cjs --test
```

### 内置参考来源
| 内部路径 | 来源 | 职责 |
| :--- | :--- | :--- |
| `skills/frontbuild/anchor/impeccable/` | `impeccable` v4.12.0 | 前置风格铆钉引擎（`concept-seed` / `serve-question` / `shot`） |
| `skills/frontbuild/anchor/ui-ux-pro-max/` | `ui-ux-pro-max` | 行业配色、字体与 UX 规则 CSV 数据底座（纯 TS BM25 检索） |
| `skills/frontbuild/rubrics/visual/` | `impeccable/{craft-floor,polish}` + `interface-review` | P1 视觉美学评审标尺 |
| `skills/frontbuild/rubrics/micro/` | `web-design-guidelines` + `break-ui` | P2 微件找茬评审标尺 |
| `skills/frontbuild/rubrics/lifecycle/` | `better-accessibility` + `accessibility-engineering` + `state-machine` | P3 交互生命周期与无障碍标尺 |
| `skills/frontbuild/rubrics/motion/` | `review-animations` + `animation-performance` + `vercel-react-best-practices` | P4 动效与 LoAF 排查标尺 |
| `skills/frontbuild/rubrics/usability/` | `impeccable/critique-rubric` | P5 任务可用性与认知负荷标尺 |

</details>
