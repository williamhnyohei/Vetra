import { test, expect, chromium } from '@playwright/test';
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { fileURLToPath } from 'url';

declare global {
  interface Window {
    __signCalls?: number;
  }
}

type HookWindow = Window & { __VETRA_HOOK__?: string };

const root = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const extensionPath = resolve(root, 'dist');

test.beforeAll(() => {
  test.skip(
    !existsSync(join(extensionPath, 'manifest.json')),
    'Extensão não buildada: rode `pnpm run build` em frontend/extension'
  );
});

for (const decision of ['Block', 'Allow anyway'] as const) {
  test(`late wallet: ${decision}`, async () => {
    test.skip(process.env.SKIP_PLAYWRIGHT_E2E === '1', 'SKIP_PLAYWRIGHT_E2E=1');

    const userDataDir = mkdtempSync(join(tmpdir(), 'vetra-pw-'));
    let context;
    try {
      context = await chromium.launchPersistentContext(userDataDir, {
        headless: !!process.env.CI,
        // O Chromium do Playwright passa --disable-extensions por padrão, o que anula --load-extension.
        ignoreDefaultArgs: ['--disable-extensions'],
        args: [
          `--disable-extensions-except=${extensionPath}`,
          `--load-extension=${extensionPath}`,
          '--no-sandbox',
        ],
      });
    } catch (e: unknown) {
      const msg = String((e as Error)?.message ?? e);
      if (/EPERM|spawn/i.test(msg)) {
        test.skip(true, 'Ambiente bloqueou o spawn do Chrome (EPERM). Rode `pnpm exec playwright test` localmente.');
      }
      throw e;
    }

    try {
      const page = await context.newPage();
      await page.goto('http://127.0.0.1:8765/wallet-mock.html', {
        waitUntil: 'domcontentloaded',
      });

      await page.waitForFunction(
        () =>
          ['installed', 'late_patched'].includes(String((window as HookWindow).__VETRA_HOOK__)),
        undefined,
        { timeout: 15_000 }
      );

      const hook = await page.evaluate(() => (window as HookWindow).__VETRA_HOOK__);
      expect(['installed', 'late_patched']).toContain(hook);

      await page.waitForFunction(() => 'solana' in window && Boolean(window.solana));
      const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
      await page.getByRole('button', { name: 'Sign mock' }).click();

      // The fixture never signs until the extension receives a decision.
      await expect.poll(() => worker.evaluate(async () => {
        const { vetraPendingAlert } = await chrome.storage.session.get('vetraPendingAlert');
        return Boolean(vetraPendingAlert?.requestId);
      }), { timeout: 30_000 }).toBe(true);
      expect(await page.evaluate(() => window.__signCalls)).toBe(0);
      const alertPage = await context.newPage();
      await alertPage.goto(new URL('/alert.html', worker.url()).href);
      await expect(alertPage.locator('#score')).toHaveText(/\d+/);
      await alertPage.getByRole('button', { name: decision }).click();

      if (decision === 'Block') {
        await expect(page.locator('#status')).toContainText('Transaction blocked');
        expect(await page.evaluate(() => window.__signCalls)).toBe(0);
        return;
      }
      await expect(page.locator('#status')).toContainText('signTransaction ok');

      const signCalls = await page.evaluate(() => (window.__signCalls ?? 0));
      expect(signCalls).toBe(1);
    } finally {
      await context.close();
      try {
        rmSync(userDataDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });
}
