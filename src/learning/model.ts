import { featureNames, horizons, type Example, type Features } from './patterns.ts'

export const heads = ['1', '5', '10', '15', '30', 'continuation', 'falseBreak', 'invalidation'] as const
export const learningDataVersion = 3
type Head = typeof heads[number]
type Point = { x: number[]; y: number }
type Stump = { field: number; edge: number; left: number; right: number }
type Classifier = { kind: 'logistic'; weights: number[]; bias: number } | { kind: 'boosted'; trees: Stump[]; bias: number }
type Calibration = { intercept: number; slope: number }
type Transform = { mean: number[]; scale: number[] }
type HeadModel = { fit: Classifier; calibration: Calibration }
export type Metrics = { count: number; positives: number; brier: number; prAuc: number | null; precision: number | null; recall: number | null;
  calibration: { count: number; predicted: number; observed: number }[] }
export type Model = {
  dataVersion: number
  id: string; trainedAt: number; transform: Transform; models: Partial<Record<Head, HeadModel>>; metrics: Partial<Record<Head, Metrics>>
  approved: boolean; seenBrier: number | null; unseenBrier: number | null; baselineBrier: number | null
  testStart: number
  baseline: Partial<Record<Head, Metrics>>; unseen: string[]; training: number; validation: number; testing: number
  walkForward: { until: number; train: number; test: number; brier: number; baseline: number }[]
  strict: { count: number; precision: number | null; recall: number | null; lead: number | null }
  comparison: { head: string; logistic: number | null; boosted: number | null; baseline: number }[]
}
const mean = (xs: number[]) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0
const sigmoid = (z: number) => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))))
const logit = (p: number) => Math.log(Math.max(0.001, p) / Math.max(0.001, 1 - p))
export function transform(rows: Example[]): Transform {
  const columns = featureNames.map((_, i) => rows.flatMap((row) => row.features[i] == null ? [] : [row.features[i]!]))
  const averages = columns.map(mean)
  return { mean: averages, scale: columns.map((values, i) => Math.max(1e-6, Math.sqrt(mean(values.map((x) => (x - averages[i]) ** 2))))) }
}
export function normalize(x: Features, t: Transform) {
  return featureNames.flatMap((_, i) => x[i] == null || !Number.isFinite(x[i])
    ? [0, 1] : [Math.max(-6, Math.min(6, (x[i]! - t.mean[i]) / t.scale[i])), 0])
}
export function outcome(row: Example, head: Head): number | null {
  if (!row.quality) return null
  if (row.quality.validity === 'weak') {
    // A real crossing by a weak formation remains in the audit as an outcome.
    // There is no positive eligibility label, and no invented negative crossing.
    return row.outcomes.at(-1)?.cross == null && !Number.isNaN(Number(head)) ? 0 : null
  }
  if (head === 'invalidation') return Number(row.outcomes.at(-1)?.invalidated != null)
  if (head === 'continuation' || head === 'falseBreak') {
    const item = row.outcomes.at(-1)
    if (item?.cross == null || item.cross > 30) return null
    if (item.success == null && item.falseBreak == null && !item.confirmed) return null
    return Number(head === 'continuation' ? item.success != null : item.falseBreak != null)
  }
  return Number(row.outcomes[horizons.findIndex((h) => h === Number(head))]?.cross != null)
}
const enough = (points: Point[], count: number, positive: number) =>
  points.length >= count && points.filter((p) => p.y === 1).length >= positive && points.filter((p) => p.y === 0).length >= positive
