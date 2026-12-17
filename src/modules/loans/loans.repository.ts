import { randomUUID } from 'node:crypto';

import { pool } from '../../infrastructure/database/connection.js';
import type { CreateLoanInput, RestructureLoanInput } from './loans.schemas.js';
import type { LoanScheduleResult } from './loans.types.js';

export async function createLoan(companyId: string, input: CreateLoanInput, schedule: LoanScheduleResult) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const customer = await client.query(
      'SELECT status FROM customers WHERE company_id = $1 AND id = $2 FOR SHARE',
      [companyId, input.customerId]
    );
    if (!customer.rowCount) {
      await client.query('ROLLBACK');
      return { kind: 'customer_not_found' as const };
    }
    if (customer.rows[0].status !== 'ACTIVE') {
      await client.query('ROLLBACK');
      return { kind: 'customer_inactive' as const };
    }

    let loan;
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = input.code ?? `PRE-${randomUUID().toUpperCase()}`;
      loan = await client.query(
        `INSERT INTO loans (
           company_id, customer_id, code, principal_amount, currency, installments_count,
           payment_frequency, interest_type, interest_value, interest_mode, start_date,
           disbursement_date, observations, status
         ) VALUES ($1, $2, $3, $4, 'PEN', $5, $6, $7, $8, $9, $10, $11, $12, 'ACTIVE')
         ${input.code === undefined ? 'ON CONFLICT (company_id, code) DO NOTHING' : ''}
         RETURNING id, company_id AS "companyId", customer_id AS "customerId", code,
           principal_amount AS "principalAmount", currency, installments_count AS "installmentsCount",
           payment_frequency AS "paymentFrequency", interest_type AS "interestType",
           interest_value AS "interestValue", interest_mode AS "interestMode",
           start_date AS "startDate", disbursement_date AS "disbursementDate", observations,
           status, created_at AS "createdAt", updated_at AS "updatedAt"`,
        [companyId, input.customerId, code, input.principalAmount, input.installmentsCount,
          input.paymentFrequency, input.interestType, input.interestValue, input.interestMode,
          input.startDate, input.disbursementDate ?? null, input.observations ?? null]
      );
      if (loan.rowCount) break;
    }
    if (!loan?.rowCount) {
      throw new Error('No se pudo generar un código de préstamo único.');
    }
    const loanId = loan.rows[0].id;

    for (const installment of schedule.installments) {
      await client.query(
        `INSERT INTO loan_installments (
           company_id, loan_id, installment_number, due_date,
           principal_amount, interest_amount, total_amount, paid_amount, status
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, 0, 'PENDING')`,
        [companyId, loanId, installment.installmentNumber, installment.dueDate,
          installment.principalAmount, installment.interestAmount, installment.totalAmount]
      );
    }

    for (const day of input.collectionDays ?? []) {
      await client.query(
        `INSERT INTO loan_collection_days (company_id, loan_id, day_type, day_value)
         VALUES ($1, $2, $3, $4)`,
        [companyId, loanId, day.type, day.value]
      );
    }

    await client.query('COMMIT');
    return { kind: 'created' as const, loan: loan.rows[0] };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function getLoanDetail(companyId: string, loanId: string) {
  const result = await pool.query(
    `WITH allocation_totals AS (
       SELECT pa.installment_id,
         SUM(pa.principal_amount) FILTER (WHERE p.status = 'CONFIRMED' AND p.payment_date <= NOW()) AS principal_paid,
         SUM(pa.interest_amount) FILTER (WHERE p.status = 'CONFIRMED' AND p.payment_date <= NOW()) AS interest_paid
       FROM payment_allocations pa
       JOIN payments p ON p.company_id = pa.company_id AND p.loan_id = pa.loan_id AND p.id = pa.payment_id
       WHERE pa.company_id = $1 AND pa.loan_id = $2
       GROUP BY pa.installment_id
     ), installment_detail AS (
       SELECT li.id, li.installment_number, li.due_date::text AS due_date,
         li.principal_amount, li.interest_amount, li.total_amount,
         LEAST(li.principal_amount, COALESCE(a.principal_paid, 0)) +
           LEAST(li.interest_amount, COALESCE(a.interest_paid, 0)) AS paid_amount,
         GREATEST(li.principal_amount - COALESCE(a.principal_paid, 0), 0) +
           GREATEST(li.interest_amount - COALESCE(a.interest_paid, 0), 0) AS outstanding_amount,
         li.status
       FROM loan_installments li
       LEFT JOIN allocation_totals a ON a.installment_id = li.id
       WHERE li.company_id = $1 AND li.loan_id = $2 AND li.status <> 'CANCELLED'
     )
     SELECT l.id, l.company_id AS "companyId", l.customer_id AS "customerId", l.code,
       c.first_names AS "firstNames", c.last_names AS "lastNames", c.business_name AS "businessName", c.phone,
       l.principal_amount::text AS "principalAmount", l.currency,
       l.installments_count AS "installmentsCount", l.payment_frequency AS "paymentFrequency",
       l.interest_type AS "interestType", l.interest_value::text AS "interestValue",
       l.interest_mode AS "interestMode", l.start_date::text AS "startDate",
       l.disbursement_date::text AS "disbursementDate", l.observations,
       CASE WHEN l.status IN ('ACTIVE', 'OVERDUE') AND l.disbursement_date IS NOT NULL
         AND l.disbursement_date <= (NOW() AT TIME ZONE 'America/Lima')::date THEN
         CASE WHEN EXISTS (
           SELECT 1 FROM installment_detail d
           WHERE d.outstanding_amount > 0 AND d.due_date::date < (NOW() AT TIME ZONE 'America/Lima')::date
         ) THEN 'OVERDUE' ELSE 'ACTIVE' END
         ELSE l.status END AS status,
       l.created_at AS "createdAt", l.updated_at AS "updatedAt",
       (SELECT ROUND(COALESCE(SUM(total_amount), 0), 2)::text FROM installment_detail) AS "totalDebt",
       (SELECT ROUND(COALESCE(SUM(paid_amount), 0), 2)::text FROM installment_detail) AS "paidAmount",
       (SELECT ROUND(COALESCE(SUM(outstanding_amount), 0), 2)::text FROM installment_detail) AS "outstandingAmount",
       COALESCE((SELECT json_agg(json_build_object(
         'id', id, 'installmentNumber', installment_number, 'dueDate', due_date,
         'principalAmount', principal_amount::text, 'interestAmount', interest_amount::text,
         'totalAmount', total_amount::text, 'paidAmount', ROUND(paid_amount, 2)::text,
         'outstandingAmount', ROUND(outstanding_amount, 2)::text, 'status', status
       ) ORDER BY installment_number, id) FROM installment_detail), '[]'::json) AS installments,
       COALESCE((SELECT json_agg(json_build_object('type', day_type, 'value', day_value) ORDER BY day_type, day_value)
         FROM loan_collection_days WHERE company_id = $1 AND loan_id = $2), '[]'::json) AS "collectionDays"
     FROM loans l
     JOIN customers c ON c.company_id = l.company_id AND c.id = l.customer_id
     WHERE l.company_id = $1 AND l.id = $2`,
    [companyId, loanId]
  );
  return result.rows[0] ?? null;
}

