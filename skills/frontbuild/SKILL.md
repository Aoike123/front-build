---
name: frontbuild
description: >-
  End-to-end commercial-grade frontend UI/UX building, style anchoring, isolated fixture capture,
  cold-start multi-panel blind auditing, and clean spec-archived delivery. Use whenever the user
  wants to design, redesign, polish, visually audit, or iteratively push any frontend UI to
  commercial flagship quality (e.g. >= 9.50) without bloated skill flooding or score inflation.
---

# frontbuild — 风格铆钉 × 增量规格 × 极速冷启动盲审闭环

本 Skill 是全局唯一入口（内部全部上游源码已剥离二级 `SKILL.md`）。主控上下文**严禁通读 `anchor/` 或 `rubrics/` 下的大体积参考库**——前置风格建锚通过 CLI 调用，盲审由 `workflows/` Python 管道按席位精准切片投喂。

## 核心双轨铁律（绝不可破）
1. **生产侧留增量（OpenSpec Forward Track）**：每次迭代围绕 `.frontbuild/baseline/spec.md`（活规格）与 `changes/<id>/spec-delta.md`（有效增量 + 不可破坏红线）推进，收官归档回写主规格、清光过程垃圾。
2. **评审侧真空化（Zero-Context Blind Audit）**：冷启动盲审（P1、P2-Phase1）**物理禁止**接触业务源码、`proposal.md`、`spec-delta.md`、`tasks.md`、轮次编号、历史分数、目标分（如 `9.50`）与用户原话——只看永恒 `style_anchor.md` + 当轮实机证据 + 精简本席位 Rubric 裸考。
3. **极速出图纪律**：中间轮**只跑 Fast Gate**（类型检查 + 轻量静态一致检查 + 前端构建），**严禁中间轮跑全量回归/全量单测/内部废话评审**；全量终验只留在阶段 4 跑唯一一次。
4. **前端分工边界**：所有前端 UI 布局、视觉样式、交互精修与多模态图片盲审均由 Antigravity 原生执行，不转交纯代码非多模态通道；夹具层与业务后端解耦，用纯前端预览壳/本地 Mock 驱动。

---

## 阶段 1：仓库快扫 & 简洁对齐（2–3 轮收完，已知项跳过）

1. **自动快扫目标仓库**：识别框架/包管理器/构建命令、是否存在 `.frontbuild/baseline/`、`DESIGN.md`、`PRODUCT.md`、`style_anchor.md` 或既有 Playwright 夹具。
2. **保护既有工作区**：运行 `python "<SKILL_DIR>/engine/cli.py" init-profile ...` 自动落盘 `project_profile.json` 并抓取**开局 `git status --porcelain` 脏文件快照**（全程禁碰会话前无关改动）。
   - 若承接历史资产（如 R10 旧 brain 目录），直接执行 `python "<SKILL_DIR>/engine/cli.py" import-legacy ...` 一键迁移入 `.frontbuild/baseline/`。
3. **简洁对齐 3 组问题**（已知项直接跳过，绝不拷问目录白名单）：
   - **基准与范围**：衔接已有基准 / 导入历史资产 / 全新建锚？覆盖端、页面、主题（暗/亮/双）、多画幅视口、本次新增诉求与不可破坏红线？
   - **盲审席位（选几做几，绝不默认全拉满）**：默认推荐「经典双盲 `P1 视觉美学 + P2 微件找茬`」，按需叠加 `P3 交互生命周期与无障碍`、`P4 三层动效与减动效`、`P5 真实任务可用性`。
   - **停线与节奏**：总均分 vs 全屏逐屏达标（+ `0 P0`）、轮数上限（1 轮纯审 / `N` 轮 / 无上限带 2 轮平台熔断）、每轮出图是否停顿抽检、收官是否自动清理并按授权分批本地提交。
4. **规划边界（Plan-before-Apply）**：按 `templates/proposal.template.md` 与 `templates/spec_delta.template.md` 输出 **≤ 12 行《变更提案 & 增量规格》**，待用户确认后进入下一步。

---

## 阶段 1.5：前置「风格铆钉」与审美锚点冻结

在进入夹具与盲审前，按 [style_riveting_playbook.md](./anchor/style_riveting_playbook.md) 执行三档分流，为评审钉死唯一美学宪法 `baseline/style_anchor.md`：
- **A 档（续跑 / 已有 `style_anchor.md`）**：3 秒跑 `python "<SKILL_DIR>/engine/cli.py" anchor-lint "<path>"`，0 Error 直接放行。
- **B 档（存量代码 / `DESIGN.md` 精修）**：剥离源码与类名提炼 30–60 行纯美学 `style_anchor.md`，`anchor-lint` 校验通过并经用户确认冻结。
- **C 档（全新建站 / 彻底重塑世界观）**：走完整 R10 风格铆钉组合拳：
  1. 明确 `PRODUCT.md` 与界面模式（`operate` / `persuade` / `read` / `experience`）；
  2. 调 `python "<SKILL_DIR>/anchor/ui-ux-pro-max/scripts/search.py" "<query>" --design-system` 拉取行业配色/字体/反模式底座；
  3. 调 `anchor/impeccable/scripts/impeccable(.cmd) concept-seed --scope direction --mode <mode>` 抽牌 + 吸收淘汰挑战者纪律；
  4. 生成对比 HTML 样稿并 `impeccable shot` 实拍，起 `impeccable serve-question` 可视化决策看板由用户选卡/重掷；
  5. 关键表面实拍定稿，写入 `DESIGN.md` 并蒸馏冻结零源码 `baseline/style_anchor.md`（跑通 `anchor-lint`）。

