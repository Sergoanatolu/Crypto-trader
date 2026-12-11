import { readHunter } from './analysis/hunter'
import type { SignalOutcome } from './analysis/outcomes'
import { BacktestResearch } from './BacktestResearch'
import { decodeScannerSettings } from './analysis/scannerSettings'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { defaultExecution, toCSV } from './analysis/backtest'
import type { runBacktest } from './analysis/backtest'
import { analysisConfig, frameSeconds, scanFrames } from './analysis/config'
import { fetchBars, fetchHistoricalContext } from './marketBars'
import { publicJSON, finite } from './market/analytics'
import { readRecords, appendRecords } from './analysis/journal'
import type { SignalSnapshot, SignalEvent, JournalNote } from './analysis/journal'
import { AutoChart } from './AutoChart'
import type { ScanMarket } from './analysis/types'
function download(name: string, text: string, type = 'text/csv') { const url = URL.createObjectURL(new Blob([text], { type })), link = document.createElement('a'); link.href = url; link.download = name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000) }
const value = (n: number | null | undefined) => n === null || n === undefined ? 'N/A' : n.toFixed(2)
export function BacktestPanel({ symbol }: { symbol: string }) {
  const [frame, setFrame] = useState('5m'), [count, setCount] = useState(1000), [execution, setExecution] = useState(defaultExecution)
  const [archive, setArchive] = useState<{ id: string; time: number; report: ReturnType<typeof runBacktest> }[]>([])
  const [status, setStatus] = useState(''), [result, setResult] = useState<ReturnType<typeof runBacktest> | null>(null), [busy, setBusy] = useState(false)
  useEffect(() => { void readRecords<{ id: string; time: number; report: ReturnType<typeof runBacktest> }>('backtests', 30).then(setArchive).catch((e) => setStatus(String(e))) }, [])
  const worker = useRef<Worker | null>(null), controller = useRef<AbortController | null>(null)
  useEffect(() => () => { worker.current?.terminate(); controller.current?.abort() }, [])
  const start = async () => {
    worker.current?.terminate(); controller.current?.abort(); controller.current = new AbortController()
    const signal = controller.current.signal; setBusy(true); setResult(null); setStatus('Завантаження реальної історії Binance…')
    try {
      let bars: Awaited<ReturnType<typeof fetchBars>> = [], end: number | undefined
      for (let page = 0; page < Math.ceil(count / 1000); page++) { const batch = await fetchBars(symbol, frame, signal, end); if (!batch.length) break; bars = [...batch, ...bars]; end = batch[0].time * 1000 - 1; setStatus(`Отримано ${bars.length} свічок`); if (batch.length < 1000) break }
      bars = [...new Map(bars.map((b) => [b.time, b])).values()].sort((a, b) => a.time - b.time).filter((b) => (b.time + frameSeconds(frame)) * 1000 <= Date.now()).slice(-count)
      let funding: { time: number; rate: number }[] | undefined
      let fundingNote = ''
      try {
        const raw = await publicJSON(`/fapi/v1/fundingRate?symbol=${symbol}&startTime=${bars[0]?.time * 1000}&endTime=${(bars.at(-1)?.time ?? 0) * 1000}&limit=1000`, signal)
        if (Array.isArray(raw)) { funding = raw.flatMap((f) => finite(f.fundingRate) !== null && finite(f.fundingTime) !== null ? [{ time: Number(f.fundingTime) / 1000, rate: Number(f.fundingRate) }] : []); if (raw.length >= 1000) { funding = undefined; fundingNote = 'Funding: перевищено доступне вікно, виключено з net.' } }
      } catch { fundingNote = 'Funding N/A: net буде без funding.' }
      const hunterPolicy = readHunter()
      let config = analysisConfig
      try { config = decodeScannerSettings(JSON.parse(localStorage.getItem('breakout-hunter-geometry-v4') ?? 'null') ? { config: JSON.parse(localStorage.getItem('breakout-hunter-geometry-v4')!) } : JSON.parse(localStorage.getItem('vanta-scanner-v2') ?? '{}')).config } catch { /* Defaults remain available. */ }
      const { series: higherSeries, unavailable } = await fetchHistoricalContext(symbol, frame, bars, hunterPolicy.higherFrames, config.history, signal)
      if (unavailable.length) fundingNote += ` HTF N/A: ${unavailable.join(', ')}.`
      if (signal.aborted) return
      const instance = new Worker(new URL('./analysis/scanner.worker.ts', import.meta.url), { type: 'module' }); worker.current = instance
      instance.onmessage = ({ data }) => { setBusy(false); if (data.type === 'analysisError') setStatus(data.message); else { setResult(data.result); const record = { id: crypto.randomUUID(), time: Date.now(), report: data.result }; void appendRecords('backtests', [record]).then(() => setArchive((all) => [record, ...all].slice(0, 30))).catch((e) => setStatus(`Archive: ${String(e)}`)); setStatus(`Готово: ${bars.length} свічок. ${fundingNote}`) } instance.terminate(); worker.current = null }
      instance.onerror = (e) => { setStatus(e.message); setBusy(false); instance.terminate() }
      instance.postMessage({ type: 'backtest', id: 1, input: { symbol, frame, bars, hunterPolicy, higherSeries }, config, execution, funding })
      setStatus(`Послідовне відтворення ${bars.length} свічок у Worker. ${fundingNote}`)
    } catch (error) { if (!signal.aborted) setStatus(String(error)); setBusy(false) }
  }
  return <section className="terminal-panel"><h2>Бектест · {symbol}</h2><div className="backtest-controls"><label>Таймфрейм<select value={frame} onChange={(e) => setFrame(e.target.value)}>{scanFrames.map((f) => <option key={f}>{f}</option>)}</select></label><label>Свічок<input type="number" min="100" max="10000" step="100" value={count} onChange={(e) => setCount(Math.max(100, Math.min(10000, Number(e.target.value))))} /></label><label>Вхід після<select value={execution.entryStatus} onChange={(e) => setExecution((v) => ({ ...v, entryStatus: e.target.value }))}>{['READY', 'BREAKOUT', 'CONFIRMED', 'RETEST'].map((s) => <option key={s}>{s}</option>)}</select></label>
    {(['feeBps', 'slippageBps', 'notional', 'initialEquity', 'targetATR', 'stopATRBuffer', 'maxHoldingBars', 'trainFraction'] as const).map((key, i) => <label key={key}>{['Комісія за бік, bps', 'Прослизання за бік, bps', 'Позиція, USDT', 'Початковий капітал, USDT', 'Ціль, ATR', 'Буфер стопа, ATR', 'Ліміт утримання, свічок', 'Частка train'][i]}<input type="number" min={key === 'feeBps' || key === 'slippageBps' ? 0 : 0.01} max={key === 'trainFraction' ? 0.95 : undefined} step="0.01" value={execution[key]} onChange={(e) => setExecution((v) => ({ ...v, [key]: Math.max(key === 'feeBps' || key === 'slippageBps' ? 0 : 0.01, key === 'trainFraction' ? Math.min(0.95, Number(e.target.value)) : Number(e.target.value)) }))} /></label>)}
    <button disabled={busy} onClick={() => { void start() }}>Запустити бектест</button>{busy && <button onClick={() => { controller.current?.abort(); worker.current?.terminate(); setBusy(false); setStatus('Скасовано') }}>Скасувати</button>}</div><p role="status">{status}</p>
    {result && <><div className="metric-cards">{Object.entries(result.metrics).map(([name, metric]) => <div key={name}><span>{name}</span><strong>{typeof metric === 'number' ? value(metric) : String(metric)}</strong></div>)}</div><p>Хронологічний поділ: {new Date(result.splitAt * 1000).toLocaleString('uk-UA')}. Train n={result.train.count}, net={value(result.train.net)} · Validation n={result.validation.count}, net={value(result.validation.net)}. Жодного підбору параметрів за validation.</p><p>Хибний пробій = повернення за первинну межу протягом 60 хв після BREAKOUT. Частка {value(result.falseBreakoutRate)}%, n={result.falseBreakoutSample}.</p><button onClick={() => download(`${symbol}-backtest.csv`, toCSV(result.trades as unknown as Record<string, unknown>[]))}>Експорт CSV</button><button onClick={() => download(`${symbol}-backtest.json`, JSON.stringify(result, null, 2), 'application/json')}>Повний звіт JSON</button><button onClick={() => download(`${symbol}-signal-outcomes.csv`, toCSV(result.signalOutcomes as unknown as Record<string, unknown>[]))}>Рух 5/15/30/60/240 хв · CSV</button><details><summary>Порівняння груп і розмір вибірки</summary>{Object.entries(result.groups).map(([group, metrics]) => <p key={group}>{group}: n={metrics.count} · WR {value(metrics.winRate)}% · PF {value(metrics.profitFactor)} · net {value(metrics.net)}</p>)}</details><ul>{result.caveats.map((c) => <li key={c}>{c}</li>)}</ul></>}
    {result?.research && <BacktestResearch report={result.research} />}
    {!!archive.length && <details><summary>Порівняння останніх збережених прогонів ({archive.length})</summary>{archive.map(({ id, time, report }) => <p key={id}>{new Date(time).toLocaleString('uk-UA')} · {report.symbol} {report.frame} · n={report.metrics.count} · validation n={report.validation.count}, net={value(report.validation.net)} · WR {value(report.metrics.winRate)}% · PF {value(report.metrics.profitFactor)} · {report.source?.candles ?? 'N/A'} свічок</p>)}</details>}
  </section>
}
function JournalEventRow({ event, snapshot, outcome }: { event: SignalEvent; snapshot?: SignalSnapshot; outcome?: SignalOutcome }) {
  const [open, setOpen] = useState(false)
  return <details onToggle={(e) => setOpen(e.currentTarget.open)}><summary>{new Date(event.time * 1000).toLocaleString('uk-UA')} · {event.decision?.symbol ?? snapshot?.setup.symbol ?? 'N/A'} {event.decision?.frame ?? snapshot?.setup.frame} · {event.from ?? 'Перше спостереження'} → {event.to}</summary>{open && <><p>{event.reason}</p>{outcome && <p>5/15/30/60/240: {Object.values(outcome.horizonsPct).map(value).join(' / ')}% · MFE {value(outcome.mfePct)}% · MAE {value(outcome.maePct)}%</p>}<pre>{JSON.stringify({ snapshot, decision: event.decision }, null, 2)}</pre></>}</details>
}
export function JournalPanel({ symbol, price, priceAt, alertsOnly = false, historyOnly = false }: { symbol: string; price: number | null; priceAt?: number; alertsOnly?: boolean; historyOnly?: boolean }) {
  const [outcomes, setOutcomes] = useState<SignalOutcome[]>([])
  const [noteStatus, setNoteStatus] = useState('')
  const [exporting, setExporting] = useState(false)
  const [paperSize, setPaperSize] = useState(1000), [now, setNow] = useState(Date.now)
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 5000); return () => clearInterval(timer) }, [])
  const [snapshots, setSnapshots] = useState<SignalSnapshot[]>([]), [events, setEvents] = useState<SignalEvent[]>([]), [notes, setNotes] = useState<JournalNote[]>([]), [error, setError] = useState(''), [text, setText] = useState('')
  const exportArchive = async () => {
    setExporting(true)
    try {
      const [signals, events, notes, outcomes] = await Promise.all(['signals', 'events', 'notes', 'outcomes'].map((store) => readRecords(store as 'signals' | 'events' | 'notes' | 'outcomes', Infinity)))
      download('breakout-journal-full.json', JSON.stringify({ exportedAt: new Date().toISOString(), signals, events, notes, outcomes }, null, 2), 'application/json')
    } catch (e) { setError(String(e)) } finally { setExporting(false) }
  }
  const reload = useCallback(() => { void Promise.all([readRecords<SignalSnapshot>('signals'), readRecords<SignalEvent>('events'), readRecords<JournalNote>('notes'), readRecords<SignalOutcome>('outcomes')]).then(([s, e, n, o]) => { setOutcomes(o); setSnapshots(s.sort((a, b) => b.observedAt - a.observedAt)); setEvents(e.sort((a, b) => b.observedAt - a.observedAt)); setNotes(n.sort((a, b) => b.time - a.time)) }).catch((e) => setError(String(e))) }, [])
  useEffect(() => { reload(); window.addEventListener('breakout-journal-updated', reload); return () => window.removeEventListener('breakout-journal-updated', reload) }, [reload])
  const snapshotMap = useMemo(() => new Map(snapshots.map((s) => [s.id, s])), [snapshots])
  const outcomeMap = useMemo(() => { const map = new Map<string, SignalOutcome>(); for (const outcome of outcomes) if (!map.has(outcome.snapshotId)) map.set(outcome.snapshotId, outcome); return map }, [outcomes])
  const displayed = alertsOnly ? events.filter((e) => ['APPROACHING', 'READY', 'BREAKOUT', 'CONFIRMED', 'RETEST', 'FALSE_BREAKOUT'].includes(e.to)) : events
  const quoteAvailable = price !== null && price > 0 && priceAt !== undefined && now - priceAt < 30000
  const openPaper = notes.filter((n) => n.paper && n.paper.exit === null && !notes.some((other) => other.paper?.positionId === n.paper!.positionId && other.paper.exit !== null))
  const paper = (direction: 'LONG' | 'SHORT', position?: JournalNote) => {
    if (!quoteAvailable || !price || !(paperSize > 0)) return
    const sign = direction === 'LONG' ? 1 : -1, feeBps = position?.paper?.feeBps ?? defaultExecution.feeBps, slippageBps = position?.paper?.slippageBps ?? defaultExecution.slippageBps
    const entry = position?.paper?.entry ?? price * (1 + sign * slippageBps / 10000), size = position?.paper?.size ?? paperSize, exit = position ? price * (1 - sign * slippageBps / 10000) : null
    const pnl = exit === null ? null : size / entry * sign * (exit - entry) - size / entry * (entry + exit) * feeBps / 10000
    const record: JournalNote = { id: crypto.randomUUID(), time: Date.now(), symbol, text: position ? 'Закриття паперової позиції; funding не враховано' : 'Відкриття паперової позиції за поточним котируванням', paper: { positionId: position?.paper?.positionId ?? crypto.randomUUID(), direction, entry, size, exit, pnl, feeBps, slippageBps } }
    void appendRecords('notes', [record]).catch((e) => setError(String(e)))
  }
  return <section className="terminal-panel"><h2>{alertsOnly ? 'Сповіщення' : 'Незмінний журнал сигналів'}</h2><p>Snapshots: {snapshots.length} · події: {events.length}. Дані локальні в IndexedDB; квота й збереження залежать від браузера.</p>{error && <p role="alert">{error}</p>}<button onClick={() => download('signal-events.csv', toCSV(displayed as unknown as Record<string, unknown>[]))}>Події CSV</button><button onClick={() => download('signal-snapshots.json', JSON.stringify(snapshots, null, 2), 'application/json')}>Snapshots JSON</button>
    {!alertsOnly && !historyOnly && <><div className="journal-note"><textarea value={text} onChange={(e) => setText(e.target.value)} placeholder="Нотатка про сетап…" /><button disabled={!text.trim()} onClick={() => { setNoteStatus('saving'); void appendRecords('notes', [{ id: crypto.randomUUID(), time: Date.now(), symbol, text }]).then(() => { setText(''); setNoteStatus('Saved') }).catch((e) => setError(String(e))) }}>Зберегти нотатку · {symbol}</button><p>Поточна ціна для контексту: {price ?? 'N/A'}. Реальні ордери не надсилаються.</p></div>{notes.slice(0, 100).map((note) => <p key={note.id}>{new Date(note.time).toLocaleString('uk-UA')} · {note.symbol}: {note.text}</p>)}</>}
    <p role="status">{noteStatus === 'Saved' ? 'Нотатку збережено' : noteStatus === 'saving' ? 'Збереження…' : noteStatus}</p>
    {!alertsOnly && !historyOnly && <details className="paper-trading"><summary>Паперова торгівля · симуляція</summary><p>Лише локальні записи, без реальних ордерів. Комісія {defaultExecution.feeBps} bps і прослизання {defaultExecution.slippageBps} bps за бік; funding N/A, у результат не включено. Ціна {quoteAvailable ? price : 'N/A — котирування відсутнє або застаріле'}.</p><label>Умовна позиція, USDT <input type="number" min="1" value={paperSize} onChange={(e) => setPaperSize(Number(e.target.value))} /></label><button disabled={!quoteAvailable || !(paperSize > 0)} onClick={() => paper('LONG')}>Паперовий LONG</button><button disabled={!quoteAvailable || !(paperSize > 0)} onClick={() => paper('SHORT')}>Паперовий SHORT</button>{openPaper.map((position) => <p key={position.id}>{position.symbol} {position.paper!.direction} · вхід {value(position.paper!.entry)} · {position.paper!.size} USDT <button disabled={!quoteAvailable || position.symbol !== symbol} onClick={() => paper(position.paper!.direction, position)}>Закрити паперову позицію</button></p>)}{notes.filter((n) => n.paper?.exit !== null && n.paper?.exit !== undefined).slice(0, 30).map((n) => <p key={n.id}>{n.symbol} {n.paper!.direction} · net без funding {value(n.paper!.pnl)} USDT</p>)}</details>}
    <button onClick={() => download('signal-outcomes.csv', toCSV(outcomes as unknown as Record<string, unknown>[]))}>Виміряні результати сигналів CSV</button><button disabled={exporting} onClick={() => { void exportArchive() }}>{exporting ? 'Експорт…' : 'Повний архів журналу JSON'}</button><p>Для швидкого перегляду завантажуються до 1000 останніх записів кожного типу; показуються до 300 подій. Повний архів експортує всі записи та потребує відповідного обсягу пам’яті. Виміряних етапів результату: {outcomes.length}.</p>
    <div className="journal-events">{displayed.slice(0, 300).map((event) => <JournalEventRow key={event.id} event={event} snapshot={snapshotMap.get(event.snapshotId)} outcome={outcomeMap.get(event.snapshotId)} />)}</div>
  </section>
}
export function MultiChart({ markets, symbol }: { markets: ScanMarket[]; symbol: string }) {
  const [count, setCount] = useState(2), [frame, setFrame] = useState('5m'), [symbols, setSymbols] = useState([symbol, 'ETHUSDT', 'SOLUSDT', 'BNBUSDT'])
  const noop = useCallback(() => {}, [])
  return <section className="multi-chart"><header><label>Графіків<select value={count} onChange={(e) => setCount(Number(e.target.value))}><option>2</option><option>4</option></select></label><label>Таймфрейм<select value={frame} onChange={(e) => setFrame(e.target.value)}>{scanFrames.map((f) => <option key={f}>{f}</option>)}</select></label></header><div className={`multi-grid multi-${count}`}>{symbols.slice(0, count).map((s, index) => <article key={index}><select aria-label={`Монета ${index + 1}`} value={s} onChange={(e) => setSymbols((all) => all.map((v, i) => i === index ? e.target.value : v))}>{[...new Set([s, ...markets.map((m) => m.symbol)])].map((v) => <option key={v}>{v}</option>)}</select><AutoChart key={`${s}:${frame}`} symbol={s} initialFrame={frame} onPrice={noop} /></article>)}</div></section>
}
