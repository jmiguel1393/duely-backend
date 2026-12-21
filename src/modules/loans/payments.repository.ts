import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';

import { pool } from '../../infrastructure/database/connection.js';
import type { CreatePaymentInput, ListPaymentsInput, ListPendingPaymentsInput, SettleLoanInput, UpdatePendingPaymentInput } from './payments.schemas.js';

export async function listPendingPayments(companyId: string, input: ListPendingPaymentsInput) {
  const result = await pool.query(
    `WITH filtered AS (
       SELECT p.id, p.loan_id AS "loanId", l.code AS "loanCode", p.customer_id AS "customerId",
         c.first_names AS "firstNames", c.last_names AS "lastNames", pa.installment_id AS "installmentId",
         li.installment_number AS "installmentNumber", li.due_date::text AS "dueDate", li.total_amount::text AS "installmentTotalAmount", p.amount::text AS amount,
         p.payment_method AS "paymentMethod", p.reference, p.observations, p.payment_date AS "paymentDate",
         p.received_by_user_id AS "receivedByUserId", u.full_name AS "receivedByName", p.status
       FROM payments p
       JOIN loans l ON l.company_id = p.company_id AND l.id = p.loan_id
       JOIN customers c ON c.company_id = p.company_id AND c.id = p.customer_id
       JOIN users u ON u.company_id = p.company_id AND u.id = p.received_by_user_id
       JOIN payment_allocations pa ON pa.company_id = p.company_id AND pa.payment_id = p.id AND pa.loan_id = p.loan_id
       JOIN loan_installments li ON li.company_id = pa.company_id AND li.loan_id = pa.loan_id AND li.id = pa.installment_id
       WHERE p.company_id = $1 AND p.status = 'PENDING'
     )
     SELECT (SELECT COUNT(*)::text FROM filtered) AS total, page.*
     FROM (SELECT 1) anchor
     LEFT JOIN LATERAL (
       SELECT * FROM filtered ORDER BY "paymentDate", id LIMIT $2 OFFSET $3
     ) page ON TRUE
     ORDER BY page."paymentDate", page.id`,
    [companyId, input.limit, (input.page - 1) * input.limit]
  );
  const total = Number(result.rows[0].total);
  return {
    data: result.rows.filter(row => row.id !== null).map(({ total: _total, ...payment }) => payment),
    pagination: { page: input.page, limit: input.limit, total, totalPages: Math.ceil(total / input.limit) }
  };
}

async function getPaymentBalance(client: PoolClient, companyId: string, loanId: string, installmentId: string, amount: string | number) {
  const result = await client.query(
    `WITH paid AS (
       SELECT COALESCE(SUM(pa.principal_amount), 0) AS principal,
              COALESCE(SUM(pa.interest_amount), 0) AS interest,
              COALESCE(BOOL_OR(p.payment_date > statement_timestamp()), false) AS has_future_payment
       FROM payment_allocations pa
       JOIN payments p ON p.company_id = pa.company_id AND p.id = pa.payment_id AND p.loan_id = pa.loan_id
       WHERE pa.company_id = $1 AND pa.loan_id = $2 AND pa.installment_id = $3 AND p.status = 'CONFIRMED'
     ), remaining AS (
       SELECT GREATEST(li.principal_amount - paid.principal, 0) AS principal,
              GREATEST(li.interest_amount - paid.interest, 0) AS interest, paid.has_future_payment
       FROM loan_installments li CROSS JOIN paid
       WHERE li.company_id = $1 AND li.loan_id = $2 AND li.id = $3
     )
     SELECT (principal + interest)::text AS total,
       $4::numeric <= principal + interest AS fits, (principal + interest = 0) AS settled, has_future_payment,
       LEAST($4::numeric, interest)::text AS interest_allocation,
       ($4::numeric - LEAST($4::numeric, interest))::text AS principal_allocation
     FROM remaining`,
    [companyId, loanId, installmentId, amount]
  );
  return result.rows[0];
}

