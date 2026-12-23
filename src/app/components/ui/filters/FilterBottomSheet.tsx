import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { ConfirmationPopoverLayer } from '../OverlayPopoverLayer';
import { FilterDateRange } from './FilterDateRange';
import type { FilterSortConfig, WorkspaceFilterFacet } from './types';

export interface FilterBottomSheetProps {
  open: boolean;
  title?: string;
  facets: WorkspaceFilterFacet[];
  sort?: FilterSortConfig;
  hasActiveFilters: boolean;
  resultCount?: number;
  resultLabel?: string;
  applyLabel?: string;
  onReset?: () => void;
  onClose: () => void;
  onApply?: () => void;
}

export function FilterBottomSheet({
  open,
  title = 'Filters',
  facets,
  sort,
  hasActiveFilters,
  resultCount,
  resultLabel = 'results',
  applyLabel,
  onReset,
  onClose,
  onApply,
}: FilterBottomSheetProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose]);

  if (!open) return null;

  const visibleFacets = facets.filter((f) => !f.hidden);
  const ctaText =
    applyLabel ||
    (typeof resultCount === 'number'
      ? `Show ${resultCount.toLocaleString('en-PH')} ${resultCount === 1 ? resultLabel.replace(/s$/, '') : resultLabel}`
      : 'Done');

  const sheet = (
    <ConfirmationPopoverLayer>
      <div
        className="eflow-fb-sheet-backdrop"
        role="presentation"
        onClick={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <section
          role="dialog"
          aria-modal="true"
          aria-label={title}
          className="eflow-fb-sheet"
        >
          <div className="eflow-fb-sheet__grab" aria-hidden="true" />
          <header className="eflow-fb-sheet__header">
            <h2>{title}</h2>
            <button
              type="button"
              className="eflow-fb-sheet__close"
              aria-label={`Close ${title.toLowerCase()}`}
              onClick={onClose}
            >
              <X size={18} aria-hidden="true" />
            </button>
          </header>

          <div className="eflow-fb-sheet__body">
            {visibleFacets.map((facet) => {
              if (facet.kind === 'toggle') {
                return (
                  <div key={facet.id} className="eflow-fb-sheet__section">
                    <button
                      type="button"
                      role="switch"
                      aria-checked={facet.checked}
                      disabled={facet.disabled}
                      className={`eflow-fb-sheet__toggle${facet.checked ? ' is-active' : ''}${
                        facet.tone === 'danger' ? ' is-danger' : ''
                      }`}
                      onClick={() => facet.onChange(!facet.checked)}
                    >
                      <span className="eflow-fb-sheet__toggle-copy">
                        <span className="eflow-fb-sheet__toggle-label">
                          {facet.label}
                          {typeof facet.count === 'number' && (
                            <span className="eflow-fb-count-inline"> ({facet.count})</span>
                          )}
                        </span>
                        {facet.description && (
                          <span className="eflow-fb-sheet__toggle-desc">{facet.description}</span>
                        )}
                      </span>
                      <span className="eflow-fb-switch-track" aria-hidden="true">
                        <span className="eflow-fb-switch-thumb" />
                      </span>
                    </button>
                  </div>
                );
              }

              if (facet.kind === 'select') {
                const defaultVal = facet.defaultValue ?? '';
                const hasDefaultInOptions = facet.options.some((opt) => opt.value === defaultVal);
                const usePills = facet.options.length > 0 && facet.options.length <= 4 && !facet.alwaysShowChip;
                return (
                  <div key={facet.id} className="eflow-fb-sheet__section">
                    <span className="eflow-fb-sheet__label">{facet.label}</span>
                    {usePills ? (
                      <div className="eflow-fb-sheet__pills" role="group" aria-label={facet.label}>
                        {!hasDefaultInOptions && (
                          <button
                            type="button"
                            aria-pressed={facet.value === defaultVal}
                            disabled={facet.disabled}
                            className={`eflow-fb-preset-btn${facet.value === defaultVal ? ' is-active' : ''}`}
                            onClick={() => facet.onChange(defaultVal)}
                          >
                            {facet.allLabel || 'All'}
                          </button>
                        )}
                        {facet.options.map((opt) => (
                          <button
                            key={opt.value}
                            type="button"
                            aria-pressed={facet.value === opt.value}
                            disabled={facet.disabled}
                            className={`eflow-fb-preset-btn${facet.value === opt.value ? ' is-active' : ''}`}
                            onClick={() => facet.onChange(opt.value)}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    ) : (
                      <select
                        aria-label={facet.label}
                        className="eflow-fb-sheet__select"
                        value={facet.value}
                        disabled={facet.disabled}
                        onChange={(event) => facet.onChange(event.target.value)}
                      >
                        {!hasDefaultInOptions && (
                          <option value={defaultVal}>{facet.allLabel || `All ${facet.label.toLowerCase()}`}</option>
                        )}
                        {facet.options.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                );
              }

              if (facet.kind === 'date-range') {
                return (
                  <div key={facet.id} className="eflow-fb-sheet__section">
                    <span className="eflow-fb-sheet__label">{facet.label}</span>
                    <FilterDateRange facet={facet} />
                  </div>
                );
              }

              return (
                <label key={facet.id} className="eflow-fb-sheet__section">
                  <span className="eflow-fb-sheet__label">{facet.label}</span>
                  <input
                    type="text"
                    maxLength={facet.maxLength ?? 120}
                    disabled={facet.disabled}
                    placeholder={facet.placeholder || `Filter by ${facet.label.toLowerCase()}…`}
                    value={facet.value}
                    onChange={(event) => facet.onChange(event.target.value)}
                    className="eflow-fb-sheet__input"
                  />
                </label>
              );
            })}

            {sort && (
              <label className="eflow-fb-sheet__section">
                <span className="eflow-fb-sheet__label">{sort.label || 'Sort by'}</span>
                <select
                  aria-label={sort.ariaLabel || sort.label || 'Sort'}
                  className="eflow-fb-sheet__select"
                  value={sort.value}
                  onChange={(event) => sort.onChange(event.target.value)}
                >
                  {sort.options.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>

          <footer className="eflow-fb-sheet__footer">
            {onReset && (
              <button
                type="button"
                className="eflow-fb-sheet__reset"
                disabled={!hasActiveFilters}
                onClick={() => onReset()}
              >
                Reset
              </button>
            )}
            <button
              type="button"
              className="eflow-fb-sheet__apply"
              onClick={() => {
                onApply?.();
                onClose();
              }}
            >
              {ctaText}
            </button>
          </footer>
        </section>
      </div>
    </ConfirmationPopoverLayer>
  );

  if (typeof document !== 'undefined' && document.body) {
    return createPortal(sheet, document.body);
  }
  return sheet;
}
