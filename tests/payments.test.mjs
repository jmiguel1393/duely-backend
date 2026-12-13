import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import app from '../src/app.ts';
import { pool } from '../src/infrastructure/database/connection.ts';

test('payment approval migration preserves existing payments and defaults new payments to pending', async () => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('CREATE TEMP TABLE users (company_id uuid, id uuid, UNIQUE (company_id, id)) ON COMMIT DROP');
    await client.query('CREATE TEMP TABLE payments (LIKE public.payments INCLUDING DEFAULTS INCLUDING CONSTRAINTS) ON COMMIT DROP');
    const companyId = randomUUID();
    const userId = randomUUID();
    await client.query('INSERT INTO users VALUES ($1, $2)', [companyId, userId]);
    await client.query(`INSERT INTO payments (company_id, loan_id, customer_id, amount, payment_method, received_by_user_id, status)
      VALUES ($1, $2, $3, 10, 'CASH', $4, 'CONFIRMED')`, [companyId, randomUUID(), randomUUID(), userId]);
    const migration = await readFile(new URL('../src/infrastructure/database/payment-approval.sql', import.meta.url), 'utf8');
    await client.query(migration);
    await client.query(migration);
    await client.query(`INSERT INTO payments (company_id, loan_id, customer_id, amount, payment_method, received_by_user_id)
      VALUES ($1, $2, $3, 20, 'CASH', $4)`, [companyId, randomUUID(), randomUUID(), userId]);
    const result = await client.query('SELECT status, approved_at, approved_by_user_id FROM payments ORDER BY amount');
    assert.deepEqual(result.rows, [
      { status: 'CONFIRMED', approved_at: null, approved_by_user_id: null },
      { status: 'PENDING', approved_at: null, approved_by_user_id: null }
    ]);
    await client.query('ROLLBACK');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
});

