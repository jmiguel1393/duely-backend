import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';

import app from '../src/app.ts';
import { pool } from '../src/infrastructure/database/connection.ts';

test('loan listing paginates, searches and calculates company-scoped balances', async () => {
  const companyId = randomUUID();
  const otherCompanyId = randomUUID();
  const customerId = randomUUID();
  const secondCustomerId = randomUUID();
  const otherCustomerId = randomUUID();
  const activeLoanId = randomUUID();
  const paidLoanId = randomUUID();
  const cancelledLoanId = randomUUID();
  const emptyLoanId = randomUUID();
  const foreignLoanId = randomUUID();
  const firstInstallmentId = randomUUID();
  const secondInstallmentId = randomUUID();
  const paidInstallmentId = randomUUID();
  const cancelledInstallmentId = randomUUID();
  const client = await pool.connect();
  const originalQuery = pool.query;
  let server;

  try {
    await client.query('BEGIN');
    await client.query(`CREATE TEMP TABLE customers (
      id uuid, company_id uuid, first_names text, last_names text, business_name text, phone text
    ) ON COMMIT DROP`);
    await client.query(`CREATE TEMP TABLE loans (
      id uuid, company_id uuid, customer_id uuid, code text, status text, currency text,
      principal_amount numeric(14,2), installments_count int, payment_frequency text,
      start_date date, disbursement_date date, created_at timestamptz
    ) ON COMMIT DROP`);
    await client.query(`CREATE TEMP TABLE loan_installments (
      id uuid, company_id uuid, loan_id uuid, installment_number int, due_date date,
      principal_amount numeric(14,2), interest_amount numeric(14,2), total_amount numeric(14,2), status text
    ) ON COMMIT DROP`);
    await client.query(`CREATE TEMP TABLE payments (
      id uuid, company_id uuid, loan_id uuid, customer_id uuid, status text, payment_date timestamptz
    ) ON COMMIT DROP`);
    await client.query(`CREATE TEMP TABLE payment_allocations (
      company_id uuid, loan_id uuid, installment_id uuid, payment_id uuid,
      principal_amount numeric(14,2), interest_amount numeric(14,2)
    ) ON COMMIT DROP`);
    await client.query(`INSERT INTO customers VALUES
      ($1, $4, 'Ana', 'Perez', 'Comercial Ana', '999111222'), ($2, $4, 'Carlos', 'Gomez', NULL, '999333444'),
      ($3, $5, 'Ana', 'Perez', NULL, '999555666')`,
    [customerId, secondCustomerId, otherCustomerId, companyId, otherCompanyId]);
    await client.query(`INSERT INTO loans VALUES
      ($1, $6, $8, 'ACTIVE', 'ACTIVE', 'PEN', 180.01, 2, 'WEEKLY', '2026-01-01', '2026-01-01', '2026-01-05'),
      ($2, $6, $8, 'PAID', 'PAID', 'PEN', 80, 1, 'WEEKLY', '2026-01-01', '2026-01-01', '2026-01-04'),
      ($3, $6, $8, 'CANCELLED', 'CANCELLED', 'PEN', 80, 1, 'WEEKLY', '2026-01-01', NULL, '2026-01-03'),
      ($4, $6, $9, 'EMPTY', 'ACTIVE', 'PEN', 80, 1, 'WEEKLY', '2026-01-01', NULL, '2026-01-02'),
      ($5, $7, $10, 'FOREIGN', 'ACTIVE', 'PEN', 80, 1, 'WEEKLY', '2026-01-01', NULL, '2026-01-01')`,
    [activeLoanId, paidLoanId, cancelledLoanId, emptyLoanId, foreignLoanId,
      companyId, otherCompanyId, customerId, secondCustomerId, otherCustomerId]);
    await client.query(`INSERT INTO loan_installments VALUES
      ($1, $5, $6, 1, '2026-01-02', 90, 10, 100, 'PARTIAL'),
      ($2, $5, $6, 2, '2026-01-09', 90.01, 10, 100.01, 'PENDING'),
      ($3, $5, $7, 1, '2026-01-03', 80, 20, 100, 'PAID'),
      ($4, $5, $8, 1, '2026-01-04', 80, 20, 100, 'PENDING'),
      ($9, $5, $6, 3, '2026-01-16', 80, 20, 100, 'CANCELLED')`,
    [firstInstallmentId, secondInstallmentId, paidInstallmentId, cancelledInstallmentId,
      companyId, activeLoanId, paidLoanId, cancelledLoanId, randomUUID()]);

    async function addPayment(loanId, installmentId, status, dateOffset, principal, interest, paymentCustomerId = customerId) {
      const id = randomUUID();
      await client.query(`INSERT INTO payments VALUES
        ($1, $2, $3, $4, $5, NOW() + ($6 * INTERVAL '1 day'))`,
      [id, companyId, loanId, paymentCustomerId, status, dateOffset]);
      await client.query('INSERT INTO payment_allocations VALUES ($1, $2, $3, $4, $5, $6)',
        [companyId, loanId, installmentId, id, principal, interest]);
    }
    await addPayment(activeLoanId, firstInstallmentId, 'CONFIRMED', -1, 20, 10);
    await addPayment(activeLoanId, firstInstallmentId, 'VOIDED', -1, 40, 0);
    await addPayment(activeLoanId, firstInstallmentId, 'CONFIRMED', 1, 40, 0);
    await addPayment(activeLoanId, firstInstallmentId, 'CONFIRMED', -1, 40, 0, secondCustomerId);
    await addPayment(paidLoanId, paidInstallmentId, 'CONFIRMED', -1, 80, 20);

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
    const url = `http://127.0.0.1:${server.address().port}/api/loans`;
    const request = (query = '', token = 'company-token') => fetch(`${url}${query}`, {
      headers: token ? { Cookie: `duely_session=${token}` } : {}
    });

    assert.equal((await request('', '')).status, 401);
    for (const invalid of ['?page=0', '?limit=101', '?page=1&page=2', '?search=a&search=b', '?status=ACTIVE']) {
      assert.equal((await request(invalid)).status, 400);
    }
    const list = (await (await request()).json());
    assert.equal(list.success, true);
    assert.deepEqual(list.pagination, { page: 1, limit: 20, total: 4, totalPages: 1 });
    assert.deepEqual(list.data.map(loan => loan.id), [activeLoanId, paidLoanId, cancelledLoanId, emptyLoanId]);
    const active = list.data[0];
    assert.equal(active.firstNames, 'Ana');
    assert.equal(active.lastNames, 'Perez');
    assert.equal(active.status, 'OVERDUE');
    assert.equal(active.phone, '999111222');
    assert.equal(active.principalAmount, '180.01');
    assert.equal(active.totalDebt, '200.01');
    assert.equal(active.paidAmount, '30.00');
    assert.equal(active.outstandingAmount, '170.01');
    assert.deepEqual(active.nextInstallment, {
      id: firstInstallmentId, installmentNumber: 1, dueDate: '2026-01-02',
      amount: '100.00', outstandingAmount: '70.00'
    });
    assert.equal(list.data[1].paidAmount, '100.00');
    assert.equal(list.data[1].outstandingAmount, '0.00');
    assert.equal(list.data[1].nextInstallment, null);
    assert.equal(list.data[2].totalDebt, '0.00');
    assert.equal(list.data[2].nextInstallment, null);
    assert.equal(list.data[3].outstandingAmount, '0.00');
    assert.equal(list.data[3].nextInstallment, null);

    const search = (await (await request('?search=ANA%20perez&limit=2&page=2')).json());
    assert.deepEqual(search.pagination, { page: 2, limit: 2, total: 3, totalPages: 2 });
    assert.deepEqual(search.data.map(loan => loan.id), [cancelledLoanId]);
    const outOfRange = (await (await request('?search=ana&page=9&limit=1')).json());
    assert.deepEqual(outOfRange.data, []);
    assert.equal(outOfRange.pagination.total, 3);
    assert.equal((await (await request('?search=%25')).json()).pagination.total, 0);
    const otherCompany = (await (await request('', 'other-token')).json());
    assert.deepEqual(otherCompany.data.map(loan => loan.id), [foreignLoanId]);
    assert.equal(otherCompany.pagination.total, 1);

    await addPayment(activeLoanId, firstInstallmentId, 'CONFIRMED', -1, 70, 0);
    const updated = (await (await request('?search=ana')).json()).data.find(loan => loan.id === activeLoanId);
    assert.equal(updated.paidAmount, '100.00');
    assert.equal(updated.outstandingAmount, '100.01');
    assert.deepEqual(updated.nextInstallment, {
      id: secondInstallmentId, installmentNumber: 2, dueDate: '2026-01-09',
      amount: '100.01', outstandingAmount: '100.01'
    });
  } finally {
    if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    pool.query = originalQuery;
    await client.query('ROLLBACK');
    client.release();
    await pool.end();
  }
});