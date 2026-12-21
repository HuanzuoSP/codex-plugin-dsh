// Pure projection of a single isolated G05 snapshot. Never mutates a session.
export function diagnose(row) {
  const trace = row?.trace
  const unknown = { link: 'unknown', reason: 'unknown' }
  if (!Array.isArray(trace) || !row.matchedCall || row.receiptOK !== 1) return unknown
  const count = type => trace.filter(e => e === type).length
  const wake = count('goal/wake')
  if (count('goal/wait') !== 1 || wake > 1 || row.matched !== Boolean(wake) ||
      (wake && trace.indexOf('goal/wait') > trace.indexOf('goal/wake'))) return unknown
  const link = ['call','turn'].includes(row.linked) ? row.linked : 'unknown'
  const result = reason => ({ link, reason })
  if (row.orphan && row.catalogError) return unknown
  if (row.catalogError) return result('catalog-changed')
  if (row.orphan) return result('receipt-unverified')
  // Missing events alone do not establish a missing record.
  if (row.blockCode === 'missing-job') return result('missing-job')
  if (!wake && row.after?.phase === 'active' && row.after.activation === 'disarmed') return result('explicit-resume')
  if (!wake && row.after?.activation === 'armed' && row.after.phase === 'active' &&
      row.jobStatus === 'running') return result('waiting-job')
  if (wake && trace.at(-1) === 'turn/end:completed') return result('round-finished')
  return result('unknown')
}
