import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const config = JSON.parse(readFileSync('ios/App/App/capacitor.config.json', 'utf8'));
const { origin, linkOrigin } = config.plugins.HerSpaceDevice;
let domain = '';
if (linkOrigin) {
  const address = new URL(linkOrigin);
  assert(
    origin &&
      origin !== linkOrigin &&
      address.origin === linkOrigin &&
      address.protocol === 'https:' &&
      /^[a-z\d.-]+\.[a-z]{2,}$/.test(address.host),
  );
  domain =
    '<key>com.apple.developer.associated-domains</key><array><string>applinks:' +
    address.host +
    '</string><string>webcredentials:' +
    address.host +
    '</string></array>';
}
const target = 'ios/App/App/Access.entitlements';
const plist =
  '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>' +
  domain +
  '<key>aps-environment</key><string>production</string></dict></plist>\n';
if (process.argv.includes('--check'))
  assert.equal(
    readFileSync(target, 'utf8'),
    plist,
    'Run make mobile-sync to update associated domains.',
  );
else writeFileSync(target, plist);
