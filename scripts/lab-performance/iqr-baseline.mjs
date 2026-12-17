/** IQR filter and baseline comparison for lab performance samples. */

function finiteSamples(samples) {
  if (!Array.isArray(samples)) return null;
  const values = [];
  for (const sample of samples) {
    const value = typeof sample === 'number' ? sample : Number(sample);
    if (!Number.isFinite(value)) return null;
    values.push(value);
  }
  return values;
}

function lerpSorted(sorted, p) {
  const index = (sorted.length - 1) * p;
  const low = Math.floor(index);
  const high = Math.ceil(index);
  if (low === high) return sorted[low];
  return sorted[low] * (high - index) + sorted[high] * (index - low);
}

function medianOf(sorted) {
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Reject IQR below 5 samples. Otherwise drop points outside
 * [Q1 - 1.5*IQR, Q3 + 1.5*IQR] and return the median of what remains.
 */
export function filterIqrOutliers(samples) {
  const values = finiteSamples(samples);
  if (!values || values.length < 5) {
    throw new Error('filterIqrOutliers: refusing IQR on fewer than 5 samples');
  }
  const sorted = [...values].sort((a, b) => a - b);
  const q1 = lerpSorted(sorted, 0.25);
  const q3 = lerpSorted(sorted, 0.75);
  const iqr = q3 - q1;
  const low = q1 - 1.5 * iqr;
  const high = q3 + 1.5 * iqr;
  const kept = sorted.filter((value) => value >= low && value <= high);
  return medianOf(kept.length > 0 ? kept : sorted);
}

/** Default tolerance is 0.15. `ok` when |measured/baseline - 1| is within tolerance. */
export function compareAgainstBaseline(measured, baseline, tolerance = 0.15) {
  const finite = Number.isFinite(measured) && Number.isFinite(baseline) && baseline !== 0;
  const ratio = finite ? measured / baseline : null;
  return {
    ok: ratio !== null && Math.abs(ratio - 1) <= tolerance,
    tolerance,
    measured,
    baseline,
    ratio
  };
}
