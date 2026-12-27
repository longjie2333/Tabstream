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
  times = []
  constructor(emit, fail) {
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
        'mjpeg',
        '-framerate',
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
        '-crf',
        '24',
        '-maxrate',
        '2600k',
        '-bufsize',
        '1000k',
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
    const failed = () => {
      if (!this.closed) {
        this.close()
        fail()
      }
    }
    proc.once('exit', failed)
    proc.once('error', failed)
    proc.stdin.on('error', failed)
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
        emit(
          config ? this.times[0] : this.times.shift(),
          tag.subarray(16),
          config ? 1 : tag[11] === 0x17 ? 2 : 3,
        )
      }
    })
  }
  write(data, time) {
    if (this.times.length >= 3 || this.proc.stdin.writableNeedDrain) return false
    this.times.push(time)
    this.proc.stdin.write(data)
    return true
  }
  close() {
    this.closed = true
    this.proc.stdin.destroy()
    this.proc.kill('SIGKILL')
  }
}

// A forwarding proxy can drain the TCP buffer long before the browser receives a frame.
export function congested(peer) {
  return peer.bufferedAmount > 192 * 1024 || peer.pendingBytes >= 96 * 1024 || peer.inFlight.length >= 6
}

export class Media {
  generation = 0
  quality = 75
  width = 1280
  height = 720
  zoom = 1
  mode = 'jpeg'
  scale = 1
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
    this.scale = 1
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
    clearTimeout(this.encoderTimeout)
    this.previous = null
    this.last = 0
    this.nextFrame = 0
    const start = async () => {
      if (old) await old.send('Page.stopScreencast').catch(() => {})
      const tab = this.browser.active
      if (generation !== this.generation || !tab) return
      this.browser.publish()
      await tab.send('Emulation.setDeviceMetricsOverride', {
        mobile: false,
        deviceScaleFactor: this.zoom,
        width: Math.round(this.width / this.zoom),
        height: Math.round(this.height / this.zoom),
      })
      if (generation !== this.generation || !this.browser.clients.size) return
      this.tab = tab
      if (!tab.url && !tab.loading) return
      const quality = Math.max(32, Math.round(this.quality * this.scale))
      await tab.send('Page.startScreencast', {
        format: 'jpeg',
        quality,
        maxWidth: Math.round(this.width * this.scale),
        maxHeight: Math.round(this.height * this.scale),
        everyNthFrame: 1,
      })
      if (generation === this.generation && !this.last) this.still(generation, 200)
    }
    this.chain = this.chain.then(start).catch(() => {})
    return this.chain
  }
  frame(tab, { sessionId, data, metadata }) {
    tab.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
    if (tab !== this.tab) return
    const now = Date.now()
    if (data === this.previous) return
    // Track the 30 Hz deadline across small CDP scheduling variations.
    if (now >= this.nextFrame - 4) {
      this.nextFrame = Math.max(now - 8, this.nextFrame) + 1000 / 30
      this.previous = data
      this.last = now
      this.encode(Buffer.from(data, 'base64'), metadata.timestamp ? metadata.timestamp * 1000 : now)
    }
    this.still(this.generation, 420)
  }
  still(generation, delay) {
    clearTimeout(this.idle)
    this.idle = setTimeout(async () => {
      const time = Date.now()
      const image = await this.tab
        ?.send('Page.captureScreenshot', { format: 'jpeg', quality: 94, fromSurface: true })
        .catch(() => null)
      if (image && generation === this.generation && this.last < time) {
        if (this.scale < 1 && this.mode === 'h264') {
          this.scale = 1
          this.restart()
        } else this.encode(Buffer.from(image.data, 'base64'), time)
      }
    }, delay)
  }
  encode(data, time) {
    const generation = this.generation
    const peers = [...this.browser.clients]
    if (!peers.length) return
    const now = Date.now()
    const congestion = peers.every(congested)
    if (congestion) {
      this.clearSince = now
      if (this.scale > 0.55 && now - (this.adjusted || 0) > 700) {
        this.adjusted = now
        this.scale = Math.max(0.55, this.scale - 0.2)
        this.restart()
      } else this.still(generation, 250)
      return
    }
    if (this.scale < 1 && now - this.clearSince > 4000) {
      this.clearSince = now
      this.scale = Math.min(1, this.scale + 0.1)
      this.restart()
      return
    }
    const emit = (stamp, payload, flags) => {
      if (generation !== this.generation) return
      clearTimeout(this.encoderTimeout)
      const bytes = packet(generation, stamp, payload, flags)
      for (const c of this.browser.clients) {
        if (flags !== 1 && peers.length > 1 && congested(c)) {
          c.needsKey = true
          continue
        }
        if (flags === 3 && c.needsKey) continue
        if (flags !== 3) c.needsKey = false
        if (c.config?.ackFrames) {
          c.inFlight.push(bytes.length)
          c.pendingBytes += bytes.length
        }
        c.send(bytes)
      }
    }
    if (this.mode === 'jpeg') return emit(time, data, 0)
    const fail = () => {
      if (generation !== this.generation) return
      this.mode = 'jpeg'
      this.browser.broadcast({ type: 'toast', text: '编码器不可用，已切换至 JPEG' })
      this.restart()
    }
    if (!this.encoder) {
      this.encoder = new Encoder(emit, fail)
      this.encoderTimeout = setTimeout(fail, 2400)
    }
    this.encoder.write(data, time)
    // The MJPEG demuxer needs the next start marker to flush the previous image.
    clearTimeout(this.flush)
    this.flush = setTimeout(() => {
      if (generation === this.generation) this.encoder?.write(data, time)
    }, 65)
  }
}
