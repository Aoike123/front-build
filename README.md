<div align="center">

<img src="assets/logo.svg" width="68" alt="Front Build logo">

# Front Build (`frontbuild`)

**单入口 · 前置风格铆钉 · OpenSpec 活规格增量 · 极速冷启动盲审 · 三端零脚本快速直装包**

</div>

`front-build` 将商业旗舰级前端 UI/UX 打造、前置风格铆钉、隔离夹具采录与多轮冷启动盲审打包为**标准插件直装包**（支持 **Windows / macOS / Linux** 三系统 + **Antigravity / Claude Code / Codex** 三宿主直装），**零 Sidecar、零常驻规则、零 MCP 进程、零 `pip` 依赖**，对外仅暴露唯一 1 个 `frontbuild` Skill。

---

## 快速直装（零安装脚本，开箱即用）

### 方式 1：Antigravity 直装（推荐）
```bash
agy plugin install https://github.com/Aoike123/front-build
```
或直接克隆到插件目录（Windows / macOS / Linux 通用）：
- **Windows**：`git clone https://github.com/Aoike123/front-build.git "%USERPROFILE%\.gemini\config\plugins\front-build"`
- **macOS / Linux**：`git clone https://github.com/Aoike123/front-build.git ~/.gemini/config/plugins/front-build`

