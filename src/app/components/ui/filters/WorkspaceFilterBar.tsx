import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDownUp,
  ArrowLeft,
  Calendar as CalendarIcon,
  Check,
  ChevronDown,
  Plus,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { ConfirmationPopoverLayer } from '../OverlayPopoverLayer';
import { FilterBottomSheet } from './FilterBottomSheet';
import { FilterDateRange } from './FilterDateRange';
import { formatDateRangeLabel, getManilaDatePresets } from './filterDateUtils';
import type {
  FilterDateRangeFacet,
  FilterSelectFacet,
  FilterTextFacet,
  FilterToggleFacet,
  WorkspaceFilterBarProps,
  WorkspaceFilterFacet,
} from './types';
import './workspaceFilters.css';

type OpenPopover =
  | { kind: 'add'; selectedFacetId?: string }
  | { kind: 'facet'; facetId: string }
  | { kind: 'sort' }
  | null;

interface PopoverCoords {
  top: number;
  left: number;
}

const VIEWPORT_MARGIN = 12;
const POPOVER_GAP = 6;

function useIsMobileViewport(disabled?: boolean): boolean {
  const [mobile, setMobile] = useState(() => {
    if (disabled || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false;
    }
    return window.matchMedia('(max-width: 767px)').matches;
  });

  useEffect(() => {
    if (disabled || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      setMobile(false);
      return;
    }
    const mq = window.matchMedia('(max-width: 767px)');
    const sync = () => setMobile(mq.matches);
    sync();
    mq.addEventListener?.('change', sync);
    return () => mq.removeEventListener?.('change', sync);
  }, [disabled]);

  return mobile;
}

function isFacetActive(facet: WorkspaceFilterFacet): boolean {
  if (facet.hidden) return false;
  switch (facet.kind) {
    case 'select': {
      const def = facet.defaultValue ?? '';
      return facet.value !== def;
    }
    case 'date-range': {
      const defFrom = facet.defaultFrom ?? '';
      const defTo = facet.defaultTo ?? '';
      return facet.from !== defFrom || facet.to !== defTo;
    }
    case 'toggle':
      return Boolean(facet.checked);
    case 'text':
      return Boolean(facet.value.trim());
  }
}

function getFacetDisplayValue(facet: WorkspaceFilterFacet): string {
  switch (facet.kind) {
    case 'select': {
      const found = facet.options.find((o) => o.value === facet.value);
      if (found) return found.label;
      if (facet.value === (facet.defaultValue ?? '')) return facet.allLabel || 'All';
      return facet.value;
    }
    case 'date-range': {
      const presets =
        facet.presets ??
        (facet.presetMode === 'none'
          ? []
          : getManilaDatePresets(facet.presetMode ?? 'upcoming', facet.maxDate));
      return formatDateRangeLabel(facet.from, facet.to, presets);
    }
    case 'toggle':
      return facet.activeLabel || facet.label;
    case 'text':
      return facet.value.trim();
  }
}

function clearSingleFacet(facet: WorkspaceFilterFacet): void {
  switch (facet.kind) {
    case 'select':
      facet.onChange(facet.defaultValue ?? '');
      break;
    case 'date-range':
      facet.onChange({ from: facet.defaultFrom ?? '', to: facet.defaultTo ?? '' });
      break;
    case 'toggle':
      facet.onChange(false);
      break;
    case 'text':
      facet.onChange('');
      break;
  }
}

