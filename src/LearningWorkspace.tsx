import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { ScanMarket, ScanRow } from './analysis/types'
import type { Command, Task } from './learning/learning.worker'
import type { LearningStats, FlowMinute } from './learning/storage'
import type { LiveFacts } from './market/facts'
import type { Model, predict } from './learning/model'
import type { Example } from './learning/patterns'
import { paperDefaults, type Plan, type batchPaper, type profile } from './learning/research'
import { formatPrice } from './prices'

type Analysis = { symbol: string; request: number; forecast: ReturnType<typeof predict>; plan: Plan | null; model?: string
  profile: ReturnType<typeof profile>; analogues: ReturnType<typeof profile>; matches: { row: Example; similarity: number }[]; factsAt?: number }
type Message = { type: 'status'; stage: string; progress: number; busy: boolean; paused: boolean }
  | { type: 'stats'; stats: LearningStats; active?: Model; unfinished?: { task: Task }; paperLive: boolean }
  | { type: 'error'; error: string } | { type: 'model'; model?: Model } | ({ type: 'analysis' } & Analysis)
  | { type: 'paper'; result: ReturnType<typeof batchPaper> }
  | { type: 'ranking'; signalId: string; probability: number; at: number }

const pct = (num: number | null | undefined) => num == null ? '—' : (num * 100).toFixed(1) + '%'
const val = (num: number | null | undefined) => num == null ? '—' : num.toFixed(3)
const count = (num: number | undefined) => num == null ? '—' : num.toLocaleString('uk-UA')
const time = (ms: number) => new Date(ms).toLocaleString('uk-UA', { timeZone: 'Europe/Kyiv' })

