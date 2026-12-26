/** Session-scoped, allow-listed status. Never store messages, errors or arguments. */
import { createHash } from 'node:crypto';
function reference(id) {
    return createHash('sha256').update(id).digest('hex').slice(0, 12);
}
function count(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
export class TurnStatus {
    tools;
    catalogWindow;
    start = performance.now();
    elapsed;
    thread;
    turn;
    latestCall;
    state = 'starting';
    compactions = new Set();
    effective = null;
    used = null;
    calls = 0;
    replies = 0;
    failures = 0;
    verified = false;
    pending = false;
    constructor(tools, catalogWindow) {
        this.tools = tools;
        this.catalogWindow = catalogWindow;
    }
    bind(thread, turn, verified, tools = this.tools, catalogWindow = this.catalogWindow) {
        this.tools = tools;
        this.catalogWindow = catalogWindow;
        this.thread = reference(thread);
        this.turn = reference(turn);
        this.verified = verified;
        this.state = 'model';
    }
    call(id) {
        this.latestCall = reference(id);
        this.calls++;
        this.pending = true;
        this.state = 'tool';
    }
    reply(success) {
        this.replies++;
        this.pending = false;
        if (!success)
            this.failures++;
        this.state = 'model';
    }
    compact(id) {
        if (typeof id === 'string' && id)
            this.compactions.add(id);
    }
    usage(window, total) {
        this.effective = count(window);
        this.used = count(total);
    }
    end(state) {
        if (this.elapsed !== undefined)
            return;
        this.elapsed = Math.round(performance.now() - this.start);
        this.state = state;
    }
    snapshot() {
        return {
            threadRef: this.thread, turnRef: this.turn, callRef: this.latestCall,
            state: this.state, elapsedMs: this.elapsed ?? Math.round(performance.now() - this.start),
            tools: this.tools, calls: this.calls, repliesToAdapter: this.replies, failedTools: this.failures,
            pending: this.pending, recoveredReceiptVerified: this.verified, compactions: this.compactions.size,
            catalogWindow: count(this.catalogWindow), effectiveWindow: this.effective, lastCallTokens: this.used,
        };
    }
}
