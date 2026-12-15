import ExcelJS from 'exceljs';

import type { CollectionReportRow } from './loans.collections.repository.js';

const HEADER = ['Cliente', '# Cuota', 'Monto cuota', 'Cantidad pagada', 'Estado de cuota', 'Fecha de vencimiento', 'Fecha de pago', 'Puntualidad de pago'];

function toCents(value: string): number {
  return Math.round(Number(value) * 100);
}

export async function buildCollectionsExcel(rows: CollectionReportRow[]): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet('Cobranza');

  worksheet.columns = [
    { width: 28 },
    { width: 12 },
    { width: 18 },
    { width: 18 },
    { width: 18 },
    { width: 16 },
    { width: 16 },
    { width: 22 }
  ];
  worksheet.addRow(HEADER);

  let expected = 0;
  let collected = 0;

  for (const row of rows) {
    const installmentAmount = toCents(row.installmentAmount) / 100;
    const paidAmount = toCents(row.paidAmount) / 100;
    expected += toCents(row.installmentAmount);
    collected += toCents(row.paidAmount);
    const excelRow = worksheet.addRow([
      row.customerName,
      row.installmentNumber,
      installmentAmount,
      paidAmount,
      row.status === 'PAID' ? 'Pagado' : 'Pendiente',
      row.dueDate,
      row.paymentDate ?? '',
      row.punctuality === 'EARLY' ? 'Anticipado' : ''
    ]);
    excelRow.getCell(3).numFmt = '0.00';
    excelRow.getCell(4).numFmt = '0.00';
  }

  worksheet.addRow([]);
  const expectedRow = worksheet.addRow(['Total esperado', expected / 100]);
  const collectedRow = worksheet.addRow(['Total cobrado', collected / 100]);
  expectedRow.getCell(2).numFmt = '0.00';
  collectedRow.getCell(2).numFmt = '0.00';

  worksheet.getRow(1).font = { bold: true };
  expectedRow.font = { bold: true };
  collectedRow.font = { bold: true };

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}