function SelectFacetList({
  facet,
  onPicked,
}: {
  facet: FilterSelectFacet;
  onPicked: () => void;
}) {
  const [optionQuery, setOptionQuery] = useState('');
  const showSearch = facet.searchable ?? facet.options.length >= 8;
  const defaultVal = facet.defaultValue ?? '';
  const hasDefaultInOptions = facet.options.some((opt) => opt.value === defaultVal);
  const trimmed = optionQuery.trim().toLowerCase();
  const visibleOptions = trimmed
    ? facet.options.filter(
        (opt) =>
          opt.label.toLowerCase().includes(trimmed) ||
          (opt.hint && opt.hint.toLowerCase().includes(trimmed)),
      )
    : facet.options;

  return (
    <div className="eflow-fb-list-wrap">
      {showSearch && (
        <div className="eflow-fb-popover-search">
          <Search size={13} aria-hidden="true" />
          <input
            type="text"
            maxLength={80}
            autoFocus
            placeholder={`Search ${facet.label.toLowerCase()}…`}
            aria-label={`Search ${facet.label.toLowerCase()} options`}
            value={optionQuery}
            onChange={(event) => setOptionQuery(event.target.value)}
          />
          {optionQuery && (
            <button
              type="button"
              aria-label="Clear option search"
              onClick={() => setOptionQuery('')}
            >
              <X size={12} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
      <div className="eflow-fb-option-list" role="listbox" aria-label={facet.label}>
        {!trimmed && !hasDefaultInOptions && (
          <button
            type="button"
            role="option"
            aria-selected={facet.value === defaultVal}
            className={`eflow-fb-option${facet.value === defaultVal ? ' is-selected' : ''}`}
            onClick={() => {
              facet.onChange(defaultVal);
              onPicked();
            }}
          >
            <span className="eflow-fb-option__label">{facet.allLabel || `All ${facet.label.toLowerCase()}`}</span>
            {facet.value === defaultVal && <Check size={14} aria-hidden="true" />}
          </button>
        )}
        {visibleOptions.length > 0 ? (
          visibleOptions.map((opt) => {
            const selected = facet.value === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={selected}
                className={`eflow-fb-option${selected ? ' is-selected' : ''}`}
                onClick={() => {
                  facet.onChange(opt.value);
                  onPicked();
                }}
              >
                <span className="eflow-fb-option__text">
                  <span className="eflow-fb-option__label">{opt.label}</span>
                  {opt.hint && <span className="eflow-fb-option__hint">{opt.hint}</span>}
                </span>
                {selected && <Check size={14} aria-hidden="true" />}
              </button>
            );
          })
        ) : (
          <p className="eflow-fb-empty-options">No matching {facet.label.toLowerCase()}.</p>
        )}
      </div>
    </div>
  );
}

function TextFacetEditor({
  facet,
  onDone,
}: {
  facet: FilterTextFacet;
  onDone: () => void;
}) {
  return (
    <div className="eflow-fb-text-editor">
      <input
        type="text"
        maxLength={facet.maxLength ?? 120}
        autoFocus
        placeholder={facet.placeholder || `Enter ${facet.label.toLowerCase()}…`}
        aria-label={facet.label}
        value={facet.value}
        onChange={(event) => facet.onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            onDone();
          }
        }}
      />
      <div className="eflow-fb-text-editor__actions">
        {facet.value && (
          <button type="button" className="eflow-fb-text-btn" onClick={() => facet.onChange('')}>
            Clear
          </button>
        )}
        <button type="button" className="eflow-fb-done-btn" onClick={onDone}>
          Done
        </button>
      </div>
    </div>
  );
}

export function WorkspaceFilterBar({
  ariaLabel = 'Filters',
  className = '',
  compact = false,
  search,
  facets,
  externalChips = [],
  sort,
  resultCount,
  totalCount,
  resultLabel = 'results',
  resultText,
  onReset,
  resetLabel = 'Clear filters',
  leadingSlot,
  trailingSlot,
  mobileTitle = 'Filters',
  disableMobileSheet = false,
  mobileApplyLabel,
  onMobileApply,
}: WorkspaceFilterBarProps) {
  const isMobile = useIsMobileViewport(disableMobileSheet);
  const [openPopover, setOpenPopover] = useState<OpenPopover>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [coords, setCoords] = useState<PopoverCoords | null>(null);
  const anchorRef = useRef<HTMLElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const visibleFacets = useMemo(() => facets.filter((f) => !f.hidden), [facets]);

  const pinnedToggles = useMemo(
    () =>
      visibleFacets.filter(
        (f): f is FilterToggleFacet => f.kind === 'toggle' && Boolean(f.pinned),
      ),
    [visibleFacets],
  );

  const facetPool = useMemo(
    () => visibleFacets.filter((f) => !(f.kind === 'toggle' && f.pinned)),
    [visibleFacets],
  );

  const activeChipFacets = useMemo(
    () =>
      facetPool.filter(
        (f) => isFacetActive(f) || (f.kind === 'select' && f.alwaysShowChip),
      ),
    [facetPool],
  );

  const addableFacets = useMemo(
    () =>
      facetPool.filter(
        (f) => !isFacetActive(f) && !(f.kind === 'select' && f.alwaysShowChip) && !f.disabled,
      ),
    [facetPool],
  );

  const activeFilterCount = useMemo(() => {
    const facetCount = visibleFacets.filter(isFacetActive).length;
    const extCount = externalChips.length;
    return facetCount + extCount;
  }, [externalChips.length, visibleFacets]);

  const hasSearch = Boolean(search?.value.trim());
  const sortChanged = Boolean(sort && sort.defaultValue !== undefined && sort.value !== sort.defaultValue);
  const hasAnyActive = activeFilterCount > 0 || hasSearch || sortChanged;

  const handleResetAll = () => {
    setOpenPopover(null);
    if (onReset) {
      onReset();
      return;
    }
    search?.onChange('');
    visibleFacets.forEach(clearSingleFacet);
    externalChips.forEach((chip) => chip.onRemove());
    if (sort && sort.defaultValue !== undefined) {
      sort.onChange(sort.defaultValue);
    }
  };

  useLayoutEffect(() => {
    if (!openPopover || isMobile) {
      setCoords(null);
      return;
    }
    const updatePosition = () => {
      const anchor = anchorRef.current;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        setCoords({ top: 0, left: 0 });
        return;
      }
      const pop = popoverRef.current;
      const popWidth = pop?.offsetWidth || 268;
      const popHeight = pop?.offsetHeight || 260;
      const vw = window.innerWidth || 1024;
      const vh = window.innerHeight || 768;

      const left = Math.max(
        VIEWPORT_MARGIN,
        Math.min(rect.left, vw - popWidth - VIEWPORT_MARGIN),
      );
      const fitsBelow = rect.bottom + POPOVER_GAP + popHeight <= vh - VIEWPORT_MARGIN;
      const top = fitsBelow
        ? rect.bottom + POPOVER_GAP
        : Math.max(VIEWPORT_MARGIN, rect.top - popHeight - POPOVER_GAP);
      setCoords({ top, left });
    };

    updatePosition();
    const raf = window.requestAnimationFrame(updatePosition);
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [openPopover, isMobile]);

  useEffect(() => {
    if (!openPopover) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (anchorRef.current?.contains(target)) return;
      // Do not dismiss when interacting with a nested Radix popover (e.g. DateInput calendar).
      if (target.closest('[data-slot="popover-content"]')) return;
      setOpenPopover(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpenPopover(null);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [openPopover]);

  const openAnchoredPopover = (triggerEl: HTMLElement, next: OpenPopover) => {
    if (
      openPopover &&
      next &&
      openPopover.kind === next.kind &&
      (openPopover.kind !== 'facet' || (next.kind === 'facet' && openPopover.facetId === next.facetId))
    ) {
      setOpenPopover(null);
      return;
    }
    anchorRef.current = triggerEl;
    setOpenPopover(next);
  };

  const formattedResultStatus = (() => {
    if (resultText) return resultText;
    if (typeof resultCount !== 'number') return '';
    const noun = resultCount === 1 ? resultLabel.replace(/s$/, '') : resultLabel;
    if (typeof totalCount === 'number' && totalCount !== resultCount) {
      return `${resultCount.toLocaleString('en-PH')} of ${totalCount.toLocaleString('en-PH')} ${resultLabel}`;
    }
    return `${resultCount.toLocaleString('en-PH')} ${noun}`;
  })();

  const activeSortOption = sort?.options.find((o) => o.value === sort.value);

  const renderDesktopPopover = () => {
    if (!openPopover || isMobile) return null;

    let heading = '';
    let showBack = false;
    let body: React.ReactNode = null;

    if (openPopover.kind === 'sort' && sort) {
      heading = sort.label || 'Sort by';
      body = (
        <div className="eflow-fb-option-list" role="listbox" aria-label={heading}>
          {sort.options.map((opt) => {
            const selected = sort.value === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={selected}
                className={`eflow-fb-option${selected ? ' is-selected' : ''}`}
                onClick={() => {
                  sort.onChange(opt.value);
                  setOpenPopover(null);
                }}
              >
                <span className="eflow-fb-option__label">{opt.label}</span>
                {selected && <Check size={14} aria-hidden="true" />}
              </button>
            );
          })}
        </div>
      );
    } else if (openPopover.kind === 'add' && !openPopover.selectedFacetId) {
      heading = 'Add filter';
      body = (
        <div className="eflow-fb-option-list" role="menu" aria-label="Available filters">
          {addableFacets.map((facet) => (
            <button
              key={facet.id}
              type="button"
              role="menuitem"
              className="eflow-fb-option"
              onClick={() => {
                if (facet.kind === 'toggle') {
                  facet.onChange(true);
                  setOpenPopover(null);
                } else {
                  setOpenPopover({ kind: 'add', selectedFacetId: facet.id });
                }
              }}
            >
              <span className="eflow-fb-option__with-icon">
                {facet.icon ?? (facet.kind === 'date-range' ? <CalendarIcon size={14} aria-hidden="true" /> : null)}
                <span className="eflow-fb-option__label">{facet.label}</span>
              </span>
              <ChevronDown size={13} className="-rotate-90 opacity-60" aria-hidden="true" />
            </button>
          ))}
        </div>
      );
    } else {
      const targetId =
        openPopover.kind === 'facet'
          ? openPopover.facetId
          : openPopover.kind === 'add'
            ? openPopover.selectedFacetId
            : undefined;
      const facet = visibleFacets.find((f) => f.id === targetId);
      if (!facet) return null;
      heading = facet.label;
      showBack = openPopover.kind === 'add';
      if (facet.kind === 'select') {
        body = <SelectFacetList facet={facet} onPicked={() => setOpenPopover(null)} />;
      } else if (facet.kind === 'date-range') {
        body = (
          <FilterDateRange
            facet={facet as FilterDateRangeFacet}
            onDone={() => setOpenPopover(null)}
          />
        );
      } else if (facet.kind === 'text') {
        body = <TextFacetEditor facet={facet} onDone={() => setOpenPopover(null)} />;
      }
    }

    const popoverNode = (
      <ConfirmationPopoverLayer>
        <div
          ref={popoverRef}
          role="dialog"
          aria-label={heading}
          className={`eflow-fb-popover${
            openPopover.kind === 'facet' || (openPopover.kind === 'add' && openPopover.selectedFacetId)
              ? ' eflow-fb-popover--wide'
              : ''
          }`}
          style={
            coords
              ? { top: `${coords.top}px`, left: `${coords.left}px` }
              : { top: '-9999px', left: '-9999px' }
          }
        >
          <div className="eflow-fb-popover__head">
            {showBack ? (
              <button
                type="button"
                className="eflow-fb-back-btn"
                onClick={() => setOpenPopover({ kind: 'add' })}
              >
                <ArrowLeft size={13} aria-hidden="true" />
                <span>{heading}</span>
              </button>
            ) : (
              <span className="eflow-fb-popover__title">{heading}</span>
            )}
            <button
              type="button"
              className="eflow-fb-popover__close"
              aria-label={`Close ${heading.toLowerCase()}`}
              onClick={() => setOpenPopover(null)}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
          {body}
        </div>
      </ConfirmationPopoverLayer>
    );

    if (typeof document !== 'undefined' && document.body) {
      return createPortal(popoverNode, document.body);
    }
    return popoverNode;
  };

  if (isMobile) {
    const mobileBadgeCount = activeFilterCount + Number(sortChanged);
    const hasMobileStrip =
      pinnedToggles.length > 0 || activeChipFacets.length > 0 || externalChips.length > 0;

    return (
      <div
        className={`eflow-fb eflow-fb--mobile${compact ? ' eflow-fb--compact' : ''} ${className}`.trim()}
        role="region"
        aria-label={ariaLabel}
      >
        <div className="eflow-fb__mobile-row">
          {leadingSlot}
          {search && (
            <div className="eflow-fb-search eflow-fb-search--grow">
              <Search size={15} className="eflow-fb-search__icon" aria-hidden="true" />
              <input
                id={search.id}
                type="text"
                inputMode="search"
                maxLength={search.maxLength ?? 120}
                aria-label={search.ariaLabel || search.placeholder || 'Search'}
                placeholder={search.placeholder || 'Search…'}
                value={search.value}
                onChange={(event) => search.onChange(event.target.value)}
              />
              {search.value && (
                <button
                  type="button"
                  className="eflow-fb-search__clear"
                  aria-label="Clear search"
                  onClick={() => search.onChange('')}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              )}
            </div>
          )}

          {(visibleFacets.length > 0 || sort) && (
            <button
              type="button"
              className={`eflow-fb-mobile-trigger${mobileBadgeCount > 0 ? ' is-active' : ''}`}
              aria-label={
                mobileBadgeCount > 0
                  ? `${mobileTitle}, ${mobileBadgeCount} active`
                  : mobileTitle
              }
              onClick={() => setSheetOpen(true)}
            >
              <SlidersHorizontal size={15} aria-hidden="true" />
              <span>Filter</span>
              {mobileBadgeCount > 0 && (
                <span className="eflow-fb-badge">{mobileBadgeCount}</span>
              )}
            </button>
          )}
          {trailingSlot}
        </div>

        {hasMobileStrip && (
          <div className="eflow-fb__mobile-strip" aria-label="Quick and active filters">
            {pinnedToggles.map((toggle) => (
              <button
                key={toggle.id}
                type="button"
                aria-pressed={toggle.checked}
                disabled={toggle.disabled}
                className={`eflow-fb-toggle-pill${toggle.checked ? ' is-active' : ''}${
                  toggle.tone === 'danger' ? ' is-danger' : ''
                }`}
                onClick={() => toggle.onChange(!toggle.checked)}
              >
                <span className="eflow-fb-toggle-dot" aria-hidden="true" />
                <span>{toggle.checked && toggle.activeLabel ? toggle.activeLabel : toggle.label}</span>
                {typeof toggle.count === 'number' && (
                  <span className="eflow-fb-count-inline">({toggle.count})</span>
                )}
              </button>
            ))}

            {activeChipFacets.map((facet) => {
              const valueLabel = getFacetDisplayValue(facet);
              const removable =
                facet.kind !== 'select' || (facet.removable !== false && !facet.alwaysShowChip);
              return (
                <div
                  key={facet.id}
                  className={`eflow-fb-chip${
                    'tone' in facet && facet.tone === 'danger' ? ' is-danger' : ''
                  }`}
                >
                  <button
                    type="button"
                    className="eflow-fb-chip__main"
                    onClick={() => setSheetOpen(true)}
                  >
                    <span className="eflow-fb-chip__key">{facet.label}:</span>
                    <span className="eflow-fb-chip__val">{valueLabel}</span>
                  </button>
                  {removable && (
                    <button
                      type="button"
                      className="eflow-fb-chip__remove"
                      aria-label={`Remove ${facet.label}: ${valueLabel}`}
                      onClick={() => clearSingleFacet(facet)}
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  )}
                </div>
              );
            })}

            {externalChips.map((chip) => (
              <div
                key={chip.id}
                className={`eflow-fb-chip${chip.tone === 'danger' ? ' is-danger' : ''}`}
              >
                <span className="eflow-fb-chip__static">{chip.label}</span>
                <button
                  type="button"
                  className="eflow-fb-chip__remove"
                  aria-label={`Remove ${chip.label}`}
                  onClick={chip.onRemove}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </div>
            ))}

            {hasAnyActive && (
              <button type="button" className="eflow-fb-reset" onClick={handleResetAll}>
                {resetLabel}
              </button>
            )}
          </div>
        )}

        {formattedResultStatus && (
          <div className="eflow-fb__mobile-status" role="status">
            {formattedResultStatus}
          </div>
        )}

        <FilterBottomSheet
          open={sheetOpen}
          title={mobileTitle}
          facets={visibleFacets}
          sort={sort}
          hasActiveFilters={hasAnyActive}
          resultCount={resultCount}
          resultLabel={resultLabel}
          applyLabel={mobileApplyLabel}
          onReset={handleResetAll}
          onClose={() => setSheetOpen(false)}
          onApply={onMobileApply}
        />
      </div>
    );
  }

  return (
    <div
      className={`eflow-fb${compact ? ' eflow-fb--compact' : ''} ${className}`.trim()}
      role="region"
      aria-label={ariaLabel}
    >
      <div className="eflow-fb__row">
        {leadingSlot}

        {search && (
          <div className="eflow-fb-search">
            <Search size={15} className="eflow-fb-search__icon" aria-hidden="true" />
            <input
              id={search.id}
              type="text"
              inputMode="search"
              maxLength={search.maxLength ?? 120}
              aria-label={search.ariaLabel || search.placeholder || 'Search'}
              placeholder={search.placeholder || 'Search…'}
              value={search.value}
              onChange={(event) => search.onChange(event.target.value)}
            />
            {search.value && (
              <button
                type="button"
                className="eflow-fb-search__clear"
                aria-label="Clear search"
                onClick={() => search.onChange('')}
              >
                <X size={13} aria-hidden="true" />
              </button>
            )}
          </div>
        )}

        {pinnedToggles.map((toggle) => (
          <button
            key={toggle.id}
            type="button"
            aria-pressed={toggle.checked}
            disabled={toggle.disabled}
            className={`eflow-fb-toggle-pill${toggle.checked ? ' is-active' : ''}${
              toggle.tone === 'danger' ? ' is-danger' : ''
            }`}
            onClick={() => toggle.onChange(!toggle.checked)}
          >
            <span className="eflow-fb-toggle-dot" aria-hidden="true" />
            <span>{toggle.checked && toggle.activeLabel ? toggle.activeLabel : toggle.label}</span>
            {typeof toggle.count === 'number' && (
              <span className="eflow-fb-count-inline">({toggle.count})</span>
            )}
          </button>
        ))}

        {activeChipFacets.map((facet) => {
          const valueLabel = getFacetDisplayValue(facet);
          const removable =
            facet.kind !== 'select' || (facet.removable !== false && !facet.alwaysShowChip);
          const isOpen = openPopover?.kind === 'facet' && openPopover.facetId === facet.id;
          return (
            <div
              key={facet.id}
              className={`eflow-fb-chip${isOpen ? ' is-open' : ''}${
                'tone' in facet && facet.tone === 'danger' ? ' is-danger' : ''
              }`}
            >
              <button
                type="button"
                className="eflow-fb-chip__main"
                aria-expanded={isOpen}
                aria-haspopup="dialog"
                disabled={facet.disabled}
                onClick={(event) =>
                  facet.kind === 'toggle'
                    ? facet.onChange(!facet.checked)
                    : openAnchoredPopover(event.currentTarget, { kind: 'facet', facetId: facet.id })
                }
              >
                {facet.icon && <span className="eflow-fb-chip__icon" aria-hidden="true">{facet.icon}</span>}
                <span className="eflow-fb-chip__key">{facet.label}:</span>
                <span className="eflow-fb-chip__val">{valueLabel}</span>
                {facet.kind !== 'toggle' && (
                  <ChevronDown size={12} className="eflow-fb-chip__chev" aria-hidden="true" />
                )}
              </button>
              {removable && (
                <button
                  type="button"
                  className="eflow-fb-chip__remove"
                  aria-label={`Remove ${facet.label}: ${valueLabel}`}
                  onClick={() => {
                    if (isOpen) setOpenPopover(null);
                    clearSingleFacet(facet);
                  }}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </div>
          );
        })}

        {externalChips.map((chip) => (
          <div
            key={chip.id}
            className={`eflow-fb-chip${chip.tone === 'danger' ? ' is-danger' : ''}`}
          >
            <span className="eflow-fb-chip__static">{chip.label}</span>
            <button
              type="button"
              className="eflow-fb-chip__remove"
              aria-label={`Remove ${chip.label}`}
              onClick={chip.onRemove}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        ))}

        {addableFacets.length > 0 && (
          <button
            type="button"
            className={`eflow-fb-add-btn${openPopover?.kind === 'add' ? ' is-open' : ''}`}
            aria-expanded={openPopover?.kind === 'add'}
            aria-haspopup="dialog"
            onClick={(event) => openAnchoredPopover(event.currentTarget, { kind: 'add' })}
          >
            <Plus size={13} aria-hidden="true" />
            <span>Filter</span>
          </button>
        )}

        {sort && (
          <button
            type="button"
            className={`eflow-fb-sort-btn${openPopover?.kind === 'sort' ? ' is-open' : ''}${
              sortChanged ? ' is-active' : ''
            }`}
            aria-label={sort.ariaLabel || `${sort.label || 'Sort'}: ${activeSortOption?.label || sort.value}`}
            aria-expanded={openPopover?.kind === 'sort'}
            aria-haspopup="dialog"
            onClick={(event) => openAnchoredPopover(event.currentTarget, { kind: 'sort' })}
          >
            <ArrowDownUp size={13} aria-hidden="true" />
            <span>{activeSortOption?.label || sort.value}</span>
            <ChevronDown size={12} aria-hidden="true" />
          </button>
        )}

        {(hasAnyActive || formattedResultStatus || trailingSlot) && (
          <div className="eflow-fb__meta">
            {hasAnyActive && (
              <button type="button" className="eflow-fb-reset" onClick={handleResetAll}>
                {resetLabel}
              </button>
            )}
            {formattedResultStatus && (
              <span className="eflow-fb-status" role="status">
                {formattedResultStatus}
              </span>
            )}
            {trailingSlot}
          </div>
        )}
      </div>

      {renderDesktopPopover()}
    </div>
  );
}
