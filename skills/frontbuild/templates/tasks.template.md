# Wave Tasks (Zero-Conflict File Ownership)

> Enforce strict two-beat ownership: Wave A (single owner for shared foundation) -> Wave B (disjoint parallel surface owners). Check `[x]` and map each task to Defect/Spec IDs.

## Wave A · Shared Foundation (Single Owner, Completes Before Wave B)
- **Owner**: `worker-shared`
- **Owned Files**: `{{tokens / base-style / shared primitives}}`
- [ ] `T-A1`: {{Update shared tokens or primitives}} *(maps to `SPEC-*` / `P0-*`)*

## Wave B · Scoped Surfaces (Disjoint File Whitelists)
### Stream B1 · {{Module}}
- **Owner**: `worker-b1`
- **Owned Files**: `{{disjoint component/style paths}}`
- [ ] `T-B1`: {{Targeted UI/component fix}} *(maps to `SPEC-*` / `P1-*`)*

### Stream B2 · {{Module}}
- **Owner**: `worker-b2`
- **Owned Files**: `{{disjoint component/style paths}}`
- [ ] `T-B2`: {{Targeted UI/component fix}} *(maps to `SPEC-*` / `P1-*`)*

## Verification Gates (Intermediate Rounds Run Fast Gate Only)
- Fast Gate: `{{typecheck + lint/consistency + build}}`
- Fixtures: `{{selected & unpruned dual-lane fixture commands}}`
