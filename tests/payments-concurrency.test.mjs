import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';

import app from '../src/app.ts';
import { pool } from '../src/infrastructure/database/connection.ts';

test('concurrent payments serialize and identical retries are idempotent', async context => {
  if (spawnSync('initdb', ['--version']).status !== 0 || spawnSync('pg_ctl', ['--version']).status !== 0) {
    context.skip('PostgreSQL server tools are not available');
    return;
  }
  const directory = await mkdtemp(join(tmpdir(), 'duely-payments-'));
  const dataDirectory = join(directory, 'data');
  const originalQuery = pool.query;
  const originalConnect = pool.connect;
  let postgres;
  let server;
  let started = false;

  try {
    execFileSync('initdb', ['-D', dataDirectory, '-A', 'trust', '-U', 'postgres', '--no-instructions'], { stdio: 'pipe' });
    execFileSync('pg_ctl', ['-D', dataDirectory, '-l', join(directory, 'postgres.log'), '-o',
      `-h '' -k ${directory} -p 55432`, '-w', 'start'], { stdio: 'pipe' });
    started = true;
    postgres = new pg.Pool({ host: directory, port: 55432, user: 'postgres', database: 'postgres' });
    await postgres.query(`CREATE TABLE users (company_id uuid NOT NULL, id uuid NOT NULL, UNIQUE (company_id, id));
    CREATE TABLE loans (
      id uuid PRIMARY KEY, company_id uuid NOT NULL, customer_id uuid NOT NULL,
      status text NOT NULL, disbursement_date date, updated_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE loan_installments (
      id uuid PRIMARY KEY, company_id uuid NOT NULL, loan_id uuid NOT NULL,
      due_date date NOT NULL, principal_amount numeric(14,2) NOT NULL,
      interest_amount numeric(14,2) NOT NULL, total_amount numeric(14,2) NOT NULL,
      paid_amount numeric(14,2) NOT NULL DEFAULT 0, status text NOT NULL, updated_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE payments (
      id uuid PRIMARY KEY, company_id uuid NOT NULL, loan_id uuid NOT NULL, customer_id uuid NOT NULL,
      amount numeric(14,2) NOT NULL, payment_method text NOT NULL, reference text, observations text,
      received_by_user_id uuid NOT NULL, payment_date timestamptz DEFAULT NOW(), status text DEFAULT 'CONFIRMED',
      voided_at timestamptz, voided_by_user_id uuid, void_reason text, updated_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE payment_allocations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id uuid NOT NULL, payment_id uuid NOT NULL,
      loan_id uuid NOT NULL, installment_id uuid NOT NULL, principal_amount numeric(14,2) NOT NULL,
      interest_amount numeric(14,2) NOT NULL, UNIQUE (payment_id, installment_id)
    )`);
    const migrationEnv = {
      ...process.env,
      DATABASE_URL: `postgresql://postgres@localhost:55432/postgres?host=${encodeURIComponent(directory)}`
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const output = execFileSync('npm', ['run', 'db:migrate-payment-approval'], { env: migrationEnv, encoding: 'utf8' });
      assert.match(output, /Payment approval migration completed/);
    }
    const companyId = randomUUID();
    const userId = randomUUID();
    const customerId = randomUUID();
    const loanId = randomUUID();
    const firstInstallment = randomUUID();
    const secondInstallment = randomUUID();
    await postgres.query('INSERT INTO users VALUES ($1, $2)', [companyId, userId]);
    await postgres.query(`INSERT INTO loans (id, company_id, customer_id, status, disbursement_date)
      VALUES ($1, $2, $3, 'ACTIVE', (NOW() AT TIME ZONE 'America/Lima')::date)`, [loanId, companyId, customerId]);
    await postgres.query(`INSERT INTO loan_installments (id, company_id, loan_id, due_date,
      principal_amount, interest_amount, total_amount, status)
      VALUES ($1, $3, $4, CURRENT_DATE, 80, 20, 100, 'PENDING'),
             ($2, $3, $4, CURRENT_DATE, 80, 20, 100, 'PENDING')`,
    [firstInstallment, secondInstallment, companyId, loanId]);

    const tokenHash = createHash('sha256').update('concurrent-token').digest('hex');
    pool.query = async (query, values) => {
      if (typeof query === 'string' && query.includes('FROM auth_sessions s')) {
        return { rows: values[0] === tokenHash ? [{
          session_id: randomUUID(), id: userId, company_id: companyId,
          company_name: 'Test', company_slug: 'test', full_name: 'Test',
          email: 'test@example.com', role: 'ADMIN'
        }] : [] };
      }
      return postgres.query(query, values);
    };
    pool.connect = postgres.connect.bind(postgres);
    server = app.listen(0);
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}/api/loans`;
    const request = (installment, payment, loan = loanId) => fetch(`${base}/${loan}/installments/${installment}/payments`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: 'duely_session=concurrent-token' },
      body: JSON.stringify(payment)
    });
    const approve = paymentId => fetch(`${base}/payments/${paymentId}/approve`, {
      method: 'POST', headers: { Cookie: 'duely_session=concurrent-token' }
    });

    const competing = [randomUUID(), randomUUID()];
    const concurrent = await Promise.all(competing.map(paymentId =>
      request(firstInstallment, { paymentId, amount: 70, paymentMethod: 'CASH' })
    ));
    assert.deepEqual(concurrent.map(response => response.status).sort(), [201, 201]);
    assert.equal((await postgres.query('SELECT paid_amount::text AS amount FROM loan_installments WHERE id = $1', [firstInstallment])).rows[0].amount, '0.00');
    const approvals = await Promise.all(competing.map(approve));
    assert.deepEqual(approvals.map(response => response.status).sort(), [200, 409]);
    const row = await postgres.query('SELECT paid_amount::text AS amount FROM loan_installments WHERE id = $1', [firstInstallment]);
    assert.equal(row.rows[0].amount, '70.00');
    assert.equal((await postgres.query("SELECT COUNT(*)::int AS count FROM payments WHERE status = 'CONFIRMED'")).rows[0].count, 1);

    const retry = { paymentId: randomUUID(), amount: 30, paymentMethod: 'CASH' };
    const retries = await Promise.all([request(firstInstallment, retry), request(firstInstallment, retry)]);
    assert.deepEqual(retries.map(response => response.status).sort(), [200, 201]);
    assert.equal((await postgres.query('SELECT COUNT(*)::int AS count FROM payments')).rows[0].count, 3);
    const approvalRetries = await Promise.all([approve(retry.paymentId), approve(retry.paymentId)]);
    assert.deepEqual(approvalRetries.map(response => response.status), [200, 200]);
    const approvalBodies = await Promise.all(approvalRetries.map(response => response.json()));
    assert.deepEqual(approvalBodies.map(body => body.replayed).sort(), [false, true]);

    const final = await request(secondInstallment, { paymentId: randomUUID(), amount: 100, paymentMethod: 'CASH' });
    assert.equal(final.status, 201);
    const finalBody = await final.json();
    assert.equal(finalBody.data.loanStatus, 'ACTIVE');
    assert.equal((await (await approve(finalBody.data.id)).json()).data.loanStatus, 'PAID');

    const competingLoanA = randomUUID();
    const competingLoanB = randomUUID();
    const competingInstallmentA = randomUUID();
    const competingInstallmentB = randomUUID();
    await postgres.query(`INSERT INTO loans (id, company_id, customer_id, status, disbursement_date)
      VALUES ($1, $3, $4, 'ACTIVE', CURRENT_DATE), ($2, $3, $4, 'ACTIVE', CURRENT_DATE)`,
    [competingLoanA, competingLoanB, companyId, customerId]);
    await postgres.query(`INSERT INTO loan_installments (id, company_id, loan_id, due_date,
      principal_amount, interest_amount, total_amount, status)
      VALUES ($1, $5, $3, CURRENT_DATE, 80, 20, 100, 'PENDING'),
             ($2, $5, $4, CURRENT_DATE, 80, 20, 100, 'PENDING')`,
    [competingInstallmentA, competingInstallmentB, competingLoanA, competingLoanB, companyId]);
    const reusedId = { paymentId: randomUUID(), amount: 30, paymentMethod: 'CASH' };
    const reused = await Promise.all([
      request(competingInstallmentA, reusedId, competingLoanA),
      request(competingInstallmentB, reusedId, competingLoanB)
    ]);
    assert.deepEqual(reused.map(response => response.status).sort(), [201, 409]);
    assert.equal((await postgres.query('SELECT COUNT(*)::int AS count FROM payments WHERE id = $1', [reusedId.paymentId])).rows[0].count, 1);

    const recalculationLoan = randomUUID();
    const recalculationInstallment = randomUUID();
    await postgres.query(`INSERT INTO loans (id, company_id, customer_id, status, disbursement_date)
      VALUES ($1, $2, $3, 'ACTIVE', (NOW() AT TIME ZONE 'America/Lima')::date)`,
    [recalculationLoan, companyId, customerId]);
    await postgres.query(`INSERT INTO loan_installments (id, company_id, loan_id, due_date,
      principal_amount, interest_amount, total_amount, status)
      VALUES ($1, $2, $3, CURRENT_DATE, 80, 20, 100, 'PENDING')`,
    [recalculationInstallment, companyId, recalculationLoan]);
    const firstPending = { paymentId: randomUUID(), amount: 30, paymentMethod: 'CASH' };
    const secondPending = { paymentId: randomUUID(), amount: 30, paymentMethod: 'CASH' };
    assert.equal((await request(recalculationInstallment, firstPending, recalculationLoan)).status, 201);
    const secondPendingResponse = await request(recalculationInstallment, secondPending, recalculationLoan);
    assert.equal((await secondPendingResponse.json()).data.interestAmount, '20.00');
    assert.equal((await approve(firstPending.paymentId)).status, 200);
    const secondApproval = await approve(secondPending.paymentId);
    const secondApprovalBody = await secondApproval.json();
    assert.equal(secondApproval.status, 200);
    assert.equal(secondApprovalBody.data.interestAmount, '0.00');
    assert.equal(secondApprovalBody.data.principalAmount, '30.00');
    assert.equal(secondApprovalBody.data.installmentPaidAmount, '60.00');

    const reviewed = { paymentId: randomUUID(), amount: 10, paymentMethod: 'CASH' };
    assert.equal((await request(recalculationInstallment, reviewed, recalculationLoan)).status, 201);
    const reject = () => fetch(`${base}/payments/${reviewed.paymentId}/reject`, {
      method: 'POST', headers: { Cookie: 'duely_session=concurrent-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'No verificado' })
    });
    const reviews = await Promise.all([approve(reviewed.paymentId), reject()]);
    assert.deepEqual(reviews.map(response => response.status).sort(), [200, 409]);
    const reviewedRow = await postgres.query('SELECT status, approved_at, voided_at FROM payments WHERE id = $1', [reviewed.paymentId]);
    assert.ok(['CONFIRMED', 'VOIDED'].includes(reviewedRow.rows[0].status));
    assert.equal(Boolean(reviewedRow.rows[0].approved_at), reviewedRow.rows[0].status === 'CONFIRMED');
    assert.equal(Boolean(reviewedRow.rows[0].voided_at), reviewedRow.rows[0].status === 'VOIDED');
  } finally {
    if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    pool.query = originalQuery;
    pool.connect = originalConnect;
    if (postgres) await postgres.end();
    if (started) execFileSync('pg_ctl', ['-D', dataDirectory, '-m', 'fast', '-w', 'stop'], { stdio: 'pipe' });
    await rm(directory, { recursive: true, force: true });
  }
});