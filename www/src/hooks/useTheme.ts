import { phone } from '../native/runtime';
import { paintPhone } from '../native/lifecycle';
import { useEffect, useState } from 'react';
import { saveSetting } from '../storage';
export function useTheme() {
  const [dark, change] = useState(() => document.documentElement.dataset.theme === 'dark');
  useEffect(() => {
    const theme = dark ? 'dark' : 'light';
    document.documentElement.dataset.theme = theme;
    if (!phone.installed) saveSetting('herspace-theme', theme);
    paintPhone(dark);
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
