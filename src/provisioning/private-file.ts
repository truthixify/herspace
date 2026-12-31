import { fstatSync, openSync, closeSync, constants, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export function readPrivateFile(path: string) {
  if (!isAbsolute(path)) throw new Error('Use an absolute review path.');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    if (
      !s.isFile() ||
      (s.mode & 0o077) !== 0 ||
      (s.uid !== 0 && s.uid !== process.getuid?.()) ||
      s.size > 1_048_576 ||
      s.nlink !== 1
    )
      throw new Error('Use a private review file.');
    const data = readFileSync(fd);
    if (data.length !== s.size) throw new Error('The review changed during inspection.');
    return data;
  } finally {
    closeSync(fd);
  }
}
