import { decodeSniper, sniperDefaults, strictSniper, type SniperSettings } from './analysis/radar'

export type RadarMode = 'all' | 'early' | 'sniper'

export function RadarControls({ mode, onMode, settings, onSettings, counts, rejected }: {
  mode: RadarMode
  onMode: (mode: RadarMode) => void
  settings: SniperSettings
  onSettings: (settings: SniperSettings) => void
  counts: { label: string; count: number }[]
  rejected: { id: string; reason: string }[]
}) {
  const fields = {
    maxDistancePercent: 'Макс. відстань, %',
    minLevelScore: 'Мін. якість рівня',
    minCompressionScore: 'Мін. підтиснення',
    minVolume24h: 'Обсяг за 24 год, USDT',
    minIndependentTouches: 'Мін. незалежні дотики',
    breakoutConfirmationRVOL: 'RVOL підтвердження',
    minFreeSpacePercent: 'Мін. вільний простір, %',
  }
  return <div className="radar-controls">
    <div role="group" aria-label="Режим сканера">
      {([['all', 'Усі стадії'], ['early', 'Ранній радар'], ['sniper', 'Снайпер']] as const).map(([value, label]) =>
        <button key={value} aria-pressed={mode === value} onClick={() => onMode(value)}>{label}</button>)}
    </div>
    {mode === 'sniper' && <details>
      <summary>Пороги й причини відхилення</summary>
      <div className="scanner-filter-grid">
        {(Object.keys(fields) as (keyof typeof fields)[]).map((key) =>
          <label key={key}>{fields[key]}<input type="number" min="0" step="any" value={settings[key]}
            onChange={(event) => onSettings(decodeSniper({ ...settings, [key]: event.target.valueAsNumber }))} /></label>)}
      </div>
      <label><input type="checkbox" checked={settings.excludeStale} onChange={(event) => onSettings({ ...settings, excludeStale: event.target.checked })} />Виключати застарілі</label>
      <label><input type="checkbox" checked={settings.preBreakoutOnly} onChange={(event) => onSettings({ ...settings, preBreakoutOnly: event.target.checked })} />Лише до пробою</label>
      <button onClick={() => onSettings(sniperDefaults)}>Скинути пороги снайпера</button>
      <button onClick={() => onSettings(strictSniper)}>Суворий пресет</button>
      <p>RVOL застосовується на стадії підтвердження.</p>
      <p>{counts.map(({ label, count }) => `${label} ${count}`).join(' · ')}</p>
      {!!rejected.length && <details><summary>Приклади відхилених кандидатів</summary>
        <ul>{rejected.map(({ id, reason }) => <li key={id}>{id} · {reason}</li>)}</ul>
      </details>}
    </details>}
  </div>
}
