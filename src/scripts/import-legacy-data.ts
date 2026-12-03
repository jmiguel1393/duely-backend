import 'dotenv/config';

import { readFile, writeFile } from 'node:fs/promises';
import type { PoolClient } from 'pg';

import { pool } from '../infrastructure/database/connection.js';
import { generateLoanSchedule } from '../modules/loans/loans.schedule.js';
import { addDays, formatDate, parseDate } from '../modules/loans/loans.utils.js';
import type { PaymentFrequency } from '../modules/loans/loans.types.js';

// Sin valor por defecto para evitar importar en la empresa equivocada.
const COMPANY_ID = process.env.LEGACY_IMPORT_COMPANY_ID?.trim().toLowerCase() ?? '';
const MISSING_PHONE = '900000000';
const IMPORT_REFERENCE = 'LEGACY-OPENING-BALANCE';

interface CustomerExport {
  uuid: string;
  name: string;
  lastname: string;
  phone?: string | null;
  alias?: string | null;
  loans?: Array<{ loan?: CustomerLoanExport }>;
}

interface CustomerLoanExport {
  uuid: string;
  folio: string;
  amount: number;
  rate: number;
  totalPaid: number;
  totalToPay: number;
  amountLeft: number;
  startDate: string;
  endDate: string;
  disbursementDate: string;
}

interface LoanExport {
  id: string;
  folio: string;
  status: string;
  lifecycleStatus?: string | null;
  paymentFrequency: string;
  totalPayable: number;
  outstandingBalance: number;
  installmentAmount: number;
  term: number;
  paymentsMade: number;
  disbursementDate: string;
  customer: { id: string };
}

interface ImportSource {
  customers: CustomerExport[];
  loans: LoanExport[];
  loanById: Map<string, CustomerLoanExport>;
  customerById: Map<string, CustomerExport>;
}

interface PreparedLoan {
  source: LoanExport;
  legacy: CustomerLoanExport;
  customer: CustomerExport;
  schedule: ReturnType<typeof generateLoanSchedule>;
  paymentCount: number;
  openingAmount: number;
  openingPaymentId: string | null;
  openingPaymentDate: string | null;
  status: 'ACTIVE' | 'OVERDUE' | 'PAID';
}

interface SkippedLoan {
  id: string;
  code: string;
  customerName: string;
  principalAmount: number;
  outstandingBalance: number;
  sourceStatus: string;
  paymentsMade: number;
  reasons: string[];
}

const FREQUENCIES: Record<string, PaymentFrequency> = {
  DAILY: 'DAILY',
  WEEKLY: 'WEEKLY',
  BIWEEKLY: 'BIWEEKLY',
  FORTNIGHTLY: 'FORTNIGHTLY'
};

const SKIP_REASON_MESSAGES: Record<string, string> = {
  MULTIPLE_CURRENT_LOANS_FOR_CUSTOMER: 'El cliente tiene más de un préstamo vigente en los datos de origen.',
  UNSUPPORTED_PAYMENT_FREQUENCY: 'La frecuencia de pago no está soportada por el importador.',
  INVALID_PAYMENTS_MADE: 'El número de pagos realizados es inválido o supera el plazo del préstamo.',
  OPENING_AMOUNT_DOES_NOT_MATCH_BALANCE: 'El monto pagado calculado no coincide con el saldo pendiente exportado.',
  SCHEDULE_GENERATION_FAILED: 'No se pudo generar el cronograma con los datos del préstamo.',
  TOTAL_PAYABLE_MISMATCH: 'El total del cronograma generado no coincide con el total por cobrar exportado.',
  SCHEDULE_END_DATE_MISMATCH: 'La fecha final del cronograma generado no coincide con la fecha final exportada.',
  INSTALLMENT_AMOUNT_MISMATCH: 'El monto de las cuotas generadas no coincide con el monto de cuota exportado.',
  OPENING_PAYMENT_DATE_IN_FUTURE: 'La fecha estimada del abono inicial es posterior a la fecha de migración.'
};

function parseArgs(): boolean {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== '--apply' && arg !== '--dry-run')) {
    throw new Error('Uso: npm run data:import-legacy -- [--dry-run|--apply]');
  }
  if (args.includes('--apply') && args.includes('--dry-run')) {
    throw new Error('Usa --apply o --dry-run, no ambos.');
  }
  return args.includes('--apply');
}

