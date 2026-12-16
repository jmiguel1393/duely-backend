import type { NextFunction, Request, Response } from 'express';

import { approveInstallmentPayment, approveInstallmentPayments, createInstallmentPayment, listPayments, listPendingPayments, rejectPendingPayment, settleLoan, updatePendingPayment } from './payments.repository.js';
import { bulkApprovePaymentsSchema, createPaymentSchema, listPaymentsSchema, listPendingPaymentsSchema, paymentApprovalParamsSchema, paymentParamsSchema, rejectPaymentSchema, settleLoanSchema, updatePendingPaymentSchema } from './payments.schemas.js';

export async function rejectPendingPaymentController(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.auth) {
      res.status(401).json({ success: false, message: 'Usuario no autenticado.' });
      return;
    }
    if (req.auth.role !== 'ADMIN') {
      res.status(403).json({ success: false, message: 'Solo un administrador puede rechazar pagos.' });
      return;
    }
    const { paymentId } = paymentApprovalParamsSchema.parse(req.params);
    const { reason } = rejectPaymentSchema.parse(req.body);
    const result = await rejectPendingPayment(req.auth.companyId, req.auth.id, paymentId, reason);
    if (result.kind === 'not_found') {
      res.status(404).json({ success: false, message: 'Pago no encontrado.' });
      return;
    }
    if (result.kind === 'conflict') {
      res.status(409).json({ success: false, message: 'Solo se pueden rechazar pagos pendientes.' });
      return;
    }
    res.status(200).json({ success: true, data: result.payment, replayed: result.replayed });
  } catch (error) {
    next(error);
  }
}

export async function listPendingPaymentsController(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.auth) {
      res.status(401).json({ success: false, message: 'Usuario no autenticado.' });
      return;
    }
    if (req.auth.role !== 'ADMIN') {
      res.status(403).json({ success: false, message: 'Solo un administrador puede consultar pagos pendientes.' });
      return;
    }
    const result = await listPendingPayments(req.auth.companyId, listPendingPaymentsSchema.parse(req.query));
    res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
}

export async function approveInstallmentPaymentController(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.auth) {
      res.status(401).json({ success: false, message: 'Usuario no autenticado.' });
      return;
    }
    if (req.auth.role !== 'ADMIN') {
      res.status(403).json({ success: false, message: 'Solo un administrador puede aprobar pagos.' });
      return;
    }
    const { paymentId } = paymentApprovalParamsSchema.parse(req.params);
    const result = await approveInstallmentPayment(req.auth.companyId, req.auth.id, paymentId);
    if (result.kind === 'not_found') {
      res.status(404).json({ success: false, message: 'Pago no encontrado.' });
      return;
    }
    if (result.kind === 'conflict') {
      res.status(409).json({ success: false, message: result.message });
      return;
    }
    res.status(200).json({ success: true, data: { ...result.payment, allocationStatus: 'FINAL' }, replayed: result.replayed });
  } catch (error) {
    next(error);
  }
}

export async function createInstallmentPaymentController(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.auth) {
      res.status(401).json({ success: false, message: 'Usuario no autenticado.' });
      return;
    }
    const params = paymentParamsSchema.parse(req.params);
    const input = createPaymentSchema.parse(req.body);
    const result = await createInstallmentPayment(req.auth.companyId, req.auth.id, params.loanId, params.installmentId, input);
    if (result.kind === 'not_found') {
      res.status(404).json({ success: false, message: 'Préstamo o cuota no encontrada.' });
      return;
    }
    if (result.kind === 'conflict') {
      res.status(409).json({ success: false, message: result.message });
      return;
    }
    res.status(result.replayed ? 200 : 201).json({
      success: true,
      data: { ...result.payment, allocationStatus: result.payment.status === 'PENDING' ? 'PROVISIONAL' : 'FINAL' },
      replayed: result.replayed
    });
  } catch (error) {
    next(error);
  }
}

export async function listPaymentsController(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.auth) {
      res.status(401).json({ success: false, message: 'Usuario no autenticado.' });
      return;
    }
    const result = await listPayments(req.auth.companyId, listPaymentsSchema.parse(req.query));
    res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
}

export async function bulkApproveInstallmentPaymentsController(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.auth) {
      res.status(401).json({ success: false, message: 'Usuario no autenticado.' });
      return;
    }
    if (req.auth.role !== 'ADMIN') {
      res.status(403).json({ success: false, message: 'Solo un administrador puede aprobar pagos.' });
      return;
    }
    const { paymentIds } = bulkApprovePaymentsSchema.parse(req.body);
    const result = await approveInstallmentPayments(req.auth.companyId, req.auth.id, paymentIds);
    res.status(200).json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
}

export async function settleLoanController(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.auth) {
      res.status(401).json({ success: false, message: 'Usuario no autenticado.' });
      return;
    }
    if (req.auth.role !== 'ADMIN') {
      res.status(403).json({ success: false, message: 'Solo un administrador puede liquidar préstamos.' });
      return;
    }
    const { loanId } = paymentParamsSchema.pick({ loanId: true }).parse(req.params);
    const input = settleLoanSchema.parse(req.body);
    const result = await settleLoan(req.auth.companyId, req.auth.id, loanId, input);
    if (result.kind === 'not_found') {
      res.status(404).json({ success: false, message: 'Préstamo no encontrado.' });
      return;
    }
    if (result.kind === 'conflict') {
      res.status(409).json({ success: false, message: result.message });
      return;
    }
    res.status(200).json({ success: true, data: result.settlement });
  } catch (error) {
    next(error);
  }
}

export async function updatePendingPaymentController(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.auth) {
      res.status(401).json({ success: false, message: 'Usuario no autenticado.' });
      return;
    }
    if (req.auth.role !== 'ADMIN') {
      res.status(403).json({ success: false, message: 'Solo un administrador puede editar pagos.' });
      return;
    }
    const { paymentId } = paymentApprovalParamsSchema.parse(req.params);
    const input = updatePendingPaymentSchema.parse(req.body);
    const result = await updatePendingPayment(req.auth.companyId, paymentId, input);
    if (result.kind === 'not_found') {
      res.status(404).json({ success: false, message: 'Pago no encontrado.' });
      return;
    }
    if (result.kind === 'conflict') {
      res.status(409).json({ success: false, message: result.message });
      return;
    }
    res.status(200).json({ success: true, data: { ...result.payment, allocationStatus: 'PROVISIONAL' } });
  } catch (error) {
    next(error);
  }
}