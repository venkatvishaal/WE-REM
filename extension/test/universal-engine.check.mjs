// Runs the universal engine in real Chromium against card-layout fixtures. Usage: node test/universal-engine.check.mjs
import assert from 'assert';
import { createRequire } from 'module';

// Same dependency lookup as build.mjs: esbuild from frontend/, playwright from backend/
const { build } = createRequire(new URL('../../frontend/package.json', import.meta.url))('esbuild');
const { chromium } = createRequire(new URL('../../backend/package.json', import.meta.url))('playwright');

const bundle = await build({
  entryPoints: [new URL('../src/content/universal-engine.ts', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')],
  bundle: true, write: false, format: 'iife', globalName: 'UE',
});

// Shaped like careers.qualcomm.com/careers/applications: titles in plain divs, Job ID in a "position"-class div,
// and an intro block whose copy mentions "job applications" next to a status filter chip.
const qualcomm = `
<h1>Applications</h1>
<div class="applications-intro">
  <p>Keep track of all your job applications, organized by their current status. Stay informed and manage your career journey efficiently and accurately.</p>
  <span class="chip">Applied</span>
</div>
<div class="tabs"><span>Submitted 2</span><span>Drafts</span><span>Inactive 3</span></div>
<div class="application-card">
  <div>2027 Campus Hire_Associate Engineer_SW</div>
  <div>Hyderabad, Telangāna, India +1 more</div>
  <div class="position-id">Job ID: 3094023</div>
  <div class="status">Applied</div><div>Applied on Jul 19, 2026</div>
</div>
<div class="application-card">
  <div>2027 Campus Hire_Engineer_SW</div>
  <div>Hyderabad, Telangāna, India</div>
  <div class="position-id">Job ID: 3094022</div>
  <div class="status">Applied</div><div>Applied on Jul 18, 2026</div>
</div>`;

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.setContent(qualcomm);
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const apps = await page.evaluate(() => window.UE.extractUniversalApplications(document));
  const titles = apps.map((a) => a.jobTitle).sort();
  assert.deepStrictEqual(titles, ['2027 Campus Hire_Associate Engineer_SW', '2027 Campus Hire_Engineer_SW'], `titles: ${JSON.stringify(titles)}`);
  assert.deepStrictEqual(apps.map((a) => a.requisitionId).sort(), ['3094022', '3094023']);
  console.log('universal-engine check: all passed');
} finally {
  await browser.close();
}
