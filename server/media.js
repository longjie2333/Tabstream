import { spawn } from 'node:child_process'

// 1 byte codec/flags, 4 byte stream generation, 8 byte capture time (ms).
export function packet(generation, time, data, flags) {
  const header = Buffer.alloc(13)
  header.writeUInt8(flags)
  header.writeUInt32BE(generation, 1)
  header.writeDoubleBE(time, 5)
  return Buffer.concat([header, data])
}

// FLV supplies access-unit boundaries even when stdout splits or combines frames.
// Forward the AVC configuration record and length-prefixed samples to WebCodecs.
export class Encoder {
  buffer = Buffer.alloc(0)
  first = true
  constructor(emit, fail, quality = 76) {
    const proc = (this.proc = spawn(
      'ffmpeg',
      [
        '-loglevel',
        'error',
        '-probesize',
        '32',
        '-analyzeduration',
        '0',
        '-threads',
        '1',
        '-f',
        'mpjpeg',
        '-r',
        '30',
        '-i',
        'pipe:0',
        '-an',
        '-vf',
        'pad=ceil(iw/2)*2:ceil(ih/2)*2,format=yuv420p',
        '-c:v',
        'libx264',
        '-threads',
        '2',
        '-preset',
        'ultrafast',
        '-tune',
        'zerolatency',
        '-profile:v',
        'baseline',
        '-level',
        '3.1',
        // Use the same quantizer for key and predicted frames, even during fast scrolls.
        '-qp',
        String(14 + Math.round((95 - quality) / 5)),
        '-x264-params',
        'ipratio=1.0',
        '-g',
        '45',
        '-flush_packets',
        '1',
        '-f',
        'flv',
        'pipe:1',
      ],
      { stdio: ['pipe', 'pipe', 'ignore'] },
    ))
    this.failed = () => {
      if (!this.closed) {
        this.close()
        fail()
      }
    }
    proc.once('exit', this.failed)
    proc.once('error', this.failed)
    proc.stdin.on('error', this.failed)
    proc.stdout.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk])
      if (this.first) {
        if (this.buffer.length < 13) return
        this.buffer = this.buffer.subarray(13)
        this.first = false
      }
      while (this.buffer.length >= 15) {
        const length = this.buffer.readUIntBE(1, 3)
        if (this.buffer.length < length + 15) break
        const tag = this.buffer.subarray(0, 11 + length)
        this.buffer = this.buffer.subarray(15 + length)
        if (tag[0] !== 9 || tag[12] === 2) continue
        const config = tag[12] === 0
        if (!config) clearTimeout(this.timeout)
        emit(this.time, tag.subarray(16), config ? 1 : tag[11] === 0x17 ? 2 : 3)
      }
    })
  }
  write(data, time) {
    // Content-Length lets FFmpeg finish a single image without waiting for another JPEG.
    this.time = time
    this.timeout = setTimeout(this.failed, 2400)
    const header = '--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ' + data.length + '\r\n\r\n'
    this.proc.stdin.write(Buffer.concat([Buffer.from(header), data, Buffer.from('\r\n')]))
  }
  close() {
    this.closed = true
    clearTimeout(this.timeout)
    this.proc.stdin.destroy()
    this.proc.kill('SIGKILL')
  }
}

// A forwarding proxy can drain the TCP buffer long before the browser receives a frame.
export function congested(peer) {
  return peer.bufferedAmount > 192 * 1024 || peer.pendingBytes >= 96 * 1024 || peer.inFlight.length >= 6
}

const frameInterval = 1000 / 30

function sendPacket(peer, bytes) {
  if (peer.config?.ackFrames) {
    peer.inFlight.push(bytes.length)
    peer.pendingBytes += bytes.length
  }
  peer.send(bytes)
}

