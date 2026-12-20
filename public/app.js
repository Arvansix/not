let token = localStorage.getItem('token');
let currentDevice = null;

const $ = (id) => document.getElementById(id);

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(opts.headers || {}),
    },
  });
  if (!res.ok) throw new Error((await res.json()).error || 'Error');
  return res.json();
}

// ---- Login ----
async function login() {
  try {
    const r = await api('/api/controller/login', {
      method: 'POST',
      body: JSON.stringify({ password: $('password').value }),
    });
    token = r.token;
    localStorage.setItem('token', token);
    showDashboard();
  } catch (e) {
    $('login-error').textContent = e.message;
  }
}

function logout() {
  localStorage.removeItem('token');
  token = null;
  location.reload();
}

function showDashboard() {
  $('login-screen').classList.add('hidden');
  $('dashboard').classList.remove('hidden');
  loadDevices();
}

// ---- Register Device ----
$('register-btn').onclick = async () => {
  const name = $('deviceName').value;
  if (!name) return alert('Nama device wajib diisi');
  try {
    const r = await api('/api/register', {
      method: 'POST',
      body: JSON.stringify({ deviceName: name }),
    });
    $('token-value').textContent = r.token;
    $('register-result').style.display = 'block';
  } catch (e) {
    alert('Gagal: ' + e.message);
  }
};

$('copy-token').onclick = () => {
  const t = $('token-value').textContent;
  navigator.clipboard.writeText(t);
  alert('Token disalin!');
};

// ---- Devices ----
async function loadDevices() {
  const r = await api('/api/controller/devices');
  const el = $('devices');
  el.innerHTML = '<h2>Device Terdaftar</h2>';
  if (!r.devices.length) {
    el.innerHTML += '<p>Belum ada device.</p>';
    return;
  }
  r.devices.forEach((d) => {
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = `
      <strong>${d.device_name}</strong>
      <span>Terakhir: ${d.last_seen ? new Date(d.last_seen).toLocaleString() : '-'}</span>
    `;
    card.onclick = () => showDevice(d);
    el.appendChild(card);
  });
}

async function showDevice(device) {
  currentDevice = device;
  const detail = $('detail');
  detail.innerHTML = `<h2>${device.device_name}</h2><div id="loc"></div><div id="media"></div>`;

  // Lokasi
  const loc = await api(`/api/controller/location/${device.id}`);
  if (loc.locations.length) {
    const l = loc.locations[0];
    $('loc').innerHTML = `
      <h3>Lokasi Terakhir</h3>
      <p>Lat: ${l.lat}, Lng: ${l.lng}, Baterai: ${l.battery}%</p>
      <iframe width="100%" height="250"
        src="https://maps.google.com/maps?q=${l.lat},${l.lng}&z=15&output=embed"></iframe>
    `;
  }

  // Media
  const media = await api(`/api/controller/media/${device.id}`);
  const mEl = $('media');
  mEl.innerHTML = '<h3>Media</h3>';
  media.media.forEach((m) => {
    const item = document.createElement('div');
    item.className = 'media-item';
    if (m.type === 'foto' || m.type === 'screenshot') {
      item.innerHTML = `<img src="/uploads/${m.filename}" />`;
    } else {
      item.innerHTML = `<audio controls src="/uploads/${m.filename}"></audio>`;
    }
    mEl.appendChild(item);
  });

  // Command buttons
  const cmd = document.createElement('div');
  cmd.innerHTML = `
    <h3>Kirim Command</h3>
    <button onclick="sendCmd('screenshot')">📸 Screenshot</button>
    <button onclick="sendCmd('foto')">📷 Kamera</button>
    <button onclick="sendCmd('audio')">🎤 Rekam Audio</button>
  `;
  detail.appendChild(cmd);
}

window.sendCmd = async (commandType) => {
  if (!currentDevice) return;
  await api('/api/controller/command', {
    method: 'POST',
    body: JSON.stringify({ deviceId: currentDevice.id, commandType }),
  });
  alert('Command terkirim: ' + commandType);
};

// ---- Init ----
$('login-btn').onclick = login;
$('logout-btn').onclick = logout;
if (token) showDashboard();
