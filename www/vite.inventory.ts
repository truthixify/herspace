import type { Plugin } from 'vite';
import { mkdirSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';

const root = resolve(import.meta.dirname, '..');
export function inventory(surface: string): Plugin {
  return {
    name: 'herspace-inventory',
    apply: 'build',
    writeBundle(_, bundle) {
      const directory = resolve(root, 'dist/release/inventory');
      const chunks = Object.values(bundle)
        .filter((chunk) => chunk.type === 'chunk')
        .map((chunk) => ({
          file: chunk.fileName,
          sha256: createHash('sha256').update(chunk.code).digest('hex'),
          modules: Object.entries(chunk.modules)
            .filter(([, value]) => value.renderedLength > 0)
            .map(([id]) => relative(root, id))
            .filter((id) => /^(www\/)?src\//.test(id))
            .sort(),
        }));
      mkdirSync(directory, { recursive: true });
      writeFileSync(
        resolve(directory, surface + '.json'),
        JSON.stringify({ surface, chunks }, null, 2) + '\n',
      );
    },
  };
}
