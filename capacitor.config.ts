import type { CapacitorConfig } from '@capacitor/cli';

const origin = process.env.HERSPACE_MOBILE_ORIGIN ?? '';
if (
  origin &&
  (!/^https:\/\/[a-z\d.-]+\.[a-z]{2,}$/.test(origin) || new URL(origin).origin !== origin)
)
  throw new Error('Use an approved HTTPS mobile service origin without paths or credentials.');

const config: CapacitorConfig = {
  appId: 'xyz.herspace.app',
  appName: 'HerSpace',
  webDir: 'www/dist',
  loggingBehavior: 'none',
  zoomEnabled: true,
  ios: { contentInset: 'never', preferredContentMode: 'mobile' },
  server: { hostname: 'localhost', androidScheme: 'https', iosScheme: 'capacitor' },
  plugins: {
    SystemBars: { insetsHandling: 'disable' },
    HerSpaceDevice: { origin },
    SplashScreen: { launchAutoHide: false, showSpinner: false, launchFadeOutDuration: 120 },
  },
};

export default config;
