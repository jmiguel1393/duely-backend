import { pool } from '../../infrastructure/database/connection.js';
import type { CreateFollowUpInput, ListPaymentCommitmentsInput } from './loans.schemas.js';

export async function createInstallmentFollowUp(
  companyId: string,
  userId: string,
  loanId: string,
  installmentId: string,
  input: CreateFollowUpInput
) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const installment = await client.query(
      `SELECT li.status
       FROM loan_installments li
       JOIN loans l ON l.company_id = li.company_id AND l.id = li.loan_id
       WHERE li.company_id = $1 AND li.loan_id = $2 AND li.id = $3
         AND l.status <> 'CANCELLED'
       FOR SHARE OF li`,
      [companyId, loanId, installmentId]
    );
    if (!installment.rowCount) {
      await client.query('ROLLBACK');
      return { kind: 'not_found' as const };
    }
    if (['PAID', 'CANCELLED'].includes(installment.rows[0].status)) {
      await client.query('ROLLBACK');
      return { kind: 'conflict' as const, message: 'No se puede registrar seguimiento sobre una cuota pagada o cancelada.' };
    }

    const result = await client.query(
      `INSERT INTO installment_follow_ups (
         company_id, loan_id, installment_id, created_by_user_id,
         contact_result, commitment_date, notes
       ) VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, company_id AS "companyId", loan_id AS "loanId",
         installment_id AS "installmentId", created_by_user_id AS "createdByUserId",
         contact_result AS "contactResult", commitment_date::text AS "commitmentDate",
         notes, created_at AS "createdAt"`,
      [companyId, loanId, installmentId, userId, input.contactResult,
        input.commitmentDate ?? null, input.notes ?? null]
    );
    await client.query('COMMIT');
    return { kind: 'created' as const, followUp: result.rows[0] };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function listPaymentCommitments(companyId: string, input: ListPaymentCommitmentsInput) {
  const result = await pool.query(
    `WITH target_date AS (
       SELECT COALESCE($2::date, (NOW() AT TIME ZONE 'America/Lima')::date) AS date
     ), latest_follow_ups AS (
       SELECT DISTINCT ON (f.company_id, f.loan_id, f.installment_id)
         f.id, f.company_id, f.loan_id, f.installment_id, f.created_by_user_id,
         f.contact_result, f.commitment_date, f.notes, f.created_at
       FROM installment_follow_ups f
       WHERE f.company_id = $1
       ORDER BY f.company_id, f.loan_id, f.installment_id, f.created_at DESC, f.id DESC
     ), confirmed AS (
       SELECT pa.company_id, pa.loan_id, pa.installment_id,
         SUM(pa.principal_amount) AS principal_paid,
         SUM(pa.interest_amount) AS interest_paid
       FROM payment_allocations pa
       JOIN payments p ON p.company_id = pa.company_id AND p.loan_id = pa.loan_id AND p.id = pa.payment_id
       WHERE pa.company_id = $1 AND p.status = 'CONFIRMED' AND p.payment_date <= NOW()
       GROUP BY pa.company_id, pa.loan_id, pa.installment_id
     ), commitments AS (
       SELECT f.id AS follow_up_id, f.created_by_user_id, u.full_name AS created_by_name,
         f.commitment_date, f.notes, f.created_at,
         l.id AS loan_id, l.code AS loan_code, l.status AS "loan_status",
         c.id AS customer_id, c.first_names, c.last_names, c.business_name, c.phone,
         li.id AS installment_id, li.installment_number, li.due_date, li.total_amount,
         GREATEST(li.principal_amount - COALESCE(p.principal_paid, 0), 0) +
           GREATEST(li.interest_amount - COALESCE(p.interest_paid, 0), 0) AS outstanding_amount
       FROM latest_follow_ups f
       CROSS JOIN target_date target
       JOIN loans l ON l.company_id = f.company_id AND l.id = f.loan_id
       JOIN customers c ON c.company_id = l.company_id AND c.id = l.customer_id
       JOIN loan_installments li ON li.company_id = f.company_id AND li.loan_id = f.loan_id AND li.id = f.installment_id
       JOIN users u ON u.company_id = f.company_id AND u.id = f.created_by_user_id
       LEFT JOIN confirmed p ON p.company_id = f.company_id AND p.loan_id = f.loan_id AND p.installment_id = f.installment_id
       WHERE li.status <> 'CANCELLED'
         AND f.contact_result = 'PAYMENT_PROMISE' AND f.commitment_date = target.date
     ), active_commitments AS (
       SELECT * FROM commitments WHERE outstanding_amount > 0
     )
     SELECT (SELECT COUNT(*)::text FROM active_commitments) AS total,
       (SELECT date::text FROM target_date) AS "asOf", page.*
     FROM (SELECT 1) anchor
     LEFT JOIN LATERAL (
       SELECT follow_up_id AS id, loan_id AS "loanId", loan_code AS "loanCode", loan_status AS "loanStatus",
         customer_id AS "customerId", first_names AS "firstNames", last_names AS "lastNames",
         business_name AS "businessName", phone,
         installment_id AS "installmentId", installment_number AS "installmentNumber",
         due_date::text AS "dueDate", ROUND(total_amount, 2)::text AS "amount",
         ROUND(outstanding_amount, 2)::text AS "outstandingAmount",
         commitment_date::text AS "commitmentDate", notes, created_at AS "createdAt",
         created_by_user_id AS "createdByUserId", created_by_name AS "createdByName"
       FROM active_commitments
       ORDER BY loan_code, installment_number, created_at DESC
       LIMIT $3 OFFSET $4
     ) page ON TRUE`,
    [companyId, input.date ?? null, input.limit, (input.page - 1) * input.limit]
  );
  const total = Number(result.rows[0].total);
  return {
    asOf: result.rows[0].asOf,
    data: result.rows.filter(row => row.id !== null).map(({ total: _total, asOf: _asOf, ...item }) => item),
    pagination: { page: input.page, limit: input.limit, total, totalPages: Math.ceil(total / input.limit) }
  };
}