function getLimaDate(value: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;

  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Lima',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date(value));
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function cents(value: number): number {
  return Math.round((value + Number.EPSILON) * 100);
}

async function loadSource(): Promise<ImportSource> {
  const [customerFile, loanFiles] = await Promise.all([
    readFile(new URL('../../customer-data.json', import.meta.url), 'utf8'),
    Promise.all([
      'loans-data.json',
      'loans-data-1.json',
      'loans-data-2.json'
    ].map(file => readFile(new URL(`../../${file}`, import.meta.url), 'utf8')))
  ]);

  const customerDocument = JSON.parse(customerFile) as {
    data: { content: CustomerExport[]; totalElements: number; last: boolean };
  };
  const loanDocuments = loanFiles.map(file => JSON.parse(file) as {
    data: {
      content: LoanExport[];
      totalElements: number;
      number: number;
      last: boolean;
    };
  });
  const customers = customerDocument.data.content;
  // Una página vacía fuera de rango no aporta registros.
  const loanPages = loanDocuments.filter(document => document.data.content.length > 0);
  const loans = loanPages.flatMap(document => document.data.content);

  if (customers.length !== customerDocument.data.totalElements || !customerDocument.data.last) {
    throw new Error('customer-data.json no contiene una exportación completa.');
  }
  if (!loanPages.length || !loanPages.at(-1)?.data.last) {
    throw new Error('La última página de préstamos está incompleta.');
  }
  if (loanPages.some((document, index) => document.data.number !== index)) {
    throw new Error('Las páginas de préstamos están incompletas o fuera de orden.');
  }
  if (loanPages.some(document => document.data.totalElements !== loans.length)) {
    throw new Error(`Las páginas de préstamos no coinciden con el total exportado (${loans.length} registros leídos).`);
  }

  const customerById = new Map(customers.map(customer => [customer.uuid, customer]));
  const loanById = new Map<string, CustomerLoanExport>();

  for (const customer of customers) {
    for (const entry of customer.loans ?? []) {
      const loan = entry.loan;
      if (!loan) continue;
      if (loanById.has(loan.uuid)) {
        throw new Error(`El préstamo de origen ${loan.uuid} está duplicado en customer-data.json.`);
      }
      loanById.set(loan.uuid, loan);
    }
  }

  const loanIds = new Set(loans.map(loan => loan.id));
  if (loanIds.size !== loans.length || loanById.size !== loans.length) {
    throw new Error('Las exportaciones tienen préstamos duplicados o UUID que no coinciden.');
  }

  for (const loan of loans) {
    if (!loanById.has(loan.id) || !customerById.has(loan.customer.id)) {
      throw new Error(`No se pudo vincular el préstamo de origen ${loan.id} con su cliente.`);
    }
    if (loanById.get(loan.id)?.folio.trim().toUpperCase() !== loan.folio.trim().toUpperCase()) {
      throw new Error(`El folio del préstamo ${loan.id} difiere entre exportaciones.`);
    }
  }

  if (loanById.size !== loans.length) {
    throw new Error('Hay préstamos vinculados desde clientes que no están en las páginas de préstamos.');
  }

  return { customers, loans, loanById, customerById };
}

function prepareLoans(source: ImportSource, today: string): {
  imported: PreparedLoan[];
  skipped: SkippedLoan[];
} {
  const reasonsByLoan = new Map<string, Set<string>>();
  const addReason = (loanId: string, reason: string): void => {
    const reasons = reasonsByLoan.get(loanId) ?? new Set<string>();
    reasons.add(reason);
    reasonsByLoan.set(loanId, reasons);
  };
  const candidates = new Map<string, Omit<PreparedLoan, 'status'>>();
  const loanCountsByCustomer = new Map<string, number>();

  for (const loan of source.loans) {
    loanCountsByCustomer.set(
      loan.customer.id,
      (loanCountsByCustomer.get(loan.customer.id) ?? 0) + 1
    );
  }

  for (const loan of source.loans) {
    const legacy = source.loanById.get(loan.id);
    const customer = source.customerById.get(loan.customer.id);
    if (!legacy || !customer) continue;

    if ((loanCountsByCustomer.get(loan.customer.id) ?? 0) > 1) {
      addReason(loan.id, 'MULTIPLE_CURRENT_LOANS_FOR_CUSTOMER');
      continue;
    }

    const frequency = FREQUENCIES[loan.paymentFrequency];
    if (!frequency) {
      addReason(loan.id, 'UNSUPPORTED_PAYMENT_FREQUENCY');
      continue;
    }

    const paymentCount = Number(loan.paymentsMade);
    if (!Number.isInteger(paymentCount) || paymentCount < 0 || paymentCount > loan.term) {
      addReason(loan.id, 'INVALID_PAYMENTS_MADE');
      continue;
    }

    const openingAmount = Math.round(paymentCount * Number(loan.installmentAmount) * 100) / 100;
    const paidFromBalance = Math.round((Number(loan.totalPayable) - Number(loan.outstandingBalance)) * 100) / 100;
    if (cents(openingAmount) !== cents(paidFromBalance)) {
      addReason(loan.id, 'OPENING_AMOUNT_DOES_NOT_MATCH_BALANCE');
      continue;
    }

    const sourceStartDate = getLimaDate(legacy.startDate);
    const scheduleStartDate = frequency === 'WEEKLY'
      ? formatDate(addDays(parseDate(sourceStartDate), 7))
      : frequency === 'BIWEEKLY'
        ? formatDate(addDays(parseDate(sourceStartDate), 1))
        : sourceStartDate;

    let schedule: ReturnType<typeof generateLoanSchedule>;
    try {
      schedule = generateLoanSchedule({
        principalAmount: Number(legacy.amount),
        installmentsCount: Number(loan.term),
        paymentFrequency: frequency,
        interestType: 'PERCENTAGE',
        interestMode: 'TOTAL_LOAN',
        interestValue: Number(legacy.rate),
        startDate: scheduleStartDate
      });
    } catch {
      addReason(loan.id, 'SCHEDULE_GENERATION_FAILED');
      continue;
    }

    if (cents(schedule.totalAmount) !== cents(Number(loan.totalPayable))) {
      addReason(loan.id, 'TOTAL_PAYABLE_MISMATCH');
      continue;
    }

    if (schedule.installments.at(-1)?.dueDate !== getLimaDate(legacy.endDate)) {
      addReason(loan.id, 'SCHEDULE_END_DATE_MISMATCH');
      continue;
    }

    if (schedule.installments.some(installment =>
      cents(installment.totalAmount) !== cents(Number(loan.installmentAmount))
    )) {
      addReason(loan.id, 'INSTALLMENT_AMOUNT_MISMATCH');
      continue;
    }

    const expectedPaymentId = `OPENING${loan.id.replaceAll('-', '').toUpperCase()}`;
    const lastPaidDate = paymentCount > 0
      ? schedule.installments[paymentCount - 1]?.dueDate ?? null
      : null;

    if (lastPaidDate && lastPaidDate > today) {
      addReason(loan.id, 'OPENING_PAYMENT_DATE_IN_FUTURE');
      continue;
    }

    candidates.set(loan.id, {
      source: loan,
      legacy,
      customer,
      schedule,
      paymentCount,
      openingAmount,
      openingPaymentId: paymentCount > 0 ? expectedPaymentId : null,
      openingPaymentDate: lastPaidDate
    });
  }

  const imported: PreparedLoan[] = [];
  for (const [loanId, candidate] of candidates) {
    const remaining = candidate.schedule.installments.slice(candidate.paymentCount);
    const status = remaining.length === 0
      ? 'PAID'
      : remaining.some(installment => installment.dueDate < today)
        ? 'OVERDUE'
        : 'ACTIVE';
    imported.push({ ...candidate, status });
  }

  const skipped = source.loans.flatMap(loan => {
    const reasons = [...(reasonsByLoan.get(loan.id) ?? [])].map(
      reason => SKIP_REASON_MESSAGES[reason] ?? `Motivo sin traducción: ${reason}`
    );
    const customer = source.customerById.get(loan.customer.id);
    const legacy = source.loanById.get(loan.id);
    return reasons.length
      ? [{
        id: loan.id,
        code: loan.folio.trim().toUpperCase(),
        customerName: customer
          ? `${customer.name} ${customer.lastname}`.trim()
          : 'Cliente no encontrado',
        principalAmount: Number(legacy?.amount ?? 0),
        outstandingBalance: Number(loan.outstandingBalance),
        sourceStatus: loan.status,
        paymentsMade: Number(loan.paymentsMade),
        reasons
      }]
      : [];
  });

  return { imported, skipped };
}

function csvCell(value: string | number): string {
  let text = String(value);
  if (/^[\s]*[=+@\-\t\r]/.test(text)) {
    text = `'${text}`;
  }
  return `"${text.replaceAll('"', '""')}"`;
}

async function writeSkippedCsv(skipped: SkippedLoan[]): Promise<string> {
  const fileName = `legacy-import-skipped-${COMPANY_ID.slice(0, 8)}.csv`;
  const header = [
    'loan_id', 'loan_code', 'customer_name', 'principal_amount',
    'outstanding_balance', 'source_status', 'payments_made', 'reasons'
  ];
  const rows = skipped.map(loan => [
    loan.id,
    loan.code,
    loan.customerName,
    loan.principalAmount.toFixed(2),
    loan.outstandingBalance.toFixed(2),
    loan.sourceStatus,
    loan.paymentsMade,
    loan.reasons.join('; ')
  ].map(csvCell).join(','));

  await writeFile(
    new URL(`../../${fileName}`, import.meta.url),
    `\uFEFF${[header.map(csvCell).join(','), ...rows].join('\r\n')}\r\n`,
    'utf8'
  );
  return fileName;
}

async function verifyPaymentSchema(client: PoolClient): Promise<void> {
  const result = await client.query<{
    table_name: string;
    column_name: string;
    data_type: string;
  }>(
    `SELECT table_name, column_name, data_type
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND (table_name, column_name) IN (
         ('payments', 'id'), ('payments', 'approved_at'),
         ('payments', 'approved_by_user_id'), ('payment_allocations', 'payment_id')
       )`
  );
  const columns = new Map<string, string>(result.rows.map(row => [`${row.table_name}.${row.column_name}`, row.data_type]));
  const paymentIdType = columns.get('payments.id');
  const allocationIdType = columns.get('payment_allocations.payment_id');
  if (!paymentIdType || !allocationIdType || !['text', 'character varying'].includes(paymentIdType) || paymentIdType !== allocationIdType) {
    throw new Error('La migración db:migrate-payment-approval debe ejecutarse antes de importar abonos.');
  }
  if (!columns.has('payments.approved_at') || !columns.has('payments.approved_by_user_id')) {
    throw new Error('La migración db:migrate-payment-approval debe ejecutarse antes de importar abonos.');
  }
}

async function validateDatabase(
  client: PoolClient,
  source: ImportSource,
  prepared: PreparedLoan[],
  apply: boolean
): Promise<string | null> {
  const company = await client.query(
    'SELECT id FROM companies WHERE id = $1',
    [COMPANY_ID]
  );
  if (!company.rowCount) {
    throw new Error(`No existe la compañía ${COMPANY_ID}.`);
  }

  await verifyPaymentSchema(client);

  const customerIds = source.customers.map(customer => customer.uuid);
  const customerCodes = source.customers.map(customer => customer.uuid.toUpperCase());
  const existingCustomers = await client.query(
    `SELECT id, company_id, code
     FROM customers
     WHERE id = ANY($1::uuid[])
        OR (company_id = $2 AND UPPER(code) = ANY($3::text[]))`,
    [customerIds, COMPANY_ID, customerCodes]
  );

  const loanIds = prepared.map(loan => loan.source.id);
  const loanCodes = prepared.map(loan => loan.source.folio.trim().toUpperCase());
  const existingLoans = await client.query(
    `SELECT id, company_id, code
     FROM loans
     WHERE id = ANY($1::uuid[])
        OR (company_id = $2 AND UPPER(code) = ANY($3::text[]))`,
    [loanIds, COMPANY_ID, loanCodes]
  );

  const paymentIds = prepared.flatMap(loan => loan.openingPaymentId ? [loan.openingPaymentId] : []);
  const existingPayments = paymentIds.length
    ? await client.query('SELECT id FROM payments WHERE id = ANY($1::text[])', [paymentIds])
    : { rowCount: 0, rows: [] };

  if (existingCustomers.rowCount || existingLoans.rowCount || existingPayments.rowCount) {
    throw new Error(
      'Se encontraron IDs o códigos de origen ya existentes. No se modificó la base; revisa si la migración ya se ejecutó parcialmente.'
    );
  }

  if (!apply) return null;

  const email = process.env.LEGACY_IMPORT_ADMIN_EMAIL?.trim().toLowerCase();
  if (!email) {
    throw new Error('Define LEGACY_IMPORT_ADMIN_EMAIL con el correo de un ADMIN activo de la compañía.');
  }
  const admin = await client.query(
    `SELECT id FROM users
     WHERE company_id = $1 AND LOWER(email) = $2 AND role = 'ADMIN' AND status = 'ACTIVE'`,
    [COMPANY_ID, email]
  );
  if (!admin.rowCount) {
    throw new Error('LEGACY_IMPORT_ADMIN_EMAIL no corresponde a un ADMIN activo de la compañía.');
  }

  return admin.rows[0].id as string;
}

async function applyImport(
  client: PoolClient,
  source: ImportSource,
  prepared: PreparedLoan[],
  userId: string
): Promise<void> {
  console.log(`Importando ${source.customers.length} clientes...`);
  for (const customer of source.customers) {
    const phone = customer.phone?.trim() || MISSING_PHONE;
    await client.query(
      `INSERT INTO customers (
         id, company_id, code, first_names, last_names, business_name, phone, address, status
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, 'ACTIVE')`,
      [
        customer.uuid,
        COMPANY_ID,
        customer.uuid.toUpperCase(),
        customer.name.trim().toUpperCase(),
        customer.lastname.trim().toUpperCase(),
        customer.alias?.trim() || null,
        phone
      ]
    );
  }
  console.log(`Clientes listos: ${source.customers.length}.`);

  console.log(`Importando ${prepared.length} préstamos y sus cronogramas...`);
  for (const [index, loan] of prepared.entries()) {
    const { source: sourceLoan, legacy, schedule, paymentCount, openingAmount } = loan;
    const code = sourceLoan.folio.trim().toUpperCase();
    const disbursementDate = getLimaDate(sourceLoan.disbursementDate);
    const startDate = getLimaDate(legacy.startDate);

    await client.query(
      `INSERT INTO loans (
         id, company_id, customer_id, code, principal_amount, currency, installments_count,
         payment_frequency, interest_type, interest_value, interest_mode, start_date,
         disbursement_date, observations, status
       ) VALUES ($1, $2, $3, $4, $5, 'PEN', $6, $7, 'PERCENTAGE', $8, 'TOTAL_LOAN', $9, $10, $11, $12)`,
      [
        sourceLoan.id,
        COMPANY_ID,
        sourceLoan.customer.id,
        code,
        schedule.principalAmount,
        schedule.installmentsCount,
        sourceLoan.paymentFrequency,
        legacy.rate,
        startDate,
        disbursementDate,
        'Migrado desde la exportación legacy.',
        loan.status
      ]
    );

    const installmentIds: string[] = [];
    for (const installment of schedule.installments) {
      const isPaid = installment.installmentNumber <= paymentCount;
      const insertedInstallment = await client.query<{ id: string }>(
        `INSERT INTO loan_installments (
           company_id, loan_id, installment_number, due_date,
           principal_amount, interest_amount, total_amount, paid_amount, status
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING id`,
        [
          COMPANY_ID,
          sourceLoan.id,
          installment.installmentNumber,
          installment.dueDate,
          installment.principalAmount,
          installment.interestAmount,
          installment.totalAmount,
          isPaid ? installment.totalAmount : 0,
          isPaid ? 'PAID' : 'PENDING'
        ]
      );
      installmentIds.push(insertedInstallment.rows[0].id);
    }

    if (paymentCount > 0 && loan.openingPaymentId && loan.openingPaymentDate) {
      const paymentDate = `${loan.openingPaymentDate}T12:00:00-05:00`;
      await client.query(
        `INSERT INTO payments (
           id, company_id, loan_id, customer_id, amount, payment_method, reference,
           observations, received_by_user_id, payment_date, status, approved_at, approved_by_user_id
         ) VALUES ($1, $2, $3, $4, $5, 'OTHER', $6, $7, $8, $9, 'CONFIRMED', $9, $8::uuid)`,
        [
          loan.openingPaymentId,
          COMPANY_ID,
          sourceLoan.id,
          sourceLoan.customer.id,
          openingAmount,
          IMPORT_REFERENCE,
          `Abono inicial migrado. Importe agregado de ${paymentCount} cuotas; fecha asignada según el vencimiento de la última cuota cubierta.`,
          userId,
          paymentDate
        ]
      );

      for (const [index, installment] of schedule.installments.slice(0, paymentCount).entries()) {
        await client.query(
          `INSERT INTO payment_allocations (
             company_id, payment_id, loan_id, installment_id, principal_amount, interest_amount
           ) VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            COMPANY_ID,
            loan.openingPaymentId,
            sourceLoan.id,
            installmentIds[index],
            installment.principalAmount,
            installment.interestAmount
          ]
        );
      }
    }

    if ((index + 1) % 25 === 0 || index + 1 === prepared.length) {
      console.log(`Préstamos procesados: ${index + 1}/${prepared.length}.`);
    }
  }
}

function buildReport(source: ImportSource, prepared: PreparedLoan[], skipped: SkippedLoan[], today: string) {
  const phonePlaceholders = source.customers.filter(customer => !customer.phone?.trim()).length;
  return {
    mode: 'dry-run',
    companyId: COMPANY_ID,
    asOf: today,
    customersToImport: source.customers.length,
    customersWithPhonePlaceholder: phonePlaceholders,
    assignmentsToCreate: 0,
    loansToImport: prepared.length,
    installmentsToCreate: prepared.reduce((count, loan) => count + loan.schedule.installments.length, 0),
    openingPaymentsToCreate: prepared.filter(loan => loan.paymentCount > 0).length,
    skippedLoans: skipped,
    assumptions: [
      'El código de cliente será el UUID de origen; los UUID de origen se conservarán como IDs internos.',
      `Los teléfonos vacíos se reemplazarán por ${MISSING_PHONE}.`,
      'Las fechas de inicio semanal se desplazan siete días; las quincenales se desplazan un día para alinear el primer vencimiento con las reglas probadas.',
      'Cada abono inicial es una transacción confirmada agregada; sus asignaciones cubren las cuotas más antiguas indicadas por paymentsMade.',
      'La fecha del abono inicial se estima al mediodía de Lima del último vencimiento cubierto; no es una fecha de pago histórica exacta.',
      'No se crean asignaciones de clientes a usuarios.'
    ]
  };
}

async function main(): Promise<void> {
  const apply = parseArgs();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(COMPANY_ID)) {
    throw new Error('Define LEGACY_IMPORT_COMPANY_ID con el UUID de la compañía destino.');
  }
  console.log('Leyendo y validando archivos de origen...');
  const source = await loadSource();
  console.log(`Archivos listos: ${source.customers.length} clientes y ${source.loans.length} préstamos.`);
  console.log('Conectando a la base de datos...');
  const client = await pool.connect();

  try {
    await client.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');
    if (apply) {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('duely-legacy-json-import'))");
    }

    const todayResult = await client.query(
      `SELECT (statement_timestamp() AT TIME ZONE 'America/Lima')::date::text AS today`
    );
    const today = todayResult.rows[0].today as string;
    const preparedResult = prepareLoans(source, today);
    const skippedCsv = await writeSkippedCsv(preparedResult.skipped);
    console.log('Validando compañía, esquema e IDs existentes...');
    const userId = await validateDatabase(client, source, preparedResult.imported, apply);
    console.log(`Validación terminada: ${preparedResult.imported.length} préstamos listos; ${preparedResult.skipped.length} excluidos.`);

    if (apply && userId) {
      console.log('Validaciones correctas; iniciando inserción transaccional...');
      await applyImport(client, source, preparedResult.imported, userId);
      console.log('Inserciones terminadas; confirmando transacción...');
      await client.query('COMMIT');
      console.log(JSON.stringify({
        mode: 'applied',
        companyId: COMPANY_ID,
        customersCreated: source.customers.length,
        loansCreated: preparedResult.imported.length,
        installmentsCreated: preparedResult.imported.reduce((count, loan) => count + loan.schedule.installments.length, 0),
        openingPaymentsCreated: preparedResult.imported.filter(loan => loan.paymentCount > 0).length,
        skippedCsv,
        skippedLoans: preparedResult.skipped
      }, null, 2));
      return;
    }

    await client.query('ROLLBACK');
    console.log(JSON.stringify({
      ...buildReport(source, preparedResult.imported, preparedResult.skipped, today),
      skippedCsv
    }, null, 2));
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

main()
  .catch(error => {
    console.error('Legacy data import failed:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });