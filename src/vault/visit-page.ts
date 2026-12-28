import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { HTTPError } from '../server/http.js';
import { renderPdf } from './pdf.js';

const heading = 'Visit brief';
const note = 'Personal notes for discussion. Check results against the original reports.';
export type Section = { heading: string; lines: string[] };
let bodyFont: Buffer | undefined;
function forMarkdown(value: string) {
  return value.replace(/[\\`*_{}\[\]<>~|]/g, '\\$&').replace(/&(?=#?\w+;)/g, '\\&');
}
export async function visitPage(
  range: { from: string; to: string },
  sections: Section[],
  date: Date,
) {
  const span = range.from + ' to ' + range.to;
  const markdown = [
    '# ' + heading,
    span,
    ...sections.map(
      (section) =>
        '## ' +
        section.heading +
        '\n' +
        section.lines.map((line) => '- ' + forMarkdown(line)).join('\n'),
    ),
    note,
  ].join('\n\n');
  const pdf = await renderPdf(
    heading,
    (doc) => {
      doc.on('pageAdded', () => {
        throw new HTTPError(
          422,
          'These items need more than one page. Choose fewer entries or shorten a question.',
        );
      });
      const width = doc.page.width - 96;
      const title = '#201c19',
        sage = '#335b48';
      const large = (size: number) => doc.font('Times-Roman').fontSize(size).fillColor(sage);
      bodyFont ??= readFileSync(resolve('fonts/Inter-Regular.ttf'));
      doc.registerFont('Inter', bodyFont);
      doc.font('Inter');
      const font: unknown = Reflect.get(Reflect.get(doc, '_font'), 'font');
      if (
        !font ||
        typeof font !== 'object' ||
        !('hasGlyphForCodePoint' in font) ||
        typeof font.hasGlyphForCodePoint !== 'function'
      )
        throw new HTTPError(503, 'The print typeface is unavailable. Try again later.');
      const supported = font.hasGlyphForCodePoint.bind(font);
      doc.rect(0, 0, doc.page.width, 112).fill('#f7f3ee');
      doc
        .fontSize(11)
        .fillColor(sage)
        .text('HERSPACE     /     PERSONAL CARE', 48, 29, { characterSpacing: 1 });
      large(31).fillColor(title).text(heading, 48, 56);
      doc
        .font('Inter')
        .fontSize(12)
        .fillColor('#534a45')
        .text(span, 245, 69, { width: width - 197, align: 'right' });
      const total = sections.reduce((n, section) => n + section.lines.length, 0);
      let y = 130,
        printed = 0;
      const options = { width: width - 15, lineGap: 2 };
      for (const section of sections) {
        const top = y;
        y += 26;
        doc.font('Inter').fontSize(12);
        for (const [n, line] of section.lines.entries()) {
          const label = section.heading + ' · item ' + (n + 1);
          for (const character of line) {
            if (!supported(character.codePointAt(0)) || /[\p{Cc}\p{Cf}]/u.test(character))
              throw new HTTPError(
                422,
                label +
                  ' contains a character that cannot be printed reliably. Edit it or leave out this item.',
              );
          }
          const height = doc.heightOfString(line, options);
          if (y + height > 735)
            throw new HTTPError(
              422,
              label +
                ' would run past one page. ' +
                (total - printed) +
                ' ' +
                (total - printed === 1 ? 'item needs' : 'items need') +
                ' more room. Choose fewer entries or shorten a question. Nothing was saved.',
            );
          if (n === 0) large(18).text(section.heading, 48, top);
          doc.circle(52, y + 8, 1.8).fill(sage);
          doc.font('Inter').fontSize(12).fillColor(title).text(line, 63, y, options);
          y += height + 5;
          printed++;
        }
        y += 8;
      }
      doc
        .moveTo(48, 752)
        .lineTo(48 + width, 752)
        .lineWidth(0.7)
        .strokeColor('#d9d0c5')
        .stroke();
      doc.font('Inter').fontSize(11).fillColor('#534a45').text(note, 48, 765, { width });
    },
    date,
  );
  return { pdf, markdown };
}

// Only pages typeset above enter the renderer. Uploaded documents never reach this process.
export function renderPreview(pdf: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const unavailable = () =>
      reject(
        new HTTPError(
          503,
          'The PDF preview cannot be displayed right now. Keep your choices and try again.',
        ),
      );
    const renderer = execFile(
      'pdftoppm',
      ['-singlefile', '-png', '-scale-to', '1684', '-'],
      {
        encoding: 'buffer',
        timeout: 10000,
        maxBuffer: 3 * 1024 * 1024,
        env: { PATH: '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin', LANG: 'C' },
      },
      (error, png) => {
        if (
          error ||
          png.length < 32 ||
          png.readUInt32BE(0) !== 0x89504e47 ||
          png.readUInt32BE(20) !== 1684
        )
          return unavailable();
        resolve(png.toString('base64'));
      },
    );
    renderer.stdin?.on('error', unavailable);
    renderer.stdin?.end(pdf);
  });
}
