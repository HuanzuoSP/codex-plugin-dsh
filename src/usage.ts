/** Codex token accounting and credential-free account usage presentation. */

import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { object } from './validation.ts'

/** Convert the last model call only. Codex includes cache reads and writes in input. */
export function usageFrom(value: unknown): TokenUsage {
  const tokenUsage = object(value, 'token usage')
  const last = object(tokenUsage.last, 'last-turn token usage')
  const integer = (field: string): number => {
    const count = last[field]
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
      throw new Error(`codex-plugin-dsh: App Server returned invalid ${field}`)
    }
    return count
  }
  const input = integer('inputTokens')
  const cached = integer('cachedInputTokens')
  const written = last.cacheWriteInputTokens === undefined ? undefined : integer('cacheWriteInputTokens')
  const outputTokens = integer('outputTokens')
  const reasoningTokens = integer('reasoningOutputTokens')
  const uncached = input - cached - (written ?? 0)
  if (uncached < 0) return { inputTokens: input, outputTokens, reasoningTokens }
  const total = input + outputTokens
  const consistent = Number.isSafeInteger(total) && (last.totalTokens === undefined || last.totalTokens === total)
  return {
    inputTokens: uncached,
    outputTokens,
    reasoningTokens,
    cacheReadTokens: cached,
    ...(written === undefined ? {} : { cacheWriteTokens: written }),
    ...(consistent ? { totalTokens: total } : {}),
  }
}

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

function windowLabel(minutes: unknown, fallback: string): string {
  if (typeof minutes !== 'number' || !Number.isSafeInteger(minutes) || minutes <= 0) return fallback
  if (minutes === 10080) return 'Weekly limit'
  if (minutes % 1440 === 0) return `${minutes / 1440}-day limit`
  if (minutes % 60 === 0) return `${minutes / 60}-hour limit`
  return `${minutes}-minute limit`
}

function windowLine(fallback: string, value: unknown): string {
  const label = windowLabel(record(value).windowDurationMins, fallback)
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
    ...(typeof response.ordinaryUsageAllowed === 'boolean'
      ? [`- Included usage: ${response.ordinaryUsageAllowed ? 'allowed' : 'not allowed'}`] : []),
    windowLine('Primary limit', limits.primary),
    windowLine('Secondary limit', limits.secondary),
    `- Credits: ${creditBalance(limits.credits)}`,
  ]
  const resetCredits = record(response.rateLimitResetCredits)
  if (typeof resetCredits.availableCount === 'number' && Number.isFinite(resetCredits.availableCount)) {
    lines.push(`- Reset credits: ${resetCredits.availableCount}`)
  }
  return lines.join('\n')
}
