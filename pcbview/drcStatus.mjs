// Both the legacy settings response and the unified DRC API feed this view.
// A display limit can hide rows even when every check finished.
export function drcStatus(meta, en = false) {
  const { rows = [], results = [], warnings = [], summary = {}, enabledCount } = meta
  const disabled = enabledCount === 0 ||
    (meta.selection?.mode === 'settings' && meta.selection.enabled?.length === 0)
  if (disabled) {
    return {
      state: 'disabled',
      title: en ? 'DRC not run' : 'DRC 未执行',
      empty: en ? 'Enable at least one rule in DRC settings and run again.' : '未启用检查规则，请在 DRC 设置中启用规则后重新检查。',
      details: [],
    }
  }

  const pours = meta.precision?.pours || []
  const partial = results.filter(rule => rule.partial).map(rule => rule.id)
  const problems = [...new Set(warnings.filter(w => typeof w === 'string' && w.trim()))]
  const incomplete = meta.partial || summary.partial || summary.errorsLowerBound ||
    summary.complete === false || partial.length || problems.length || pours.length
  const count = summary.errors ?? (results.length && results.every(r => Number.isFinite(r.count))
    ? results.reduce((sum, rule) => sum + rule.count, 0) : rows.length)
  const truncated = meta.truncated || summary.truncated || count > rows.length
  const details = []
  if (pours.length) {
    details.push(en
      ? 'Precision data could not be decoded. The listed rules could not check all affected copper.'
      : '铺铜精度数据暂时无法解码，以下规则无法完整检查相关铜区。')
    for (const pour of pours) {
      details.push((en ? 'Copper pour ' : '铜区 ') + pour.id +
        ' [' + pour.roles.join(', ') + '] · ' + pour.ruleIds.join(', '))
    }
  }
  if (!pours.length && partial.length) details.push((en ? 'Incomplete rules · ' : '未完成的规则 · ') + partial.join(', '))
  for (const warning of problems) {
    // The structured list above already includes each pour and rule.
    if (!pours.length || !warning.includes('copper.precision_codec_required')) details.push(warning)
  }
  if (truncated) details.push(en ? 'Only part of the report is shown. Narrow the scope to see more.' :
    '明细已截断，请缩小检查范围后查看其余明细。')

  if (incomplete) {
    const reason = pours.length ? (en ? ' · Precision data unavailable' : ' · 铺铜精度数据无法解码') : ''
    return {
      state: 'incomplete',
      title: (en ? 'DRC incomplete · ' + count + ' confirmed' : 'DRC 检查不完整 · 已确认 ' + count + ' 条违例') + reason,
      empty: en ? 'No details to show. This result cannot confirm a pass.' : '暂无可显示的明细，不能据此判定检查通过。',
      details,
    }
  }
  if (truncated) return {
    state: 'truncated',
    title: en ? 'DRC report truncated · ' + rows.length + ' shown' : 'DRC 明细已截断 · 显示 ' + rows.length + ' 条',
    empty: en ? 'No details returned. Narrow the scope and run again.' : '未返回明细，请缩小检查范围后重试。',
    details,
  }
  return {
    state: 'complete',
    title: en ? 'DRC complete · ' + count + ' violation(s)' : 'DRC 完成 · ' + count + ' 条违例',
    empty: en ? 'Check finished. No violations found.' : '检查完成，未发现违例。',
    details,
  }
}
