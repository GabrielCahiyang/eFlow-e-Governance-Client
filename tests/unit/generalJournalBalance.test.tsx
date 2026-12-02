// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GeneralJournalEntry } from "../../src/app/features/budget/types";

const mocks = vi.hoisted(() => ({
  journalEntries: [] as GeneralJournalEntry[],
}));

vi.mock("../../src/app/contexts/AuthContext", () => ({
  useAuth: () => ({
    userProfile: { id: "accountant-1", org_id: "org-1", role: "accounting_staff" },
    can: () => true,
  }),
}));

vi.mock("../../src/app/features/budget/hooks/useGeneralJournal", () => ({
  useGeneralJournal: () => ({
    entries: mocks.journalEntries,
    accounts: [
      { code: "10102020", title: "Cash", classification: "asset", normalBalance: "debit" },
      { code: "50299990", title: "Office Expense", classification: "expense", normalBalance: "debit" },
    ],
    loading: false,
    refreshing: false,
    error: "",
    refresh: vi.fn(),
  }),
}));

vi.mock("../../src/app/features/budget/services/budgetService", () => ({
  postGeneralJournalAdjustment: vi.fn(),
}));

import { GeneralJournalWorkspace } from "../../src/app/features/budget/components/GeneralJournalWorkspace";

afterEach(() => {
  cleanup();
  mocks.journalEntries = [];
});

describe("GeneralJournalWorkspace exact 0-centavo trial balance", () => {
  it("marks ₱0.10 + ₱0.20 = ₱0.30 as strictly Balanced with ₱0.00 delta", () => {
    mocks.journalEntries = [
      {
        id: "jev-float",
        entryNumber: 1,
        fiscalBudgetId: "budget-1",
        orgId: "org-1",
        entryDate: "2026-06-15",
        referenceNumber: "JEV-FLOAT-001",
        sourceType: "adjustment",
        memo: "Float-safe sum",
        postedAt: 1,
        lines: [
          { id: "l1", lineNumber: 1, accountCode: "50299990", accountTitle: "Office Expense", debit: 0.1, credit: 0 },
          { id: "l2", lineNumber: 2, accountCode: "50299990", accountTitle: "Office Expense", debit: 0.2, credit: 0 },
          { id: "l3", lineNumber: 3, accountCode: "10102020", accountTitle: "Cash", debit: 0, credit: 0.3 },
        ],
      },
    ];

    render(<GeneralJournalWorkspace orgId="org-1" fiscalYear={2026} fiscalBudgetId="budget-1" />);

    expect(screen.getByText("Debits equal credits")).toBeVisible();
    const badge = screen.getByText("Balanced");
    expect(badge).toHaveAttribute("data-tone", "positive");
  });

  it("flags a ₱0.01 imbalance as Reconciliation required with negative tone", () => {
    mocks.journalEntries = [
      {
        id: "jev-imbalance",
        entryNumber: 2,
        fiscalBudgetId: "budget-1",
        orgId: "org-1",
        entryDate: "2026-06-15",
        referenceNumber: "JEV-DIFF-001",
        sourceType: "adjustment",
        memo: "One centavo off",
        postedAt: 1,
        lines: [
          { id: "l1", lineNumber: 1, accountCode: "50299990", accountTitle: "Office Expense", debit: 100.01, credit: 0 },
          { id: "l2", lineNumber: 2, accountCode: "10102020", accountTitle: "Cash", debit: 0, credit: 100.0 },
        ],
      },
    ];

    render(<GeneralJournalWorkspace orgId="org-1" fiscalYear={2026} fiscalBudgetId="budget-1" />);

    expect(screen.getByText("Reconciliation required")).toBeVisible();
    const deltaBadge = screen.getByText("Delta ₱0.01");
    expect(deltaBadge).toHaveAttribute("data-tone", "negative");
  });
});
