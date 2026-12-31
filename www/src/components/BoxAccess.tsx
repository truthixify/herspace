import { LoadingText } from './LoadingText';
import { useEffect, useRef, useState } from 'react';
import { FolderLock, Link2, RefreshCw, Upload } from 'lucide-react';
import { boxResult, type BoxResult } from '../../../src/connectors/box-flow';
import { launchBox, takeBoxReturn } from '../access/boxReturn';
import { SharingHistory, SharingSummary } from '../access/Sharing';
import { ApiFailure, errorMessage, useApi, type State } from '../api';
import { BoxFolders, type BoxEntry, type BoxListing } from './BoxFolders';
import type { VaultRecord } from './RecordViewer';
import { Sheet } from './Sheet';

type Status = Extract<BoxResult, { type: 'status' }>;
type Candidate = Extract<BoxResult, { type: 'finish' }>;
type Grant = State['consents'][number];
function BoxPermission({
  grant,
  busy,
  allow,
  cancel,
}: {
  grant: Grant;
  busy: boolean;
  allow: (item: Grant) => void;
  cancel?: () => void;
}) {
  const [reviewed, review] = useState(grant);
  if (reviewed.version !== grant.version || reviewed.approval !== grant.approval)
    return (
      <>
        <p role="alert">Box access changed. Review the update to continue.</p>
        <button className="secondary" disabled={busy} onClick={() => review(grant)}>
          Review updated access
        </button>
        {cancel && (
          <button className="text-btn" onClick={cancel}>
            Cancel
          </button>
        )}
      </>
    );
  return (
    <>
      <SharingSummary item={grant} boxScope />
      <p>You pick the folders and files. Nothing goes to your clinician automatically.</p>
      <SharingHistory item={grant} />
      <button disabled={busy} className="primary" onClick={() => allow(reviewed)}>
        Allow Box file access
      </button>
      {cancel && (
        <button className="text-btn" disabled={busy} onClick={cancel}>
          Cancel
        </button>
      )}
    </>
  );
}
const unavailable = () => new Error('Couldn’t confirm this Box account. Reconnect to try again.');
type Props = {
  data: State;
  refresh: () => Promise<void>;
  open: (record: VaultRecord) => void;
  upload: (destination: NonNullable<BoxListing['selected']>) => void;
  pending: boolean;
  returnToBrief?: () => void;
};
export function BoxAccess({ data, refresh, open, upload, pending, returnToBrief }: Props) {
  const api = useApi();
  const grant = data.consents.find((row) => row.purpose === 'box')!;
  const [visible, show] = useState(false);
  const [link, status] = useState<Status | null>();
  const [retried, setRetried] = useState(false);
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
    setRetried(false);
    void run(async () => {
      await Promise.all([check(), refresh()]);
      if (sync) await browse();
    });
  }
  const fromBrief = !!returnToBrief;
  useEffect(() => {
    if (fromBrief) present();
  }, [fromBrief]);
  function closePanel() {
    show(false);
    ask(false);
    list(undefined);
    confirm(undefined);
    returnToBrief?.();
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
    if (
      granted &&
      (latest.current.enabled ||
        latest.current.approval !== item.approval ||
        latest.current.version !== item.version ||
        !latest.current.configured)
    )
      throw unavailable();
    const response = await api<Pick<State, 'consents'>>(
      'consents/box',
      { granted, version: item.version, approval: item.approval },
      'PUT',
    ).catch(async (error: unknown) => {
      if (error instanceof ApiFailure && error.status === 409) await refresh();
      throw error;
    });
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
      say('Finish in your browser, then return to verify.');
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
          approved ? 'Account verified. Review access to choose folders.' : 'Connection cancelled.',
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
      if (grant.permission === 'allowed' || grant.permission === 'review')
        await decide(grant, false);
      say('File sharing is off. Copies in Box remain there until you remove them.');
      if (link?.linked || link?.pendingDisconnect) {
        try {
          const result = boxResult.safeParse(await api('box/disconnect', {}));
          if (!result.success || result.data.type !== 'disconnect') throw unavailable();
          say('Box was disconnected. Copies stay in Box. Remove app access in Box settings.');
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
  const reviewAccess = grant.configured && !grant.enabled && !link?.pendingDisconnect;
  return (
    <>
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
        className="open-record vault-access"
        disabled={pending || busy}
        onClick={() => present()}
      >
        <FolderLock size={17} />
        <span>{grant.enabled ? 'Manage Box access' : 'Review Box access'}</span>
        <small aria-hidden="true">{grant.enabled ? 'On' : 'Off'}</small>
      </button>
      {visible && (
        <Sheet title="Your Box account" onClose={closePanel}>
          <div className="form-stack box-panel" aria-busy={busy}>
            {fromBrief && (
              <div className="access-note flow">
                <p>Choosing a folder won’t send your brief.</p>
                <button className="secondary" disabled={busy} onClick={closePanel}>
                  Return to visit brief
                </button>
              </div>
            )}
            {error && (
              <p className="error-note" role="alert">
                {error}
              </p>
            )}
            {message && <p role="status">{message}</p>}
            {busy && (
              <p role="status">
                {transferring ? (
                  <LoadingText>Reading the report</LoadingText>
                ) : (
                  <LoadingText>Checking Box</LoadingText>
                )}
              </p>
            )}
            {candidate ? (
              <div className="flow">
                <h3>Check the account you chose</h3>
                <p>Box account {candidate.account}</p>
                <p>Connect only your own account. Approve file access separately.</p>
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
                  {reviewAccess ? (
                    <BoxPermission
                      grant={grant}
                      busy={busy}
                      cancel={fromBrief ? undefined : closePanel}
                      allow={(item) =>
                        void run(async () => {
                          await decide(item, true);
                          say('Sharing is on. Choose your private folders.');
                        })
                      }
                    />
                  ) : grant.enabled ? (
                    <details className="sharing-more">
                      <summary>Box access and approval history</summary>
                      <div className="form-stack">
                        <SharingSummary item={grant} boxScope />
                        <SharingHistory item={grant} />
                      </div>
                    </details>
                  ) : (
                    <>
                      <h3>{connected ? 'Box access' : 'Before you connect'}</h3>
                      {grant.configured && <strong>{grant.detail}</strong>}
                      <p>
                        Box requires <b>root_readwrite</b>. That can read and write across your Box
                        account, including folders outside HerSpace.
                      </p>
                      <p>
                        HerSpace checks folder names and owners for private Records and VisitBriefs
                        folders. You choose each transfer. Nothing goes to a clinician
                        automatically.
                      </p>
                      {(link || grant.configured) && (
                        <>
                          <p>
                            {grant.configured
                              ? grant.fields
                              : 'Box receives your sign-in and access request. No reports move yet.'}
                          </p>
                          <p>{grant.configured ? grant.retention : link?.retention}</p>
                          <p>{grant.configured ? grant.removal : link?.removal}</p>
                        </>
                      )}
                      <p>
                        Disconnecting stops transfers. Local records stay here. Remove Box copies in
                        Box.
                      </p>
                    </>
                  )}
                  {link === null && !grant.configured && (
                    <>
                      {!busy && (
                        <p role="status">
                          {retried
                            ? 'Box is still unavailable.'
                            : 'Box sign-in is unavailable right now.'}{' '}
                          You can keep using your local Vault.
                        </p>
                      )}
                      <button
                        className="secondary"
                        disabled={busy}
                        onClick={() =>
                          void run(async () => {
                            await Promise.all([check(), refresh()]);
                            setRetried(true);
                          })
                        }
                      >
                        Check Box access again
                      </button>
                    </>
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
                  {(grant.permission === 'allowed' ||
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
