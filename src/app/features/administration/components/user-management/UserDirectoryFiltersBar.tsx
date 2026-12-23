import { useMemo } from "react";
import {
  WorkspaceFilterBar,
  type WorkspaceFilterFacet,
} from "../../../../components/ui/filters";
import {
  DEFAULT_USER_DIRECTORY_FILTERS,
  type UserDirectoryFilters,
  type UserDirectorySort,
  type UserDirectoryStatus,
} from "../../selectors/userDirectory";
import { ROLE_OPTIONS } from "./userManagementPrimitives";

export function UserDirectoryFiltersBar({
  value,
  onChange,
  roleOptions = ROLE_OPTIONS,
}: {
  value: UserDirectoryFilters;
  onChange: (next: UserDirectoryFilters) => void;
  roleOptions?: { value: string; label: string }[];
}) {
  const update = <K extends keyof UserDirectoryFilters>(
    key: K,
    nextValue: UserDirectoryFilters[K],
  ) => {
    onChange({ ...value, [key]: nextValue });
  };

  const facets: WorkspaceFilterFacet[] = useMemo(
    () => [
      {
        id: "role",
        kind: "select",
        label: "Role",
        value: value.role,
        defaultValue: "all",
        allLabel: "All roles",
        options: roleOptions,
        onChange: (nextRole) => update("role", nextRole),
      },
      {
        id: "status",
        kind: "select",
        label: "Status",
        value: value.status,
        defaultValue: "all",
        allLabel: "All statuses",
        options: [
          { value: "active", label: "Active" },
          { value: "inactive", label: "Inactive" },
        ],
        onChange: (nextStatus) =>
          update("status", nextStatus as UserDirectoryStatus),
      },
    ],
    [value, roleOptions],
  );

  return (
    <div data-testid="user-directory-filters" className="min-w-0">
      <WorkspaceFilterBar
        compact
        disableMobileSheet
        ariaLabel="User directory filters"
        facets={facets}
        sort={{
          label: "Sort",
          ariaLabel: "Sort users",
          value: value.sort,
          defaultValue: "name-asc",
          options: [
            { value: "name-asc", label: "Name · A–Z" },
            { value: "name-desc", label: "Name · Z–A" },
            { value: "workload-desc", label: "Highest workload" },
          ],
          onChange: (nextSort) => update("sort", nextSort as UserDirectorySort),
        }}
        onReset={() => onChange(DEFAULT_USER_DIRECTORY_FILTERS)}
        resetLabel="Reset"
      />
    </div>
  );
}
