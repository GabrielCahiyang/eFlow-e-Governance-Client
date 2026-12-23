import { useMemo } from 'react';
import { DateInput } from '../DateInput';
import { clampDateRange, getManilaDatePresets } from './filterDateUtils';
import type { FilterDateRangeFacet } from './types';

export function FilterDateRange({
  facet,
  onDone,
}: {
  facet: FilterDateRangeFacet;
  onDone?: () => void;
}) {
  const presets = useMemo(() => {
    if (facet.presets) return facet.presets;
    if (facet.presetMode === 'none') return [];
    return getManilaDatePresets(facet.presetMode ?? 'upcoming', facet.maxDate);
  }, [facet.maxDate, facet.presetMode, facet.presets]);

  const hasValue = Boolean(facet.from || facet.to);

  return (
    <div className="eflow-fb-daterange">
      {presets.length > 0 && (
        <div className="eflow-fb-daterange__presets" role="group" aria-label={`${facet.label} presets`}>
          {presets.map((preset) => {
            const active = facet.from === preset.from && facet.to === preset.to;
            return (
              <button
                key={preset.id}
                type="button"
                aria-pressed={active}
                className={`eflow-fb-preset-btn${active ? ' is-active' : ''}`}
                onClick={() => {
                  facet.onChange({ from: preset.from, to: preset.to });
                  onDone?.();
                }}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
      )}

      <div className="eflow-fb-daterange__grid">
        <label className="eflow-fb-daterange__field">
          <span>{facet.fromLabel || 'From'}</span>
          <DateInput
            aria-label={`${facet.label} ${facet.fromLabel || 'from'}`}
            value={facet.from}
            min={facet.minDate}
            max={
              facet.to && facet.maxDate
                ? facet.to < facet.maxDate
                  ? facet.to
                  : facet.maxDate
                : facet.to || facet.maxDate
            }
            disabled={facet.disabled}
            onChange={(event) => {
              const clamped = clampDateRange(event.target.value, facet.to, 'from', {
                minDate: facet.minDate,
                maxDate: facet.maxDate,
              });
              facet.onChange(clamped);
            }}
          />
        </label>
        <label className="eflow-fb-daterange__field">
          <span>{facet.toLabel || 'To'}</span>
          <DateInput
            aria-label={`${facet.label} ${facet.toLabel || 'to'}`}
            value={facet.to}
            min={
              facet.from && facet.minDate
                ? facet.from > facet.minDate
                  ? facet.from
                  : facet.minDate
                : facet.from || facet.minDate
            }
            max={facet.maxDate}
            disabled={facet.disabled}
            onChange={(event) => {
              const clamped = clampDateRange(facet.from, event.target.value, 'to', {
                minDate: facet.minDate,
                maxDate: facet.maxDate,
              });
              facet.onChange(clamped);
            }}
          />
        </label>
      </div>

      <div className="eflow-fb-daterange__footer">
        <span className="eflow-fb-daterange__tz">PH Time (MM/DD/YYYY)</span>
        {hasValue && (
          <button
            type="button"
            className="eflow-fb-text-btn"
            onClick={() => facet.onChange({ from: facet.defaultFrom ?? '', to: facet.defaultTo ?? '' })}
          >
            Clear dates
          </button>
        )}
      </div>
    </div>
  );
}
