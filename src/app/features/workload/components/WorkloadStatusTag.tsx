import { AlertTriangle, CheckCircle2, Flame } from 'lucide-react';
import type { WorkloadTier } from '../types';
import { formatCapacityPercent, workloadTierLabel } from '../selectors/workloadProjection';
import '../workload.css';

export function WorkloadStatusTag({
  tier,
  utilizationPercent,
  loadPoints,
  label: customLabel,
  compact = false,
  showPercent,
  onClick,
  title,
}: {
  tier: WorkloadTier;
  utilizationPercent?: number;
  /** Fallback on 100-point scale when utilizationPercent is omitted. */
  loadPoints?: number;
  label?: string;
  compact?: boolean;
  showPercent?: boolean;
  onClick?: () => void;
  title?: string;
}) {
  const resolvedPercent =
    typeof utilizationPercent === 'number'
      ? Math.round(utilizationPercent)
      : typeof loadPoints === 'number'
        ? Math.round(loadPoints)
        : undefined;

  const label = customLabel || workloadTierLabel(tier, resolvedPercent);
  const Icon =
    tier === 'overloaded' ? Flame : tier === 'heavy' ? AlertTriangle : CheckCircle2;

  const shouldShowPercent =
    (showPercent ?? !compact) &&
    typeof resolvedPercent === 'number' &&
    resolvedPercent > 0;

  const content = (
    <>
      <Icon size={12} aria-hidden="true" />
      <span>{label}</span>
      {shouldShowPercent && (
        <span className="wl-tag__pct">{formatCapacityPercent(resolvedPercent)}</span>
      )}
    </>
  );

  if (onClick) {
    return (
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onClick();
        }}
        title={title || `View workload (${label})`}
        className={`wl-tag wl-tag--${tier} wl-tag-btn`}
      >
        {content}
      </button>
    );
  }

  return (
    <span className={`wl-tag wl-tag--${tier}`} title={title}>
      {content}
    </span>
  );
}
