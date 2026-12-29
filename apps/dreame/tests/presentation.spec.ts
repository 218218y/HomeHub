import { expect, test } from '@playwright/test';

for (const viewport of [
  { width: 1440, height: 930 },
  { width: 850, height: 800 },
  { width: 390, height: 844 },
]) {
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
      await expect(root).toHaveCSS('background-color', dark ? 'rgb(16, 26, 23)' : 'rgb(243, 247, 244)');
      await expect(panel).toHaveCSS('background-color', dark ? 'rgb(25, 38, 34)' : 'rgb(255, 255, 255)');
      await expect(map).toHaveCSS('background-color', dark ? 'rgb(31, 46, 41)' : 'rgb(247, 248, 249)');
      await expect(toggle).toHaveAccessibleName(dark ? 'מעבר למצב בהיר' : 'מעבר למצב כהה');
      await expect(selected).toHaveCSS('background-color', dark ? 'rgb(51, 97, 75)' : 'rgb(213, 236, 221)');
      await expect(selected).toHaveCSS('box-shadow', /inset/);
      await expect(primary).toHaveCSS('color', 'rgb(255, 255, 255)');
      for (const element of [selected, primary, toggle]) {
        const contrast = await element.evaluate(node => {
          const style = getComputedStyle(node);
          const luminance = (color: string) => {
            const rgb = color
              .match(/\d+/g)!
              .slice(0, 3)
              .map(value => {
                const channel = Number(value) / 255;
                return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
              });
            return rgb[0]! * 0.2126 + rgb[1]! * 0.7152 + rgb[2]! * 0.0722;
          };
          const foreground = luminance(style.color),
            background = luminance(style.backgroundColor);
          return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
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

// The choice is a persistent semantic state, not hover or the last clicked button.
for (const viewport of [
  { width: 1440, height: 930 },
  { width: 390, height: 844 },
]) {
  test(`selection follows confirmed choices in both themes at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem('dreame.mode', 'demo'));
    await page.goto('/');
    const root = page.locator('html');
    const toggle = page.locator('.dreame-theme-toggle:visible');
    const scope = page.locator('.scope-options');
    const modes = page.locator('.mode-segments');
    const route = page.locator('.route-choices');
    const suction = page.locator('.suction-choices');
    const water = page.getByRole('group', { name: 'כמות מים' });
    const nav = page.locator('nav');
    const selection = (group: typeof scope) => group.locator('button[aria-pressed="true"]');
    const assertSelected = async (button: typeof scope, dark: boolean) => {
      await expect(button).toHaveCount(1);
      await expect(button).toHaveCSS('background-color', dark ? 'rgb(51, 97, 75)' : 'rgb(213, 236, 221)');
      await expect(button).toHaveCSS('color', dark ? 'rgb(227, 249, 236)' : 'rgb(20, 80, 58)');
      await expect(button).toHaveCSS('box-shadow', /inset/);
      await expect(button).toHaveCSS('opacity', '1');
    };
    for (const mode of ['light', 'dark'] as const) {
      if ((await root.getAttribute('data-theme')) !== mode) await toggle.click();
      await expect(root).toHaveAttribute('data-theme', mode);
      const dark = mode === 'dark';
      await page.mouse.move(0, 0);
      for (const group of [scope, modes, route, suction, water]) await assertSelected(selection(group), dark);
      await assertSelected(nav.locator('button[aria-current="page"]'), dark);

      const whole = scope.getByRole('button', { name: 'כל הבית', exact: true });
      const rooms = scope.getByRole('button', { name: 'חדרים', exact: true });
      await rooms.hover();
      await expect(rooms).toHaveAttribute('aria-pressed', 'false');
      await expect(rooms).toHaveCSS('box-shadow', 'none');
      await expect(rooms).not.toHaveCSS(
        'background-color',
        await whole.evaluate(el => getComputedStyle(el).backgroundColor),
      );
      await rooms.press('Space');
      await page.mouse.move(0, 0);
      await expect(rooms).toHaveAttribute('aria-pressed', 'true');
      await assertSelected(rooms, dark);
      await expect(whole).toHaveAttribute('aria-pressed', 'false');
      await expect(whole).toHaveCSS('box-shadow', 'none');
      await whole.click();
      await page.mouse.move(0, 0);
      await assertSelected(whole, dark);

      const vacuum = modes.getByRole('button', { name: 'שאיבה', exact: true });
      const both = modes.getByRole('button', { name: 'שאיבה ושטיפה', exact: true });
      await vacuum.click();
      await page.mouse.move(0, 0);
      await assertSelected(vacuum, dark);
      const standardRoute = route.getByRole('button', { name: 'רגילה', exact: true });
      const quickRoute = route.getByRole('button', { name: 'מהירה', exact: true });
      await expect(route.getByRole('button')).toHaveCount(2);
      await expect(standardRoute).toBeEnabled();
      await expect(quickRoute).toBeEnabled();
      await assertSelected(selection(route), dark);
      await quickRoute.click();
      await page.mouse.move(0, 0);
      await expect(quickRoute).toHaveAttribute('aria-pressed', 'true');
      await expect(standardRoute).toHaveAttribute('aria-pressed', 'false');
      await assertSelected(quickRoute, dark);
      await standardRoute.click();
      await page.mouse.move(0, 0);
      await expect(standardRoute).toHaveAttribute('aria-pressed', 'true');
      await assertSelected(standardRoute, dark);
      await both.click();
      await page.mouse.move(0, 0);
      await expect(selection(route)).toBeEnabled();
      await assertSelected(selection(route), dark);

      const quiet = suction.getByRole('button', { name: 'שקטה', exact: true });
      await quiet.click();
      await page.mouse.move(0, 0);
      await assertSelected(quiet, dark);
      await expect(quiet.locator('span')).toHaveCSS('background-color', dark ? 'rgb(47, 125, 90)' : 'rgb(28, 112, 83)');
      await suction.getByRole('button', { name: 'רגילה', exact: true }).click();
      await page.mouse.move(0, 0);
      await assertSelected(selection(suction), dark);
      await expect(quiet).toHaveCSS('box-shadow', 'none');
      const settings = nav.getByRole('button', { name: 'הגדרות', exact: true });
      const dashboard = nav.getByRole('button', { name: 'לוח שליטה', exact: true });
      await settings.click();
      await page.mouse.move(0, 0);
      await assertSelected(settings, dark);
      await expect(dashboard).not.toHaveAttribute('aria-current', 'page');
      await expect(dashboard).toHaveCSS('box-shadow', 'none');
      await assertSelected(page.locator('.settings-page .segments button[aria-pressed="true"]'), dark);
      await dashboard.click();
      await page.mouse.move(0, 0);
      await assertSelected(dashboard, dark);
      await expect(root).toHaveAttribute('dir', 'rtl');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
  });
}

for (const viewport of [
  { width: 1440, height: 930 },
  { width: 390, height: 844 },
]) {
  test(`work confirmation keeps the safe choice prominent at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem('dreame.mode', 'demo'));
    await page.goto('/');
    const root = page.locator('html');
    const toggle = page.locator('.dreame-theme-toggle:visible');
    const start = page.getByRole('button', { name: 'התחל ניקיון', exact: true });
    const rooms = page.locator('.scope-options').getByRole('button', { name: 'חדרים', exact: true });
    const all = page.locator('.scope-options').getByRole('button', { name: 'כל הבית', exact: true });
    const dialog = page.getByRole('dialog', { name: 'לשנות את יעד הניקיון?' });
    for (const mode of ['light', 'dark'] as const) {
      if ((await root.getAttribute('data-theme')) !== mode) await toggle.click();
      await start.click();
      await rooms.click();
      await expect(dialog).toBeVisible();
      const keep = dialog.getByRole('button', { name: 'השאר את הפעולה הקיימת' });
      const stop = dialog.getByRole('button', { name: 'הפסק את הניקיון ושנה יעד' });
      await expect(keep).toBeFocused();
      await page.mouse.move(0, 0);
      await expect(keep).toHaveCSS('background-color', mode === 'dark' ? 'rgb(51, 97, 75)' : 'rgb(213, 236, 221)');
      await expect(stop).toHaveCSS('background-color', mode === 'dark' ? 'rgb(25, 38, 34)' : 'rgb(255, 255, 255)');
      expect((await keep.boundingBox())!.y).toBeLessThan((await stop.boundingBox())!.y);
      expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await page.keyboard.press('Enter');
      await expect(dialog).toHaveCount(0);
      await expect(all).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByRole('button', { name: 'השהה ניקיון', exact: true })).toBeVisible();
      await rooms.click();
      await stop.click();
      await expect(rooms).toHaveAttribute('aria-pressed', 'true');
      await expect(start).toBeDisabled(); // no automatic start and no selected rooms
      await all.click();
      await expect(start).toBeEnabled();
    }
  });
}
