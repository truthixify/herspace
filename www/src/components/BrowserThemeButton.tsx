import { Moon, Sun } from 'lucide-react';
import { useTheme } from '../hooks/useTheme';

export function BrowserThemeButton({ size = 20 }: { size?: number }) {
  const { dark, setDark } = useTheme();
  return (
    <button
      type="button"
      className="icon-btn"
      aria-label={dark ? 'Use light theme' : 'Use evening dark theme'}
      title="Change theme"
      onClick={() => setDark(!dark)}
    >
      {dark ? <Sun size={size} /> : <Moon size={size} />}
    </button>
  );
}
