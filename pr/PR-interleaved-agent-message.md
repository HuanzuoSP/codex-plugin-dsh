# fix(adapter): keep dynamic tool calls alive across streamed agent messages

Base `main` at `cda4cd0` · Head `fix/interleaved-agent-message`

## Problem

A dynamic tool request can arrive while the adapter still has a streamed agent message open. The adapter throws `App Server requested a dynamic tool with an open agent message` and closes the turn. In the reported incident, a successful document render was followed by this error. The next request arrived before the adapter had closed its message block. The original RPC trace was unavailable, so the identity of that request and the cause of the interleaving remain unknown.

## Change

- End open DSH output blocks before yielding the tool call. Waiting for message completion could stall a background cell that needs the tool result.
- Retain each Codex item's full text and the offset already emitted. Open a fresh DSH block on the next delta or completion suffix. A matching completion with no suffix emits no duplicate block.
- Validate the completed text against the entire streamed prefix across tool steps. Keep duplicate call checks, receipt correlation and turn-end checks in place.
- Update the tracked `lib/adapter.js` from the candidate build.

## Regression coverage

The two new multi-step cases failed on the original adapter with the reported error. They exercise commentary and final text across two tool requests using the DSH BlockAssembler. Two further cases cover delta-first messages, identical completion and a conflicting completion that must still fail.

## Verification

- [x] `pnpm run typecheck` equivalent via local `tsc --noEmit`
- [x] `node scripts/build.mjs --candidate`
- [x] `pnpm exec vitest run --exclude 'tests/stress.spec.mjs' --exclude 'docs/research/goal/*.test.mjs'` — 127 passed, 28 skipped
- [x] `node --test tests/stress.spec.mjs docs/research/goal/*.test.mjs` — 18 passed
- [x] `git diff --check`
- [ ] Live App Server and Windows desktop reproduction

The default Vitest discovery also picks up three Node test files and reports empty suites. The commands above run each file with its own runner.

## Review focus and limits

An interrupted agent message now appears as separate DSH segments on either side of the tool call. Please check the desktop rendering of a split final answer and a commentary block. This change covers an active connection only. It does not restore cells after a process restart or prevent reuse of numeric cell IDs. No changes to DSH core, the Codex runtime or the installed desktop plugin are required to review this patch.
