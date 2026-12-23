import { Activity, Calendar as CalendarIcon } from "lucide-react";
import { WorkspaceFilterBar } from "../../../components/ui/filters";
import { getPhilippineCalendarDate } from "../../../shared/calendarDates";
import { DEFAULT_ACTIVITY_FILTERS, type ActivityFilters } from "./types";

export function ActivityFilterControls({
  filters,
  onChange,
  resultCount,
}: {
  filters: ActivityFilters;
  size?: number;
  onChange: (patch: Partial<ActivityFilters>) => void;
  onSize?: (size: number) => void;
  resultCount?: number;
}) {
  return (
    <WorkspaceFilterBar
      ariaLabel="Activity filters"
      mobileTitle="Filter activity"
      search={{
        value: filters.search,
        onChange: (search) => onChange({ search }),
        placeholder: "Search activity, actor, or detail…",
        ariaLabel: "Search activity",
        maxLength: 500,
      }}
      facets={[
        {
          id: "kind",
          kind: "select",
          label: "Activity type",
          icon: <Activity size={14} aria-hidden="true" />,
          value: filters.kind,
          defaultValue: "all",
          allLabel: "All activity",
          options: [
            { value: "project", label: "Project & delegation" },
            { value: "status", label: "Status" },
            { value: "progress", label: "Progress" },
            { value: "submission", label: "Reviews" },
          ],
          onChange: (kind) => onChange({ kind: kind as ActivityFilters["kind"] }),
        },
        {
          id: "dates",
          kind: "date-range",
          label: "Date range",
          icon: <CalendarIcon size={14} aria-hidden="true" />,
          from: filters.from,
          to: filters.to,
          maxDate: getPhilippineCalendarDate(),
          presetMode: "past",
          onChange: ({ from, to }) => onChange({ from, to }),
        },
      ]}
      resultCount={resultCount}
      resultLabel="events"
      onReset={() => onChange(DEFAULT_ACTIVITY_FILTERS)}
      resetLabel="Clear activity filters"
    />
  );
}
