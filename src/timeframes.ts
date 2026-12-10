export const defaultTimeframes = ['1m', '5m', '15m', '1H', '4H', '1D', '1W']

export function decodeTimeframes(value: unknown): string[] {
  if (!Array.isArray(value)) return defaultTimeframes
  const selected = defaultTimeframes.filter((frame) => value.includes(frame))
  return selected.length ? selected : defaultTimeframes
}
