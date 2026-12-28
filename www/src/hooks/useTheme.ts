import { useEffect, useState } from 'react';
import { saveSetting } from '../storage';
export function useTheme() {
  const [dark, change] = useState(() => document.documentElement.dataset.theme === 'dark');
  useEffect(() => {
    const theme = dark ? 'dark' : 'light';
    document.documentElement.dataset.theme = theme;
    if (document.documentElement.dataset.platform)
      window.dispatchEvent(new Event('herspace-theme-change'));
    else saveSetting('herspace-theme', theme);
    for (const meta of document.querySelectorAll('meta[name="theme-color"]'))
      meta.setAttribute(
        'content',
        getComputedStyle(document.documentElement).getPropertyValue('--bg').trim(),
      );
  }, [dark]);
  function setDark(next: boolean | ((current: boolean) => boolean)) {
    const value = typeof next === 'function' ? next(dark) : next;
    saveSetting('herspace-theme', value ? 'dark' : 'light');
    change(value);
  }
  return { dark, setDark };
}
