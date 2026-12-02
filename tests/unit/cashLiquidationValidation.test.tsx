// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateCashLiquidation } from "../../src/app/features/budget/validation/liquidationValidation";
import { liquidationInputError } from "../../src/app/features/budget/validation/financialValidation";
import { validateOfficeReceiptsSubmission } from "../../src/app/features/office-petty-cash/validation/officeCashValidation";
import { cashRequest } from "./taskCashClearance.fixtures";

const mocks = vi.hoisted(() => ({
  submitLiquidation: vi.fn(),
  findLiquidation: vi.fn(),
  clearance: vi.fn(),
}));

vi.mock("../../src/app/contexts/AuthContext", () => ({
  useAuth: () => ({
    user: { id: "employee-1" },
    userProfile: { id: "employee-1", role: "member", org_id: "org-1" },
  }),
}));

vi.mock("../../src/app/features/budget/services/budgetService", () => ({
  submitPettyCashLiquidation: mocks.submitLiquidation,
  findSavedLiquidation: mocks.findLiquidation,
}));

vi.mock("../../src/app/features/budget/services/workFinancialClearanceService", () => ({
  fetchReceiptSubmissionClearance: mocks.clearance,
  isDeterministicClearanceRejection: () => false,
}));

import { CashLiquidationDialog } from "../../src/app/features/budget/components/CashLiquidationDialog";
import { OfficeCashDialog } from "../../src/app/features/office-petty-cash/components/OfficeCashDialog";
import { AssignmentReceiptDialog } from "../../src/app/features/budget/components/AssignmentReceiptDialog";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.clearance.mockResolvedValue({
    version: 1,
    requestId: "request-1",
    workAccepted: true,
    canSubmit: true,
  });
});

afterEach(() => {
  cleanup();
});

