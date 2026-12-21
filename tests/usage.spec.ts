import { expect, it } from 'vitest'
import { formatAccountUsage, usageFrom } from '../src/usage.ts'

const last = {
  inputTokens: 100, cachedInputTokens: 40, outputTokens: 10, reasoningOutputTokens: 5,
}

it('splits the Codex parses_cache_write_token_usage fixture into disjoint DSH counters', () => {
  expect(usageFrom({ total: { totalTokens: 900 }, last: {
    ...last, cacheWriteInputTokens: 60, totalTokens: 110,
  } })).toEqual({
    inputTokens: 0, cacheReadTokens: 40, cacheWriteTokens: 60,
    outputTokens: 10, reasoningTokens: 5, totalTokens: 110,
  })
})

it('derives a legacy total without assuming a reported cache write', () => {
  expect(usageFrom({ last })).toEqual({
    inputTokens: 60, cacheReadTokens: 40, outputTokens: 10, reasoningTokens: 5, totalTokens: 110,
  })
})

it('omits inconsistent or unsafe totals', () => {
  expect(usageFrom({ last: { ...last, totalTokens: 115 } })).not.toHaveProperty('totalTokens')
  expect(usageFrom({ last: { ...last, inputTokens: Number.MAX_SAFE_INTEGER } })).not.toHaveProperty('totalTokens')
})

it.each([-1, 0.5, '10', null])('rejects malformed write counts %s', cacheWriteInputTokens => {
  expect(() => usageFrom({ last: { ...last, cacheWriteInputTokens } })).toThrow(/cacheWriteInputTokens/)
})

it('keeps aggregate input when cache details exceed the prompt', () => {
  expect(usageFrom({ last: { ...last, cacheWriteInputTokens: 61 } })).toEqual({
    inputTokens: 100, outputTokens: 10, reasoningTokens: 5,
  })
})

it('uses actual window lengths and explicit permission without leaking account fields', () => {
  expect(formatAccountUsage({
    accountId: 'private', ordinaryUsageAllowed: false,
    rateLimits: { primary: { usedPercent: 10, windowDurationMins: 60 },
      secondary: { usedPercent: 20, windowDurationMins: 120 } },
  })).toBe([
    'Codex usage', '- Included usage: not allowed', '- 1-hour limit: 90% left',
    '- 2-hour limit: 80% left', '- Credits: unavailable',
  ].join('\n'))
})

it('does not infer permission or duration from remaining percentages', () => {
  const result = formatAccountUsage({ ordinaryUsageAllowed: null, rateLimits: {
    primary: { usedPercent: 0, windowDurationMins: null }, secondary: { usedPercent: 100, windowDurationMins: 10080 },
  } })
  expect(result).toContain('Primary limit: 100% left')
  expect(result).toContain('Weekly limit: 0% left')
  expect(result).not.toContain('Included usage')
})
