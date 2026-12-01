/**
 * frontbuild Isolated Fixture Blueprint 4/4: Zero-Config E2E Task Usability Probe (P5 ONLY)
 *
 * Isolation Rules:
 * - Created & executed ONLY when Panel 5 is selected.
 * - Uses Playwright route interception / local isolated mock gateway — NEVER couples to real backend!
 * - Outputs ONLY `flows.json` + key step screenshots.
 */
import fs from 'node:fs';
import path from 'node:path';

export const FLOW_SPECS = [
  {
    flow_id: 'F1-zero-config-onboarding',
    name: 'Zero-config setup -> live draft test -> save -> outer status sync',
    urlPath: '/settings',
    mapped_screens: ['01-home-dark-1440x900'],
    async execute(page, stepShot) {
      // Example isolated mock gateway (decoupled from real backend)
      await page.route('**/api/provider/test', async (route) => {
        const body = route.request().postDataJSON?.() || {};
        if (!body.baseUrl) {
          return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: '缺少服务地址' }) });
        }
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, models: ['model-a', 'model-b'] }) });
      });

      await stepShot('01-initial');
      return { status: 'PASS', notes: 'Replace with real zero-config click/input/assert steps for this project.' };
    },
  },
];

async function main() {
  const outDirIdx = process.argv.indexOf('--out-dir');
  const outDir = path.resolve(outDirIdx > -1 ? process.argv[outDirIdx + 1] : '.frontbuild/flows');
  const urlIdx = process.argv.indexOf('--base-url');
  const baseUrl = urlIdx > -1 ? process.argv[urlIdx + 1] : 'http://127.0.0.1:4173';
  const { chromium } = await import('playwright');
  fs.mkdirSync(path.join(outDir, 'shots'), { recursive: true });

  const browser = await chromium.launch();
  const flows = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    for (const spec of FLOW_SPECS) {
      const shots = [];
      const stepShot = async (label) => {
        const sp = path.join(outDir, 'shots', `${spec.flow_id}-${label}.png`);
        await page.screenshot({ path: sp });
        shots.push(sp);
      };
      try {
        await page.goto(`${baseUrl}${spec.urlPath}`, { waitUntil: 'networkidle' });
        const res = await spec.execute(page, stepShot);
        flows.push({ flow_id: spec.flow_id, name: spec.name, mapped_screens: spec.mapped_screens, shots, ...res });
      } catch (err) {
        await stepShot('error').catch(() => {});
        flows.push({ flow_id: spec.flow_id, name: spec.name, mapped_screens: spec.mapped_screens, shots, status: 'BLOCKER', notes: String(err) });
      }
    }
    await context.close();
  } finally {
    await browser.close();
  }

  const outJson = path.join(outDir, 'flows.json');
  fs.writeFileSync(outJson, JSON.stringify({ generated_at: new Date().toISOString(), flows }, null, 2), 'utf8');
  console.log(`Flows probe complete -> ${outJson}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
