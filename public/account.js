const output = document.querySelector('output');
const form = document.querySelector('#register');
const owner = document.querySelector('#owner');
const logout = document.querySelector('#logout');
const device = document.querySelector('#device');
const trust = document.querySelector('#trust');
const setup = document.querySelector('#setup');
const command = document.querySelector('#command');
const activation = new URLSearchParams(location.hash.slice(1)).get('activate');
if (activation) {
  history.replaceState(null, '', '/account');
  if (/^[A-Z2-9]{8}$/.test(activation)) sessionStorage.setItem('activation', activation);
}
if (location.origin !== 'https://connect.term2.dev') {
  command.textContent += ' --origin ' + location.origin;
  document.querySelector('#assistant-command').hidden = true;
}
document.querySelector('#copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(command.textContent);
    output.value = 'Command copied.';
  } catch {
    output.value = 'Select and copy the command above.';
  }
};
let pendingCode;
async function action(path, body) {
  const response = await fetch(path, { method: 'POST', headers: { 'x-term2-action': '1' }, body });
  if (response.status === 410)
    throw Error('That code is invalid or expired. Start again from your terminal.');
  if (!response.ok)
    throw Error(
      response.status === 409 ? 'That machine name is taken.' : 'Action failed. Reload and sign in again.'
    );
  return response.json();
}
async function refresh() {
  const response = await fetch('/me');
  if (response.status === 401) {
    if (!logout.hidden) return location.replace('/account');
    const { login } = await response.json();
    document.querySelector(login === 'owner' ? '#owner' : '#login').hidden = false;
    return;
  }
  if (!response.ok) throw Error('Cannot load machines.');
  const { machines, owner: identity } = await response.json();
  document.querySelector('h1').textContent = 'My machines';
  document.querySelector('#intro-copy').textContent = machines.length
    ? 'Choose a computer to open your sessions.'
    : 'Set up remote access on the computer you want to use.';
  const identityLabel = document.querySelector('#identity');
  identityLabel.textContent =
    identity === 'owner' ? 'Signed in as owner' : `Signed in · GitHub ID ${identity}`;
  identityLabel.hidden = false;
  document.querySelector('#legacy').hidden = logout.hidden = device.hidden = false;
  setup.hidden = !!machines.length || !trust.hidden;
  const code = sessionStorage.getItem('activation');
  if (code) {
    sessionStorage.removeItem('activation');
    document.querySelector('#device-code').value = code;
    device.requestSubmit();
  }
  const list = document.querySelector('#machines');
  const snapshot = JSON.stringify(machines);
  if (list.dataset.snapshot === snapshot) return;
  list.dataset.snapshot = snapshot;
  list.replaceChildren();
  for (const m of machines) {
    const row = document.createElement('article'),
      info = document.createElement('div'),
      name = document.createElement('strong'),
      status = document.createElement('span'),
      menu = document.createElement('details'),
      summary = document.createElement('summary'),
      remove = document.createElement('button');
    info.className = 'machine-info';
    name.textContent = m.name;
    status.className = m.online ? 'status online' : 'status';
    status.textContent = m.online ? 'Online' : 'Offline';
    info.append(name, status);
    row.append(info);
    if (m.online) {
      const open = document.createElement('a');
      open.href = m.accountAccess
        ? '/?machine=' + encodeURIComponent(m.id) + '&account=1'
        : '/connect/devices.html?machine=' + encodeURIComponent(m.id);
      open.textContent = 'Open';
      row.append(open);
      if (m.accountAccess) {
        const test = document.createElement('button');
        test.className = 'test-link';
        test.textContent = 'Test connection';
        test.onclick = async () => {
          test.disabled = true;
          try {
            const { diagnose } = await import('./diagnostics.js');
            await diagnose(m.id, m.accountAccess ? m.paths : undefined);
          } catch {
            output.value = 'Could not start the connection test. Reload and try again.';
          } finally {
            test.disabled = false;
          }
        };
        info.append(test);
      }
    }
    remove.textContent = 'Remove';
    remove.onclick = async () => {
      if (!confirm(`Disconnect ${m.name} and invalidate its link token?`)) return;
      try {
        await action('/remove?id=' + encodeURIComponent(m.id));
        output.value = 'Machine removed.';
        await refresh();
      } catch (e) {
        output.value = e.message;
      }
    };
    menu.className = 'machine-menu';
    summary.textContent = '⋯';
    summary.setAttribute('aria-label', `Actions for ${m.name}`);
    menu.append(summary, remove);
    row.append(menu);
    list.append(row);
  }
}
device.onsubmit = async (e) => {
  e.preventDefault();
  trust.hidden = true;
  pendingCode = undefined;
  const code = document.querySelector('#device-code').value.trim().toUpperCase();
  try {
    const { name } = await action('/register/preview', code);
    document.querySelector('#trust-name').textContent = 'Computer: ' + name;
    document.querySelector('#verify-code').textContent = 'Code: ' + code;
    setup.hidden = true;
    pendingCode = code;
    trust.hidden = false;
  } catch (error) {
    output.value = error.message;
  }
};
document.querySelector('#cancel-trust').onclick = () => {
  pendingCode = undefined;
  trust.hidden = true;
};
document.querySelector('#confirm-trust').onclick = async () => {
  const code = pendingCode;
  pendingCode = undefined;
  trust.hidden = true;
  if (!code) return;
  try {
    await action('/register/approve', code);
    device.reset();
    setup.hidden = true;
    output.value = 'Computer approved. Return to the computer to finish connecting.';
    await refresh();
  } catch (error) {
    output.value = error.message;
  }
};
owner.onsubmit = async (e) => {
  e.preventDefault();
  const code = document.querySelector('#passcode').value.trim();
  owner.reset();
  try {
    await action('/auth/owner', code);
    location.replace('/account');
  } catch {
    output.value = 'Invalid or expired code. Generate a new code on your coordinator.';
  }
};
form.onsubmit = async (e) => {
  e.preventDefault();
  try {
    const { token } = await action(
      '/machines?name=' + encodeURIComponent(form.elements.namedItem('name').value)
    );
    form.reset();
    output.value = `Save this token in the host's private link.key file. It will not be shown again: ${token}`;
    await refresh();
  } catch (error) {
    output.value = error.message;
  }
};
logout.onclick = async () => {
  try {
    await action('/logout');
    sessionStorage.clear();
    location.replace('/account');
  } catch (e) {
    output.value = e.message;
  }
};
// Presence can change while the owner starts --remote in another terminal.
const refreshPresence = () => {
  if (!document.hidden && !logout.hidden) void refresh().catch(() => {});
};
setInterval(refreshPresence, 5000);
document.addEventListener('visibilitychange', refreshPresence);
refresh().catch((e) => {
  output.value = e.message;
});
