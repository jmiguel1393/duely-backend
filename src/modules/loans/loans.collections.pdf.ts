import PDFDocument from 'pdfkit';

import type { CollectionReportRow } from './loans.collections.repository.js';

const HEADER = ['Cliente', '# Cuota', 'Monto cuota', 'Cantidad pagada', 'Estado de cuota', 'Fecha vencimiento', 'Fecha de pago', 'Puntualidad de pago'];
const COLUMN_WIDTHS = [145, 50, 75, 85, 75, 85, 80, 110];
const MARGIN = 35;

function toCents(value: string): number {
  return Math.round(Number(value) * 100);
}

function money(cents: number): string {
  return (cents / 100).toFixed(2);
}

export function buildCollectionsPdf(rows: CollectionReportRow[], periodLabel: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const document = new PDFDocument({ size: 'A4', layout: 'landscape', margin: MARGIN });
    document.on('data', chunk => chunks.push(Buffer.from(chunk)));
    document.on('error', reject);
    document.on('end', () => resolve(Buffer.concat(chunks)));

    document.font('Helvetica-Bold').fontSize(16).text('Reporte de cobranza', MARGIN, MARGIN);
    document.font('Helvetica').fontSize(9).text(periodLabel, MARGIN, document.y + 3);
    document.moveDown(1);

    let expected = 0;
    let collected = 0;
    drawTableHeader(document);

    for (const row of rows) {
      ensurePageSpace(document);
      expected += toCents(row.installmentAmount);
      collected += toCents(row.paidAmount);
      drawRow(document, [
        row.customerName,
        String(row.installmentNumber),
        money(toCents(row.installmentAmount)),
        money(toCents(row.paidAmount)),
        row.status === 'PAID' ? 'Pagado' : 'Pendiente',
        row.dueDate,
        row.paymentDate ?? '',
        row.punctuality === 'EARLY' ? 'Anticipado' : ''
      ]);
    }

    ensurePageSpace(document, 70);
    document.moveDown(0.8);
    document.font('Helvetica-Bold').fontSize(10);
    document.text(`Total esperado: ${money(expected)}`, MARGIN);
    document.text(`Total cobrado: ${money(collected)}`, MARGIN);
    document.end();
  });
}

function drawTableHeader(document: PDFKit.PDFDocument): void {
  document.font('Helvetica-Bold').fontSize(8);
  drawRow(document, HEADER, true);
}

function drawRow(document: PDFKit.PDFDocument, values: string[], header = false): void {
  const y = document.y;
  const rowHeight = 24;
  let x = MARGIN;

  for (let index = 0; index < values.length; index += 1) {
    const width = COLUMN_WIDTHS[index];
    if (header) {
      document.rect(x, y, width, rowHeight).fillAndStroke('#e8eef7', '#b8c4d6');
      document.fillColor('#111827');
    } else {
      document.rect(x, y, width, rowHeight).stroke('#d1d5db');
    }
    document.text(values[index], x + 4, y + 7, {
      width: width - 8,
      height: rowHeight - 8,
      lineBreak: false,
      ellipsis: true,
      align: index === 1 || index === 2 || index === 3 ? 'center' : 'left'
    });
    x += width;
  }
  document.y = y + rowHeight;
  document.fillColor('#111827');
  document.font('Helvetica').fontSize(8);
}

function ensurePageSpace(document: PDFKit.PDFDocument, minimum = 30): void {
  if (document.y + minimum <= document.page.height - MARGIN) return;
  document.addPage({ size: 'A4', layout: 'landscape', margin: MARGIN });
  drawTableHeader(document);
}