function Analogue({ example }: { example: Example }) {
  const context = example.context ?? [], bars = [...context, ...example.bars]
  const top = Math.max(example.edge, ...bars.map((x) => x.high)), bottom = Math.min(example.edge, ...bars.map((x) => x.low))
  const y = (p: number) => 54 - (p - bottom) * 48 / Math.max(top - bottom, example.atr * .1)
  const first = bars[0].time, last = bars.at(-1)!.time
  const x = (t: number) => (t - first) * 239 / (last - first)
  const projection = example.geometry.projection
  const edge = (t: number) => y(example.edge + (projection ? (Math.min(t, projection.until) - Math.min(example.at, projection.until)) * projection.perSecond : 0))
  return <svg className="learning-spark" viewBox="0 0 240 60" role="img" aria-label="Ціна до та після рішення">
    <line x1="0" x2="240" y1={edge(first)} y2={edge(last)} stroke="currentColor" strokeDasharray="4 3" opacity=".6" />
    <line x1={x(example.at)} x2={x(example.at)} y1="0" y2="60" stroke="#9ba9a0" opacity=".7" />
    <polyline points={bars.map((bar) => x(bar.time) + ',' + y(bar.close)).join(' ')} fill="none" stroke="#e7a96d" />
  </svg>
}
export function LearningWorkspace({ markets, symbol, row, children }: {
  markets: ScanMarket[]; symbol: string; row: ScanRow | null; children: (controls: { assistant: ReactNode }) => ReactNode
}) {
  const worker = useRef<Worker | null>(null), request = useRef(0)
  const [started, start] = useState(false), [tab, setTab] = useState(false), [assistant, setAssistant] = useState(false)
  const [stage, setStage] = useState({ stage: 'Очікування', progress: 0, busy: false, paused: false })
  const [data, setData] = useState<LearningStats>(), [result, setResult] = useState<Analysis>(), [model, setModel] = useState<Model>()
  const [active, setActive] = useState<Model>(), [unfinished, setUnfinished] = useState(false)
  const [paper, setPaper] = useState<ReturnType<typeof batchPaper>>(), [paperPolicy, setPaperPolicy] = useState(paperDefaults)
  const [paperLive, setPaperLive] = useState(false)
  const [errors, setErrors] = useState<string[]>([]), [days, setDays] = useState(30), [limit, setLimit] = useState(4), [budget, setBudget] = useState(512)
  const [modelChoice, setModelChoice] = useState('')
  const send = (event: Command) => worker.current?.postMessage(event)
  useEffect(() => {
    if (!started) return
    const instance = new Worker(new URL('./learning/learning.worker.ts', import.meta.url), { type: 'module' })
    worker.current = instance
    instance.onmessage = ({ data: message }: MessageEvent<Message>) => {
      if (message.type === 'status') setStage(message)
      if (message.type === 'stats') { setData(message.stats); setActive(message.active); setUnfinished(Boolean(message.unfinished)); setPaperLive(message.paperLive) }
      if (message.type === 'model') setModel(message.model)
      if (message.type === 'error') setErrors((current) => [...new Set([...current, message.error])].slice(-12))
      if (message.type === 'analysis' && message.request === request.current) setResult(message)
      if (message.type === 'paper') setPaper(message.result)
      if (message.type === 'ranking') window.dispatchEvent(new CustomEvent('breakout-learning-rank', { detail: message }))
    }
    instance.onerror = (event) => setErrors((current) => [...current, event.message].slice(-12))
    instance.postMessage({ type: 'stats' })
    const facts = (event: Event) => instance.postMessage({ type: 'flow', facts: (event as CustomEvent<LiveFacts>).detail })
    const raw = (event: Event) => instance.postMessage({ type: 'rawFlow', ...(event as CustomEvent<{ symbol: string; sample: FlowMinute }>).detail })
    const candidate = (event: Event) => instance.postMessage({ type: 'candidate', row: (event as CustomEvent<ScanRow>).detail })
    window.addEventListener('breakout-market-facts', facts)
    window.addEventListener('breakout-learning-flow', raw)
    window.addEventListener('breakout-learning-signal', candidate)
    return () => {
      window.removeEventListener('breakout-market-facts', facts)
      window.removeEventListener('breakout-learning-flow', raw)
      window.removeEventListener('breakout-learning-signal', candidate)
      instance.terminate(); worker.current = null
    }
  }, [started])
  useEffect(() => {
    if (!assistant || !started) return
    const timer = setTimeout(() => { worker.current?.postMessage({ type: 'analyze', symbol, row, request: ++request.current }) }, 250)
    return () => clearTimeout(timer)
  }, [assistant, started, symbol, row, active?.id, stage.busy])
  const task = () => ({ markets: [...markets].sort((a, b) => {
    const key = (value: string) => value === 'BTCUSDT' ? 0 : value === 'ETHUSDT' ? 1 : 2
    return key(a.symbol) - key(b.symbol) || a.symbol.localeCompare(b.symbol)
  }).slice(0, limit === 0 ? undefined : limit).map(({ symbol, tickSize }) => ({ symbol, tickSize })), days, budget })
  const selectedModel = model ?? active
  const visible = assistant && result?.symbol === symbol ? result : undefined
  const assistantView = <>
    <details className="learning-assistant" onToggle={(event) => { setAssistant(event.currentTarget.open); if (event.currentTarget.open) start(true) }}>
      <summary>AI аналіз · {symbol}</summary>
      {assistant && <div>
        {row && <p>{row.direction} · рівень {val(row.levelScore)} · підтиснення {val(row.compressionScore)} · {val(row.radar?.distancePct ?? row.level.distancePct)}%</p>}
        {!row && <p>Виберіть ситуацію зі скринера для прогнозу й пошуку аналогів.</p>}
        {row?.radar?.rejected.length ? <p>Кандидат не пройшов усі фільтри. Деталі у блоці «Рішення» скринера.</p> : null}
        {visible && <>
          <p>{visible.model ?? 'Немає активної перевіреної моделі'}{visible.factsAt ? ' · ' + time(visible.factsAt) : ''}</p>
          {Object.keys(visible.forecast).length ? <ul>{(['1', '5', '10', '15', '30'] as const).map((minute) =>
            <li key={minute}>{minute} хв · {pct(visible.forecast[minute])}</li>)}
            <li>Продовження після перетину · {pct(visible.forecast.continuation)}</li><li>Хибний пробій · {pct(visible.forecast.falseBreak)}</li>
            <li>Інвалідація · {pct(visible.forecast.invalidation)}</li></ul> : <p>Немає підтвердженого прогнозу для поточного стану.</p>}
          {visible.plan ? <p>Віртуальний сценарій після підтвердженого перетину · вхід {formatPrice(visible.plan.entry)} · інвалідація {formatPrice(visible.plan.stop)} · цілі {visible.plan.targets.map(formatPrice).join(' / ')} · R/R {val(visible.plan.riskReward)} · витрати {val(visible.plan.costsBps)} б.п.</p>
            : <p>Віртуальний вхід відсутній. Потрібні достатня вибірка, відомий спред і позитивна оцінка після витрат.</p>}
          <details><summary>Профіль монети · {visible.profile.count} формацій</summary>
            <p>Продовження {pct(visible.profile.success)} · хибні {pct(visible.profile.falseBreak)} · медіана {val(visible.profile.lead)} хв · волатильність {val(visible.profile.volatility)}% · кореляція з BTC {val(visible.profile.correlation)}</p>
            <ul>{[...visible.profile.directions, ...visible.profile.frames, ...visible.profile.boundaries].map((item) => <li key={item.key}>{item.key} · {item.successful}/{item.count}</li>)}</ul>
          </details>
          <details><summary>Історичні аналоги · {visible.analogues.count}</summary>
            {visible.analogues.count < 30 && <p>Замало аналогів для надійного висновку.</p>}
            <p>Продовження {pct(visible.analogues.success)} · хибні {pct(visible.analogues.falseBreak)} · відскоки {pct(visible.analogues.rebound)} · рух {val(visible.analogues.moveATR)} ATR · несприятливий рух {val(visible.analogues.adverseATR)} ATR · медіана {val(visible.analogues.lead)} хв</p>
            {visible.matches.map(({ row: history, similarity }) => <details key={history.id}>
              <summary>{history.symbol} · {history.frame} · {pct(similarity)} схожості · {time(history.at * 1000)}</summary>
              <Analogue example={history} /><p>Перетин через {history.outcomes.at(-1)?.cross ?? '—'} хв · ціль {history.outcomes.at(-1)?.success ?? '—'} хв · хибний {history.outcomes.at(-1)?.falseBreak ?? '—'} хв</p>
            </details>)}
          </details>
        </>}
      </div>}
    </details>
  </>
  return <>
    <header className="terminal-nav"><strong className="hunter-brand">Crypto Trader</strong>
      <nav aria-label="Робочі вкладки">
        <button aria-pressed={!tab} onClick={() => setTab(false)}>Скринер</button>
        <button aria-pressed={tab} onClick={() => { start(true); setTab(true) }}>AI Навчання</button>
      </nav>
    </header>
    <div className="learning-scanner-shell" hidden={tab}>{children({ assistant: assistantView })}</div>
    {tab && <section className="learning-center" aria-label="AI Навчання">
      <h2>AI Навчання</h2>
      <p role="status">{stage.stage} · CPU{stage.busy && ' · ' + pct(stage.progress)}</p>
      {stage.busy && <progress value={stage.progress} max={1} aria-label="Прогрес навчання" />}
      <div className="learning-controls">
        <label>Пар (0 · усі {markets.length}) <input type="number" min="0" max={markets.length} value={limit} onChange={(e) => setLimit(Number(e.target.value))} /></label>
        <label>Днів <input type="number" min="2" max="180" value={days} onChange={(e) => setDays(Number(e.target.value))} /></label>
        <label>Бюджет, МіБ <input type="number" min="64" max="4096" value={budget} onChange={(e) => setBudget(Number(e.target.value))} /></label>
      </div>
      <div className="learning-buttons">
        <button disabled={stage.busy || !markets.length} onClick={() => send({ type: 'collect', task: task() })}>Завантажити історію</button>
        <button disabled={stage.busy || !markets.length} onClick={() => send({ type: 'train', task: task() })}>Почати навчання</button>
        <button disabled={stage.busy || !markets.length} onClick={() => send({ type: 'retrain', task: task() })}>Оновити історію й перенавчити</button>
        <button disabled={!stage.busy || stage.paused} onClick={() => send({ type: 'pause' })}>Призупинити</button>
        <button disabled={!stage.paused && !unfinished} onClick={() => send({ type: 'resume' })}>Продовжити</button>
        <button onClick={() => send({ type: 'stop' })}>Зупинити</button>
        <button onClick={() => send({ type: 'stats' })}>Оновити статистику</button>
      </div>
      <dl><dt>Пари / свічки / пропуски</dt><dd>{count(data?.pairs)} / {count(data?.candles)} / {count(data?.gaps)}</dd>
        <dt>Формації / успішні / хибні</dt><dd>{count(data?.examples)} / {count(data?.successes)} / {count(data?.failures)}</dd>
        <dt>Локальне сховище сайту</dt><dd>{data?.bytes == null ? '—' : (data.bytes / 2 ** 20).toFixed(1) + ' МіБ'}</dd>
        <dt>Поточна модель</dt><dd>{active?.id ?? 'Очікує незалежної перевірки'}</dd>
        <dt>CPU / RAM / GPU</dt><dd>{navigator.hardwareConcurrency ?? '—'} логічних потоків · браузер не надає вимір навантаження процесора та пам’яті · GPU не використовується</dd></dl>
      <div className="learning-buttons">
        <label>Модель <select value={modelChoice} onChange={(e) => setModelChoice(e.target.value)}><option value="">Вибрати</option>
          {data?.models.map((item) => <option key={item.id} value={item.id} disabled={!item.approved}>{item.id} · {item.approved ? 'перевірена' : 'відхилена'}</option>)}</select></label>
        <button disabled={!modelChoice} onClick={() => send({ type: 'activate', id: modelChoice })}>Активувати</button>
        <button onClick={() => send({ type: 'restore' })}>Повернути попередню</button>
        <button onClick={() => send({ type: 'backtest', policy: paperPolicy })}>Запустити Backtest</button>
        <button onClick={() => send({ type: 'paper', policy: paperPolicy })}>Запустити Paper Trading</button>
        <button aria-pressed={paperLive} onClick={() => { const enabled = !paperLive; setPaperLive(enabled); send({ type: 'paperLive', policy: enabled ? paperPolicy : null }) }}>
          {paperLive ? 'Зупинити віртуальні рішення' : 'Записувати віртуальні рішення наживо'}</button>
      </div>
      <div className="learning-controls">
        <label>Віртуальний баланс <input type="number" min="1" value={paperPolicy.balance} onChange={(e) => setPaperPolicy({ ...paperPolicy, balance: Math.max(1, Number(e.target.value)) })} /></label>
        <label>Ризик угоди, % <input type="number" min=".1" max="5" step=".1" value={paperPolicy.tradeRisk * 100} onChange={(e) => setPaperPolicy({ ...paperPolicy, tradeRisk: Math.max(.001, Math.min(.05, Number(e.target.value) / 100)) })} /></label>
        <label>Загальний ризик, % <input type="number" min=".1" max="10" step=".1" value={paperPolicy.totalRisk * 100} onChange={(e) => setPaperPolicy({ ...paperPolicy, totalRisk: Math.max(.001, Math.min(.1, Number(e.target.value) / 100)) })} /></label>
        <label>Позицій <input type="number" min="1" max="20" value={paperPolicy.maxOpen} onChange={(e) => setPaperPolicy({ ...paperPolicy, maxOpen: Math.max(1, Math.min(20, Math.floor(Number(e.target.value)))) })} /></label>
        <label>Комісія за сторону, б.п. <input type="number" min="0" max="100" step=".1" value={paperPolicy.feeBps} onChange={(e) => setPaperPolicy({ ...paperPolicy, feeBps: Math.max(0, Math.min(100, Number(e.target.value))) })} /></label>
        <label>Прослизання, б.п. <input type="number" min="0" max="100" step=".1" value={paperPolicy.slippageBps} onChange={(e) => setPaperPolicy({ ...paperPolicy, slippageBps: Math.max(0, Math.min(100, Number(e.target.value))) })} /></label>
      </div>
      {selectedModel && <><h3>{selectedModel.id} · {time(selectedModel.trainedAt)}</h3><p>Навчання {selectedModel.training} · калібрування {selectedModel.validation} · тест {selectedModel.testing} · нові пари {selectedModel.unseen.join(', ') || '—'}</p>
        <table><thead><tr><th>Горизонт</th><th>Випадків</th><th>Brier</th><th>База</th><th>PR-AUC</th><th>Precision</th><th>Recall</th></tr></thead>
          <tbody>{Object.entries(selectedModel.baseline).map(([head, base]) => {
            const metric = selectedModel.metrics[head as keyof Model['metrics']]
            return <tr key={head}><td>{head}</td><td>{base.count}</td><td>{val(metric?.brier)}</td><td>{val(base.brier)}</td>
              <td>{val(metric?.prAuc)}</td><td>{pct(metric?.precision)}</td><td>{pct(metric?.recall)}</td></tr>
          })}</tbody></table>
        <p>Walk-forward · {selectedModel.walkForward.map((item) => val(item.brier) + '/' + val(item.baseline)).join(' · ') || '—'}</p>
      </>}
      {paper && <><h3>Віртуальні угоди</h3><p>{paper.stats.count} угод · результат {val(paper.stats.net)} USDT · win rate {pct(paper.stats.winRate)} · просідання {pct(paper.stats.drawdown)} · PF {val(paper.stats.profitFactor)} · Sharpe на угоду {val(paper.stats.sharpePerTrade)}</p>
        {!paper.trades.length && <p>На незалежних даних не було віртуальних входів за всіма умовами.</p>}
        <ul>{paper.trades.slice(-30).map((trade) => <li key={trade.id}>{trade.symbol} · {trade.frame} · {trade.direction} · {val(trade.pnl)} USDT · {trade.exits.join(', ')}</li>)}</ul></>}
      {errors.length > 0 && <ul role="alert">{errors.map((error) => <li key={error}>{error}</li>)}</ul>}
    </section>}
  </>
}
