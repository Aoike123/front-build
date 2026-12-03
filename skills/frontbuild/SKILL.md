---
name: frontbuild
description: >-
  End-to-end commercial-grade frontend UI/UX building, style anchoring, tiered dual-lane fixture capture,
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

1. **自动快扫与复杂度定档**：
   - 运行 `python "<SKILL_DIR>/engine/cli.py" detect-tier "<project_root>"` 识别框架/包管理器/原生测试底座（Playwright Test / Storybook / Vitest Browser）与推荐夹具档位（`tier0` / `tier1` / `tier2`），并检查是否存在 `.frontbuild/baseline/`、`DESIGN.md`、`PRODUCT.md`、`style_anchor.md` 或既有截图脚本。
2. **保护既有工作区**：运行 `python "<SKILL_DIR>/engine/cli.py" init-profile "<project_root>" --fixture-tier <tier0|tier1|tier2> ...` 落盘 `project_profile.json`（含 `fixture_lanes`）并抓取**开局 `git status --porcelain` 脏文件快照**（全程禁碰会话前无关改动）。
   - 若承接既有历史资产（如旧版评审基线与截图目录），直接执行 `python "<SKILL_DIR>/engine/cli.py" import-legacy ...` 一键迁移入 `.frontbuild/baseline/`。
3. **简洁对齐 3 组问题**（已知项直接跳过，绝不拷问目录白名单）：
   - **基准与范围**：衔接已有基准 / 导入历史资产 / 全新建锚？覆盖端、页面、主题（暗/亮/双）、多画幅视口、本次新增诉求与不可破坏红线？确认夹具档位（`Tier 0` / `Tier 1` / `Tier 2`）。
   - **盲审席位（选几做几，绝不默认全拉满）**：默认推荐「经典双盲 `P1 视觉美学 + P2 微件找茬`」，按需叠加 `P3 交互生命周期与无障碍`、`P4 三层动效与减动效`、`P5 真实任务可用性`。
   - **停线与节奏**：总均分 vs 全屏逐屏达标（+ `0 P0`）、轮数上限（1 轮纯审 / `N` 轮 / 无上限带 2 轮平台熔断）、每轮出图是否停顿抽检、收官是否自动清理并按授权分批本地提交。
4. **规划边界（Plan-before-Apply）**：按 `templates/proposal.template.md` 与 `templates/spec_delta.template.md` 输出 **≤ 12 行《变更提案 & 增量规格》**，待用户确认后进入下一步。

---

## 阶段 1.5：前置「风格铆钉」与审美锚点冻结

在进入夹具与盲审前，按 [style_riveting_playbook.md](./anchor/style_riveting_playbook.md) 执行三档分流，为评审钉死唯一美学宪法 `baseline/style_anchor.md`：
- **A 档（续跑 / 已有 `style_anchor.md`）**：3 秒跑 `python "<SKILL_DIR>/engine/cli.py" anchor-lint "<path>"`，0 Error 直接放行。
- **B 档（存量代码 / `DESIGN.md` 精修）**：剥离源码与类名提炼 30–60 行纯美学 `style_anchor.md`，`anchor-lint` 校验通过并经用户确认冻结。
- **C 档（全新建站 / 彻底重塑世界观）**：走完整 5 步风格铆钉流程：
  1. 明确 `PRODUCT.md` 与界面模式（`operate` / `persuade` / `read` / `experience`）；
  2. 调 `python "<SKILL_DIR>/anchor/ui-ux-pro-max/scripts/search.py" "<query>" --design-system` 拉取行业配色/字体/反模式底座；
  3. 调 `anchor/impeccable/scripts/impeccable(.cmd) concept-seed --scope direction --mode <mode>` 抽牌 + 吸收淘汰挑战者纪律；
  4. 生成对比 HTML 样稿并 `impeccable shot` 实拍，起 `impeccable serve-question` 可视化决策看板由用户选卡/重掷；
  5. 关键表面实拍定稿，写入 `DESIGN.md` 并蒸馏冻结零源码 `baseline/style_anchor.md`（跑通 `anchor-lint`）。

> **规则优先级**：`style_anchor.md` > 项目 `DESIGN.md` > `frontbuild` 内置 `rubrics/`。

---

## 阶段 2：复杂度分层夹具 & 双泳道并发策略

**按复杂度分三档落地，并严格遵守“选几席位做几项，未选席位零运行”**：

| 档位 | 适用场景 | 夹具方案 |
| :--- | :--- | :--- |
| **Tier 0** | 静态页 / 原型（≤ 6 屏） | 直接复用已运行 dev server + 单文件快拍或 `impeccable shot`，输出 `evidence_manifest.json`（v2.0）。 |
| **Tier 1** | 已有 `@playwright/test` / Storybook / Vitest Browser | 挂载 [playwright_adapter.template.mjs](./templates/fixtures/playwright_adapter.template.mjs)（`frontbuildScreenshot` + `FrontbuildManifestReporter`）或 [legacy_adapter.template.mjs](./templates/fixtures/legacy_adapter.template.mjs)，复用原生 `webServer`、`workers`、`retries` 与 Mock 资产。 |
| **Tier 2** | 无现成测试底座的中大型 SPA | 复制 [_shared_harness.template.mjs](./templates/fixtures/_shared_harness.template.mjs) 与 [run_fixtures.template.mjs](./templates/fixtures/run_fixtures.template.mjs) + 已选席位探针（`static_capture` / `lifecycle_probe` / `motion_probe` / `flows_probe`），单次拉起共享预览服务按双泳道调度。 |

