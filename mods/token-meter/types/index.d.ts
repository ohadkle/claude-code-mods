export type Totals = { input: number; output: number; cacheWrite: number; cacheRead: number }
export type Point = Totals & { label: string }
export type ModelRow = Totals & { model: string; name: string; fresh: number; percent: number }
export type WindowDay = Totals & { date: string; weekday: number }
export type Report = {
  at: string
  hour: Totals
  today: Totals
  week: Totals
  hourly: Point[]
  daily: Point[]
  window: WindowDay[]
  past_weeks: Totals[]
  today_date: string
  models?: { hour: ModelRow[]; today: ModelRow[]; week: ModelRow[] }
}
export type Limit = { kind: string; percentUsed: number; resetsAt?: string }

declare module 'claude-code' {
  interface PluginState {
    'token-meter': { report: Report | null; limits: Limit[]; error: string | null; weeklyBudget: number | null }
  }
}
