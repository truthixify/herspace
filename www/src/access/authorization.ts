import { receiveBox } from './boxReturn';
import { api } from '../api';
import { nativeDevice, phone } from '../native/runtime';
import { choice, choiceBytes, choicePurpose, type Choice } from '../../../src/managed/choice';
import type { Purpose } from '../../../src/managed/attempts';
import { readSetting, saveSetting } from '../storage';

const opaque = /^[\w-]{43}$/;
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;
const storage = 'herspace-signin';
const encode = (value: Uint8Array) =>
  btoa(String.fromCharCode(...value))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
const secret = () => encode(crypto.getRandomValues(new Uint8Array(32)));
const origin = () => (phone.installed ? phone.origin : location.origin);
const invalid = () => new Error('We couldn’t confirm this sign-in. Start again on this device.');
type Pending = {
  attempt: string;
  operation: string;
  purpose: Purpose;
  verifier: string;
  choice?: Choice;
  owner?: { scope: string; deviceId: string };
  expires: number;
  origin: string;
};
type State = { installation: string; pending?: Pending };
export type Verified = { operation: string; purpose: Purpose; proof: string; expires: number };
type Return = ({ result: 'verified' } & Verified) | { result: 'failed' | 'cancelled' };
let incoming: string | undefined;
let recent = '';
let generation = 0;
const checksum = async (text: string) =>
  encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
let exchanging: Promise<Return | undefined> | undefined;

export function identityLink(value: string) {
  if (__HERSPACE_DEV__) return;
  if (receiveBox(value)) return;
  if (value === recent || !/^https:\/\/[a-z0-9.-]+\/identity\/return#[\w-]{43}$/.test(value))
    return;
  incoming = value;
  window.dispatchEvent(new Event('herspace-signin'));
}
export function captureWebReturn() {
  if (__HERSPACE_DEV__ || phone.installed || location.pathname !== '/app/return') return;
  const url = location.href;
  history.replaceState(null, '', '/app');
  if (receiveBox(url)) return;
  if (url.startsWith(location.origin + '/app/return#') && opaque.test(new URL(url).hash.slice(1)))
    incoming = url;
}
async function protect(value: State) {
  const data = JSON.stringify(value);
  if (phone.installed) await nativeDevice.saveAuthorization({ value: data });
  else if (!saveSetting(storage, data, true))
    throw new Error('Allow temporary storage in this tab to sign in.');
}
async function load(): Promise<State> {
  await phone.prepare();
  const data = phone.installed
    ? (await nativeDevice.authorization()).value
    : readSetting(storage, true);
  if (data) {
    let value: State | undefined;
    try {
      value = JSON.parse(data);
    } catch {
      /* Invalid local state cannot authorize a request. */
    }
    if (value && opaque.test(value.installation)) {
      const p = value.pending;
      if (!p) return value;
      if (
        p.origin === origin() &&
        Number.isSafeInteger(p.expires) &&
        (!p.owner || (uuid.test(p.owner.scope) && uuid.test(p.owner.deviceId))) &&
        (!p.choice ||
          (choice.safeParse(p.choice).success && choicePurpose(p.choice) === p.purpose)) &&
        opaque.test(p.verifier) &&
        uuid.test(p.operation) &&
        uuid.test(p.attempt)
      )
        return value;
    }
  }
  const fresh = { installation: secret() };
  await protect(fresh);
  return fresh;
}
export async function pendingIdentity() {
  const { installation, pending } = await load();
  if (pending && pending.expires <= Date.now()) {
    await protect({ installation });
    incoming = undefined;
  }
  return pending;
}
export async function cancelIdentity(client = api) {
  generation++;
  incoming = undefined;
  const { installation, pending } = await load();
  await protect({ installation });
  if (pending)
    await client('identity/cancel', { attempt: pending.attempt, verifier: pending.verifier });
}
export async function beginIdentity(
  purpose: Purpose,
  operation: string = crypto.randomUUID(),
  client = api,
  selection?: Choice,
) {
  if (!uuid.test(operation) || (selection && choicePurpose(selection) !== purpose)) throw invalid();
  const version = ++generation;
  const owner = client.owner
    ? { deviceId: client.owner.deviceId, scope: client.owner.scope }
    : undefined;
  const commitment = selection ? await checksum(choiceBytes(operation, selection)) : undefined;
  const { installation } = await load();
  const verifier = secret();
  const challenge = await checksum(verifier);
  const service = origin();
  if (!service.startsWith('https://') || (phone.installed && !phone.linkOrigin)) throw invalid();
  if (exchanging || version !== generation) throw invalid();
  incoming = undefined;
  await protect({ installation });
  const timeout = AbortSignal.timeout(20000);
  const { attempt, ticket, expires } = await client<{
    attempt: string;
    ticket: string;
    expires: number;
  }>(
    'identity/start',
    { operation, purpose, installation, challenge, commitment },
    'POST',
    {},
    timeout,
  ).catch((error) => {
    if (timeout.aborted)
      throw new Error('Sign-in took too long. Check your connection and try again.');
    throw error;
  });
  if (
    version !== generation ||
    service !== origin() ||
    !uuid.test(attempt) ||
    !opaque.test(ticket) ||
    !Number.isSafeInteger(expires) ||
    expires <= Date.now()
  )
    throw invalid();
  await protect({
    installation,
    pending: {
      attempt,
      operation,
      purpose,
      verifier,
      expires,
      origin: service,
      owner,
      choice: selection,
    },
  });
  if (version !== generation) throw invalid();
  if (phone.installed) {
    try {
      await nativeDevice.openIdentity({ origin: service, ticket });
    } catch {
      await cancelIdentity(client);
      throw new Error('Open your phone’s browser to continue.');
    }
  } else location.assign(service + '/api/identity/open?ticket=' + ticket);
  return expires;
}
async function exchange(client: typeof api): Promise<Return | undefined> {
  if (!incoming || phone.suspended) return;
  const { installation, pending } = await load();
  const url = incoming;
  if (!url || phone.suspended) return;
  const reply = new URL(url).hash.slice(1);
  const target = phone.installed
    ? phone.linkOrigin + '/identity/return'
    : location.origin + '/app/return';
  incoming = undefined;
  if (
    !pending ||
    pending.expires <= Date.now() ||
    pending.owner?.scope !== client.owner?.scope ||
    pending.owner?.deviceId !== client.owner?.deviceId ||
    url !== target + '#' + reply ||
    !opaque.test(reply)
  )
    throw invalid();
  const response = await client<Return>('identity/complete', {
    attempt: pending.attempt,
    verifier: pending.verifier,
    reply,
  });
  const current = await load();
  if (current.pending?.attempt !== pending.attempt || current.installation !== installation)
    throw invalid();
  await protect({ installation });
  recent = url;
  if (
    response.result === 'verified' &&
    (!opaque.test(response.proof) ||
      response.purpose !== pending.purpose ||
      response.operation !== pending.operation ||
      !Number.isSafeInteger(response.expires) ||
      response.expires <= Date.now())
  )
    throw invalid();
  return response;
}
export function finishIdentity(client = api) {
  exchanging ??= exchange(client).finally(() => {
    exchanging = undefined;
  });
  return exchanging;
}
