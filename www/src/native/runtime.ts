import { Capacitor, registerPlugin } from '@capacitor/core';

type Platform = 'web' | 'ios' | 'android';
type Device = { scope: string; deviceId: string; expiresAt: string };
type Grant = Device & { token: string; origin: string };
type Installation = { debug: boolean; origin: string; session?: string };
interface NativeDevice {
  open(): Promise<Installation>;
  tactile(): Promise<{ enabled: boolean }>;
  addListener(
    event: 'zoneChanged' | 'interrupted',
    listener: () => void,
  ): Promise<{ remove: () => Promise<void> }>;
  store(options: { session?: string }): Promise<void>;
  paint(options: { dark: boolean }): Promise<void>;
}

const local = 'http://127.0.0.1:8096';
const token = /^[A-Za-z0-9_-]{43}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function surface(native: boolean, platform: string, path: string) {
  if (!native)
    return { platform: 'web' as const, companion: path === '/app' || path.startsWith('/app/') };
  if (platform !== 'ios' && platform !== 'android') throw new Error('Unrecognized phone platform.');
  return { platform, companion: true } as const;
}

export function verifiedOrigin(installation: Pick<Installation, 'origin' | 'debug'>) {
  if (!installation.origin) return installation.debug ? local : '';
  if (
    !/^https:\/\/[a-z\d.-]+\.[a-z]{2,}$/.test(installation.origin) ||
    new URL(installation.origin).origin !== installation.origin
  )
    throw new Error('This service address could not be verified.');
  return installation.origin;
}

export function appLink(url: string) {
  const route = /^herspace:\/\/app\/(today|care|friend|vault)$/.exec(url)?.[1];
  if (route === 'care') return 'Care';
  if (route === 'friend') return 'Friend';
  if (route === 'vault') return 'Vault';
  if (route === 'today') return 'Today';
}

function matches(a: Device, b: Device) {
  return a.deviceId === b.deviceId && a.scope === b.scope;
}

function hasBinding(value: object): value is Device {
  return (
    'scope' in value &&
    typeof value.scope === 'string' &&
    uuid.test(value.scope) &&
    'deviceId' in value &&
    typeof value.deviceId === 'string' &&
    uuid.test(value.deviceId) &&
    'expiresAt' in value &&
    typeof value.expiresAt === 'string' &&
    Number.isFinite(Date.parse(value.expiresAt))
  );
}
function readGrant(value: object, origin: string): Grant {
  if (
    !hasBinding(value) ||
    !('token' in value) ||
    typeof value.token !== 'string' ||
    !token.test(value.token) ||
    !('origin' in value) ||
    value.origin !== origin
  )
    throw new Error('This device needs to be paired again.');
  return {
    origin,
    deviceId: value.deviceId,
    scope: value.scope,
    expiresAt: value.expiresAt,
    token: value.token,
  };
}

export class PhoneTransport {
  private grant?: Grant;
  private sample?: string;
  private ready?: Promise<void>;
  private endpoint = '';
  private version = 0;
  onForget?: () => Promise<void>;
  constructor(
    readonly platform: Platform,
    private readonly bridge: Pick<NativeDevice, 'open' | 'store'>,
  ) {}
  get installed() {
    return this.platform !== 'web';
  }
  get paired() {
    return !!this.grant;
  }
  get preview() {
    return this.endpoint === local;
  }
  get origin() {
    return this.endpoint;
  }

  async prepare() {
    if (!this.installed) return;
    this.ready ??= this.bridge
      .open()
      .then(async (device) => {
        const endpoint = verifiedOrigin(device);
        this.endpoint = endpoint;
        if (device.session) {
          const saved: Partial<Grant> = JSON.parse(device.session);
          if (!endpoint || saved.origin !== endpoint)
            throw new Error(
              'This phone is paired to another service. Return to the original address.',
            );
          this.grant = readGrant(saved, endpoint);
        }
      })
      .catch((error) => {
        this.ready = undefined;
        throw error;
      });
    return this.ready;
  }
  async forget(owner?: Device) {
    if (!this.installed || (owner && this.grant && !matches(this.grant, owner))) return;
    this.version++;
    this.grant = undefined;
    this.sample = undefined;
    await Promise.all([this.bridge.store({}), this.onForget?.()]);
  }
  async send(path: string, init: RequestInit, owner?: Device) {
    if (!this.installed) return fetch('/api/' + path, init);
    await this.prepare();
    if (!this.endpoint) throw new Error('Personal enrollment is closed for this build.');
    if (path.startsWith('identity/preview') && !this.preview)
      throw new Error('Test accounts are available only in the local preview.');
    const url = new URL('/api/' + path, this.endpoint);
    if (url.origin !== this.endpoint || !url.pathname.startsWith('/api/') || url.hash)
      throw new Error('This request is outside your paired service.');
    const headers = new Headers(init.headers);
    headers.delete('authorization');
    if (owner && (!this.grant || !matches(this.grant, owner)))
      throw new Error('This phone session changed.');
    const current = this.grant;
    const version = this.version;
    if (current) headers.set('Authorization', 'Bearer ' + current.token);
    if (!current && this.sample) headers.set('X-HerSpace-Sample', this.sample);
    const res = await fetch(url, {
      ...init,
      headers,
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
    });
    if (version !== this.version) throw new Error('This phone session ended.');
    const sample = res.headers.get('X-HerSpace-Sample');
    if (!current && sample && token.test(sample) && res.ok) this.sample = sample;
    if ((path === 'sample/exit' && res.ok) || (path.startsWith('sample/') && res.status === 401))
      this.sample = undefined;
    if (res.ok && (path === 'devices/pair' || path === 'session/refresh')) {
      const data: unknown = await res.clone().json();
      if (!data || typeof data !== 'object') throw new Error('The device could not be paired.');
      const next = readGrant({ ...data, origin: this.endpoint }, this.endpoint);
      if (
        (owner && !matches(owner, next)) ||
        (current && !matches(current, next)) ||
        version !== this.version
      )
        throw new Error('The active space changed. Please verify again.');
      await this.bridge.store({ session: JSON.stringify(next) });
      if (version !== this.version) throw new Error('This phone session ended.');
      this.grant = next;
      this.sample = undefined;
    }
    if (res.ok && path === 'session') {
      const session: unknown = await res.clone().json();
      if (
        !session ||
        typeof session !== 'object' ||
        !('authenticated' in session) ||
        typeof session.authenticated !== 'boolean' ||
        !('surface' in session) ||
        !('synthetic' in session)
      )
        throw new Error('Please verify this device.');
      if (session.surface === 'development' || (session.synthetic && !this.preview))
        throw new Error('The paired service could not be confirmed.');
      if (!session.authenticated && current && current === this.grant) await this.forget(current);
      if (session.authenticated && (!current || !hasBinding(session) || !matches(current, session)))
        throw new Error('Check the pairing on this phone.');
    }
    if (
      current &&
      current === this.grant &&
      ((res.ok &&
        (path === 'session/logout' ||
          path === 'account/closure' ||
          (path === 'devices/' + current.deviceId && init.method === 'DELETE'))) ||
        (res.status === 401 && !headers.has('X-HerSpace-Verification')))
    )
      await this.forget(current);
    return res;
  }
}

export const nativeDevice = registerPlugin<NativeDevice>('HerSpaceDevice');
export const boot = (path: string) =>
  surface(Capacitor.isNativePlatform(), Capacitor.getPlatform(), path);
export const phone = new PhoneTransport(boot('/').platform, nativeDevice);
