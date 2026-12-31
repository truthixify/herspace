import type { CopyBridge } from './privateCopy.js';
import type { CaptureBridge, CaptureEvent } from '../voice/nativeCapture.js';
import type { ReplyBridge, SpeechUpdate } from '../voice/nativeReply.js';
import type { Pair } from './offline.js';
import {
  managedSession,
  signedOut,
  type OfflinePolicy,
} from '../../../src/managed/capabilities.js';
import { Capacitor, registerPlugin } from '@capacitor/core';

type Platform = 'web' | 'ios' | 'android';
export type PhoneDisplay = { dark?: boolean; scale?: number; tablet?: boolean };
type Device = {
  scope: string;
  deviceId: string;
  expiresAt: string;
  renewUntil?: string;
  serviceUntil?: string;
};
type Grant = Device & {
  token: string;
  origin: string;
  recovery?: string;
  renewal?: string;
  rotation?: string;
  offlineLimit?: number;
};
type Installation = {
  remote?: boolean;
  authenticationSession?: boolean;
  debug: boolean;
  origin: string;
  linkOrigin?: string;
  approved?: string;
  session?: string;
};
export type PrivacyState = {
  elapsedMs: number;
  build: string;
  verified: boolean;
  available: boolean;
  biometric: boolean;
  locked: boolean;
  delay: number;
  active: boolean;
  generation: number;
  checkSession: boolean;
};
export type RemoteEvent = { event: 'observed' | 'opened' | 'changed'; reference?: string };
export type AlertSettings = {
  notifications: boolean;
  remindersMuted: boolean;
  updatesMuted: boolean;
  batterySaver: boolean;
  restricted: boolean;
};
export type SettingTarget = 'app' | 'alerts' | 'reminders' | 'updates';
interface NativeDevice extends CopyBridge, CaptureBridge, ReplyBridge {
  chooseCopy(options: { source: string; format: string }): Promise<{ id?: string }>;
  selectedCopy(options: { source: string; format: string }): Promise<{ id?: string }>;
  alertSettings(): Promise<AlertSettings>;
  pendingAlerts(options: { ids: number[] }): Promise<{ ids: number[] }>;
  openAlertSettings(options: { target: SettingTarget }): Promise<void>;
  remoteAddress(): Promise<{ address?: string; muted?: boolean }>;
  stopRemote(): Promise<void>;
  addListener(
    event: 'remoteUpdate',
    listener: (event: RemoteEvent) => void,
  ): Promise<{ remove: () => Promise<void> }>;
  privacy(): Promise<PrivacyState>;
  authenticate(options: { delay?: number }): Promise<PrivacyState>;
  uncover(options: { generation: number; privateView: boolean }): Promise<{ shown: boolean }>;
  authorization(): Promise<{ value?: string }>;
  saveAuthorization(options: { value?: string }): Promise<void>;
  openIdentity(options: {
    origin: string;
    ticket: string;
    box?: boolean;
  }): Promise<void | { reply: string } | { cancelled: true } | { failed: true }>;
  drafts(): Promise<{ value?: string }>;
  saveDrafts(options: { value?: string }): Promise<void>;
  open(): Promise<Installation>;
  voiceReady(options: { before: boolean }): Promise<{ allowed: boolean; capture?: boolean }>;
  microphoneAccess(options: { ask: boolean }): Promise<{ state: 'granted' | 'denied' | 'prompt' }>;
  addListener(
    event: 'speechUpdate',
    listener: (event: SpeechUpdate) => void,
  ): Promise<{ remove: () => Promise<void> }>;
  addListener(
    event: 'recordingUpdate',
    listener: (event: CaptureEvent) => void,
  ): Promise<{ remove: () => Promise<void> }>;
  tactile(): Promise<{ enabled: boolean }>;
  addListener(
    event: 'zoneChanged' | 'interrupted' | 'privacyChanged' | 'alertSettingsChanged',
    listener: () => void,
  ): Promise<{ remove: () => Promise<void> }>;
  store(options: { session?: string }): Promise<void>;
  addListener(
    event: 'displayChanged',
    listener: (event: PhoneDisplay) => void,
  ): Promise<{ remove: () => Promise<void> }>;
  paint(): Promise<PhoneDisplay | void>;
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
  if (!installation.origin) return __HERSPACE_DEV__ && installation.debug ? local : '';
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
  const renewal = 'renewal' in value ? value.renewal : undefined;
  const rotation = 'rotation' in value ? value.rotation : undefined;
  const { renewUntil, serviceUntil, expiresAt } = value;
  if (
    (renewUntil !== undefined &&
      (typeof renewUntil !== 'string' || !(Date.parse(renewUntil) >= Date.parse(expiresAt)))) ||
    (serviceUntil !== undefined &&
      (typeof serviceUntil !== 'string' ||
        !(Date.parse(serviceUntil) >= Date.parse(renewUntil ?? expiresAt)))) ||
    (renewal !== undefined &&
      (!renewUntil ||
        !serviceUntil ||
        typeof renewal !== 'string' ||
        !token.test(renewal) ||
        renewal === value.token ||
        ('recovery' in value && renewal === value.recovery))) ||
    (rotation !== undefined && (!renewal || typeof rotation !== 'string' || !uuid.test(rotation)))
  )
    throw new Error('Check the saved sign-in on this device.');
  return {
    origin,
    ...('recovery' in value && typeof value.recovery === 'string' && token.test(value.recovery)
      ? { recovery: value.recovery }
      : {}),
    deviceId: value.deviceId,
    scope: value.scope,
    expiresAt: value.expiresAt,
    renewUntil,
    serviceUntil,
    renewal,
    rotation,
    token: value.token,
  };
}

export class PhoneTransport {
  private grant?: Grant;
  private sessionMemory = {};
  get formScope() {
    return this.grant ? this.sessionMemory : undefined;
  }
  private sessionWrites = Promise.resolve();
  private writeSession(operation: () => Promise<void>) {
    const next = this.sessionWrites.then(operation);
    this.sessionWrites = next.catch(() => {});
    return next;
  }
  private policy?: OfflinePolicy | null;
  private policyRequest = 0;
  private policyReceived = 0;
  onEntryPolicy?: () => void;
  get entryPolicy() {
    return this.policy;
  }
  get pairing(): Pair | undefined {
    const device = this.grant;
    if (!device || this.platform === 'web') return;
    const { deviceId, scope, expiresAt, origin } = device;
    return {
      deviceId,
      scope,
      expiresAt,
      endpoint: origin,
      platform: this.platform,
      limit:
        this.policy === undefined
          ? device.offlineLimit
          : Math.min(this.policy?.minutes ?? 0, device.offlineLimit ?? Infinity),
    };
  }
  private recovery?: string;
  async needsRecovery() {
    if (!this.installed || this.grant) return false;
    await this.finishCleanup();
    return (!__HERSPACE_DEV__ && !!this.recovery) || !!(await this.protectedTarget?.());
  }
  private renewal?: Promise<Response>;
  private generation = 0;
  private sample?: string;
  private ready?: Promise<void>;
  private endpoint = '';
  private links = '';
  get linkOrigin() {
    return this.links;
  }
  private version = 0;
  suspended = false;
  authenticationSession = false;
  remoteAvailable = false;
  private approved: string[] = [];
  private base = '';
  private cleanup?: Promise<void>;
  private erase?: () => Promise<void>;

