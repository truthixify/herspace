import { LoadingText } from '../components/LoadingText';
import { useRef } from 'react';
import { Mic, Pause, Square } from 'lucide-react';
import type { useVoice } from '../hooks/useVoice';
import { recordingTime } from './clip';
import { VoiceReview } from './VoiceReview';

type Voice = ReturnType<typeof useVoice>;
type Props = {
  voice: Voice;
  alert: boolean;
  preview: boolean;
  blocked: () => void;
  send?: (blob: Blob, signal: AbortSignal) => Promise<void>;
  write: () => void;
  busy: boolean;
};

export function VoicePanel({ voice, alert, preview, blocked, send, write, busy }: Props) {
  const record = useRef<HTMLButtonElement>(null);
  const { session, phase, clip } = voice;
  const hands = session !== 'off',
    paused = session === 'paused';
  const listening = phase === 'listening',
    asking = phase === 'asking',
    finishing = phase === 'finishing';
  const recording = asking || listening || finishing;
  const elapsed = recordingTime(voice.seconds * 1000) + ' / 2:00';
  const focus = () => requestAnimationFrame(() => record.current?.focus());
  function discard() {
    voice.cancel();
    focus();
  }
  return (
    <div className="voice-panel">
      {hands && !alert && (
        <div className="hands">
          <span role="status">
            {paused
              ? 'Hands-free paused'
              : recording
                ? 'Hands-free'
                : 'Hands-free · Microphone off'}
          </span>
          <div className="voice-tools">
            <button
              type="button"
              className="text-btn"
              onClick={paused ? voice.resume : voice.pause}
              disabled={finishing}
            >
              {paused ? <Mic size={16} /> : <Pause size={16} />}{' '}
              {paused ? 'Resume hands-free' : 'Pause hands-free'}
            </button>
            <button
              type="button"
              className="text-btn"
              onClick={() => {
                voice.end();
                focus();
              }}
            >
              <Square size={16} /> End hands-free
            </button>
          </div>
          {(recording || clip) && <small>Ending discards unsent audio.</small>}
        </div>
      )}
      {listening && !alert && (
        <div className="listening">
          <span role="status">Listening</span>
          <span role="timer" aria-live="off" aria-label={'Elapsed recording time ' + elapsed}>
            {elapsed}
          </span>
        </div>
      )}
      {clip && !alert ? (
        <VoiceReview
          clip={clip}
          preview={preview}
          paused={paused}
          fail={voice.fail}
          discard={discard}
          send={send ? (next) => voice.submit(next, send) : undefined}
          edit={voice.edit}
          again={hands ? voice.start : voice.record}
          write={() => {
            voice.end();
            requestAnimationFrame(write);
          }}
        />
      ) : (
        <div className="voice-controls">
          <button
            ref={record}
            type="button"
            className="primary record"
            {...(alert ? { onClick: blocked } : voice.controls)}
            data-recording={recording}
            disabled={busy || finishing || paused}
            onContextMenu={(e) => e.preventDefault()}
          >
            {recording ? <Square size={18} /> : <Mic size={20} />}
            <span aria-live="polite">
              {listening ? (
                'Stop & review'
              ) : asking ? (
                <LoadingText>Waiting for mic</LoadingText>
              ) : finishing ? (
                <LoadingText>Preparing review</LoadingText>
              ) : hands ? (
                'Record next turn'
              ) : (
                'Hold to talk or tap to record'
              )}
            </span>
          </button>
          {recording && (
            <button type="button" className="text-btn" onClick={discard}>
              Cancel
            </button>
          )}
        </div>
      )}
      {!hands && !alert && !recording && !clip && (
        <div className="start-hands">
          <button type="button" className="text-btn" disabled={busy} onClick={voice.start}>
            Start hands-free
          </button>
          <small>Review before sending.</small>
        </div>
      )}
    </div>
  );
}
