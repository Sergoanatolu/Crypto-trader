import type { ScanRow, Setup } from './analysis/types'
import { formatPrice } from './prices'
import { isPreBreakout } from './analysis/hunter'

const fmt = (n?: number | null) => n == null || !Number.isFinite(n) ? 'N/A' : n.toFixed(2)
const price = (n?: number | null) => n == null || !Number.isFinite(n) ? 'N/A' : formatPrice(n)
const qualityLabels: Record<string, string> = {
  touches: 'Незалежні дотики', reaction: 'Реакція ціни', higherFrame: 'Старший таймфрейм',
  volume: 'Обсяг біля рівня', recency: 'Актуальність', geometry: 'Геометрична точність',
  stability: 'Стабільність ліквідності', duration: 'Тривалість',
  level: 'Якість рівня', structure: 'Структура', distance: 'Близькість', freeSpace: 'Вільний простір',
  closedCloses: 'Закриття за межею',
  penetration: 'Глибина першого закриття за межею', hold: 'Частка закриттів за межею',
  compression: 'Підтиснення / діапазон', proximity: 'Близькість', approach: 'Динаміка наближення',
  contraction: 'Стиснення волатильності', flow: 'Обсяг / потік',
}
const riskLabels: Record<string, string> = {
  'level-quality': 'Якість рівня нижча за поріг',
  'space-unavailable': 'Наступна перешкода невідома',
  'limited-space': 'Недостатній або невідомий простір до наступної зони',
  'no-htf-match': 'На старшому ТФ немає відповідної зони',
  'extended-breakout': 'Ціна вже відійшла далеко від зони',
  'wide-spread': 'Спред перевищує поріг',
  'no-structure': 'Ще немає підтвердженої структури для раннього входу',
  stale: 'Дані очікують відновлення', turnover: 'Недостатній або невідомий обсяг у USDT',
  touches: 'Мало незалежних дотиків', 'out-of-range': 'Ціна за межами допустимої відстані',
  geometry: 'Недостатня точність похилої межі', readiness: 'Готовність нижча за поріг',
  liquidity: 'Недостатня або недоступна видима ліквідність',
  pullbacks: 'Відкати між незалежними дотиками не скорочуються',
  'expanding-volatility': 'Немає стиснення волатильності',
  'not-approaching': 'Ціна не наближається стабільно',
  impulse: 'Підхід одним імпульсом без послідовного підтиснення',
}

export function SetupDiagnostics({ setup }: { setup: Setup }) {
  const scenario = setup.scenario
  const row = setup as Partial<ScanRow>
  const rejections = row.rejected ?? setup.riskReasons ?? []
  const scores = setup.level.breakTime !== null || !setup.confirmed ? setup.confirmationFactors : setup.readinessFactors
  return <div className="setup-diagnostics">
    <p><b>Оцінка до пробою {fmt(isPreBreakout(setup) ? (row.radar?.score ?? (!row.dataQuality ? setup.setupScore : undefined)) : undefined)}/100</b><br />
      Підтвердження пробою {fmt(setup.confirmationScore)}/100<br />
      Якість даних {row.dataQuality === 'repairing' ? 'Відновлення' : row.dataQuality === 'closed' ? 'Закриті свічки' : row.dataQuality === 'live' ? 'Попередня ціна потоку' : 'N/A'}<br />
      Перше виявлення {new Date((setup.firstDetectedAt ?? setup.updatedAt) * 1000).toLocaleString('uk-UA')}
    </p>
    <p>Зона {price(setup.level.low)} – {price(setup.level.high)} · рівень {setup.levelScore}/100<br />
      Покриття факторів рівня {fmt(setup.level.qualityCoverage)}% · {setup.level.touches} незалежних дотиків
    </p>
    {!!setup.level.qualityFactors?.length && <details><summary>Внески якості рівня</summary>
      {setup.level.qualityFactors.map((factor) => <p key={factor.name}>{qualityLabels[factor.name] ?? factor.name}
        {' · '}{factor.weight}% · {fmt(factor.value)} → {factor.value === null ? 'N/A' : fmt(factor.contribution)}</p>)}
    </details>}
    <p>Підтиснення {setup.compressionScore}/100 · консолідація {setup.consolidationScore}/100</p>
    {setup.structure && <details><summary>Ознаки підтиснення</summary>
      <p>{setup.structure.reasons.join(' · ')}</p>
      {setup.structure.factors?.map((item) => <p key={item.name}>{item.name} · {fmt(item.contribution)} / {item.weight}</p>)}
    </details>}
    {!!scores?.length && <details><summary>Внески оцінки стадії</summary>
      {scores.map((factor) => <p key={factor.name}>{qualityLabels[factor.name] ?? factor.name} · {factor.value == null ? 'N/A' : fmt(factor.contribution)} / {factor.weight}</p>)}
    </details>}
    {rejections.length > 0 && setup.level.breakTime === null && setup.confirmed && <ul>{rejections.map((reason) => <li key={reason}>{riskLabels[reason] ?? reason}</li>)}</ul>}
    <p>Відстань {fmt(setup.level.distancePct)}% · {fmt(setup.level.distanceATR)} ATR</p>
    {row.priceSource && <p>Джерело ціни {row.priceSource === 'trade' ? 'Угода' : row.priceSource === 'ticker' ? 'Ринковий тікер' : row.priceSource === '1m' ? 'Свічка 1m' : 'Поточна свічка'}</p>}
    <p>Умовний вхід {price(scenario?.entry)}<br />
      Інвалідація {price(scenario?.invalidation)}<br />
      Наступна зона {price(scenario?.target)}<br />
      Вільний простір {fmt(scenario?.freeSpacePct)}% / {fmt(scenario?.freeSpaceATR)} ATR<br />
      R/R після витрат {fmt(scenario?.riskReward)}
    </p>
    <p>ATR-цілі {scenario?.atrTargets.map((target) => `${target.multiple}× ${price(target.price)}`).join(' · ') ?? 'N/A'}</p>
    <p>Спред {fmt(setup.marketFacts?.book?.spreadPct)}% · OI/CVD {setup.marketFacts?.analytics
      ? new Date(setup.marketFacts.analytics.availableAt).toLocaleTimeString('uk-UA') : 'N/A'}</p>
  </div>
}
