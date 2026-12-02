import { diffCentavos, sumByCentavos } from '../../../shared/currency';
import type { DepartmentBudgetBundle, DepartmentBudgetSummary } from '../types';

/** Cash movements describe a commitment; they do not create new appropriation. */
export function financialPosition(data: DepartmentBudgetBundle, summary: DepartmentBudgetSummary) {
  return {
    authority: summary.approvedAmount,
    committed: summary.committedAmount,
    available: summary.availableAmount,
    released: sumByCentavos(data.requests, request => request.releasedAmount || 0),
    spent: summary.spentAmount,
    returned: sumByCentavos(
      data.requests.filter(request => request.status === 'settled'),
      request => request.returnedAmount || 0,
    ),
    unsettled: sumByCentavos(
      data.requests.filter(request => request.status !== 'settled'),
      request => request.releasedAmount || 0,
    ),
    unusedCommitment: Math.max(0, diffCentavos(summary.committedAmount, summary.spentAmount)),
  };
}