function fitLogistic(points: Point[], passes = 80): Classifier {
  const weights = points[0].x.map(() => 0), base = mean(points.map((p) => p.y))
  let bias = logit(base)
  for (let epoch = 0; epoch < passes; epoch++) {
    const gradient = weights.map(() => 0)
    let offset = 0
    for (const { x, y } of points) {
      let value = bias
      for (let i = 0; i < x.length; i++) value += x[i] * weights[i]
      const error = sigmoid(value) - y
      offset += error
      for (let i = 0; i < x.length; i++) gradient[i] += error * x[i]
    }
    const rate = 0.16 / Math.sqrt(1 + epoch / 12)
    bias -= rate * offset / points.length
    for (let i = 0; i < weights.length; i++) weights[i] -= rate * (gradient[i] / points.length + 0.05 * weights[i])
  }
  return { kind: 'logistic', weights, bias }
}
function fitBoosted(points: Point[]): Classifier {
  const bias = logit(mean(points.map((p) => p.y))), trees: Stump[] = []
  const scores = points.map(() => bias)
  const splits = points[0].x.flatMap((_, field) => (field % 2 === 0 ? [-1, -0.25, 0.25, 1] : [0.5])
    .map((edge) => ({ field, edge, mask: Uint8Array.from(points, ({ x }) => Number(x[field] <= edge)) })))
  for (let round = 0; round < 20; round++) {
    const residual = scores.map((value, i) => points[i].y - sigmoid(value))
    const total = residual.reduce((a, b) => a + b, 0)
    let best: typeof splits[number] | undefined, gain = 0, left = 0, right = 0
    for (const split of splits) {
      let n = 0, sum = 0
      for (let i = 0; i < points.length; i++) { n += split.mask[i]; sum += split.mask[i] * residual[i] }
      if (n < 8 || points.length - n < 8) continue
      const other = total - sum, improvement = sum ** 2 / (n + 10) + other ** 2 / (points.length - n + 10)
      if (improvement > gain) { gain = improvement; best = split; left = 0.65 * sum / (n + 10); right = 0.65 * other / (points.length - n + 10) }
    }
    if (!best) break
    for (let i = 0; i < points.length; i++) scores[i] += best.mask[i] ? left : right
    trees.push({ field: best.field, edge: best.edge, left, right })
  }
  return { kind: 'boosted', trees, bias }
}
function margin(fit: Classifier, x: number[]) {
  return fit.kind === 'logistic' ? fit.weights.reduce((s, w, i) => s + w * x[i], fit.bias)
    : fit.trees.reduce((s, tree) => s + (x[tree.field] <= tree.edge ? tree.left : tree.right), fit.bias)
}
function calibrate(fit: Classifier, points: Point[]): Calibration {
  const result = fitLogistic(points.map(({ x, y }) => ({ x: [margin(fit, x)], y })), 60)
  return { intercept: result.bias, slope: result.kind === 'logistic' ? Math.max(0, result.weights[0]) : 0 }
}
const estimate = (head: HeadModel, x: number[]) => sigmoid(head.calibration.intercept + head.calibration.slope * margin(head.fit, x))

export function metrics(points: { p: number; y: number }[]): Metrics {
  const positives = points.filter((p) => p.y === 1).length
  const sorted = [...points].sort((a, b) => b.p - a.p)
  let tp = 0, ap = 0
  for (let i = 0; i < sorted.length;) {
    let j = i, hits = 0
    while (j < sorted.length && sorted[j].p === sorted[i].p) hits += sorted[j++].y
    tp += hits; ap += (tp / j) * hits; i = j
  }
  const alerts = points.filter((p) => p.p >= 0.5), hits = alerts.filter((p) => p.y === 1).length
  return { count: points.length, positives, brier: mean(points.map(({ p, y }) => (p - y) ** 2)),
    prAuc: positives ? ap / positives : null, precision: alerts.length ? hits / alerts.length : null, recall: positives ? hits / positives : null,
    calibration: Array.from({ length: 5 }, (_, i) => points.filter(({ p }) => Math.min(4, Math.floor(p * 5)) === i))
      .filter((bin) => bin.length).map((bin) => ({ count: bin.length, predicted: mean(bin.map(({ p }) => p)), observed: mean(bin.map(({ y }) => y)) })) }
}
export const embargo = 7200
export function splitExamples(source: Example[]) {
  const rows = [...source].sort((a, b) => a.at - b.at)
  const first = rows[Math.floor(rows.length * 0.55)]?.at ?? 0, second = rows[Math.floor(rows.length * 0.77)]?.at ?? 0
  const symbols = [...new Set(rows.map((row) => row.symbol))].sort()
  const unseen = new Set(symbols.length >= 3 ? symbols.filter((_, i) => i % 4 === 2) : [])
  return { rows, unseen: [...unseen], first, second,
    train: rows.filter((row) => row.at + embargo < first && !unseen.has(row.symbol)),
    validation: rows.filter((row) => row.at >= first && row.at + embargo < second && !unseen.has(row.symbol)),
    test: rows.filter((row) => row.at >= second), }
}

