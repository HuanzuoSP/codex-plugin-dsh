// Isolated model of the installed goal-round-driver predicates.
// One active goal, one matching wait, Codex provider, no human input.
import assert from 'node:assert/strict'
import test from 'node:test'

function replay(mode) {
  let waiting = true
  let registered = true
  let spent = false
  let permit
  let inbox = 0
  const decisions = []

  function result(turn, step) {
    if (waiting && registered && !spent) permit = [turn, step + 1]
  }

  function propose(turn, step) {
    if (inbox || !waiting) {
      inbox = 0
      decisions.push('enter')
    } else if (permit?.[0] === turn && permit[1] === step) {
      permit = undefined
      spent = true
      decisions.push('enter')
    } else {
      decisions.push('reject')
    }
  }

  result(164, 18)
  propose(164, 19)
  // 17220–17224: first relay opens a turn and is consumed at step 1.
  registered = false
  spent = false
  permit = undefined
  inbox++ // 17226: second relay
  if (mode === 'earlyWake') waiting = false // hypothetical wake at 17230
  result(165, 1)
  propose(165, 2)
  result(165, 2)
  if (mode === 'once') permit = [165, 3]
  propose(165, 3)
  if (mode === 'once') {
    result(165, 3)
    propose(165, 4)
  }
  return decisions
}

test('relay is consumed before the next empty step', () => {
  assert.deepEqual(replay('observed'), ['enter', 'enter', 'reject'])
})

test('earlier wake clears the wait before the empty step', () => {
  assert.deepEqual(replay('earlyWake'), ['enter', 'enter', 'enter'])
})

test('a single extra permit leaves the following tool result exposed', () => {
  assert.deepEqual(replay('once'), ['enter', 'enter', 'enter', 'reject'])
})