describe("Cash liquidation validation and UX", () => {
  it("blocks spending that exceeds released cash or approved funding source limits", () => {
    const file = new File(["receipt"], "receipt.jpg", { type: "image/jpeg" });
    const sources = [{ allocationLineId: "line-1", amount: 500, sourceName: "Food Budget" }];
    const result = validateCashLiquidation({
      approved: 500,
      itemized: true,
      sources,
      spent: 2121,
      receipts: [
        {
          id: "r1",
          vendor: "dree",
          receiptNumber: "OR-123",
          receiptDate: "2026-11-19",
          description: "Meals",
          amount: 2121,
          file,
          items: [
            {
              id: "item-1",
              allocationLineId: "line-1",
              quantity: 12,
              unit: "pcs.",
              particular: "Lunch packs",
              purpose: "Workshop meals",
              amount: 2121,
            },
          ],
        },
      ],
      refundReceiptNumber: "",
      refundDate: "2026-11-19",
      note: "Food receipts",
    });

    expect(result.exceedsReleased).toBe(true);
    expect(result.overLimitBlocked).toBe(true);
    expect(result.isValid).toBe(false);
    expect(result.releasedError).toMatch(/exceeds the released cash \(₱500\.00\) by ₱1,621\.00/i);
    expect(result.exceededSources).toHaveLength(1);
    expect(result.exceededSources[0].overByAmount).toBe(1621);

    const serverGuard = liquidationInputError({
      spent: 2121,
      note: "Food receipts",
      receipts: [
        {
          id: "r1",
          vendor: "dree",
          receiptNumber: "OR-123",
          receiptDate: "2026-11-19",
          description: "Meals",
          amount: 2121,
          file,
        },
      ],
      releasedAmount: 500,
      sources,
    });
    expect(serverGuard).toMatch(/exceeds the released cash/i);
  });

  it("immediately warns and blocks submission in CashLiquidationDialog when itemized actual cost exceeds released cash", async () => {
    const request = cashRequest({
      status: "released",
      releasedAmount: 500,
      approvedAmount: 500,
      requestedAmount: 500,
      fundingLines: [{ allocationLineId: "line-1", amount: 500, sourceName: "Food Budget" }],
    });

    render(
      <CashLiquidationDialog
        request={request}
        orgId="org-1"
        perReceiptLimit={5000}
        liquidationDueDays={15}
        allowReceiptOverride={false}
        onClose={vi.fn()}
        onSaved={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    const addItemBtn = await screen.findByRole("button", { name: /Add purchased item/i });
    expect(addItemBtn).not.toBeDisabled();
    fireEvent.click(addItemBtn);

    const actualCostInput = screen.getByRole("spinbutton", { name: /Actual cost/i });
    fireEvent.change(actualCostInput, { target: { value: "2121" } });

    expect(screen.getByText(/Amount exceeds available cash — submission blocked/i)).toBeVisible();
    expect(screen.getAllByText(/Over by ₱1,621\.00/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Exceeds source limit by ₱1,621\.00/i)).toBeVisible();

    const submitBtn = screen.getByRole("button", { name: /Submit liquidation/i }) as HTMLButtonElement;
    expect(submitBtn.disabled || submitBtn.getAttribute("aria-disabled") === "true").toBe(true);
    expect(mocks.submitLiquidation).not.toHaveBeenCalled();
  });

  it("explains missing required fields inline when Submit liquidation is clicked before completion", async () => {
    const request = cashRequest({
      status: "released",
      releasedAmount: 500,
      approvedAmount: 500,
      requestedAmount: 500,
      fundingLines: [{ allocationLineId: "line-1", amount: 500, sourceName: "Food Budget" }],
    });

    render(
      <CashLiquidationDialog
        request={request}
        orgId="org-1"
        perReceiptLimit={5000}
        liquidationDueDays={15}
        allowReceiptOverride={false}
        onClose={vi.fn()}
        onSaved={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    const submitBtn = await screen.findByRole("button", { name: /Submit liquidation/i });
    await screen.findByText(/required items remaining/i);
    fireEvent.click(submitBtn);

    expect(screen.getAllByText("Enter the vendor or payee name.")[0]).toBeVisible();
    expect(screen.getAllByText(/Attach a receipt image \(JPG, PNG, WEBP\) or PDF\./i)[0]).toBeVisible();
    expect(screen.getAllByText(/Add a short liquidation note/i)[0]).toBeVisible();
    expect(mocks.submitLiquidation).not.toHaveBeenCalled();
  });

  it("clearly tells the user to complete the task and get Project Lead approval before liquidating", async () => {
    mocks.clearance.mockResolvedValueOnce({
      version: 1,
      requestId: "request-1",
      workAccepted: false,
      canSubmit: false,
    });
    const request = cashRequest({
      subtaskId: undefined,
      subtaskTitle: undefined,
      status: "released",
      releasedAmount: 500,
    });

    render(
      <CashLiquidationDialog
        request={request}
        orgId="org-1"
        perReceiptLimit={5000}
        liquidationDueDays={15}
        allowReceiptOverride={false}
        onClose={vi.fn()}
        onSaved={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(
      await screen.findByText(/To start liquidating, first complete this task and have it approved by the Project Lead\./i),
    ).toBeVisible();
    expect(
      screen.getByText(/Complete the task and get Project Lead approval to start liquidating/i),
    ).toBeVisible();
  });

  it("enforces live perReceiptLimit and allowReceiptLimitOverride in validateCashLiquidation", () => {
    const file = new File(["receipt"], "receipt.jpg", { type: "image/jpeg" });
    const baseInput = {
      approved: 10000,
      itemized: false,
      sources: [],
      spent: 6500,
      receipts: [
        {
          id: "r1",
          vendor: "Venue Co.",
          receiptNumber: "OR-999",
          receiptDate: "2026-11-19",
          description: "Conference venue deposit",
          amount: 6500,
          file,
        },
      ],
      refundReceiptNumber: "OR-REF-1",
      refundDate: "2026-11-19",
      note: "Liquidating venue rental expense",
    };

    const blocked = validateCashLiquidation({
      ...baseInput,
      perReceiptLimit: 4000,
      allowReceiptLimitOverride: false,
    });
    expect(blocked.isValid).toBe(false);
    expect(blocked.perReceiptLimitBlocked).toBe(true);
    expect(blocked.receipts[0].perReceiptLimitError).toContain("₱4,000.00");

    const missingReason = validateCashLiquidation({
      ...baseInput,
      perReceiptLimit: 4000,
      allowReceiptLimitOverride: true,
    });
    expect(missingReason.isValid).toBe(false);
    expect(missingReason.perReceiptLimitBlocked).toBe(false);
    expect(missingReason.receipts[0].overrideReason).toMatch(/written override reason/i);

    const shortReason = validateCashLiquidation({
      ...baseInput,
      receipts: [{ ...baseInput.receipts[0], overrideReason: "Urgent" }],
      perReceiptLimit: 4000,
      allowReceiptLimitOverride: true,
    });
    expect(shortReason.isValid).toBe(false);
    expect(shortReason.receipts[0].overrideReason).toMatch(/at least 10 characters/i);

    const validOverride = validateCashLiquidation({
      ...baseInput,
      receipts: [
        {
          ...baseInput.receipts[0],
          overrideReason: "Single official receipt required by venue provider.",
        },
      ],
      perReceiptLimit: 4000,
      allowReceiptLimitOverride: true,
    });
    expect(validOverride.isValid).toBe(true);
    expect(validOverride.receipts[0].overrideReason).toBe("");
  });

  it("blocks CashLiquidationDialog receipts over perReceiptLimit when override is disabled, and shows 0/300 override reason input when allowed", async () => {
    const request = cashRequest({
      status: "released",
      releasedAmount: 8000,
      approvedAmount: 8000,
      requestedAmount: 8000,
      fundingLines: [],
    });

    const view = render(
      <CashLiquidationDialog
        request={request}
        orgId="org-1"
        perReceiptLimit={3500}
        liquidationDueDays={10}
        allowReceiptOverride={false}
        onClose={vi.fn()}
        onSaved={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(
      await screen.findByText(
        /Receipt exceeds the ₱3,500\.00 single-receipt limit — submission blocked/i,
      ),
    ).toBeVisible();
    expect(screen.getByText(/Due 10 days after full release/i)).toBeVisible();
    const submitBtn = screen.getByRole("button", { name: /Submit liquidation/i }) as HTMLButtonElement;
    expect(submitBtn.disabled || submitBtn.getAttribute("aria-disabled") === "true").toBe(true);

    view.rerender(
      <CashLiquidationDialog
        request={request}
        orgId="org-1"
        perReceiptLimit={3500}
        liquidationDueDays={10}
        allowReceiptOverride={true}
        onClose={vi.fn()}
        onSaved={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    const overrideField = await screen.findByLabelText(/Override reason \(required above ₱3,500\.00\)/i);
    expect(overrideField).toBeVisible();
    const overrideWrap = overrideField.closest(".eflow-bounded-field")!;
    expect(overrideWrap.textContent).toContain("0 / 300");
    fireEvent.change(overrideField, {
      target: { value: "Approved bulk catering invoice on a single receipt." },
    });
    expect(overrideWrap.textContent).toContain("51 / 300");
  });

  it("enforces dynamic Office Petty Cash receiptLimit & allowReceiptOverride with 0/300 counter and submits overrideReason", async () => {
    const dynamicValid = validateOfficeReceiptsSubmission({
      releasedAmount: 10000,
      assignedAmount: 10000,
      transactionDate: "2026-11-19",
      reference: "Bulk office supplies",
      receipts: [
        {
          vendor: "Office Depot",
          number: "OR-888",
          date: "2026-11-18",
          amount: 7500,
          path: "req-1/r1",
          overrideReason: "Single consolidated invoice for quarterly paper stock.",
        },
      ],
      refundReceiptNumber: "",
      refundDate: "2026-11-19",
      todayManila: "2026-11-19",
      ceiling: 50000,
      receiptLimit: 6000,
      allowReceiptOverride: true,
      liquidationDueDays: 12,
    });
    expect(dynamicValid.isValid).toBe(true);
    expect(dynamicValid.receiptLimit).toBe(6000);
    expect(dynamicValid.ceiling).toBe(50000);

    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(
      <OfficeCashDialog
        action="receipts"
        request={{
          id: "opc-1",
          requester: "employee-1",
          requesterName: "Alex",
          purpose: "Bulk paper purchase",
          amount: 8000,
          assignedAmount: 8000,
          status: "released",
          receipts: [
            {
              vendor: "Office Depot",
              number: "OR-888",
              date: "2026-11-18",
              amount: 7500,
              path: "opc-1/file-1",
              description: "Paper boxes",
            },
          ],
        }}
        maximum={50000}
        snapshot={{
          ceiling: 50000,
          receiptLimit: 6000,
          allowReceiptOverride: true,
          liquidationDueDays: 12,
        }}
        pending={null}
        busy={false}
        error=""
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />,
    );

    const overrideInput = screen.getByLabelText(/Override reason \(required above ₱6,000\.00\)/i);
    expect(overrideInput).toBeVisible();
    expect(screen.getByText("0 / 300")).toBeVisible();
    fireEvent.change(overrideInput, {
      target: { value: "Single official invoice approved for quarterly stock." },
    });
    fireEvent.change(screen.getByLabelText(/Liquidation note \/ transaction reference/i), {
      target: { value: "Submitted bulk paper receipt and returning ₱500" },
    });
    const submitButton = screen.getByRole("button", { name: "Submit receipts" });
    await waitFor(() => expect(submitButton).toBeEnabled());
    fireEvent.click(submitButton);
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "receipts",
          data: expect.objectContaining({
            receipts: [
              expect.objectContaining({
                amount: 7500,
                overrideReason: "Single official invoice approved for quarterly stock.",
              }),
            ],
          }),
        }),
      ),
    );
  });

  it("enforces dynamic perReceiptLimit and override reason counter inside AssignmentReceiptDialog", () => {
    const assignment = {
      id: "asg-1",
      sourceKind: "office_petty_cash" as const,
      sourceRequestId: "opc-1",
      sourceLabel: "Office Petty Cash · Bulk supplies",
      sourceOrgId: "org-1",
      fundingLines: [],
      taskId: "task-1",
      subtaskId: "sub-1",
      subtaskTitle: "Subtask A",
      amount: 9000,
      recordedSpent: 0,
      unspentAmount: 9000,
      status: "active" as const,
      note: "",
      assignedBy: "lead-1",
      assignedByName: "Lead",
      canLogReceipt: true,
      canRecall: false,
      receipts: [],
    };

    const view = render(
      <AssignmentReceiptDialog
        assignment={assignment}
        workTitle="Subtask A"
        perReceiptLimit={4000}
        allowReceiptLimitOverride={false}
        onSaved={vi.fn().mockResolvedValue(undefined)}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText(/Receipts are capped at ₱4,000\.00 each per Office Budget policy/i)).toBeVisible();
    const amountInput = screen.getByRole("spinbutton");
    fireEvent.change(amountInput, { target: { value: "4500" } });
    expect(screen.getByText(/Exceeds ₱4,000\.00 by ₱500\.00/i)).toBeVisible();

    view.rerender(
      <AssignmentReceiptDialog
        assignment={assignment}
        workTitle="Subtask A"
        perReceiptLimit={4000}
        allowReceiptLimitOverride={true}
        onSaved={vi.fn().mockResolvedValue(undefined)}
        onClose={vi.fn()}
      />,
    );

    const overrideField = screen.getByLabelText(/Override reason \(required above ₱4,000\.00\)/i);
    expect(overrideField).toBeVisible();
    const overrideWrap = overrideField.closest(".eflow-bounded-field")!;
    expect(overrideWrap.textContent).toContain("0 / 300");
    fireEvent.change(overrideField, {
      target: { value: "Approved single official receipt for workshop kits." },
    });
    expect(overrideWrap.textContent).toContain("51 / 300");
  });
});
