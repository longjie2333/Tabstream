import { randomUUID } from 'node:crypto'

// An empty parent is the root. Siblings follow their order in the saved array.
export function restoreBookmarks(items = []) {
  return items.map((item) => ({ ...item, id: item.id || randomUUID(), parent: item.parent || '' }))
}

function invalid(message) {
  throw Object.assign(new Error(message), { status: 400 })
}

function checkParent(items, parent, id) {
  const folders = new Map(items.filter((item) => !item.url).map((folder) => [folder.id, folder]))
  while (parent !== '') {
    if (parent === id) invalid('不能移入自身或下级文件夹')
    const folder = folders.get(parent)
    if (!folder) invalid('文件夹已不存在')
    parent = folder.parent
  }
}

export function changeBookmarks(items, m, tab) {
  if (m.type === 'addBookmark' || m.type === 'addFolder') {
    const parent = m.parent ?? ''
    checkParent(items, parent)
    const item = { id: randomUUID(), parent, time: Date.now(), url: '', title: '' }
    if (m.type === 'addBookmark') {
      if (!tab || tab.url !== m.url || !/^https?:\/\//i.test(tab.url)) invalid('页面已变化')
      if (items.some((entry) => entry.url === tab.url)) return items
      item.url = tab.url
      item.title = tab.title.trim().slice(0, 500)
    } else {
      item.title = m.title?.trim().slice(0, 500)
      if (!item.title) invalid('请输入文件夹名称')
    }
    return [item, ...items]
  }

  const current = items.find(
    (item) => item.id === m.id || (!m.id && m.type === 'deleteBookmark' && item.url && item.url === m.url),
  )
  if (!current) return items
  if (m.type === 'deleteBookmark') {
    const removed = new Set([current.id])
    if (!current.url) {
      const children = Map.groupBy(items, (item) => item.parent)
      for (const id of removed) {
        for (const child of children.get(id) || []) removed.add(child.id)
      }
      if (removed.size > 1 && !m.recursive) invalid('请确认删除文件夹及其中的收藏')
    }
    return items.filter((item) => !removed.has(item.id))
  }

  const parent = m.parent ?? current.parent
  checkParent(items, parent, current.id)
  const updated = { ...current, parent }
  if (m.type === 'editBookmark') {
    updated.title = m.title?.trim().slice(0, 500)
    if (!updated.title) invalid('请输入名称')
    if (current.url) {
      const url = URL.parse(m.url)
      if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password)
        invalid('请输入有效的 HTTP 或 HTTPS 网址')
      if (items.some((item) => item.id !== current.id && item.url === url.href)) invalid('此网址已收藏')
      updated.url = url.href
    }
    if (parent === current.parent) return items.map((item) => (item === current ? updated : item))
  }
  const next = items.filter((item) => item !== current)
  let index = next.length
  if (m.relativeTo) {
    index = next.findIndex((item) => item.id === m.relativeTo && item.parent === parent)
    if (index < 0) invalid('收藏位置已变化')
    if (m.after) index++
  }
  next.splice(index, 0, updated)
  return next
}
