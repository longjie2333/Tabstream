// 页面内查找：在隔离世界执行，只通过 CSS Custom Highlight 显示匹配，不向主世界注入任何全局变量。
export function findText(query, step) {
  const selection = getSelection()
  selection.removeAllRanges()
  CSS.highlights.delete('ts-all')
  CSS.highlights.delete('ts-current')
  if (!query) {
    window.tsQuery = ''
    return { count: 0, index: 0 }
  }
  const ranges = []
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  const needle = query.toLowerCase()
  let node
  while ((node = walker.nextNode())) {
    const value = node.data.toLowerCase()
    if (!value.includes(needle) || !node.parentElement.checkVisibility({ visibilityProperty: true })) continue
    let start = 0
    while ((start = value.indexOf(needle, start)) >= 0) {
      const range = document.createRange()
      range.setStart(node, start)
      range.setEnd(node, start + query.length)
      if (range.getClientRects().length) ranges.push(range)
      start += query.length
    }
  }
  const count = ranges.length
  if (!count) return { count, index: 0 }
  if (!document.querySelector('#ts-find')) {
    const style = document.createElement('style')
    style.id = 'ts-find'
    style.textContent =
      '::highlight(ts-all){background:#ffe464;color:#111} ::highlight(ts-current){background:#ff9544;color:black}'
    document.head.append(style)
  }
  const current = window.tsQuery === query ? (window.tsIndex + step + count) % count : 0
  window.tsQuery = query
  window.tsIndex = current
  CSS.highlights.set('ts-all', new Highlight(...ranges.slice(0, 10000)))
  CSS.highlights.set('ts-current', new Highlight(ranges[current]))
  const rect = ranges[current].getBoundingClientRect()
  if (rect.y < 0 || rect.bottom > innerHeight)
    ranges[current].startContainer.parentElement.scrollIntoView({ block: 'center' })
  return { count, index: current + 1 }
}
