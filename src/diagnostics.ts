/** Session-scoped, allow-listed status. Never store messages, errors or arguments. */
import { createHash } from 'node:crypto'

type State = 'starting' | 'model' | 'tool' | 'completed' | 'failed' | 'session-ended'
  | 'disposed' | 'cancelled' | 'timeout' | 'connection-lost' | 'verification-required'

function reference(id: string): string {
  return createHash('sha256').update(id).digest('hex').slice(0, 12)
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

export class TurnStatus {
  private readonly start = performance.now()
  private elapsed?: number
  private thread?: string
  private turn?: string
  private latestCall?: string
  private state: State = 'starting'
  private readonly compactions = new Set<string>()
  private effective: number | null = null
  private used: number | null = null
  private calls = 0
  private replies = 0
  private failures = 0
  private verified = false
  private pending = false

  constructor(private tools: number, private catalogWindow?: number) {}

  bind(thread: string, turn: string, verified: boolean, tools = this.tools, catalogWindow = this.catalogWindow): void {
    this.tools = tools
    this.catalogWindow = catalogWindow
    this.thread = reference(thread)
    this.turn = reference(turn)
    this.verified = verified
    this.state = 'model'
  }

  call(id: string): void {
    this.latestCall = reference(id)
    this.calls++
    this.pending = true
    this.state = 'tool'
  }

  reply(success: boolean): void {
    this.replies++
    this.pending = false
    if (!success) this.failures++
    this.state = 'model'
  }

  compact(id: unknown): void {
    if (typeof id === 'string' && id) this.compactions.add(id)
  }

  usage(window: unknown, total: unknown): void {
    this.effective = count(window)
    this.used = count(total)
  }

  end(state: Exclude<State, 'starting' | 'model' | 'tool'>): void {
    if (this.elapsed !== undefined) return
    this.elapsed = Math.round(performance.now() - this.start)
    this.state = state
  }

  snapshot() {
    return {
      threadRef: this.thread, turnRef: this.turn, callRef: this.latestCall,
      state: this.state, elapsedMs: this.elapsed ?? Math.round(performance.now() - this.start),
      tools: this.tools, calls: this.calls, repliesToAdapter: this.replies, failedTools: this.failures,
      pending: this.pending, recoveredReceiptVerified: this.verified, compactions: this.compactions.size,
      catalogWindow: count(this.catalogWindow), effectiveWindow: this.effective, lastCallTokens: this.used,
    }
  }
}
