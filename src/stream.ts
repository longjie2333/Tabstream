export type Visit = { url: string; title: string; time: number }
export type BookmarkItem = Visit & { id: string; parent: string }
export type Tab = {
  id: string
  title: string
  url: string
  query?: string
  icon?: string
  loading: boolean
  back: boolean
  forward: boolean
  error?: string
}
export type Prompt = { kind: string; origin: string; id: string; message: string; initial?: string }
export type State = {
  active: string
  tabs: Tab[]
  width: number
  height: number
  zoom: number
  generation: number
  mode: string
  agent: boolean
  webAuthn: boolean
  dialog?: Prompt
  downloads: { name: string; guid: string; state: string; receivedBytes: number; totalBytes: number }[]
}
export type Send = (type: string, data?: Record<string, unknown>) => void
export type Prefs = { mode: string; zoom: number; quality: number; predict: boolean; passkeys: boolean }
export const initial: State = {
  active: '',
  tabs: [],
  width: 1280,
  height: 720,
  zoom: 1,
  generation: 0,
  mode: 'jpeg',
  agent: false,
  webAuthn: false,
  downloads: [],
}
export class Receiver {
  decoder?: VideoDecoder
  generation = 0
  frames = 0
  bytes = 0
  offset = 0
  rtt = 0
  age = 0
  last = performance.now()
  queued?: ArrayBuffer
  busy = false
  constructor(
    public canvas: HTMLCanvasElement,
    public fallback: () => void,
  ) {}
  reset(generation: number) {
    this.generation = generation
    this.queued = undefined
    if (this.decoder?.state === 'configured') this.decoder.close()
    this.decoder = undefined
    this.frames = this.bytes = this.age = 0
    this.last = performance.now()
  }
  report() {
    const now = performance.now(),
      elapsed = now - this.last
    const stats = {
      fps: Math.round((this.frames * 10000) / elapsed) / 10,
      kbps: Math.round((this.bytes * 8) / elapsed),
      age: this.age,
      rtt: this.rtt,
    }
    this.frames = this.bytes = 0
    this.last = now
    return stats
  }
  paint(image: ImageBitmap | VideoFrame, time: number, generation: number) {
    if (generation === this.generation) {
      const canvas = this.canvas
      const w = 'displayWidth' in image ? image.displayWidth : image.width,
        h = 'displayHeight' in image ? image.displayHeight : image.height
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w
        canvas.height = h
      }
      canvas.getContext('2d', { alpha: false })?.drawImage(image, 0, 0)
      canvas.dataset.stream = String(generation)
      canvas.style.transform = ''
      this.frames++
      this.age = Math.max(0, Math.round(Date.now() + this.offset - time))
    }
    image.close()
  }
  async feed(data: ArrayBuffer) {
    const view = new DataView(data),
      flags = view.getUint8(0),
      generation = view.getUint32(1),
      time = view.getFloat64(5)
    if (generation !== this.generation) return
    this.bytes += data.byteLength
    if (flags === 0) {
      this.queued = data
      if (this.busy) return
      this.busy = true
      while (this.queued) {
        const next: ArrayBuffer = this.queued
        this.queued = undefined
        const head = new DataView(next)
        try {
          this.paint(
            await createImageBitmap(new Blob([new Uint8Array(next, 13)], { type: 'image/jpeg' })),
            head.getFloat64(5),
            head.getUint32(1),
          )
        } catch {}
      }
      this.busy = false
      return
    }
    const payload = new Uint8Array(data, 13)
    try {
      if (flags === 1) {
        const codec =
          'avc1.' + Array.from(payload.slice(1, 4), (v) => v.toString(16).padStart(2, '0')).join('')
        this.decoder = new VideoDecoder({
          output: (frame) => {
            if (this.decoder && this.decoder.decodeQueueSize > 1) frame.close()
            else this.paint(frame, frame.timestamp / 1000, generation)
          },
          error: this.fallback,
        })
        this.decoder.configure({ codec, description: payload, optimizeForLatency: true })
      } else if (this.decoder) {
        if (this.decoder.decodeQueueSize > 6) return this.fallback()
        this.decoder.decode(
          new EncodedVideoChunk({
            type: flags === 2 ? 'key' : 'delta',
            timestamp: Math.round(time * 1000),
            data: payload,
          }),
        )
      }
    } catch {
      this.fallback()
    }
  }
}
