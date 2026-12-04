// JavaScript word boundaries are ASCII-based even in Unicode mode. The original
// blind-review rules use Python's Unicode letters, numbers and decimal digits.
function unicodePattern(pattern: RegExp) {
  const word = '[\\p{L}\\p{N}_]';
  const boundary = '(?:(?<=' + word + ')(?!' + word + ')|(?<!' + word + ')(?=' + word + '))';
  return new RegExp(
    pattern.source.replaceAll('\\b', boundary).replaceAll('\\d', '\\p{Nd}'),
    pattern.unicode ? pattern.flags : pattern.flags + 'u',
  );
}
export const PATH = unicodePattern(
  /(?:[a-z]:[\\/]|\/(?:Users|home)\/|(?:[\p{L}\p{N}_.-]+[/\\])*(?:src|nodes|components)[/\\])[^\s,;()\x60]*|(?:[\p{L}\p{N}_@.+-]+[/\\])*[\p{L}\p{N}_.-]*\.(?:tsx?|jsx?|vue|svelte|s?css)\b(?::\d+(?:-\d+)?)?|(?:[\p{L}\p{N}_.-]+[/\\])*[\p{L}\p{N}_.-]+\.[\p{L}\p{N}_]+:\d+(?:-\d+)?/iu,
);
export const SELECTOR = unicodePattern(
  /(?<![\p{L}\p{N}_.])\.[a-z_][\p{L}\p{N}_-]*|--[a-z]+-[\p{L}\p{N}_-]+|#(?!(?:[a-f0-9]{3,4}|[a-f0-9]{6}|[a-f0-9]{8})\b)[a-z_][\p{L}\p{N}_-]*/iu,
);
const goalPattern = unicodePattern(
  /\b\d+(?:\.\d+)?\s*\/\s*10\b|(?:target[_ -]?score|stop[_ -]?gate|目标分|停线|历史均分|上轮)(?:\s*[:=≥>]*\s*\d+(?:\.\d+)?)?|(?:>=|≥)\s*9\.5(?:0+)?\b|\b(?:score\s*(?:goal|target)|target|aim for|goal)\s*[:=≥>]*\s*\d+(?:\.\d+)?(?:\/10)?|(?<!\d)9\.50\b|\bround\s*\d+\b|\bR\d+\b(?:\s*[:=]?\s*\d+(?:\.\d+)?)?/i,
);
const chineseRound = /(?:第\s*(?:[\p{Nd}零〇一二三四五六七八九十百两兩]+|N)\s*[轮輪]|(?:上(?:一)?|本|前一)[轮輪])/iu;
const scoreLabel = /(?:平均(?:得)?分|均分|得分|[评評]分|分[数數]?)/u;
const chineseMetric = /(?:[历歷]史(?:平均|均|得|[评評])?分[数數]?|平均(?:得)?分|均分|停[线線]|目[标標](?:分[数數]?)?(?=\s*[:：=≥>为為是]*\s*\p{Nd})|目[标標]分)/u;
const scoreValue = /(?:\s*[:：=≥>为為是]*\s*\p{Nd}+(?:[.．](?:\p{Nd}+|x))?(?:\s*\/\s*10)?(?:\s*分)?)?/iu;
export const GOAL = new RegExp(
  '(?:' + chineseRound.source + '(?:\\s*' + scoreLabel.source + ')?|' + chineseMetric.source + ')' +
    scoreValue.source + '|' + goalPattern.source, 'iu',
);
export const INLINE_PATH = unicodePattern(
  /(?:[\p{L}\p{N}_@.+-]+[/\\])+[\p{L}\p{N}_.-]+\.[\p{L}\p{N}_]+(?::\d+)?/u,
);
export const BLIND_WORDS = unicodePattern(
  /\b(?:round|file_line|fix_hint|source_paths|target_score|round_index|history_scores|user[ _]+(?:prompt|asked|requested)|origin_path)\b/i,
);
const DOC_FILE = unicodePattern(/\b(?:proposal|spec-delta|tasks|product|design)\.md\b/i);
const checks = [
  ['source path', PATH],
  ['planning document', DOC_FILE],
  ['CSS selector or token', SELECTOR],
  ['score or round', GOAL],
] as const;
const scrubPatterns = [PATH, INLINE_PATH, DOC_FILE, GOAL, SELECTOR, BLIND_WORDS].map(
  (p) => new RegExp(p.source, p.flags + 'g'),
);

export function lintStyleAnchor(text: string, path: string | null = null) {
  const lines = text.split(/\r\n|[\r\n\v\f\x1c-\x1e\u0085\u2028\u2029]/);
  if (lines.at(-1) === '') lines.pop();
  const errors: string[] = [],
    warnings: string[] = [];
  lines.forEach((line, i) => {
    for (const [label, pattern] of checks)
      if (pattern.test(line)) errors.push('Line ' + (i + 1) + ': ' + label);
  });
  const nonempty = lines.filter((l) => l.trim()).length;
  if (!nonempty) warnings.push('Empty anchor');
  else if (nonempty < 10) warnings.push('Fewer than 10 non-empty lines');
  if (lines.length > 160) warnings.push('More than 160 lines');
  return { ok: !errors.length, errors, warnings, line_count: lines.length, path };
}
export function scrubVisualText(value: string): string {
  for (const pattern of scrubPatterns) value = value.replace(pattern, '');
  return value.trim().replace(/\s+/g, ' ');
}
export function scrubAnchorPreserveLines(text: string): string {
  return text.replace(/[^\r\n\v\f\x1c-\x1e\u0085\u2028\u2029]+/g, (line) => {
    const clean = scrubVisualText(line);
    return clean && / {2,}$/.test(line) ? clean + '  ' : clean;
  });
}
const visualFields = [
  'screen_id',
  'screen_ids',
  'mapped_screens',
  'zone',
  'summary',
  'visual_evidence',
  'probe_id',
  'flow_id',
  'status',
  'severity',
  'rule_tag',
] as const;
export function sanitizeFactsForBlindP1(defects: readonly object[], probeSummaries: readonly object[] = []) {
  const facts: Record<string, string | string[]>[] = [];
  for (const record of [
    ...defects,
    ...probeSummaries.map((record) =>
      Object.fromEntries(
        Object.entries(record).filter(([k]) =>
          ['probe_id', 'flow_id', 'status', 'mapped_screens', 'screen_ids'].includes(k),
        ),
      ),
    ),
  ]) {
    const fact: Record<string, string | string[]> = {};
    for (const key of visualFields) {
      const v: unknown = (record as Record<string, unknown>)[key];
      if (typeof v === 'string') fact[key] = scrubVisualText(v);
      if (Array.isArray(v))
        fact[key] = v.filter((s): s is string => typeof s === 'string').map(scrubVisualText);
    }
    if (Object.keys(fact).length) facts.push(fact);
  }
  return facts;
}
