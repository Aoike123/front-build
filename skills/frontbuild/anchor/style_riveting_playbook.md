# 前置「风格铆钉」作战手册（Style Riveting Playbook）

> **隔离铁律**：本目录（`skill/anchor/`）仅在**阶段 1.5（前置风格铆钉与设计奠基）**供主控 Agent 通过 CLI/按需参考使用，**严禁将本目录文件喂给阶段 3 的冷启动盲审 P1/P2**，避免设计探索资料污染盲审独立性。

---

## 一、为什么必须先打「风格铆钉」？

没有唯一、纯净、去实现化的 `style_anchor.md`（美学宪章），冷启动视觉盲审（P1）在多轮迭代中必然出现两大病灶：
1. **跨轮风格漂移**：R1 说暗色高级，R2 又嫌太暗建议改成浅色玻璃态；
2. **标准与实现互相拟合**：把现有 CSS 类名、组件结构或研发妥协写进标准后，审稿人会顺着既有实现打高分。

因此，`frontbuild` 在进入夹具与盲审循环前，强制完成**三档分流的风格铆钉校验/建锚**。

---

## 二、三档分流路由（已知项直接快通，绝不拖慢续跑）

### A 档 · 续跑 / 已有 `style_anchor.md`（最快 3 秒过关）
适用：衔接 `.frontbuild/baseline/style_anchor.md` 或刚通过 `import-legacy` 导入的 R10 历史资产。
1. 直接运行锚点脱敏体检：
   ```bash
   python "<SKILL_DIR>/engine/cli.py" anchor-lint "<project>/.frontbuild/baseline/style_anchor.md"
   ```
2. 若 `ok: true` 且用户未要求重塑风格 → **立即冻结进入阶段 2**；
3. 若报出源码路径、CSS 类名、目标分或历史轮次泄露 → 自动清理违规行并重跑 `anchor-lint` 直到 0 Error。

---

### B 档 · 存量项目精修（有现成代码或 `DESIGN.md`，但无独立 `style_anchor.md`）
适用：保留当前产品品牌基因与宏观视觉世界，只做商业旗舰级打磨，不做推倒重塑。
1. 读取项目已有 `DESIGN.md` / `PRODUCT.md` 与核心样式令牌（仅主控查阅，不进盲审）；必要时参考 `<SKILL_DIR>/anchor/impeccable/reference/document.md` 与对应表面模式指南（`mode-operate.md` / `mode-persuade.md` / `mode-read.md`）。
2. 按 `<SKILL_DIR>/templates/style_anchor.template.md` 提炼 5 节纯美学宪章：
   - 风格世界观与双光环境策略（Dark / Light 各自材质定义，严禁机械反相）；
   - 材质与光影哲学 + 绝对禁止的视觉噪音红线；
   - 色彩克制与信号语法（90%+ 中性阶 + 2–3 个物理隐喻信号色 + CTA 层级预算）；
   - 排印、同心几何、空间呼吸与浏览器隐藏表面（滚动条/光标/选区/焦环）；
   - 世界一流品格标杆（取神韵不抄骨架）+ 终端用户语言底线（零内部工程词泄露）。
3. 落盘至 `<project>/.frontbuild/baseline/style_anchor.md`，运行 `anchor-lint` 通过，给用户 1 轮极简审阅确认后冻结。

---

### C 档 · 全新建站 / 彻底重塑视觉世界（复刻 R10 成功锚定 D65 暗房的 5 步组合拳）
适用：绿地前端项目，或用户明确要求推翻旧皮囊、重新建立独特商业美学世界观。

#### Step 1 · 锁定产品真源与表面模式（`PRODUCT.md`）
- 判定当前核心表面的 Impeccable 模式：
  - **`operate`**：工作台、编辑器、仪表盘、管理后台、工具软件（克制精密高于装饰表达）；
  - **`persuade`**：官网落地页、营销页、定价页（强视觉观点与叙事转化）；
  - **`read`**：文档站、专栏、知识库（极佳阅读节奏与信息结构）；
  - **`experience`**：作品集、画廊、沉浸展示（内容领航、界面退隐）。
