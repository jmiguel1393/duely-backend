import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';

import app from '../src/app.ts';
import { pool } from '../src/infrastructure/database/connection.ts';

test('only an admin can edit a pending payment and its allocation is recalculated', async () => {
  const companyId = randomUUID();
  const otherCompanyId = randomUUID();
  const adminId = randomUUID();
  const userId = randomUUID();
  const customerId = randomUUID();
  const loanId = randomUUID();
  const installmentId = randomUUID();
  const paymentId = 'PAYEDIT1';
  const client = await pool.connect();
  const originalQuery = pool.query;
  const originalConnect = pool.connect;
  let server;

  try {
    await client.query('BEGIN');
    for (const table of ['customers', 'loans', 'loan_installments', 'payments', 'payment_allocations']) {
      await client.query(`CREATE TEMP TABLE ${table} (LIKE public.${table} INCLUDING DEFAULTS INCLUDING CONSTRAINTS) ON COMMIT DROP`);
    }
    await client.query('CREATE TEMP TABLE users (company_id uuid, id uuid, full_name text) ON COMMIT DROP');
    await client.query('INSERT INTO users VALUES ($1, $2, $4), ($1, $3, $5)',
      [companyId, adminId, userId, 'Admin', 'User']);
    await client.query(`INSERT INTO customers (id, company_id, code, first_names, last_names, phone, status)
      VALUES ($1, $2, 'C-1', 'Ana', 'Perez', '999', 'ACTIVE')`, [customerId, companyId]);
    await client.query(`INSERT INTO loans (id, company_id, customer_id, code, status, principal_amount,
      installments_count, payment_frequency, interest_type, interest_value, interest_mode,
      start_date, disbursement_date) VALUES ($1, $2, $3, 'L-1', 'ACTIVE', 80, 1,
      'WEEKLY', 'FIXED_AMOUNT', 20, 'TOTAL_LOAN', CURRENT_DATE - 1, CURRENT_DATE - 1)`,
      [loanId, companyId, customerId]);
    await client.query(`INSERT INTO loan_installments (id, company_id, loan_id, installment_number,
      due_date, principal_amount, interest_amount, total_amount, paid_amount, status)
      VALUES ($1, $2, $3, 1, CURRENT_DATE, 80, 20, 100, 0, 'PENDING')`,
      [installmentId, companyId, loanId]);
    await client.query(`INSERT INTO payments (id, company_id, loan_id, customer_id, amount,
      payment_method, received_by_user_id, payment_date, status, reference, observations)
      VALUES ($1, $2, $3, $4, 30, 'CASH', $5, NOW(), 'PENDING', NULL, NULL)`,
      [paymentId, companyId, loanId, customerId, adminId]);
    await client.query(`INSERT INTO payment_allocations (company_id, payment_id, loan_id,
      installment_id, principal_amount, interest_amount) VALUES ($1, $2, $3, $4, 10, 20)`,
      [companyId, paymentId, loanId, installmentId]);

    const adminHash = createHash('sha256').update('admin-token').digest('hex');
    const userHash = createHash('sha256').update('user-token').digest('hex');
    pool.query = async (query, values) => {
      if (typeof query === 'string' && query.includes('FROM auth_sessions s')) {
        const valid = values[0] === adminHash || values[0] === userHash;
        return { rows: valid ? [{
          session_id: randomUUID(), id: values[0] === adminHash ? adminId : userId,
          company_id: companyId, company_name: 'Test', company_slug: 'test',
          full_name: 'Test', email: 'test@example.com', role: values[0] === adminHash ? 'ADMIN' : 'USER'
        }] : [] };
      }
      return client.query(query, values);
    };
    pool.connect = async () => ({
      query: async (query, values) => {
        if (query === 'BEGIN') return client.query('SAVEPOINT payment_edit');
        if (query === 'COMMIT') return client.query('RELEASE SAVEPOINT payment_edit');
        if (query === 'ROLLBACK') {
          await client.query('ROLLBACK TO SAVEPOINT payment_edit');
          return client.query('RELEASE SAVEPOINT payment_edit');
        }
        return client.query(query, values);
      },
      release: () => {}
    });

    server = app.listen(0);
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}/api/loans/payments/${paymentId}`;
    const patch = (body, token = 'admin-token') => fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...(token ? { Cookie: `duely_session=${token}` } : {}) },
      body: JSON.stringify(body)
    });

    assert.equal((await patch({ amount: 40 }, '')).status, 401);
    assert.equal((await patch({ amount: 40 }, 'user-token')).status, 403);
    assert.equal((await patch({})).status, 400);
    assert.equal((await patch({ amount: 101 })).status, 409);
    assert.equal((await patch({ paymentId: 'OTHER' })).status, 200);

    const renamedUrl = `http://127.0.0.1:${server.address().port}/api/loans/payments/OTHER`;
    const patchRenamed = (body, token = 'admin-token') => fetch(renamedUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...(token ? { Cookie: `duely_session=${token}` } : {}) },
      body: JSON.stringify(body)
    });

    const response = await patchRenamed({ amount: 45, paymentMethod: 'YAPE', reference: 'EDIT-1', observations: 'Corregido' });
    assert.equal(response.status, 200);
    const body = (await response.json()).data;
    assert.equal(body.amount, '45.00');
    assert.equal(body.principalAmount, '25.00');
    assert.equal(body.interestAmount, '20.00');
    assert.equal(body.paymentMethod, 'YAPE');
    assert.equal(body.status, 'PENDING');
    assert.equal(body.allocationStatus, 'PROVISIONAL');

    await client.query("UPDATE payments SET status = 'CONFIRMED' WHERE id = $1", ['OTHER']);
    assert.equal((await patchRenamed({ amount: 25 })).status, 409);
    assert.equal((await patchRenamed({ amount: 25 }, 'admin-token')).status, 409);
  } finally {
    if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    pool.query = originalQuery;
    pool.connect = originalConnect;
    await client.query('ROLLBACK');
    client.release();
    await pool.end();
  }
});
