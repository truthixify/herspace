import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export function companionFiles(root: string) {
  function visit(prefix: string): string[] {
    return readdirSync(join(root, prefix), { withFileTypes: true }).flatMap((item) => {
      const name = prefix + item.name;
      if (item.isDirectory()) return visit(name + '/');
      if (!item.isFile()) throw new Error('Expected regular companion files.');
      return [name];
    });
  }
  const files = visit('').sort();
  if (!files.includes('index.html') || !files.some((name) => /^assets\/.+\.js$/.test(name)))
    throw new Error('Missing compiled companion.');
  return files;
}
export function webRevision(root: string) {
  const hash = createHash('sha256');
  for (const name of companionFiles(root)) {
    const digest = createHash('sha256')
      .update(readFileSync(join(root, name)))
      .digest('hex');
    hash.update(name + '\0' + digest + '\n');
  }
  return hash.digest('hex');
}
