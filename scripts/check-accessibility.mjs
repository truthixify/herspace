import assert from 'node:assert/strict';
import axe from 'axe-core';

export async function installAccessibilityChecks(page) {
  await page.addInitScript({ content: axe.source });
}

function inspectLayout({ theme, fold, beforeStartup }) {
  const problems = [];
  const verify = (condition, message) => {
    if (!condition) problems.push(message);
  };
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const color = (name) =>
    style
      .getPropertyValue('--' + name)
      .trim()
      .toLowerCase();
  const rgb = (value) => value.match(/[0-9a-f]{2}/g).map((channel) => parseInt(channel, 16));
  function luminance(channels) {
    return channels.reduce((total, channel, index) => {
      const s = channel / 255;
      const linear = s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      return total + linear * [0.2126, 0.7152, 0.0722][index];
    }, 0);
  }
  function contrast(ink, bg, threshold, alpha = 1) {
    const base = rgb(color(bg));
    const foreground = rgb(color(ink)).map((v, i) => v * alpha + base[i] * (1 - alpha));
    const a = luminance(foreground),
      b = luminance(base);
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    verify(
      ratio >= threshold,
      ink + ' on ' + bg + ' has ' + ratio.toFixed(2) + ' contrast, expected ' + threshold,
    );
  }
  if (beforeStartup) {
    verify(document.querySelector('.launch #launch-help') === null, 'Help belongs in the tab bar');
    verify(
      document
        .querySelector('.launch .form-stack')
        ?.textContent.includes('Call local emergency services'),
      'Missing bundled emergency guidance',
    );
    verify(!root.hasAttribute('data-theme'), 'Unexpected appearance override during startup');
    verify(matchMedia('(prefers-color-scheme: ' + theme + ')').matches, 'Wrong system appearance');
  } else {
    verify(root.dataset.theme === theme, 'Wrong theme');
  }
  verify(style.colorScheme === theme, 'Wrong control appearance');
  verify(color('bg') === (theme === 'light' ? '#f7f3ee' : '#161311'), 'Wrong theme background');
  for (const bg of ['bg', 'surface', 'surface-2', 'desk', 'wash', 'glass']) {
    for (const ink of ['ink', 'ink-secondary', 'action-text', 'accent-sage'])
      contrast(ink, bg, 4.5);
    for (const ink of ['outline', 'accent-primary', 'accent-sage', 'action']) contrast(ink, bg, 3);
  }
  for (const bg of ['bg', 'surface']) contrast('ink-muted', bg, 4.5);
  contrast('on-action', 'action', 4.5);
  contrast('on-action', 'accent-sage', 4.5);
  contrast('danger-border', 'danger-bg', 3);
  contrast('danger-ink', 'danger-bg', 4.5);
  for (const path of document.querySelectorAll(
    '.cycle-ring path[stroke^="var("], .cycle-ring line[stroke^="var("]',
  )) {
    const token = path.getAttribute('stroke').slice(6, -1);
    if (color(token).startsWith('#'))
      contrast(token, 'bg', 3, Number(getComputedStyle(path).opacity));
  }
  verify(root.scrollWidth <= innerWidth, 'Viewport overflow');
  for (const node of document.querySelectorAll(
    '.handset,.content,.thread,.sheet-body,.trace-scroll,.rail,.workspace,.dock',
  )) {
    if (node.clientWidth > 0)
      verify(
        node.scrollWidth <= node.clientWidth,
        node.className + ' overflow ' + (node.scrollWidth - node.clientWidth) + 'px',
      );
  }
  const controls = document.querySelectorAll('button,summary,select,input,textarea,.chips label');
  for (const node of controls) {
    if (node.classList.contains('sr-only') || node.getClientRects().length === 0) continue;
    const bounds = node.getBoundingClientRect();
    verify(bounds.height >= 44, node.outerHTML.slice(0, 80) + ' is ' + bounds.height + 'px tall');
    verify(
      bounds.left >= -1 && bounds.right <= innerWidth + 1,
      node.outerHTML.slice(0, 80) + ' falls outside viewport',
    );
  }
  if (fold) {
    const empty = fold === 'empty';
    if (empty) {
      verify(!document.querySelector('.nudge'), 'Unexpected reminder on empty Today');
      verify(
        !!document.querySelector('.today-progress .today-links button'),
        'Missing history access',
      );
    }
    const visible = [
      '.welcome',
      '.cycle-ring',
      '.action-pair',
      empty ? '.today-progress' : '.nudge',
      '.care-feature',
    ];
    const dock = document.querySelector('.dock').getBoundingClientRect();
    let bottom = document.querySelector('.app-head').getBoundingClientRect().bottom;
    for (const selector of visible) {
      const item = document.querySelector(selector);
      verify(!!item, 'Missing ' + selector);
      if (!item) continue;
      const rect = item.getBoundingClientRect();
      verify(
        rect.top >= bottom - 1 && rect.bottom <= dock.top + 1,
        selector + ' overlaps its neighbor or the dock',
      );
      bottom = rect.bottom;
    }
  }
  return problems;
}