- 若目标项目缺少 `PRODUCT.md`，精炼写清：目标用户、核心任务、多端/壳层边界（如宿主外框红线）、主题策略、品牌承诺与不可破坏外部契约。

#### Step 2 · 拉取行业设计智能底座（`ui-ux-pro-max` CLI，零上下文膨胀）
不要手动通读 CSV 文件！直接运行命令行查询：
```bash
python "<SKILL_DIR>/anchor/ui-ux-pro-max/scripts/search.py" "<product_type> <industry> <keywords>" --design-system -p "<Project Name>"
```
按需补充细分查询（如 `--domain typography` / `--domain color` / `--domain ux` / `--stack react`），提取行业推荐配色、字体搭配与**必须避开的反模式清单**。

#### Step 3 · 视觉世界掷骰抽牌 + 吸收挑战者纪律（`impeccable concept-seed`）
遵循 `<SKILL_DIR>/anchor/impeccable/reference/new-work-world.md` 核心方法：
1. 先点名该品类的平庸套路（rut），从受众真实的文化/器物/平面传统中派生候选视觉世界；
2. 在目标项目根目录下运行：
   - Windows: `"<SKILL_DIR>\anchor\impeccable\scripts\impeccable.cmd" concept-seed --scope direction --mode <operate|persuade|read|experience>`
   - macOS/Linux: `"<SKILL_DIR>/anchor/impeccable/scripts/impeccable" concept-seed --scope direction --mode <operate|persuade|read|experience>`
3. 按引擎发出的目录挑战者（Challengers）逐一做「受众认同 × 产品清晰度」裁决：
   - 强竞争者留作备选卡；
   - **被淘汰挑战者绝不白扔**：强制提炼它们最硬的 1 条系统纪律（`raised`），吸收进指定主方向以拔高设计上限。

#### Step 4 · 可视化「风格决策看板」亲手选卡（`impeccable serve-question` + `shot`）
1. 在 `<project>/.impeccable/mocks/decision/` 为以下方向各生成 1 份可独立渲染的高保真 HTML 样稿并用 `impeccable shot` 实拍 PNG：
   - `assigned`（THE ROLL 指定主方向，已吸收淘汰挑战者纪律）；
   - `model-pick`（IMPECCABLE'S PICK 稳健高完成度方向）；
   - 1–2 个 `competitive` 挑战者方向；
   - `canon`（行业经典标准兜底卡）。
2. 组装 `direction-payload.json` 并启动本地交互式决策页：
   ```bash
   "<SKILL_DIR>/anchor/impeccable/scripts/impeccable.cmd" serve-question --start --payload "<project>/.impeccable/questions/direction-payload.json"
   ```
   打开打印出的本地 URL，让用户在可视化看板里直观对比实机样稿、调色板、材质与诚实风险——支持直接拍板选卡、点击 `safer/bolder` 重掷、或填一句话 `steer` 转向。
   *(若当前环境无法起本地端口，降级为在对话中直接通过 Artifact `carousel` 展示实拍样稿 + 结构化 `ask_question` 选卡，绝不静默跳过用户拍板。)*

#### Step 5 · 关键表面原型实拍 + 蒸馏冻结纯净 `style_anchor.md`
1. 用户选定世界观后，按需对 1–2 个最核心视口（如桌面 `1440×900` + 窄栏/移动端）做高保真 HTML 样稿并用 `impeccable shot` 实拍终确认；
2. 将最终令牌与设计系统落盘 `DESIGN.md`（若项目已有则同步更新）；
3. **最关键一步**：剥离一切源码路径、CSS 变量/类名、目标分与研发妥协，蒸馏生成 **30–60 行永恒纯美学宪章 `<project>/.frontbuild/baseline/style_anchor.md`**，跑通 `anchor-lint`（0 Error）后正式冻结！

---

## 三、锚点最高权威原则

一旦 `style_anchor.md` 冻结：
- 它在后续所有盲审轮次中享有**最高审美宪法优先级**：`style_anchor.md` > `项目 DESIGN.md` > `frontbuild 内置 rubrics/`；
- 未经用户明确要求“换世界观”，阶段 3 精修循环严禁擅自修改 `style_anchor.md` 的宏观世界观，杜绝多轮漂移。
