<div align="center">

<img src="assets/logo.svg" width="72" alt="Front Build logo">

# Front Build (`frontbuild`)

**让 AI 做出商业旗舰级前端界面——先选定视觉风格，再做隔离实机盲审与极速精修**

支持 **Antigravity · Claude Code · Codex** ｜ **Windows · macOS · Linux** ｜ 零常驻进程 · 零 `pip` 依赖 · 开箱即用

</div>

---

## 为什么用 Front Build？

让 AI 直接“优化一下页面”，最容易踩四个坑：

| 常见痛点 | Front Build 怎么解决 |
| :--- | :--- |
| **写出来全是 AI 模板脸** | 改代码前先走**「风格铆钉」**：可视选卡定下唯一美学锚点 `style_anchor.md`，再动工不跑偏。 |
| **AI 自己改自己夸，评分注水** | 评审席位物理**冷启动盲审**：评委看不到源码、历史分和目标分，只看实机截图与客观测量数据打分。 |
| **改一个按钮全站慢重拍** | **复杂度自动分档 + 双泳道并发 + 增量剪枝**：改哪几屏重拍哪几屏，未变达标屏直接复用上轮基准。 |
| **跑完留下一堆截图与脏文件** | 自动**保护会话前未提交改动**；收官合并唯一活规格并清光过程垃圾，绝不擅自 `git push`。 |

---

## 快速安装（30 秒装好）

### 方式 1：Antigravity 插件直装（推荐）
```bash
agy plugin install https://github.com/Aoike123/front-build
```
或直接克隆到你的插件目录（安装后重开对话即可识别唯一 `frontbuild` Skill）：
- **Windows**：`git clone https://github.com/Aoike123/front-build.git "%USERPROFILE%\.gemini\config\plugins\front-build"`
- **macOS / Linux**：`git clone https://github.com/Aoike123/front-build.git ~/.gemini/config/plugins/front-build`

