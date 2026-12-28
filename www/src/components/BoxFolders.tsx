import { useState } from 'react';
import { FolderCheck, FileText } from 'lucide-react';
import { shortDate } from '../api';
import type { browseBox } from '../../../src/vault/import';
export type BoxListing = Awaited<ReturnType<typeof browseBox>>;
export type BoxEntry = BoxListing['entries'][number];
type Folder = 'records' | 'briefs';
type Props = {
  view: BoxListing;
  busy: boolean;
  save: (
    change:
      | { action: 'create'; folders: Folder[] }
      | { action: 'use'; root: string; records: string | null; briefs: string | null },
  ) => void;
  importFile: (entry: BoxEntry) => void;
};
const importLabel = (file: BoxEntry) =>
  file.status === 'saved'
    ? 'Open saved copy'
    : file.status === 'changed'
      ? 'Import new version'
      : 'Import this file';
export function BoxFolders({ view, busy, save, importFile }: Props) {
  const [records, useRecords] = useState(!!view.selected?.records);
  const [briefs, useBriefs] = useState(!!view.selected?.briefs);
  const [edit, choose] = useState(!view.selected);
  const [limit, more] = useState(20);
  const active: Folder[] = [];
  if (records) active.push('records');
  if (briefs) active.push('briefs');
  const { folders, selected } = view;
  const missing = active.filter((key) => !folders[key]);
  const create = !!missing.length;
  return (
    <section className="flow box-source" aria-label="Folders and files">
      <div className="section-head">
        <h3>HerSpace in Box</h3>
        {!edit && (
          <button className="text-btn" disabled={busy} onClick={() => choose(true)}>
            Change folders
          </button>
        )}
      </div>
      <p>
        Account {view.account}
        {folders.root ? ' · HerSpace folder ' + folders.root : ''}
      </p>
      {view.changed && (
        <p role="alert">A selected folder changed. Choose again before using these files.</p>
      )}
      {edit ? (
        <fieldset className="flow" disabled={busy}>
          <legend>Choose what HerSpace can use</legend>
          <label className="recent-check">
            <input
              type="checkbox"
              checked={records}
              onChange={(e) => useRecords(e.target.checked)}
            />
            <span>
              Records
              <small>
                {folders.records ? 'Folder ' + folders.records : 'Create under HerSpace'} · Select
                reports or save a copy here.
              </small>
            </span>
          </label>
          <label className="recent-check">
            <input type="checkbox" checked={briefs} onChange={(e) => useBriefs(e.target.checked)} />
            <span>
              VisitBriefs
              <small>
                {folders.briefs ? 'Folder ' + folders.briefs : 'Create under HerSpace'} · For the
                pairs you approve.
              </small>
            </span>
          </label>
          {create && (
            <p>
              Box will create {folders.root ? '' : 'HerSpace and '}
              {missing
                .map((role) => (role === 'records' ? 'Records' : 'VisitBriefs'))
                .join(' and ')}
              . Check the new folder numbers before using them.
            </p>
          )}
          <button
            className="secondary"
            disabled={!active.length}
            onClick={() => {
              if (create) save({ action: 'create', folders: missing });
              else if (folders.root)
                save({
                  action: 'use',
                  root: folders.root,
                  records: records ? folders.records : null,
                  briefs: briefs ? folders.briefs : null,
                });
            }}
          >
            <FolderCheck size={18} />
            {create ? 'Create in Box' : 'Use selected folders'}
          </button>
          {selected && (
            <button className="text-btn" onClick={() => choose(false)}>
              Keep current folders
            </button>
          )}
        </fieldset>
      ) : (
        selected && (
          <>
            {selected.records && <p>Records · Folder {selected.records}</p>}
            {selected.briefs && (
              <p>
                VisitBriefs · Folder {selected.briefs} · {view.briefCount} private{' '}
                {view.briefCount === 1 ? 'file' : 'files'}
              </p>
            )}
            {!!view.unavailable && (
              <p role="status">
                {view.unavailable} unavailable. Only private files with a verifiable owner and
                version can be opened.
              </p>
            )}
            {!!view.invalidated && (
              <p role="status">
                A source changed or became unavailable. Earlier results won’t be used in new briefs.
              </p>
            )}
            {selected.records && (
              <>
                <h3>Select a report</h3>
                <p className="muted">
                  Choose a searchable PDF up to 64 MiB and 250 pages, or UTF-8 text or Markdown up
                  to 2 MiB. Only the file you select will be downloaded. If interrupted, select the
                  same version again within an hour to resume.
                </p>
                {!view.entries.length && <p>No private reports found here.</p>}
                {view.entries.slice(0, limit).map((f) => (
                  <article key={f.file} className="box-file flow">
                    <strong>{f.name}</strong>
                    <small>
                      {shortDate(f.modified, true)} · Version {f.version} ·{' '}
                      {f.bytes.toLocaleString()} bytes
                    </small>
                    {f.status === 'changed' && <p>A new version needs review.</p>}
                    {f.selection ? (
                      <button
                        disabled={busy}
                        className="secondary"
                        onClick={() => importFile(f)}
                        aria-label={importLabel(f) + ' · ' + f.name + ' version ' + f.version}
                      >
                        <FileText size={17} />
                        {importLabel(f)}
                      </button>
                    ) : (
                      <p>Unsupported file or size. Choose another copy.</p>
                    )}
                  </article>
                ))}
                {view.entries.length > limit && (
                  <button className="text-btn" onClick={() => more((n) => n + 20)}>
                    More files
                  </button>
                )}
              </>
            )}
          </>
        )
      )}
    </section>
  );
}
