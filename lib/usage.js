/** Readable, credential-free presentation of the Codex App Server usage response. */
import { object } from "./validation.js";
function record(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value
        : {};
}
function windowOf(value) {
    const raw = record(value);
    if (typeof raw.usedPercent !== 'number' || !Number.isFinite(raw.usedPercent))
        return undefined;
    return {
        usedPercent: raw.usedPercent,
        ...(typeof raw.resetsAt === 'number' && Number.isFinite(raw.resetsAt) ? { resetsAt: raw.resetsAt } : {}),
    };
}
function resetTime(timestamp) {
    if (timestamp === undefined)
        return '';
    const date = new Date(timestamp * 1_000);
    if (!Number.isFinite(date.getTime()))
        return '';
    return ` · resets ${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date)}`;
}
function windowLine(label, value) {
    const limit = windowOf(value);
    if (limit === undefined)
        return `- ${label}: unavailable`;
    const remaining = Math.max(0, Math.min(100, 100 - limit.usedPercent));
    return `- ${label}: ${remaining}% left${resetTime(limit.resetsAt)}`;
}
function planLabel(value) {
    if (typeof value !== 'string' || value.length === 0)
        return undefined;
    return value.replaceAll('_', ' ').replace(/\b\w/g, letter => letter.toUpperCase());
}
function creditBalance(value) {
    const credits = record(value);
    if (credits.unlimited === true)
        return 'unlimited';
    if (typeof credits.balance === 'string' && credits.balance.length > 0)
        return `${credits.balance} credits`;
    if (credits.hasCredits === false)
        return '0 credits';
    return 'unavailable';
}
/** Convert the API response to a compact command result without exposing account identifiers. */
export function formatAccountUsage(value) {
    const response = object(value, 'account rate-limit response');
    const limits = object(response.rateLimits, 'account rate limits');
    const plan = planLabel(limits.planType);
    const lines = [
        `Codex usage${plan === undefined ? '' : ` · ${plan}`}`,
        windowLine('5-hour limit', limits.primary),
        windowLine('Weekly limit', limits.secondary),
        `- Credits: ${creditBalance(limits.credits)}`,
    ];
    const resetCredits = record(response.rateLimitResetCredits);
    if (typeof resetCredits.availableCount === 'number' && Number.isFinite(resetCredits.availableCount)) {
        lines.push(`- Reset credits: ${resetCredits.availableCount}`);
    }
    return lines.join('\n');
}