### 方式 2：Release 离线直装包（断网 / 免拉取二进制）
前往 [Releases](https://github.com/Aoike123/front-build/releases/latest) 下载对应系统的压缩包（已内嵌对应平台 `impeccable` 引擎），解压到插件目录使 `plugin.json` 位于根目录即可：
- **Windows (x64)**：`front-build-v*-windows-x64.zip` → `%USERPROFILE%\.gemini\config\plugins\front-build\`
- **macOS (Apple Silicon / Intel)**：`front-build-v*-darwin-arm64.tar.gz` / `darwin-x64.tar.gz` → `~/.gemini/config/plugins/front-build/`
- **Linux (x64 / arm64)**：`front-build-v*-linux-x64.tar.gz` / `linux-arm64.tar.gz` → `~/.gemini/config/plugins/front-build/`
- **轻量跨平台包**：`front-build-v*-portable.zip`（首次走新建站视觉选卡时自动下载并校验本平台引擎）

### 方式 3：Claude Code / OpenAI Codex
仓库已内置 `.claude-plugin/plugin.json` 与 `.codex-plugin/plugin.json`，将插件指向本仓库目录即可原生加载 `./skills/frontbuild/SKILL.md`。

---

## 上手即用：用「后缀分路」跳过啰嗦问询

安装后，在目标前端项目中直接用 **`frontbuild <后缀> [修饰符]`** 即可按需直达对应工作流，无需每回从头答三轮对齐问题：

| 后缀 | 适用场景 | 开场问询 | 默认动作 |
| :--- | :--- | :--- | :--- |
| **`audit`** | 只体检不改码（纯出图盲审报告） | **0 问询** | 自动定档 → 抓图 → 1 轮 `P1+P2` 出报结束 |
| **`polish`** | 存量项目日常多轮精修 | **最多 1 次确认**（写清范围或加 `--auto` 则 **0 问询**） | 抓图 → `P1+P2` 精修闭环（上限 3 轮 / `≥ 9.50`）→ 归档 |
| **`new`** *(或 `redesign`)* | 全新页面 / 彻底重塑视觉风格 | **仅问设计简报**（跳过工具参数拷问） | 完整视觉抽牌选卡 → 建夹具 → 精修闭环 → 归档 |
| **`resume`** | 续跑已有 `.frontbuild/` 基线或未完路线图 | **0 问询** | 秒级校验锚点 → 直奔第 3 阶段增量轮次 |
| **`spot`** | 尾声定点复拍签收 | **0 问询** | 可选修剩余小项 → `spot_verify` 出前后对比图 |
| **`anchor`** | 只定设计规范，不动业务也不盲审 | 仅选卡拍板 | 产出 `DESIGN.md` + 冻结 `style_anchor.md` 结束 |

### 常用内联修饰符（按需拼接）
- **`+p3` / `+p4` / `+p5` / `+all`**：在默认 `P1+P2` 上叠加交互无障碍（P3）、动效（P4）、可用性（P5）
- **`r=2` / `r=inf`**：指定轮数上限（`inf` 带 2 轮平台熔断）
- **`strict` / `target=9.2`**：改为全屏逐屏达标 / 自定义目标分（默认总均分 `9.50`）
- **`--auto`**：全自动零问询模式（跳过提案确认与轮间停顿，仍严格保护未提交脏文件且绝不 `git push`）
- **`tier=0\|1\|2`**：手动指定夹具档位（不加则自动识别）

### 直接复制开跑示例
- **只看 1 轮体检报告（0 问询）**：`frontbuild audit` 或 `frontbuild audit +p3 +p4`
- **存量项目全自动打磨（0 问询）**：`frontbuild polish --auto 重点优化设置弹窗与深浅对比度`
- **全新建站先选风格卡片**：`frontbuild new 做一个面向开发者的极简可观测性控制台`
- **接着上次基线继续修**：`frontbuild resume`
- **收官只复拍几个改动屏**：`frontbuild spot 03-settings-dark,04-settings-light`

---

## 你会经历怎样的使用流程？

整个过程分 4 个清晰阶段，你只需在关键节点拍板：

1. **快扫定档（带后缀直接跳过问答）**
   AI 自动识别项目框架、测试底座（`Tier 0 / 1 / 2`）并快照保护你未提交的本地改动；若使用了 `audit` / `resume` / `spot` / `--auto` 则 **0 问询直跑**，仅在无后缀且意图不明确时才用 2–3 个问题对齐范围、席位与目标分。
2. **选卡定风格（若尚无审美锚点）**
   新建站或大改版时，会用真实渲染样稿开启可视化选卡看板，让你直观挑定配色、字体与质感基调，冻结为 `style_anchor.md`。
3. **自动抓图 + 盲审出报 + 精修闭环**
   每一轮你都会收到一份**三段式图文报告**：
   - **一、评审基准**：本轮实际参照的审美宪章、Rubric 规则与权重；
   - **二、实机截图与量化分**：`carousel` 轮播实机图 + 逐屏得分 + 跨端/深浅对比偏差预警；
   - **三、下轮改造路径**：按 `P0 / P1 / P2` 列清具体源码位置与可执行方案。
   > 收官前只剩 1–2 个小问题时，可直接走 **Spot-Verify 定点复拍**，只重拍修改屏并出 Before/After 对比卡，确认即可收工。
4. **干净收官**
   最后跑一次完整终验门禁，自动把本轮改动写回活规格 `baseline/spec.md`、删光中间轮次临时截图与垃圾文件；若你授权提交，才按职责分批本地 `git commit`（绝不 `git push`）。

---

## 核心特性

### 1. 五个审查席位，选几个做几个
默认推荐**轻快双盲 `P1 + P2`**，复杂场景按需叠加，未选席位零运行开销：

| 席位 | 审什么 | 适合什么时候开 |
| :--- | :--- | :--- |
| **P1 视觉美学**（默认） | 构图节奏、留白、字号层级、质感与深浅主题一致性 | 所有前端页面 |
| **P2 微件找茬**（默认） | 裁切、遮挡、溢出、裂图、文案泄露、对齐与细节瑕疵 | 所有前端页面 |
| **P3 交互与无障碍** | 弹窗焦点进出、防拖拽误关、`Esc` 层级、快速重开、WCAG 扫描 | 有复杂弹层 / 抽屉 / 表单时 |
| **P4 动效流畅度** | 帧率 / LoAF 卡顿、非合成属性扫描、5 帧轨迹与 `reduced-motion` | 有转场、弹窗动画或微交互时 |
| **P5 真实任务可用性** | 无文档零配置跑通核心流程、草稿校验、错误恢复与认知负荷 | 有多步创建、设置流或复杂向导时 |

### 2. 按项目复杂度自动分档，跑得快还不卡
- **Tier 0（静态页 / 原型 ≤ 6 屏）**：直接复用本地预览或单文件快拍，零重型脚手架。
- **Tier 1（已有 Playwright Test / Storybook / Vitest Browser）**：直接挂载项目原生测试运行器，无缝白嫖你原有的 `webServer`、并发 Worker、MSW 与登录态。
- **Tier 2（无现成测试底座的中大型 SPA）**：单次拉起共享预览服务，走**双泳道调度**——**Lane A** 有界并发池独立上下文抓图/交互/流程（单屏偶发失败自动重试且不炸全批）；**Lane B** 独占串行跑动效采样，互不抢 CPU。
- **第 2 轮起自动增量剪枝**：只重拍受改动影响的屏幕并把未变达标屏 Carry-Forward；一旦修改公共样式/Token 或审美宪章，自动安全回退全量重检。

---

## 环境要求与常见问题

- **基础运行环境**：Python `3.8+`（纯标准库，**无需 `pip install`**）。
- **浏览器抓图环境**：仅在需要实机截图/探针时需目标项目或环境具备 Node.js 与 Playwright（若已有 `playwright` / `@playwright/test` 直接复用）。
- **语言说明**：Skill 内部调度提示词已采用精简英文以降低上下文 Token 占用，所有对外交互、提案与图文报告仍自动跟随你的提问语言输出。

<details>
<summary><b>常见问题（点击展开）</b></summary>

1. **会弄乱我工作区里还没提交的代码吗？**
   不会。开局会自动记录 `git status` 脏文件快照，并发改码严格锁定白名单路径，校验发现触碰会话前脏文件会立即拦截。
2. **项目里已经有很成熟的截图脚本或 E2E 用例，要推倒重写吗？**
   不需要。Tier 1 可直接用薄适配器挂接现有 Playwright 测试，或输出符合 `evidence_manifest.schema.json` 的清单即可接入盲审。
3. **每次都要开齐 P1–P5 吗？**
   强烈建议不要。日常用 `P1 + P2` 最快最准；只在涉及对应交互、动画或核心任务流时再按需加选 `P3 / P4 / P5`。
4. **为什么动效测试（P4）不跟截图一起并发跑？**
   并发截屏会抢占 CPU 与渲染管线，容易给动效帧率测试制造假卡顿。Front Build 强制等并发池全部关闭后，再单独独占 CPU 跑 P4。

</details>

<details>
<summary><b>进阶：引擎 CLI 与内置参考来源台账（供开发者排查或脚本调用）</b></summary>

```bash
# 查看引擎 CLI 全部子命令
python skills/frontbuild/engine/cli.py --help

# 扫描目标仓库复杂度档位与原生测试能力
python skills/frontbuild/engine/cli.py detect-tier "<target_project>"

# 合并局部重采清单与 Carry-Forward 基准清单
python skills/frontbuild/engine/cli.py merge-manifest "<prev_manifest.json>" "<partial_manifest.json>"

# 一键导入既有历史基线资产
python skills/frontbuild/engine/cli.py import-legacy \
  "<target_project>" \
  "<path/to/style_anchor.md>" \
  --baseline-doc-path "<path/to/baseline_spec.md>" \
  --shots-dir "<path/to/baseline-shots>"
```

| 内部路径 | 来源 | 职责 |
| :--- | :--- | :--- |
| `skills/frontbuild/anchor/impeccable/` | `impeccable` v4.12.0 | 前置风格铆钉引擎（`concept-seed` / `serve-question` / `shot`） |
| `skills/frontbuild/anchor/ui-ux-pro-max/` | `ui-ux-pro-max` | 前置行业配色、字体与 UX 规则检索底座 |
| `skills/frontbuild/rubrics/visual/` | `impeccable/{craft-floor,polish}` + `interface-review` | P1 视觉美学评审标尺 |
| `skills/frontbuild/rubrics/micro/` | `web-design-guidelines` + `break-ui` | P2 微件找茬评审标尺 |
| `skills/frontbuild/rubrics/lifecycle/` | `better-accessibility` + `accessibility-engineering` + `state-machine` | P3 交互生命周期与无障碍标尺 |
| `skills/frontbuild/rubrics/motion/` | `review-animations` + `animation-performance` + `vercel-react-best-practices` | P4 动效与 LoAF 排查标尺 |
| `skills/frontbuild/rubrics/usability/` | `impeccable/critique-rubric` | P5 任务可用性与认知负荷标尺 |

</details>
