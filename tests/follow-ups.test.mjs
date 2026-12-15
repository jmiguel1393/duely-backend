import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';

import app from '../src/app.ts';
import { pool } from '../src/infrastructure/database/connection.ts';

function dateOffset(date, days) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

test('installment follow-ups create payment commitments that can be listed by date', async () => {
  const companyId = randomUUID();
  const otherCompanyId = randomUUID();
  const userId = randomUUID();
  const loanId = randomUUID();
  const customerId = randomUUID();
  const installmentId = randomUUID();
  const otherInstallmentId = randomUUID();
  const client = await pool.connect();
  const originalQuery = pool.query;
  const originalConnect = pool.connect;
  let server;

  try {
    await client.query('BEGIN');
    await client.query(`CREATE TEMP TABLE users (
      company_id uuid, id uuid, full_name text
    ) ON COMMIT DROP`);
    await client.query(`CREATE TEMP TABLE customers (
      id uuid, company_id uuid, first_names text, last_names text, business_name text, phone text
    ) ON COMMIT DROP`);
    await client.query(`CREATE TEMP TABLE loans (
      id uuid, company_id uuid, customer_id uuid, code text, status text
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
    await client.query(`CREATE TEMP TABLE installment_follow_ups (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id uuid, loan_id uuid,
      installment_id uuid, created_by_user_id uuid, contact_result text,
      commitment_date date, notes text, created_at timestamptz DEFAULT clock_timestamp()
    ) ON COMMIT DROP`);
    await client.query(`INSERT INTO users VALUES ($1, $2, 'Administrador')`, [companyId, userId]);
    await client.query(`INSERT INTO customers VALUES
      ($1, $2, 'Ana', 'Perez', NULL, '999'), ($3, $4, 'Otra', 'Persona', NULL, '111')`,
      [customerId, companyId, randomUUID(), otherCompanyId]);
    await client.query(`INSERT INTO loans VALUES ($1, $2, $3, 'PRE-1', 'OVERDUE')`, [loanId, companyId, customerId]);
    const due = (await client.query(`SELECT (NOW() AT TIME ZONE 'America/Lima')::date::text AS date`)).rows[0].date;
    await client.query(`INSERT INTO loan_installments VALUES
      ($1, $3, $4, 1, $5::date, 80, 20, 100, 'PENDING'),
      ($2, $3, $4, 2, $6::date, 80, 20, 100, 'PENDING')`,
      [installmentId, otherInstallmentId, companyId, loanId, dateOffset(due, -2), dateOffset(due, -1)]);

    const tokenHash = createHash('sha256').update('follow-up-token').digest('hex');
    pool.query = async (query, values) => {
      if (typeof query === 'string' && query.includes('FROM auth_sessions s')) {
        return { rows: values[0] === tokenHash ? [{
          session_id: randomUUID(), id: userId, company_id: companyId,
          company_name: 'Test', company_slug: 'test', full_name: 'Administrador',
          email: 'admin@example.com', role: 'ADMIN'
        }] : [] };
      }
      return client.query(query, values);
    };
    pool.connect = async () => ({
      query: async (query, values) => {
        if (query === 'BEGIN') return client.query('SAVEPOINT follow_up_request');
        if (query === 'COMMIT') return client.query('RELEASE SAVEPOINT follow_up_request');
        if (query === 'ROLLBACK') {
          await client.query('ROLLBACK TO SAVEPOINT follow_up_request');
          return client.query('RELEASE SAVEPOINT follow_up_request');
        }
        return client.query(query, values);
      },
      release: () => {}
    });

    server = app.listen(0);
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}/api/loans`;
    const headers = { 'Content-Type': 'application/json', Cookie: 'duely_session=follow-up-token' };
    const followUpUrl = `${base}/${loanId}/installments/${installmentId}/follow-ups`;

    assert.equal((await fetch(followUpUrl, { method: 'POST', headers, body: JSON.stringify({
      contactResult: 'PAYMENT_PROMISE'
    }) })).status, 400);
    assert.equal((await fetch(followUpUrl, { method: 'POST', headers, body: JSON.stringify({
      contactResult: 'NO_ANSWER', commitmentDate: due
    }) })).status, 400);

    const promiseDate = dateOffset(due, 1);
    const created = await fetch(followUpUrl, {
      method: 'POST', headers,
      body: JSON.stringify({ contactResult: 'PAYMENT_PROMISE', commitmentDate: promiseDate, notes: 'Paga mañana' })
    });
    assert.equal(created.status, 201);
    assert.equal((await created.json()).data.commitmentDate, promiseDate);

    const listed = await fetch(`${base}/payment-commitments?date=${promiseDate}`, { headers });
    assert.equal(listed.status, 200);
    const listedBody = await listed.json();
    assert.equal(listedBody.data.length, 1);
    assert.equal(listedBody.data[0].loanId, loanId);
    assert.equal(listedBody.data[0].installmentNumber, 1);
    assert.equal(listedBody.data[0].outstandingAmount, '100.00');
    assert.equal(listedBody.data[0].createdByName, 'Administrador');

    const noAnswer = await fetch(followUpUrl, {
      method: 'POST', headers,
      body: JSON.stringify({ contactResult: 'NO_ANSWER', notes: 'No respondió' })
    });
    assert.equal(noAnswer.status, 201);
    const superseded = (await (await fetch(`${base}/payment-commitments?date=${promiseDate}`, { headers })).json()).data;
    assert.deepEqual(superseded, []);

    const invalidDate = await fetch(`${base}/payment-commitments?date=2026-02-30`, { headers });
    assert.equal(invalidDate.status, 400);
  } finally {
    if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    pool.query = originalQuery;
    pool.connect = originalConnect;
    await client.query('ROLLBACK');
    client.release();
    await pool.end();
  }
});
