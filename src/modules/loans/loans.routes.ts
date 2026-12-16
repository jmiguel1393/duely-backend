import { Router } from 'express';

import { authMiddleware } from '../../shared/middleware/auth.middleware.js';
import { createLoanController, exportCollectionsExcelController, getLoanDetailController, listLoansController, listOverdueLoansController, restructureLoanController } from './loans.controller.js';
import { approveInstallmentPaymentController, bulkApproveInstallmentPaymentsController, createInstallmentPaymentController, listPaymentsController, listPendingPaymentsController, rejectPendingPaymentController, settleLoanController, updatePendingPaymentController } from './payments.controller.js';
import { createInstallmentFollowUpController, listPaymentCommitmentsController } from './follow-ups.controller.js';

const router = Router();

router.get('/', authMiddleware, listLoansController);
router.get('/overdue', authMiddleware, listOverdueLoansController);
router.get('/collections/export', authMiddleware, exportCollectionsExcelController);
router.get('/payment-commitments', authMiddleware, listPaymentCommitmentsController);
router.get('/payments', authMiddleware, listPaymentsController);
router.get('/payments/pending', authMiddleware, listPendingPaymentsController);
router.patch('/payments/:paymentId', authMiddleware, updatePendingPaymentController);
router.post('/payments/:paymentId/approve', authMiddleware, approveInstallmentPaymentController);
router.post('/payments/:paymentId/reject', authMiddleware, rejectPendingPaymentController);
router.post('/payments/approve', authMiddleware, bulkApproveInstallmentPaymentsController);
router.post('/:loanId/settle', authMiddleware, settleLoanController);
router.post('/:loanId/installments/:installmentId/follow-ups', authMiddleware, createInstallmentFollowUpController);
router.post('/:loanId/installments/:installmentId/payments', authMiddleware, createInstallmentPaymentController);
router.get('/:loanId', authMiddleware, getLoanDetailController);
router.put('/:loanId', authMiddleware, restructureLoanController);
router.post('/', authMiddleware, createLoanController);

export default router;