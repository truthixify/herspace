import { LoadingText } from '../components/LoadingText';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { recordingTime, type Clip } from './clip';
import { trimRecording } from './edit';

export function VoiceReview({
  clip,
  discard,
  send,
  preview,
  edit,
  again,
  write,
  paused,
  fail,
}: {
  clip: Clip;
  paused: boolean;
  fail: (previous: Clip, reason: string) => void;
  discard: () => void;
  send?: (clip: Clip) => Promise<void>;
  preview: boolean;
  edit: (previous: Clip, next: Clip) => void;
  again: () => void;
  write: () => void;
}) {
  const audio = useRef<HTMLAudioElement>(null);
  const status = useRef<HTMLDivElement>(null);
  const task = useRef<AbortController | null>(null);
  const [working, busy] = useState(false);
  const [editing, change] = useState(false);
  const [issue, report] = useState('');
  const { file } = clip;
  const seconds = Math.ceil(clip.ms / 100) / 10;
  const [from, setFrom] = useState('0'),
    [until, setUntil] = useState(String(seconds));
  const format =
    file.type === 'audio/mp4' ? 'M4A / MP4' : file.type === 'audio/webm' ? 'WebM' : 'WAV';
  useEffect(() => {
    const url = URL.createObjectURL(file);
    const node = audio.current!;
    node.src = url;
    node.disableRemotePlayback = true;
    status.current?.focus();
    setFrom('0');
    setUntil(String(seconds));
    return () => {
      task.current?.abort();
      node.pause();
      node.removeAttribute('src');
      node.load();
      URL.revokeObjectURL(url);
    };
  }, [file, seconds]);

  useEffect(() => {
    if (paused) audio.current?.pause();
  }, [paused]);
  async function trim(event: FormEvent) {
    event.preventDefault();
    if (working || paused) return;
    if (Number(from) >= Number(until)) {
      report('Choose a start before the end of the recording.');
      return;
    }
    audio.current?.pause();
    const controller = (task.current = new AbortController());
    busy(true);
    report('');
    try {
      const revised = await trimRecording(clip, Number(from), Number(until), controller.signal);
      if (controller.signal.aborted) return;
      edit(clip, revised);
      change(false);
    } catch {
      if (!controller.signal.aborted)
        fail(clip, 'Editing failed. The recording was discarded. Record again or type instead.');
    } finally {
      if (!controller.signal.aborted) busy(false);
    }
  }

  return (
    <div className="voice-review">
      <div ref={status} tabIndex={-1} role="status">
        <strong>Review recording · Unsent</strong>
      </div>
      <p>
        {clip.limit ? 'Time limit reached. ' : clip.edited ? 'Trimmed. ' : ''}
        {recordingTime(clip.ms)} · {format} · Microphone off
      </p>
      <audio
        aria-label="Your unsent recording"
        controls
        controlsList="nodownload noplaybackrate noremoteplayback"
        onError={() =>
          fail(
            clip,
            'The recording could not play and was discarded. Record again or type your message.',
          )
        }
        ref={audio}
      />
      {paused && <p>Resume hands-free to edit, record again or send.</p>}
      {issue && <p role="alert">{issue}</p>}
      {editing ? (
        <form className="clip-editor" onSubmit={trim}>
          <p>
            Choose the part to keep, up to {seconds} seconds. Trimming replaces this recording here.
          </p>
          <div className="voice-controls">
            <label>
              Start (seconds)
              <input
                type="number"
                inputMode="decimal"
                required
                min="0"
                step="0.1"
                max={seconds}
                value={from}
                onChange={(e) => setFrom(e.target.value)}
              />
            </label>
            <label>
              End (seconds)
              <input
                type="number"
                inputMode="decimal"
                min="0.1"
                step="0.1"
                required
                max={seconds}
                value={until}
                onChange={(e) => setUntil(e.target.value)}
              />
            </label>
          </div>
          <div className="voice-controls">
            <button
              className="secondary"
              type="button"
              onClick={() => {
                change(false);
                report('');
              }}
              disabled={working}
            >
              Cancel edit
            </button>
            <button className="primary" type="submit" disabled={working || paused}>
              {working ? <LoadingText>Trimming</LoadingText> : 'Keep section'}
            </button>
          </div>
        </form>
      ) : (
        <>
          <p>
            {!send
              ? 'Microphone check · Stays on this phone. Nothing was transcribed or sent.'
              : __HERSPACE_DEV__ && preview
                ? 'This test uses a fixed transcript and silent reply. The sample does not assess your words.'
                : 'Sending shares this audio with Deepgram for transcription.'}
          </p>
          <div className="voice-tools">
            <button
              type="button"
              className="text-btn"
              disabled={working || paused}
              onClick={() => {
                audio.current?.pause();
                report('');
                change(true);
              }}
            >
              Edit recording
            </button>
            <button type="button" className="text-btn" disabled={working || paused} onClick={again}>
              Record again
            </button>
            <button type="button" className="text-btn" disabled={working} onClick={write}>
              Discard and type
            </button>
          </div>
        </>
      )}
      <div className="voice-controls">
        <button type="button" className="secondary" onClick={discard}>
          Discard
        </button>
        {send && !editing && (
          <button
            type="button"
            className="primary"
            disabled={working || paused}
            onClick={() => {
              audio.current?.pause();
              busy(true);
              void send(clip).finally(() => busy(false));
            }}
          >
            Send recording
          </button>
        )}
      </div>
    </div>
  );
}