export async function restructureLoan(
  companyId: string,
  loanId: string,
  input: RestructureLoanInput,
  schedule: LoanScheduleResult
) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query(
      `SELECT status FROM loans WHERE company_id = $1 AND id = $2 FOR UPDATE`,
      [companyId, loanId]
    );
    if (!existing.rowCount) {
      await client.query('ROLLBACK');
      return { kind: 'not_found' as const };
    }
    if (!['ACTIVE', 'OVERDUE', 'PENDING_DISBURSEMENT'].includes(existing.rows[0].status)) {
      await client.query('ROLLBACK');
      return { kind: 'conflict' as const, message: 'Solo se pueden reestructurar préstamos activos, vencidos o pendientes de desembolso.' };
    }
    const payments = await client.query(
      `SELECT 1 FROM payments
       WHERE company_id = $1 AND loan_id = $2 AND status IN ('PENDING', 'CONFIRMED')
       LIMIT 1`,
      [companyId, loanId]
    );
    if (payments.rowCount) {
      await client.query('ROLLBACK');
      return { kind: 'conflict' as const, message: 'El préstamo ya tiene pagos y no puede reestructurarse.' };
    }

    const status = input.disbursementDate
      ? (schedule.installments.some(item => item.dueDate < (new Date().toLocaleDateString('en-CA', { timeZone: 'America/Lima' }))) ? 'OVERDUE' : 'ACTIVE')
      : 'PENDING_DISBURSEMENT';
    const updated = await client.query(
      `UPDATE loans SET principal_amount = $3, installments_count = $4, payment_frequency = $5,
         interest_type = $6, interest_value = $7, interest_mode = $8, start_date = $9,
         disbursement_date = $10, observations = $11, status = $12, updated_at = NOW()
       WHERE company_id = $1 AND id = $2
       RETURNING id, company_id AS "companyId", customer_id AS "customerId", code,
         principal_amount AS "principalAmount", currency, installments_count AS "installmentsCount",
         payment_frequency AS "paymentFrequency", interest_type AS "interestType",
         interest_value AS "interestValue", interest_mode AS "interestMode",
         start_date AS "startDate", disbursement_date AS "disbursementDate", observations,
         status, created_at AS "createdAt", updated_at AS "updatedAt"`,
      [companyId, loanId, input.principalAmount, input.installmentsCount, input.paymentFrequency,
        input.interestType, input.interestValue, input.interestMode, input.startDate,
        input.disbursementDate ?? null, input.observations ?? null, status]
    );

    await client.query('DELETE FROM loan_collection_days WHERE company_id = $1 AND loan_id = $2', [companyId, loanId]);
    await client.query('DELETE FROM loan_installments WHERE company_id = $1 AND loan_id = $2', [companyId, loanId]);
    for (const installment of schedule.installments) {
      await client.query(
        `INSERT INTO loan_installments (
           company_id, loan_id, installment_number, due_date,
           principal_amount, interest_amount, total_amount, paid_amount, status
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, 0, 'PENDING')`,
        [companyId, loanId, installment.installmentNumber, installment.dueDate,
          installment.principalAmount, installment.interestAmount, installment.totalAmount]
      );
    }
    for (const day of input.collectionDays ?? []) {
      await client.query(
        `INSERT INTO loan_collection_days (company_id, loan_id, day_type, day_value)
         VALUES ($1, $2, $3, $4)`,
        [companyId, loanId, day.type, day.value]
      );
    }
    await client.query('COMMIT');
    return {
      kind: 'updated' as const,
      loan: { ...updated.rows[0], collectionDays: input.collectionDays ?? [], schedule }
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}