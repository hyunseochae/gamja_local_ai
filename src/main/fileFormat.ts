/** 도구 결과에 쓰는 크기·날짜 표기 */

export const DAY_MS = 24 * 60 * 60 * 1000

const pad = (value: number): string => String(value).padStart(2, '0')

export const startOfDay = (date: Date): Date => new Date(date.getFullYear(), date.getMonth(), date.getDate())

export const formatDate = (date: Date): string => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`

export const formatDateTime = (date: Date): string => `${formatDate(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}`

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)}${units[unit]}`
}

/** 오늘·어제는 시각까지, 그보다 오래된 것은 날짜만 */
export function formatWhen(when: Date, now: Date): string {
  const today = startOfDay(now).getTime()
  const time = `${pad(when.getHours())}:${pad(when.getMinutes())}`
  if (when.getTime() >= today) return `오늘 ${time}`
  if (when.getTime() >= today - DAY_MS) return `어제 ${time}`
  return formatDate(when)
}
