export const radarReasons = [
  'no-quote', 'stale-model', 'stale-quote', 'invalid-level', 'stream-gap', 'projection-expired',
  'already-crossed', 'prior-impulse', 'wrong-side', 'out-of-range', 'turnover', 'touches', 'level-quality', 'quality-coverage',
  'geometry', 'pullbacks-missing', 'pullbacks', 'no-structure', 'volatility-missing', 'expanding-volatility',
  'not-approaching', 'impulse', 'limited-space', 'wide-spread', 'liquidity', 'readiness',
  'trend-cross-motion', 'contact-history', 'stale-contacts', 'wide-level', 'blocked-entry', 'early-obstacle', 'unknown-runway',
  'direction-swings', 'moving-away', 'stability-pending',
  'touch-geometry', 'weekly-history',
  'level-history', 'near-distance', 'market-noise', 'deep-pullback', 'strong-rejection', 'few-attacks',
  'ticker-unavailable', 'trades-unavailable', 'few-trades', 'growth-range', 'not-leader', 'short-context',
  'not-horizontal', 'no-higher-level', 'choppy-breaks', 'no-base',
] as const
export type RadarReason = typeof radarReasons[number]
export const requiredFilters = {
  'Активність монети': ['turnover', 'ticker-unavailable', 'trades-unavailable', 'few-trades', 'growth-range', 'not-leader', 'short-context'],
  'Рівень і проторгівка': ['not-horizontal', 'no-higher-level', 'choppy-breaks', 'no-base'],
  'Валідність рівня': ['invalid-level', 'stale-model', 'projection-expired', 'level-quality', 'quality-coverage', 'geometry', 'wide-level', 'touch-geometry', 'level-history', 'weekly-history'],
  'Спрямоване підтиснення': ['not-approaching', 'no-structure', 'direction-swings', 'moving-away', 'market-noise', 'strong-rejection', 'few-attacks'],
  'Зменшення відкатів': ['pullbacks-missing', 'pullbacks', 'deep-pullback'],
  'Незалежні дотики': ['touches', 'contact-history', 'stale-contacts'],
  'Стиснення волатильності': ['volatility-missing', 'expanding-volatility'],
  'Вільний простір': ['unknown-runway', 'limited-space', 'blocked-entry', 'early-obstacle'],
  'Непробитий рівень': ['already-crossed', 'wrong-side', 'trend-cross-motion'],
  'Своєчасність': ['out-of-range', 'prior-impulse', 'impulse', 'stale-quote', 'no-quote', 'stream-gap', 'stability-pending'],
} satisfies Record<string, readonly RadarReason[]>
export type RadarDecision = { id: string; reasons: readonly RadarReason[]; inWindow: boolean; at: number; quoteUntil?: number; modelUntil?: number;
  levelValid?: boolean; nearReasons?: readonly RadarReason[]; compressionReasons?: readonly RadarReason[]; invalidated?: boolean; legacyNear?: boolean }

export function betterDecision(candidate: RadarDecision, previous: RadarDecision | undefined) {
  return !previous || (candidate.inWindow !== previous.inWindow ? candidate.inWindow : candidate.reasons.length < previous.reasons.length)
}

export function summarizeDecisions(decisions: Iterable<RadarDecision>, now?: number) {
  const reasons = radarReasons.map((reason) => ({ reason, all: 0, near: 0, only: 0 }))
  const byReason = new Map(reasons.map((item) => [item.reason, item]))
  let total = 0, passed = 0, near = 0, rejected = 0
  const funnel = { found: 0, valid: 0, rejected: 0, near: 0, compression: 0, invalidated: 0, early: 0 }
  const stages = { level: new Map<RadarReason, number>(), near: new Map<RadarReason, number>(), compression: new Map<RadarReason, number>(), radar: new Map<RadarReason, number>() }
  const legacy = { count: 0, blocked: 0, reasons: new Map<RadarReason, number>() }
  const count = (stage: keyof typeof stages, reasons: readonly RadarReason[]) => {
    for (const reason of new Set(reasons)) stages[stage].set(reason, (stages[stage].get(reason) ?? 0) + 1)
  }
  for (const decision of decisions) {
    total++
    if (decision.inWindow) near++
    const rejectedBy = now !== undefined && decision.modelUntil !== undefined && now > decision.modelUntil ? ['stale-model'] as const
      : now !== undefined && decision.quoteUntil !== undefined && now > decision.quoteUntil ? ['stale-quote'] as const : decision.reasons
    const staleModel = now !== undefined && decision.modelUntil !== undefined && now > decision.modelUntil
    const staleQuote = now !== undefined && decision.quoteUntil !== undefined && now > decision.quoteUntil
    if (decision.legacyNear && !staleModel && !staleQuote) {
      legacy.count++
      if (decision.nearReasons?.length) legacy.blocked++
      for (const reason of new Set(decision.nearReasons ?? [])) legacy.reasons.set(reason, (legacy.reasons.get(reason) ?? 0) + 1)
    }
    if (decision.levelValid !== undefined) {
      funnel.found++
      if (decision.invalidated) funnel.invalidated++
      if (!decision.levelValid || staleModel) { funnel.rejected++; count('level', staleModel ? ['stale-model'] : decision.reasons.filter((reason) => requiredFilters['Валідність рівня'].some((item) => item === reason) || reason === 'contact-history' || reason === 'touches' || reason === 'stale-contacts')) }
      else {
        funnel.valid++
        const nearReasons = staleQuote ? ['stale-quote'] as const : decision.nearReasons ?? ['no-quote'] as const
        if (nearReasons.length) count('near', nearReasons)
        else {
          funnel.near++
          if (!decision.compressionReasons?.length) {
            funnel.compression++
            if (rejectedBy.length) count('radar', rejectedBy)
            else funnel.early++
          } else count('compression', decision.compressionReasons)
        }
      }
    }
    if (!rejectedBy.length) { passed++; continue }
    rejected++
    for (const reason of rejectedBy) {
      const item = byReason.get(reason)!
      item.all++
      if (decision.inWindow) { item.near++; if (rejectedBy.length === 1) item.only++ }
    }
  }
  return { total, near, passed, rejected, reasons, funnel, stages: Object.fromEntries(Object.entries(stages).map(([key, values]) => [key, [...values]])),
    legacyProximity: { ...legacy, reasons: [...legacy.reasons].sort((a, b) => b[1] - a[1]) } }
}
