// @vitest-environment jsdom
import { useState } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WorkspaceFilterBar,
  clampDateRange,
  formatDateRangeLabel,
  parseManilaDayEndMs,
  parseManilaDayStartMs,
  toManilaCalendarDate,
  type WorkspaceFilterFacet,
} from "../../src/app/components/ui/filters";

function setViewportMobile(matches: boolean) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: (query: string) => ({
      matches: query.includes("767px") ? matches : false,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }),
  });
}

afterEach(() => {
  cleanup();
  setViewportMobile(false);
});

function FilterBarHarness({ onMobileApply }: { onMobileApply?: () => void }) {
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [owner, setOwner] = useState("");
  const [overdue, setOverdue] = useState(false);
  const [dateRange, setDateRange] = useState({ from: "", to: "" });
  const [sort, setSort] = useState("manual");

  const ownerOptions = Array.from({ length: 9 }, (_, i) => ({
    value: `u${i + 1}`,
    label: `Person ${String(i + 1).padStart(2, "0")}`,
  }));

  const facets: WorkspaceFilterFacet[] = [
    {
      id: "overdue",
      kind: "toggle",
      label: "Overdue",
      checked: overdue,
      pinned: true,
      count: 3,
      tone: "danger",
      onChange: setOverdue,
    },
    {
      id: "status",
      kind: "select",
      label: "Status",
      value: status,
      defaultValue: "",
      allLabel: "All statuses",
      options: [
        { value: "todo", label: "Not started" },
        { value: "in_progress", label: "In progress" },
        { value: "completed", label: "Completed" },
      ],
      onChange: setStatus,
    },
    {
      id: "owner",
      kind: "select",
      label: "Owner",
      value: owner,
      defaultValue: "",
      allLabel: "All owners",
      options: ownerOptions,
      onChange: setOwner,
    },
    {
      id: "deadline",
      kind: "date-range",
      label: "Deadline",
      from: dateRange.from,
      to: dateRange.to,
      presetMode: "upcoming",
      onChange: setDateRange,
    },
  ];

  const reset = () => {
    setQuery("");
    setStatus("");
    setOwner("");
    setOverdue(false);
    setDateRange({ from: "", to: "" });
    setSort("manual");
  };

  return (
    <WorkspaceFilterBar
      ariaLabel="Task filters"
      search={{
        value: query,
        onChange: setQuery,
        placeholder: "Search tasks…",
        ariaLabel: "Search tasks",
      }}
      facets={facets}
      sort={{
        label: "Sort",
        ariaLabel: "Sort tasks",
        value: sort,
        defaultValue: "manual",
        options: [
          { value: "manual", label: "Manual order" },
          { value: "due_asc", label: "Due date (soonest)" },
        ],
        onChange: setSort,
      }}
      resultCount={overdue ? 3 : status ? 5 : 12}
      totalCount={12}
      resultLabel="tasks"
      onReset={reset}
      onMobileApply={onMobileApply}
    />
  );
}

