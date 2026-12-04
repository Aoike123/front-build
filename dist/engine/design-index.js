import fs from 'node:fs';
import path from 'node:path';
import { skillRoot } from './fs-utils.js';
const dataDir = path.join(skillRoot, 'anchor/ui-ux-pro-max/data');
const domains = {
    style: {
        file: 'styles.csv',
        search: ['Style Category', 'Keywords', 'Best For', 'Type', 'AI Prompt Keywords'],
        output: [
            'Style Category',
            'Type',
            'Keywords',
            'Primary Colors',
            'Effects & Animation',
            'Best For',
            'Performance',
            'Accessibility',
            'Framework Compatibility',
            'Complexity',
            'AI Prompt Keywords',
            'CSS/Technical Keywords',
            'Implementation Checklist',
            'Design System Variables',
        ],
    },
    color: {
        file: 'colors.csv',
        search: ['Product Type', 'Notes'],
        output: [
            'Product Type',
            'Primary (Hex)',
            'Secondary (Hex)',
            'CTA (Hex)',
            'Background (Hex)',
            'Text (Hex)',
            'Notes',
        ],
    },
    chart: {
        file: 'charts.csv',
        search: ['Data Type', 'Keywords', 'Best Chart Type', 'Accessibility Notes'],
        output: [
            'Data Type',
            'Keywords',
            'Best Chart Type',
            'Secondary Options',
            'Color Guidance',
            'Accessibility Notes',
            'Library Recommendation',
            'Interactive Level',
        ],
    },
    landing: {
        file: 'landing.csv',
        search: ['Pattern Name', 'Keywords', 'Conversion Optimization', 'Section Order'],
        output: [
            'Pattern Name',
            'Keywords',
            'Section Order',
            'Primary CTA Placement',
            'Color Strategy',
            'Conversion Optimization',
        ],
    },
    product: {
        file: 'products.csv',
        search: ['Product Type', 'Keywords', 'Primary Style Recommendation', 'Key Considerations'],
        output: [
            'Product Type',
            'Keywords',
            'Primary Style Recommendation',
            'Secondary Styles',
            'Landing Page Pattern',
            'Dashboard Style (if applicable)',
            'Color Palette Focus',
        ],
    },
    ux: {
        file: 'ux-guidelines.csv',
        search: ['Category', 'Issue', 'Description', 'Platform'],
        output: [
            'Category',
            'Issue',
            'Platform',
            'Description',
            'Do',
            "Don't",
            'Code Example Good',
            'Code Example Bad',
            'Severity',
        ],
    },
    typography: {
        file: 'typography.csv',
        search: ['Font Pairing Name', 'Category', 'Mood/Style Keywords', 'Best For', 'Heading Font', 'Body Font'],
        output: [
            'Font Pairing Name',
            'Category',
            'Heading Font',
            'Body Font',
            'Mood/Style Keywords',
            'Best For',
            'Google Fonts URL',
            'CSS Import',
            'Tailwind Config',
            'Notes',
        ],
    },
    icons: {
        file: 'icons.csv',
        search: ['Category', 'Icon Name', 'Keywords', 'Best For'],
        output: ['Category', 'Icon Name', 'Keywords', 'Library', 'Import Code', 'Usage', 'Best For', 'Style'],
    },
    react: {
        file: 'react-performance.csv',
        search: ['Category', 'Issue', 'Keywords', 'Description'],
        output: [
            'Category',
            'Issue',
            'Platform',
            'Description',
            'Do',
            "Don't",
            'Code Example Good',
            'Code Example Bad',
            'Severity',
        ],
    },
    web: {
        file: 'web-interface.csv',
        search: ['Category', 'Issue', 'Keywords', 'Description'],
        output: [
            'Category',
            'Issue',
            'Platform',
            'Description',
            'Do',
            "Don't",
            'Code Example Good',
            'Code Example Bad',
            'Severity',
        ],
    },
};
const stacks = [
    'html-tailwind',
    'react',
    'nextjs',
    'astro',
    'vue',
    'nuxtjs',
    'nuxt-ui',
    'svelte',
    'swiftui',
    'react-native',
    'flutter',
    'shadcn',
    'jetpack-compose',
];
const keywords = {
    color: ['color', 'palette', 'hex', '#', 'rgb'],
    chart: ['chart', 'graph', 'visualization', 'trend', 'bar', 'pie', 'scatter', 'heatmap', 'funnel'],
    landing: ['landing', 'page', 'cta', 'conversion', 'hero', 'testimonial', 'pricing', 'section'],
    product: [
        'saas',
        'ecommerce',
        'e-commerce',
        'fintech',
        'healthcare',
        'gaming',
        'portfolio',
        'crypto',
        'dashboard',
    ],
    style: [
        'style',
        'design',
        'ui',
        'minimalism',
        'glassmorphism',
        'neumorphism',
        'brutalism',
        'dark mode',
        'flat',
        'aurora',
        'prompt',
        'css',
        'implementation',
        'variable',
        'checklist',
        'tailwind',
    ],
    ux: [
        'ux',
        'usability',
        'accessibility',
        'wcag',
        'touch',
        'scroll',
        'animation',
        'keyboard',
        'navigation',
        'mobile',
    ],
    typography: ['font', 'typography', 'heading', 'serif', 'sans'],
    icons: ['icon', 'icons', 'lucide', 'heroicons', 'symbol', 'glyph', 'pictogram', 'svg icon'],
    react: [
        'react',
        'next.js',
        'nextjs',
        'suspense',
        'memo',
        'usecallback',
        'useeffect',
        'rerender',
        'bundle',
        'waterfall',
        'barrel',
        'dynamic import',
        'rsc',
        'server component',
    ],
    web: [
        'aria',
        'focus',
        'outline',
        'semantic',
        'virtualize',
        'autocomplete',
        'form',
        'input type',
        'preconnect',
    ],
};
export function parseCsv(source) {
    const text = source.replace(/^\uFEFF/, '');
    const records = [];
    let header, fields = [], value = '', quoted = false, closed = false;
    let started = false;
    function record() {
        if (started) {
            fields.push(value);
            if (!header)
                header = fields;
            else
                records.push(Object.fromEntries(header.map((key, i) => [key, fields[i] ?? ''])));
        }
        fields = [];
        value = '';
        started = false;
        closed = false;
    }
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (quoted) {
            if (c !== '"')
                value += c;
            else if (text[i + 1] === '"') {
                value += '"';
                i++;
            }
            else {
                quoted = false;
                closed = true;
            }
        }
        else if (c === '\n' || c === '\r') {
            if (c === '\r' && text[i + 1] === '\n')
                i++;
            record();
        }
        else if (c === ',') {
            started = true;
            fields.push(value);
            value = '';
            closed = false;
        }
        else {
            if (closed)
                throw new Error('Unexpected text after quoted CSV field');
            started = true;
            if (c === '"' && !value)
                quoted = true;
            else
                value += c;
        }
    }
    if (quoted)
        throw new Error('Unterminated quoted CSV field');
    record();
    return records;
}
export function tokenize(text) {
    return (text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).filter((w) => [...w].length > 2);
}
export class BM25 {
    k1;
    b;
    documents = [];
    idf = new Map();
    average = 0;
    constructor(k1 = 1.5, b = 0.75) {
        this.k1 = k1;
        this.b = b;
    }
    fit(documents) {
        const frequency = new Map();
        this.documents = documents.map((doc) => {
            const terms = tokenize(doc), counts = new Map();
            for (const term of terms)
                counts.set(term, (counts.get(term) ?? 0) + 1);
            for (const term of counts.keys())
                frequency.set(term, (frequency.get(term) ?? 0) + 1);
            return { length: terms.length, counts };
        });
        const n = documents.length;
        this.average = n ? this.documents.reduce((sum, d) => sum + d.length, 0) / n : 0;
        this.idf = new Map([...frequency].map(([t, count]) => [t, Math.log((n - count + 0.5) / (count + 0.5) + 1)]));
        return this;
    }
    score(query) {
        const terms = tokenize(query);
        return this.documents
            .map((d, i) => {
            let score = 0;
            for (const term of terms) {
                const tf = d.counts.get(term);
                if (tf)
                    score +=
                        (this.idf.get(term) * (tf * (this.k1 + 1))) /
                            (tf + this.k1 * (1 - this.b + (this.b * d.length) / this.average));
            }
            return [i, score];
        })
            .sort((a, b) => b[1] - a[1]);
    }
}
const cache = new Map();
export function clearDesignIndexCache() {
    cache.clear();
}
function cachedCsv(file) {
    const resolved = path.resolve(dataDir, file);
    const stat = fs.statSync(resolved, { throwIfNoEntry: false });
    if (!stat) {
        cache.delete(resolved);
        return;
    }
    const cached = cache.get(resolved);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size)
        return cached;
    const rows = parseCsv(fs.readFileSync(resolved, 'utf8'));
    const entry = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        rows: Object.freeze(rows.map((row) => Object.freeze(row))),
        indices: new Map(),
    };
    cache.set(resolved, entry);
    return entry;
}
export function readRows(file) {
    return cachedCsv(file)?.rows ?? [];
}
function searchRows(query, config, maxResults) {
    const csv = cachedCsv(config.file);
    if (!csv)
        return;
    const { rows, indices } = csv;
    const key = JSON.stringify(config.search);
    let index = indices.get(key);
    if (!index) {
        index = new BM25().fit(rows.map((r) => config.search.map((k) => r[k] ?? '').join(' ')));
        indices.set(key, index);
    }
    return index
        .score(query)
        .slice(0, Math.max(0, maxResults))
        .filter(([, score]) => score > 0)
        .map(([i]) => Object.fromEntries(config.output.filter((k) => Object.hasOwn(rows[i], k)).map((k) => [k, rows[i][k]])));
}
export function detectDomain(query) {
    const lower = query.toLowerCase();
    let best = 'style', max = 0;
    for (const [d, words] of Object.entries(keywords)) {
        const score = words.filter((w) => lower.includes(w)).length;
        if (score > max) {
            max = score;
            best = d;
        }
    }
    return best;
}
export function searchDomain(query, domain = detectDomain(query), maxResults = 3) {
    const config = Object.hasOwn(domains, domain) ? domains[domain] : domains.style;
    const results = searchRows(query, config, maxResults);
    if (!results)
        return { error: 'File not found: ' + path.join(dataDir, config.file), domain };
    return { domain, query, file: config.file, count: results.length, results };
}
export function searchStack(query, stack, maxResults = 3) {
    if (!stacks.includes(stack))
        return { error: 'Unknown stack: ' + stack + '. Available: ' + stacks.join(', ') };
    const file = 'stacks/' + stack + '.csv', search = ['Category', 'Guideline', 'Description', 'Do', "Don't"];
    const results = searchRows(query, { file, search, output: [...search, 'Code Good', 'Code Bad', 'Severity', 'Docs URL'] }, maxResults);
    if (!results)
        return { error: 'Stack file not found: ' + path.join(dataDir, file), stack };
    return { domain: 'stack', stack, query, file, count: results.length, results };
}
