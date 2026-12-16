const output = document.querySelector('output');
const form = document.querySelector('#register');
const owner = document.querySelector('#owner');
const logout = document.querySelector('#logout');
async function action(path, body) {
  const response = await fetch(path, { method: 'POST', headers: { 'x-term2-action': '1' }, body });
  if (!response.ok)
    throw Error(
      response.status === 409 ? 'That machine name is taken.' : 'Action failed. Reload and sign in again.'
    );
  return response.json();
}
async function refresh() {
  const response = await fetch('/me');
  if (response.status === 401) {
    const { login } = await response.json();
    document.querySelector(login === 'owner' ? '#owner' : '#login').hidden = false;
    return;
  }
  if (!response.ok) throw Error('Cannot load machines.');
  const { machines } = await response.json();
  form.hidden = logout.hidden = false;
  const list = document.querySelector('#machines');
  list.replaceChildren();
  for (const m of machines) {
    const row = document.createElement('article'),
      name = document.createElement('span'),
      remove = document.createElement('button');
    name.textContent = m.name + (m.online ? ' · Online' : ' · Offline');
    row.append(name);
    if (m.online) {
      const open = document.createElement('a');
      open.href = '/connect/devices.html?machine=' + encodeURIComponent(m.id);
      open.textContent = 'Open';
      row.append(open);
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
    row.append(remove);
    list.append(row);
  }
}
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
refresh().catch((e) => {
  output.value = e.message;
});
