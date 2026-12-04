import { searchDomain } from './design-index.js';
const roles = [
    ['Primary', 'primary'],
    ['Secondary', 'secondary'],
    ['CTA', 'cta'],
    ['Background', 'background'],
    ['Text', 'text'],
];
const checklist = [
    'No emojis as icons (use SVG: Heroicons/Lucide)',
    'cursor-pointer on all clickable elements',
    'Hover states with smooth transitions (150-300ms)',
    'Light mode: text contrast 4.5:1 minimum',
    'Focus states visible for keyboard nav',
    'prefers-reduced-motion respected',
    'Responsive: 375px, 768px, 1024px, 1440px',
];
export function formatMarkdown(d) {
    const { pattern, style, colors, typography: t } = d;
    const lines = ['## Design System: ' + d.project_name, '', '### Pattern', '- **Name:** ' + pattern.name];
    const field = (k, v) => {
        if (v)
            lines.push('- **' + k + ':** ' + v);
    };
    field('Conversion Focus', pattern.conversion);
    field('CTA Placement', pattern.cta_placement);
    field('Color Strategy', pattern.color_strategy);
    lines.push('- **Sections:** ' + pattern.sections, '', '### Style', '- **Name:** ' + style.name);
    field('Keywords', style.keywords);
    field('Best For', style.best_for);
    if (style.performance || style.accessibility)
        lines.push('- **Performance:** ' + style.performance + ' | **Accessibility:** ' + style.accessibility);
    lines.push('', '### Colors', '| Role | Hex |', '|------|-----|', ...roles.map(([name, k]) => '| ' + name + ' | ' + colors[k] + ' |'));
    if (colors.notes)
        lines.push('\n*Notes: ' + colors.notes + '*');
    lines.push('', '### Typography', '- **Heading:** ' + t.heading, '- **Body:** ' + t.body);
    field('Mood', t.mood);
    field('Best For', t.best_for);
    field('Google Fonts', t.google_fonts_url);
    if (t.css_import)
        lines.push('- **CSS Import:**', '```css', t.css_import, '```');
    if (d.key_effects)
        lines.push('', '### Key Effects', d.key_effects);
    if (d.anti_patterns)
        lines.push('', '### Avoid (Anti-patterns)', '- ' + d.anti_patterns.replaceAll(' + ', '\n- '));
    return [...lines, '', '### Pre-Delivery Checklist', ...checklist.map((c) => '- [ ] ' + c), ''].join('\n');
}
export function formatAsciiBox(d) {
    const { pattern, style, colors, typography: t } = d;
    const border = '+' + '-'.repeat(89) + '+', blank = '|' + ' '.repeat(90) + '|';
    const lines = [border];
    function line(s) {
        lines.push(s + ' '.repeat(Math.max(0, 90 - [...s].length)) + '|');
    }
    function wrap(s) {
        let current = '|     ';
        for (const w of s.split(/\s+/).filter(Boolean)) {
            if (current.length > 6 && [...current].length + [...w].length + 1 > 88) {
                line(current);
                current = '|     ';
            }
            current += (current.length > 6 ? ' ' : '') + w;
        }
        if (current.length > 6)
            line(current);
    }
    line('|  TARGET: ' + d.project_name + ' - RECOMMENDED DESIGN SYSTEM');
    lines.push(border, blank);
    line('|  PATTERN: ' + pattern.name);
    if (pattern.conversion)
        line('|     Conversion: ' + pattern.conversion);
    if (pattern.cta_placement)
        line('|     CTA: ' + pattern.cta_placement);
    line('|     Sections:');
    pattern.sections
        .split('>')
        .map((s) => s.trim())
        .filter(Boolean)
        .forEach((s, i) => line('|       ' + (i + 1) + '. ' + s));
    lines.push(blank);
    line('|  STYLE: ' + style.name);
    if (style.keywords)
        wrap('Keywords: ' + style.keywords);
    if (style.best_for)
        wrap('Best For: ' + style.best_for);
    if (style.performance || style.accessibility)
        line('|     Performance: ' + style.performance + ' | Accessibility: ' + style.accessibility);
    lines.push(blank);
    line('|  COLORS:');
    for (const [name, k] of roles)
        line('|     ' + (name + ':').padEnd(12) + colors[k]);
    if (colors.notes)
        wrap('Notes: ' + colors.notes);
    lines.push(blank);
    line('|  TYPOGRAPHY: ' + t.heading + ' / ' + t.body);
    if (t.mood)
        wrap('Mood: ' + t.mood);
    if (t.best_for)
        wrap('Best For: ' + t.best_for);
    if (t.google_fonts_url)
        line('|     Google Fonts: ' + t.google_fonts_url);
    if (t.css_import)
        line('|     CSS Import: ' + t.css_import.slice(0, 70) + '...');
    for (const [header, content] of [
        ['KEY EFFECTS:', d.key_effects],
        ['AVOID (Anti-patterns):', d.anti_patterns],
    ]) {
        if (content) {
            lines.push(blank);
            line('|  ' + header);
            wrap(content);
        }
    }
    lines.push(blank);
    line('|  PRE-DELIVERY CHECKLIST:');
    checklist.forEach((item) => line('|     [ ] ' + item));
    return [...lines, blank, border].join('\n');
}
export function formatMaster(d, timestamp) {
    const { style, typography, colors, pattern } = d;
    const lines = [];
    lines.push(`# Design System Master File

> **LOGIC:** When building a specific page, first check \`design-system/pages/[page-name].md\`.
> If that file exists, its rules **override** this Master file.
> If not, strictly follow the rules below.

---

**Project:** ${d.project_name}
**Generated:** ${timestamp}
**Category:** ${d.category}

---

## Global Rules

### Color Palette

| Role | Hex | CSS Variable |
|------|-----|--------------|
| Primary | \`${colors.primary}\` | \`--color-primary\` |
| Secondary | \`${colors.secondary}\` | \`--color-secondary\` |
| CTA/Accent | \`${colors.cta}\` | \`--color-cta\` |
| Background | \`${colors.background}\` | \`--color-background\` |
| Text | \`${colors.text}\` | \`--color-text\` |
`);
    if (colors.notes) {
        lines.push(`**Color Notes:** ${colors.notes}
`);
    }
    lines.push(`### Typography

- **Heading Font:** ${typography.heading}
- **Body Font:** ${typography.body}`);
    if (typography.mood) {
        lines.push(`- **Mood:** ${typography.mood}`);
    }
    if (typography.google_fonts_url) {
        lines.push(`- **Google Fonts:** [${typography.heading} + ${typography.body}](${typography.google_fonts_url})`);
    }
    lines.push(``);
    if (typography.css_import) {
        lines.push(`**CSS Import:**
\`\`\`css
${typography.css_import}
\`\`\`
`);
    }
    lines.push(`### Spacing Variables

| Token | Value | Usage |
|-------|-------|-------|
| \`--space-xs\` | \`4px\` / \`0.25rem\` | Tight gaps |
| \`--space-sm\` | \`8px\` / \`0.5rem\` | Icon gaps, inline spacing |
| \`--space-md\` | \`16px\` / \`1rem\` | Standard padding |
| \`--space-lg\` | \`24px\` / \`1.5rem\` | Section padding |
| \`--space-xl\` | \`32px\` / \`2rem\` | Large gaps |
| \`--space-2xl\` | \`48px\` / \`3rem\` | Section margins |
| \`--space-3xl\` | \`64px\` / \`4rem\` | Hero padding |

### Shadow Depths

| Level | Value | Usage |
|-------|-------|-------|
| \`--shadow-sm\` | \`0 1px 2px rgba(0,0,0,0.05)\` | Subtle lift |
| \`--shadow-md\` | \`0 4px 6px rgba(0,0,0,0.1)\` | Cards, buttons |
| \`--shadow-lg\` | \`0 10px 15px rgba(0,0,0,0.1)\` | Modals, dropdowns |
| \`--shadow-xl\` | \`0 20px 25px rgba(0,0,0,0.15)\` | Hero images, featured cards |

---

## Component Specs

### Buttons

\`\`\`css
/* Primary Button */
.btn-primary {
  background: ${colors.cta};
  color: white;
  padding: 12px 24px;
  border-radius: 8px;
  font-weight: 600;
  transition: all 200ms ease;
  cursor: pointer;
}

.btn-primary:hover {
  opacity: 0.9;
  transform: translateY(-1px);
}

/* Secondary Button */
.btn-secondary {
  background: transparent;
  color: ${colors.primary};
  border: 2px solid ${colors.primary};
  padding: 12px 24px;
  border-radius: 8px;
  font-weight: 600;
  transition: all 200ms ease;
  cursor: pointer;
}
\`\`\`

### Cards

\`\`\`css
.card {
  background: ${colors.background};
  border-radius: 12px;
  padding: 24px;
  box-shadow: var(--shadow-md);
  transition: all 200ms ease;
  cursor: pointer;
}

.card:hover {
  box-shadow: var(--shadow-lg);
  transform: translateY(-2px);
}
\`\`\`

### Inputs

\`\`\`css
.input {
  padding: 12px 16px;
  border: 1px solid #E2E8F0;
  border-radius: 8px;
  font-size: 16px;
  transition: border-color 200ms ease;
}

.input:focus {
  border-color: ${colors.primary};
  outline: none;
  box-shadow: 0 0 0 3px ${colors.primary}20;
}
\`\`\`

### Modals

\`\`\`css
.modal-overlay {
  background: rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(4px);
}

.modal {
  background: white;
  border-radius: 16px;
  padding: 32px;
  box-shadow: var(--shadow-xl);
  max-width: 500px;
  width: 90%;
}
\`\`\`

---

## Style Guidelines

**Style:** ${style.name}
`);
    if (style.keywords) {
        lines.push(`**Keywords:** ${style.keywords}
`);
    }
    if (style.best_for) {
        lines.push(`**Best For:** ${style.best_for}
`);
    }
    if (d.key_effects) {
        lines.push(`**Key Effects:** ${d.key_effects}
`);
    }
    lines.push(`### Page Pattern

**Pattern Name:** ${pattern.name}
`);
    if (pattern.conversion) {
        lines.push(`- **Conversion Strategy:** ${pattern.conversion}`);
    }
    if (pattern.cta_placement) {
        lines.push(`- **CTA Placement:** ${pattern.cta_placement}`);
    }
    lines.push(`- **Section Order:** ${pattern.sections}

---

## Anti-Patterns (Do NOT Use)
`);
    if (d.anti_patterns) {
        for (const issue of d.anti_patterns
            .split('+')
            .map((s) => s.trim())
            .filter(Boolean))
            lines.push('- ❌ ' + issue);
    }
    lines.push(`
### Additional Forbidden Patterns

- ❌ **Emojis as icons** — Use SVG icons (Heroicons, Lucide, Simple Icons)
- ❌ **Missing cursor:pointer** — All clickable elements must have cursor:pointer
- ❌ **Layout-shifting hovers** — Avoid scale transforms that shift layout
- ❌ **Low contrast text** — Maintain 4.5:1 minimum contrast ratio
- ❌ **Instant state changes** — Always use transitions (150-300ms)
- ❌ **Invisible focus states** — Focus states must be visible for a11y

---

## Pre-Delivery Checklist

Before delivering any UI code, verify:

- [ ] No emojis used as icons (use SVG instead)
- [ ] All icons from consistent icon set (Heroicons/Lucide)
- [ ] \`cursor-pointer\` on all clickable elements
- [ ] Hover states with smooth transitions (150-300ms)
- [ ] Light mode: text contrast 4.5:1 minimum
- [ ] Focus states visible for keyboard navigation
- [ ] \`prefers-reduced-motion\` respected
- [ ] Responsive: 375px, 768px, 1024px, 1440px
- [ ] No content hidden behind fixed navbars
- [ ] No horizontal scroll on mobile
`);
    return lines.join('\n');
}
const pageTypes = [
    [
        ['dashboard', 'admin', 'analytics', 'data', 'metrics', 'stats', 'monitor', 'overview'],
        'Dashboard / Data View',
    ],
    [['checkout', 'payment', 'cart', 'purchase', 'order', 'billing'], 'Checkout / Payment'],
    [['settings', 'profile', 'account', 'preferences', 'config'], 'Settings / Profile'],
    [['landing', 'marketing', 'homepage', 'hero', 'home', 'promo'], 'Landing / Marketing'],
    [['login', 'signin', 'signup', 'register', 'auth', 'password'], 'Authentication'],
    [['pricing', 'plans', 'subscription', 'tiers', 'packages'], 'Pricing / Plans'],
    [['blog', 'article', 'post', 'news', 'content', 'story'], 'Blog / Article'],
    [['product', 'item', 'detail', 'pdp', 'shop', 'store'], 'Product Detail'],
    [['search', 'results', 'browse', 'filter', 'catalog', 'list'], 'Search Results'],
    [['empty', '404', 'error', 'not found', 'zero'], 'Empty State'],
];
export function pageOverride(d, page, query, timestamp) {
    const context = (page + ' ' + query).toLowerCase();
    const style = searchDomain(context, 'style', 1).results?.[0], ux = searchDomain(context, 'ux', 3).results ?? [];
    const landing = searchDomain(context, 'landing', 1).results?.[0], best = style?.['Best For'].toLowerCase() ?? '';
    const type = pageTypes.find(([words]) => words.some((w) => context.includes(w)))?.[1] ??
        (/dashboard|data/.test(best)
            ? 'Dashboard / Data View'
            : /landing|marketing/.test(best)
                ? 'Landing / Marketing'
                : 'General');
    const layout = {}, spacing = {}, colors = {}, recommendations = [], components = [];
    if (style) {
        const keywords = style.Keywords.toLowerCase();
        if (/data|dense|dashboard|grid/.test(keywords)) {
            layout['Max Width'] = '1400px or full-width';
            layout.Grid = '12-column grid for data flexibility';
            spacing['Content Density'] = 'High — optimize for information display';
        }
        else if (/minimal|simple|clean|single/.test(keywords)) {
            layout['Max Width'] = '800px (narrow, focused)';
            layout.Layout = 'Single column, centered';
            spacing['Content Density'] = 'Low — focus on clarity';
        }
        else {
            layout['Max Width'] = '1200px (standard)';
            layout.Layout = 'Full-width sections, centered content';
        }
        if (style['Effects & Animation'])
            recommendations.push('Effects: ' + style['Effects & Animation']);
    }
    for (const r of ux) {
        if (r.Do)
            recommendations.push(r.Category + ': ' + r.Do);
        if (r["Don't"])
            components.push('Avoid: ' + r["Don't"]);
    }
    if (landing?.['Section Order'])
        layout.Sections = landing['Section Order'];
    if (landing?.['Primary CTA Placement'])
        recommendations.push('CTA Placement: ' + landing['Primary CTA Placement']);
    if (landing?.['Color Strategy'])
        colors.Strategy = landing['Color Strategy'];
    if (!Object.keys(layout).length)
        Object.assign(layout, { 'Max Width': '1200px', Layout: 'Responsive grid' });
    if (!recommendations.length)
        recommendations.push('Refer to MASTER.md for all design rules', 'Add specific overrides as needed for this page');
    const title = page
        .replace(/[-_]/g, ' ')
        .toLowerCase()
        .replace(/\b\w/g, (c) => c.toUpperCase());
    const lines = [
        '# ' + title + ' Page Overrides',
        '',
        '> **PROJECT:** ' + d.project_name,
        '> **Generated:** ' + timestamp,
        '> **Page Type:** ' + type,
        '',
        '> ⚠️ **IMPORTANT:** Rules in this file **override** the Master file (`design-system/MASTER.md`).',
        '> Only deviations from the Master are documented here. For all other rules, refer to the Master.',
        '',
        '---',
        '',
        '## Page-Specific Rules',
        '',
    ];
    for (const [section, values, key] of [
        ['Layout', layout, 'layout'],
        ['Spacing', spacing, 'spacing'],
        ['Typography', {}, 'typography'],
        ['Color', colors, 'colors'],
    ]) {
        const entries = Object.entries(values);
        lines.push('### ' + section + ' Overrides', '', ...(entries.length
            ? entries.map(([k, v]) => '- **' + k + ':** ' + v)
            : ['- No overrides — use Master ' + key]), '');
    }
    lines.push('### Component Overrides', '', ...(components.length
        ? components.map((c) => '- ' + c)
        : ['- No overrides — use Master component specs']), '', '---', '', '## Page-Specific Components', '', '- No unique components for this page', '', '---', '', '## Recommendations', '', ...recommendations.map((r) => '- ' + r), '');
    return lines.join('\n');
}