describe("WorkspaceFilterBar Option B+ interactions", () => {
  it("hides Reset when clean, adds/edits/removes interactive facet chips, and filters long option lists", () => {
    setViewportMobile(false);
    render(<FilterBarHarness />);

    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();

    // Pinned quick toggle pill
    const overdueBtn = screen.getByRole("button", { name: /Overdue/i });
    expect(overdueBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(overdueBtn);
    expect(overdueBtn.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Clear filters" })).toBeTruthy();

    // Add Status via + Filter menu
    fireEvent.click(screen.getByRole("button", { name: "Filter" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Status" }));
    fireEvent.click(screen.getByRole("option", { name: "In progress" }));
    expect(screen.getByRole("button", { name: /^Status:.*In progress/i })).toBeTruthy();

    // Edit active Status chip directly
    fireEvent.click(screen.getByRole("button", { name: /^Status:.*In progress/i }));
    fireEvent.click(screen.getByRole("option", { name: "Completed" }));
    expect(screen.getByRole("button", { name: /^Status:.*Completed/i })).toBeTruthy();

    // Remove single Status chip via ×
    fireEvent.click(screen.getByRole("button", { name: "Remove Status: Completed" }));
    expect(screen.queryByRole("button", { name: /^Status:.*Completed/i })).toBeNull();

    // Add Owner (>=8 options enables option search inside popover)
    fireEvent.click(screen.getByRole("button", { name: "Filter" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Owner" }));
    const optionSearch = screen.getByLabelText("Search owner options");
    fireEvent.change(optionSearch, { target: { value: "08" } });
    expect(screen.queryByRole("option", { name: "Person 01" })).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: "Person 08" }));
    expect(screen.getByRole("button", { name: /^Owner:.*Person 08/i })).toBeTruthy();

    // Sort pill
    fireEvent.click(screen.getByRole("button", { name: "Sort tasks" }));
    fireEvent.click(screen.getByRole("option", { name: "Due date (soonest)" }));

    // Clear all resets everything and hides Reset button
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
    expect(screen.getByRole("button", { name: /Overdue/i }).getAttribute("aria-pressed")).toBe("false");
  });

  it("renders compact 1-row mobile bar and opens FilterBottomSheet with live count CTA", () => {
    setViewportMobile(true);
    const onApply = vi.fn();
    render(<FilterBarHarness onMobileApply={onApply} />);

    // Compact mobile trigger opens bottom sheet
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    const dialog = screen.getByRole("dialog", { name: "Filters" });
    expect(within(dialog).getByRole("button", { name: "Show 12 tasks" })).toBeTruthy();

    // Toggle Overdue inside sheet updates live CTA count
    fireEvent.click(within(dialog).getByRole("switch", { name: /Overdue/i }));
    const applyBtn = within(dialog).getByRole("button", { name: "Show 3 tasks" });
    fireEvent.click(applyBtn);

    expect(onApply).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog", { name: "Filters" })).toBeNull();
    expect(screen.getByRole("button", { name: "Filters, 1 active" })).toBeTruthy();
  });
});

describe("filterDateUtils Asia/Manila boundaries and clamping", () => {
  it("parses Manila (+08:00) start/end of day and keeps midnight–07:59 PHT on the correct PH calendar day", () => {
    // 2026-12-23 00:30:00+08:00 is 2026-12-22 16:30:00Z in UTC!
    const earlyMorningPhtIso = "2026-12-22T16:30:00.000Z";
    expect(toManilaCalendarDate(earlyMorningPhtIso)).toBe("2026-12-23");

    const dayStart = parseManilaDayStartMs("2026-12-23")!;
    const dayEnd = parseManilaDayEndMs("2026-12-23")!;
    const ts = Date.parse(earlyMorningPhtIso);
    expect(ts).toBeGreaterThanOrEqual(dayStart);
    expect(ts).toBeLessThanOrEqual(dayEnd);
    expect(dayEnd - dayStart).toBe(86_399_999);
  });

  it("clamps From <= To and formats human-readable MM/DD/YYYY labels", () => {
    expect(clampDateRange("2026-11-20", "2026-11-10", "from")).toEqual({
      from: "2026-11-20",
      to: "2026-11-20",
    });
    expect(clampDateRange("2026-11-20", "2026-11-10", "to")).toEqual({
      from: "2026-11-10",
      to: "2026-11-10",
    });
    expect(
      clampDateRange("2026-12-30", "", "from", { maxDate: "2026-12-23" }),
    ).toEqual({
      from: "2026-12-23",
      to: "",
    });
    expect(formatDateRangeLabel("2026-11-04", "2026-11-09")).toBe(
      "11/04/2026 – 11/09/2026",
    );
    expect(formatDateRangeLabel("2026-11-04", "")).toBe("From 11/04/2026");
  });
});
