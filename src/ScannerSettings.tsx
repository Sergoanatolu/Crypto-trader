import { useState, type ReactNode } from 'react'
import { scannerHunterDefaults, type HunterPolicy } from './analysis/hunter'
import type { RadarPolicy } from './analysis/preBreakout'

const million = 1_000_000

function Threshold({ label, unit, bound = 'від', value, min, max, onChange }: {
  label: string; unit?: string; bound?: 'від' | 'до'
  value: number; min: number; max: number; onChange: (value: number) => void
}) {
  // Keep an empty field or partially typed decimal editable until blur.
  const [editing, setEditing] = useState<string | null>(null)
  return <label className="scanner-threshold">
    {label}
    <span>
      {bound}
      <input aria-label={unit ? `${label}, ${unit}` : label} aria-description={bound === 'від' ? 'Мінімум' : 'Максимум'}
        type="number" inputMode={unit ? 'decimal' : 'numeric'} min={min} max={max} step={unit ? 'any' : 1}
        value={editing ?? value} onBlur={() => setEditing(null)} onChange={(event) => {
          const raw = event.target.valueAsNumber
          setEditing(event.target.value)
          if (Number.isFinite(raw)) onChange(Math.max(min, Math.min(max, raw)))
        }} />
      {unit}
    </span>
  </label>
}

export function ScannerSettings({ hunter, radar, onHunter, onRadar, onSave, children }: {
  hunter: HunterPolicy; radar: RadarPolicy
  onHunter: (policy: HunterPolicy) => void; onRadar: (policy: RadarPolicy) => void
  onSave: () => void; children: ReactNode
}) {
  return <section className="hunter-settings" aria-label="Налаштування сканера">
    <div className="scanner-basics">
      <Threshold label="Незалежні дотики" min={scannerHunterDefaults.minTouches} max={100}
        value={hunter.minTouches} onChange={(value) => onHunter({ ...hunter, minTouches: Math.floor(value) })} />
      <Threshold label="Обсяг за 24 год" unit="млн USDT" min={scannerHunterDefaults.minVolume / million} max={100_000}
        value={hunter.minVolume / million} onChange={(value) => onHunter({ ...hunter, minVolume: value * million })} />
      {radar.selection.enabled && <Threshold label="Угод за 24 год" unit="млн" min={1 / million} max={1000}
        value={radar.selection.minTrades / million} onChange={(value) => onRadar({ ...radar,
          selection: { ...radar.selection, minTrades: Math.round(value * million) } })} />}
      <Threshold label="Відстань до рівня" unit="%" bound="до" min={0.05} max={2}
        value={radar.maxDistancePct} onChange={(value) => onRadar({ ...radar, maxDistancePct: value })} />
      <button className="scanner-save" type="button" onClick={onSave}>Зберегти профіль</button>
    </div>
    <details className="scanner-advanced">
      <summary>Додаткові налаштування</summary>
      {children}
    </details>
  </section>
}