export async function trainModel(rows: Example[], checkpoint: (stage: string) => Promise<void> = async () => {}): Promise<Model> {
  const split = splitExamples(rows.filter((row) => outcome(row, '10') !== null)), t = transform(split.train)
  const walkForward: Model['walkForward'] = [], strictRows = split.test.filter((row) => row.screenReady)
  const strictHits = strictRows.map((row) => row.outcomes[3].cross).filter((n) => n !== null).sort((a, b) => a - b)
  const positives = split.test.filter((row) => outcome(row, '10') === 1).length
  const model: Model = { id: 'weekly-' + Date.now().toString(36), dataVersion: learningDataVersion, trainedAt: Date.now(), transform: t, models: {}, metrics: {}, baseline: {},
    approved: false, baselineBrier: null, seenBrier: null, unseenBrier: null, testStart: split.second, training: split.train.length,
    validation: split.validation.length, testing: split.test.length, unseen: split.unseen, walkForward, comparison: [],
    strict: { count: strictRows.length, precision: strictRows.length ? strictHits.length / strictRows.length : null,
      recall: positives ? strictHits.length / positives : null, lead: strictHits[Math.floor(strictHits.length / 2)] ?? null } }
  const sets = [split.train, split.validation, split.test].map((set) => set.map((row) => ({ row, x: normalize(row.features, t) })))
  for (const head of heads) {
    await checkpoint('Модель · ' + head)
    const [train, calibration, test] = sets.map((set) => set.flatMap(({ row, x }) => {
      const y = outcome(row, head)
      return y === null ? [] : [{ x, y, symbol: row.symbol }]
    }))
    if (!train.length || !enough(test, 2, 1)) continue
    const base = mean(train.map(({ y }) => y))
    model.baseline[head] = metrics(test.map(({ y }) => ({ p: base, y })))
    if (!enough(train, 120, 15) || !enough(calibration, 45, 8) || !enough(test, 45, 8)) continue
    // Limit CPU cost using a deterministic sample strictly within the training period.
    const subset = train.filter((_, i) => i % Math.ceil(train.length / 3500) === 0)
    const competitors = [fitLogistic(subset), fitBoosted(subset)].map((fit) => {
      const calibrated = { fit, calibration: calibrate(fit, calibration) }
      const loss = metrics(calibration.map(({ x, y }) => ({ p: estimate(calibrated, x), y }))).brier
      return { calibrated, loss }
    })
    model.comparison.push({ head, logistic: competitors[0].loss, boosted: competitors[1].loss,
      baseline: metrics(calibration.map(({ y }) => ({ p: base, y }))).brier })
    const chosen = competitors.reduce((best, next) => next.loss < best.loss ? next : best).calibrated
    model.models[head] = chosen
    const scored = test.map(({ x, y, symbol }) => ({ p: estimate(chosen, x), y, symbol }))
    model.metrics[head] = metrics(scored)
    if (head !== '10') continue
    const cold = scored.filter(({ symbol }) => split.unseen.includes(symbol)), seen = scored.filter(({ symbol }) => !split.unseen.includes(symbol))
    model.baselineBrier = model.baseline[head]!.brier
    model.seenBrier = seen.length ? metrics(seen).brier : null
    model.unseenBrier = cold.length ? metrics(cold).brier : null
    model.approved = cold.length >= 35 && seen.length >= 35 && cold.some((r) => r.y) && cold.some((r) => !r.y)
      && model.unseenBrier !== null && model.unseenBrier < metrics(cold.map(({ y }) => ({ p: base, y }))).brier * 0.98
      && model.seenBrier !== null && model.seenBrier < metrics(seen.map(({ y }) => ({ p: base, y }))).brier * 0.98
  }
  for (const fraction of [0.4, 0.55, 0.7]) {
    const eligible = split.rows.filter((row) => row.at < split.second && !split.unseen.includes(row.symbol))
    const cutoff = eligible[Math.floor(eligible.length * fraction)]?.at, end = eligible[Math.floor(eligible.length * (fraction + 0.18))]?.at
    if (!cutoff || !end) continue
    const train = eligible.filter((row) => row.at + embargo < cutoff), test = eligible.filter((row) => row.at >= cutoff && row.at + embargo < end)
    if (train.length < 80 || test.length < 30) continue
    await checkpoint('Walk-forward')
    const scale = transform(train)
    const points = train.filter((_, i) => i % Math.ceil(train.length / 3500) === 0).map((row) => ({ x: normalize(row.features, scale), y: outcome(row, '10')! }))
    if (!enough(points, 60, 5)) continue
    const fit = fitLogistic(points)
    const baseline = mean(points.map(({ y }) => y))
    walkForward.push({ until: end, train: train.length, test: test.length,
      brier: metrics(test.map((row) => ({ p: sigmoid(margin(fit, normalize(row.features, scale))), y: outcome(row, '10')! }))).brier,
      baseline: metrics(test.map((row) => ({ p: baseline, y: outcome(row, '10')! }))).brier })
  }
  model.approved &&= walkForward.length >= 2 && walkForward.filter((window) => window.brier < window.baseline).length >= 2
  return model
}

export function predict(model: Model | undefined, features: Features) {
  if (!model?.approved || model.dataVersion !== learningDataVersion) return {}
  const x = normalize(features, model.transform), output: Partial<Record<Head, number>> = {}
  let previous = 0
  for (const head of heads) {
    const fitted = model.models[head]
    if (!fitted || !model.metrics[head] || model.metrics[head]!.brier >= model.baseline[head]!.brier) continue
    const p = estimate(fitted, x)
    // Hide conflicting independently calibrated estimates. Changing their values
    // would make the reported test calibration no longer describe the forecast.
    if (Number.isNaN(Number(head))) output[head] = p
    else if (p >= previous) { output[head] = p; previous = p }
  }
  return output
}
