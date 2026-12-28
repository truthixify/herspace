import PDFDocument from 'pdfkit';

export function renderPdf(
  title: string,
  render: (document: PDFKit.PDFDocument) => void,
  creationDate?: Date,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 48,
      info: {
        Title: title,
        Author: 'HerSpace',
        ...(creationDate ? { CreationDate: creationDate } : {}),
      },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('error', reject);
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    render(doc);
    doc.end();
  });
}

export async function sampleRecordPdf(kind: 'lab' | 'ultrasound') {
  const lab = kind === 'lab';
  const title = lab ? 'Blood panel' : 'Ultrasound notes';
  return renderPdf(title, (doc) => {
    doc
      .font('Helvetica-Bold')
      .fontSize(10)
      .fillColor('#3f6250')
      .text('HERSPACE   /   FICTIONAL EXAMPLE');
    doc.moveDown().font('Times-Roman').fontSize(28).fillColor('#1f1a17').text(title);
    doc
      .moveDown()
      .font('Helvetica')
      .fontSize(12)
      .text(lab ? 'Collected 2026-11-14' : 'Prenatal appointment');
    const lines = lab
      ? [
          'Hemoglobin   11.4 g/dL   Low',
          'Ferritin   11 ng/mL   Low',
          'TSH   2.1 mIU/L   Normal',
          'Vitamin D   32 ng/mL   Normal',
          'Vitamin B12   440 pg/mL   Normal',
          'Fasting glucose   89 mg/dL   Normal',
        ]
      : [
          'Gestational age   16 weeks 2 days',
          'Blood pressure   112/72 mmHg',
          'Discuss the upcoming anatomy scan and movement at the next visit.',
        ];
    for (const line of lines) doc.moveDown().text(line);
  });
}