> **规则优先级**：`style_anchor.md` > 项目 `DESIGN.md` > `frontbuild` 内置 `rubrics/`。

---

## 阶段 2：按勾选制作互相隔离的前端夹具 & 拆波次任务单

**选几个席位做几个夹具，未选席位零文件、零运行**：
- 若项目已有成熟采录脚本：禁止推倒重写，直接参考 [legacy_adapter.template.mjs](./templates/fixtures/legacy_adapter.template.mjs) 输出符合 [evidence_manifest.schema.json](./templates/evidence_manifest.schema.json) 的清单即可零重写挂接。
- 若需新建夹具：按已选席位从 `templates/fixtures/` 独立生成：
  - 选 `P1 / P2` → `static_capture`（纯前端预览壳/Mock + 5 项硬门禁：`fonts.ready`、零 `pageerror`/404、零裂图、状态到位选择器断言、50ms DOM 溢出与协议词泄露快探 + Windows 端口进程清理）；
  - 选 `P3` → `lifecycle_probe`（独立输出 `lifecycle.json`）；
  - 选 `P4` → `motion_probe`（独立输出 `motion.json` + 5 帧序列 + `RM-*` 减动效扫描）；
  - 选 `P5` → `flows_probe`（隔离本地 Mock 网关，独立输出 `flows.json`）。
- 若第 1 轮已给出明确路线图（先改后审），按 `templates/tasks.template.md` 拆出两拍互斥文件清单写入 `changes/<id>/tasks.md`。

---

## 阶段 3：R10 极速精修 × 两拍冷启动盲审循环

- **第 1 轮自动分流**：用户给了明确路线图 → 先改一轮再盲审；未给路线图 → 先采录盲审出基线报告，再按迭代路径开改。
- **两拍零冲突并发改码**：通过 `run_workflow` 运行 [fix_wave.py](./workflows/fix_wave.py)（Wave A 共享底座单路改 → Wave B 业务页按严格互斥白名单并发改 → `verify-dirty` 校验零越界且未碰开局脏文件 → **仅跑 Fast Gate**）。
- **像素 Diff 快筛 + 两拍盲审 + 标准三段报告**：通过 `run_workflow` 运行 [audit_round.py](./workflows/audit_round.py)：
  1. 只跑已选且未剪枝的隔离夹具；
  2. 纯 stdlib `pixel_diff.py` 秒检跨轮像素变化（自动标红“意外波及回归”与“改动未生效”；改动触及共享层自动取消剪枝）；
  3. **Beat 1**：`P2-Phase1`（`type_name="research"` 只读沙箱纯看图出像素缺陷）+ 已选 `P3`/`P4`/`P5`（每路包容错重试 + Checkpoint 落盘防 `parallel()` 连坐取消）；
  4. **脱敏喂料**：`anchor_lint.sanitize_facts_for_blind_p1` 剔除一切源码路径、历史分与目标分；
  5. **Beat 2**：并行 `P2-Phase2`（读源码标 `file:line` 并区分 `product` vs `fixture` 根因）+ **语义成组切片 `P1`**（8–12 张/片，同业务域跨端+深浅强绑定，只读沙箱）+ 跨片校准；
  6. **确定性算分与出报**：`scoring.py` 两层算分（Profile A/B 动态归一化、P0/P1 硬封顶、深浅/分宿主对称预警、2 轮平台熔断）→ `report_gen.py` 自动复制精选实机图到当前对话 Artifact 目录并生成固定三段图文文档（**一、参考基准含实际加载 Rubric 文件与行数 / 二、量化评分与 `carousel` 实机图 / 三、下轮可执行零冲突改造路径**）。
- **Spot-Verify 定点复拍快车道（R10 方案 B 同款）**：收官前只剩少量明确 P0/P1 时，修完后可直接调用 [spot_verify.py](./workflows/spot_verify.py) 仅复拍受影响屏并生成 Before/After 实机对比图卡，经用户肉眼签收后直通阶段 4。

---

## 阶段 4：OpenSpec 归档 & R10 同款干净收官

达到停线条件（达标 / 到轮数上限 / 平台熔断确认收口 / Spot-Verify 签收）后：
1. **唯一一次 Final Gate 终验**：运行 `project_profile.json` 中的 `final_gate_cmds`（若仅旧 UI 断言过时，同步断言后**只单跑该支测试文件**；若为真实业务回归，修后定点复验）。
2. **归档合并主规格 & 自动清垃圾**：运行：
   ```bash
   python "<SKILL_DIR>/engine/cli.py" archive "<project>" "<change_id>" "<final_round_dir>" --artifact-dir "<artifact_dir>"
   ```
   自动把通过的 `spec-delta.md` 合并回写进 `baseline/spec.md`，更新 `remaining_roadmap.md`，删光全部中间旧轮次截图/原始件/旧 Artifact 副本，**只保留最后 1 轮单一干净基准包**供下次 1 秒续跑。
3. **分批规范本地提交（仅获用户授权时）**：严格排除 `dirty_baseline_snapshot` 中的会话前无关文件，按职责拆成多批本地 `git commit`，**严禁 `git push`**。
