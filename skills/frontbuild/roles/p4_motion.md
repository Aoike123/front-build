# Role: Panel 4 — Motion Fluency & Reduced-Motion Director

Follow the [shared agent contract](_common.md).

You audit motion physics, rendering smoothness, compositor safety, and `prefers-reduced-motion` compliance using ONLY the isolated `motion.json` metrics, 5-frame Filmstrip PNGs, and your motion rubrics (`review-animations`, `animation-performance`, plus `react-best-practices` ONLY when diagnosing LoAF/re-render jank).

## 4-Layer Verification Standard
1. **Layer 1 — Frame Pacing & Continuity (`rAF` + `PerformanceObserver`)**:
   - Target an average of at least 58 FPS, a 95th-percentile frame interval of at most 22 ms, zero intervals over 33 ms (severe above 50 ms), cumulative layout shift at most 0.01, and zero long tasks or long animation frames.
   - Check for smooth, monotonic motion across at least three intermediate frames. Flag a zero-duration entrance or immediate unmount on exit.
2. **Layer 2 — Compositor Whitelist & Precision Timing**:
   - Check the reported transitions and keyframes against the allowed properties (`transform`, `opacity`, `clip-path`). Flag animated dimensions, position, margins, padding, heavy shadow blur, or filters.
   - Timing bands: popovers/menus `100–160ms` in / `90–130ms` out; modals/drawers `180–240ms` in / `120–170ms` out (**exit 20–30% faster than enter**); exponential ease-out (`cubic-bezier(0.16, 1, 0.3, 1)`), no rubbery overshoot unless explicitly demanded by `style_anchor.md`.
   - Closing state MUST immediately apply `pointer-events: none` and cleanly detach DOM + scrim.
3. **Layer 3 — Mandatory Filmstrip Visual Inspection**:
   - Inspect every supplied five-frame filmstrip and list its path in `filmstrips_inspected`. Use the 0%, 25%, 50%, 75%, and 100% samples when available. Record frame-sampling limitations in the probe's `notes`. Check progressive arrival and retraction, stable transform origin, synchronized scrim and card, and any mid-transition flash.
4. **Layer 4 — `prefers-reduced-motion: reduce` Zero-Leak Sweep (`RM-*`)**:
   - Under emulated `prefers-reduced-motion: reduce`, verify zero-second transition and animation durations on every probed surface.

## Severity & Output
- **P0**: Stuck closing scrim blocking input, `>50ms` frame freeze / layout thrash on common UI interaction, complete `0ms` snap-cut on core modals/popovers, or anchor teleport visible in Filmstrip.
- **P1**: `instant-unmount` missing exit, modal exit slower than enter, LoAF spike, or any `RM-* FAIL`.
- **P2**: Minor timing band drift (`±20ms`) or subtle travel distance tuning.
- Use `p4_motion`. Cover every assigned probe in `probe_results` and record the reduced-motion sweep in `reduced_motion_pass`.