test('installment payments are atomic, idempotent and company-scoped', async () => {
  const companyId = randomUUID();
  const otherCompanyId = randomUUID();
  const userId = randomUUID();
  const nonAdminId = randomUUID();
  const customerId = randomUUID();
  const loanId = randomUUID();
  const installmentId = randomUUID();
  const futureInstallmentId = randomUUID();
  const unpaidLoanId = randomUUID();
  const unpaidInstallmentId = randomUUID();
  const foreignLoanId = randomUUID();
  const foreignInstallmentId = randomUUID();
  const client = await pool.connect();
  const originalQuery = pool.query;
  const originalConnect = pool.connect;
  let failAllocation = false;
  let failApproval = false;
  let server;

  try {
    await client.query('BEGIN');
    for (const table of ['customers', 'loans', 'loan_installments', 'payments', 'payment_allocations']) {
      await client.query(`CREATE TEMP TABLE ${table} (LIKE public.${table} INCLUDING DEFAULTS INCLUDING CONSTRAINTS) ON COMMIT DROP`);
    }
    for (const table of ['customers', 'loans', 'loan_installments', 'payments', 'payment_allocations']) {
      await client.query(`ALTER TABLE ${table} ADD PRIMARY KEY (id)`);
    }
    await client.query('CREATE TEMP TABLE users (company_id uuid, id uuid, full_name text, UNIQUE (company_id, id)) ON COMMIT DROP');
    await client.query("INSERT INTO users VALUES ($1, $2, 'Admin'), ($1, $3, 'User')", [companyId, userId, nonAdminId]);
    await client.query(await readFile(new URL('../src/infrastructure/database/payment-approval.sql', import.meta.url), 'utf8'));
    await client.query(`INSERT INTO customers (id, company_id, code, first_names, last_names, phone)
      VALUES ($1, $2, 'CUSTOMER', 'Ana', 'Perez', '123')`, [customerId, companyId]);
    await client.query(`INSERT INTO loans (id, company_id, customer_id, code, principal_amount,
      installments_count, payment_frequency, interest_type, interest_value, interest_mode, start_date, disbursement_date, status)
      VALUES ($1, $4, $5, 'LOAN', 160, 2, 'WEEKLY', 'FIXED_AMOUNT', 40, 'TOTAL_LOAN', CURRENT_DATE - 2, CURRENT_DATE - 2, 'ACTIVE'),
      ($2, $4, $5, 'UNDISBURSED', 80, 1, 'WEEKLY', 'FIXED_AMOUNT', 20, 'TOTAL_LOAN', CURRENT_DATE, NULL, 'ACTIVE'),
      ($3, $6, $5, 'FOREIGN', 80, 1, 'WEEKLY', 'FIXED_AMOUNT', 20, 'TOTAL_LOAN', CURRENT_DATE, CURRENT_DATE, 'ACTIVE')`,
    [loanId, unpaidLoanId, foreignLoanId, companyId, customerId, otherCompanyId]);
    await client.query(`INSERT INTO loan_installments (id, company_id, loan_id, installment_number,
      due_date, principal_amount, interest_amount, total_amount, paid_amount, status)
      SELECT id, company, loan, number, (NOW() AT TIME ZONE 'America/Lima')::date + day_offset,
        80, 20, 100, 0, 'PENDING'
      FROM (VALUES ($1::uuid, $5::uuid, $7::uuid, 1, -1), ($2::uuid, $5::uuid, $7::uuid, 2, 7),
        ($3::uuid, $5::uuid, $8::uuid, 1, 0), ($4::uuid, $6::uuid, $9::uuid, 1, 0))
        rows(id, company, loan, number, day_offset)`,
    [installmentId, futureInstallmentId, unpaidInstallmentId, foreignInstallmentId,
      companyId, otherCompanyId, loanId, unpaidLoanId, foreignLoanId]);

    const tokenHash = createHash('sha256').update('payment-token').digest('hex');
    const userTokenHash = createHash('sha256').update('user-token').digest('hex');
    const foreignTokenHash = createHash('sha256').update('foreign-token').digest('hex');
    pool.query = async (query, values) => {
      if (typeof query === 'string' && query.includes('FROM auth_sessions s')) {
        const valid = [tokenHash, userTokenHash, foreignTokenHash].includes(values[0]);
        return { rows: valid ? [{
          session_id: randomUUID(), id: values[0] === userTokenHash ? nonAdminId : userId,
          company_id: values[0] === foreignTokenHash ? otherCompanyId : companyId,
          company_name: 'Test', company_slug: 'test', full_name: 'Test',
          email: 'test@example.com', role: values[0] === userTokenHash ? 'USER' : 'ADMIN'
        }] : [] };
      }
      return client.query(query, values);
    };
    pool.connect = async () => ({
      query: async (query, values) => {
        if (query === 'BEGIN') return client.query('SAVEPOINT payment_request');
        if (query === 'COMMIT') return client.query('RELEASE SAVEPOINT payment_request');
        if (query === 'ROLLBACK') {
          await client.query('ROLLBACK TO SAVEPOINT payment_request');
          return client.query('RELEASE SAVEPOINT payment_request');
        }
        if (failAllocation && query.includes('INSERT INTO payment_allocations')) throw new Error('Simulated allocation failure');
        if (failApproval && query.includes('UPDATE loan_installments SET')) throw new Error('Simulated approval failure');
        return client.query(query, values);
      },
      release: () => {}
    });
    server = app.listen(0);
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}/api`;
    const request = (loan, installment, body, auth = true) => fetch(`${url}/loans/${loan}/installments/${installment}/payments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(auth ? { Cookie: 'duely_session=payment-token' } : {}) },
      body: JSON.stringify(body)
    });
    const approve = (paymentId, token = 'payment-token') => fetch(`${url}/loans/payments/${paymentId}/approve`, {
      method: 'POST', headers: token ? { Cookie: `duely_session=${token}` } : {}
    });
    const reject = (paymentId, reason, token = 'payment-token') => fetch(`${url}/loans/payments/${paymentId}/reject`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: `duely_session=${token}` },
      body: JSON.stringify({ reason })
    });
    const settle = (loan, token = 'payment-token', body = { paymentMethod: 'CASH', reference: 'LIQ-1' }) => fetch(`${url}/loans/${loan}/settle`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Cookie: `duely_session=${token}` } : {}) },
      body: JSON.stringify(body)
    });
    const first = { paymentId: 'PAY123', amount: 30, paymentMethod: 'CASH' };
    assert.equal((await request(loanId, installmentId, first, false)).status, 401);
    assert.equal((await request('invalid', installmentId, first)).status, 400);
    assert.equal((await request(foreignLoanId, foreignInstallmentId, first)).status, 404);
    assert.equal((await request(loanId, randomUUID(), first)).status, 404);
    const undisbursed = await request(unpaidLoanId, unpaidInstallmentId, first);
    assert.equal(undisbursed.status, 409);
    assert.deepEqual(await undisbursed.json(), {
      success: false, message: 'El préstamo debe estar activo y desembolsado para registrar pagos.'
    });
    await client.query('UPDATE loans SET disbursement_date = CURRENT_DATE - 1 WHERE id = $1', [unpaidLoanId]);
    assert.equal((await settle(unpaidLoanId, '')).status, 401);
    assert.equal((await settle(unpaidLoanId, 'user-token')).status, 403);
    assert.equal((await settle(foreignLoanId)).status, 404);
    assert.equal((await settle(unpaidLoanId, 'payment-token', { paymentMethod: 'INVALID' })).status, 400);
    const settledResponse = await settle(unpaidLoanId);
    assert.equal(settledResponse.status, 200);
    const settledBody = (await settledResponse.json()).data;
    assert.equal(settledBody.status, 'PAID');
    assert.equal(settledBody.amount, '100.00');
    assert.equal(settledBody.payments.length, 1);
    assert.equal(settledBody.payments[0].status, 'CONFIRMED');
    assert.equal((await client.query('SELECT status FROM loans WHERE id = $1', [unpaidLoanId])).rows[0].status, 'PAID');
    assert.equal((await client.query('SELECT status, paid_amount::text AS paid FROM loan_installments WHERE id = $1', [unpaidInstallmentId])).rows[0].status, 'PAID');
    assert.equal((await settle(unpaidLoanId)).status, 409);
    for (const invalid of [{ amount: 0 }, { amount: 1.001 }, { amount: 101 },
      { paymentMethod: 'INVALID' }, { paymentId: 'AB12' }, { paymentId: 'PAY-123' },
      { paymentDate: '2026-01-01' }]) {
      assert.equal((await request(loanId, installmentId, { ...first, ...invalid })).status,
        invalid.amount === 101 ? 409 : 400);
    }
    const overpayment = await request(loanId, installmentId, { ...first, amount: 101 });
    assert.equal(overpayment.status, 409);
    assert.deepEqual(await overpayment.json(), {
      success: false, message: 'El pago excede el saldo pendiente de 100.00.'
    });
    await client.query("UPDATE loans SET status = 'CANCELLED' WHERE id = $1", [loanId]);
    const cancelledLoan = await request(loanId, installmentId, first);
    assert.equal(cancelledLoan.status, 409);
    assert.deepEqual(await cancelledLoan.json(), { success: false, message: 'El préstamo está cancelado y no admite pagos.' });
    await client.query("UPDATE loans SET status = 'ACTIVE' WHERE id = $1", [loanId]);
    await client.query("UPDATE loan_installments SET status = 'CANCELLED' WHERE id = $1", [installmentId]);
    const cancelledInstallment = await request(loanId, installmentId, first);
    assert.equal(cancelledInstallment.status, 409);
    assert.deepEqual(await cancelledInstallment.json(), { success: false, message: 'La cuota está cancelada y no admite pagos.' });
    await client.query("UPDATE loan_installments SET status = 'PENDING' WHERE id = $1", [installmentId]);

    const firstResponse = await request(loanId, installmentId, first);
    assert.equal(firstResponse.status, 201);
    const firstBody = await firstResponse.json();
    assert.equal(firstBody.replayed, false);
    assert.equal(firstBody.data.amount, '30.00');
    assert.equal(firstBody.data.interestAmount, '20.00');
    assert.equal(firstBody.data.principalAmount, '10.00');
    assert.equal(firstBody.data.status, 'PENDING');
    assert.equal(firstBody.data.allocationStatus, 'PROVISIONAL');
    assert.equal(firstBody.data.approvedAt, null);
    assert.equal(firstBody.data.installmentPaidAmount, '0.00');
    assert.equal(firstBody.data.installmentOutstandingAmount, '100.00');
    assert.equal(firstBody.data.installmentStatus, 'PENDING');
    assert.equal(firstBody.data.loanStatus, 'ACTIVE');
    assert.equal((await settle(loanId)).status, 409);
    const pendingList = await fetch(`${url}/loans/payments/pending?page=1&limit=1`, { headers: { Cookie: 'duely_session=payment-token' } });
    const pendingBody = await pendingList.json();
    assert.deepEqual(pendingBody.pagination, { page: 1, limit: 1, total: 1, totalPages: 1 });
    assert.equal(pendingBody.data[0].id, first.paymentId);
    assert.equal(pendingBody.data[0].receivedByName, 'Admin');
    assert.equal(pendingBody.data[0].firstNames, 'Ana');
    const paymentListBody = await (await fetch(`${url}/loans/payments`, { headers: { Cookie: 'duely_session=payment-token' } })).json();
    assert.equal(paymentListBody.data[0].installmentTotalAmount, '100.00');
    assert.equal((await fetch(`${url}/loans/payments/pending`, { headers: { Cookie: 'duely_session=user-token' } })).status, 403);
    assert.equal((await fetch(`${url}/loans/payments/pending`, { headers: { Cookie: 'duely_session=foreign-token' } })).status, 200);
    const foreignPending = await fetch(`${url}/loans/payments/pending`, { headers: { Cookie: 'duely_session=foreign-token' } });
    assert.deepEqual((await foreignPending.json()).data, []);
    assert.equal((await fetch(`${url}/loans/payments/pending?limit=101`, { headers: { Cookie: 'duely_session=payment-token' } })).status, 400);
    const replay = await request(loanId, installmentId, first);
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).replayed, true);
    const reusedId = await request(loanId, installmentId, { ...first, amount: 31 });
    assert.equal(reusedId.status, 409);
    assert.deepEqual(await reusedId.json(), { success: false, message: 'El identificador del pago ya está en uso.' });
    assert.equal((await request(loanId, futureInstallmentId, first)).status, 409);
    assert.equal((await client.query('SELECT COUNT(*)::int AS count FROM payments WHERE loan_id = $1', [loanId])).rows[0].count, 1);

    await client.query(`UPDATE payments SET payment_date = NOW() - INTERVAL '2 days' WHERE id = $1`, [first.paymentId]);
    const pendingHistory = (await (await fetch(`${url}/customers/${customerId}/loan-history`, { headers: { Cookie: 'duely_session=payment-token' } })).json()).data;
    assert.equal(pendingHistory.paymentBehavior.find(item => item.installmentId === installmentId).paidAmount, '0.00');
    const pendingLoanList = (await (await fetch(`${url}/loans?search=Ana`, { headers: { Cookie: 'duely_session=payment-token' } })).json()).data;
    const pendingLoan = pendingLoanList.find(item => item.id === loanId);
    assert.equal(pendingLoan.paidAmount, '0.00');
    assert.equal(pendingLoan.outstandingAmount, '200.00');
    assert.equal((await approve(first.paymentId, '')).status, 401);
    assert.equal((await approve(first.paymentId, 'user-token')).status, 403);
    assert.equal((await approve(first.paymentId, 'foreign-token')).status, 404);
    assert.equal((await approve('AB')).status, 400);
    failApproval = true;
    assert.equal((await approve(first.paymentId)).status, 500);
    failApproval = false;
    const rolledBackApproval = await client.query('SELECT status, approved_at FROM payments WHERE id = $1', [first.paymentId]);
    assert.equal(rolledBackApproval.rows[0].status, 'PENDING');
    assert.equal(rolledBackApproval.rows[0].approved_at, null);
    assert.equal((await client.query('SELECT paid_amount::text FROM loan_installments WHERE id = $1', [installmentId])).rows[0].paid_amount, '0.00');
    const approvedFirst = await approve(first.paymentId);
    assert.equal(approvedFirst.status, 200);
    const approvedFirstBody = await approvedFirst.json();
    assert.equal(approvedFirstBody.replayed, false);
    assert.equal(approvedFirstBody.data.status, 'CONFIRMED');
    assert.equal(approvedFirstBody.data.allocationStatus, 'FINAL');
    assert.equal(approvedFirstBody.data.approvedByUserId, userId);
    assert.ok(approvedFirstBody.data.approvedAt);
    assert.equal(approvedFirstBody.data.installmentPaidAmount, '30.00');
    assert.equal(approvedFirstBody.data.installmentOutstandingAmount, '70.00');
    assert.equal(approvedFirstBody.data.installmentStatus, 'PARTIAL');
    assert.equal(approvedFirstBody.data.loanStatus, 'OVERDUE');
    const approvedLoanList = (await (await fetch(`${url}/loans?search=Ana`, { headers: { Cookie: 'duely_session=payment-token' } })).json()).data;
    const approvedLoan = approvedLoanList.find(item => item.id === loanId);
    assert.equal(approvedLoan.paidAmount, '30.00');
    assert.equal(approvedLoan.outstandingAmount, '170.00');
    const emptyPending = await fetch(`${url}/loans/payments/pending`, { headers: { Cookie: 'duely_session=payment-token' } });
    assert.deepEqual((await emptyPending.json()).data, []);
    assert.equal((await (await approve(first.paymentId)).json()).replayed, true);
    assert.equal((await request(loanId, installmentId, first)).status, 200);
    const futurePaymentId = randomUUID();
    await client.query(`INSERT INTO payments (id, company_id, loan_id, customer_id, amount,
      payment_method, received_by_user_id, payment_date, status)
      VALUES ($1, $2, $3, $4, 100, 'CASH', $5, statement_timestamp() + INTERVAL '1 day', 'CONFIRMED')`,
    [futurePaymentId, companyId, loanId, customerId, userId]);
    await client.query(`INSERT INTO payment_allocations
      (company_id, loan_id, installment_id, payment_id, principal_amount, interest_amount)
      VALUES ($1, $2, $3, $4, 80, 20)`, [companyId, loanId, futureInstallmentId, futurePaymentId]);
    const futurePayment = await request(loanId, futureInstallmentId, { ...first, paymentId: randomUUID() });
    assert.equal(futurePayment.status, 409);
    assert.deepEqual(await futurePayment.json(), {
      success: false, message: 'La cuota tiene pagos confirmados con fecha futura; revísalos antes de registrar otro pago.'
    });
    const second = { paymentId: randomUUID(), amount: 70, paymentMethod: 'YAPE', reference: 'OP-1' };
    failAllocation = true;
    assert.equal((await request(loanId, installmentId, second)).status, 500);
    failAllocation = false;
    assert.equal((await client.query('SELECT id FROM payments WHERE id = $1', [second.paymentId])).rowCount, 0);
    const secondResponse = await request(loanId, installmentId, second);
    assert.equal(secondResponse.status, 201);
    const secondBody = await secondResponse.json();
    const conflicting = { ...second, paymentId: randomUUID() };
    assert.equal((await request(loanId, installmentId, conflicting)).status, 201);
    assert.equal(secondBody.data.status, 'PENDING');
    assert.equal(secondBody.data.interestAmount, '0.00');
    assert.equal(secondBody.data.principalAmount, '70.00');
    assert.equal(secondBody.data.installmentStatus, 'PARTIAL');
    assert.equal(secondBody.data.installmentOutstandingAmount, '70.00');
    await client.query('UPDATE payments SET payment_date = NOW() WHERE id = $1', [second.paymentId]);
    const approvedSecond = await approve(second.paymentId);
    assert.equal(approvedSecond.status, 200);
    const approvedSecondBody = await approvedSecond.json();
    assert.equal(approvedSecondBody.data.installmentStatus, 'PAID');
    assert.equal(approvedSecondBody.data.installmentOutstandingAmount, '0.00');
    assert.equal(approvedSecondBody.data.loanStatus, 'ACTIVE');
    assert.equal((await approve(conflicting.paymentId)).status, 409);
    assert.equal((await reject(conflicting.paymentId, 'Pago no verificado', 'user-token')).status, 403);
    assert.equal((await reject(conflicting.paymentId, 'Pago no verificado', 'foreign-token')).status, 404);
    assert.equal((await reject(conflicting.paymentId, '')).status, 400);
    assert.equal((await reject(second.paymentId, 'Pago no verificado')).status, 409);
    const rejected = await reject(conflicting.paymentId, 'Pago no verificado');
    assert.equal(rejected.status, 200);
    const rejectedBody = await rejected.json();
    assert.equal(rejectedBody.data.status, 'VOIDED');
    assert.equal(rejectedBody.data.voidReason, 'Pago no verificado');
    assert.equal(rejectedBody.data.voidedByUserId, userId);
    assert.ok(rejectedBody.data.voidedAt);
    assert.equal((await (await reject(conflicting.paymentId, 'Pago no verificado')).json()).replayed, true);
    assert.equal((await reject(conflicting.paymentId, 'Otro motivo')).status, 409);
    assert.equal((await approve(conflicting.paymentId)).status, 409);
    assert.equal((await request(loanId, installmentId, conflicting)).status, 409);
    const paidInstallmentResponse = await request(loanId, installmentId, { ...first, paymentId: randomUUID(), amount: 1 });
    assert.equal(paidInstallmentResponse.status, 409);
    assert.deepEqual(await paidInstallmentResponse.json(), { success: false, message: 'La cuota ya está pagada.' });

    const historyResponse = await fetch(`${url}/customers/${customerId}/loan-history`, { headers: { Cookie: 'duely_session=payment-token' } });
    const history = (await historyResponse.json()).data;
    const paidInstallment = history.paymentBehavior.find(item => item.installmentId === installmentId);
    assert.equal(paidInstallment.paymentStatus, 'PAID_LATE');
    assert.equal(paidInstallment.daysLate, 1);
    assert.equal(paidInstallment.paidAmount, '100.00');

    await client.query('DELETE FROM payment_allocations WHERE payment_id = $1', [futurePaymentId]);
    await client.query('DELETE FROM payments WHERE id = $1', [futurePaymentId]);
    const advance = { paymentId: randomUUID(), amount: 100, paymentMethod: 'BANK_TRANSFER' };
    const advanceResponse = await request(loanId, futureInstallmentId, advance);
    assert.equal(advanceResponse.status, 201);
    const advanceBody = await advanceResponse.json();
    assert.equal(advanceBody.data.status, 'PENDING');
    assert.equal(advanceBody.data.loanStatus, 'ACTIVE');
    await client.query('UPDATE payments SET payment_date = NOW() WHERE id = $1', [advance.paymentId]);
    const approvedAdvance = await approve(advance.paymentId);
    assert.equal(approvedAdvance.status, 200);
    const approvedAdvanceBody = await approvedAdvance.json();
    assert.equal(approvedAdvanceBody.data.loanStatus, 'PAID');
    assert.equal(approvedAdvanceBody.data.installmentStatus, 'PAID');
    const paidLoanResponse = await request(loanId, futureInstallmentId, { ...advance, paymentId: randomUUID() });
    assert.equal(paidLoanResponse.status, 409);
    assert.deepEqual(await paidLoanResponse.json(), { success: false, message: 'El préstamo ya está pagado.' });
    assert.equal((await request(loanId, futureInstallmentId, advance)).status, 200);
    const completedHistory = (await (await fetch(`${url}/customers/${customerId}/loan-history`, { headers: { Cookie: 'duely_session=payment-token' } })).json()).data;
    assert.equal(completedHistory.paymentBehavior.find(item => item.installmentId === futureInstallmentId).paymentStatus, 'PAID_ON_TIME');
    assert.equal(completedHistory.summary.completedLoans, 2);
  } finally {
    if (server) {
      server.close();
    }
    client.release();
  }
});