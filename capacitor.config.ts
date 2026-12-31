import type { CapacitorConfig } from '@capacitor/cli';

const origin = process.env.HERSPACE_MOBILE_ORIGIN ?? '';
if (
  origin &&
  (!/^https:\/\/[a-z\d.-]+\.[a-z]{2,}$/.test(origin) || new URL(origin).origin !== origin)
)
  throw new Error('Use an approved HTTPS mobile service origin without paths or credentials.');

const linkOrigin = process.env.HERSPACE_LINK_ORIGIN ?? '';
if (
  linkOrigin &&
  (!origin ||
    linkOrigin === origin ||
    !/^https:\/\/[a-z\d.-]+\.[a-z]{2,}$/.test(linkOrigin) ||
    new URL(linkOrigin).origin !== linkOrigin)
)
  throw new Error(
    'Use a distinct verified HTTPS application link domain with the managed service.',
  );
const approved = (process.env.HERSPACE_MOBILE_ENDPOINTS ?? '').split(',').filter(Boolean);
for (const address of approved) {
  if (!/^https:\/\/[a-z\d.-]+\.[a-z]{2,}$/.test(address) || new URL(address).origin !== address)
    throw new Error('Approved phone services must be canonical HTTPS origins.');
}
if (process.env.HERSPACE_DEVELOPMENT_SYNC === '1' && (origin || approved.length))
  throw new Error('The development app requires its isolated local service.');
const config: CapacitorConfig = {
  appId: 'xyz.herspace.app',
  appName: 'HerSpace',
  webDir: process.env.HERSPACE_DEVELOPMENT_SYNC === '1' ? 'dist/development/www' : 'www/dist',
  loggingBehavior: 'none',
  zoomEnabled: true,
  ios: { contentInset: 'never', preferredContentMode: 'mobile' },
  server: { hostname: 'localhost', androidScheme: 'https', iosScheme: 'capacitor' },
  plugins: {
    SystemBars: { insetsHandling: 'disable' },
    HerSpaceDevice: { origin, linkOrigin, approved: approved.join(',') },
    SplashScreen: {
      launchAutoHide: true,
      launchShowDuration: 1200,
      showSpinner: false,
      launchFadeOutDuration: 120,
    },
  },
};

export default config;
