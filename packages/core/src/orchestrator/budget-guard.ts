export type UsdBudgetVerdict =
  | { exceeded: false; maxCostUsd: number | null; spentCostUsd: number }
  | { exceeded: true; maxCostUsd: number; spentCostUsd: number; reason: string };

function normalizeCostUsd(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
}

export function evaluateUsdBudget(input: {
  maxCostUsd?: number | null;
  spentCostUsd?: number | null;
  scope: 'orchestration' | 'swarm';
}): UsdBudgetVerdict {
  const maxCostUsd = normalizeCostUsd(input.maxCostUsd) || null;
  const spentCostUsd = normalizeCostUsd(input.spentCostUsd);
  if (maxCostUsd === null || spentCostUsd < maxCostUsd) {
    return { exceeded: false, maxCostUsd, spentCostUsd };
  }
  return {
    exceeded: true,
    maxCostUsd,
    spentCostUsd,
    reason: `${input.scope} budget exceeded: $${spentCostUsd.toFixed(4)} >= $${maxCostUsd.toFixed(4)}`
  };
}

export function sumSessionCostsUsd(
  sessions: readonly ({ metadata?: Record<string, unknown> } | null | undefined)[]
): number {
  let total = 0;
  for (const session of sessions) {
    total += normalizeCostUsd(session?.metadata?.usageCostUsd);
  }
  // Keep an overflowing sum finite so it still reaches any finite cap.
  return Math.min(total, Number.MAX_VALUE);
}
