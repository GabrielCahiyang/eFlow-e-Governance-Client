import type { ReactNode } from 'react';

export interface FilterOption {
  value: string;
  label: string;
  hint?: string;
}

export interface DateRangePreset {
  id: string;
  label: string;
  from: string;
  to: string;
}

export interface FilterSelectFacet {
  id: string;
  kind: 'select';
  label: string;
  icon?: ReactNode;
  value: string;
  /** Value representing the inactive / "all" state. Defaults to `""`. */
  defaultValue?: string;
  /** Label shown for the clear / all option inside the facet list. */
  allLabel?: string;
  options: FilterOption[];
  onChange: (value: string) => void;
  /** Enables search input inside the facet popover (auto-enabled when options.length >= 8). */
  searchable?: boolean;
  hidden?: boolean;
  disabled?: boolean;
  tone?: 'default' | 'danger';
  /** Keep chip visible even when value equals defaultValue (e.g. mandatory scope picker). */
  alwaysShowChip?: boolean;
  /** If true, clicking × resets to defaultValue (default true unless alwaysShowChip). */
  removable?: boolean;
}

export interface FilterDateRangeFacet {
  id: string;
  kind: 'date-range';
  label: string;
  icon?: ReactNode;
  from: string;
  to: string;
  /** Optional defaults (e.g., Fiscal Year bounds); cleared when reset if omitted. */
  defaultFrom?: string;
  defaultTo?: string;
  fromLabel?: string;
  toLabel?: string;
  minDate?: string;
  maxDate?: string;
  /** 'upcoming' offers Today / Next 7 days / This month; 'past' offers Today / Last 7 days / Last 30 days / This month. */
  presetMode?: 'upcoming' | 'past' | 'none';
  presets?: DateRangePreset[];
  onChange: (next: { from: string; to: string }) => void;
  hidden?: boolean;
  disabled?: boolean;
}

export interface FilterToggleFacet {
  id: string;
  kind: 'toggle';
  label: string;
  activeLabel?: string;
  description?: string;
  icon?: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  count?: number;
  tone?: 'default' | 'danger';
  /** Pin as a 1-click pill directly on the filter bar. */
  pinned?: boolean;
  hidden?: boolean;
  disabled?: boolean;
}

export interface FilterTextFacet {
  id: string;
  kind: 'text';
  label: string;
  icon?: ReactNode;
  value: string;
  placeholder?: string;
  maxLength?: number;
  onChange: (value: string) => void;
  hidden?: boolean;
  disabled?: boolean;
}

export type WorkspaceFilterFacet =
  | FilterSelectFacet
  | FilterDateRangeFacet
  | FilterToggleFacet
  | FilterTextFacet;

export interface FilterCustomChip {
  id: string;
  label: string;
  tone?: 'default' | 'danger';
  onRemove: () => void;
}

export interface FilterSortConfig {
  label?: string;
  ariaLabel?: string;
  value: string;
  defaultValue?: string;
  options: FilterOption[];
  onChange: (value: string) => void;
}

export interface FilterSearchConfig {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  ariaLabel?: string;
  maxLength?: number;
}

export interface WorkspaceFilterBarProps {
  ariaLabel?: string;
  className?: string;
  /** Tighter spacing for embedded narrow dialogs such as NotificationBell. */
  compact?: boolean;
  search?: FilterSearchConfig;
  facets: WorkspaceFilterFacet[];
  /** Read-only dismissible chips representing external cross-filters (e.g., chart slice selections). */
  externalChips?: FilterCustomChip[];
  sort?: FilterSortConfig;
  /** Live matching item count shown on the toolbar and mobile sheet primary CTA. */
  resultCount?: number;
  /** Optional total unfiltered count for "X of Y" display. */
  totalCount?: number;
  /** Noun used in live count text, e.g. "tasks", "projects", "events". */
  resultLabel?: string;
  /** Explicit result status string override (e.g. "3 visible tasks"). */
  resultText?: string;
  /** Called when clicking Reset / Clear filters. */
  onReset?: () => void;
  resetLabel?: string;
  /** Optional custom slot before the search input (e.g., table selector on Data Explorer). */
  leadingSlot?: ReactNode;
  /** Optional utility controls pinned to the right (e.g., Sound / Refresh / Mark all read). */
  trailingSlot?: ReactNode;
  mobileTitle?: string;
  /** Disables the <768px Bottom Sheet (useful inside popovers/modals). */
  disableMobileSheet?: boolean;
  /** Optional custom button label inside the mobile sheet footer (e.g. "Apply filters"). */
  mobileApplyLabel?: string;
  /** Optional callback fired when the mobile sheet CTA is clicked. */
  onMobileApply?: () => void;
}
