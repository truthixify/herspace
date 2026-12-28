import { useEffect, useState } from 'react';
import { readSetting, saveSetting } from '../storage';
export function useTheme() {
  const [dark, setDark] = useState(() => readSetting('herspace-theme') === 'dark');
  useEffect(() => {
    const theme = dark ? 'dark' : 'light';
    document.documentElement.dataset.theme = theme;
    saveSetting('herspace-theme', theme);
    for (const meta of document.querySelectorAll('meta[name="theme-color"]'))
      meta.setAttribute(
        'content',
        getComputedStyle(document.documentElement).getPropertyValue('--bg').trim(),
      );
  }, [dark]);
  return { dark, setDark };
}
