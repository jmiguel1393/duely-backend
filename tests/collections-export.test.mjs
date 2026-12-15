import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import ExcelJS from 'exceljs';

import app from '../src/app.ts';
import { pool } from '../src/infrastructure/database/connection.ts';

test('collections export builds a company-scoped Excel file for a single due date', async () => {
  const companyId = randomUUID();
  const otherCompanyId = randomUUID();
  const client = await pool.connect();
  const originalQuery = pool.query;
  let server;

  try {
    await client.query('BEGIN');
    await client.query(`CREATE TEMP TABLE customers (
      id uuid, company_id uuid, first_names text, last_names text
    ) ON COMMIT DROP`);
    await client.query(`CREATE TEMP TABLE loans (
      id uuid, company_id uuid, customer_id uuid, status text, disbursement_date date
    ) ON COMMIT DROP`);
    await client.query(`CREATE TEMP TABLE loan_installments (
      id uuid, company_id uuid, loan_id uuid, installment_number int, due_date date,
      principal_amount numeric(14,2), interest_amount numeric(14,2), total_amount numeric(14,2), status text
    ) ON COMMIT DROP`);
    await client.query(`CREATE TEMP TABLE payments (
      id text, company_id uuid, loan_id uuid, status text, payment_date timestamptz
    ) ON COMMIT DROP`);
    await client.query(`CREATE TEMP TABLE payment_allocations (
      company_id uuid, loan_id uuid, installment_id uuid, payment_id text,
      principal_amount numeric(14,2), interest_amount numeric(14,2)
    ) ON COMMIT DROP`);

    const due = (await client.query(`SELECT ((NOW() AT TIME ZONE 'America/Lima')::date - 3)::text AS due`)).rows[0].due;

    async function addInstallment(company, first, last, loanStatus, number, dueOffset, installmentStatus = 'PENDING') {
      const customerId = randomUUID();
      const loanId = randomUUID();
      const installmentId = randomUUID();
      await client.query('INSERT INTO customers VALUES ($1, $2, $3, $4)', [customerId, company, first, last]);
      await client.query(`INSERT INTO loans VALUES ($1, $2, $3, $4, '2026-01-01')`, [loanId, company, customerId, loanStatus]);
      await client.query(
        `INSERT INTO loan_installments VALUES ($1, $2, $3, $4, $5::date + $6::int, 80, 20, 100, $7)`,
        [installmentId, company, loanId, number, due, dueOffset, installmentStatus]
      );
      return { loanId, installmentId };
    }
    async function addPayment({ loanId, installmentId }, status, dayOffset, principal, interest) {
      const id = randomUUID();
      await client.query(
        `INSERT INTO payments VALUES ($1, $2, $3, $4,
          (($5::date + $6::int)::timestamp + INTERVAL '12 hours') AT TIME ZONE 'America/Lima')`,
        [id, companyId, loanId, status, due, dayOffset]
      );
      await client.query('INSERT INTO payment_allocations VALUES ($1, $2, $3, $4, $5, $6)',
        [companyId, loanId, installmentId, id, principal, interest]);
    }

    const ana = await addInstallment(companyId, 'Ana', 'Perez', 'ACTIVE', 2, 0);
    await addPayment(ana, 'CONFIRMED', -2, 80, 20);
    const beto = await addInstallment(companyId, 'Beto', 'Gomez', 'ACTIVE', 1, 0);
    await addPayment(beto, 'CONFIRMED', 0, 80, 20);
    const carla = await addInstallment(companyId, 'Carla', 'Diaz', 'OVERDUE', 3, 0);
    await addPayment(carla, 'CONFIRMED', 1, 10, 20);
    await addPayment(carla, 'PENDING', 1, 70, 0);
    await addPayment(carla, 'VOIDED', 1, 70, 0);
    await addInstallment(companyId, 'Dario', 'Lopez', 'ACTIVE', 1, 0);
    await addInstallment(companyId, 'Elisa', 'Ruiz', 'ACTIVE', 1, 1);
    await addInstallment(companyId, 'Fabio', 'Soto', 'CANCELLED', 1, 0);
    await addInstallment(companyId, 'Hugo', 'Rojas', 'ACTIVE', 2, 0, 'CANCELLED');
    const gina = await addInstallment(companyId, 'Gina', 'Vega', 'PAID', 4, 0);
    await addPayment(gina, 'CONFIRMED', 1, 80, 20);
    await addInstallment(otherCompanyId, 'Foreign', 'Person', 'ACTIVE', 1, 0);

    const tokens = new Map([
      [createHash('sha256').update('company-token').digest('hex'), companyId],
      [createHash('sha256').update('other-token').digest('hex'), otherCompanyId]
    ]);
    pool.query = async (query, values) => {
      if (typeof query === 'string' && query.includes('FROM auth_sessions s')) {
        const sessionCompany = tokens.get(values[0]);
        return { rows: sessionCompany ? [{
          session_id: randomUUID(), id: randomUUID(), company_id: sessionCompany,
          company_name: 'Test', company_slug: 'test', full_name: 'Test',
          email: 'test@example.com', role: 'ADMIN'
        }] : [] };
      }
      return client.query(query, values);
    };
    server = app.listen(0);
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}/api/loans/collections/export`;
    const request = (query = '', token = 'company-token') => fetch(`${url}${query}`, {
      headers: token ? { Cookie: `duely_session=${token}` } : {}
    });

    assert.equal((await request(`?date=${due}`, '')).status, 401);
    for (const invalid of ['', '?date=2026-02-30', `?from=${due}`, `?to=${due}`, `?date=${due}&from=${due}&to=${due}`, `?date=${due}&date=${due}`, `?date=${due}&extra=1`]) {
      assert.equal((await request(invalid)).status, 400);
    }
    assert.equal((await request(`?date=${due}&format=csv`)).status, 400);

    const pdfResponse = await request(`?date=${due}&format=pdf`);
    assert.equal(pdfResponse.status, 200);
    assert.equal(pdfResponse.headers.get('content-type'), 'application/pdf');
    assert.equal(pdfResponse.headers.get('content-disposition'), `attachment; filename="cobranza-${due}.pdf"`);
    assert.ok(Buffer.from(await pdfResponse.arrayBuffer()).subarray(0, 5).equals(Buffer.from('%PDF-')));

    const response = await request(`?date=${due}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.equal(response.headers.get('content-disposition'), `attachment; filename="cobranza-${due}.xlsx"`);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(Buffer.from(await response.arrayBuffer()));
    const worksheet = workbook.getWorksheet('Cobranza');
    assert.ok(worksheet);
    const offsetDate = (date, days) => {
      const value = new Date(`${date}T00:00:00Z`);
      value.setUTCDate(value.getUTCDate() + days);
      return value.toISOString().slice(0, 10);
    };
    assert.deepEqual(worksheet.getRows(1, worksheet.rowCount).map(row => row.values.slice(1, 9)), [
      ['Cliente', '# Cuota', 'Monto cuota', 'Cantidad pagada', 'Estado de cuota', 'Fecha de vencimiento', 'Fecha de pago', 'Puntualidad de pago'],
      ['Carla Diaz', 3, 100, 30, 'Pendiente', due, offsetDate(due, 1), ''],
      ['Beto Gomez', 1, 100, 100, 'Pagado', due, due, ''],
      ['Dario Lopez', 1, 100, 0, 'Pendiente', due, '', ''],
      ['Ana Perez', 2, 100, 100, 'Pagado', due, offsetDate(due, -2), 'Anticipado'],
      ['Gina Vega', 4, 100, 100, 'Pagado', due, offsetDate(due, 1), ''],
      [],
      ['Total esperado', 500],
      ['Total cobrado', 330]
    ]);

    const rangeResponse = await request(`?from=${due}&to=${offsetDate(due, 1)}`);
    assert.equal(rangeResponse.status, 200);
    assert.equal(rangeResponse.headers.get('content-disposition'), `attachment; filename="cobranza-${due}-${offsetDate(due, 1)}.xlsx"`);
    const rangeWorkbook = new ExcelJS.Workbook();
    await rangeWorkbook.xlsx.load(Buffer.from(await rangeResponse.arrayBuffer()));
    assert.equal(rangeWorkbook.getWorksheet('Cobranza').rowCount, 10);
    assert.equal(rangeWorkbook.getWorksheet('Cobranza').getRow(3).getCell(6).value, due);
  } finally {
    if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    pool.query = originalQuery;
    await client.query('ROLLBACK');
    client.release();
    await pool.end();
  }
});