  get cleanupPending() {
    return !!this.erase;
  }
  private async finishCleanup() {
    if (!this.cleanup && this.erase) {
      this.cleanup = this.erase()
        .then(() => {
          this.erase = undefined;
        })
        .finally(() => {
          this.cleanup = undefined;
        });
    }
    await this.cleanup;
  }
  onForget?: (preserve: boolean, target?: { scope: string; endpoint: string }) => Promise<void>;
  protectedTarget?: () => Promise<{ scope: string; endpoint: string; pending: number } | undefined>;
  get alternatives() {
    return this.approved.filter((address) => address !== this.endpoint);
  }
  constructor(
    readonly platform: Platform,
    private readonly bridge: Pick<NativeDevice, 'open' | 'store'> &
      Partial<Pick<NativeDevice, 'privacy'>>,
  ) {}
  get installed() {
    return this.platform !== 'web';
  }
  get paired() {
    return !!this.grant;
  }
  get termElapsed() {
    return !!this.grant?.serviceUntil && Date.now() >= Date.parse(this.grant.serviceUntil);
  }
  private due(grant: Grant) {
    const expires = Date.parse(grant.expiresAt);
    return (
      !!grant.renewal &&
      !!grant.renewUntil &&
      (!!grant.rotation ||
        expires <= Date.now() ||
        (expires < Date.parse(grant.renewUntil) && expires - Date.now() <= 300000))
    );
  }
  onRenewed?: (device: Device) => void;
  get preview() {
    return __HERSPACE_DEV__ && this.endpoint === local;
  }
  get origin() {
    return this.endpoint;
  }

