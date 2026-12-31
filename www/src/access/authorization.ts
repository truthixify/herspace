import { receiveBox } from './boxReturn';
import { webTab, setWebTab } from './webSession';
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
const invalid = () =>
  new Error('HerSpace couldn’t confirm this sign-in. Start again on this device.');
type Pending = {
  attempt: string;
  authenticationSession?: boolean;
  section?: string;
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
export type SignInCheck = { result: 'checked'; signOut: string; expires: number };
type Return =
  ({ result: 'verified' } & Verified) | { result: 'failed' | 'cancelled' } | SignInCheck;
type AppleReturn = { attempt: string } & (
  { reply: string } | { cancelled: true } | { failed: true }
);
let incoming: string | AppleReturn | undefined;
let recent = '';
let generation = 0;
const checksum = async (text: string) =>
  encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
let exchanging: Promise<Return | undefined> | undefined;

export function identityLink(value: string) {
  if (__HERSPACE_DEV__) return;
  if (receiveBox(value)) return;
  if (phone.platform === 'ios') return;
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
        !!p.authenticationSession === phone.authenticationSession &&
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
  // An Apple sheet belongs to the process that opened it. A fresh launch cannot finish it.
  if (pending?.authenticationSession && generation === 0) {
    await protect({ installation });
    return;
  }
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
  if (pending) {
    // The local verifier is gone even if the network drops. The broker also expires the ticket.
    await client(
      'identity/cancel',
      { attempt: pending.attempt, verifier: pending.verifier },
      'POST',
      {},
      AbortSignal.timeout(5000),
    ).catch(() => {});
  }
}
type VerificationOptions = { operation?: string; client?: typeof api; selection?: Choice };
export async function beginIdentity(
  purpose: Purpose,
  { operation = crypto.randomUUID(), client = api, selection }: VerificationOptions = {},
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
  if (phone.platform === 'ios' && !phone.authenticationSession)
    throw new Error('Update HerSpace on this device to sign in.');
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
      throw new Error('HerSpace sign-in took too long. Check your connection and try again.');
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
      ...(!owner && webTab() ? { section: location.hash } : {}),
      ...(phone.authenticationSession ? { authenticationSession: true } : {}),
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
    let result;
    try {
      result = await nativeDevice.openIdentity({ origin: service, ticket });
    } catch {
      if (version === generation) await cancelIdentity(client);
      throw new Error('HerSpace couldn’t open sign-in. Please try again.');
    }
    if (phone.authenticationSession && version === generation && service === origin()) {
      incoming =
        result && 'reply' in result && opaque.test(result.reply)
          ? { attempt, reply: result.reply }
          : result && 'cancelled' in result && result.cancelled
            ? { attempt, cancelled: true }
            : { attempt, failed: true };
      if (!phone.suspended) window.dispatchEvent(new Event('herspace-signin'));
    }
  } else location.assign(service + '/api/identity/open?ticket=' + ticket);
  return expires;
}
async function exchange(client: typeof api): Promise<Return | undefined> {
  if (!incoming || phone.suspended) return;
  const version = generation;
  const { installation, pending } = await load();
  const received = incoming;
  if (!received || phone.suspended || version !== generation) return;
  incoming = undefined;
  if (
    !pending ||
    pending.expires <= Date.now() ||
    pending.owner?.scope !== client.owner?.scope ||
    pending.owner?.deviceId !== client.owner?.deviceId
  )
    throw invalid();
  let reply: string;
  if (typeof received === 'string') {
    const target = phone.installed
      ? phone.linkOrigin + '/identity/return'
      : location.origin + '/app/return';
    reply = new URL(received).hash.slice(1);
    if (pending.authenticationSession || received !== target + '#' + reply) throw invalid();
  } else {
    if (!pending.authenticationSession || received.attempt !== pending.attempt) throw invalid();
    if (!('reply' in received)) {
      await cancelIdentity(client);
      return { result: 'cancelled' in received ? 'cancelled' : 'failed' };
    }
    reply = received.reply;
  }
  if (!opaque.test(reply)) throw invalid();
  let response: Return;
  try {
    response = await client<Return>(
      'identity/complete',
      {
        attempt: pending.attempt,
        verifier: pending.verifier,
        reply,
      },
      'POST',
      {},
      AbortSignal.timeout(20000),
    );
  } finally {
    const current = await load();
    if (
      version !== generation ||
      current.pending?.attempt !== pending.attempt ||
      current.installation !== installation
    )
      throw invalid();
    await protect({ installation });
  }
  if (typeof received === 'string') recent = received;
  if (
    response.result === 'checked' &&
    (pending.owner ||
      !['start', 'reconnect'].includes(pending.purpose) ||
      !opaque.test(response.signOut) ||
      !Number.isSafeInteger(response.expires) ||
      response.expires <= Date.now())
  )
    throw invalid();
  if (
    response.result === 'verified' &&
    (!opaque.test(response.proof) ||
      response.purpose !== pending.purpose ||
      response.operation !== pending.operation ||
      !Number.isSafeInteger(response.expires) ||
      response.expires <= Date.now())
  )
    throw invalid();
  if (response.result === 'verified' && !pending.owner && pending.section) {
    const section = webTab(pending.section);
    if (section) setWebTab(section, true);
  }
  return response;
}
export function finishIdentity(client = api) {
  exchanging ??= exchange(client).finally(() => {
    exchanging = undefined;
  });
  return exchanging;
}
