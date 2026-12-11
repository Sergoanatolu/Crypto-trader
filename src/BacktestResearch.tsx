import type { validateBreakouts } from './analysis/validation'

const percent = (value: number | null) => value === null ? 'N/A' : `${(value * 100).toFixed(1)}%`

export function BacktestResearch({ report }: { report: ReturnType<typeof validateBreakouts> }) {
  const partitions = [
    ['Навчання', report.train],
    ['Валідація', report.validation],
    ['Окремий тест', report.test],
    ['Окремий тест без порога', report.fixedTest],
    ...report.walkForward.map((fold, i) => [`Walk-forward ${i + 1} · поріг ${fold.threshold}`, fold] as const),
    ...Object.entries(report.byStrategy),
  ] as const
  return <details>
    <summary>Якість пробоїв і порівняння з базовим правилом</summary>
    <p>Успіх означає досягнення 2 ATR від наступного відкриття раніше за інвалідацію в межах 20 свічок. Одночасний дотик зараховано як невдачу.</p>
    <p>Базове правило використовує закриття за максимумом або мінімумом попередніх 20 свічок. Recall зіставляє успішні події цього правила й сканера в межах 3 свічок та 1 ATR.</p>
    <p>Дослідницькі ваги {report.calibration.model} · поріг {report.threshold} · навчальна вибірка {report.calibration.n}. Невизначеність показано інтервалом Вілсона.</p>
    <p>Ранні сетапи з повним горизонтом {report.early.readyCount} · пробили рівень {report.early.brokeInHorizon} · середнє випередження {report.early.meanLeadMinutes?.toFixed(1) ?? 'N/A'} хв</p>
    <p>Успішні пробої базового правила без попереднього READY на окремому тесті {report.early.missedTestEvents ?? 'N/A'}/{report.early.referenceTestEvents ?? 'N/A'}</p>
    <table className="research-table"><thead><tr>
      <th>Період / група</th><th>n</th><th>Precision · 95%</th><th>Recall</th><th>Базове правило</th><th>Неоднозначні</th>
    </tr></thead><tbody>{partitions.map(([label, row]) => <tr key={label}>
      <th scope="row">{label}</th><td>{row.signals}</td>
      <td>{percent(row.precision)} · {row.interval95?.map(percent).join('–') ?? 'N/A'}</td>
      <td>{percent(row.recall)} ({row.recallMatched}/{row.baselineWins})</td>
      <td>{percent(row.baselinePrecision)} · n={row.baselineSignals}</td><td>{row.ambiguous}</td>
    </tr>)}</tbody></table>
  </details>
}
