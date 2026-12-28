export const uploadBytes = 50 * 1024 * 1024;
export const downloadBytes = 64 * 1024 * 1024;
export const sectionBytes = 4 * 1024 * 1024;
export const readableLimit = 2 * 1024 * 1024;
export const pageLimit = 250;

export function safeLabel(filename: string) {
  return (
    filename.trim() === filename &&
    !filename.startsWith('.') &&
    !/[\\/:<>"\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(filename) &&
    new TextEncoder().encode(filename).length <= 255
  );
}
export function documentType(filename: string, mime = '') {
  if (!safeLabel(filename)) return;
  const type = mime.split(';')[0]!.trim().toLowerCase();
  const generic = !type || type === 'application/octet-stream';
  if (/\.pdf$/i.test(filename) && (generic || type === 'application/pdf')) return 'application/pdf';
  if (/\.txt$/i.test(filename) && (generic || type === 'text/plain')) return 'text/plain';
  if (
    /\.(?:md|markdown)$/i.test(filename) &&
    (generic || ['text/plain', 'text/markdown', 'text/x-markdown'].includes(type))
  )
    return 'text/markdown';
}
export function fileProblem(filename: string, mime: string, size: number) {
  if (!safeLabel(filename)) return 'Rename the file with a short, plain filename and try again.';
  if (!documentType(filename, mime))
    return 'Choose a searchable PDF, UTF-8 text (.txt) or Markdown (.md) file. Check the extension matches the file type.';
  if (!Number.isSafeInteger(size) || size <= 0) return 'Choose a nonempty report.';
  if (documentType(filename, mime) !== 'application/pdf' && size > readableLimit)
    return 'Choose a text or Markdown report up to 2 MiB.';
  if (size >= uploadBytes)
    return 'Choose a smaller file. The full upload, including its headers, must fit within 50 MiB.';
}
