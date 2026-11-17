'use strict';

/* NERO Session 1 bench UI: proves the WS handshake + protected API work.
   Real bubble UI, audio pipeline and settings arrive in session 4. */

(() => {
  const token = window.__NERO_SESSION__;
  const conn = document.getElementById('conn');
  const logEl = document.getElementById('log');
  const stateEl = document.getElementById('rt-state');
  const silentEl = document.getElementById('rt-silent');

  let socket = null;
  let silent = false;

  function setConn(label, cls) {
    conn.textContent = label;
    conn.className = `pill pill--${cls}`;
  }

  function push(type, payload) {
    const li = document.createElement('li');
    const time = new Date().toLocaleTimeString('en-GB', { hour12: false });
    const summary = JSON.stringify(payload);
    li.innerHTML = '<span class="t"></span><span class="type"></span><span class="body"></span>';
    li.querySelector('.t').textContent = time;
    li.querySelector('.type').textContent = type;
    li.querySelector('.body').textContent = summary.length > 220 ? `${summary.slice(0, 217)}…` : summary;
    logEl.prepend(li);
    while (logEl.children.length > 60) logEl.lastElementChild.remove();
  }

  async function api(path, options = {}) {
    const res = await fetch(path, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        'X-Nero-Session': token,
        ...(options.headers || {}),
      },
    });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    return res.json();
  }

  async function loadRuntime() {
    try {
      const settings = await api('/api/settings');
      document.getElementById('rt-mode').textContent = settings.mode;
      const keys = settings.api_keys || [];
      const configured = keys.filter((k) => k.configured);
      document.getElementById('rt-keys').textContent = configured.length
        ? configured.map((k) => `${k.slot}:${k.masked}:${k.status}`).join('  ')
        : 'none (onboarding)';
      silent = Boolean(settings.config.live.silent_mode);
      silentEl.textContent = silent ? 'on' : 'off';
    } catch (err) {
      push('error', { message: err.message });
    }
  }

  function send(type, payload) {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({ type, ...payload }));
  }

  function connect() {
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    socket = new WebSocket(`${scheme}://${location.host}/ws`);
    socket.binaryType = 'arraybuffer';

    socket.addEventListener('open', () => {
      setConn('handshake', 'idle');
      socket.send(JSON.stringify({ type: 'hello', session: token, clientVersion: 's1-bench' }));
    });

    socket.addEventListener('message', (event) => {
      if (event.data instanceof ArrayBuffer) {
        const view = new DataView(event.data);
        if (event.data.byteLength >= 4) {
          const hLen = view.getUint32(0, false);
          if (4 + hLen <= event.data.byteLength) {
            const header = JSON.parse(new TextDecoder().decode(new Uint8Array(event.data, 4, hLen)));
            push(header.kind || 'binary', { bytes: event.data.byteLength - 4 - hLen, rate: header.rate });
          }
        }
        return;
      }
      const msg = JSON.parse(event.data);
      push(msg.type, msg);
      if (msg.type === 'state') {
        stateEl.textContent = msg.state;
        if (msg.state === 'idle') setConn('online', 'live');
      }
      if (msg.type === 'silent_mode') {
        silent = Boolean(msg.enabled);
        silentEl.textContent = silent ? 'on' : 'off';
      }
      if (msg.type === 'config_changed') loadRuntime();
    });

    socket.addEventListener('close', () => {
      setConn('offline', 'down');
      setTimeout(connect, 2000);
    });

    socket.addEventListener('error', () => setConn('offline', 'down'));
  }

  connect();

  document.getElementById('btn-silent').addEventListener('click', () => {
    send('set_silent_mode', { value: !silent });
  });

  document.getElementById('btn-stop').addEventListener('click', () => {
    send('emergency_stop', {});
  });

  loadRuntime();
})();