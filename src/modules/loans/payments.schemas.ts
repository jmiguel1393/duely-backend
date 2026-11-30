import { z } from 'zod';

export const paymentParamsSchema = z.object({
  loanId: z.string().uuid(),
  installmentId: z.string().uuid()
});

export const paymentApprovalParamsSchema = z.object({ paymentId: z.string().uuid() });
export const rejectPaymentSchema = z.object({ reason: z.string().trim().min(1).max(5000) }).strict();

const positiveInteger = z.string().regex(/^[1-9]\d*$/).transform(Number);

export const listPendingPaymentsSchema = z.object({
  page: positiveInteger.pipe(z.number().int().max(1000000)).default(1),
  limit: positiveInteger.pipe(z.number().int().max(100)).default(20)
}).strict();

export type ListPendingPaymentsInput = z.infer<typeof listPendingPaymentsSchema>;

export const createPaymentSchema = z.object({
  paymentId: z.string().uuid(),
  amount: z.number().positive().max(999999999999.99).multipleOf(0.01),
  paymentMethod: z.enum(['CASH', 'BANK_TRANSFER', 'YAPE', 'PLIN', 'DEPOSIT', 'OTHER']),
  reference: z.string().trim().min(1).max(100).nullable().optional(),
  observations: z.string().trim().max(5000).nullable().optional()
}).strict();

export type CreatePaymentInput = z.infer<typeof createPaymentSchema>;