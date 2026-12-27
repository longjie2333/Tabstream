import type { Send, Prefs, State } from './stream'

function modifiers(e: MouseEvent | KeyboardEvent) {
  return +e.altKey + 2 * +e.ctrlKey + 4 * +e.metaKey + 8 * +e.shiftKey
}
export function bindInput(
  canvas: HTMLCanvasElement,
  ime: HTMLTextAreaElement,
  send: Send,
  state: () => State,
  prefs: () => Prefs,
  zoom: (z: number) => void,
) {
  const events = new AbortController(),
    signal = events.signal
  const point = (e: { clientX: number; clientY: number }) => {
    const r = canvas.parentElement!.getBoundingClientRect(),
      s = state()
    return {
      x: ((e.clientX - r.left) * s.width) / r.width / s.zoom,
      y: ((e.clientY - r.top) * s.height) / r.height / s.zoom,
    }
  }
  let clickCount = 1,
    last = 0,
    reset = 0,
    offset = 0,
    move = 0
  const focus = (e: { clientX: number; clientY: number }) => {
    ime.style.left = Math.max(0, Math.min(innerWidth - 190, e.clientX)) + 'px'
    ime.style.top = Math.max(0, Math.min(innerHeight - 36, e.clientY + 14)) + 'px'
    ime.focus({ preventScroll: true })
  }
  for (const event of ['pointermove', 'pointerdown', 'pointerup'] as const)
    canvas.addEventListener(
      event,
      (e) => {
        if (e.pointerType === 'touch') return
        const props = {
          ...point(e),
          buttons: e.buttons,
          modifiers: modifiers(e),
          button: ['left', 'middle', 'right'][e.button] || (e.buttons ? 'left' : 'none'),
        }
        if (event === 'pointermove') {
          cancelAnimationFrame(move)
          move = requestAnimationFrame(() => send('mouse', { ...props, event: 'mouseMoved' }))
          return
        }
        cancelAnimationFrame(move)
        if (event === 'pointerdown') {
          e.preventDefault()
          focus(e)
          canvas.setPointerCapture(e.pointerId)
          clickCount = performance.now() - last < 350 ? 2 : 1
          last = performance.now()
        }
        send('mouse', {
          ...props,
          clickCount,
          event: event === 'pointerdown' ? 'mousePressed' : 'mouseReleased',
        })
      },
      { signal },
    )
  function scroll(p: { clientX: number; clientY: number }, dx: number, dy: number, mod = 0) {
    const s = state()
    const factor = s.width / canvas.clientWidth / s.zoom
    send('mouse', {
      ...point(p),
      event: 'mouseWheel',
      deltaX: dx * factor,
      deltaY: dy * factor,
      modifiers: mod,
    })
    if (prefs().predict && dy) {
      if (!canvas.style.transform) offset = 0
      offset = Math.max(-48, Math.min(48, offset + dy * 0.28))
      // Fractional device pixels blend adjacent rows of text during prediction.
      const shift = Math.round(offset * devicePixelRatio) / devicePixelRatio
      canvas.style.transform = 'translateY(' + -shift + 'px)'
      // Stretch the last row of pixels to cover just the exposed edge.
      const edge = canvas.parentElement!.querySelector<HTMLCanvasElement>('.edge')!
      edge.width = canvas.width
      const bottom = shift > 0
      edge
        .getContext('2d')
        ?.drawImage(canvas, 0, bottom ? canvas.height - 1 : 0, canvas.width, 1, 0, 0, canvas.width, 1)
      edge.style.top = bottom ? 'auto' : '0'
      edge.style.height = Math.ceil(Math.abs(shift)) + 'px'
      clearTimeout(reset)
      reset = window.setTimeout(() => {
        canvas.style.transform = ''
      }, 170)
    }
  }
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault()
      if (e.ctrlKey) return zoom(prefs().zoom - Math.sign(e.deltaY) * 10)
      const unit = [1, 32, canvas.clientHeight][e.deltaMode]
      scroll(e, e.deltaX * unit, e.deltaY * unit, modifiers(e))
    },
    { signal, passive: false },
  )
  let start: Touch,
    previous: Touch,
    distance = 0,
    initial = 100,
    tap = false,
    startTime = 0
  const gap = (e: TouchEvent) =>
    Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY)
  canvas.addEventListener(
    'touchstart',
    (e) => {
      start = previous = e.touches[0]
      startTime = performance.now()
      tap = e.touches.length === 1
      if (!tap) {
        distance = gap(e)
        initial = prefs().zoom
      }
    },
    { signal },
  )
  canvas.addEventListener(
    'touchmove',
    (e) => {
      e.preventDefault()
      if (e.touches.length >= 2) {
        zoom((initial * gap(e)) / distance)
        return
      }
      const next = e.touches[0]
      if (Math.hypot(start.clientY - next.clientY, start.clientX - next.clientX) > 7) tap = false
      if (!tap) scroll(next, previous.clientX - next.clientX, previous.clientY - next.clientY)
      previous = next
    },
    { signal, passive: false },
  )
  canvas.addEventListener(
    'touchend',
    (e) => {
      if (!tap || performance.now() - startTime > 460) return
      e.preventDefault()
      focus(start)
      for (const event of ['mousePressed', 'mouseReleased'])
        send('mouse', { ...point(start), event, button: 'left', clickCount: 1 })
    },
    { signal, passive: false },
  )
  let composing = false
  ime.addEventListener(
    'compositionstart',
    () => {
      composing = true
      ime.classList.add('preview')
    },
    { signal },
  )
  ime.addEventListener(
    'compositionend',
    (e) => {
      if (e.data) send('text', { text: e.data })
      composing = false
      ime.classList.remove('preview')
      ime.value = ''
    },
    { signal },
  )
  ime.addEventListener(
    'input',
    (e) => {
      if (!composing) {
        if (e instanceof InputEvent && e.inputType === 'insertText' && e.data) send('text', { text: e.data })
        ime.value = ''
      }
    },
    { signal },
  )
  ime.addEventListener(
    'paste',
    (e) => {
      e.preventDefault()
      const text = e.clipboardData?.getData('text/plain')
      if (text) send('text', { text })
    },
    { signal },
  )
  for (const event of ['keydown', 'keyup'] as const)
    ime.addEventListener(
      event,
      (e) => {
        if (e.isComposing || composing || e.keyCode === 229 || e.defaultPrevented) return
        const down = event === 'keydown'
        if (e.ctrlKey || e.metaKey) {
          if (e.code === 'KeyV') return
          if (e.code === 'KeyC') {
            e.preventDefault()
            if (down) send('copy')
            return
          }
        }
        e.preventDefault()
        const text =
          down && !e.ctrlKey && !e.altKey && !e.metaKey
            ? e.key.length === 1
              ? e.key
              : e.key === 'Enter'
                ? '\r'
                : undefined
            : undefined
        send('key', {
          key: e.key,
          code: e.code,
          keyCode: e.keyCode,
          modifiers: modifiers(e),
          event: down ? 'keyDown' : 'keyUp',
          text,
        })
      },
      { signal },
    )
  return () => {
    events.abort()
    clearTimeout(reset)
    cancelAnimationFrame(move)
  }
}