  async prepare() {
    if (!this.installed) return;
    await this.finishCleanup();
    this.ready ??= this.bridge
      .open()
      .then(async (device) => {
        const endpoint = verifiedOrigin(device);
        this.authenticationSession =
          this.platform === 'ios' && device.authenticationSession === true;
        this.remoteAvailable = device.remote === true;
        this.links = device.linkOrigin
          ? verifiedOrigin({ debug: false, origin: device.linkOrigin })
          : '';
        this.base = endpoint;
        this.approved = [
          ...new Set(
            [
              endpoint,
              ...(device.approved ?? '')
                .split(',')
                .filter(Boolean)
                .map((origin) => verifiedOrigin({ debug: false, origin })),
            ].filter(Boolean),
          ),
        ];
        this.endpoint = endpoint;
        if (device.session) {
          const saved: Partial<Grant> = JSON.parse(device.session);
          if (!saved.origin || !this.approved.includes(saved.origin))
            throw new Error(
              'This phone is paired to another service. Return to the original address.',
            );
          this.endpoint = saved.origin;
          if (
            Object.keys(saved).length === 2 &&
            typeof saved.recovery === 'string' &&
            token.test(saved.recovery)
          )
            this.recovery = saved.recovery;
          else if (Object.keys(saved).length !== 1) {
            this.grant = readGrant(saved, this.endpoint);
            const limit = saved.offlineLimit;
            if (limit !== undefined)
              this.grant.offlineLimit =
                Number.isSafeInteger(limit) && limit >= 0 && limit <= 720 ? limit : 0;
          }
        }
      })
      .catch((error) => {
        this.ready = undefined;
        throw error;
      });
    return this.ready;
  }
  async confirmExit(discard: boolean) {
    const target = await this.protectedTarget?.();
    if (target && (target.scope !== this.grant?.scope || target.endpoint !== this.endpoint))
      throw new Error('Reconnect to the original account and service to manage these entries.');
    if (!discard && target?.pending)
      throw new Error('Sync or explicitly discard your pending entries before leaving.');
  }
  async changeEndpoint(
    address: string,
    owner: Device,
    proof: string,
    discard = false,
    operation?: string,
  ) {
    const version = this.version;
    if (
      !this.alternatives.includes(address) ||
      !address.startsWith('https://') ||
      !this.grant ||
      !matches(this.grant, owner)
    )
      throw new Error('Choose an approved HTTPS service for this build.');
    await this.confirmExit(discard);
    const response = await fetch(address + '/api/session', {
      headers: { 'X-HerSpace-Request': '1' },
      signal: AbortSignal.timeout(10000),
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      redirect: 'error',
    });
    const service: unknown = response.ok ? await response.json() : null;
    if (
      !service ||
      typeof service !== 'object' ||
      !('surface' in service) ||
      service.surface !== 'managed' ||
      !('synthetic' in service) ||
      service.synthetic !== false ||
      !('authenticated' in service) ||
      service.authenticated !== false ||
      version !== this.version
    )
      throw new Error('The requested service could not be verified. Your connection is unchanged.');
    if (!__HERSPACE_DEV__) {
      if (!operation || !signedOut.safeParse(service).success)
        throw new Error('The service could not be verified.');
    }
    const exit = await this.send(
      'session/logout',
      {
        method: 'POST',
        body: JSON.stringify({
          changeEndpoint: true,
          ...(__HERSPACE_DEV__ ? {} : { target: address }),
        }),
        headers: {
          'Content-Type': 'application/json',
          'X-HerSpace-Request': '1',
          'X-HerSpace-Device': owner.deviceId,
          'X-HerSpace-Scope': owner.scope,
          'X-HerSpace-Verification': proof,
          ...(__HERSPACE_DEV__ ? {} : { 'Idempotency-Key': operation! }),
        },
      },
      owner,
    );
    if (!exit.ok || this.grant || this.version !== version + 1)
      throw new Error('Verify the original account before changing services.');
    if (await this.protectedTarget?.())
      throw new Error('Remove or recover your original space before switching.');
    await this.bridge.store({ session: JSON.stringify({ origin: address }) });
    this.recovery = undefined;
    this.endpoint = address;
  }
  async returnToDefault() {
    if (this.grant || this.endpoint === this.base || (await this.protectedTarget?.()))
      throw new Error('Disconnect and resolve your pending entries before returning.');
    await this.bridge.store({});
    this.recovery = undefined;
    this.endpoint = this.base;
    this.version++;
  }
  get atDefault() {
    return this.base === this.endpoint;
  }
  async forget(owner?: Device, preserve = false) {
    if (!this.installed || (owner && (!this.grant || !matches(this.grant, owner)))) return;
    if (this.erase) return this.finishCleanup();
    const target = this.grant
      ? { scope: this.grant.scope, endpoint: this.grant.origin }
      : undefined;
    this.version++;
    this.recovery = preserve ? (this.grant?.recovery ?? this.recovery) : undefined;
    this.grant = undefined;
    this.sessionMemory = {};
    this.policy = undefined;
    this.sample = undefined;
    const session =
      this.atDefault && !this.recovery
        ? {}
        : { session: JSON.stringify({ origin: this.endpoint, recovery: this.recovery }) };
    this.erase = async () => {
      const results = await Promise.allSettled([
        this.writeSession(() => this.bridge.store(session)),
        this.onForget?.(preserve, target),
      ]);
      if (results.some((r) => r.status === 'rejected'))
        throw new Error(
          'Protected data may remain on this device. Unlock it, check storage and try again to finish disconnecting.',
        );
    };
    await this.finishCleanup();
  }
  // A full draft file must not restore an older permission after a disconnected restart.
  private async storeLimit(current: Grant, minutes: number) {
    if (current.offlineLimit === minutes) return;
    await this.bridge.store({ session: JSON.stringify({ ...current, offlineLimit: minutes }) });
    current.offlineLimit = minutes;
  }
  async pauseOffline(owner: Device) {
    if (__HERSPACE_DEV__ || !this.installed) return;
    const grant = this.grant;
    return this.writeSession(async () => {
      if (!grant || this.grant !== grant || !matches(grant, owner)) return;
      await this.storeLimit(grant, 0);
    });
  }
  async confirmWindow(pair: Pair, policy: OfflinePolicy) {
    return this.writeSession(async () => {
      const current = this.grant;
      if (
        !current ||
        this.policy !== policy ||
        !matches(current, pair) ||
        current.origin !== pair.endpoint ||
        this.platform !== pair.platform
      )
        return;
      await this.storeLimit(current, policy.minutes);
    });
  }
  async send(path: string, init: RequestInit, owner?: Device): Promise<Response> {
    if (this.installed && !this.grant) await this.prepare();
    if (this.installed && owner && (!this.grant || !matches(this.grant, owner)))
      throw new Error('This phone session changed.');
    if (this.installed && this.suspended && path !== 'session')
      throw new Error('Unlock this phone to continue.');
    if (this.renewal) {
      const completed = await this.renewal;
      if (path === 'session/refresh') return completed.clone();
      if (!completed.ok && this.grant) return completed.clone();
    }
    if (path === 'session/refresh') return this.renew(init, owner);
    if (this.grant && this.due(this.grant)) {
      const previous = this.grant;
      const restoring = path === 'session';
      const result = await this.renew(init, previous, restoring);
      if (!result.ok && (!restoring || this.grant)) return result.clone();
      // A previously lost response may itself have aged past its short access window.
      if (previous.rotation && this.grant && this.due(this.grant)) {
        const next = await this.renew(init, this.grant, restoring);
        if (!next.ok && (!restoring || this.grant)) return next.clone();
      }
    }
    return this.exchange(path, init, owner);
  }
  private async renew(init: RequestInit, owner?: Device, restoring = false): Promise<Response> {
    if (this.renewal) return (await this.renewal).clone();
    this.renewal = this.rotate(init, owner, restoring);
    try {
      const result = await this.renewal;
      if (result.ok) {
        this.generation++;
        if (this.grant) {
          const { deviceId, scope, expiresAt, renewUntil, serviceUntil } = this.grant;
          this.onRenewed?.({ deviceId, scope, expiresAt, renewUntil, serviceUntil });
        }
      }
      return result;
    } finally {
      this.renewal = undefined;
    }
  }
  private async rotate(init: RequestInit, owner?: Device, restoring = false) {
    const grant = this.grant;
    if (!grant?.renewal) return this.exchange('session/refresh', init, owner);
    if (!owner || !matches(grant, owner)) throw new Error('Check this device first.');
    if (this.suspended) {
      const guard = restoring ? await this.bridge.privacy?.() : undefined;
      if (!guard?.active || guard.locked) throw new Error('Unlock this phone to continue.');
    }
    await this.writeSession(async () => {
      if (grant !== this.grant) throw new Error('This phone session changed.');
      if (grant.rotation) return;
      const rotation = crypto.randomUUID();
      await this.bridge.store({ session: JSON.stringify({ ...grant, rotation }) });
      grant.rotation = rotation;
    });
    if (grant !== this.grant) throw new Error('This phone session changed.');
    return this.exchange(
      'session/refresh',
      {
        signal: init.signal,
        method: 'POST',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          'X-HerSpace-Request': '1',
          'X-HerSpace-Device': grant.deviceId,
          'X-HerSpace-Scope': grant.scope,
        },
        body: JSON.stringify({ renewal: grant.renewal, rotation: grant.rotation }),
      },
      grant,
      restoring,
    );
  }
  private async exchange(
    path: string,
    init: RequestInit,
    owner?: Device,
    restoring = false,
    retried = false,
  ): Promise<Response> {
    const versionAtStart = this.generation;
    const checkRenewal = async (res: Response) => {
      if (
        path !== 'session/refresh' &&
        (res.status === 401 || res.headers.get('X-HerSpace-Session') === 'expired')
      ) {
        if (this.renewal) await this.renewal.catch(() => {});
        if (versionAtStart !== this.generation)
          throw new Error('Your session renewed. Check for the latest changes before retrying.');
      }
      return res;
    };
    if (!this.installed) return checkRenewal(await fetch('/api/' + path, init));
    await this.finishCleanup();
    if (this.suspended && path !== 'session' && !(restoring && path === 'session/refresh'))
      throw new Error('Unlock this phone to continue.');
    await this.prepare();
    if (!this.endpoint) throw new Error('Personal enrollment is closed for this build.');
    if (__HERSPACE_DEV__ && path.startsWith('identity/preview') && !this.preview)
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
    const policyRequest = path === 'session' ? ++this.policyRequest : 0;
    const joining = path === 'devices/pair';
    const recovery =
      joining || (!__HERSPACE_DEV__ && (path === 'account/start' || path === 'account/status'))
        ? await this.protectedTarget?.()
        : undefined;
    if (recovery) {
      if (recovery.endpoint !== this.endpoint || version !== this.version)
        throw new Error('Reconnect the original service for your protected entries.');
      headers.set('X-HerSpace-Scope', recovery.scope);
    }
    if (!current && this.recovery && (path === 'session' || joining || path === 'account/status'))
      headers.set('X-HerSpace-Recovery', this.recovery);
    if (current) headers.set('Authorization', 'Bearer ' + current.token);
    if (__HERSPACE_DEV__ && !current && this.sample) headers.set('X-HerSpace-Sample', this.sample);
    const res = await fetch(url, {
      ...init,
      headers,
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
    });
    await checkRenewal(res);
    if (version !== this.version) throw new Error('This phone session ended.');
    const decision = res.headers.get('X-HerSpace-Session');
    if (
      !__HERSPACE_DEV__ &&
      current?.renewal &&
      res.status === 401 &&
      !headers.has('X-HerSpace-Verification') &&
      decision !== 'revoked' &&
      decision !== 'expired'
    )
      throw new Error('Couldn’t confirm this connection. Try again.');
    if (
      !retried &&
      path !== 'session/refresh' &&
      current &&
      current === this.grant &&
      current.renewal &&
      current.renewUntil &&
      decision === 'expired' &&
      !headers.has('X-HerSpace-Verification') &&
      (res.status === 401 || (path === 'session' && res.ok))
    ) {
      // The service clock can reach a short access deadline before this device does.
      const renewed = await this.renew(init, current, path === 'session');
      if (!renewed.ok) return path === 'session' && !this.grant ? res : renewed.clone();
      if ((init.method ?? 'GET').toUpperCase() !== 'GET') {
        throw new Error('Access restored. Check your changes before trying again.');
      }
      return this.exchange(path, init, owner, restoring, true);
    }
    if (__HERSPACE_DEV__) {
      const sample = res.headers.get('X-HerSpace-Sample');
      if (!current && sample && token.test(sample) && res.ok) this.sample = sample;
      if ((path === 'sample/exit' && res.ok) || (path.startsWith('sample/') && res.status === 401))
        this.sample = undefined;
    }
    if (
      !current &&
      this.recovery &&
      headers.has('X-HerSpace-Recovery') &&
      res.headers.get('X-HerSpace-Session') === 'revoked' &&
      ((path === 'session' && res.ok && signedOut.safeParse(await res.clone().json()).success) ||
        (joining && res.status === 409))
    ) {
      await this.forget();
      if (joining)
        throw new Error(
          'The previous device was disconnected. Its local entries were cleared. Sign in again.',
        );
    }
    if (res.ok && (path === 'devices/pair' || path === 'session/refresh')) {
      const data: unknown = await res.clone().json();
      if (!data || typeof data !== 'object') throw new Error('The device could not be paired.');
      const next = readGrant({ ...data, origin: this.endpoint }, this.endpoint);
      const trustedRotation =
        !joining &&
        current?.rotation &&
        'trustedDevice' in data &&
        data.trustedDevice === true &&
        'authenticated' in data &&
        data.authenticated === true;
      if (
        next.rotation ||
        (current?.renewal &&
          (!next.renewal ||
            next.renewal === current.renewal ||
            next.renewal === current.recovery ||
            next.token === current.token ||
            !next.renewUntil ||
            !next.serviceUntil ||
            !current.renewUntil ||
            !current.serviceUntil ||
            (!trustedRotation &&
              (Date.parse(next.renewUntil) > Date.parse(current.renewUntil) ||
                Date.parse(next.serviceUntil) > Date.parse(current.serviceUntil)))))
      )
        throw new Error('Couldn’t confirm this sign-in.');
      if (current?.recovery && !joining) next.recovery = current.recovery;
      if (!__HERSPACE_DEV__ && joining && !next.recovery)
        throw new Error('The service could not confirm device recovery.');
      if (
        (recovery && recovery.scope !== next.scope) ||
        (owner && !matches(owner, next)) ||
        (current && !matches(current, next)) ||
        version !== this.version
      )
        throw new Error('The active space changed. Please verify again.');
      await this.writeSession(async () => {
        if (version !== this.version || current !== this.grant)
          throw new Error('This phone session ended.');
        if (!joining) next.offlineLimit = current?.offlineLimit;
        await this.bridge.store({ session: JSON.stringify(next) });
        if (version !== this.version) throw new Error('This phone session ended.');
        this.grant = next;
        if (joining) {
          this.policy = undefined;
          this.sessionMemory = {};
        }
        this.recovery = undefined;
        this.sample = undefined;
      });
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
      if (
        __HERSPACE_DEV__
          ? session.surface === 'development' || (session.synthetic && !this.preview)
          : session.surface !== 'managed' || session.synthetic !== false
      )
        throw new Error('The paired service could not be confirmed.');
      const verified = !__HERSPACE_DEV__ ? managedSession.parse(session) : undefined;
      if (
        verified &&
        !verified.authenticated &&
        current?.renewal &&
        decision !== 'expired' &&
        decision !== 'revoked'
      )
        throw new Error('Couldn’t confirm this connection. Try again.');
      if (!session.authenticated && current && current === this.grant)
        await this.forget(
          current,
          __HERSPACE_DEV__
            ? res.headers.get('X-HerSpace-Session') === 'expired'
            : res.headers.get('X-HerSpace-Session') !== 'revoked',
        );
      if (session.authenticated && (!current || !hasBinding(session) || !matches(current, session)))
        throw new Error('Check the pairing on this phone.');
      if (verified?.authenticated && current && policyRequest > this.policyReceived) {
        try {
          await this.writeSession(async () => {
            const paired = this.grant;
            if (
              !paired ||
              version !== this.version ||
              paired !== current ||
              !matches(paired, current) ||
              policyRequest <= this.policyReceived
            )
              return;
            this.policyReceived = policyRequest;
            this.policy = verified.offline ?? null;
            const limit = Math.min(this.policy?.minutes ?? 0, paired.offlineLimit ?? Infinity);
            const earlier = (saved: string | undefined, checked: string | undefined) =>
              !saved || (checked && Date.parse(checked) < Date.parse(saved)) ? checked : saved;
            const expiresAt = earlier(paired.expiresAt, verified.expiresAt)!;
            const renewUntil = earlier(paired.renewUntil, verified.renewUntil);
            const serviceUntil = earlier(paired.serviceUntil, verified.serviceUntil);
            const changed =
              expiresAt !== paired.expiresAt ||
              renewUntil !== paired.renewUntil ||
              serviceUntil !== paired.serviceUntil;
            if (changed || paired.offlineLimit !== limit) {
              const adjusted = {
                ...paired,
                expiresAt,
                renewUntil,
                serviceUntil,
                offlineLimit: limit,
              };
              await this.bridge.store({ session: JSON.stringify(adjusted) });
              if (paired !== this.grant || version !== this.version) return;
              Object.assign(paired, adjusted);
              if (changed)
                this.onRenewed?.({
                  deviceId: paired.deviceId,
                  scope: paired.scope,
                  expiresAt,
                  renewUntil,
                  serviceUntil,
                });
            }
            if (paired === this.grant) this.onEntryPolicy?.();
          });
        } catch {
          await this.forget(current, true);
          throw new Error('Check phone storage and sign in again to recover pending entries.');
        }
      }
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
      await this.forget(
        current,
        res.status === 401 &&
          (__HERSPACE_DEV__
            ? res.headers.get('X-HerSpace-Session') === 'expired'
            : res.headers.get('X-HerSpace-Session') !== 'revoked'),
      );
    return res;
  }
}

export const nativeDevice = registerPlugin<NativeDevice>('HerSpaceDevice');
export const boot = (path: string) =>
  surface(Capacitor.isNativePlatform(), Capacitor.getPlatform(), path);
export const phone = new PhoneTransport(boot('/').platform, nativeDevice);
