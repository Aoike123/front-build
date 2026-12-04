import { posix } from 'node:path';
export const BASE = {
    A: { P1: 35, P2: 20, P3: 20, P4: 15, P5: 10 },
    B: { P5: 25, P3: 25, P1: 25, P2: 15, P4: 10 },
};
export const SHARED_GLOBS = [
    '**/tokens*',
    '**/theme*',
    '**/base-style*',
    '**/global*.css',
    '**/styles/**',
    '**/primitives/**',
];
export const DIMENSIONS = ['d1_restraint', 'd2_craft', 'd3_parity', 'd4_ergonomics', 'd5_micro'];
export const PROBES = {
    P3: ['mapped_lifecycle_probes', 'probe_results', 'probe_id'],
    P4: ['mapped_motion_probes', 'probe_results', 'probe_id'],
    P5: ['mapped_flows', 'flow_results', 'flow_id'],
};
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
function group(items, key) {
    const groups = new Map();
    for (const item of items) {
        const k = key(item);
        if (!groups.has(k))
            groups.set(k, []);
        groups.get(k).push(item);
    }
    return groups;
}
export function buildSemanticSlices(screens, maxPerSlice = 10) {
    if (!Number.isInteger(maxPerSlice) || maxPerSlice < 1)
        throw new Error('maxPerSlice must be positive');
    const batches = [], packed = [];
    for (const [domain, items] of [...group(screens, (s) => s.domain)].sort(([a], [b]) => cmp(a, b))) {
        const bins = Array.from({ length: Math.ceil(items.length / maxPerSlice) }, () => []);
        const groups = group(items, (s) => JSON.stringify([s.shell, s.viewport]));
        for (const g of [...groups.values()].sort((a, b) => b.length - a.length || cmp(a[0].shell, b[0].shell) || cmp(a[0].viewport, b[0].viewport))) {
            g.sort((a, b) => cmp(a.screen_id, b.screen_id));
            let units = [g];
            if (g.length > maxPerSlice) {
                const variants = [...group(g, (s) => s.theme).values()];
                units = Array.from({ length: Math.max(...variants.map((v) => v.length)) }, (_, i) => variants.flatMap((v) => v.slice(i, i + 1)));
            }
            for (const unit of units) {
                if (unit.length > maxPerSlice)
                    throw new Error('A theme pair exceeds maxPerSlice in ' + domain);
                const bin = bins
                    .filter((b) => b.length + unit.length <= maxPerSlice)
                    .sort((a, b) => a.length - b.length)[0];
                if (bin)
                    bin.push(...unit);
                else
                    bins.push([...unit]);
            }
        }
        for (const batch of bins)
            if (batch.length)
                batches.push({ domains: [domain], screens: batch });
    }
    for (const batch of batches.sort((a, b) => b.screens.length - a.screens.length || cmp(a.domains[0], b.domains[0]))) {
        const target = packed.find((p) => p.screens.length + batch.screens.length <= maxPerSlice);
        if (!target)
            packed.push(batch);
        else {
            if (!target.domains.includes(batch.domains[0]))
                target.domains.push(batch.domains[0]);
            target.screens.push(...batch.screens);
        }
    }
    return packed
        .sort((a, b) => cmp(a.domains.join('\0'), b.domains.join('\0')))
        .map((batch, i) => ({
        slice_id: 'S' + (i + 1),
        domains: batch.domains.sort(),
        screens: batch.screens,
        screen_ids: batch.screens.map((s) => s.screen_id),
    }));
}
export function normalizeWeights(enabledPanels, profile = 'A') {
    const selected = new Set(enabledPanels);
    if (!Object.hasOwn(BASE, profile) ||
        !selected.size ||
        [...selected].some((p) => !Object.hasOwn(BASE.A, p))) {
        throw new Error('Unknown profile or invalid panel selection');
    }
    const panels = Object.keys(BASE[profile]).filter((p) => selected.has(p));
    const total = panels.reduce((sum, p) => sum + BASE[profile][p], 0);
    const numer = (p) => BASE[profile][p] * 10000;
    const units = panels.map((p) => Math.floor(numer(p) / total));
    const remaining = 10000 - units.reduce((a, b) => a + b, 0);
    const order = panels.map((p, i) => ({ i, rem: numer(p) % total })).sort((a, b) => b.rem - a.rem);
    for (const { i } of order.slice(0, remaining))
        units[i]++;
    return Object.fromEntries(panels.map((p, i) => [p, units[i] / 10000]));
}
function index(items) {
    const map = new Map();
    for (const item of items) {
        if (map.has(item.screen_id))
            throw new Error('Duplicate ' + item.screen_id);
        map.set(item.screen_id, item);
    }
    return map;
}
function mean(values) {
    let sum = 0, correction = 0;
    for (const value of values) {
        const next = sum + value;
        correction += Math.abs(sum) >= Math.abs(value) ? sum - next + value : value - next + sum;
        sum = next;
    }
    return (sum + correction) / values.length;
}
export function round(n, digits = 4) {
    // Python rounds exact decimal ties to even. A binary float is an exact
    // half-unit at this decimal precision only if this product is an odd integer.
    const binary = Math.abs(n) * 2 ** (digits + 1);
    if (Number.isInteger(binary) && binary % 2 === 1) {
        const scale = 10 ** digits;
        return (2 * Math.round((n * scale) / 2)) / scale;
    }
    return Number(n.toFixed(digits));
}
export function computeRoundScore(manifest, enabledPanels, p1Slices = [], p2Traced = [], p3, p4, p5, calibration, prevScorecard, historyAvgs = [], stopGate, diffReport) {
    p1Slices ??= [];
    p2Traced ??= [];
    const panels = Object.keys(normalizeWeights(enabledPanels));
    const gate = { mode: 'average', threshold: 9.5, ...stopGate };
    if (!['average', 'per_screen'].includes(gate.mode) || !(gate.threshold >= 0 && gate.threshold <= 10))
        throw new Error('Invalid stop gate');
    const screens = index(manifest.screens);
    if (!screens.size)
        throw new Error('No screens to score');
    const visual = index(p1Slices.flatMap((b) => b.screens)), adjustments = index(calibration?.adjustments ?? []);
    const micro = index(p2Traced.flatMap((b) => b.screen_verdicts ?? []));
    const issues = [], blocker_reasons = [];
    const blockers = [];
    function block(blocker, reason) {
        blockers.push(blocker);
        blocker_reasons.push(reason);
    }
    const blocked = new Set();
    if (panels.includes('P2')) {
        for (const [id, v] of micro)
            if (v.status === 'blocked')
                blocked.add(id);
        for (const subject of [...blocked].sort())
            block({ code: 'p2_blocked', panel: 'P2', subject }, 'P2 blocked: ' + subject);
        for (const b of p2Traced)
            for (const i of b.traced_defects ?? [])
                issues.push({ ...i, panel: 'P2' });
    }
    const probes = { P3: p3, P4: p4, P5: p5 };
    const probePanels = Object.keys(PROBES).filter((p) => panels.includes(p));
    for (const panel of probePanels) {
        const result = probes[panel];
        if (!result) {
            if (manifest.screens.some((s) => s[PROBES[panel][0]]?.length))
                continue;
            throw new Error('Missing ' + panel + ' evidence');
        }
        const entries = 'flow_results' in result ? result.flow_results : result.probe_results;
        for (const e of entries)
            if (e.status === 'BLOCKER') {
                const subject = 'flow_id' in e ? e.flow_id : e.probe_id;
                block({ code: 'panel_blocker', panel, subject }, panel + ' BLOCKER: ' + subject);
            }
        for (const i of result.issues)
            issues.push({ ...i, panel });
    }
    if (panels.includes('P4') && p4?.reduced_motion_pass === false &&
        !p4.issues.some((i) => i.rule_tag.startsWith('RM'))) {
        const mapped = new Set(p4.probe_results.flatMap((p) => p.mapped_screens ?? []));
        issues.push({
            panel: 'P4', severity: 'P1', origin: 'product', rule_tag: 'RM-auto',
            summary: 'Reduced-motion check failed',
            screen_ids: manifest.screens.filter((s) => s.mapped_motion_probes?.length || mapped.has(s.screen_id)).map((s) => s.screen_id),
        });
    }
    const usedP2 = new Set();
    if (panels.includes('P1'))
        for (const [sid, v] of visual)
            for (const flaw of v.flaws) {
                const match = issues.find((i) => i.panel === 'P2' && !usedP2.has(i) &&
                    (i.origin === 'product' || i.origin === 'unknown') && i.screen_ids.includes(sid) &&
                    i.rule_tag === flaw.rule_tag && i.zone === flaw.zone && i.severity === flaw.severity);
                if (match)
                    usedP2.add(match);
                else
                    issues.push({ ...flaw, panel: 'P1', origin: 'product', screen_ids: [sid], summary: flaw.detail });
            }
    const product = issues.filter((i) => i.origin === 'product'), fixture = issues.filter((i) => i.origin === 'fixture');
    const unknown = issues.filter((i) => i.origin === 'unknown'), dismissed = issues.filter((i) => i.origin === 'false_positive');
    const countP0 = (list) => list.filter((i) => i.severity === 'P0').length;
    if (diffReport?.removed_screens?.length) {
        const subject = diffReport.removed_screens.join(', ');
        block({ code: 'removed_screens', subject }, 'Removed screens: ' + subject);
    }
    const rows = [...screens].map(([sid, screen]) => {
        const blockedBy = blocked.has(sid) ? ['p2_blocked'] : [];
        if (screen.sanity?.state_ready === false) {
            block({ code: 'state_not_ready', subject: sid }, sid + ': state_ready is false');
            blockedBy.push('state_not_ready');
        }
        if (screen.sanity?.capture_error) {
            const detail = screen.sanity.capture_error;
            block({ code: 'capture_error', subject: sid, detail }, sid + ': capture_error: ' + detail);
            blockedBy.push('capture_error');
        }
        const scores = {};
        if (panels.includes('P1')) {
            const v = visual.get(sid);
            if (!v)
                throw new Error('Missing visual verdict for ' + sid);
            const delta = Math.min(1.5, Math.max(-1.5, adjustments.get(sid)?.delta ?? 0));
            scores.P1 = Math.min(v.cap_triggered ? 8.6 : 10, Math.max(0, mean(DIMENSIONS.map((d) => v[d])) + delta));
        }
        if (panels.includes('P2')) {
            const v = micro.get(sid);
            if (!v)
                throw new Error('Missing micro verdict for ' + sid);
            scores.P2 = v.micro_score;
        }
        for (const panel of probePanels) {
            const result = probes[panel], mapped = screen[PROBES[panel][0]] ?? [];
            const entries = !result ? [] : 'flow_results' in result ? result.flow_results : result.probe_results;
            const expected = new Set(mapped);
            for (const e of entries) {
                if (e.mapped_screens.includes(sid))
                    expected.add('flow_id' in e ? e.flow_id : e.probe_id);
            }
            const matches = entries.filter((e) => e.status !== 'UNTESTED' &&
                (e.mapped_screens.includes(sid) || mapped.includes('flow_id' in e ? e.flow_id : e.probe_id)));
            for (const e of matches)
                expected.delete('flow_id' in e ? e.flow_id : e.probe_id);
            for (const id of expected) {
                block({ code: 'missing_probe_evidence', panel, subject: id, detail: sid }, panel + ' missing evidence: ' + id + ' (' + sid + ')');
                blockedBy.push('missing_probe_evidence');
            }
            for (const e of matches)
                if (e.status === 'BLOCKER')
                    blockedBy.push('panel_blocker');
            if (matches.length)
                scores[panel] = mean(matches.map((e) => e.score));
        }
        const active = Object.keys(scores);
        if (!active.length && !blockedBy.includes('missing_probe_evidence'))
            throw new Error('No enabled evidence mapped to ' + sid);
        const weights = active.length ? normalizeWeights(active, screen.profile) : {};
        const weighted = active.reduce((sum, p) => sum + scores[p] * weights[p], 0);
        const relevant = product.filter((i) => i.screen_ids.includes(sid));
        const p0 = countP0(relevant), p1 = relevant.filter((i) => i.severity === 'P1').length;
        const flowBlockers = blockedBy.length;
        const affected = (list) => list.filter((i) => i.severity !== 'P2' && i.screen_ids.includes(sid)).length;
        for (const i of issues) {
            if (i.severity === 'P0' && i.origin !== 'false_positive' && i.screen_ids.includes(sid))
                blockedBy.push(i.origin + '_p0');
        }
        const critical = p0 || blockedBy.includes('unknown_p0') || blocked.has(sid);
        const ceiling = critical ? 7.9 : p1 >= 2 ? 8.7 : p1 ? 9.2 : 10;
        const composite = round(Math.min(weighted, ceiling));
        const fixtureBlockers = affected(fixture), unknownBlockers = affected(unknown);
        const needsWork = composite < gate.threshold || p1 || fixtureBlockers || unknownBlockers;
        return {
            ...screen,
            status: blockedBy.length ? 'blocked' : needsWork ? 'work' : 'pass',
            blocked_by: [...new Set(blockedBy)],
            panel_scores: scores,
            weights,
            composite,
            flow_blocker_count: flowBlockers,
            product_p0: p0,
            product_p1: p1,
            fixture_blockers: fixtureBlockers,
            unknown_blockers: unknownBlockers,
        };
    });
    const values = rows.map((r) => r.composite).sort((a, b) => a - b);
    const mid = Math.floor(values.length / 2);
    const product_p0 = countP0(product), fixture_p0 = countP0(fixture), unknown_p0 = countP0(unknown);
    const avg = round(Math.min(mean(values), product_p0 || blocked.size ? 8.49 : 10));
    const grouped = (key) => Object.fromEntries([...group(rows, (r) => r[key])]
        .sort(([a], [b]) => cmp(a, b))
        .map(([k, list]) => [k, round(mean(list.map((r) => r.composite)))]));
    const themes = grouped('theme');
    const parity = themes.dark !== undefined && themes.light !== undefined ? round(themes.dark - themes.light) : null;
    const passes = values.filter((v) => v >= gate.threshold).length;
    const recent = [...(historyAvgs ?? []), avg].slice(-3);
    return {
        enabled_panels: panels,
        screens: rows,
        global_average: avg,
        median: round((values[mid] + values[Math.floor((values.length - 1) / 2)]) / 2),
        pass_count: passes,
        score_pass_count: passes,
        screen_pass_count: rows.filter((r) => r.status === 'pass').length,
        per_shell: grouped('shell'),
        per_theme: themes,
        parity_delta: parity,
        parity_warning: parity !== null && Math.abs(parity) > 0.3,
        product_issues: product,
        fixture_issues: fixture,
        unattributed_issues: unknown,
        false_positive_issues: dismissed,
        false_positive_count: dismissed.length,
        product_p0,
        fixture_p0,
        unknown_p0,
        stop_gate: gate,
        blocker_reasons,
        blockers,
        stop_gate_passed: (gate.mode === 'average' ? avg >= gate.threshold : passes === values.length) &&
            !(product_p0 || fixture_p0 || unknown_p0 || blocker_reasons.length),
        plateau_triggered: recent.length === 3 && recent.slice(1).every((n, i) => round(n - recent[i], 8) < 0.05),
        delta: prevScorecard ? round(avg - prevScorecard.global_average) : null,
    };
}
const normal = (s) => posix.normalize(s.replaceAll('\\', '/'));
function globPattern(pattern) {
    let source = '^';
    for (let i = 0; i < pattern.length; i++) {
        const c = pattern[i];
        if (c === '*')
            source += '.*';
        else if (c === '?')
            source += '.';
        else if (c === '[' && pattern.indexOf(']', i + 1) > i + 1) {
            const end = pattern.indexOf(']', i + 1);
            const chars = pattern
                .slice(i + 1, end)
                .replace(/\\/g, '\\\\')
                .replace(/^!/, '^');
            source += '[' + chars + ']';
            i = end;
        }
        else
            source += c.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
    }
    return new RegExp(source + '$', 's');
}
export function sharedFile(p, patterns = SHARED_GLOBS) {
    const name = normal(p);
    return patterns.some((pattern) => {
        const re = globPattern(pattern);
        return re.test(name) || re.test('/' + name);
    });
}
export function computePruningPlan(card, changedFiles, diffReport, sharedGlobs = SHARED_GLOBS, threshold = 9.5) {
    const changes = new Set([...changedFiles].map(normal));
    const shared = [...changes].some((p) => sharedFile(p, sharedGlobs ?? SHARED_GLOBS));
    const touched = new Set([
        ...(diffReport?.unexpected_regressions ?? []),
        ...(diffReport?.added_screens ?? []),
        ...(diffReport?.expected_changed ?? []),
    ]);
    const blocked = new Set(), eligible = new Map();
    for (const b of card.blockers ?? [])
        if (b.panel)
            blocked.add(b.panel);
    for (const issue of [
        ...(card.product_issues ?? []),
        ...(card.fixture_issues ?? []),
        ...(card.unattributed_issues ?? []),
    ]) {
        if (issue.severity !== 'P2')
            blocked.add(issue.panel);
        if (issue.file_line && changes.has(normal(issue.file_line.replace(/:\d+(?:-\d+)?$/, '')))) {
            issue.screen_ids.forEach((s) => touched.add(s));
        }
    }
    const pruned = [], retained = [];
    for (const row of card.screens) {
        const paths = row.source_paths ?? [];
        const clean = !(shared ||
            row.status === 'blocked' ||
            row.blocked_by?.length ||
            row.flow_blocker_count ||
            touched.has(row.screen_id) ||
            (changes.size && !paths.length) ||
            paths.some((p) => changes.has(normal(p))) ||
            row.directly_touched ||
            row.sanity?.state_ready === false ||
            row.sanity?.capture_error ||
            row.product_p0 ||
            row.product_p1 ||
            row.fixture_blockers ||
            row.unknown_blockers);
        (clean && row.composite >= threshold ? pruned : retained).push(row.screen_id);
        for (const panel of Object.keys(row.panel_scores)) {
            if (!eligible.has(panel))
                eligible.set(panel, []);
            eligible.get(panel).push(clean && row.panel_scores[panel] >= threshold);
        }
    }
    return {
        shared_layer_touched: shared,
        pruned_screens: pruned,
        retained_screens: retained,
        pruned_panels: [...eligible]
            .filter(([p, checks]) => checks.length && !blocked.has(p) && checks.every(Boolean))
            .map(([p]) => p)
            .sort(),
    };
}
