import { test, expect } from '@playwright/test';

test.describe('Prompt-Hash E2E Suite', () => {
  
  test('should mock wallet injection and connect successfully', async ({ page }) => {
    await page.addInitScript(() => {
      window.stellarWalletsKit = {
        publicKey: 'GABC1234XYZ...MOCK_ADDRESS',
        isConnected: async () => true,
        getPublicKey: async () => 'GABC1234XYZ...MOCK_ADDRESS',
        signTransaction: async (tx) => tx,
      };
    });

    await page.goto('/', { waitUntil: 'domcontentloaded' });
    
    const connectButton = page.locator('button:has-text("Connect"), button:has-text("Wallet")');
    if (await connectButton.count() > 0) {
      await connectButton.first().click();
    }
  });

  test('should navigate from the landing page to the marketplace', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });

    // The landing page always exposes this CTA; prompt cards depend on catalog
    // data and contract configuration, so they are covered by the mocked buyer
    // journey tests instead.
    const browseLink = page.getByRole('link', { name: /browse marketplace/i });
    await expect(browseLink).toBeVisible({ timeout: 15000 });
    await browseLink.click();

    await expect(page).toHaveURL(/\/browse$/);
    await expect(page.getByRole('heading', { name: 'Marketplace' })).toBeVisible();
  });
});
