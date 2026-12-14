/** Readable, credential-free presentation of the Codex App Server usage response. */

import { object } from './validation.ts'

interface RateLimitWindow {
  readonly usedPercent: number
  readonly resetsAt?: number
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function windowOf(value: unknown): RateLimitWindow | undefined {
  const raw = record(value)
  if (typeof raw.usedPercent !== 'number' || !Number.isFinite(raw.usedPercent)) return undefined
  return {
    usedPercent: raw.usedPercent,
    ...(typeof raw.resetsAt === 'number' && Number.isFinite(raw.resetsAt) ? { resetsAt: raw.resetsAt } : {}),
  }
}

function resetTime(timestamp: number | undefined): string {
  if (timestamp === undefined) return ''
  const date = new Date(timestamp * 1_000)
  if (!Number.isFinite(date.getTime())) return ''
  return ` · resets ${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date)}`
}

function windowLine(label: string, value: unknown): string {
  const limit = windowOf(value)
  if (limit === undefined) return `- ${label}: unavailable`
  const remaining = Math.max(0, Math.min(100, 100 - limit.usedPercent))
  return `- ${label}: ${remaining}% left${resetTime(limit.resetsAt)}`
}

function planLabel(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined
  return value.replaceAll('_', ' ').replace(/\b\w/g, letter => letter.toUpperCase())
}

function creditBalance(value: unknown): string {
  const credits = record(value)
  if (credits.unlimited === true) return 'unlimited'
  if (typeof credits.balance === 'string' && credits.balance.length > 0) return `${credits.balance} credits`
  if (credits.hasCredits === false) return '0 credits'
  return 'unavailable'
}

/** Convert the API response to a compact command result without exposing account identifiers. */
export function formatAccountUsage(value: unknown): string {
  const response = object(value, 'account rate-limit response')
  const limits = object(response.rateLimits, 'account rate limits')
  const plan = planLabel(limits.planType)
  const lines = [
    `Codex usage${plan === undefined ? '' : ` · ${plan}`}`,
    windowLine('5-hour limit', limits.primary),
    windowLine('Weekly limit', limits.secondary),
    `- Credits: ${creditBalance(limits.credits)}`,
  ]
  const resetCredits = record(response.rateLimitResetCredits)
  if (typeof resetCredits.availableCount === 'number' && Number.isFinite(resetCredits.availableCount)) {
    lines.push(`- Reset credits: ${resetCredits.availableCount}`)
  }
  return lines.join('\n')
}
