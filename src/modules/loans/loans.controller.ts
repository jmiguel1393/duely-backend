import type { NextFunction, Request, Response } from 'express';

import { createLoan, getLoanDetail, restructureLoan } from './loans.repository.js';
import { listLoans } from './loans.list.repository.js';
import { listOverdueLoans } from './loans.overdue.repository.js';
import { listCollectionsDueBetween } from './loans.collections.repository.js';
import { buildCollectionsExcel } from './loans.collections.excel.js';
import { buildCollectionsPdf } from './loans.collections.pdf.js';
import { generateLoanSchedule } from './loans.schedule.js';
import { createLoanSchema, exportCollectionsSchema, listLoansSchema, listOverdueLoansSchema, loanIdSchema, restructureLoanSchema } from './loans.schemas.js';

export async function exportCollectionsExcelController(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.auth) {
      res.status(401).json({ success: false, message: 'Usuario no autenticado.' });
      return;
    }
    const { date, from, to, format } = exportCollectionsSchema.parse(req.query);
    const startDate = date ?? from!;
    const endDate = date ?? to!;
    const rows = await listCollectionsDueBetween(req.auth.companyId, startDate, endDate);
    const period = date ?? `${from}-${to}`;
    const periodLabel = date ? `Fecha de vencimiento: ${date}` : `Vencimientos: ${from} al ${to}`;

    if (format === 'pdf') {
      const pdf = await buildCollectionsPdf(rows, periodLabel);
      res
        .status(200)
        .set('Content-Type', 'application/pdf')
        .set('Content-Disposition', `attachment; filename="cobranza-${period}.pdf"`)
        .set('Cache-Control', 'no-store')
        .send(pdf);
      return;
    }

    const workbook = await buildCollectionsExcel(rows);
    res
      .status(200)
      .set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .set('Content-Disposition', `attachment; filename="cobranza-${period}.xlsx"`)
      .set('Cache-Control', 'no-store')
      .send(workbook);
  } catch (error) {
    next(error);
  }
}

// Alias temporal para no romper consumidores que importen el nombre anterior.
export const exportCollectionsCsvController = exportCollectionsExcelController;

export async function listOverdueLoansController(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.auth) {
      res.status(401).json({ success: false, message: 'Usuario no autenticado.' });
      return;
    }
    const result = await listOverdueLoans(req.auth.companyId, listOverdueLoansSchema.parse(req.query));
    res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
}

export async function listLoansController(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.auth) {
      res.status(401).json({ success: false, message: 'Usuario no autenticado.' });
      return;
    }
    const input = listLoansSchema.parse(req.query);
    const result = await listLoans(req.auth.companyId, input);
    res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
}

export async function createLoanController(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.auth) {
      res.status(401).json({ success: false, message: 'Usuario no autenticado.' });
      return;
    }
    const input = createLoanSchema.parse(req.body);
    const schedule = generateLoanSchedule(input);
    if (schedule.installments.some(installment => !/^\d{4}-\d{2}-\d{2}$/.test(installment.dueDate))) {
      res.status(400).json({ success: false, message: 'El cronograma excede el rango de fechas permitido.' });
      return;
    }
    if (schedule.installments.some(installment =>
      !Number.isSafeInteger(Math.round(installment.totalAmount * 100)) ||
      installment.totalAmount > 999999999999.99
    )) {
      res.status(400).json({ success: false, message: 'Los importes de las cuotas exceden el límite permitido.' });
      return;
    }
    const result = await createLoan(req.auth.companyId, input, schedule);
    if (result.kind === 'customer_not_found') {
      res.status(404).json({ success: false, message: 'Cliente no encontrado.' });
      return;
    }
    if (result.kind === 'customer_inactive') {
      res.status(409).json({ success: false, message: 'El cliente está inactivo.' });
      return;
    }
    res.status(201).json({ success: true, data: { ...result.loan, collectionDays: input.collectionDays ?? [], schedule } });
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505' && 'constraint' in error) {
      if (error.constraint === 'uq_loans_company_code') {
        res.status(409).json({ success: false, message: 'Ya existe un préstamo con ese código.' });
        return;
      }
      if (error.constraint === 'uq_customer_active_loan' || error.constraint === 'uq_loans_one_current_per_customer') {
        res.status(409).json({ success: false, message: 'El cliente ya tiene un préstamo vigente.' });
        return;
      }
    }
    next(error);
  }
}

export async function getLoanDetailController(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.auth) {
      res.status(401).json({ success: false, message: 'Usuario no autenticado.' });
      return;
    }
    const loanId = loanIdSchema.parse(req.params.loanId);
    const loan = await getLoanDetail(req.auth.companyId, loanId);
    if (!loan) {
      res.status(404).json({ success: false, message: 'Préstamo no encontrado.' });
      return;
    }
    res.status(200).json({ success: true, data: loan });
  } catch (error) {
    next(error);
  }
}

export async function restructureLoanController(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.auth) {
      res.status(401).json({ success: false, message: 'Usuario no autenticado.' });
      return;
    }
    if (req.auth.role !== 'ADMIN') {
      res.status(403).json({ success: false, message: 'Solo un administrador puede reestructurar préstamos.' });
      return;
    }
    const loanId = loanIdSchema.parse(req.params.loanId);
    const input = restructureLoanSchema.parse(req.body);
    const schedule = generateLoanSchedule(input);
    if (schedule.installments.some(installment => !/^\d{4}-\d{2}-\d{2}$/.test(installment.dueDate))) {
      res.status(400).json({ success: false, message: 'El cronograma excede el rango de fechas permitido.' });
      return;
    }
    if (schedule.installments.some(installment =>
      !Number.isSafeInteger(Math.round(installment.totalAmount * 100)) ||
      installment.totalAmount > 999999999999.99
    )) {
      res.status(400).json({ success: false, message: 'Los importes de las cuotas exceden el límite permitido.' });
      return;
    }
    const result = await restructureLoan(req.auth.companyId, loanId, input, schedule);
    if (result.kind === 'not_found') {
      res.status(404).json({ success: false, message: 'Préstamo no encontrado.' });
      return;
    }
    if (result.kind === 'conflict') {
      res.status(409).json({ success: false, message: result.message });
      return;
    }
    res.status(200).json({ success: true, data: result.loan });
  } catch (error) {
    next(error);
  }
}