async function findExistingPayment(
  client: PoolClient,
  companyId: string,
  userId: string,
  loanId: string,
  installmentId: string,
  input: CreatePaymentInput
) {
  const result = await client.query(
    `SELECT p.id, p.loan_id AS "loanId", p.customer_id AS "customerId",
       pa.installment_id AS "installmentId", p.amount::text AS amount,
       pa.principal_amount::text AS "principalAmount", pa.interest_amount::text AS "interestAmount",
       p.payment_method AS "paymentMethod", p.reference, p.observations,
      p.payment_date AS "paymentDate", p.status, p.approved_at AS "approvedAt",
      p.approved_by_user_id AS "approvedByUserId",
       li.paid_amount::text AS "installmentPaidAmount",
       (li.total_amount - li.paid_amount)::text AS "installmentOutstandingAmount",
       li.status AS "installmentStatus", l.status AS "loanStatus",
       (p.company_id = $2 AND p.received_by_user_id = $3 AND p.loan_id = $4
        AND pa.installment_id = $5 AND p.amount = $6::numeric AND p.payment_method = $7
        AND p.reference IS NOT DISTINCT FROM $8 AND p.observations IS NOT DISTINCT FROM $9
        AND p.status IN ('PENDING', 'CONFIRMED')
        AND (SELECT COUNT(*) FROM payment_allocations all_pa
             WHERE all_pa.company_id = p.company_id AND all_pa.payment_id = p.id) = 1) AS matches
     FROM payments p
     LEFT JOIN payment_allocations pa ON pa.company_id = p.company_id AND pa.payment_id = p.id
       AND pa.loan_id = p.loan_id AND pa.installment_id = $5
     LEFT JOIN loan_installments li ON li.company_id = pa.company_id AND li.loan_id = pa.loan_id AND li.id = pa.installment_id
     LEFT JOIN loans l ON l.company_id = p.company_id AND l.id = p.loan_id
     WHERE p.id = $1`,
    [input.paymentId, companyId, userId, loanId, installmentId, input.amount,
      input.paymentMethod, input.reference ?? null, input.observations ?? null]
  );
  return result.rows[0] ?? null;
}