- **双泳道并发与隔离铁律**：
  - **Lane A（有界并发池 `concurrency ≤ 4`）**：`static_capture`（P1/P2）+ `lifecycle_probe`（P3，自动探测 `@axe-core/playwright`）+ `flows_probe`（P5），**每屏/每探针独占独立 `BrowserContext` 并及时关闭**，单屏失败自动重试 1 次并结构化写入 `sanity.capture_error`。
  - **Lane B（独占串行泳道 `concurrency = 1`）**：`motion_probe`（P4）**必须等 Lane A 全关闭后再独占 CPU 运行**，采 `rAF` + **LoAF** + `document.getAnimations()` 全量非合成属性扫描 + WAAPI 定点 5 帧截屏。
  - **Mock 与稳定性选型**：鉴权复用 `storageState`，复杂读页用 `harPath`（`routeFromHAR`），动态交互用 MSW/`page.route()`，时钟用 `fixedTime`（`page.clock.install`）；**严禁跨用例共享 Context、严禁 `waitUntil: 'networkidle'`、严禁无界 `Promise.all`、严禁把 P4 混入并发截图池**。
- 若第 1 轮已给出明确路线图（先改后审），按 `templates/tasks.template.md` 拆出两拍互斥文件清单写入 `changes/<id>/tasks.md`。

---

## 阶段 3：极速精修 × 两拍冷启动盲审循环

- **第 1 轮自动分流**：用户给了明确路线图 → 先改一轮再盲审；未给路线图 → 先采录盲审出基线报告，再按迭代路径开改。
- **两拍零冲突并发改码**：通过 `run_workflow` 运行 [fix_wave.py](./workflows/fix_wave.py)（Wave A 共享底座单路改 → Wave B 业务页按严格互斥白名单并发改 → `verify-dirty` 校验零越界且未碰开局脏文件 → **仅跑 Fast Gate**）。
- **双泳道采录 + 闭环增量剪枝 + 两拍盲审**：通过 `run_workflow` 运行 [audit_round.py](./workflows/audit_round.py)：
  1. `r ≥ 2` 自动读取上轮 `pruning_plan.json` 与 `verdict_cache.json`（若改动触及 `shared_globs` 或 `style_anchor.md` 变更则强制取消剪枝）：自动注入 `--only <retained_screens>` 与 `--skip-panels <pruned_panels>`，并由 `run_command_lanes` 分 Lane A 并行 / Lane B 串行采录；
  2. 通过 `merge_pruned_manifest` 将未变干净屏 Carry-Forward 合并进当轮 `evidence_manifest.json`，并由多线程 `pixel_diff.py`（含字节相等快路径）秒检跨轮像素变化；
  3. **Beat 1**：仅对未命中缓存的屏幕切片跑 `P2-Phase1`（`type_name="research"` 只读沙箱纯看图出像素缺陷）+ 未剪枝的 `P3`/`P4`/`P5`（Checkpoint 落盘防连坐）；
  4. **脱敏喂料**：`anchor_lint.sanitize_facts_for_blind_p1` 剔除一切源码路径、历史分与目标分（`source_paths`/`carried_forward`/`lane_metrics` 绝不进盲审）；
  5. **Beat 2**：并行 `P2-Phase2`（读源码标 `file:line` 并区分 `product` vs `fixture` vs `false_positive`）+ **语义成组切片 `P1`**（8–12 张/片，只读沙箱）+ 跨片校准；
  6. **确定性算分与出报**：合并 Carry-Forward 缓存与本轮裁决后交 `scoring.py` 算分、落盘下轮 `pruning_plan.json` 与 `verdict_cache.json` → `report_gen.py` 输出三段图文报告。
- **Spot-Verify 定点复拍快车道**：收官前只剩少量明确 P0/P1 时，修完后可直接调用 [spot_verify.py](./workflows/spot_verify.py) 仅复拍受影响屏并生成 Before/After 实机对比图卡，经用户肉眼签收后直通阶段 4。

---

## 阶段 4：OpenSpec 归档 & 干净收官

达到停线条件（达标 / 到轮数上限 / 平台熔断确认收口 / Spot-Verify 签收）后：
1. **唯一一次 Final Gate 终验**：运行 `project_profile.json` 中的 `final_gate_cmds`（若仅旧 UI 断言过时，同步断言后**只单跑该支测试文件**；若为真实业务回归，修后定点复验）。
2. **归档合并主规格 & 自动清垃圾**：运行：
   ```bash
   python "<SKILL_DIR>/engine/cli.py" archive "<project>" "<change_id>" "<final_round_dir>" --artifact-dir "<artifact_dir>"
   ```
   自动把通过的 `spec-delta.md` 合并回写进 `baseline/spec.md`，更新 `remaining_roadmap.md`，删光全部中间旧轮次截图/原始件/旧 Artifact 副本，**只保留最后 1 轮单一干净基准包**供下次 1 秒续跑。
3. **分批规范本地提交（仅获用户授权时）**：严格排除 `dirty_baseline_snapshot` 中的会话前无关文件，按职责拆成多批本地 `git commit`，**严禁 `git push`**。
