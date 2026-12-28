import { useState } from 'react';
import type { appointmentBrief, Selection } from '../../../src/vault/appointment-brief';
import { interruptedRequest, errorMessage, useApi } from '../api';
import { BriefText, type Brief } from './RecordViewer';

type Preview = Extract<Awaited<ReturnType<typeof appointmentBrief>>, { preview: true }>;
export type PendingPreview = { copy: Preview; selection: Selection };
export function VisitBriefPreview({
  preview,
  back,
  kept,
  changed,
  lock,
}: {
  preview: PendingPreview;
  back: () => void;
  kept: (b: Brief) => void;
  changed: boolean;
  lock: (state: boolean) => void;
}) {
  const { copy, selection } = preview;
  const api = useApi();
  const [ready, setReady] = useState(false);
  const [error, report] = useState('');
  const [saving, save] = useState(false);

  const [zoom, enlarge] = useState(false);
  async function keep() {
    if (!ready || saving || changed) return;
    save(true);
    lock(true);
    report('');
    try {
      const saved = await api<Brief>('vault/visit-brief', {
        action: 'keep',
        previewId: copy.previewId,
        selection,
      });
      if (
        saved.record?.id !== copy.previewId ||
        saved.pdfBase64 !== copy.pdfBase64 ||
        saved.markdown !== copy.markdown
      )
        throw new Error('The saved files could not be verified. Check the brief in Vault.');
      kept(saved);
    } catch (e) {
      report(
        errorMessage(e) +
          (interruptedRequest(e)
            ? ' Check Vault for this brief. A retry will check the same preview before saving.'
            : ''),
      );
    } finally {
      save(false);
      lock(false);
    }
  }
  return (
    <div className="form-stack viewer visit-preview">
      <div className="flow">
        <h3>Review one page</h3>
        <p>
          Only the items below will be saved. {selection.omissions.count} dated items and your
          private checklist stay out of the brief.
        </p>
        {ready && (
          <button
            className="text-btn"
            disabled={saving}
            aria-pressed={zoom}
            onClick={() => enlarge(!zoom)}
          >
            {zoom ? 'Fit to screen' : 'Enlarge PDF'}
          </button>
        )}
        {!ready && !error && <p role="status">Rendering the PDF…</p>}
        <div
          className={'visit-page' + (zoom ? ' enlarged' : '')}
          role="region"
          tabIndex={zoom ? 0 : undefined}
          aria-label="PDF preview"
        >
          <img
            hidden={!ready}
            alt="Single-page visit brief. Full text follows."
            src={'data:image/png;base64,' + copy.page}
            onLoad={(e) => {
              if (e.currentTarget.naturalHeight === 1684) setReady(true);
              else report('Preview incomplete. Return to your choices to try again.');
            }}
            onError={() =>
              report('The PDF could not be displayed. Return to your choices to try again.')
            }
          />
        </div>
      </div>
      <section aria-label="Accessible text">
        <BriefText text={copy.markdown} />
      </section>
      {changed && (
        <p role="alert">
          Your appointment changed. Compare your notes with the latest visit and prepare a new
          preview.
        </p>
      )}
      {error && (
        <p className="access-error" role="alert">
          {error}
        </p>
      )}

      <button className="primary" disabled={!ready || saving || changed} onClick={keep}>
        {saving ? 'Checking both files…' : 'Keep privately in Vault'}
      </button>
      <button className="secondary" disabled={saving} onClick={back}>
        Change selection
      </button>
      <p className="muted">
        Nothing goes to Box or to your clinician. Review again after 30 minutes.
      </p>
    </div>
  );
}
