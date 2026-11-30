export interface DashboardSummaryParams {
  companyId: string;
  from?: string;
  to?: string;
}

export interface DashboardFinancialSummary {
  totalDisbursed: string;
  totalCollected: string;
  capitalCollected: string;
  interestCollected: string;
  capitalPending: string;
  interestPending: string;
  totalPending: string;
  overdueAmount: string;
}

export interface DashboardFinancialQueryResult extends DashboardFinancialSummary {
  capitalInvestedWithInterest: string;
}

export interface DashboardCapitalDistribution {
  capitalInvestedWithInterest: string;
  capitalInvested: string;
  recovered: string;
  toRecover: string;
}

export interface DashboardSummary {
  financial: DashboardFinancialSummary;
  capitalDistribution: DashboardCapitalDistribution;
}
