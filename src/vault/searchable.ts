import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { extractText, getDocumentProxy, getResolvedPDFJS } from 'unpdf';
import { pageLimit, readableLimit } from './documents.js';

export class RecordFormatError extends Error {}
const invalid = 'This PDF could not be read. Try an unlocked, searchable PDF.';
const limits = 'Choose a shorter report with at most 250 pages and 2 MiB of readable text.';
type Parsed = { pages: string[]; parser: string };

async function pagesOf(source: Uint8Array): Promise<Parsed> {
  const pdf = await getDocumentProxy(source, {
    useWorkerFetch: false,
    disableFontFace: true,
    stopAtErrors: true,
    useSystemFonts: false,
    isOffscreenCanvasSupported: false,
    verbosity: 0,
  });
  try {
    if (pdf.numPages > pageLimit) throw new RecordFormatError(limits);
    const pages: string[] = [];
    let size = 0;
    for (let page = 1; page <= pdf.numPages; page++) {
      const { text } = await extractText(pdf, { pages: [page] });
      const content = text[0] ?? '';
      size += Buffer.byteLength(content) + 1;
      if (size > readableLimit) throw new RecordFormatError(limits);
      pages.push(content);
    }
    return { pages, parser: 'unpdf · PDF.js ' + (await getResolvedPDFJS()).version };
  } finally {
    await pdf.loadingTask.destroy();
  }
}

// The release bundle is the worker entry too. This path never opens a listener or a personal database.
if (!isMainThread && workerData?.privateReport instanceof Uint8Array) {
  void pagesOf(workerData.privateReport).then(
    (value) => parentPort!.postMessage(value),
    (error: unknown) =>
      parentPort!.postMessage({
        error: error instanceof RecordFormatError ? error.message : invalid,
      }),
  );
}
let reading = false;
async function readIsolated(input: Uint8Array<ArrayBuffer>) {
  if (reading)
    throw new RecordFormatError('Another report is still opening. Try again in a moment.');
  reading = true;
  let worker: Worker | undefined;
  try {
    worker = new Worker(new URL(import.meta.url), {
      workerData: { privateReport: input },
      transferList: [input.buffer],
      env: {},
      execArgv: [],
      stdout: true,
      stderr: true,
      resourceLimits: { maxOldGenerationSizeMb: 160, maxYoungGenerationSizeMb: 24, stackSizeMb: 4 },
    });
    worker.stdout.resume();
    worker.stderr.resume();
    const active = worker;
    return await new Promise<Parsed>((resolve, reject) => {
      const fail = () => reject(new RecordFormatError(invalid));
      const timeout = setTimeout(() => reject(new RecordFormatError(limits)), 20000);
      active.once('message', (data: Parsed | { error: string }) => {
        clearTimeout(timeout);
        if ('error' in data) reject(new RecordFormatError(data.error));
        else resolve(data);
      });
      active.once('error', fail);
      active.once('exit', () => {
        clearTimeout(timeout);
        fail();
      });
    });
  } finally {
    await worker?.terminate();
    reading = false;
  }
}
export async function readDocument(mime: string, bytes: Uint8Array) {
  let parsed: Parsed;
  const head = Buffer.from(bytes.subarray(0, 16)).toString('latin1');
  if (mime === 'application/pdf') {
    if (
      !/^%PDF-(?:1\.[0-7]|2\.0)(?:\s|$)/.test(head) ||
      !/(?:^|\s)%%EOF\s*$/.test(Buffer.from(bytes.slice(-1024)).toString('latin1'))
    )
      throw new RecordFormatError('Choose a valid PDF document.');
    try {
      const input = new Uint8Array(bytes);
      parsed = globalThis.__HERSPACE_DEV__ ? await pagesOf(input) : await readIsolated(input);
    } catch (error) {
      if (error instanceof RecordFormatError) throw error;
      throw new RecordFormatError(invalid);
    }
  } else {
    if (bytes.length > readableLimit) throw new RecordFormatError(limits);
    try {
      const plain = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (/^\s*(?:%PDF-|<!DOCTYPE\s+html|<html[\s>]|<\?xml|<svg[\s>]|{\\rtf)/i.test(plain))
        throw new Error();
      parsed = { pages: [plain], parser: 'UTF-8 · Node ' + process.versions.node };
    } catch {
      throw new RecordFormatError('Choose a UTF-8 text document.');
    }
  }
  const pageStarts: number[] = [];
  let length = 0;
  const text = parsed.pages
    .map((value) => {
      // Preserve blank pages and source offsets. Render as literal text, including Markdown.
      const page = value.replace(/\r\n?/g, '\n');
      pageStarts.push(length);
      length += page.length + 1;
      return page;
    })
    .join('\n');
  if (
    !/[\p{L}\p{N}]/u.test(text) ||
    /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ufffd]/.test(text)
  )
    throw new RecordFormatError(
      'No readable text found. Choose a text-based document. If this is a scan, request a searchable copy.',
    );
  return { text, pageStarts, parser: parsed.parser };
}
