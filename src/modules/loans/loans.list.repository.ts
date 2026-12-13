import { pool } from '../../infrastructure/database/connection.js';
import type { ListLoansInput } from './loans.schemas.js';

export async function listLoans(companyId: string, input: ListLoansInput) {
  const result = await pool.query(
    `WITH filtered AS (
       SELECT loan.*, customer.first_names, customer.last_names, customer.business_name,
         customer.phone
       FROM loans loan
       JOIN customers customer ON customer.company_id = loan.company_id AND customer.id = loan.customer_id
       WHERE loan.company_id = $1
         AND ($2::text = '' OR POSITION(LOWER($2) IN LOWER(customer.first_names || ' ' || customer.last_names)) > 0)
     ), paged AS (
       SELECT * FROM filtered ORDER BY created_at DESC, id LIMIT $3 OFFSET $4
     ), allocations AS (
       SELECT allocation.company_id, allocation.loan_id, allocation.installment_id,
         COALESCE(SUM(allocation.principal_amount) FILTER (WHERE payment.id IS NOT NULL), 0) AS principal_paid,
         COALESCE(SUM(allocation.interest_amount) FILTER (WHERE payment.id IS NOT NULL), 0) AS interest_paid
       FROM payment_allocations allocation
       JOIN paged loan ON loan.company_id = allocation.company_id AND loan.id = allocation.loan_id
       LEFT JOIN payments payment ON payment.company_id = allocation.company_id
         AND payment.id = allocation.payment_id AND payment.loan_id = allocation.loan_id
         AND payment.customer_id = loan.customer_id AND payment.status = 'CONFIRMED' AND payment.payment_date <= NOW()
       GROUP BY allocation.company_id, allocation.loan_id, allocation.installment_id
     ), installment_balances AS (
       SELECT installment.company_id, installment.loan_id, installment.id,
         installment.installment_number, installment.due_date, installment.total_amount,
         LEAST(installment.principal_amount, COALESCE(allocation.principal_paid, 0)) +
           LEAST(installment.interest_amount, COALESCE(allocation.interest_paid, 0)) AS paid,
         GREATEST(installment.principal_amount - COALESCE(allocation.principal_paid, 0), 0) +
           GREATEST(installment.interest_amount - COALESCE(allocation.interest_paid, 0), 0) AS outstanding
       FROM loan_installments installment
       JOIN paged loan ON loan.company_id = installment.company_id AND loan.id = installment.loan_id
       LEFT JOIN allocations allocation ON allocation.company_id = installment.company_id
         AND allocation.loan_id = installment.loan_id AND allocation.installment_id = installment.id
       WHERE installment.status <> 'CANCELLED' AND loan.status <> 'CANCELLED'
     ), loan_totals AS (
       SELECT company_id, loan_id, SUM(total_amount) AS total_debt,
         SUM(paid) AS paid_amount, SUM(outstanding) AS outstanding_amount,
         BOOL_OR(outstanding > 0 AND due_date < (NOW() AT TIME ZONE 'America/Lima')::date) AS has_overdue_installments
       FROM installment_balances GROUP BY company_id, loan_id
     ), next_installments AS (
       SELECT DISTINCT ON (company_id, loan_id) company_id, loan_id, id, installment_number,
         due_date, total_amount, outstanding
       FROM installment_balances WHERE outstanding > 0
       ORDER BY company_id, loan_id, due_date, installment_number, id
     )
     SELECT (SELECT COUNT(*)::text FROM filtered) AS total,
       loan.id, loan.customer_id AS "customerId", loan.code,
       loan.first_names AS "firstNames", loan.last_names AS "lastNames", loan.business_name AS "businessName",
       loan.phone,
       CASE WHEN loan.status = 'ACTIVE' AND loan.disbursement_date IS NOT NULL
           AND COALESCE(totals.has_overdue_installments, false) THEN 'OVERDUE'
         ELSE loan.status END AS status,
       loan.currency, loan.principal_amount::text AS "principalAmount",
       loan.installments_count AS "installmentsCount", loan.payment_frequency AS "paymentFrequency",
       loan.start_date::text AS "startDate", loan.disbursement_date::text AS "disbursementDate",
       ROUND(COALESCE(totals.total_debt, 0), 2)::text AS "totalDebt",
       ROUND(COALESCE(totals.paid_amount, 0), 2)::text AS "paidAmount",
       ROUND(COALESCE(totals.outstanding_amount, 0), 2)::text AS "outstandingAmount",
       CASE WHEN next.id IS NULL THEN NULL ELSE json_build_object(
         'id', next.id, 'installmentNumber', next.installment_number, 'dueDate', next.due_date::text,
         'amount', ROUND(next.total_amount, 2)::text, 'outstandingAmount', ROUND(next.outstanding, 2)::text
       ) END AS "nextInstallment"
     FROM (SELECT 1) anchor
     LEFT JOIN paged loan ON TRUE
     LEFT JOIN loan_totals totals ON totals.company_id = loan.company_id AND totals.loan_id = loan.id
     LEFT JOIN next_installments next ON next.company_id = loan.company_id AND next.loan_id = loan.id
     ORDER BY loan.created_at DESC, loan.id`,
    [companyId, input.search ?? '', input.limit, (input.page - 1) * input.limit]
  );
  const total = Number(result.rows[0].total);
  return {
    data: result.rows.filter(row => row.id !== null).map(({ total: _total, ...loan }) => loan),
    pagination: { page: input.page, limit: input.limit, total, totalPages: Math.ceil(total / input.limit) }
  };
}