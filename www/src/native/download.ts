import { nativeDevice, phone } from './runtime';
import { saveCopy, format, type CopyKind } from './privateCopy';
export { digest } from './privateCopy';

export async function downloadBlob(
  file: Blob,
  name: string,
  kind: CopyKind,
  signal: AbortSignal,
  verifiedHash?: string,
  destination?: string,
) {
  signal.throwIfAborted();
  if (!file.size) throw new Error('This file was empty. Open it again.');
  if (phone.platform === 'android' && !destination)
    throw new Error('Choose a private file in Android first.');
  if (phone.installed) {
    const pair = phone.pairing;
    return saveCopy(
      nativeDevice,
      file,
      format(kind, name),
      signal,
      () => {
        const now = phone.pairing;
        return (
          !!pair &&
          !phone.suspended &&
          !document.hidden &&
          now?.scope === pair.scope &&
          now.deviceId === pair.deviceId &&
          now.endpoint === pair.endpoint
        );
      },
      verifiedHash,
      destination,
    );
  }
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return 'File sent to this device. Check your downloads and keep the copy somewhere private.';
}
