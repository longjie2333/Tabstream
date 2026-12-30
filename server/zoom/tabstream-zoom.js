// 页面缩放通过 Chrome 自己的 page zoom（HostZoomMap / chrome.tabs.setZoom）完成，
// 这样 devicePixelRatio、innerWidth 与真实按 Ctrl +/- 时一致，不用 Emulation 伪造。
globalThis.tabstreamZoom = async (factor) => {
  const tabs = await chrome.tabs.query({})
  for (const tab of tabs) {
    try {
      await chrome.tabs.setZoomSettings(tab.id, { scope: 'per-tab', mode: 'manual' })
    } catch {}
    try {
      await chrome.tabs.setZoom(tab.id, factor)
    } catch {}
  }
  return tabs.length
}
