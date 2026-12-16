import { dial, enroll } from './session.js';

const machine = new URLSearchParams(location.search).get('machine');
if (machine) {
  sessionStorage.setItem('term2-machine', machine);
  if (new URLSearchParams(location.search).get('account') === '1')
    sessionStorage.setItem('term2-account', machine);
  else sessionStorage.removeItem('term2-account');
}
const route = sessionStorage.getItem('term2-machine') ?? '';
const account = !!route && sessionStorage.getItem('term2-account') === route;
async function ice() {
  if (!route) return;
  const response = await fetch('/connect/ice', { signal: AbortSignal.timeout(5000) });
  if (response.status === 401) {
    location.assign('/account');
    throw Error('Sign in again');
  }
  if (response.ok) return (await response.json()).stun;
}
const signal = () => {
  const endpoint = new URL('/connect/signal', location.href);
  endpoint.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  if (route) endpoint.searchParams.set('machine', route);
  return new WebSocket(endpoint);
};
const devices = new Promise((resolve, reject) => {
  const open = indexedDB.open('term2-devices', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('devices', { keyPath: 'id' });
  open.onsuccess = () => resolve(open.result);
  open.onerror = () => reject(open.error);
});
async function store(op, arg) {
  const db = await devices;
  return new Promise((resolve, reject) => {
    const tx = db.transaction('devices', op === 'put' || op === 'delete' ? 'readwrite' : 'readonly');
    const req = tx.objectStore('devices')[op](arg);
    tx.oncomplete = () => resolve(req.result);
    tx.onabort = () => reject(tx.error);
  });
}
function select(device, session) {
  sessionStorage.setItem('term2-device', device.id);
  location.assign(session ? '/?agentSession=' + encodeURIComponent(session) : '/');
}
function button(label, click) {
  const b = document.createElement('button');
  b.textContent = label;
  b.onclick = click;
  return b;
}

// Session titles are requested directly, never sent through signaling. Fetch on
// demand so simply opening the picker doesn't wake every paired machine.
async function inspect(d, detail) {
  let connection;
  detail.textContent = 'Connecting…';
  try {
    connection = await dial(d, signal, RTCPeerConnection, () => {}, await ice());
    const res = await connection.request(
      new Request(new URL('/api/agent/sessions?limit=20', location.origin), {
        signal: AbortSignal.timeout(10000),
      })
    );
    if (!res.ok) throw Error('Host unavailable');
    const { sessions } = await res.json();
    const rank = { awaiting_interaction: 0, running: 1, interrupted: 2 };
    const labels = {
      awaiting_interaction: 'Needs you',
      running: 'Running',
      interrupted: 'Interrupted',
      idle: 'Idle',
      closed: 'Closed',
    };
    detail.textContent = sessions.length ? 'Recent sessions' : 'No sessions yet';
    for (const s of sessions.sort((a, b) => (rank[a.status] ?? 3) - (rank[b.status] ?? 3))) {
      detail.append(
        button(`${labels[s.status] ?? s.status} · ${s.title || 'Untitled'}`, () => select(d, s.id))
      );
    }
  } catch {
    detail.textContent = 'Could not reach this machine. Check the host or pair again.';
  } finally {
    connection?.close();
  }
}
async function render() {
  const list = document.querySelector('section');
  for (const d of await store('getAll')) {
    if ((d.route ?? '') !== route) continue;
    const row = document.createElement('article'),
      detail = document.createElement('div');
    row.append(
      button(`${d.name} · ${d.id.slice(0, 8)}`, () => select(d)),
      button('Check activity', async (event) => {
        const trigger = event.currentTarget;
        trigger.disabled = true;
        try {
          await inspect(d, detail);
        } finally {
          trigger.disabled = false;
        }
      }),
      button('Forget', async () => {
        await store('delete', d.id);
        row.remove();
        document.querySelector('output').value =
          'Key removed from this browser. Revoke the device on the host to end existing connections.';
      }),
      detail
    );
    list.append(row);
  }
  const form = document.querySelector('form');
  const input = document.querySelector('#code');
  const submit = form.querySelector('button');
  const output = document.querySelector('output');
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (submit.disabled) return;
    input.disabled = submit.disabled = true;
    const code = input.value.trim();
    form.reset();
    try {
      output.value = 'Pairing…';
      const device = await enroll(signal, code);
      device.route = route;
      await store('put', device);
      select(device);
    } catch {
      input.disabled = submit.disabled = false;
      output.value = 'Could not pair. Request a new one-time key on the host.';
    }
  };
  input.disabled = submit.disabled = false;
}
if (location.pathname === '/connect/devices.html')
  void render().catch(() => {
    document.querySelector('output').value = 'Browser storage unavailable. Allow site storage and reload.';
  });

