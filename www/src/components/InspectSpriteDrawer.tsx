import { LoadingText } from './LoadingText';
import { ServiceState, permissionLabel, serviceLabel } from '../access/ServiceState';
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { Check, Database, RefreshCw, ShieldAlert, ShieldCheck } from 'lucide-react';
import { useApi, errorMessage, type Inspection } from '../api';
import { Sheet } from './Sheet';
import '../styles/inspect.css';

const providers = {
  box: 'Box',
  deepgram: 'Deepgram',
  pinecone: 'Pinecone',
  llm: 'LLM',
  workos: 'WorkOS',
};
type Proof = { status: number; verified: boolean; blocked: boolean; outcome: string };
type Trace = Inspection['connector_traces'][number];

function TraceTable({ traces }: { traces: Trace[] }) {
  if (!traces.length) return <p>No connector requests yet.</p>;
  return (
    <div className="trace-scroll" tabIndex={0} aria-label="Recent requests" role="region">
      <table>
        <thead>
          <tr>
            <th>Request</th>
            <th>HTTP</th>
            <th>Result</th>
          </tr>
        </thead>
        <tbody>
          {traces.map((trace) => {
            const simulated =
              __HERSPACE_DEV__ &&
              trace.outcome === 'preview_mock' &&
              trace.provider === 'box' &&
              trace.method === 'DELETE' &&
              trace.status_code === 403;
            return (
              <tr
                key={trace.id}
                className={
                  simulated || trace.outcome === 'blocked_by_gateway' ? 'guard-trace' : undefined
                }
              >
                <td>
                  <strong>
                    {providers[trace.provider]} · {trace.method}
                  </strong>
                  <span>
                    {trace.gateway_path.split('/').map((part, index) => (
                      <Fragment key={index}>
                        {index > 0 && (
                          <>
                            /<wbr />
                          </>
                        )}
                        {part}
                      </Fragment>
                    ))}
                  </span>
                </td>
                <td>
                  {trace.status_code || '—'}
                  <span>{trace.latency_ms} ms</span>
                </td>
                <td>
                  {trace.outcome}
                  {simulated ? (
                    <span>Simulated blocked_by_gateway</span>
                  ) : (
                    <span>{trace.note}</span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function InspectSpriteDrawer({ close }: { close: () => void }) {
  const api = useApi();
  const [data, setData] = useState<Inspection>();
  const [error, setError] = useState('');
  const [proof, setProof] = useState<Proof>();
  const [testing, setTesting] = useState(false);
  const [probeError, setProbeError] = useState('');
  const sequence = useRef(0);
  const pending = useRef(false);
  const panel = useRef<HTMLDivElement>(null);
  const refresh = useCallback(async () => {
    if (pending.current) return;
    pending.current = true;
    const current = ++sequence.current;
    try {
      const next = await api<Inspection>(
        'sprite/inspect',
        undefined,
        'GET',
        {},
        AbortSignal.timeout(12000),
      );
      if (current === sequence.current) {
        setData(next);
        setError('');
      }
    } catch (e) {
      if (current === sequence.current) {
        setData(undefined);
        setError(errorMessage(e));
      }
    }
    pending.current = false;
  }, [api]);
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh();
    }, 5000);
    return () => {
      clearInterval(timer);
      sequence.current++;
      pending.current = false;
    };
  }, [refresh]);
  async function verify() {
    setTesting(true);
    setProbeError('');
    setProof(undefined);
    try {
      const result = await api<Proof>('sprite/verify-box-guard', {});
      setProof(result);
      await refresh();
      panel.current?.querySelector('.trace-scroll')?.scrollTo({ top: 0 });
    } catch (e) {
      setProbeError(errorMessage(e));
    } finally {
      setTesting(false);
    }
  }
  const preview = __HERSPACE_DEV__ && data?.mode === 'preview';
  const verified = data?.zeroKeysVerified;
  const count = Object.values(data?.counts ?? {}).reduce((sum, n) => sum + n, 0);
  const AuditIcon = verified ? ShieldCheck : ShieldAlert;
  return (
    <Sheet title="Inspect Sprite" onClose={close} technical>
      {error && (
        <p role="alert">
          {error}{' '}
          <button className="text-btn" onClick={refresh}>
            Try again
          </button>
        </p>
      )}
      {!data && !error && (
        <p role="status">
          <LoadingText>Checking the service</LoadingText>
        </p>
      )}
      {data && (
        <div ref={panel} className="diagnostics">
          <div className="runtime-line">
            <strong>{preview ? 'Local Preview Connectors' : 'Server mode · Live'}</strong>
            <button
              aria-label="Refresh inspection"
              title="Refresh inspection"
              className="icon-btn"
              onClick={refresh}
            >
              <RefreshCw size={17} />
            </button>
          </div>
          {!preview && (
            <>
              <p>
                Checked {new Date(data.observedAt).toLocaleString()}. A running server can have
                unavailable connections.
              </p>
              {data.services.map((service) => (
                <details key={service.purpose}>
                  <summary>
                    {service.recipient} · {service.purpose} · {permissionLabel(service)} ·{' '}
                    {serviceLabel(service)}
                  </summary>
                  <ServiceState technical service={service} />
                </details>
              ))}
            </>
          )}
          <details className="runtime" open>
            <summary>Runtime identity</summary>
            <dl>
              <div>
                <dt>Host</dt>
                <dd>{data.spriteHost}</dd>
              </div>
              {data.spriteId && (
                <div>
                  <dt>Sprite</dt>
                  <dd>{data.spriteId}</dd>
                </div>
              )}
              {data.region && (
                <div>
                  <dt>Region</dt>
                  <dd>{data.region}</dd>
                </div>
              )}
              <div>
                <dt>SQLite</dt>
                <dd>{data.dbPath}</dd>
              </div>
            </dl>
          </details>
          <details className="storage">
            <summary>
              <Database size={15} /> {(data.dbBytes / 1024).toLocaleString('en-US')} KiB · {count}{' '}
              rows · {Object.keys(data.counts).length} tables
            </summary>
            <dl>
              {Object.entries(data.counts).map(([name, n]) => (
                <div key={name}>
                  <dt>{name}</dt>
                  <dd>{n}</dd>
                </div>
              ))}
            </dl>
          </details>
          <section className={'key-status' + (verified ? ' clean' : '')}>
            <div>
              <AuditIcon size={20} />
              <strong>
                {verified
                  ? 'No provider key names detected in process.env'
                  : 'Possible credentials in process.env'}
              </strong>
            </div>
            <p>zeroKeysVerified: {String(verified)}</p>
            {verified && preview ? (
              <ul>
                {Object.values(providers).map((provider) => (
                  <li key={provider}>
                    <Check size={13} />
                    {provider}
                  </li>
                ))}
              </ul>
            ) : (
              data.leakedKeyNames.length > 0 && <p>{data.leakedKeyNames.join(', ')}</p>
            )}
            <p>Checks variable names only. Values and other storage are outside this check.</p>
          </section>
          <div className="connector-info">
            <p>
              {preview ? 'Preview adapters' : 'Connector identifiers set'} ·{' '}
              {data.configuredConnectors
                .map((c) => providers[c.provider as keyof typeof providers])
                .join(', ') || 'none'}
            </p>
            {!data.configuredConnectors.some((c) => c.provider === 'workos') && (
              <p>WorkOS optional · unconfigured</p>
            )}
          </div>
          {__HERSPACE_DEV__ && !api.owner && (
            <section className="probe">
              <button className="primary" disabled={testing} onClick={verify}>
                <ShieldCheck size={18} />
                {testing ? (
                  <LoadingText>Checking gateway</LoadingText>
                ) : (
                  'Verify Box Delete Protection'
                )}
              </button>
              <p>
                {preview
                  ? 'Simulates a refusal. Live policy is unverified.'
                  : 'Tests DELETE against non-file ID 0 only.'}
              </p>
              {proof && (
                <div className="proof" role="status">
                  <strong>Box DELETE → {proof.status}</strong>
                  <span>
                    {preview && proof.blocked
                      ? 'Simulated blocked_by_gateway'
                      : proof.verified
                        ? 'blocked_by_gateway'
                        : 'Refusal unconfirmed'}
                  </span>
                </div>
              )}
              {probeError && <p role="alert">{probeError}</p>}
            </section>
          )}
          <section className="traces">
            <h3>
              Gateway trace <span>Last {data.connector_traces.length}</span>
            </h3>
            <TraceTable traces={data.connector_traces} />
          </section>
        </div>
      )}
    </Sheet>
  );
}
