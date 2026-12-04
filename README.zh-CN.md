<div align="center">

<img src="assets/logo.svg" width="72" alt="Front Build logo">

# Front Build (`frontbuild`)

**让 AI 做出商业级前端界面——直接说人话，由插件自动完成风格定调、真实截图盲审与逐轮精修**

支持 **Antigravity · Claude Code · Codex** ｜ **TypeScript / Node.js · 无需 Python** ｜ **Windows · macOS · Linux**

[English](./README.md) · **简体中文**

</div>

---

## 为什么用 Front Build？

让 AI 直接“优化一下页面”，最容易遇到四个问题：

| 常见痛点 | Front Build 怎么解决 |
| :--- | :--- |
| **写出来全是 AI 模板脸** | 改代码前先定审美基准：新建项目会先帮你梳理产品定位，再弹出真实风格样稿卡片让你挑定视觉方向，之后全流程严格照此执行。 |
| **AI 自己改自己夸，评分注水** | **真机隔离盲审**：截完真实页面后匿名打包送审，评审看不到源码、历史分和目标分，只看实机截图与客观测量数据打分。 |
| **改一个小地方全站重跑太慢** | **按改动范围智能复拍**：改了哪几屏只重拍哪几屏，没动且已达标的页面直接复用上轮结果。 |
| **还要背命令、记参数** | **纯自然语言交互**：像和设计师聊需求一样直接表达想法，AI 自动理解并执行全流程。 |

---

## 快速安装（30 秒装好）

> 仓库包含编译好的 `dist/` 和启动器 `bin/run-node.cjs`。安装 Node.js >= 20 后即可启动 MCP 服务，无需在插件目录执行 `npm install`。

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

## 支持边界

| 项目 | 要求或行为 |
| --- | --- |
| 运行环境 | 需要 Node.js >= 20。零运行时依赖的保证仅适用于 MCP 服务。 |
| Tier 0 判定 | 优先识别受支持的原生运行器（Tier 1）。其余项目满足以下任一条件即为 Tier 0：没有 `package.json`，或检测到的路由和 HTML 入口各自最多 3 个且没有 SPA 路由器。 |
| Tier 2 夹具 | 目标项目需要安装 Playwright 及其 Chromium 浏览器。 |
| 归档 | 如果工作流未选择自动归档，须由用户明确选择归档后才会更新基线。 |

## 怎么用？直接说人话

直接把你的想法告诉 AI 即可：

- **只看体检报告，先别改代码**：
  > “用 frontbuild 帮我体检一下当前前端页面，顺便测下弹窗和键盘焦点，只出报告别改代码”
- **存量项目全自动打磨**：
  > “用 frontbuild 帮我优化当前页面的视觉层次和设置弹窗动画，直接跑完达标再告诉我”
- **全新建站 / 彻底大改版**：
  > “用 frontbuild 从零做一个面向开发者的极简可观测性控制台，先帮我梳理定位并选风格卡片”
- **接着上次继续修 / 收官定点复拍**：
  > “用 frontbuild 接着上次的进度继续修” / “就改了设置页深浅两屏，用 frontbuild 复拍对比一下收尾”

---

## 你会经历怎样的体验？

1. **自动识别项目并保护未提交改动**
   开跑前自动匹配项目现有的测试与预览方式，并对你工作区里尚未提交的改动做快照保护，确保优化过程不误伤已有代码。
2. **按需定风格基线**
   当需求涉及视觉美感、全新建站或大改版时，会先对齐目标用户、核心场景和配色字体，并渲染真实 HTML 样稿供你选卡拍板；如果只测交互、动效或可用性，则自动跳过风格定调，直接开测。
3. **真机截屏 + 盲审出报 + 逐轮精修**
   自动打开真实页面抓取多屏截图并按需实测交互与动效；每轮都会给你一份包含实机图、量化评分和具体修改清单的图文报告，并自动只重拍受改动影响的页面。
4. **干净收官**
   归档时合并最终设计基线并清理中间轮次产物。仅在你明确要求时才执行本地提交。

---

## 四个平等审查维度（按需任选，无必选项）

四个维度完全平等、全部可选——你可以只做其中某一项专项检查，也可以按需求自由组合：

| 维度 | 帮你查什么 | 你怎么一句话触发 |
| :--- | :--- | :--- |
| **视觉审美** | 构图节奏、留白比例、字号层级、深浅主题统一，以及裁切/遮挡/裂图/对齐等页面细节瑕疵 | “优化视觉层次，顺便修下页面布局细节问题” |
| **交互与无障碍** | 弹窗焦点流转、防误关、`Esc` 关闭层级、快速重开与可访问性 | “只帮我测下弹窗 / 抽屉 / 表单 / 键盘无障碍” |
| **动效流畅度** | 进退场过渡是否卡顿掉帧、布局抖动及减弱动态模式兼容 | “只帮我检查下过渡动画和流畅度” |
| **真实任务可用性** | 不看说明能否顺利走完主流程、校验提示、错误恢复与操作负担 | “帮我跑一遍创建 / 设置主流程好不好用” |

> **轻量单跑**：只提到交互、动效或任务流时，只运行对应专项维度，自动跳过审美定调，直奔实测出报。

---

<details>
<summary><b>进阶：双层 MCP 架构、开发构建与内置来源台账</b></summary>

### 双层 MCP × Workflow 架构
- **Layer 1 · 薄 MCP 网关（`dist/mcp/server.js`，经 `bin/run-node.cjs` 启动）**：零运行时依赖，仅暴露 6 个粗粒度工具以保护宿主上下文：
  - `frontbuild_session`：项目定档、脏文件锁定与会话初始化/导入
  - `frontbuild_anchor`：全新项目梳理（`brief` / `design_search` / `concept_seed` / `visual_picker` / `freeze`）
  - `frontbuild_capture`：第 2 轮+ 动态剪枝、双泳道夹具抓取、PNG 体检与盲审匿名出包
  - `frontbuild_judge`：收口 Beat 1 / 源码溯源 / 视觉盲审结果并确定性算分出报
  - `frontbuild_fix_gate`：Wave A/B 互斥文件所有权校验、Fast Gate 与脏保护复检
  - `frontbuild_finish`：Spot-Verify 定点复拍签收与加锁原子归档
- **Layer 2 · TypeScript 引擎与管线（`src/workflows/` + `src/engine/`）**：纯 Node.js 标准库实现 PNG 解码像素 Diff、算分停线、BM25 设计检索引擎、脏保护与三段式报告渲染。
- **并行子代理编排（`skills/frontbuild/roles/`）**：内置 `fix_worker.md` 与各维度独立角色契约，支持 Wave A/B 互斥文件并发修改与多切片并发盲审。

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
| `skills/frontbuild/rubrics/visual/` | `impeccable/{craft-floor,polish}` + `interface-review` | 视觉美学评审标尺 |
| `skills/frontbuild/rubrics/micro/` | `web-design-guidelines` + `break-ui` | 细节找茬评审标尺 |
| `skills/frontbuild/rubrics/lifecycle/` | `better-accessibility` + `accessibility-engineering` + `state-machine` | 交互生命周期与无障碍标尺 |
| `skills/frontbuild/rubrics/motion/` | `review-animations` + `animation-performance` + `vercel-react-best-practices` | 动效与流畅度排查标尺 |
| `skills/frontbuild/rubrics/usability/` | `impeccable/critique-rubric` | 任务可用性与认知负荷标尺 |

</details>