export class Media {
  generation = 0
  quality = 75
  width = 1280
  height = 720
  zoom = 1
  mode = 'jpeg'
  chain = Promise.resolve()
  constructor(browser) {
    this.browser = browser
  }
  configure(m) {
    const clamp = (v, min, max) => Math.max(min, Math.min(max, Math.round(Number(v) || min)))
    const width = clamp(m.width, 200, 4096),
      height = clamp(m.height, 140, 4096)
    const scale = Math.min(1, 1280 / width, 1280 / height)
    this.width = Math.round((width * scale) / 2) * 2
    this.height = Math.round((height * scale) / 2) * 2
    this.quality = clamp(m.quality, 35, 95)
    this.zoom = clamp(m.zoom, 50, 200) / 100
    this.mode = m.h264 && m.mode !== 'jpeg' ? 'h264' : 'jpeg'
    return this.restart()
  }
  restart() {
    const generation = ++this.generation
    const old = this.tab
    this.tab = null
    this.encoder?.close()
    this.encoder = null
    clearTimeout(this.idle)
    clearTimeout(this.h264Timer)
    this.h264Timer = null
    this.pendingH264 = null
    this.encoding = false
    for (const peer of this.browser.clients) {
      clearTimeout(peer.jpegTimer)
      peer.jpegTimer = null
      peer.jpeg = null
      peer.nextJpeg = 0
    }
    this.previous = null
    this.nextFrame = 0
    const start = async () => {
      if (old) await old.send('Page.stopScreencast').catch(() => {})
      const tab = this.browser.active
      if (generation !== this.generation || !tab) return
      // 不使用 Emulation.setDeviceMetricsOverride：真实窗口由 Browser.setWindowBounds 调整，
      // 缩放走 Chrome 自己的 page zoom（扩展 chrome.tabs.setZoom），DPR 固定为 1。
      await this.browser.prepareViewport?.(tab, this.width, this.height, this.zoom)
      if (generation !== this.generation || !this.browser.clients.size) return
      this.tab = tab
      const view = tab.media
      if (view) {
        // 画面是内容区的物理像素：CSS 视口 × 缩放系数。
        this.width = Math.max(2, Math.round((view.innerWidth * view.zoom) / 2) * 2)
        this.height = Math.max(2, Math.round((view.innerHeight * view.zoom) / 2) * 2)
        this.browser.publish()
      }
      if (!tab.url && !tab.loading) return
      await tab.send('Page.startScreencast', {
        format: 'jpeg',
        quality: this.quality,
        maxWidth: this.width,
        maxHeight: this.height,
        everyNthFrame: 1,
      })
      if (generation === this.generation && !this.previous) {
        this.idle = setTimeout(() => this.captureFirstFrame(generation), 200)
      }
    }
    this.chain = this.chain.then(start).catch(() => {})
    return this.chain
  }
  frame(tab, { sessionId, data, metadata }) {
    tab.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
    if (tab !== this.tab || data === this.previous) return
    clearTimeout(this.idle)
    this.queueFrame(data, metadata.timestamp ? metadata.timestamp * 1000 : Date.now())
  }
  async captureFirstFrame(generation) {
    const time = Date.now()
    const image = await this.tab
      ?.send('Page.captureScreenshot', { format: 'jpeg', quality: this.quality, fromSurface: true })
      .catch(() => null)
    if (image && generation === this.generation && !this.previous) this.queueFrame(image.data, time)
  }
  queueFrame(data, time) {
    this.previous = data
    const frame = { data, time }
    if (this.mode === 'h264') {
      // Drop superseded captures before encoding, while they have no frame dependencies.
      this.pendingH264 = frame
      this.flushH264()
      return
    }
    // JPEGs are independent. Share one lazy packet and replace unsent frames per viewer.
    for (const peer of this.browser.clients) {
      peer.jpeg = frame
      this.flushJpeg(peer)
    }
  }
  received(peer) {
    peer.pendingBytes -= peer.inFlight.shift() || 0
    if (this.mode === 'h264') this.flushH264()
    else this.flushJpeg(peer)
  }
  flushJpeg(peer) {
    const frame = peer.jpeg
    if (!frame || peer.jpegTimer) return
    const now = Date.now()
    const blocked = congested(peer)
    if (blocked && peer.inFlight.length) return // The next receipt will resume delivery.
    const next = peer.nextJpeg ?? 0
    const delay = blocked ? frameInterval : next - now
    if (delay > 4) {
      // Also drain the last change when the page stops producing frames.
      peer.jpegTimer = setTimeout(() => {
        peer.jpegTimer = null
        if (this.browser.clients.has(peer)) this.flushJpeg(peer)
      }, delay)
      return
    }
    peer.nextJpeg = Math.max(now - 8, next) + frameInterval
    peer.jpeg = null
    frame.bytes ??= packet(this.generation, frame.time, Buffer.from(frame.data, 'base64'), 0)
    sendPacket(peer, frame.bytes)
  }
  flushH264() {
    const frame = this.pendingH264
    if (!frame || this.h264Timer || this.encoding) return
    const peers = [...this.browser.clients]
    if (!peers.length) return
    const now = Date.now()
    const blocked = peers.every(congested)
    if (blocked && peers.every((peer) => peer.inFlight.length)) return
    const delay = blocked ? frameInterval : this.nextFrame - now
    if (delay > 4) {
      this.h264Timer = setTimeout(() => {
        this.h264Timer = null
        this.flushH264()
      }, delay)
      return
    }
    this.nextFrame = Math.max(now - 8, this.nextFrame) + frameInterval
    this.pendingH264 = null
    this.encoding = true
    if (!this.encoder) this.startEncoder()
    this.encoder.write(Buffer.from(frame.data, 'base64'), frame.time)
  }
  startEncoder() {
    const generation = this.generation
    const emit = (stamp, payload, flags) => {
      if (generation !== this.generation) return
      const bytes = packet(generation, stamp, payload, flags)
      for (const c of this.browser.clients) {
        if (flags !== 1 && this.browser.clients.size > 1 && congested(c)) {
          c.needsKey = true
          continue
        }
        if (flags === 3 && c.needsKey) continue
        if (flags !== 3) c.needsKey = false
        sendPacket(c, bytes)
      }
      if (flags !== 1) {
        this.encoding = false
        this.flushH264()
      }
    }
    const fail = () => {
      if (generation !== this.generation) return
      this.mode = 'jpeg'
      this.browser.broadcast({ type: 'toast', text: '编码器不可用，已切换至 JPEG' })
      this.restart()
    }
    this.encoder = new Encoder(emit, fail, this.quality)
  }
}
