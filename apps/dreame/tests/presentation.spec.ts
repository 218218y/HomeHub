import { expect, test } from '@playwright/test';

for (const viewport of [{ width: 1440, height: 930 }, { width: 850, height: 800 }, { width: 390, height: 844 }]) {
  test(`Dreame palette is complete and reversible at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto('/');
    const root = page.locator('html');
    const toggle = page.locator('.dreame-theme-toggle:visible');
    const panel = page.locator('.map-card');
    const map = page.locator('.map-stage');
    const selected = page.locator('.segments button[aria-pressed="true"]').first();
    const primary = page.locator('.action-group .primary-button');
    const original = await page.locator('[data-room-shape="1"]').getAttribute('fill');
    const assertPalette = async (mode: 'light' | 'dark') => {
      const dark = mode === 'dark';
      await expect(root).toHaveAttribute('data-theme', mode);
      await expect(root).toHaveCSS('color-scheme', mode);
      await expect(root).toHaveCSS('background-color', dark ? 'rgb(20, 32, 29)' : 'rgb(245, 247, 244)');
      await expect(panel).toHaveCSS('background-color', dark ? 'rgb(29, 44, 39)' : 'rgb(255, 255, 255)');
      await expect(map).toHaveCSS('background-color', dark ? 'rgb(38, 51, 47)' : 'rgb(247, 248, 249)');
      await expect(toggle).toHaveAccessibleName(dark ? 'מעבר למצב בהיר' : 'מעבר למצב כהה');
      await expect(selected).toHaveCSS('background-color', dark ? 'rgb(41, 74, 59)' : 'rgb(230, 243, 233)');
      await expect(primary).toHaveCSS('color', 'rgb(255, 255, 255)');
      for (const element of [selected, primary, toggle]) {
        const contrast = await element.evaluate(node => {
          const style = getComputedStyle(node);
          const luminance = (color: string) => {
            const rgb = color.match(/\d+/g)!.slice(0, 3).map(value => {
              const channel = Number(value) / 255;
              return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
            });
            return rgb[0] * .2126 + rgb[1] * .7152 + rgb[2] * .0722;
          };
          const foreground = luminance(style.color), background = luminance(style.backgroundColor);
          return (Math.max(foreground, background) + .05) / (Math.min(foreground, background) + .05);
        });
        expect(contrast).toBeGreaterThanOrEqual(4.5);
      }
      await expect(page.locator('[data-room-shape="1"]')).toHaveAttribute('fill', original!);
      await expect(root).toHaveAttribute('dir', 'rtl');
    };
    await assertPalette('light');
    await toggle.click();
    await assertPalette('dark');
    await page.reload();
    await assertPalette('dark');
    await toggle.click();
    await assertPalette('light');
    await page.reload();
    await assertPalette('light');
  });
}
