import type { Setup } from './analysis/types'

const fmt = (n?: number | null) => n == null || !Number.isFinite(n) ? 'N/A' : n.toFixed(2)
const qualityLabels: Record<string, string> = {
  touches: 'Незалежні дотики', reaction: 'Реакція ціни', higherFrame: 'Старший таймфрейм',
  volume: 'Обсяг біля рівня', recency: 'Актуальність', geometry: 'Геометрична точність',
  stability: 'Стабільність ліквідності', duration: 'Тривалість',
}
const riskLabels: Record<string, string> = {
  'level-quality': 'Якість рівня нижча за поріг',
  'space-unavailable': 'Наступна перешкода невідома',
  'limited-space': 'До наступної перешкоди менше 1 ATR',
  'no-htf-match': 'На старшому ТФ немає відповідної зони',
  'extended-breakout': 'Ціна вже відійшла далеко від зони',
  'wide-spread': 'Спред перевищує поріг',
  'no-structure': 'Ще немає підтвердженої структури для раннього входу',
}

export function SetupDiagnostics({ setup }: { setup: Setup }) {
  const scenario = setup.scenario
  return <div className="setup-diagnostics">
    <p><b>Оцінка до пробою {fmt(setup.setupScore ?? setup.qualityScore)}/100</b><br />
      Підтвердження пробою {fmt(setup.confirmationScore)}/100<br />
      Покриття факторів сетапу {fmt(setup.coveragePct)}%<br />
      Перше виявлення {new Date((setup.firstDetectedAt ?? setup.updatedAt) * 1000).toLocaleString('uk-UA')}
    </p>
    <p>Зона {fmt(setup.level.low)} – {fmt(setup.level.high)} · рівень {setup.levelScore}/100<br />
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
    {!!setup.riskReasons?.length && <ul>{setup.riskReasons.map((reason) => <li key={reason}>{riskLabels[reason] ?? reason}</li>)}</ul>}
    <p>Умовний вхід {fmt(scenario?.entry)}<br />
      Інвалідація {fmt(scenario?.invalidation)}<br />
      Наступна зона {fmt(scenario?.target)}<br />
      Вільний простір {fmt(scenario?.freeSpacePct)}% / {fmt(scenario?.freeSpaceATR)} ATR<br />
      R/R після витрат {fmt(scenario?.riskReward)}
    </p>
    <p>ATR-цілі {scenario?.atrTargets.map((target) => `${target.multiple}× ${fmt(target.price)}`).join(' · ') ?? 'N/A'}</p>
    <p>Спред {fmt(setup.marketFacts?.book?.spreadPct)}% · OI/CVD {setup.marketFacts?.analytics
      ? new Date(setup.marketFacts.analytics.availableAt).toLocaleTimeString('uk-UA') : 'N/A'}</p>
  </div>
}
