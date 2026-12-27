// The test driver runs this on the test host. CDP stays on loopback.
export function fixture(number) {
  const color = 'rgb(' + number * 20 + ', 110, 150)'
  document.title = 'Test ' + number
  document.head.querySelectorAll('style,link').forEach((n) => n.remove())
  document.body.innerHTML =
    '<input id="field"><input id="file" type="file"><a id="download" download="result.txt">download</a><a href="https://example.org/?popup" target="_blank">popup</a><a href="https://example.org/?link">link</a><button>dialogs</button><div>' +
    'needle '.repeat(6) +
    '</div>' +
    '<p>Tabstream 远程浏览器 validation 123456789</p>'.repeat(260)
  document.body.style.cssText = 'margin:0;background:' + color + ';font:18px sans-serif;min-height:12000px'
  for (const el of document.querySelectorAll('input,a,button'))
    el.style.cssText = 'display:block;width:300px;height:45px;box-sizing:border-box'
  document.querySelector('#download').href = URL.createObjectURL(
    new Blob(['downloaded'], { type: 'text/plain' }),
  )
  document.querySelector('button').onclick = () => {
    alert('first')
    document.title = prompt('second') || 'empty'
  }
  document.querySelector('#field').oninput = (e) => {
    document.title = e.target.value
  }
  document.querySelector('#file').onchange = async (e) => {
    document.title = await e.target.files[0].text()
  }
  onscroll = () => {
    document.title = 'scroll ' + Math.round(scrollY)
  }
  document.cookie = 'tabstream_test=logged_in; Max-Age=3600; SameSite=Lax; Secure'
  return document.title
}
export async function inspect(ids, expression, port) {
  const pages = await fetch('http://127.0.0.1:' + port + '/json/list').then((r) => r.json())
  return Promise.all(
    ids.map(
      (id, i) =>
        new Promise((resolve, reject) => {
          const url = pages.find((p) => p.id === id)?.webSocketDebuggerUrl
          if (!url) throw new Error('missing test page')
          const socket = new WebSocket(url)
          socket.onopen = () =>
            socket.send(
              JSON.stringify({
                id: 1,
                method: 'Runtime.evaluate',
                params: {
                  expression: expression || '(' + fixture + ')(' + (i + 1) + ')',
                  returnByValue: true,
                },
              }),
            )
          socket.onerror = reject
          socket.onmessage = ({ data }) => {
            const { result } = JSON.parse(data)
            socket.close()
            if (result.exceptionDetails) reject(new Error(result.exceptionDetails.text))
            else resolve(result.result.value)
          }
        }),
    ),
  )
}
