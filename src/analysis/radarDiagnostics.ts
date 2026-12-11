export const radarReasons = [
  'no-quote', 'stale-model', 'stale-quote', 'invalid-level', 'stream-gap', 'projection-expired',
  'already-crossed', 'prior-impulse', 'wrong-side', 'out-of-range', 'turnover', 'touches', 'level-quality', 'quality-coverage',
  'geometry', 'pullbacks-missing', 'pullbacks', 'no-structure', 'volatility-missing', 'expanding-volatility',
  'not-approaching', 'impulse', 'limited-space', 'wide-spread', 'liquidity', 'readiness',
] as const
export type RadarReason = typeof radarReasons[number]
export type RadarDecision = { id: string; reasons: readonly RadarReason[]; inWindow: boolean; at: number; quoteUntil?: number; modelUntil?: number }

export function betterDecision(candidate: RadarDecision, previous: RadarDecision | undefined) {
  return !previous || (candidate.inWindow !== previous.inWindow ? candidate.inWindow : candidate.reasons.length < previous.reasons.length)
}

export function summarizeDecisions(decisions: Iterable<RadarDecision>, now?: number) {
  const reasons = radarReasons.map((reason) => ({ reason, all: 0, near: 0, only: 0 }))
  const byReason = new Map(reasons.map((item) => [item.reason, item]))
  let total = 0, passed = 0, near = 0, rejected = 0
  for (const decision of decisions) {
    total++
    if (decision.inWindow) near++
    const rejectedBy = now !== undefined && decision.modelUntil !== undefined && now > decision.modelUntil ? ['stale-model'] as const
      : now !== undefined && decision.quoteUntil !== undefined && now > decision.quoteUntil ? ['stale-quote'] as const : decision.reasons
    if (!rejectedBy.length) { passed++; continue }
    rejected++
    for (const reason of rejectedBy) {
      const item = byReason.get(reason)!
      item.all++
      if (decision.inWindow) { item.near++; if (rejectedBy.length === 1) item.only++ }
    }
  }
  return { total, near, passed, rejected, reasons }
}