// Never retarget a still-open chat when navigating between machine selections.
const selectedDevice = sessionStorage.getItem('term2-device');
let connection, notice;
let state = { name: '', status: 'connecting' };
// The web client owns the status text and menu. Only decorate its monitor icon;
// other shell versions keep their stock indicator if their markup differs.
const indicator = document.createElement('style');
indicator.textContent = `
  @keyframes term2-link-pulse { to { opacity: .35 } }
  html:is([data-link-state="connecting"], [data-link-state="connected"])
    [role="status"] button:has(> svg.lucide-monitor) {
    & > svg.lucide-monitor { display:none }
    &::before {
      content: "";
      flex: none;
      width: 7px;
      height: 7px;
      border-radius: 50%;
      margin-right: 11px;
      background: #468ff2;
      box-shadow: 11px 0 #f59a4a, 0 0 6px #468ff255, 11px 0 6px #f59a4a55;
    }
  }
  @media (prefers-reduced-motion: no-preference) {
    html[data-link-state="connecting"] [role="status"] button:has(> svg.lucide-monitor)::before {
      animation: term2-link-pulse .75s ease-in-out infinite alternate;
    }
  }
`;
function publish(update) {
  state = { ...state, ...update };
  window.__TERM2_REMOTE_STATE__ = state;
  window.dispatchEvent(new Event('term2-remote-state'));
  // The shell can mount before this module loads. It acknowledges the
  // first state event synchronously even if we missed its ready event.
  if (window.__TERM2_REMOTE_UI__ && !indicator.isConnected) {
    notice?.remove();
    notice = undefined;
    document.head.append(indicator);
  }
  if (indicator.isConnected) document.documentElement.dataset.linkState = state.status;
}
window.addEventListener('term2-remote-ready', () => publish({}));
window.__TERM2_REMOTE_DISCONNECT__ = () => {
  void connection?.then((transport) => transport.close()).catch(() => {});
  sessionStorage.removeItem('term2-device');
  sessionStorage.removeItem('term2-account');
  sessionStorage.removeItem('term2-machine');
  location.replace(route ? '/account' : '/connect');
};
window.__TERM2_REMOTE_SWITCH__ = () => location.assign(route ? '/account' : '/connect');
function show(text) {
  if (window.__TERM2_REMOTE_UI__) return;
  if (!notice) {
    notice = document.createElement('div');
    notice.style.cssText =
      'position:fixed;z-index:2147483647;top:8px;left:50%;transform:translateX(-50%);background:#26262b;color:white;padding:8px 14px;font:14px system-ui;border-radius:6px';
    notice.setAttribute('role', 'status');
    document.body.append(notice);
  }
  const link = document.createElement('a');
  link.href = '/connect';
  link.textContent = 'Machines';
  link.style.color = 'inherit';
  notice.replaceChildren(text + ' · ', link);
}
async function connect() {
  publish({ status: 'connecting' });
  const id = selectedDevice;
  const d = account ? null : id && (await store('get', id));
  if (!account && (!d || (d.route ?? '') !== route)) {
    location.replace('/connect');
    throw Error('Select a machine');
  }
  if (d) publish({ name: d.name });
  if (account) {
    try {
      const response = await fetch('/me', { signal: AbortSignal.timeout(5000) });
      if (response.ok) {
        const { machines } = await response.json();
        publish({ name: machines.find((m) => m.id === route)?.name || 'Computer' });
      }
    } catch {
      /* Connection can still succeed without the name. */
    }
  }
  const transport = await dial(
    d,
    signal,
    RTCPeerConnection,
    (revoked) => {
      if (!revoked) connection = undefined;
      if (revoked && !account && sessionStorage.getItem('term2-device') === id)
        sessionStorage.removeItem('term2-device');
      publish({ status: revoked ? 'revoked' : 'disconnected' });
      show(revoked ? 'Access removed' : 'Disconnected — reload to resume');
    },
    await ice()
  );
  notice?.remove();
  notice = undefined;
  if (d) document.title = d.name + ' · Term2';
  publish({ status: 'connected' });
  return transport;
}
export async function remote(req) {
  if (new URL(req.url).pathname === '/api/term2/lan') return new Response(null, { status: 404 });
  connection ??= connect().catch((error) => {
    connection = undefined;
    if (state.status !== 'revoked') {
      publish({ status: 'disconnected' });
      show('Disconnected — reload to resume');
    }
    throw error;
  });
  return (await connection).request(req);
}