### 方式 2：Release 三端离线直装包（断网/免工具链直接解压）
从本仓库 [Releases](https://github.com/Aoike123/front-build/releases/latest) 下载对应系统的直装包（已内置 SHA-256 校验通过的对应平台 `impeccable` 引擎），解压到插件目录使 `plugin.json` 位于根目录即可：
- **Windows (x64)**：`front-build-v*-windows-x64.zip` → `%USERPROFILE%\.gemini\config\plugins\front-build\`
- **macOS (Apple Silicon / Intel)**：`front-build-v*-darwin-arm64.tar.gz` / `darwin-x64.tar.gz` → `~/.gemini/config/plugins/front-build/`
- **Linux (x64 / arm64)**：`front-build-v*-linux-x64.tar.gz` / `linux-arm64.tar.gz` → `~/.gemini/config/plugins/front-build/`
- **跨平台轻量包**：`front-build-v*-portable.zip`（首次走 C 档风格铆钉时自动按 `engine-checksums.txt` 拉取并校验本平台引擎）

### 方式 3：Claude Code / OpenAI Codex 直装
根目录已内建 `.claude-plugin/plugin.json` 与 `.codex-plugin/plugin.json`，两宿主直接指向本仓库或解压目录即可原生识别唯一 `./skills/frontbuild/SKILL.md`。

---

## 核心设计哲学：双轨隔离（Dual-Track Isolation）

| 轨道 | 职责 | 信息边界 |
| :--- | :--- | :--- |
| **生产侧（OpenSpec Forward Track）** | 立项提案 → 风格铆钉 → 两拍零冲突改码 → 归档合主干 | 只沉淀高信噪比的有效增量（`baseline/spec.md` + `spec-delta.md` + 未清零缺陷与 `file:line`）；收官自动把实证通过的增量合并回写主规格并清光中间过程垃圾。 |
| **评审侧（Zero-Context Blind Audit）** | 两拍冷启动盲审（P1–P5） | **物理级真空隔离**：严禁喂入源码、`proposal`、`spec-delta`、`tasks`、轮次号、历史分数、目标分（如 `9.50`）与用户原话；只拿永恒 `style_anchor.md` + 当轮实机证据 + 精简本席位 Rubric 裸考。 |

---

## 五阶段工作流总览

1. **阶段 1 · 探索与立项**：快扫目标项目 + 自动记录开局 `git status` 脏快照 + 2–3 轮简洁对齐 → 输出 ≤12 行《变更提案 & 增量规格》（支持一键导入历史 R10 基准包）。
2. **阶段 1.5 · 前置「风格铆钉」**：三档分流冻结唯一纯美学宪章 `style_anchor.md`（A 档续跑 3 秒 `anchor-lint` 校验 / B 档存量提炼 / C 档完整复刻 R10 组合拳：`PRODUCT.md` → `ui-ux-pro-max` 底座 → `impeccable concept-seed` 抽牌吸收挑战者纪律 → `serve-question` 可视化决策看板选卡 → `shot` 原型实拍 → 冻结 `style_anchor.md`）。
3. **阶段 2 · 隔离夹具 & 任务拆单**：选几个席位做几个独立夹具（`static` / `lifecycle` / `motion` / `flows`），未选席位零文件零运行；支持 `evidence_manifest.json` 零重写薄适配既有成熟 Playwright 脚本。
4. **阶段 3 · R10 极速精修 × 两拍冷启动盲审**：两拍零冲突改码（Wave A 共享底座 → Wave B 业务面并发）→ 仅跑 Fast Gate → 纯 stdlib PNG 像素 Diff 快筛（共享层禁剪枝）→ 两拍只读盲审（Beat 1 `P2-1` + 选定 `P3/P4/P5` → 脱敏喂料 → Beat 2 `P2-2` + 语义成组 `P1`）→ Python 两层确定性算分与封顶 → 自动同步精选实机图到 Artifact 目录输出三段图文报告；支持 **Spot-Verify 定点复拍收口快车道**。
5. **阶段 4 · OpenSpec 归档 & 干净收官**：唯一一次 Final Gate 终验 → 自动合并 `spec-delta` 回写 `baseline/spec.md` → 删光中间旧轮次只留单一终版基准包 → 按授权分批本地 `git commit`（严格排除开局脏文件，绝不 `git push`）。

---

## 引擎 CLI 与本地自检（纯 Python 3.8+ 标准库，零 `pip` 依赖）

```bash
# 运行全套 28 项单元测试（管道隔离 / 锚点脱敏 / 纯 stdlib PNG Diff / 确定性算分 / 归档与报告）
python -m unittest discover -s tests -v

# 查看引擎 CLI 子命令
python skills/frontbuild/engine/cli.py --help

# 示例：一键导入历史 R10 基准资产
python skills/frontbuild/engine/cli.py import-legacy \
  "<target_project>" \
  "<path/to/style_anchor.md>" \
  --baseline-doc-path "<path/to/final_r10_30screen_baseline.md>" \
  --shots-dir "<path/to/live-overnight-r10-shots>"
```

---

## 内收全源码来源台账（11 套，已剔除所有 `vw-*` 与 `openspec-*` 外壳）

| 内部路径 | 来源 | 职责与隔离方式 |
| :--- | :--- | :--- |
| `skills/frontbuild/anchor/impeccable/` | `impeccable` v4.12.0 | 前置风格铆钉引擎（`concept-seed` / `serve-question` / `shot` / 全套 `reference/`），绝不喂给盲审 |
| `skills/frontbuild/anchor/ui-ux-pro-max/` | `ui-ux-pro-max` | 前置行业设计智能库（`search.py` + 67 风格 / 96 配色 / 57 字体 / 99 UX 规则 CSV），绝不喂给盲审 |
| `skills/frontbuild/rubrics/visual/` | `impeccable/{craft-floor,polish}` + `interface-review` | 仅 P1 视觉美学加载（~300 行轻量包） |
| `skills/frontbuild/rubrics/micro/` | `web-design-guidelines` + `break-ui` | 仅 P2 微件找茬加载（规则正文 + 边界破坏清单） |
| `skills/frontbuild/rubrics/lifecycle/` | `better-accessibility` + `accessibility-engineering` + `state-machine` | 仅勾选 P3 时加载 |
| `skills/frontbuild/rubrics/motion/` | `review-animations` + `animation-performance` + `vercel-react-best-practices` | 仅勾选 P4 时加载（React 规则仅排查 LoAF 时按需读） |
| `skills/frontbuild/rubrics/usability/` | `impeccable/critique-rubric` | 仅勾选 P5 时加载（Nielsen 10 启发式 + 认知负荷） |
