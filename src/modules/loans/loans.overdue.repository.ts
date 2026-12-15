import { pool } from '../../infrastructure/database/connection.js';
import type { ListOverdueLoansInput } from './loans.schemas.js';

export async function listOverdueLoans(companyId: string, input: ListOverdueLoansInput) {
  const result = await pool.query(
    `WITH current_date_lima AS (
       SELECT (NOW() AT TIME ZONE 'America/Lima')::date AS today
     ), candidates AS (
       SELECT l.company_id, l.id AS loan_id, l.customer_id, l.code AS loan_code,
         l.status AS loan_status, l.currency, c.first_names, c.last_names, c.business_name,
         c.phone,
         li.id AS installment_id, li.installment_number, li.due_date,
         li.principal_amount, li.interest_amount, li.total_amount, today.today
       FROM loans l
       JOIN customers c ON c.company_id = l.company_id AND c.id = l.customer_id
       JOIN loan_installments li ON li.company_id = l.company_id AND li.loan_id = l.id
       CROSS JOIN current_date_lima today
       WHERE l.company_id = $1 AND l.status IN ('ACTIVE', 'OVERDUE')
         AND l.disbursement_date IS NOT NULL AND l.disbursement_date <= today.today
         AND li.status <> 'CANCELLED'
         AND li.due_date <= $2::date
         AND ($6::boolean = false OR li.due_date >= $3::date)
     ), pending_payments AS (
       SELECT pa.company_id, pa.loan_id, pa.installment_id,
         json_agg(DISTINCT pa.payment_id ORDER BY pa.payment_id) AS payment_ids,
         SUM(pa.principal_amount + pa.interest_amount) AS pending_amount
       FROM payment_allocations pa
       JOIN candidates c ON c.company_id = pa.company_id AND c.loan_id = pa.loan_id AND c.installment_id = pa.installment_id
       JOIN payments p ON p.company_id = pa.company_id AND p.id = pa.payment_id
         AND p.loan_id = pa.loan_id AND p.customer_id = c.customer_id
         AND p.status = 'PENDING'
       GROUP BY pa.company_id, pa.loan_id, pa.installment_id
     ), confirmed_payments AS (
       SELECT pa.company_id, pa.loan_id, pa.installment_id,
         SUM(pa.principal_amount) AS principal_paid, SUM(pa.interest_amount) AS interest_paid
       FROM payment_allocations pa
       JOIN candidates c ON c.company_id = pa.company_id AND c.loan_id = pa.loan_id AND c.installment_id = pa.installment_id
       JOIN payments p ON p.company_id = pa.company_id AND p.id = pa.payment_id
         AND p.loan_id = pa.loan_id AND p.customer_id = c.customer_id
         AND p.status = 'CONFIRMED' AND p.payment_date <= NOW()
       GROUP BY pa.company_id, pa.loan_id, pa.installment_id
     ), balances AS (
       SELECT c.*,
         LEAST(c.principal_amount, COALESCE(p.principal_paid, 0)) +
           LEAST(c.interest_amount, COALESCE(p.interest_paid, 0)) AS paid,
         GREATEST(c.principal_amount - COALESCE(p.principal_paid, 0), 0) +
           GREATEST(c.interest_amount - COALESCE(p.interest_paid, 0), 0) AS outstanding,
         pp.payment_ids AS pending_payment_ids,
         COALESCE(pp.pending_amount, 0) AS pending_amount
       FROM candidates c
       LEFT JOIN confirmed_payments p ON p.company_id = c.company_id AND p.loan_id = c.loan_id AND p.installment_id = c.installment_id
       LEFT JOIN pending_payments pp ON pp.company_id = c.company_id AND pp.loan_id = c.loan_id AND pp.installment_id = c.installment_id
     ), overdue AS (
       SELECT * FROM balances WHERE outstanding > 0
     ), loan_groups AS (
       SELECT loan_id, customer_id, loan_code, loan_status, currency, first_names, last_names, business_name,
         phone,
         MIN(due_date) AS first_due_date, SUM(outstanding) AS overdue_amount,
         MAX(GREATEST(today - due_date, 0)) AS days_overdue,
         BOOL_OR(due_date BETWEEN $3::date AND $2::date) AS has_due_date_in_filter,
         json_agg(json_build_object(
           'id', installment_id, 'installmentNumber', installment_number, 'dueDate', due_date::text,
           'amount', ROUND(total_amount, 2)::text, 'paidAmount', ROUND(paid, 2)::text,
           'outstandingAmount', ROUND(outstanding, 2)::text, 'daysOverdue', GREATEST(today - due_date, 0),
           'approvalStatus', CASE WHEN pending_payment_ids IS NULL THEN NULL ELSE 'PENDING_APPROVAL' END,
           'pendingPaymentIds', COALESCE(pending_payment_ids, '[]'::json),
           'pendingAmount', ROUND(pending_amount, 2)::text
         ) ORDER BY due_date, installment_number, installment_id) AS installments
       FROM overdue
       GROUP BY loan_id, customer_id, loan_code, loan_status, currency, first_names, last_names, business_name,
         phone
     )
     SELECT (SELECT COUNT(*)::text FROM loan_groups) AS total, today.today::text AS "asOf", page.*
     FROM current_date_lima today
     LEFT JOIN LATERAL (
       SELECT loan_id AS id, customer_id AS "customerId", loan_code AS code, loan_status AS status,
         currency, first_names AS "firstNames", last_names AS "lastNames", business_name AS "businessName",
         phone,
         ROUND(overdue_amount, 2)::text AS "overdueAmount", days_overdue AS "daysOverdue",
         installments AS "overdueInstallments",
         COALESCE((
          SELECT json_agg(json_build_object(
            'id', f.id,
            'installmentId', f.installment_id,
            'installmentNumber', li.installment_number,
            'contactResult', f.contact_result,
            'commitmentDate', f.commitment_date::text,
            'notes', f.notes,
            'createdAt', f.created_at,
            'createdByUserId', f.created_by_user_id,
            'createdByName', u.full_name
          ) ORDER BY f.created_at DESC, f.id DESC)
          FROM installment_follow_ups f
          JOIN loan_installments li ON li.company_id = f.company_id AND li.loan_id = f.loan_id AND li.id = f.installment_id
          JOIN users u ON u.company_id = f.company_id AND u.id = f.created_by_user_id
          WHERE f.company_id = $1 AND f.loan_id = loan_groups.loan_id
            AND f.installment_id IN (SELECT installment_id FROM overdue WHERE overdue.loan_id = loan_groups.loan_id)
        ), '[]'::json) AS "followUps",
         first_due_date, has_due_date_in_filter
       FROM loan_groups ORDER BY has_due_date_in_filter DESC, first_due_date, loan_id LIMIT $4 OFFSET $5
     ) page ON TRUE
     ORDER BY page.has_due_date_in_filter DESC, page.first_due_date, page.id`,
    [companyId, input.date ?? input.to, input.date ?? input.from, input.limit, (input.page - 1) * input.limit, input.dueOnly]
  );
  const total = Number(result.rows[0].total);
  return {
    asOf: result.rows[0].asOf,
    data: result.rows.filter(row => row.id !== null).map(({ total: _total, asOf: _asOf, first_due_date: _firstDueDate, has_due_date_in_filter: _hasDueDateInFilter, ...loan }) => loan),
    pagination: { page: input.page, limit: input.limit, total, totalPages: Math.ceil(total / input.limit) }
  };
}