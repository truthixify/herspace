import { useEffect, useRef, useState } from 'react';
import { FolderLock, Link2, RefreshCw, Upload } from 'lucide-react';
import { boxResult, type BoxResult } from '../../../src/connectors/box-flow';
import { launchBox, takeBoxReturn } from '../access/boxReturn';
import { ApiFailure, errorMessage, useApi, type State } from '../api';
import { BoxFolders, type BoxEntry, type BoxListing } from './BoxFolders';
import type { VaultRecord } from './RecordViewer';
import { Sheet } from './Sheet';

type Status = Extract<BoxResult, { type: 'status' }>;
type Candidate = Extract<BoxResult, { type: 'finish' }>;
type Grant = State['consents'][number];
const unavailable = () =>
  new Error('Couldn’t confirm this Box account. Please check the connection again.');
type Props = {
  data: State;
  refresh: () => Promise<void>;
  open: (record: VaultRecord) => void;
  upload: (destination: NonNullable<BoxListing['selected']>) => void;
  pending: boolean;
};
export function BoxAccess({ data, refresh, open, upload, pending }: Props) {
  const api = useApi();
  const grant = data.consents.find((row) => row.purpose === 'box')!;
  const [visible, show] = useState(false);
  const [link, status] = useState<Status | null>();
  const [candidate, confirm] = useState<Candidate>();
  const [view, list] = useState<BoxListing>();
  const [error, report] = useState('');
  const [message, say] = useState('');
  const [busy, wait] = useState(false);
  const [disconnect, ask] = useState(false);
  const [uploadReady, accept] = useState<BoxListing['selected']>(null);
  const [transferring, track] = useState(false);
  const lock = useRef(false);
  const latest = useRef(grant);
  latest.current = grant;
  useEffect(() => {
    list(undefined);
    accept(null);
    if (!grant.enabled) return;
    const controller = new AbortController();
    api<Pick<BoxListing, 'selected'>>('vault/box', undefined, 'GET', {}, controller.signal)
      .then((r) => {
        if (!controller.signal.aborted) accept(r.selected);
      })
      .catch(() => {
        if (!controller.signal.aborted) accept(null);
      });
    return () => controller.abort();
  }, [grant.enabled, grant.approval, grant.grantedAt, api]);
  async function run(work: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    wait(true);
    report('');
    say('');
    try {
      await work();
    } catch (error) {
      report(errorMessage(error));
    } finally {
      wait(false);
      lock.current = false;
    }
  }
  async function check() {
    try {
      const reply = await api<unknown>('box/status');
      const parsed = boxResult.safeParse(reply);
      status(parsed.success && parsed.data.type === 'status' ? parsed.data : null);
    } catch {
      status(null);
    }
  }
  useEffect(() => {
    function receive() {
      if (lock.current) return;
      const reply = takeBoxReturn();
      if (!reply) return;
      show(true);
      confirm(undefined);
      list(undefined);
      void run(async () => {
        const result = boxResult.safeParse(await api('box/finish', { reply }));
        if (!result.success || result.data.type !== 'finish') throw unavailable();
        confirm(result.data);
        await check();
      });
    }
    receive();
    window.addEventListener('herspace-box', receive);
    return () => window.removeEventListener('herspace-box', receive);
  }, [api, busy]);
  function present(sync = false) {
    show(true);
    ask(false);
    void run(async () => {
      await check();
      if (sync) await browse();
    });
  }
  async function browse() {
    const original = latest.current;
    list(undefined);
    const next = await api<BoxListing>('vault/sync', {});
    const current = latest.current;
    if (
      !current.enabled ||
      current.approval !== original.approval ||
      current.grantedAt !== original.grantedAt ||
      next.count !== next.entries?.length ||
      !/^\d+$/.test(next.account) ||
      !next.folders ||
      !next.revision
    )
      throw unavailable();
    list(next);
    accept(next.selected);
    if (next.invalidated) await refresh();
  }
  async function decide(item: Grant, granted: boolean) {
    const response = await api<Pick<State, 'consents'>>(
      'consents/box',
      { granted, version: item.version, approval: item.approval },
      'PUT',
    );
    const recorded = response.consents.find((r) => r.purpose === 'box');
    if (
      !recorded ||
      recorded.enabled !== granted ||
      (granted && recorded.approval !== item.approval)
    )
      throw unavailable();
    if (!granted) {
      accept(null);
      list(undefined);
    }
    await refresh();
  }
  function start() {
    if (!link) return;
    void run(async () => {
      if (grant.enabled) await decide(grant, false);
      const result = boxResult.safeParse(await api('box/start', { terms: link.terms }));
      if (!result.success || result.data.type !== 'start') throw unavailable();
      await launchBox(result.data.ticket);
      say('Finish in your browser and return to this device to check the account.');
    });
  }
  function complete(approved: boolean) {
    if (!candidate) return;
    void run(async () => {
      const { confirmation } = candidate;
      confirm(undefined);
      try {
        const reply = boxResult.safeParse(
          approved ? await api('box/connect', { confirmation }) : await api('box/cancel', {}),
        );
        if (!reply.success || reply.data.type !== (approved ? 'connect' : 'cancel'))
          throw unavailable();
        say(
          approved
            ? 'Account verified. Review permission before selecting a folder.'
            : 'Connection cancelled.',
        );
      } finally {
        await check();
        await refresh();
      }
    });
  }
  function stop() {
    void run(async () => {
      ask(false);
      if (grant.enabled || grant.permission === 'review') await decide(grant, false);
      say('File sharing is off. Copies in Box remain there until you remove them.');
      if (link?.linked || link?.pendingDisconnect) {
        try {
          const result = boxResult.safeParse(await api('box/disconnect', {}));
          if (!result.success || result.data.type !== 'disconnect') throw unavailable();
          say(
            'Box was disconnected. Existing copies remain in Box. You can also remove the app in your Box account.',
          );
        } finally {
          await check();
          await refresh();
        }
      }
    });
  }
  function load(entry: BoxEntry) {
    if (!entry.selection) return;
    void run(async () => {
      try {
        track(true);
        const reply = await api<{ record: VaultRecord }>('vault/import', {
          selection: entry.selection,
        });
        const source = reply.record?.boxSource;
        if (
          !source ||
          source.file !== entry.file ||
          source.version !== entry.version ||
          source.account !== view?.account ||
          source.folder !== view.selected?.records ||
          source.bytes !== entry.bytes ||
          source.superseded ||
          !/^([a-f0-9]{64})$/.test(source.sha256)
        )
          throw unavailable();
        list(undefined);
        show(false);
        open(reply.record);
      } catch (error) {
        if (!(error instanceof ApiFailure) || error.status !== 502) list(undefined);
        throw error;
      } finally {
        track(false);
        await refresh();
      }
    });
  }
  const connected = link?.linked || grant.configured;
  return (
    <>
      <p className="muted">
        {grant.enabled
          ? 'Select the reports you want to bring into your private space.'
          : 'File sharing is off. You can still prepare a visit brief here.'}
      </p>
      {grant.enabled && (
        <div className="action-pair">
          <button className="secondary" disabled={pending || busy} onClick={() => present(true)}>
            <RefreshCw size={17} />
            Sync from Box
          </button>
          {uploadReady?.records && (
            <button
              className="secondary"
              disabled={pending || busy}
              onClick={() => upload(uploadReady)}
            >
              <Upload size={17} />
              Save to Box
            </button>
          )}
        </div>
      )}
      <button
        className={grant.enabled ? 'text-btn' : 'secondary'}
        disabled={pending || busy}
        onClick={() => present()}
      >
        <FolderLock size={17} />
        {grant.enabled ? 'Manage Box access' : 'Review Box access'}
      </button>
      {visible && (
        <Sheet
          title="Your Box account"
          onClose={() => {
            show(false);
            ask(false);
            list(undefined);
            confirm(undefined);
          }}
        >
          <div className="form-stack box-panel" aria-busy={busy}>
            {error && (
              <p className="error-note" role="alert">
                {error}
              </p>
            )}
            {message && <p role="status">{message}</p>}
            {busy && (
              <p role="status">
                {transferring
                  ? 'Checking the file version, downloading and reading the report…'
                  : 'Checking Box…'}
              </p>
            )}
            {candidate ? (
              <div className="flow">
                <h3>Check the account you chose</h3>
                <p>Box account {candidate.account}</p>
                <p>
                  Only continue if this is your own account. This connects the account to your
                  private space. You’ll approve file access separately.
                </p>
                <button disabled={busy} className="primary" onClick={() => complete(true)}>
                  Connect this account
                </button>
                <button disabled={busy} className="text-btn" onClick={() => complete(false)}>
                  Cancel connection
                </button>
              </div>
            ) : (
              <>
                {view && grant.enabled && (
                  <BoxFolders
                    key={view.revision}
                    busy={busy}
                    view={view}
                    save={(change) =>
                      void run(async () => {
                        const result = await api<Pick<BoxListing, 'selected'>>('vault/folders', {
                          ...change,
                          revision: view.revision,
                        });
                        if (
                          change.action === 'use' &&
                          (!result.selected ||
                            result.selected.root !== change.root ||
                            result.selected.records !== change.records ||
                            result.selected.briefs !== change.briefs)
                        )
                          throw unavailable();
                        await browse();
                        say(
                          change.action === 'create'
                            ? 'Check the new folder numbers.'
                            : 'Folder selection saved.',
                        );
                      })
                    }
                    importFile={load}
                  />
                )}
                {grant.enabled && !view && (
                  <button className="secondary" disabled={busy} onClick={() => void run(browse)}>
                    Check my folders
                  </button>
                )}
                <div className="flow">
                  <h3>{connected ? 'Box access' : 'Before you connect'}</h3>
                  {grant.configured && <strong>{grant.detail}</strong>}
                  <p>
                    Box requires <b>root_readwrite</b>. That can read and write across your Box
                    account, including folders outside HerSpace.
                  </p>
                  <p>
                    HerSpace checks folder names and ownership to find private Records and
                    VisitBriefs folders under HerSpace. You choose the folders, the reports to
                    import and the exact visit briefs to save. Files are never sent to a clinician
                    automatically.
                  </p>
                  {(link || grant.configured) && (
                    <>
                      <p>
                        {grant.configured
                          ? grant.fields
                          : 'Box receives your sign-in and permission request. No reports are transferred when you connect.'}
                      </p>
                      <p>{grant.configured ? grant.retention : link?.retention}</p>
                      <p>{grant.configured ? grant.removal : link?.removal}</p>
                    </>
                  )}
                  <p>
                    Disconnecting stops new transfers. Remove originals and saved copies in Box.
                    Your local records stay here.
                  </p>
                  {grant.configured && !grant.enabled && !link?.pendingDisconnect && (
                    <button
                      disabled={busy}
                      className="primary"
                      onClick={() =>
                        void run(async () => {
                          await decide(grant, true);
                          say('Sharing is on. Choose your private folders.');
                        })
                      }
                    >
                      Allow Box file access
                    </button>
                  )}
                  {link === null && !grant.configured && (
                    <p>
                      Box sign-in is unavailable right now. You can keep using your local Vault.
                    </p>
                  )}
                  {link?.pendingDisconnect && (
                    <p role="alert">
                      The previous connection change is unconfirmed. Disconnect before trying again.
                    </p>
                  )}
                  {link && !link.pendingDisconnect && (
                    <>
                      {grant.enabled && (
                        <p>
                          Reconnecting pauses current transfers. Use the same account and approve
                          the folders again.
                        </p>
                      )}
                      <button className="secondary" disabled={busy} onClick={start}>
                        <Link2 size={17} />
                        {connected ? 'Reconnect Box' : 'Continue to Box'}
                      </button>
                    </>
                  )}
                  {link === null && (
                    <button className="text-btn" disabled={busy} onClick={() => void run(check)}>
                      Check Box availability
                    </button>
                  )}
                  {(grant.enabled ||
                    link?.linked ||
                    link?.pendingDisconnect ||
                    grant.permission === 'review') &&
                    (disconnect ? (
                      <div className="flow">
                        <p>
                          Stop Box access and clear the folder selection? Files already sent may
                          remain in Box.
                        </p>
                        <button className="secondary" disabled={busy} onClick={stop}>
                          Confirm disconnection
                        </button>
                        <button className="text-btn" disabled={busy} onClick={() => ask(false)}>
                          Keep current access
                        </button>
                      </div>
                    ) : (
                      <button className="text-btn" disabled={busy} onClick={() => ask(true)}>
                        {link?.linked || link?.pendingDisconnect
                          ? 'Disconnect Box'
                          : 'Turn off Box sharing'}
                      </button>
                    ))}
                </div>
              </>
            )}
          </div>
        </Sheet>
      )}
    </>
  );
}
