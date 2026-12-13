import { pool } from '../../infrastructure/database/connection.js';

export interface CollectionReportRow {
  customerName: string;
  installmentNumber: number;
  installmentAmount: string;
  paidAmount: string;
  dueDate: string;
  status: 'PAID' | 'PENDING';
  punctuality: 'EARLY' | null;
  paymentDate: string | null;
}

export async function listCollectionsDueBetween(companyId: string, from: string, to: string): Promise<CollectionReportRow[]> {
  const result = await pool.query<CollectionReportRow>(
    `WITH due AS (
       SELECT li.company_id, li.loan_id, li.id AS installment_id, li.installment_number,
         li.principal_amount, li.interest_amount, li.total_amount, li.due_date,
         c.first_names, c.last_names
       FROM loan_installments li
       JOIN loans l ON l.company_id = li.company_id AND l.id = li.loan_id
       JOIN customers c ON c.company_id = l.company_id AND c.id = l.customer_id
       WHERE li.company_id = $1 AND li.due_date BETWEEN $2::date AND $3::date AND li.status <> 'CANCELLED'
         AND l.status IN ('ACTIVE', 'OVERDUE', 'PAID') AND l.disbursement_date IS NOT NULL
     ), running AS (
       SELECT pa.installment_id, p.payment_date, pa.principal_amount, pa.interest_amount,
         SUM(pa.principal_amount) OVER payment_order AS principal_paid,
         SUM(pa.interest_amount) OVER payment_order AS interest_paid
       FROM payment_allocations pa
       JOIN due d ON d.company_id = pa.company_id AND d.loan_id = pa.loan_id AND d.installment_id = pa.installment_id
       JOIN payments p ON p.company_id = pa.company_id AND p.id = pa.payment_id AND p.loan_id = pa.loan_id
         AND p.status = 'CONFIRMED' AND p.payment_date <= NOW()
       WINDOW payment_order AS (PARTITION BY pa.installment_id ORDER BY p.payment_date, p.id
         ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
     ), balances AS (
       SELECT d.company_id, d.loan_id, d.installment_id, d.installment_number, d.principal_amount,
         d.interest_amount, d.total_amount, d.due_date, d.first_names, d.last_names,
         COALESCE(SUM(r.principal_amount), 0) AS principal_paid,
         COALESCE(SUM(r.interest_amount), 0) AS interest_paid,
         MAX(r.payment_date) AS last_payment_at,
         MIN(r.payment_date) FILTER (
           WHERE r.principal_paid >= d.principal_amount AND r.interest_paid >= d.interest_amount
         ) AS completed_at
       FROM due d
       LEFT JOIN running r ON r.installment_id = d.installment_id
       GROUP BY d.company_id, d.loan_id, d.installment_id, d.installment_number, d.principal_amount,
         d.interest_amount, d.total_amount, d.due_date, d.first_names, d.last_names
     )
     SELECT first_names || ' ' || last_names AS "customerName",
       installment_number AS "installmentNumber",
       ROUND(total_amount, 2)::text AS "installmentAmount",
       ROUND(LEAST(principal_amount, principal_paid) + LEAST(interest_amount, interest_paid), 2)::text AS "paidAmount",
       due_date::text AS "dueDate",
       CASE WHEN principal_paid >= principal_amount AND interest_paid >= interest_amount
         THEN 'PAID' ELSE 'PENDING' END AS status,
       CASE WHEN completed_at IS NOT NULL
         AND (completed_at AT TIME ZONE 'America/Lima')::date < due_date THEN 'EARLY' END AS punctuality,
       (last_payment_at AT TIME ZONE 'America/Lima')::date::text AS "paymentDate"
     FROM balances
     ORDER BY due_date, last_names, first_names, installment_number, installment_id`,
    [companyId, from, to]
  );
  return result.rows;
}

export function listCollectionsDueOn(companyId: string, date: string): Promise<CollectionReportRow[]> {
  return listCollectionsDueBetween(companyId, date, date);
}