export async function auditScreen(page, theme, name, { fold = false, beforeStartup = false } = {}) {
  await page.mouse.move(1, 1);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('.sheet-body,.activities button,.ring-copy')].every(
        (node) => getComputedStyle(node).opacity === '1',
      ) && document.getAnimations().every((animation) => animation.playState !== 'running'),
  );
  const layout = await page.evaluate(inspectLayout, { theme, fold, beforeStartup });
  const violations = await page.evaluate(async () => {
    const result = await window.axe.run(document, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
    });
    return result.violations.map((rule) => ({
      id: rule.id,
      nodes: rule.nodes.map((node) => [node.target.join(' '), node.failureSummary]),
    }));
  });
  assert.deepEqual(
    [...new Set(layout), ...violations],
    [],
    name + ' accessibility and layout issues',
  );
}

async function visibleDots(dots) {
  const pixels = await dots.screenshot();
  return dots.evaluate(
    async (_, png) => {
      const bitmap = await createImageBitmap(
        new Blob([new Uint8Array(png)], { type: 'image/png' }),
      );
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const context = canvas.getContext('2d');
      context.drawImage(bitmap, 0, 0);
      bitmap.close();
      const { width, data } = context.getImageData(0, 0, canvas.width, canvas.height);
      const ink = [false, false, false];
      for (let i = 0; i < data.length; i += 4) {
        const x = (i / 4) % width;
        const foreground = [0, 1, 2].some(
          (channel) => Math.abs(data[i + channel] - data[channel]) > 80,
        );
        if (foreground) ink[Math.floor((x * 3) / width)] = true;
      }
      return ink;
    },
    [...pixels],
  );
}

export async function checkLoadingDots(page, label, text) {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const dots = label.locator('.loading-dots');
  await dots.waitFor();
  await page.evaluate(() => document.fonts.ready);
  const initial = await label.boundingBox();
  for (const frame of [1, 2, 3]) {
    await dots.evaluate((el, n) => {
      const animation = el.getAnimations().find((a) => a.animationName === 'loading-dots');
      animation.pause();
      animation.currentTime = (animation.effect.getTiming().duration * (n - 0.5)) / 3;
    }, frame);
    assert.deepEqual(await visibleDots(dots), [true, frame >= 2, frame === 3]);
    assert.deepEqual(await label.boundingBox(), initial);
    assert.equal(await label.innerText(), text);
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.deepEqual(await visibleDots(dots), [true, true, true]);
  assert.equal(await dots.evaluate((el) => el.getAnimations().length), 0);
  if (page.context().browser().browserType().name() === 'chromium') {
    await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'no-preference' });
    assert.deepEqual(await visibleDots(dots), [true, true, true]);
    assert.equal(await dots.evaluate((el) => el.getAnimations().length), 0);
    await page.emulateMedia({ forcedColors: 'none', reducedMotion: 'reduce' });
  }
}

export async function checkKeyboard(page) {
  const key = (name) => page.keyboard.press(name);
  const ring = page.locator('.cycle-ring');
  for (let i = 0; i < 5; i++) {
    await key('Tab');
    const focus = await page.evaluate(() => {
      const active = document.activeElement;
      const style = getComputedStyle(active);
      return {
        visible: active.matches(':focus-visible'),
        outline: style.outlineWidth,
        ring: active.classList.contains('cycle-ring'),
      };
    });
    assert.ok(focus.visible && focus.outline === '2px');
    if (focus.ring) break;
  }
  assert.ok(await ring.evaluate((node) => node.matches(':focus')));
  await key('Enter');
  await page.getByRole('dialog', { name: 'Your cycle' }).waitFor();
  await key('Tab');
  assert.ok(await page.evaluate(() => !!document.activeElement.closest('dialog')));
  await key('Escape');
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  assert.ok(await ring.evaluate((node) => node.matches(':focus-visible')));
  await key('Tab');
  await key('Space');
  await page.getByRole('dialog', { name: 'Quick check-in' }).waitFor();
}
