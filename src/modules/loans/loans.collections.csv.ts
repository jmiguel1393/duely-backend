import type { CollectionReportRow } from './loans.collections.repository.js';

const HEADER = ['Cliente', '# Cuota', 'Monto cuota', 'Cantidad pagada', 'Estado de cuota', 'Puntualidad de pago'];

function csvText(value: string): string {
  // Evita que Excel interprete el texto como una fórmula.
  const text = /^[=+\-@\t\r]/.test(value.trimStart()) ? `'${value}` : value;
  return `"${text.replaceAll('"', '""')}"`;
}

function toCents(value: string): number {
  return Math.round(Number(value) * 100);
}

function formatCents(cents: number): string {
  return (cents / 100).toFixed(2);
}

export function buildCollectionsCsv(rows: CollectionReportRow[]): string {
  const lines = [HEADER.map(csvText).join(',')];
  let expected = 0;
  let collected = 0;

  for (const row of rows) {
    expected += toCents(row.installmentAmount);
    collected += toCents(row.paidAmount);
    lines.push([
      csvText(row.customerName),
      row.installmentNumber,
      row.installmentAmount,
      row.paidAmount,
      csvText(row.status === 'PAID' ? 'Pagado' : 'Pendiente'),
      csvText(row.punctuality === 'EARLY' ? 'Anticipado' : '')
    ].join(','));
  }

  lines.push('', `${csvText('Total esperado')},${formatCents(expected)}`, `${csvText('Total cobrado')},${formatCents(collected)}`);
  // BOM para que Excel respete los acentos y la ñ.
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}
