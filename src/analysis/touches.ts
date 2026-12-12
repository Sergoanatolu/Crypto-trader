import type { Bar } from '../levels.ts'
import type { AnalysisConfig } from './config.ts'

export type Touch = { at: number; price: number; confirmedAt: number; reactionATR: number; deviation: number; volumeRatio: number | null }
type Attack = { at: number; price: number; atr: number; half: number; deviation: number; volumeRatio: number | null; independent: boolean }
export type TouchHistory = { valid: Touch[]; attacks: number[]; pending?: Pick<Attack, 'at' | 'price'> }
export type TouchModel = { kind: 'high' | 'low'; width: number; center: (time: number) => number; knownAt: number }
export type TouchConfig = Pick<AnalysisConfig, 'zoneATR' | 'independentBars' | 'touchDepartureATR' | 'touchTickMultiplier'> & { reaction: number }

export function touchTolerance(atr: number, tick: number, cfg: TouchConfig) {
  return Math.max(atr * cfg.zoneATR, tick * cfg.touchTickMultiplier)
}

// A finite true-range window makes the same candle's tolerance reproducible
// after older, unrelated bars roll out of the scanner cache.
export function touchATRSeries(bars: readonly Bar[], period: number) {
  const ranges = bars.map((bar, index) => {
    const previous = bars[index - 1]?.close ?? bar.open
    return Math.max(bar.high - bar.low, Math.abs(bar.high - previous), Math.abs(bar.low - previous))
  })
  let total = 0
  return ranges.map((range, index) => {
    total += range - (ranges[index - period] ?? 0)
    return total / Math.min(period, index + 1)
  })
}

export class TouchDetector {
  private valid: Touch[] = []
  private attacks: number[] = []
  private attack?: Attack
  private clearing = false
  private blocked = false
  private lastAt?: number
  private readonly sign: number
  private readonly model: TouchModel
  private readonly cfg: TouchConfig
  private readonly tick: number
  private readonly step: number

  constructor(model: TouchModel, cfg: TouchConfig, tick: number, step: number) {
    this.model = model; this.cfg = cfg; this.tick = tick; this.step = step
    this.sign = model.kind === 'high' ? 1 : -1
  }

  observe(bar: Bar, atr: number, volumeRatio: number | null = null): Touch | undefined {
    if (this.lastAt !== undefined && bar.time <= this.lastAt) return
    if (this.lastAt !== undefined && bar.time - this.lastAt !== this.step) {
      this.attack = undefined; this.clearing = false; this.blocked = true
    }
    this.lastAt = bar.time
    if (!(atr > 0) || !(this.model.width > 0)) return
    const center = this.model.center(bar.time), endCenter = this.model.center(bar.time + this.step), sign = this.sign
    const price = sign > 0 ? bar.high : bar.low
    const atOpen = sign * (center - price), atClose = sign * (endCenter - price)
    const nearest = Math.min(atOpen, atClose), furthest = Math.max(atOpen, atClose)
    const half = Math.min(this.model.width, touchTolerance(atr, this.tick, this.cfg))
    if (!(Math.min(center, endCenter) > 0) || !(half > 0)) return
    if (nearest < -half) {
      // An overshoot is not a contact. Require a clean reset on the original side.
      this.attack = undefined; this.clearing = false; this.blocked = true
      return
    }
    // OHLC does not reveal when its extreme occurred. For a slope require the
    // wick to be within both endpoint bands, without assuming intrabar order.
    if (furthest <= half) {
      if (!this.blocked && (!this.attack || this.clearing)) {
        const last = this.attacks.at(-1) ?? -Infinity
        this.attacks.push(bar.time)
        this.attack = { at: bar.time, price, atr, half, deviation: Math.max(Math.abs(nearest), Math.abs(furthest)) / half, volumeRatio,
          independent: bar.time - last >= this.cfg.independentBars * this.step }
        this.clearing = false
      }
      return
    }
    const departed = nearest - half >= this.cfg.touchDepartureATR * Math.max(atr, this.attack?.atr ?? 0)
    if (departed) { this.blocked = false; this.clearing = true }
    const attack = this.attack
    if (!attack || !this.clearing || bar.time <= attack.at) return
    const close = sign * (endCenter - bar.close)
    // Measure against the zone and require an actual move in price for a slope.
    const reaction = Math.min(close - Math.max(half, attack.half), sign * (attack.price - bar.close)) / attack.atr
    if (reaction + 1e-9 < this.cfg.reaction || !departed) return
    this.attack = undefined
    if (!attack.independent) return
    const touch = { at: attack.at, price: attack.price, confirmedAt: Math.max(this.model.knownAt, bar.time + this.step),
      reactionATR: reaction, deviation: attack.deviation, volumeRatio: attack.volumeRatio }
    this.valid.push(touch)
    return touch
  }

  finish() { this.attack = undefined }

  history(): TouchHistory {
    return { valid: [...this.valid], attacks: [...this.attacks],
      pending: this.attack && { at: this.attack.at, price: this.attack.price } }
  }
}

export function detectTouches(bars: readonly Bar[], atr: readonly number[], start: number, model: TouchModel,
  cfg: TouchConfig, tick: number, step: number, stopAt = Infinity) {
  const detector = new TouchDetector(model, cfg, tick, step)
  let volume = bars.slice(Math.max(0, start - 20), start).reduce((sum, bar) => sum + bar.volume, 0)
  for (let i = start; i < bars.length && bars[i].time + step < stopAt; i++) {
    const prior = i >= 20 ? volume / 20 : 0
    detector.observe(bars[i], atr[i], prior > 0 ? bars[i].volume / prior : null)
    volume += bars[i].volume - (bars[i - 20]?.volume ?? 0)
  }
  if (Number.isFinite(stopAt)) detector.finish()
  return detector.history()
}

export const detectorConfig = ({ zoneATR, independentBars, touchDepartureATR, touchTickMultiplier, touchReactionATR }: AnalysisConfig): TouchConfig =>
  ({ zoneATR, independentBars, touchDepartureATR, touchTickMultiplier, reaction: touchReactionATR })
