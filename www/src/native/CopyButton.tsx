import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Download } from 'lucide-react';
import { format, type CopyKind } from './privateCopy';
import { nativeDevice, phone } from './runtime';

type Props = {
  source: string;
  kind: CopyKind;
  filename?: string;
  busy: boolean;
  label: ReactNode;
  primary?: boolean;
  save: (destination?: string) => Promise<void>;
};

export function CopyButton({ source, kind, filename = '', busy, label, primary, save }: Props) {
  const android = phone.platform === 'android';
  const [working, pause] = useState(false);
  const [notice, say] = useState('');
  const [picked, set] = useState<{ source: string; id: string }>();
  const chosen = picked?.source === source ? picked.id : undefined;
  const available = useCallback(async () => {
    if (!android || phone.suspended) return;
    try {
      const { id } = await nativeDevice.selectedCopy({ source, format: format(kind, filename) });
      set(id ? { source, id } : undefined);
    } catch {
      set(undefined);
    }
  }, [source, kind, filename, android]);
  useEffect(() => {
    if (!android) return;
    void available();
    window.addEventListener('herspace-resume', available);
    return () => window.removeEventListener('herspace-resume', available);
  }, [android, available]);
  async function pick() {
    pause(true);
    say('');
    try {
      const { id } = await nativeDevice.chooseCopy({ source, format: format(kind, filename) });
      set(id ? { source, id } : undefined);
      if (!id) say('Save cancelled. No data was sent to a file.');
    } catch {
      set(undefined);
      say('Couldn’t open a file for saving. Try again with this phone unlocked.');
    } finally {
      pause(false);
    }
  }
  async function write() {
    if (!android) return save();
    if (!chosen) return pick();
    pause(true);
    say('');
    try {
      const selected = await nativeDevice.selectedCopy({ source, format: format(kind, filename) });
      if (selected.id !== chosen || phone.suspended) throw new Error();
      await save(chosen);
    } catch {
      say('Choose a new file and try again.');
    } finally {
      await nativeDevice.discardCopy({ id: chosen }).catch(() => undefined);
      set(undefined);
      pause(false);
    }
  }
  return (
    <>
      <button
        className={primary ? 'primary' : 'secondary'}
        type="button"
        disabled={busy || working}
        onClick={write}
      >
        <Download size={primary ? 16 : 18} />
        {chosen && !busy ? 'Save to selected file' : label}
      </button>
      {android && !chosen && (
        <small>
          Files creates an empty file. Choose a private folder, then confirm here to fill it. A
          folder can sync to other devices.
        </small>
      )}
      {chosen && (
        <button type="button" className="text-btn" disabled={busy || working} onClick={pick}>
          Choose another file
        </button>
      )}
      {notice && <p role="status">{notice}</p>}
    </>
  );
}
