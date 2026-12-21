/** Codex token accounting and credential-free account usage presentation. */
import type { TokenUsage } from '@deepseek-ai/dsh-llm';
/** Convert the last model call only. Codex includes cache reads and writes in input. */
export declare function usageFrom(value: unknown): TokenUsage;
/** Convert the API response to a compact command result without exposing account identifiers. */
export declare function formatAccountUsage(value: unknown): string;
