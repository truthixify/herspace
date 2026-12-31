import { LoadingText } from './LoadingText';
import { useState } from 'react';
import type { appointmentBrief, Selection } from '../../../src/vault/appointment-brief';
import { interruptedRequest, errorMessage, useApi } from '../api';
import { BriefText } from './BriefText';
import type { Brief } from './RecordViewer';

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
  const omitted = selection.omissions.count;
  const api = useApi();
  const [ready, setReady] = useState(false);
  const [error, report] = useState('');
  const [saving, save] = useState(false);

  const [zoom, enlarge] = useState(false);
  const [showPage, display] = useState(false);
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
      <section aria-label="Accessible text">
        <BriefText text={copy.markdown} />
      </section>
      <div className="flow">
        <p className="preview-caption">
          {selection.appointmentId
            ? 'Your checklist stays private.'
            : 'Only your choices are included.'}
          {omitted > 0 && ` ${omitted} ${omitted === 1 ? 'entry' : 'entries'} left out.`}
        </p>
        {ready ? (
          <button
            className="text-btn"
            disabled={saving}
            aria-expanded={showPage}
            onClick={() => {
              display(!showPage);
              enlarge(false);
            }}
          >
            {showPage ? 'Hide PDF' : 'View PDF'}
          </button>
        ) : (
          !error && (
            <p className="preview-status" role="status">
              <LoadingText>Opening your PDF</LoadingText>
            </p>
          )
        )}
        {ready && showPage && (
          <button
            className="text-btn"
            disabled={saving}
            aria-pressed={zoom}
            onClick={() => enlarge(!zoom)}
          >
            {zoom ? 'Fit to screen' : 'Enlarge PDF'}
          </button>
        )}
        <div
          className={'visit-page' + (zoom ? ' enlarged' : '')}
          hidden={!showPage || !ready}
          aria-busy={!ready}
          role="region"
          tabIndex={zoom ? 0 : undefined}
          aria-label="PDF preview"
        >
          <img
            hidden={!ready}
            alt="Single-page visit brief. Full text above."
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
        {saving ? <LoadingText>Saving in Vault</LoadingText> : 'Keep privately in Vault'}
      </button>
      <button className="secondary" disabled={saving} onClick={back}>
        Change selection
      </button>
      <p className="muted">Saving won’t send it to anyone. Preview expires in 30 minutes.</p>
    </div>
  );
}
