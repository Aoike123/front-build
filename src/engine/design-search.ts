import fs from 'node:fs';
import { childPath, writeTextAtomic } from './fs-utils.js';
import { readRows, searchDomain, type Row } from './design-index.js';
import { formatAsciiBox, formatMarkdown, formatMaster, pageOverride } from './design-format.js';

export { BM25, clearDesignIndexCache, detectDomain, parseCsv, searchDomain, searchStack, tokenize } from './design-index.js';
export { formatAsciiBox, formatMarkdown } from './design-format.js';

function reasoningRule(category: string): Row | undefined {
  const lower = category.toLowerCase();
  const rules = readRows('ui-reasoning.csv');
  const cat = (r: Row) => r.UI_Category.toLowerCase();
  return (
    rules.find((r) => cat(r) === lower) ??
    rules.find((r) => cat(r).includes(lower) || lower.includes(cat(r))) ??
    rules.find((r) =>
      cat(r)
        .split(/[/\s-]+/)
        .some((w) => w && lower.includes(w)),
    )
  );
}
function bestStyle(results: Row[], priorities: string[]): Row {
  const words = priorities.map((p) => p.trim().toLowerCase());
  for (const w of words) {
    const match = results.find((r) => {
      const name = r['Style Category'].toLowerCase();
      return name.includes(w) || w.includes(name);
    });
    if (match) return match;
  }
  function score(r: Row) {
    const name = r['Style Category'].toLowerCase(),
      keys = r.Keywords.toLowerCase(),
      all = JSON.stringify(r).toLowerCase();
    return words.reduce(
      (sum, w) => sum + (name.includes(w) ? 10 : keys.includes(w) ? 3 : all.includes(w) ? 1 : 0),
      0,
    );
  }
  return [...results].sort((a, b) => score(b) - score(a))[0] ?? {};
}
export function buildDesignSystem(query: string, projectName?: string) {
  const rows = (d: string, n: number, q = query) => searchDomain(q, d, n).results ?? [];
  const category = rows('product', 1)[0]?.['Product Type'] ?? 'General',
    rule = reasoningRule(category);
  const priorities = (rule?.Style_Priority ?? 'Minimalism + Flat Design').split('+').map((w) => w.trim());
  const style = bestStyle(rows('style', 3, query + ' ' + priorities.slice(0, 2).join(' ')), priorities);
  const color = rows('color', 2)[0] ?? {},
    type = rows('typography', 2)[0] ?? {},
    landing = rows('landing', 2)[0] ?? {};
  let decision_rules: unknown = {};
  try {
    decision_rules = JSON.parse(rule?.Decision_Rules ?? '{}');
  } catch {
    /* A malformed optional rule has no overrides. */
  }
  return {
    project_name: projectName || query.toUpperCase(),
    category,
    pattern: {
      name: landing['Pattern Name'] ?? rule?.Recommended_Pattern ?? 'Hero + Features + CTA',
      sections: landing['Section Order'] ?? 'Hero > Features > CTA',
      cta_placement: landing['Primary CTA Placement'] ?? 'Above fold',
      color_strategy: landing['Color Strategy'] ?? '',
      conversion: landing['Conversion Optimization'] ?? '',
    },
    style: {
      name: style['Style Category'] ?? 'Minimalism',
      type: style.Type ?? 'General',
      effects: style['Effects & Animation'] ?? '',
      keywords: style.Keywords ?? '',
      best_for: style['Best For'] ?? '',
      performance: style.Performance ?? '',
      accessibility: style.Accessibility ?? '',
    },
    colors: {
      primary: color['Primary (Hex)'] ?? '#2563EB',
      secondary: color['Secondary (Hex)'] ?? '#3B82F6',
      cta: color['CTA (Hex)'] ?? '#F97316',
      background: color['Background (Hex)'] ?? '#F8FAFC',
      text: color['Text (Hex)'] ?? '#1E293B',
      notes: color.Notes ?? '',
    },
    typography: {
      heading: type['Heading Font'] ?? 'Inter',
      body: type['Body Font'] ?? 'Inter',
      mood: type['Mood/Style Keywords'] ?? rule?.Typography_Mood ?? 'Clean',
      best_for: type['Best For'] ?? '',
      google_fonts_url: type['Google Fonts URL'] ?? '',
      css_import: type['CSS Import'] ?? '',
    },
    key_effects: style['Effects & Animation'] || (rule?.Key_Effects ?? 'Subtle hover transitions'),
    anti_patterns: rule?.Anti_Patterns ?? '',
    decision_rules,
    severity: rule?.Severity ?? 'MEDIUM',
  };
}
export type DesignSystem = ReturnType<typeof buildDesignSystem>;

export interface DesignSystemOptions {
  outputFormat?: 'ascii' | 'markdown';
  format?: 'ascii' | 'markdown';
  persist?: boolean;
  outputDir?: string;
  page?: string;
}
export function generateDesignSystem(
  query: string,
  projectName?: string,
  options: DesignSystemOptions = {},
): string {
  const system = buildDesignSystem(query, projectName);
  if (options.persist) {
    const directory = childPath(
      childPath(options.outputDir ?? process.cwd(), 'design-system'),
      system.project_name.toLowerCase().replaceAll(' ', '-'),
    );
    const pages = childPath(directory, 'pages');
    const target = options.page
      ? childPath(pages, options.page.toLowerCase().replaceAll(' ', '-') + '.md')
      : null;
    fs.mkdirSync(pages, { recursive: true });
    const timestamp = new Date().toISOString().slice(0, 19).replace('T', ' ');
    writeTextAtomic(childPath(directory, 'MASTER.md'), formatMaster(system, timestamp));
    if (target && options.page) writeTextAtomic(target, pageOverride(system, options.page, query, timestamp));
  }
  return (options.outputFormat ?? options.format) === 'markdown'
    ? formatMarkdown(system)
    : formatAsciiBox(system);
}
