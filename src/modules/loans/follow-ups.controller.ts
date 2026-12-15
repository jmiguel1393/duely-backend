import type { NextFunction, Request, Response } from 'express';

import { createInstallmentFollowUp, listPaymentCommitments } from './follow-ups.repository.js';
import { createFollowUpSchema, followUpParamsSchema, listPaymentCommitmentsSchema } from './loans.schemas.js';

export async function createInstallmentFollowUpController(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.auth) {
      res.status(401).json({ success: false, message: 'Usuario no autenticado.' });
      return;
    }
    const { loanId, installmentId } = followUpParamsSchema.parse(req.params);
    const input = createFollowUpSchema.parse(req.body);
    const result = await createInstallmentFollowUp(req.auth.companyId, req.auth.id, loanId, installmentId, input);
    if (result.kind === 'not_found') {
      res.status(404).json({ success: false, message: 'Préstamo o cuota no encontrada.' });
      return;
    }
    if (result.kind === 'conflict') {
      res.status(409).json({ success: false, message: result.message });
      return;
    }
    res.status(201).json({ success: true, data: result.followUp });
  } catch (error) {
    next(error);
  }
}

export async function listPaymentCommitmentsController(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.auth) {
      res.status(401).json({ success: false, message: 'Usuario no autenticado.' });
      return;
    }
    const result = await listPaymentCommitments(req.auth.companyId, listPaymentCommitmentsSchema.parse(req.query));
    res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
}
