import { LoadingText } from './LoadingText';
import { useContext, useState } from 'react';
import { PendingTracking } from '../native/drafts';
import {
  cautionAdvice,
  evaluateClinicalSafety,
  urgentAssessment,
} from '../../../src/domain/safety-rules';
import type { reviseMessage } from '../../../src/server/conversations';
import { ApiFailure, errorMessage, useApi, type State, type Safety, type Turn } from '../api';
import { Sheet } from './Sheet';

type Saved = State['conversations'][number];
export async function askAgain(
  api: ReturnType<typeof useApi>,
  id: string,
  revision: number,
  text: string,
  spoken: boolean,
) {
  const turn = await api<Turn>(
    'conversations/' + id + '/reply',
    { confirm: true, spoken },
    'POST',
    { 'If-Match': '"' + revision + '"' },
  );
  if (
    turn.id !== id ||
    turn.review?.revision !== revision ||
    turn.transcript !== text ||
    !turn.safety?.rulesVersion ||
    !turn.replyText?.trim()
  )
    throw new Error('Couldn’t confirm that answer. Open History to check the saved version.');
  return turn;
}
export type Message = Pick<
  Saved,
  'id' | 'transcript' | 'reply_text' | 'safety_level' | 'input_mode' | 'review'
>;
interface Props {
  initial: Message;
  currentReview?: Message['review'];
  data: State;
  close: () => void;
  warn: (safety: Safety) => void;
  updated: () => Promise<void>;
  ask?: (id: string, revision: number, text: string) => void;
}
export function MessageReview({ initial, data, close, warn, updated, ask, currentReview }: Props) {
  const api = useApi();
  const tracking = useContext(PendingTracking);
  const awaitingTracking = !!tracking;
  const [text, setText] = useState(initial.transcript);
  const [confirm, flag] = useState(false);
  const [busy, wait] = useState(false);
  const [issue, report] = useState('');
  const [submitted, set] = useState<ReturnType<typeof reviseMessage>>();
  const [prior, show] = useState<string>();
  const review = submitted?.review ?? initial.review;
  if (!review) return null;
  const voice = initial.input_mode === 'voice';
  const current = submitted?.transcript ?? initial.transcript;
  const saved = data.conversations.find((c) => c.id === initial.id);
  const now = currentReview ?? saved?.review;
  const conflict =
    !!now && (now.revision !== review.revision || now.stage !== review.stage) && !busy;
  const changed = text.trim() !== current;
  const pending = review.stage === 'corrected' || review.stage === 'interrupted';
  const unanswered = review.stage === 'sending';
  const warning = initial.safety_level === 'urgent' || review.stage === 'warning';
  const withheld = !warning && (awaitingTracking || (!currentReview && saved?.earlierRevision));
  const whileWaiting =
    initial.safety_level === 'caution'
      ? cautionAdvice
      : 'Reply paused until tracking is up to date.';
  const unsupported =
    !withheld &&
    initial.safety_level === 'normal' &&
    ['original', 'answered'].includes(review.stage);
  async function save(mark: boolean) {
    if (!review || busy || conflict) return;
    const local = evaluateClinicalSafety({
      mode: data.profile.mode,
      currentOrRecentPregnancy: data.currentOrRecentPregnancy,
      text: mark ? current : text,
    });
    if (!mark) warn(local);
    wait(true);
    report('');
    try {
      const result = await api<ReturnType<typeof reviseMessage>>(
        'conversations/' + initial.id + (mark ? '/review' : '/transcript'),
        mark
          ? { confirm: true, decision: 'unsupported' }
          : { confirm: true, transcript: text.trim(), minimumLevel: local.level },
        mark ? 'POST' : 'PATCH',
        { 'If-Match': '"' + review.revision + '"' },
      );
      if (
        result.id !== initial.id ||
        result.review?.revision !== review.revision + 1 ||
        result.transcript !== (mark ? current : text.trim())
      )
        throw new Error('Couldn’t confirm that version. Open History to check the saved text.');
      if (!result.previousWarning) warn(result.safety);
      show(undefined);
      flag(false);
      set(result);
      setText(result.transcript);
      await updated();
    } catch (e) {
      if (e instanceof ApiFailure && e.urgentAction) warn(urgentAssessment(e.urgentAction));
      report(errorMessage(e));
    } finally {
      wait(false);
    }
  }
  async function earlier() {
    if (!review || busy) return;
    report('');
    wait(true);
    try {
      const version = review.revision - 1;
      const row = await api<{ id: string; revision: number; value: { transcript: string } }>(
        'history/conversation/' + initial.id + '?version=' + version,
      );
      if (
        row.id !== initial.id ||
        row.revision !== version ||
        typeof row.value.transcript !== 'string'
      )
        throw new Error('Couldn’t verify the earlier text.');
      show(row.value.transcript);
    } catch (e) {
      report(errorMessage(e));
    } finally {
      wait(false);
    }
  }
  return (
    <Sheet title="Review message" onClose={close}>
      <div className="form-stack message-review">
        <p className="eyebrow">
          {voice ? 'Voice message' : 'Typed message'} · Version {review.revision}
        </p>
        {voice ? (
          <label className="form-stack">
            Transcript
            <textarea
              aria-label="Transcript"
              rows={4}
              value={text}
              maxLength={4000}
              readOnly={busy || !!submitted || conflict}
              onChange={(e) => setText(e.target.value)}
            />
          </label>
        ) : (
          <p>{current}</p>
        )}
        {voice && !submitted && (
          <small>
            Save just the words. This retires the previous reply and its evidence. Your recording
            won’t be sent again. Earlier shared copies may still exist.
          </small>
        )}
        {warning && (
          <p className="access-note">Earlier urgent guidance stays visible after correction.</p>
        )}
        {changed && !submitted && (
          <button
            type="button"
            className="primary"
            disabled={busy || !text.trim() || conflict}
            onClick={() => void save(false)}
          >
            Save correction
          </button>
        )}
        {conflict && (
          <p role="alert">
            This message changed on another device. Reopen it to review the saved version before
            editing.
          </p>
        )}
        <div className="access-note">
          <p className="eyebrow">{submitted ? 'Saved reply status' : 'Reply'}</p>
          <p role={submitted ? 'status' : undefined}>
            {conflict
              ? 'Reopen this message to check the current answer.'
              : withheld
                ? awaitingTracking
                  ? whileWaiting
                  : saved?.reply_text
                : (submitted?.replyText ?? initial.reply_text)}
          </p>
        </div>
        {unanswered && (
          <p role="status">
            <LoadingText>Preparing a reply</LoadingText>
          </p>
        )}
        {pending && !changed && !conflict && (
          <>
            <small role={awaitingTracking ? 'status' : undefined}>
              {awaitingTracking ? (
                tracking === 'refresh' ? (
                  'Reconnect to check tracking before asking again.'
                ) : (
                  'Wait for your check-in to sync before asking again.'
                )
              ) : (
                <>
                  {review.stage === 'interrupted'
                    ? 'The last request was interrupted. It may already have reached a provider. '
                    : ''}
                  Ask again to use the saved text with your current sharing and playback choices.
                </>
              )}
            </small>
            {ask && !awaitingTracking && (
              <button
                className="primary"
                type="button"
                disabled={busy}
                onClick={() => {
                  close();
                  ask(initial.id, review.revision, current);
                }}
              >
                Ask again
              </button>
            )}
          </>
        )}
        {review.revision > 1 &&
          voice &&
          (prior === undefined ? (
            <button
              type="button"
              className="text-btn"
              disabled={busy}
              onClick={() => void earlier()}
            >
              View earlier transcript
            </button>
          ) : (
            <div>
              <h3>Version {review.revision - 1}</h3>
              <p>{prior}</p>
              <button type="button" className="text-btn" onClick={() => show(undefined)}>
                Hide earlier transcript
              </button>
            </div>
          ))}
        {review.assessedAt && (
          <small>
            Checked {new Date(review.assessedAt).toLocaleString()} · {review.rulesVersion}
          </small>
        )}
        {review.synthesized && (
          <small>Speech was generated for this reply. Only the text is saved here.</small>
        )}
        {unsupported &&
          !submitted &&
          !changed &&
          !conflict &&
          (confirm ? (
            <div className="form-stack">
              <p>
                Remove this answer and its references? Your message stays in History. This feedback
                stays in your space.
              </p>
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => void save(true)}
              >
                Mark unsupported and hide reply
              </button>
              <button
                type="button"
                className="text-btn"
                disabled={busy}
                onClick={() => flag(false)}
              >
                Keep reply
              </button>
            </div>
          ) : (
            <button type="button" className="text-btn" disabled={busy} onClick={() => flag(true)}>
              This reply isn’t supported
            </button>
          ))}
        {issue && <p role="alert">{issue}</p>}
        <button type="button" className="secondary" onClick={close}>
          Done
        </button>
      </div>
    </Sheet>
  );
}
