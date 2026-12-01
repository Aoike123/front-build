# 并发精修波次任务单（Wave Tasks）

> 严格执行「两拍文件所有权零冲突」协议：Wave A 单路独占共享底座 → Wave B 多路互斥并发业务面。每完成一条勾选 `[x]` 并对应 Defect ID / Spec ID。

## Wave A · 共享底座（单路独占，先跑完再进 Wave B）
- **Owner**: `worker-shared`
- **独占文件**：`{{tokens / base-style / shared primitives}}`
- [ ] `T-A1`: {{修正共享令牌/基础组件}} *(对应 `SPEC-*` / `P0-*`)*

## Wave B · 业务表面并发（严格互斥文件白名单，禁止跨界写入）
### Stream B1 · {{模块名}}
- **Owner**: `worker-b1`
- **独占文件**：`{{互不相交的组件/样式文件清单}}`
- [ ] `T-B1`: {{具体改造动作}} *(对应 `SPEC-*` / `P1-*`)*

### Stream B2 · {{模块名}}
- **Owner**: `worker-b2`
- **独占文件**：`{{互不相交的组件/样式文件清单}}`
- [ ] `T-B2`: {{具体改造动作}} *(对应 `SPEC-*` / `P1-*`)*

## 验证门禁（中间轮仅跑 Fast Gate，严禁全量回归）
- Fast Gate：`{{typecheck + lint/consistency + build}}`
- 重采夹具：`{{仅运行已选且未剪枝的隔离夹具}}`
