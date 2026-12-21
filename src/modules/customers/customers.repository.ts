import { randomUUID } from 'node:crypto';
import { pool } from '../../infrastructure/database/connection.js';
import type { CreateCustomerInput, ListCustomersInput, UpdateCustomerInput } from './customers.schemas.js';

const customerColumns = `id, company_id AS "companyId", code,
  first_names AS "firstNames", last_names AS "lastNames",
  business_name AS "businessName", phone, address, status,
  created_at AS "createdAt", updated_at AS "updatedAt"`;

export async function listCustomers(companyId: string, input: ListCustomersInput) {
  const result = await pool.query(
    `WITH filtered AS (
       SELECT * FROM customers
       WHERE company_id = $1
            AND ($2::text = '' OR POSITION(LOWER($2) IN LOWER(code)) > 0
              OR POSITION(LOWER($2) IN LOWER(first_names || ' ' || last_names)) > 0
              OR POSITION(LOWER($2) IN LOWER(COALESCE(business_name, ''))) > 0)
         AND (NOT $5::boolean OR NOT EXISTS (
           SELECT 1 FROM loans
           WHERE loans.company_id = customers.company_id
             AND loans.customer_id = customers.id
         ))
     ), paged AS (
       SELECT * FROM filtered
       ORDER BY created_at DESC, id
       LIMIT $3 OFFSET $4
     ), loan_counts AS (
       SELECT loans.customer_id, COUNT(*)::text AS count
       FROM loans
       INNER JOIN paged ON paged.company_id = loans.company_id
         AND paged.id = loans.customer_id
       GROUP BY loans.customer_id
     )
     SELECT page.*, counts.total, COALESCE(loan_counts.count, '0') AS "loansCount"
     FROM (SELECT COUNT(*)::text AS total FROM filtered) counts
     LEFT JOIN LATERAL (
       SELECT ${customerColumns} FROM paged
     ) page ON TRUE
     LEFT JOIN loan_counts ON loan_counts.customer_id = page.id
     ORDER BY page."createdAt" DESC, page.id`,
    [companyId, input.search ?? '', input.limit, (input.page - 1) * input.limit, input.withoutLoan]
  );
  const total = Number(result.rows[0].total);
  const data = result.rows
    .filter(row => row.id !== null)
    .map(({ total: _total, loansCount, ...customer }) => ({
      ...customer,
      loansCount: Number(loansCount)
    }));
  return {
    data,
    total,
    pagination: {
      page: input.page,
      limit: input.limit,
      total,
      totalPages: Math.ceil(total / input.limit)
    }
  };
}

export async function createCustomer(companyId: string, input: CreateCustomerInput) {
  const code = input.code ?? `CLI-${randomUUID().toUpperCase()}`;
  const result = await pool.query(
    `INSERT INTO customers (company_id, code, first_names, last_names, business_name, phone, address)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING ${customerColumns}`,
    [companyId, code, input.firstNames, input.lastNames,
      input.businessName ?? null, input.phone ?? null, input.address ?? null]
  );
  return result.rows[0];
}

export async function updateCustomer(
  companyId: string,
  customerId: string,
  input: UpdateCustomerInput
) {
  const columnNames: Record<keyof UpdateCustomerInput, string> = {
    code: 'code',
    firstNames: 'first_names',
    lastNames: 'last_names',
    businessName: 'business_name',
    phone: 'phone',
    address: 'address',
    status: 'status'
  };
  const values: unknown[] = [companyId, customerId];
  const assignments = (Object.keys(input) as (keyof UpdateCustomerInput)[]).map(key => {
    values.push(input[key]);
    return `${columnNames[key]} = $${values.length}`;
  });
  const result = await pool.query(
    `UPDATE customers SET ${assignments.join(', ')}, updated_at = NOW()
     WHERE company_id = $1 AND id = $2
     RETURNING ${customerColumns}`,
    values
  );
  return result.rows[0] ?? null;
}

export async function deactivateCustomer(companyId: string, customerId: string) {
  const result = await pool.query(
    `UPDATE customers SET status = 'INACTIVE', updated_at = NOW()
     WHERE company_id = $1 AND id = $2
     RETURNING ${customerColumns}`,
    [companyId, customerId]
  );
  return result.rows[0] ?? null;
}