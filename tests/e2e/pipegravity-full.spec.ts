// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test, expect, type FrameLocator, type Page } from '@playwright/test';
import { createMockGhBin, REPO_ROOT, startMcpHostHarness } from './host-harness.mjs';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pg-e2e-${prefix}-`));
}

function initGitRepoWithCommit(dir: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  spawnSync('git', ['init', '-b', 'main'], { cwd: dir });
  spawnSync('git', ['config', 'user.name', 'E2E Builder'], { cwd: dir });
  spawnSync('git', ['config', 'user.email', 'e2e@example.com'], { cwd: dir });
  spawnSync('git', ['add', '-A'], { cwd: dir });
  spawnSync('git', ['commit', '-m', 'Initial commit'], { cwd: dir });
}

function appFrame(page: Page): FrameLocator {
  return page.frameLocator('#mcp-app-frame');
}

async function getHostEvents(page: Page): Promise<Array<{ type: string; params: Record<string, unknown> }>> {
  return page.evaluate(() => (window as unknown as { __PG_HOST_EVENTS__: Array<{ type: string; params: Record<string, unknown> }> }).__PG_HOST_EVENTS__ || []);
}

async function assertNoHorizontalOverlap(
  frame: FrameLocator,
  selA: string,
  selB: string,
) {
  const boxA = await frame.locator(selA).boundingBox();
  const boxB = await frame.locator(selB).boundingBox();
  expect(boxA).not.toBeNull();
  expect(boxB).not.toBeNull();
  if (!boxA || !boxB) return;
  const vertOverlap = boxA.y < boxB.y + boxB.height - 1 && boxB.y < boxA.y + boxA.height - 1;
  const horizOverlap = boxA.x < boxB.x + boxB.width - 1 && boxB.x < boxA.x + boxA.width - 1;
  expect(vertOverlap && horizOverlap).toBe(false);
}

test.describe('PipeGravity Full Real-Browser E2E Suite', () => {
  test('Suite 1: Welcome onboarding (+ New, Open, Clone Git, Folder Browser, Connect Chat)', async ({
    page,
  }) => {
    const parentDir = makeTempDir('parent');
    const sourceRepo = makeTempDir('clone-src');
    initGitRepoWithCommit(sourceRepo, {
      'index.html': '<!doctype html><html><body><h1>Cloned E2E Site</h1></body></html>',
    });

    const harness = await startMcpHostHarness();
    try {
      await page.goto(harness.hostUrl({}));
      const app = appFrame(page);

      // Welcome card renders cleanly in collapsed pills-only mode (no forms shown upfront)
      await expect(app.locator('#unbound-project-overlay')).toBeVisible();
      await expect(app.getByText('Welcome to PipeGravity')).toBeVisible();
      await expect(app.locator('#unbound-proj-name')).toBeHidden();
      await expect(app.locator('#unbound-clone-url')).toBeHidden();
      await expect(app.locator('#unbound-existing-dir')).toBeHidden();

      // 1-click "Sync from chat →" dispatches a chat message
      await app.locator('#btn-ask-chat-folder').click();
      await expect
        .poll(async () => (await getHostEvents(page)).some((e) => e.type === 'message'))
        .toBe(true);

      // Expand Start New pill -> intent-first starter chip auto-populates idea prompt & derived app slug
      await app.locator('[data-welcome-tab="create"]').click();
      await app.locator('[data-starter-slug="landing-showcase"]').click();
      await expect(app.locator('#unbound-proj-name')).toHaveValue('landing-showcase');

      // Clicking the active Start New pill again collapses it cleanly back to pills-only view
      await app.locator('[data-welcome-tab="create"]').click();
      await expect(app.locator('#unbound-proj-name')).toBeHidden();

      // Switch to Import GitHub tab -> verify mandatory save location, then pick suggested folder & reject flag-injection URL
      await app.locator('[data-welcome-tab="clone"]').click();
      await app.locator('#unbound-clone-url').fill('--upload-pack=evil');
      await app.locator('#btn-clone-repo').click();
      await expect(app.locator('#pg-toast')).toContainText(/Choose where to save/i);
      await app.locator('[data-pick-parent]').first().click();
      await app.locator('#btn-clone-repo').click();
      await expect(app.locator('#pg-toast')).toContainText(/valid Git repository URL/i);

      // Switch to Start New tab -> verify custom name entry, then open existing repo via Open Local
      await app.locator('[data-welcome-tab="create"]').click();
      await app.locator('#unbound-proj-name').fill('cozy-e2e-app');
      await app.locator('[data-welcome-tab="open"]').click();
      await app.locator('#unbound-existing-dir').fill(sourceRepo);
      await app.locator('#btn-open-existing-dir').click();

      // Bound! Live preview iframe loads Cloned E2E Site
      await expect(app.locator('#unbound-project-overlay')).toBeHidden();
      const previewFrame = app.frameLocator('#preview-iframe');
      await expect(previewFrame.getByRole('heading', { name: 'Cloned E2E Site' })).toBeVisible();
    } finally {
      await harness.close();
      fs.rmSync(parentDir, { recursive: true, force: true });
      fs.rmSync(sourceRepo, { recursive: true, force: true });
    }
  });

  test('Suite 2 & 3: Responsive Topbar (1100px / 520px / 320px), Viewport Cycle, Route Nav, Reload & Visual Select', async ({
    page,
  }) => {
    const ws = makeTempDir('preview-select');
    initGitRepoWithCommit(ws, {
      'index.html': `<!doctype html><html><head><title>Home</title></head><body>
        <h1 id="hero-heading" data-testid="hero-title">Welcome Builder</h1>
        <a href="/about.html">About</a>
      </body></html>`,
      'about.html': '<!doctype html><html><head><title>About</title></head><body><h1>About Page</h1></body></html>',
    });

    const harness = await startMcpHostHarness();
    try {
      await page.goto(harness.hostUrl({ workspacePath: ws }));
      const app = appFrame(page);
      const preview = app.frameLocator('#preview-iframe');

      await expect(preview.locator('#hero-heading')).toBeVisible();

      // Check 0px overlap across Wide (1100px), Narrow (520px), and Extra-Narrow (320px) viewports
      for (const width of [1100, 520, 320]) {
        await page.setViewportSize({ width, height: 800 });
        await page.waitForTimeout(150);
        await assertNoHorizontalOverlap(app, '.pg-preview-cluster', '.pg-center-bar');
        await assertNoHorizontalOverlap(app, '.pg-center-bar', '#btn-publish-cta');
        await assertNoHorizontalOverlap(app, '.pg-preview-cluster', '#btn-publish-cta');
      }
      await page.setViewportSize({ width: 1120, height: 820 });

      // Viewport cycle: Desktop -> Tablet -> Mobile -> Desktop + Rotate
      await app.locator('#btn-device-cycle').click();
      await expect(app.locator('#viewport-dims')).toContainText('768×1024');
      await app.locator('#btn-rotate').click();
      await expect(app.locator('#viewport-dims')).toContainText('1024×768');
      await app.locator('#btn-device-cycle').click();
      await expect(app.locator('#viewport-dims')).toContainText('844×390');
      await app.locator('#btn-device-cycle').click();
      await expect(app.locator('#viewport-dims')).toBeHidden();

      // Visual Select element picker inside nested preview iframe!
      await app.locator('#btn-inspect').click();
      await expect(app.locator('#btn-inspect')).toHaveClass(/active-toggle/);
      await preview.locator('#hero-heading').click();
      await expect(app.locator('#selection-bar')).toHaveClass(/visible/);
      await expect(app.locator('#selection-summary')).toContainText('#hero-heading');

      const events = await getHostEvents(page);
      const ctxEvent = events.find((e) => e.type === 'updateModelContext');
      expect(ctxEvent).toBeDefined();
      expect(JSON.stringify(ctxEvent?.params)).toContain('#hero-heading');

      await app.locator('#btn-clear-selection').click();
      await expect(app.locator('#selection-bar')).not.toHaveClass(/visible/);

      // Route navigation to /about.html & reload
      await app.locator('#route-input').fill('/about.html');
      await app.locator('#route-input').press('Enter');
      await expect(preview.getByRole('heading', { name: 'About Page' })).toBeVisible();
      await app.locator('#btn-nav-reload').click();
      await expect(preview.getByRole('heading', { name: 'About Page' })).toBeVisible();
    } finally {
      await harness.close();
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  test('Suite 4 & 5: App Runtime Error Gate, Clear & Recheck, Preview-First Gate, Stage/Prod Publish & PR Form', async ({
    page,
  }) => {
    const ws = makeTempDir('publish-flow');
    const bareRemote = makeTempDir('bare-remote');
    spawnSync('git', ['init', '--bare', '-b', 'main'], { cwd: bareRemote });

    initGitRepoWithCommit(ws, {
      'index.html': `<!doctype html><html><body>
        <h1>App Under Test</h1>
        <button id="boom" onclick="setTimeout(() => { throw new Error('Simulated preview crash'); }, 0)">Crash</button>
      </body></html>`,
      '.pipegravity.json': JSON.stringify({
        projectName: 'e2e-shop',
        stageUrl: 'https://old-preview.web.app',
        prodUrl: 'https://shop.example.com',
        gates: {
          fastCheck: 'node -e "console.log(\'checks-ok\')"',
          deployStage: 'node -e "console.log(\'Channel URL (preview): https://new-preview-99.web.app\')"',
          deployProd: 'node -e "console.log(\'Production URL: https://shop-prod.web.app\')"',
          rollbackProd: 'node -e "console.log(\'rolled-back\')"',
        },
      }),
    });
    spawnSync('git', ['remote', 'add', 'origin', `file://${bareRemote}`], { cwd: ws });
    spawnSync('git', ['push', '-u', 'origin', 'main'], { cwd: ws });

    const mockGh = createMockGhBin({ authenticated: true, login: 'e2e-builder' });
    const harness = await startMcpHostHarness({
      extraEnv: { PATH: `${mockGh.binDir}:${process.env.PATH}` },
    });
    try {
      await page.goto(harness.hostUrl({ workspacePath: ws }));
      const app = appFrame(page);
      const preview = app.frameLocator('#preview-iframe');
      await expect(preview.locator('#boom')).toBeVisible();

      // 1. Trigger a real runtime error in the previewed app -> Publish dot turns red & gates releases!
      await preview.locator('#boom').click();
      await expect(app.locator('#btn-errors')).toBeVisible();
      await expect(app.locator('#publish-status-dot')).toHaveClass(/error/);

      await app.locator('#btn-publish-cta').click();
      await expect(app.locator('#publish-popover')).toContainText('Fix preview error');
      await expect(app.locator('#pub-toggle-pr')).toHaveCount(0);

      // Click "Clear & Recheck" -> clears error and unlocks Publish stages!
      await app.locator('#pub-clear-recheck').click();
      await expect(app.locator('#btn-errors')).toBeHidden();
      await expect(app.locator('#publish-popover')).toContainText('Preview live & clean');
      await expect(app.locator('#pub-toggle-pr')).toBeVisible();

      // 2. Empty-branch PR attempt -> shows error toast, keeps PR form open & preserves typed title!
      await app.locator('#pub-toggle-pr').click();
      await app.locator('#pub-pr-title').fill('My Kept PR Title');
      await app.locator('#pub-submit-pr').click();
      await expect(app.locator('#pg-toast')).toContainText(/No uncommitted changes/i);
      await expect(app.locator('#pub-pr-title')).toBeVisible();
      await expect(app.locator('#pub-pr-title')).toHaveValue('My Kept PR Title');
      await app.locator('#pub-cancel-pr').click();

      // 3. Run Checks + Deploy to Stage (auto-captures new preview URL!)
      await app.locator('#publish-popover [data-run-step="fast_check"]').click();
      await expect(app.locator('#publish-popover')).toContainText('✓ Checks');

      await app.locator('#publish-popover [data-run-step="deploy_stage"]').click();
      await expect(app.locator('#publish-popover')).toContainText('new-preview-99.web.app');

      // 4. Promote to Production -> requires 2-step confirmProd checklist, custom prodUrl stays pinned!
      await app.locator('#btn-req-prod').click();
      await expect(app.locator('#publish-popover')).toContainText('Confirm Promote to Production');
      await expect(app.locator('#publish-popover')).toContainText('Preview ✓');
      await app.locator('#btn-confirm-prod').click();
      await expect(app.locator('#publish-popover')).toContainText('✓ Prod');
      await expect(app.locator('#publish-popover')).toContainText('shop.example.com');

      // 5. Stop Preview Server -> Preview-First amber gate blocks releases until restarted!
      await app.locator('#btn-publish-cta').click(); // close popover
      await app.locator('#btn-open-settings').click();
      await app.locator('#set-btn-toggle-srv').click();
      await expect(app.locator('#drawer-settings')).toContainText('Stopped');
      await app.locator('#btn-close-settings').click();
      await app.locator('#btn-publish-cta').click();
      await expect(app.locator('#publish-popover')).toContainText('Preview your changes first');
      await app.locator('#pub-start-preview').click();
      await expect(app.locator('#publish-popover')).toContainText('Preview live & clean');
    } finally {
      await harness.close();
      mockGh.cleanup();
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(bareRemote, { recursive: true, force: true });
    }
  });

  test('Suite 6 & 7: History Exact Restore, Secret Scanner, All 5 Settings Scopes, Guest vs Signed-In About & 6s Poll Focus', async ({
    page,
  }) => {
    const ws = makeTempDir('settings-history');
    initGitRepoWithCommit(ws, {
      'index.html': '<!doctype html><html><body><h1>V1</h1></body></html>',
      '.env.local': 'API_URL=https://api.example.com\nSECRET_KEY=top_secret_val_999\n',
    });

    const emptyGhConfig = makeTempDir('gh-guest-cfg');
    const harness = await startMcpHostHarness({
      extraEnv: { GH_CONFIG_DIR: emptyGhConfig, GITHUB_TOKEN: '', GH_TOKEN: '' },
    });
    try {
      await page.goto(harness.hostUrl({ workspacePath: ws }));
      const app = appFrame(page);

      // --- HISTORY DRAWER ---
      await app.locator('#btn-open-history').click();
      // Secret scanner blocks committing a live token
      fs.writeFileSync(path.join(ws, 'leak.txt'), 'token=sk-ant-api03-123456789012345678901234567890\n');
      await app.locator('#cp-msg-input').fill('should block');
      await app.locator('#btn-save-cp').click();
      await expect(app.locator('#pg-toast')).toContainText(/Secret Scanner/i);
      fs.unlinkSync(path.join(ws, 'leak.txt'));

      // Clean checkpoint adding `extra.txt`, then Exact Restore to Initial commit removes `extra.txt`!
      fs.writeFileSync(path.join(ws, 'extra.txt'), 'added in v2\n');
      await app.locator('#cp-msg-input').fill('add extra file');
      await app.locator('#btn-save-cp').click();
      await expect(app.locator('#pg-toast')).toContainText(/Saved checkpoint/i);
      expect(fs.existsSync(path.join(ws, 'extra.txt'))).toBe(true);

      // Expand the second (Initial commit) collapsible item and restore it
      const initDetails = app.locator('.pg-history-item', { hasText: 'Initial commit' });
      await initDetails.locator('summary').first().click();
      await initDetails.locator('[data-mode="restore"]').click();
      await initDetails.locator('[data-confirm-restore]').click();
      await expect(app.locator('#pg-toast')).toContainText(/Restored checkpoint/i);
      expect(fs.existsSync(path.join(ws, 'extra.txt'))).toBe(false);
      await app.locator('#btn-close-history').click();

      // --- SETTINGS: GENERAL (API Keys without .env.example + 6s Poll Focus Preservation) ---
      await app.locator('#btn-open-settings').click();
      await expect(app.locator('#drawer-settings-body')).toContainText('2 Keys in .env');
      await expect(app.locator('#btn-reveal-folder')).toBeVisible();
      await app.locator('#btn-init-env').click(); // Generates names-only .env.example
      await expect(app.locator('#drawer-settings-body')).toContainText('2/2 Ready');
      const generatedExample = fs.readFileSync(path.join(ws, '.env.example'), 'utf8');
      expect(generatedExample).toContain('API_URL=');
      expect(generatedExample).not.toContain('top_secret_val_999');

      // Open Advanced Server Config <details>, focus input, type draft, and survive a 6.5s poll!
      const serverDetails = app.locator('#drawer-settings-body details', {
        hasText: 'Advanced Server Config',
      });
      await serverDetails.locator('summary').click();
      const devCmdInput = app.locator('#set-dev-cmd');
      await devCmdInput.fill('npm run dev:custom-poll');
      await devCmdInput.focus();
      await page.waitForTimeout(6600);
      await expect(devCmdInput).toBeFocused();
      await expect(devCmdInput).toHaveValue('npm run dev:custom-poll');

      // --- SETTINGS: GITHUB (Connect, De-Duplicated PR Link & 2-step Disconnect inside Manage) ---
      await app.locator('#scope-tab-github').click();
      await app.locator('#btn-toggle-remote-url').click();
      await app.locator('#remote-url-input').fill('rbaccaro/pipegravity');
      await app.locator('#btn-save-remote-url').click();
      await expect(app.locator('#drawer-settings-body')).toContainText('github.com/rbaccaro/pipegravity');
      await expect(app.locator('#btn-jump-publish-pr')).toBeVisible();
      await app.locator('#drawer-settings-body details summary', {
        hasText: 'Manage Repo, Forks & Connection',
      }).click();
      await app.locator('#btn-req-disconnect-remote').click();
      await app.locator('#btn-confirm-disconnect-remote').click();
      await expect(app.locator('#drawer-settings-body')).toContainText('Not connected to a remote repository');

      // --- SETTINGS: QUALITY & PROVIDER-FIRST HOSTING ---
      await app.locator('#scope-tab-quality').click();
      await expect(app.locator('#drawer-settings-body')).toContainText('Project Instructions (Antigravity)');
      await app.locator('#scope-tab-hosting').click();
      await expect(app.locator('#drawer-settings-body')).toContainText('Firebase Hosting');
      await app.locator('[data-hosting-provider="cloudrun"]').click();
      await expect(app.locator('#btn-setup-cloudrun')).toBeVisible();
      await app.locator('[data-hosting-provider="custom"]').click();
      await expect(app.locator('#set-prod-url')).toBeVisible();

      // --- SETTINGS: HELP (Quick Guide + Updates + Guest GitHub Bug Flow + Plugin Error Banner) ---
      await app.locator('#scope-tab-help').click();
      await expect(app.locator('#drawer-settings-body')).toContainText('PipeGravity Plugin Feedback');
      await expect(app.locator('#drawer-settings-body')).toContainText('GitHub Guest');
      await app.locator('[data-fb-kind="bug"]').click();
      await expect(app.locator('#btn-evolve-source-pr')).toContainText('Fix Locally');
      await expect(app.locator('#btn-about-gh-signin')).toBeVisible();

      // Trigger a real unhandled plugin UI error inside the app iframe -> floating banner appears!
      await page.evaluate(() => {
        const frame = document.getElementById('mcp-app-frame') as HTMLIFrameElement;
        frame.contentWindow?.dispatchEvent(
          new ErrorEvent('error', { message: 'Simulated plugin UI boom' }),
        );
      });
      await expect(app.locator('#plugin-error-banner')).toHaveClass(/visible/);
      await expect(app.locator('#plugin-error-banner')).toContainText('Simulated plugin UI boom');
      await app.locator('#btn-banner-report-pr').click();
      await expect(app.locator('#plugin-error-banner')).not.toHaveClass(/visible/);
    } finally {
      await harness.close();
      fs.rmSync(emptyGhConfig, { recursive: true, force: true });
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  test('Suite 8: Multi-Window Strict Isolation (2 Simultaneous Projects on 1 Shared MCP Server)', async ({
    browser,
  }) => {
    const wsA = makeTempDir('win-alpha');
    const wsB = makeTempDir('win-beta');
    initGitRepoWithCommit(wsA, {
      'index.html': '<!doctype html><html><body><h1>Project Alpha Live</h1></body></html>',
    });
    initGitRepoWithCommit(wsB, {
      'index.html': '<!doctype html><html><body><h1>Project Beta Live</h1></body></html>',
    });

    const harness = await startMcpHostHarness();
    const ctx = await browser.newContext();
    const pageA = await ctx.newPage();
    const pageB = await ctx.newPage();
    try {
      await Promise.all([
        pageA.goto(harness.hostUrl({ workspacePath: wsA })),
        pageB.goto(harness.hostUrl({ workspacePath: wsB })),
      ]);

      const appA = appFrame(pageA);
      const appB = appFrame(pageB);
      await expect(appA.frameLocator('#preview-iframe').getByText('Project Alpha Live')).toBeVisible();
      await expect(appB.frameLocator('#preview-iframe').getByText('Project Beta Live')).toBeVisible();

      // Toggle Auto-Heal in Project A -> Project B must stay untouched!
      await appA.locator('#btn-open-settings').click();
      await appA.locator('#toggle-auto-heal').check();
      await expect(appA.locator('#toggle-auto-heal')).toBeChecked();

      await appB.locator('#btn-open-settings').click();
      await expect(appB.locator('#toggle-auto-heal')).not.toBeChecked();
      await expect(appB.locator('#hdr-project')).toContainText(path.basename(wsB));
      await expect(appA.locator('#hdr-project')).toContainText(path.basename(wsA));
    } finally {
      await ctx.close();
      await harness.close();
      fs.rmSync(wsA, { recursive: true, force: true });
      fs.rmSync(wsB, { recursive: true, force: true });
    }
  });

  test('Suite 9: Light + Dark Theme, Zero Page/Console Errors, Zero Horizontal Overflow & Keyboard/ARIA Accessibility', async ({
    page,
  }) => {
    const ws = makeTempDir('a11y-theme');
    initGitRepoWithCommit(ws, {
      'index.html': '<!doctype html><html><body><h1>Theme &amp; A11y</h1></body></html>',
    });

    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    for (const theme of ['light', 'dark'] as const) {
      const harness = await startMcpHostHarness({ theme });
      try {
        await page.goto(harness.hostUrl({ workspacePath: ws }));
        const app = appFrame(page);
        await expect(app.frameLocator('#preview-iframe').getByText('Theme & A11y')).toBeVisible();

        // Confirm theme attribute applied on ui/app.html
        const htmlTheme = await app.locator('html').getAttribute('data-theme');
        expect(htmlTheme).toBe(theme);

        // Zero horizontal overflow at 1100px, 520px, and 320px
        for (const width of [1100, 520, 320]) {
          await page.setViewportSize({ width, height: 800 });
          await page.waitForTimeout(120);
          const overflow = await app.locator('#app-shell').evaluate((el) => el.scrollWidth - el.clientWidth);
          expect(overflow).toBeLessThanOrEqual(1);
        }
        await page.setViewportSize({ width: 1120, height: 820 });

        // ARIA & Escape key transitions for Publish Popover + Settings Drawer + History Drawer
        const pubBtn = app.locator('#btn-publish-cta');
        await expect(pubBtn).toHaveAttribute('aria-expanded', 'false');
        await pubBtn.click();
        await expect(pubBtn).toHaveAttribute('aria-expanded', 'true');
        await expect(app.locator('#publish-popover')).toHaveClass(/open/);
        await app.locator('#publish-popover').press('Escape');
        await expect(app.locator('#publish-popover')).not.toHaveClass(/open/);
        await expect(pubBtn).toHaveAttribute('aria-expanded', 'false');

        await app.locator('#btn-open-settings').click();
        await expect(app.locator('#drawer-settings')).toHaveClass(/open/);
        await expect(app.locator('#scope-tab-general')).toHaveAttribute('aria-selected', 'true');
        await app.locator('#scope-tab-help').click();
        await expect(app.locator('#scope-tab-help')).toHaveAttribute('aria-selected', 'true');
        await expect(app.locator('#scope-tab-general')).toHaveAttribute('aria-selected', 'false');
        await app.locator('#scope-tab-help').press('Escape');
        await expect(app.locator('#drawer-settings')).not.toHaveClass(/open/);

        await app.locator('#btn-open-history').click();
        await expect(app.locator('#drawer-history')).toHaveClass(/open/);
        await app.locator('#cp-msg-input').press('Escape');
        await expect(app.locator('#drawer-history')).not.toHaveClass(/open/);
        await page.goto('about:blank');
      } finally {
        await harness.close();
      }
    }

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
    fs.rmSync(ws, { recursive: true, force: true });
  });

  test('Suite 10: Live Step Cancellation (Stop), Global Sidebar Mode (allowMessage=false) & XSS Neutralization', async ({
    page,
  }) => {
    const ws = makeTempDir('xss-stop-global');
    const xssPayload = '<img src=x onerror="window.__PG_XSS_FIRED__=true">';
    initGitRepoWithCommit(ws, {
      'index.html': '<!doctype html><html><body><h1>Security Test</h1></body></html>',
      '.pipegravity.json': JSON.stringify({
        projectName: `SafeApp ${xssPayload}`,
        gates: {
          fastCheck: 'node -e "console.log(\'sleeping\'); setTimeout(() => {}, 25000)"',
        },
      }),
    });
    fs.writeFileSync(path.join(ws, 'note.txt'), 'xss commit test\n');
    spawnSync('git', ['add', '-A'], { cwd: ws });
    spawnSync('git', ['commit', '-m', `feat: ${xssPayload}`], { cwd: ws });

    // Boot in Global Sidebar mode (allowMessage: false, allowUpdateContext: false)
    const harness = await startMcpHostHarness({
      allowMessage: false,
      allowUpdateContext: false,
    });
    try {
      await page.goto(harness.hostUrl({ workspacePath: ws }));
      const app = appFrame(page);

      // 1. Open History & Settings -> verify XSS payload is escaped everywhere and NEVER executed!
      await app.locator('#btn-open-history').click();
      await expect(app.locator('#drawer-history-body')).toContainText('<img src=x');
      await app.locator('#btn-close-history').click();

      await app.locator('#btn-open-settings').click();
      await app.locator('#scope-tab-help').click();
      // Global Sidebar mode: chat-only PR dispatch button replaced cleanly by Copy PR Prompt!
      await app.locator('[data-fb-kind="bug"]').click();
      await expect(app.locator('#btn-copy-pr-prompt')).toBeVisible();
      await expect(app.locator('#btn-evolve-source-pr')).toHaveCount(0);
      await app.locator('#btn-close-settings').click();

      const xssFired = await app
        .locator('body')
        .evaluate(() => Boolean((window as unknown as { __PG_XSS_FIRED__?: boolean }).__PG_XSS_FIRED__));
      expect(xssFired).toBe(false);

      // 2. Start 25s long-running check inside Publish popover -> click Stop (app_cancel_run) -> cancels cleanly!
      await app.locator('#btn-publish-cta').click();
      await app.locator('#publish-popover [data-run-step="fast_check"]').click();
      await expect(app.locator('#publish-popover #btn-stop-run')).toBeVisible();
      await app.locator('#publish-popover #btn-stop-run').click();
      await expect(app.locator('#publish-popover')).toContainText(/cancelled|CANCELLED/i);
    } finally {
      await harness.close();
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  test('Suite 11: Clean-Room Release-Zip E2E (Cold Extracted dist/pipegravity.zip with 0 node_modules)', async ({
    page,
  }) => {
    const zipPath = path.join(REPO_ROOT, 'dist', 'pipegravity.zip');
    expect(fs.existsSync(zipPath)).toBe(true);

    const extractDir = makeTempDir('clean-room-zip');
    const ws = makeTempDir('clean-room-app');
    initGitRepoWithCommit(ws, {
      'index.html': '<!doctype html><html><body><h1>Clean-Room Zip Verified</h1></body></html>',
    });

    const unzipRes = spawnSync('unzip', ['-q', '-o', zipPath, '-d', extractDir]);
    expect(unzipRes.status).toBe(0);
    const extractedPluginRoot = fs.existsSync(path.join(extractDir, 'pipegravity', 'plugin.json'))
      ? path.join(extractDir, 'pipegravity')
      : extractDir;
    expect(fs.existsSync(path.join(extractedPluginRoot, 'plugin.json'))).toBe(true);
    expect(fs.existsSync(path.join(extractedPluginRoot, 'node_modules'))).toBe(false);

    const harness = await startMcpHostHarness({ pluginRoot: extractedPluginRoot });
    try {
      await page.goto(harness.hostUrl({ workspacePath: ws }));
      const app = appFrame(page);
      await expect(
        app.frameLocator('#preview-iframe').getByRole('heading', { name: 'Clean-Room Zip Verified' }),
      ).toBeVisible();

      // Open Publish & Settings on the cold-extracted release zip
      await app.locator('#btn-publish-cta').click();
      await expect(app.locator('#publish-popover')).toContainText('Preview live & clean');
      await app.locator('#btn-open-settings').click();
      await app.locator('#scope-tab-help').click();
      await expect(app.locator('#drawer-settings-body')).toContainText('Apache-2.0');
    } finally {
      await harness.close();
      fs.rmSync(extractDir, { recursive: true, force: true });
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});