export async function createInstallmentPayment(
  companyId: string,
  userId: string,
  loanId: string,
  installmentId: string,
  input: CreatePaymentInput
) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const loanResult = await client.query(
      `SELECT customer_id, status, disbursement_date,
        disbursement_date <= (statement_timestamp() AT TIME ZONE 'America/Lima')::date AS disbursed
       FROM loans WHERE company_id = $1 AND id = $2 FOR UPDATE`,
      [companyId, loanId]
    );
    if (!loanResult.rowCount) {
      await client.query('ROLLBACK');
      return { kind: 'not_found' as const };
    }
    const installmentResult = await client.query(
      `SELECT id, status FROM loan_installments
       WHERE company_id = $1 AND loan_id = $2 AND id = $3 FOR UPDATE`,
      [companyId, loanId, installmentId]
    );
    if (!installmentResult.rowCount) {
      await client.query('ROLLBACK');
      return { kind: 'not_found' as const };
    }

    const existing = await findExistingPayment(client, companyId, userId, loanId, installmentId, input);
    if (existing) {
      await client.query('COMMIT');
      if (!existing.matches) return { kind: 'conflict' as const, message: 'El identificador del pago ya está en uso.' };
      const { matches: _matches, ...payment } = existing;
      return { kind: 'created' as const, payment, replayed: true };
    }

    const loan = loanResult.rows[0];
    if (loan.status === 'PAID') {
      await client.query('ROLLBACK');
      return { kind: 'conflict' as const, message: 'El préstamo ya está pagado.' };
    }
    if (loan.status === 'CANCELLED') {
      await client.query('ROLLBACK');
      return { kind: 'conflict' as const, message: 'El préstamo está cancelado y no admite pagos.' };
    }
    if (!['ACTIVE', 'OVERDUE'].includes(loan.status) || !loan.disbursed) {
      await client.query('ROLLBACK');
      return { kind: 'conflict' as const, message: 'El préstamo debe estar activo y desembolsado para registrar pagos.' };
    }
    if (installmentResult.rows[0].status === 'CANCELLED') {
      await client.query('ROLLBACK');
      return { kind: 'conflict' as const, message: 'La cuota está cancelada y no admite pagos.' };
    }

    const amounts = await getPaymentBalance(client, companyId, loanId, installmentId, input.amount);
    if (amounts.has_future_payment) {
      await client.query('ROLLBACK');
      return { kind: 'conflict' as const, message: 'La cuota tiene pagos confirmados con fecha futura; revísalos antes de registrar otro pago.' };
    }
    if (amounts.settled) {
      await client.query('ROLLBACK');
      return { kind: 'conflict' as const, message: 'La cuota ya está pagada.' };
    }
    if (!amounts.fits) {
      await client.query('ROLLBACK');
      return { kind: 'conflict' as const, message: `El pago excede el saldo pendiente de ${amounts.total}.` };
    }

    const inserted = await client.query(
      `INSERT INTO payments (id, company_id, loan_id, customer_id, amount, payment_method, reference, observations, received_by_user_id, payment_date, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, clock_timestamp(), 'PENDING')
       ON CONFLICT (id) DO NOTHING RETURNING id`,
      [input.paymentId, companyId, loanId, loan.customer_id, input.amount, input.paymentMethod,
        input.reference ?? null, input.observations ?? null, userId]
    );
    if (!inserted.rowCount) {
      const raced = await findExistingPayment(client, companyId, userId, loanId, installmentId, input);
      await client.query('COMMIT');
      if (raced?.isLate) return { kind: 'conflict' as const, message: 'El pago está retrasado y no se puede modificar.' };
      if (!raced?.matches) return { kind: 'conflict' as const, message: 'El identificador del pago ya está en uso.' };
      const { matches: _matches, ...payment } = raced;
      return { kind: 'created' as const, payment, replayed: true };
    }
    await client.query(
      `INSERT INTO payment_allocations (company_id, payment_id, loan_id, installment_id, principal_amount, interest_amount)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [companyId, input.paymentId, loanId, installmentId, amounts.principal_allocation, amounts.interest_allocation]
    );
    const payment = await findExistingPayment(client, companyId, userId, loanId, installmentId, input);
    if (!payment?.matches) throw new Error('No se pudo recuperar el pago registrado.');
    await client.query('COMMIT');
    const { matches: _matches, ...createdPayment } = payment;
    return { kind: 'created' as const, payment: createdPayment, replayed: false };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function approveInstallmentPayment(companyId: string, approverId: string, paymentId: string) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const target = await client.query(
      `SELECT p.loan_id, pa.installment_id
       FROM payments p
       JOIN payment_allocations pa ON pa.company_id = p.company_id AND pa.payment_id = p.id AND pa.loan_id = p.loan_id
       WHERE p.company_id = $1 AND p.id = $2
         AND (SELECT COUNT(*) FROM payment_allocations all_pa
              WHERE all_pa.company_id = p.company_id AND all_pa.payment_id = p.id) = 1`,
      [companyId, paymentId]
    );
    if (!target.rowCount) {
      await client.query('ROLLBACK');
      return { kind: 'not_found' as const };
    }
    const { loan_id: loanId, installment_id: installmentId } = target.rows[0];
    const loan = await client.query(
      `SELECT status, disbursement_date <= (statement_timestamp() AT TIME ZONE 'America/Lima')::date AS disbursed
       FROM loans WHERE company_id = $1 AND id = $2 FOR UPDATE`, [companyId, loanId]
    );
    const installment = await client.query(
      `SELECT status FROM loan_installments WHERE company_id = $1 AND loan_id = $2 AND id = $3 FOR UPDATE`,
      [companyId, loanId, installmentId]
    );
    const payment = await client.query(
      `SELECT id, amount::text, status, approved_at, approved_by_user_id
       FROM payments WHERE company_id = $1 AND loan_id = $2 AND id = $3 FOR UPDATE`,
      [companyId, loanId, paymentId]
    );
    if (!loan.rowCount || !installment.rowCount || !payment.rowCount) {
      await client.query('ROLLBACK');
      return { kind: 'not_found' as const };
    }
    if (payment.rows[0].status === 'CONFIRMED' && payment.rows[0].approved_at) {
      const current = await getApprovedPayment(client, companyId, paymentId);
      await client.query('COMMIT');
      return { kind: 'approved' as const, payment: current, replayed: true };
    }
    if (payment.rows[0].status !== 'PENDING') {
      await client.query('ROLLBACK');
      return { kind: 'conflict' as const, message: 'El pago no está pendiente de aprobación.' };
    }
    if (!['ACTIVE', 'OVERDUE'].includes(loan.rows[0].status) || !loan.rows[0].disbursed || installment.rows[0].status === 'CANCELLED') {
      await client.query('ROLLBACK');
      return { kind: 'conflict' as const, message: 'El préstamo debe estar activo y desembolsado y la cuota no debe estar cancelada.' };
    }
    const amounts = await getPaymentBalance(client, companyId, loanId, installmentId, payment.rows[0].amount);
    if (amounts.has_future_payment) {
      await client.query('ROLLBACK');
      return { kind: 'conflict' as const, message: 'La cuota tiene pagos confirmados con fecha futura; revísalos antes de aprobar.' };
    }
    if (!amounts.fits) {
      await client.query('ROLLBACK');
      return { kind: 'conflict' as const, message: `El pago excede el saldo pendiente actual de ${amounts.total}.` };
    }
    await client.query(
      `UPDATE payment_allocations SET principal_amount = $4, interest_amount = $5
       WHERE company_id = $1 AND payment_id = $2 AND installment_id = $3`,
      [companyId, paymentId, installmentId, amounts.principal_allocation, amounts.interest_allocation]
    );
    await client.query(
      `UPDATE payments SET status = 'CONFIRMED', approved_at = clock_timestamp(), approved_by_user_id = $3, updated_at = NOW()
       WHERE company_id = $1 AND id = $2`, [companyId, paymentId, approverId]
    );
    await client.query(
      `UPDATE loan_installments SET paid_amount = total_amount - ($4::numeric - $5::numeric),
       status = CASE WHEN $4::numeric = $5::numeric THEN 'PAID' ELSE 'PARTIAL' END, updated_at = NOW()
       WHERE company_id = $1 AND loan_id = $2 AND id = $3`,
      [companyId, loanId, installmentId, amounts.total, payment.rows[0].amount]
    );
    await client.query(
      `WITH balances AS (
         SELECT li.due_date,
           GREATEST(li.principal_amount - COALESCE(SUM(pa.principal_amount) FILTER (WHERE p.status = 'CONFIRMED' AND p.payment_date <= statement_timestamp()), 0), 0) +
           GREATEST(li.interest_amount - COALESCE(SUM(pa.interest_amount) FILTER (WHERE p.status = 'CONFIRMED' AND p.payment_date <= statement_timestamp()), 0), 0) AS remaining
         FROM loan_installments li
         LEFT JOIN payment_allocations pa ON pa.company_id = li.company_id AND pa.loan_id = li.loan_id AND pa.installment_id = li.id
         LEFT JOIN payments p ON p.company_id = pa.company_id AND p.id = pa.payment_id AND p.loan_id = pa.loan_id
         WHERE li.company_id = $1 AND li.loan_id = $2 AND li.status <> 'CANCELLED'
         GROUP BY li.id
       )
       UPDATE loans SET status = CASE
         WHEN NOT EXISTS (SELECT 1 FROM balances WHERE remaining > 0) THEN 'PAID'
         WHEN EXISTS (SELECT 1 FROM balances WHERE remaining > 0 AND due_date < (statement_timestamp() AT TIME ZONE 'America/Lima')::date) THEN 'OVERDUE'
         ELSE 'ACTIVE' END, updated_at = NOW()
       WHERE company_id = $1 AND id = $2`, [companyId, loanId]
    );
    const current = await getApprovedPayment(client, companyId, paymentId);
    await client.query('COMMIT');
    return { kind: 'approved' as const, payment: current, replayed: false };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function approveInstallmentPayments(
  companyId: string,
  approverId: string,
  paymentIds: string[]
) {
  const results = [];

  for (const paymentId of paymentIds) {
    const result = await approveInstallmentPayment(companyId, approverId, paymentId);

    if (result.kind === 'not_found') {
      results.push({ paymentId, status: 'NOT_FOUND' as const });
    } else if (result.kind === 'conflict') {
      results.push({ paymentId, status: 'CONFLICT' as const, message: result.message });
    } else {
      results.push({
        paymentId,
        status: result.replayed ? 'ALREADY_APPROVED' as const : 'APPROVED' as const,
        payment: { ...result.payment, allocationStatus: 'FINAL' },
        replayed: result.replayed
      });
    }
  }

  return {
    approvedCount: results.filter(result => result.status === 'APPROVED').length,
    alreadyApprovedCount: results.filter(result => result.status === 'ALREADY_APPROVED').length,
    conflictCount: results.filter(result => result.status === 'CONFLICT').length,
    notFoundCount: results.filter(result => result.status === 'NOT_FOUND').length,
    results
  };
}

export async function rejectPendingPayment(companyId: string, userId: string, paymentId: string, reason: string) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query(
      `SELECT id, status, voided_by_user_id, void_reason, approved_at
       FROM payments WHERE company_id = $1 AND id = $2 FOR UPDATE`, [companyId, paymentId]
    );
    if (!existing.rowCount) {
      await client.query('ROLLBACK');
      return { kind: 'not_found' as const };
    }
    const payment = existing.rows[0];
    if (payment.status === 'VOIDED' && payment.approved_at === null && payment.voided_by_user_id === userId && payment.void_reason === reason) {
      const current = await getRejectedPayment(client, companyId, paymentId);
      await client.query('COMMIT');
      return { kind: 'rejected' as const, payment: current, replayed: true };
    }
    if (payment.status !== 'PENDING') {
      await client.query('ROLLBACK');
      return { kind: 'conflict' as const };
    }
    const updated = await client.query(
      `UPDATE payments SET status = 'VOIDED', voided_at = clock_timestamp(),
         voided_by_user_id = $3, void_reason = $4, updated_at = NOW()
       WHERE company_id = $1 AND id = $2
       RETURNING id, status, voided_at AS "voidedAt", voided_by_user_id AS "voidedByUserId", void_reason AS "voidReason"`,
      [companyId, paymentId, userId, reason]
    );
    await client.query('COMMIT');
    return { kind: 'rejected' as const, payment: updated.rows[0], replayed: false };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function getRejectedPayment(client: PoolClient, companyId: string, paymentId: string) {
  const result = await client.query(
    `SELECT id, status, voided_at AS "voidedAt", voided_by_user_id AS "voidedByUserId", void_reason AS "voidReason"
     FROM payments WHERE company_id = $1 AND id = $2`, [companyId, paymentId]
  );
  return result.rows[0];
}

async function getApprovedPayment(client: PoolClient, companyId: string, paymentId: string) {
  const result = await client.query(
    `SELECT p.id, p.loan_id AS "loanId", p.customer_id AS "customerId", pa.installment_id AS "installmentId",
       p.amount::text AS amount, pa.principal_amount::text AS "principalAmount", pa.interest_amount::text AS "interestAmount",
       p.payment_method AS "paymentMethod", p.reference, p.observations, p.payment_date AS "paymentDate", p.status,
       p.approved_at AS "approvedAt", p.approved_by_user_id AS "approvedByUserId",
       li.paid_amount::text AS "installmentPaidAmount", (li.total_amount - li.paid_amount)::text AS "installmentOutstandingAmount",
       li.status AS "installmentStatus", l.status AS "loanStatus"
     FROM payments p
     JOIN payment_allocations pa ON pa.company_id = p.company_id AND pa.payment_id = p.id AND pa.loan_id = p.loan_id
     JOIN loan_installments li ON li.company_id = pa.company_id AND li.loan_id = pa.loan_id AND li.id = pa.installment_id
     JOIN loans l ON l.company_id = p.company_id AND l.id = p.loan_id
     WHERE p.company_id = $1 AND p.id = $2`, [companyId, paymentId]
  );
  return result.rows[0];
}

export async function listPayments(companyId: string, input: ListPaymentsInput) {
  const result = await pool.query(
    `WITH filtered AS (
       SELECT p.id, p.loan_id AS "loanId", l.code AS "loanCode",
         p.customer_id AS "customerId", c.first_names AS "firstNames", c.last_names AS "lastNames",
         c.business_name AS "businessName", c.phone,
         pa.installment_id AS "installmentId", li.installment_number AS "installmentNumber",
         li.due_date::text AS "dueDate", li.total_amount::text AS "installmentTotalAmount", p.amount::text AS amount,
         pa.principal_amount::text AS "principalAmount", pa.interest_amount::text AS "interestAmount",
         p.payment_method AS "paymentMethod", p.reference, p.observations,
         p.payment_date AS "paymentDate", p.status,
         p.received_by_user_id AS "receivedByUserId", received.full_name AS "receivedByName",
         p.approved_at AS "approvedAt", p.approved_by_user_id AS "approvedByUserId",
         approver.full_name AS "approvedByName",
         p.voided_at AS "voidedAt", p.voided_by_user_id AS "voidedByUserId",
         voider.full_name AS "voidedByName", p.void_reason AS "voidReason"
       FROM payments p
       JOIN loans l ON l.company_id = p.company_id AND l.id = p.loan_id
       JOIN customers c ON c.company_id = p.company_id AND c.id = p.customer_id
       JOIN users received ON received.company_id = p.company_id AND received.id = p.received_by_user_id
       JOIN payment_allocations pa ON pa.company_id = p.company_id AND pa.payment_id = p.id AND pa.loan_id = p.loan_id
       JOIN loan_installments li ON li.company_id = pa.company_id AND li.loan_id = pa.loan_id AND li.id = pa.installment_id
       LEFT JOIN users approver ON approver.company_id = p.company_id AND approver.id = p.approved_by_user_id
       LEFT JOIN users voider ON voider.company_id = p.company_id AND voider.id = p.voided_by_user_id
       WHERE p.company_id = $1
         AND ($2::text IS NULL OR p.status = $2)
         AND ($3::text IS NULL OR p.payment_method = $3)
         AND ($4::text = '' OR p.id::text ILIKE '%' || $4 || '%'
           OR l.code ILIKE '%' || $4 || '%'
           OR (c.first_names || ' ' || c.last_names) ILIKE '%' || $4 || '%'
           OR COALESCE(c.business_name, '') ILIKE '%' || $4 || '%'
           OR COALESCE(p.reference, '') ILIKE '%' || $4 || '%')
         AND ($5::date IS NULL OR p.payment_date::date >= $5::date)
         AND ($6::date IS NULL OR p.payment_date::date <= $6::date)
     )
     SELECT (SELECT COUNT(*)::text FROM filtered) AS total, page.*
     FROM (SELECT 1) anchor
     LEFT JOIN LATERAL (
       SELECT * FROM filtered
       ORDER BY "paymentDate" DESC, id DESC
       LIMIT $7 OFFSET $8
     ) page ON TRUE
     ORDER BY page."paymentDate" DESC, page.id DESC`,
    [companyId, input.status ?? null, input.paymentMethod ?? null, input.search ?? '',
      input.from ?? null, input.to ?? null, input.limit, (input.page - 1) * input.limit]
  );
  const total = Number(result.rows[0].total);
  return {
    data: result.rows.filter(row => row.id !== null).map(({ total: _total, ...payment }) => payment),
    pagination: { page: input.page, limit: input.limit, total, totalPages: Math.ceil(total / input.limit) }
  };
}

export async function settleLoan(companyId: string, adminId: string, loanId: string, input: SettleLoanInput) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const loan = await client.query(
      `SELECT customer_id, status, disbursement_date,
         disbursement_date <= (statement_timestamp() AT TIME ZONE 'America/Lima')::date AS disbursed
       FROM loans WHERE company_id = $1 AND id = $2 FOR UPDATE`,
      [companyId, loanId]
    );
    if (!loan.rowCount) {
      await client.query('ROLLBACK');
      return { kind: 'not_found' as const };
    }
    if (loan.rows[0].status === 'PAID') {
      await client.query('ROLLBACK');
      return { kind: 'conflict' as const, message: 'El préstamo ya está liquidado.' };
    }
    if (loan.rows[0].status === 'CANCELLED' || !loan.rows[0].disbursed || !['ACTIVE', 'OVERDUE'].includes(loan.rows[0].status)) {
      await client.query('ROLLBACK');
      return { kind: 'conflict' as const, message: 'El préstamo no está disponible para liquidación.' };
    }

    const blocked = await client.query(
      `SELECT 1
       FROM payments p
       JOIN payment_allocations pa ON pa.company_id = p.company_id AND pa.loan_id = p.loan_id AND pa.payment_id = p.id
       WHERE p.company_id = $1 AND p.loan_id = $2
         AND (p.status = 'PENDING' OR (p.status = 'CONFIRMED' AND p.payment_date > statement_timestamp()))
       LIMIT 1`,
      [companyId, loanId]
    );
    if (blocked.rowCount) {
      await client.query('ROLLBACK');
      return { kind: 'conflict' as const, message: 'El préstamo tiene pagos pendientes o con fecha futura.' };
    }

    const installments = await client.query(
      `WITH confirmed AS (
         SELECT pa.installment_id,
           COALESCE(SUM(pa.principal_amount), 0) AS principal_paid,
           COALESCE(SUM(pa.interest_amount), 0) AS interest_paid
         FROM payment_allocations pa
         JOIN payments p ON p.company_id = pa.company_id AND p.loan_id = pa.loan_id AND p.id = pa.payment_id
         WHERE pa.company_id = $1 AND pa.loan_id = $2
           AND p.status = 'CONFIRMED' AND p.payment_date <= statement_timestamp()
         GROUP BY pa.installment_id
       )
       SELECT li.id, li.installment_number AS "installmentNumber",
         GREATEST(li.principal_amount - COALESCE(c.principal_paid, 0), 0)::text AS "principalAmount",
         GREATEST(li.interest_amount - COALESCE(c.interest_paid, 0), 0)::text AS "interestAmount"
       FROM loan_installments li
       LEFT JOIN confirmed c ON c.installment_id = li.id
       WHERE li.company_id = $1 AND li.loan_id = $2 AND li.status <> 'CANCELLED'
         AND GREATEST(li.principal_amount - COALESCE(c.principal_paid, 0), 0) +
             GREATEST(li.interest_amount - COALESCE(c.interest_paid, 0), 0) > 0
       ORDER BY li.installment_number, li.id
       FOR UPDATE OF li`,
      [companyId, loanId]
    );
    if (!installments.rowCount) {
      await client.query('ROLLBACK');
      return { kind: 'conflict' as const, message: 'El préstamo no tiene saldo pendiente.' };
    }

    const payments = [];
    let settledAmount = 0;
    for (const installment of installments.rows) {
      const paymentId = randomUUID();
      const amount = Math.round((Number(installment.principalAmount) + Number(installment.interestAmount)) * 100);
      settledAmount += amount;
      await client.query(
        `INSERT INTO payments (
           id, company_id, loan_id, customer_id, amount, payment_method, reference, observations,
           received_by_user_id, payment_date, status, approved_at, approved_by_user_id
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, clock_timestamp(), 'CONFIRMED', clock_timestamp(), $9)`,
        [paymentId, companyId, loanId, loan.rows[0].customer_id, amount / 100,
          input.paymentMethod, input.reference ?? null, input.observations ?? null, adminId]
      );
      await client.query(
        `INSERT INTO payment_allocations (
           company_id, payment_id, loan_id, installment_id, principal_amount, interest_amount
         ) VALUES ($1, $2, $3, $4, $5, $6)`,
        [companyId, paymentId, loanId, installment.id, installment.principalAmount, installment.interestAmount]
      );
      await client.query(
        `UPDATE loan_installments SET paid_amount = total_amount, status = 'PAID', updated_at = NOW()
         WHERE company_id = $1 AND loan_id = $2 AND id = $3`,
        [companyId, loanId, installment.id]
      );
      payments.push({
        id: paymentId,
        installmentId: installment.id,
        installmentNumber: installment.installmentNumber,
        amount: (amount / 100).toFixed(2),
        status: 'CONFIRMED',
        allocationStatus: 'FINAL'
      });
    }

    await client.query(
      `UPDATE loans SET status = 'PAID', updated_at = NOW() WHERE company_id = $1 AND id = $2`,
      [companyId, loanId]
    );
    await client.query('COMMIT');
    return {
      kind: 'settled' as const,
      settlement: {
        loanId,
        status: 'PAID',
        amount: (settledAmount / 100).toFixed(2),
        payments
      }
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function updatePendingPayment(
  companyId: string,
  paymentId: string,
  input: UpdatePendingPaymentInput
) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const paymentResult = await client.query(
      `SELECT p.id, p.loan_id, p.amount::text AS amount, p.status, pa.installment_id
       FROM payments p
       JOIN payment_allocations pa ON pa.company_id = p.company_id AND pa.payment_id = p.id AND pa.loan_id = p.loan_id
       WHERE p.company_id = $1 AND p.id = $2
         AND (SELECT COUNT(*) FROM payment_allocations all_pa
              WHERE all_pa.company_id = p.company_id AND all_pa.payment_id = p.id) = 1
       FOR UPDATE OF p`,
      [companyId, paymentId]
    );
    if (!paymentResult.rowCount) {
      await client.query('ROLLBACK');
      return { kind: 'not_found' as const };
    }
    const payment = paymentResult.rows[0];
    if (payment.status !== 'PENDING') {
      await client.query('ROLLBACK');
      return { kind: 'conflict' as const, message: 'Solo se pueden editar pagos pendientes.' };
    }

    const installment = await client.query(
      `SELECT li.id, li.status, l.status AS loan_status
       FROM loan_installments li
       JOIN loans l ON l.company_id = li.company_id AND l.id = li.loan_id
       WHERE li.company_id = $1 AND li.loan_id = $2 AND li.id = $3
       FOR UPDATE OF li, l`,
      [companyId, payment.loan_id, payment.installment_id]
    );
    if (!installment.rowCount) {
      await client.query('ROLLBACK');
      return { kind: 'not_found' as const };
    }
    if (installment.rows[0].status === 'CANCELLED' || !['ACTIVE', 'OVERDUE'].includes(installment.rows[0].loan_status)) {
      await client.query('ROLLBACK');
      return { kind: 'conflict' as const, message: 'El préstamo o la cuota ya no admite cambios.' };
    }

    const amount = input.amount ?? payment.amount;
    const amounts = await getPaymentBalance(client, companyId, payment.loan_id, payment.installment_id, amount);
    if (amounts.has_future_payment) {
      await client.query('ROLLBACK');
      return { kind: 'conflict' as const, message: 'La cuota tiene pagos confirmados con fecha futura; revísalos antes de editar otro pago.' };
    }
    if (amounts.settled || !amounts.fits) {
      await client.query('ROLLBACK');
      return {
        kind: 'conflict' as const,
        message: amounts.settled ? 'La cuota ya está pagada.' : `El pago excede el saldo pendiente de ${amounts.total}.`
      };
    }

    const newPaymentId = input.paymentId ?? paymentId;
    if (newPaymentId !== paymentId) {
      const existingId = await client.query(
        `SELECT id FROM payments WHERE id = $1 LIMIT 1`,
        [newPaymentId]
      );
      if (existingId.rowCount) {
        await client.query('ROLLBACK');
        return { kind: 'conflict' as const, message: 'El identificador del pago ya está en uso.' };
      }
    }

    const assignments: string[] = [];
    const values: unknown[] = [companyId, paymentId];
    const addAssignment = (column: string, value: unknown): void => {
      values.push(value);
      assignments.push(`${column} = $${values.length}`);
    };
    if (input.paymentId !== undefined) addAssignment('id', input.paymentId);
    if (input.amount !== undefined) addAssignment('amount', input.amount);
    if (input.paymentMethod !== undefined) addAssignment('payment_method', input.paymentMethod);
    if (input.reference !== undefined) addAssignment('reference', input.reference);
    if (input.observations !== undefined) addAssignment('observations', input.observations);
    assignments.push('updated_at = NOW()');

    if (newPaymentId !== paymentId) {
      await client.query(
        `DELETE FROM payment_allocations
         WHERE company_id = $1 AND payment_id = $2 AND loan_id = $3`,
        [companyId, paymentId, payment.loan_id]
      );
    }

    await client.query(
      `UPDATE payments SET ${assignments.join(', ')}
       WHERE company_id = $1 AND id = $2 AND status = 'PENDING'`,
      values
    );

    if (newPaymentId !== paymentId) {
      await client.query(
        `INSERT INTO payment_allocations
         (company_id, payment_id, loan_id, installment_id, principal_amount, interest_amount)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [companyId, newPaymentId, payment.loan_id, payment.installment_id,
          amounts.principal_allocation, amounts.interest_allocation]
      );
    } else {
      await client.query(
        `UPDATE payment_allocations SET principal_amount = $4, interest_amount = $5
         WHERE company_id = $1 AND payment_id = $2 AND loan_id = $3`,
        [companyId, paymentId, payment.loan_id, amounts.principal_allocation, amounts.interest_allocation]
      );
    }
    const updated = await getPendingPayment(client, companyId, newPaymentId);
    await client.query('COMMIT');
    return { kind: 'updated' as const, payment: updated };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function getPendingPayment(client: PoolClient, companyId: string, paymentId: string) {
  const result = await client.query(
    `SELECT p.id, p.loan_id AS "loanId", p.customer_id AS "customerId",
       pa.installment_id AS "installmentId", p.amount::text AS amount,
       pa.principal_amount::text AS "principalAmount", pa.interest_amount::text AS "interestAmount",
       p.payment_method AS "paymentMethod", p.reference, p.observations,
       p.payment_date AS "paymentDate", p.status, p.updated_at AS "updatedAt"
     FROM payments p
     JOIN payment_allocations pa ON pa.company_id = p.company_id AND pa.payment_id = p.id AND pa.loan_id = p.loan_id
     WHERE p.company_id = $1 AND p.id = $2`,
    [companyId, paymentId]
  );
  return result.rows[0];
}