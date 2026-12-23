// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
vi.mock("../../src/app/features/analytics/hooks/useAnalyticsFunding", () => ({
  useAnalyticsFunding: () => ({ data: new Map(), errors: new Set() }),
}));
vi.mock("../../src/app/features/nested-work", () => ({
  fetchWorkEvents: vi.fn(async () => ({ events: [], more: false })),
  presentWorkEvent: vi.fn(),
}));
import { DeliveryAnalytics } from "../../src/app/features/analytics/components/DeliveryAnalytics";
import type { AnalyticsInput } from "../../src/app/features/analytics/types";
afterEach(cleanup);
const input: AnalyticsInput = {
  people: [{ id: "lead", name: "Gabriel" }],
  projects: [{ id: "p", title: "Seminar", status: "active" }],
  tasks: [
    {
      id: "a",
      title: "Prepare",
      status: "todo",
      assigneeId: "lead",
      linkedProjectId: "p",
      deadline: "2026-11-05",
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: "b",
      title: "Finish",
      status: "completed",
      assigneeId: "lead",
      linkedProjectId: "p",
      createdAt: 1,
      updatedAt: 1,
    },
  ] as any,
  facts: {
    subtasks: [],
    progress: [],
    submissions: [],
    statusHistory: [],
    evidence: [],
  },
};
it("keeps the home overview graphical and opens a task drilldown from a donut legend", () => {
  render(<DeliveryAnalytics input={input} overview onOpenTask={vi.fn()} />);
  expect(screen.queryByRole("table")).toBeNull();
  fireEvent.click(
    within(screen.getByRole("region", { name: "Task status" })).getByRole(
      "button",
      { name: /Completed/ },
    ),
  );
  const table = screen.getByRole("table", { name: "Task analytics" });
  expect(within(table).getByText("Finish")).toBeTruthy();
  expect(within(table).queryByText("Prepare")).toBeNull();
});
it("opens a real task from detailed analytics and applies a deadline range", () => {
  const open = vi.fn();
  render(
    <DeliveryAnalytics input={input} initialTable="tasks" onOpenTask={open} />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Filter" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Deadline" }));
  fireEvent.change(screen.getByLabelText("Deadline From"), {
    target: { value: "2026-11-04" },
  });
  const table = screen.getByRole("table", { name: "Task analytics" });
  expect(within(table).queryByText("Finish")).toBeNull();
  fireEvent.click(within(table).getByRole("button", { name: "Prepare" }));
  expect(open).toHaveBeenCalledWith(input.tasks[0]);
});
it("does not turn failed analytics reads into successful zero charts or employee comparisons", () => {
  render(
    <DeliveryAnalytics
      input={input}
      onOpenTask={vi.fn()}
      error="Access could not be verified"
    />,
  );
  expect(screen.getByRole("alert").textContent).toContain(
    "Access could not be verified",
  );
  expect(screen.queryByRole("table")).toBeNull();
  expect(screen.queryByRole("img")).toBeNull();
});

it("drills active workload into unfinished tasks rather than completed work", () => {
  render(<DeliveryAnalytics input={input} overview onOpenTask={vi.fn()} />);
  fireEvent.click(within(screen.getByRole("region", {name:"Team workload"})).getByRole("button", {name:/Gabriel/}));
  const table=screen.getByRole("table", {name:"Task analytics"});
  expect(within(table).getByText("Prepare")).toBeTruthy();
  expect(within(table).queryByText("Finish")).toBeNull();
});

it("opens project analysis from the office selector and drills down to task records", async () => {
  const open = vi.fn();
  render(<DeliveryAnalytics input={input} projectAnalysis onOpenTask={open} />);
  expect(screen.getByRole("region", { name: "Project completion" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Filter" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Project" }));
  fireEvent.click(screen.getByRole("option", { name: "Seminar" }));
  const team = screen.getByRole("table", { name: "Team comparison" });
  fireEvent.click(within(team).getByRole("button", { name: "Tasks as lead" }));
  expect(within(team).getByRole("columnheader", { name: "Tasks as lead" }).getAttribute("aria-sort")).toBe("ascending");
  fireEvent.click(within(team).getByRole("button", { name: "Gabriel" }));
  expect(screen.getByText("All tasks · Gabriel · 2 tasks")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "View 1 task still open" }));
  const records = screen.getByRole("table", { name: "Task records" });
  expect(within(records).queryByText("Finish")).toBeNull();
  fireEvent.click(within(records).getByRole("button", { name: "Assignment history for Prepare" }));
  expect(await within(records).findByText("No lead transfers found.")).toBeTruthy();
  fireEvent.click(within(records).getByRole("button", { name: "Prepare", exact: true }));
  expect(open).toHaveBeenCalledWith(input.tasks[0]);
  fireEvent.click(screen.getByRole("button", { name: /^Project:.*Seminar/i }));
  fireEvent.click(screen.getByRole("option", { name: "All projects" }));
  expect(screen.queryByRole("heading", { name: "Project analysis" })).toBeNull();
});

it("keeps delivery chart panels at a static scrollable height, shows more than 8 entries, and uses MM/DD/YYYY week ranges", () => {
  const manyInput: AnalyticsInput = {
    people: Array.from({ length: 10 }, (_, i) => ({
      id: `person-${i + 1}`,
      name: `Member ${String(i + 1).padStart(2, "0")}`,
    })),
    projects: Array.from({ length: 10 }, (_, i) => ({
      id: `proj-${i + 1}`,
      title: `Project ${String(i + 1).padStart(2, "0")}`,
      status: "active",
    })),
    tasks: Array.from({ length: 10 }, (_, i) => ({
      id: `task-${i + 1}`,
      title: `Task ${i + 1}`,
      status: "todo",
      assigneeId: `person-${i + 1}`,
      linkedProjectId: `proj-${i + 1}`,
      deadline: "2026-12-30",
      createdAt: 1,
      updatedAt: 1,
    })) as any,
    facts: {
      subtasks: [],
      progress: [],
      submissions: [],
      statusHistory: [],
      evidence: [],
    },
    now: Date.parse("2026-12-23T00:00:00+08:00"),
  };

  render(<DeliveryAnalytics input={manyInput} onOpenTask={vi.fn()} />);

  for (const title of [
    "Task status",
    "Project completion",
    "Team workload",
    "Weekly completions",
  ]) {
    expect(
      screen.getByRole("region", { name: title }).classList.contains("ea-panel--chart"),
    ).toBe(true);
  }

  expect(
    within(screen.getByRole("region", { name: "Project completion" })).getByText("Project 10"),
  ).toBeTruthy();
  expect(
    within(screen.getByRole("region", { name: "Team workload" })).getByText("Member 10"),
  ).toBeTruthy();

  const weekly = screen.getByRole("region", { name: "Weekly completions" });
  expect(weekly.textContent).toMatch(/\d{2}\/\d{2}\/\d{4} to \d{2}\/\d{2}\/\d{4}/);
  expect(weekly.textContent).not.toMatch(/\d{4}-\d{2}-\d{2} to \d{4}-\d{2}-\d{2}/);
});
