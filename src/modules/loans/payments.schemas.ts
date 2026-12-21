import { z } from 'zod';

export const paymentParamsSchema = z.object({
  loanId: z.string().uuid(),
  installmentId: z.string().uuid()
});

export const paymentApprovalParamsSchema = z.object({
  paymentId: z.string().trim().regex(/^(?:[A-Za-z0-9]{5,100}|[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[1-8][0-9A-Fa-f]{3}-[89ABab][0-9A-Fa-f]{3}-[0-9A-Fa-f]{12})$/)
});
export const rejectPaymentSchema = z.object({ reason: z.string().trim().min(1).max(5000) }).strict();

const positiveInteger = z.string().regex(/^[1-9]\d*$/).transform(Number);

export const listPendingPaymentsSchema = z.object({
  page: positiveInteger.pipe(z.number().int().max(1000000)).default(1),
  limit: positiveInteger.pipe(z.number().int().max(100)).default(20)
}).strict();

export type ListPendingPaymentsInput = z.infer<typeof listPendingPaymentsSchema>;

export const createPaymentSchema = z.object({
  paymentId: z.string().trim().regex(/^(?:[A-Za-z0-9]{5,100}|[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[1-8][0-9A-Fa-f]{3}-[89ABab][0-9A-Fa-f]{3}-[0-9A-Fa-f]{12})$/),
  amount: z.number().positive().max(999999999999.99).multipleOf(0.01),
  paymentMethod: z.enum(['CASH', 'BANK_TRANSFER', 'YAPE', 'PLIN', 'DEPOSIT', 'OTHER']),
  reference: z.string().trim().min(1).max(100).nullable().optional(),
  observations: z.string().trim().max(5000).nullable().optional()
}).strict();

export type CreatePaymentInput = z.infer<typeof createPaymentSchema>;

export const updatePendingPaymentSchema = z.object({
  paymentId: z.string().trim().regex(/^(?:[A-Za-z0-9]{5,100}|[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[1-8][0-9A-Fa-f]{3}-[89ABab][0-9A-Fa-f]{3}-[0-9A-Fa-f]{12})$/).optional(),
  amount: z.number().positive().max(999999999999.99).multipleOf(0.01).optional(),
  paymentMethod: z.enum(['CASH', 'BANK_TRANSFER', 'YAPE', 'PLIN', 'DEPOSIT', 'OTHER']).optional(),
  reference: z.string().trim().min(1).max(100).nullable().optional(),
  observations: z.string().trim().max(5000).nullable().optional()
}).strict().refine(value => Object.keys(value).length > 0, {
  message: 'Debes proporcionar al menos un campo para actualizar.'
});

export type UpdatePendingPaymentInput = z.infer<typeof updatePendingPaymentSchema>;

export const settleLoanSchema = z.object({
  paymentMethod: z.enum(['CASH', 'BANK_TRANSFER', 'YAPE', 'PLIN', 'DEPOSIT', 'OTHER']),
  reference: z.string().trim().min(1).max(100).nullable().optional(),
  observations: z.string().trim().max(5000).nullable().optional()
}).strict();

export type SettleLoanInput = z.infer<typeof settleLoanSchema>;

export const listPaymentsSchema = z.object({
  page: positiveInteger.pipe(z.number().int().max(1000000)).default(1),
  limit: positiveInteger.pipe(z.number().int().max(100)).default(20),
  status: z.enum(['PENDING', 'CONFIRMED', 'VOIDED']).optional(),
  paymentMethod: z.enum(['CASH', 'BANK_TRANSFER', 'YAPE', 'PLIN', 'DEPOSIT', 'OTHER']).optional(),
  search: z.string().trim().max(301).optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional()
}).strict().superRefine((value, context) => {
  if (value.from && value.to && value.from > value.to) {
    context.addIssue({ code: 'custom', path: ['to'], message: 'La fecha final debe ser igual o posterior a la inicial.' });
  }
});

export type ListPaymentsInput = z.infer<typeof listPaymentsSchema>;

const paymentIdSchema = z.string().trim().regex(/^(?:[A-Za-z0-9]{5,100}|[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[1-8][0-9A-Fa-f]{3}-[89ABab][0-9A-Fa-f]{3}-[0-9A-Fa-f]{12})$/);

export const bulkApprovePaymentsSchema = z.object({
  paymentIds: z.array(paymentIdSchema).min(1).max(100)
}).strict().superRefine((value, context) => {
  if (new Set(value.paymentIds).size !== value.paymentIds.length) {
    context.addIssue({ code: 'custom', path: ['paymentIds'], message: 'Los identificadores de pago deben ser únicos.' });
  }
});