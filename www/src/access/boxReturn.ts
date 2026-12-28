import { nativeDevice, phone } from '../native/runtime';
let pending: string | undefined;
let previous: string | undefined;
export function receiveBox(value: string) {
  const prefix = phone.installed
    ? phone.linkOrigin + '/identity/return#box-'
    : location.origin + '/app/return#box-';
  if (!value.startsWith(prefix)) return false;
  const reply = value.slice(prefix.length);
  if (reply !== previous && /^[\w-]{43}$/.test(reply)) {
    pending = reply;
    window.dispatchEvent(new Event('herspace-box'));
  }
  return true;
}
export function boxPending() {
  return !!pending && !phone.suspended;
}
export function takeBoxReturn() {
  if (!boxPending()) return;
  previous = pending;
  pending = undefined;
  return previous;
}
export async function launchBox(ticket: string) {
  const origin = phone.installed ? phone.origin : location.origin;
  if (!/^[\w-]{43}$/.test(ticket) || !origin.startsWith('https://') || phone.suspended)
    throw new Error('Return to Vault on this device and try again.');
  if (phone.installed) await nativeDevice.openIdentity({ origin, ticket, box: true });
  else location.assign(origin + '/api/box/open?ticket=' + ticket);
}
