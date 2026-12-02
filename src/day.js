/**
 * 采集文件名里的日期，必须与写文件时用同一个时区。
 *
 * 采集器按**本地日期**命名 metrics-YYYY-MM-DD.jsonl；
 * 早先用 toISOString() 取日期去挑文件，那是 UTC 日期，
 * 东八区下会比本地早 8 小时，跨日时会漏掉或多算一个文件。
 * 这里统一成同一套函数，本地和远程主机都用它。
 */

/** Date → 本地日期字符串 YYYY-MM-DD。 */
export function localDay(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** 毫秒时间戳 → 本地日期字符串。 */
export function localDayOf(ms) {
  return localDay(new Date(ms))
}
