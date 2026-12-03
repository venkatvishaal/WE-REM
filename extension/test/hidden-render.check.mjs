// Hidden-tab rendering: the MAIN-world rAF shim and the outcome ladder. Usage: node test/hidden-render.check.mjs
// Chromium suspends rAF outright in hidden tabs; this simulates that (visibilityState 'hidden', rAF never fires)
// and checks a page that renders its rows inside rAF.
import assert from 'assert';
import { createRequire } from 'module';

const { build } = createRequire(new URL('../../frontend/package.json', import.meta.url))('esbuild');
const { chromium } = createRequire(new URL('../../backend/package.json', import.meta.url))('playwright');
const src = (p) => new URL(`../src/${p}`, import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const bundle = async (entry, extra = {}) => (await build({ entryPoints: [src(entry)], bundle: true, write: false, format: 'iife', ...extra })).outputFiles[0].text;

const shim = await bundle('content/visibility-shim.ts');
const engine = await bundle('content/universal-engine.ts', { globalName: 'UE' });
const outcomeMod = await bundle('shared/outcome.ts', { globalName: 'OUT' });
const { classifyOutcome } = new Function(`${outcomeMod}; return OUT;`)();

// ── Ladder (pure) ────────────────────────────────────────────────
const base = { login: false, seen: 0, visibilityState: 'visible', rafFrames: 10, shimActive: false, dueOnHost: 2 };
assert.strictEqual(classifyOutcome({ ...base, login: true, seen: 3 }), 'auth_expired', 'login beats everything');
assert.strictEqual(classifyOutcome({ ...base, seen: 2, visibilityState: 'hidden' }), 'synced', 'rows seen = synced, hidden or not');
assert.strictEqual(classifyOutcome({ ...base, visibilityState: 'hidden', rafFrames: 0, expected: 3 }), 'hidden_throttled', 'forced-hidden, nothing rendered -> hidden_throttled, not render_incomplete');
assert.strictEqual(classifyOutcome({ ...base, visibilityState: 'hidden', rafFrames: 0 }), 'hidden_throttled', 'first visit: due count stands in for expected');
assert.strictEqual(classifyOutcome({ ...base, expected: 3 }), 'render_incomplete', 'visible, expected rows, none seen');
assert.strictEqual(classifyOutcome({ ...base, visibilityState: 'unknown', expected: 3 }), 'render_incomplete', 'a failed probe is not evidence of hiding');
assert.strictEqual(classifyOutcome({ ...base, expected: 0 }), 'empty', 'zero expected, zero seen: a real empty account');
assert.strictEqual(classifyOutcome({ ...base, visibilityState: 'hidden', expected: 0 }), 'empty', 'empty is last but still reachable when hidden');

// ── Shim in a real browser ───────────────────────────────────────
const SIMULATE_HIDDEN = `
  window.__vis = 'hidden';
  Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => window.__vis });
  window.__nativeRaf = () => 0;            // suspended: never calls back
  window.requestAnimationFrame = window.__nativeRaf;
`;
// The portal renders its rows only after a few animation frames, like list virtualisers and React transitions do.
const PAGE = `<!doctype html><html><head></head><body><h1>Applications</h1>
<script>
  let n = 0;
  function frame() {
    if (++n < 3) return requestAnimationFrame(frame);
    document.body.insertAdjacentHTML('beforeend',
      '<div class="application-card"><div>Backend Engineer</div><div class="position-id">Job ID: 111</div><div class="status">Applied</div></div>' +
      '<div class="application-card"><div>Data Engineer</div><div class="position-id">Job ID: 222</div><div class="status">Applied</div></div>');
  }
  requestAnimationFrame(frame);
</script></body></html>`;

async function render(withShim) {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.addInitScript(SIMULATE_HIDDEN);       // runs first, like the browser hiding the tab
    if (withShim) await page.addInitScript(shim);    // document_start, MAIN world
    await page.route('https://portal.test/', (r) => r.fulfill({ contentType: 'text/html', body: PAGE }));
    await page.goto('https://portal.test/');
    await page.waitForTimeout(1500);
    await page.addScriptTag({ content: engine });
    const seen = await page.evaluate(() => window.UE.extractUniversalApplications(document).length);
    const shimActive = await page.evaluate(() => window.__jtRafShim === true);
    let restored = null;
    if (withShim) {
      restored = await page.evaluate(() => {
        window.__vis = 'visible';
        document.dispatchEvent(new Event('visibilitychange'));
        return window.requestAnimationFrame === window.__nativeRaf && window.__jtRafShim === undefined;
      });
    }
    return { seen, shimActive, restored };
  } finally {
    await browser.close();
  }
}

const without = await render(false);
assert.strictEqual(without.seen, 0, 'without the shim a hidden rAF page never renders');
assert.strictEqual(classifyOutcome({ ...base, seen: without.seen, visibilityState: 'hidden', rafFrames: 0, shimActive: false, expected: 2 }), 'hidden_throttled');

const withShim = await render(true);
assert.strictEqual(withShim.shimActive, true, 'shim marks the page');
assert.strictEqual(withShim.seen, 2, 'with the shim the rows render and are extracted');
assert.strictEqual(withShim.restored, true, 'becoming visible restores native rAF and clears the marker');

console.log('hidden-render check: all passed');
