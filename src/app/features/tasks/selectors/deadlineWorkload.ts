import type { Task } from "../taskTypes";
import { DEFAULT_WORKLOAD_THRESHOLDS } from "../../workload/types";
import { isActive, parseDueDate } from "./lifecycle";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MANILA = 8 * HOUR;
const OFFICE_HOURS_PER_DAY = 8;

export type WorkloadLevel = "light" | "moderate" | "high" | "very_high" | "unknown";
export interface DeadlineWorkload {
  level: WorkloadLevel; label: string; pressurePercent: number; signal: number;
  activeTasks: number; missingDeadlines: number; overdue: number; explanation: string;
}

function toTenths(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 10) : 0;
}

function priorityMultiplier(priority?: Task["priority"]): number {
  switch (String(priority || "").trim().toLowerCase()) {
    case "urgent":
    case "critical":
      return 1.4;
    case "high":
      return 1.2;
    case "low":
      return 0.8;
    default:
      return 1.0;
  }
}

function statusFactor(status: Task["status"]): number {
  return status === "changes_requested" ? 1.15 : 1.0;
}

/** Weekday office capacity: 08:00-12:00 and 13:00-17:00, Asia/Manila. */
export function workingHoursBetween(start: number, end: number): number {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 0;
  let hours = 0;
  const firstDay = Math.floor((start + MANILA) / DAY) * DAY - MANILA;
  for (let day = firstDay; day < end; day += DAY) {
    const weekday = new Date(day + MANILA).getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    for (const [from, until] of [[8, 12], [13, 17]]) {
      hours += Math.max(0, Math.min(end, day + until * HOUR) - Math.max(start, day + from * HOUR)) / HOUR;
    }
  }
  return hours;
}

export function workloadDeadline(task: Task): number | null {
  const raw = (/^\d{4}-\d{2}-\d{2}T/.test(task.deadline || "") ? task.deadline! : task.dueDate || task.deadline || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const value = Date.parse(`${raw}T23:59:59.999+08:00`);
    return Number.isFinite(value) ? value : null;
  }
  if (/^\d{4}-\d{2}-\d{2}T/.test(raw)) {
    const value = Date.parse(/[zZ]$|[+-]\d{2}:?\d{2}$/.test(raw) ? raw : `${raw}+08:00`);
    return Number.isFinite(value) ? value : null;
  }
  return parseDueDate(task);
}

export function calculateDeadlineWorkload(tasks: Task[], now = Date.now(), employeeId?: string): DeadlineWorkload {
  const active = tasks.filter(
    (task) =>
      isActive(task) &&
      task.status !== "for_review" &&
      (!employeeId || task.assigneeId === employeeId || task.teamMemberIds?.includes(employeeId)),
  );
  const dueSoonHours = DEFAULT_WORKLOAD_THRESHOLDS.dueSoonBusinessDays * OFFICE_HOURS_PER_DAY;
  let missingDeadlines = 0;
  let overdue = 0;
  let dueSoon = 0;
  let leadTasks = 0;
  let totalTenths = 0;

  for (const task of active) {
    const isLead = !employeeId || task.assigneeId === employeeId;
    if (isLead) leadTasks += 1;
    const baseWeight = isLead
      ? DEFAULT_WORKLOAD_THRESHOLDS.weightTaskLead
      : DEFAULT_WORKLOAD_THRESHOLDS.weightTaskContributor;
    totalTenths += toTenths(baseWeight * priorityMultiplier(task.priority) * statusFactor(task.status));

    const due = workloadDeadline(task);
    if (due === null) {
      missingDeadlines += 1;
    } else if (due < now) {
      overdue += 1;
      const severe = now - due >= 7 * DAY;
      totalTenths += toTenths(
        severe
          ? DEFAULT_WORKLOAD_THRESHOLDS.weightOverduePenalty * 1.5
          : DEFAULT_WORKLOAD_THRESHOLDS.weightOverduePenalty,
      );
    } else if (workingHoursBetween(now, due) <= dueSoonHours) {
      dueSoon += 1;
      totalTenths += toTenths(DEFAULT_WORKLOAD_THRESHOLDS.weightDueSoonPenalty);
    }
  }

  const taskCapacityTenths = Math.max(
    10,
    DEFAULT_WORKLOAD_THRESHOLDS.maxActiveTaskLeads * toTenths(DEFAULT_WORKLOAD_THRESHOLDS.weightTaskLead),
  );
  const pointsPercent = Math.round((totalTenths / taskCapacityTenths) * 100);
  const leadCapPercent = Math.round(
    (leadTasks / Math.max(1, DEFAULT_WORKLOAD_THRESHOLDS.maxActiveTaskLeads)) * 100,
  );
  const overdueCapPercent = Math.round(
    (overdue / Math.max(1, DEFAULT_WORKLOAD_THRESHOLDS.maxOverdueItems)) * 100,
  );
  const pressurePercent =
    active.length === 0
      ? 0
      : Math.max(1, Math.min(100, Math.max(pointsPercent, leadCapPercent, overdueCapPercent)));

  const level: WorkloadLevel =
    active.length === 0
      ? "light"
      : overdue > 0 || pressurePercent >= 85
        ? "very_high"
        : pressurePercent >= 70
          ? "high"
          : missingDeadlines === active.length
            ? "unknown"
            : pressurePercent >= 35
              ? "moderate"
              : "light";
  const label = overdue ? "Overdue work" : active.length ? "Active work" : "No active work";
  const dueSoonNote = dueSoon > 0 ? `, ${dueSoon} due soon` : "";

  return {
    level,
    label,
    pressurePercent,
    signal: overdue ? 100 : active.length ? 55 : 0,
    activeTasks: active.length,
    missingDeadlines,
    overdue,
    explanation: `${active.length} active task(s), ${overdue} overdue${dueSoonNote}, ${missingDeadlines} without a due date.`,
  };
}
