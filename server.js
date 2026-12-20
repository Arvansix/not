// ============================================================
// server.js — Remote Monitoring Backend (SQLite version)
// Run di Railway sebagai 1 service — gak perlu PostgreSQL
// ============================================================
require('dotenv').config();
const express = require('express');
const http = require('http');
const { WebSocketServer } = require('ws');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'ganti-ini-rahasia-banget';

// ---------- Database setup ----------
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'database.db');
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');

// Init tables
db.exec(`
  CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    device_name TEXT NOT NULL,
    token TEXT UNIQUE NOT NULL,
    paired INTEGER DEFAULT 0,
    last_seen TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS locations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT REFERENCES devices(id) ON DELETE CASCADE,
    lat REAL,
    lng REAL,
    battery INTEGER,
    timestamp TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS media (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT REFERENCES devices(id) ON DELETE CASCADE,
    type TEXT,
    filename TEXT,
    timestamp TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS commands (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT REFERENCES devices(id) ON DELETE CASCADE,
    command_type TEXT,
    params TEXT DEFAULT '{}',
    status TEXT DEFAULT 'pending',
    created_at TEXT DEFAULT (datetime('now'))
  );
`);
console.log('✅ Database SQLite siap');

// ---------- Upload setup ----------
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir);

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname) || '';
    cb(null, `${uuidv4()}${ext}`);
  },
});
const upload = multer({ storage, limits: { fileSize: 25 * 1024 * 1024 } });

// ---------- Middleware ----------
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use('/uploads', express.static(uploadDir));
app.use(express.static(path.join(__dirname, 'public')));

// Auth helpers
function authTarget(req, res, next) {
  const token = req.headers['x-device-token'];
  if (!token) return res.status(401).json({ error: 'Token device wajib' });
  req.deviceToken = token;
  next();
}

function authController(req, res, next) {
  const auth = req.headers['authorization']?.replace('Bearer ', '');
  if (!auth) return res.status(401).json({ error: 'Token controller wajib' });
  try {
    req.controller = jwt.verify(auth, JWT_SECRET);
    next();
  } catch (e) {
    return res.status(401).json({ error: 'Token tidak valid' });
  }
}

// ---------- WebSocket ----------
const wsClients = new Map();

wss.on('connection', (ws) => {
  ws.on('message', (msg) => {
    try {
      const data = JSON.parse(msg);
      if (data.type === 'register' && data.deviceId) {
        wsClients.set(data.deviceId, ws);
        console.log('🔌 WS:', data.deviceId);
      }
    } catch (e) {}
  });
  ws.on('close', () => {
    for (const [id, client] of wsClients.entries()) {
      if (client === ws) wsClients.delete(id);
    }
  });
});

// ──── TARGET APIS ────

// Register device
app.post('/api/register', (req, res) => {
  try {
    const { deviceName } = req.body;
    if (!deviceName) return res.status(400).json({ error: 'deviceName wajib' });
    const deviceId = uuidv4();
    const token = uuidv4();
    const insert = db.prepare(
      'INSERT INTO devices (id, device_name, token) VALUES (?, ?, ?)'
    );
    insert.run(deviceId, deviceName, token);
    res.json({ deviceId, token });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Gagal register' });
  }
});

// Heartbeat (lokasi + baterai)
app.post('/api/heartbeat', authTarget, (req, res) => {
  try {
    const { lat, lng, battery } = req.body;
    const device = db.prepare('SELECT id FROM devices WHERE token = ?').get(req.deviceToken);
    if (!device) return res.status(404).json({ error: 'Device tidak dikenal' });

    db.prepare(
      'INSERT INTO locations (device_id, lat, lng, battery) VALUES (?, ?, ?, ?)'
    ).run(device.id, lat, lng, battery || 0);
    db.prepare("UPDATE devices SET last_seen = datetime('now') WHERE id = ?").run(device.id);

    broadcast({ type: 'location', deviceId: device.id, lat, lng, battery });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Gagal heartbeat' });
  }
});

// Upload media
app.post('/api/capture/:type', authTarget, upload.single('file'), (req, res) => {
  try {
    const { type } = req.params;
    const device = db.prepare('SELECT id FROM devices WHERE token = ?').get(req.deviceToken);
    if (!device) return res.status(404).json({ error: 'Device tidak dikenal' });
    if (!req.file) return res.status(400).json({ error: 'File wajib' });

    db.prepare(
      'INSERT INTO media (device_id, type, filename) VALUES (?, ?, ?)'
    ).run(device.id, type, req.file.filename);

    broadcast({ type: 'media', deviceId: device.id, mediaType: type, filename: req.file.filename });
    res.json({ ok: true, filename: req.file.filename });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Gagal upload' });
  }
});

// Polling command
app.get('/api/target/commands/:deviceId', authTarget, (req, res) => {
  try {
    const cmds = db.prepare(
      "SELECT * FROM commands WHERE device_id = ? AND status = 'pending' ORDER BY created_at ASC"
    ).all(req.params.deviceId);

    if (cmds.length) {
      const ids = cmds.map(c => c.id);
      db.prepare(`UPDATE commands SET status = 'sent' WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids);
    }
    res.json({ commands: cmds });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Gagal ambil command' });
  }
});

// ──── CONTROLLER APIS ────

// Login
app.post('/api/controller/login', (req, res) => {
  const { password } = req.body;
  if (password !== (process.env.CONTROLLER_PASSWORD || 'admin123')) {
    return res.status(401).json({ error: 'Password salah' });
  }
  const token = jwt.sign({ role: 'controller' }, JWT_SECRET, { expiresIn: '30d' });
  res.json({ token });
});

// Daftar devices
app.get('/api/controller/devices', authController, (req, res) => {
  const devices = db.prepare(
    'SELECT id, device_name, paired, last_seen, created_at FROM devices ORDER BY last_seen DESC'
  ).all();
  res.json({ devices });
});

// History lokasi
app.get('/api/controller/location/:deviceId', authController, (req, res) => {
  const locations = db.prepare(
    'SELECT lat, lng, battery, timestamp FROM locations WHERE device_id = ? ORDER BY timestamp DESC LIMIT 100'
  ).all(req.params.deviceId);
  res.json({ locations });
});

// Daftar media
app.get('/api/controller/media/:deviceId', authController, (req, res) => {
  const media = db.prepare(
    'SELECT id, type, filename, timestamp FROM media WHERE device_id = ? ORDER BY timestamp DESC LIMIT 100'
  ).all(req.params.deviceId);
  res.json({ media });
});

// Kirim command
app.post('/api/controller/command', authController, (req, res) => {
  try {
    const { deviceId, commandType, params } = req.body;
    if (!deviceId || !commandType)
      return res.status(400).json({ error: 'deviceId & commandType wajib' });

    const result = db.prepare(
      "INSERT INTO commands (device_id, command_type, params) VALUES (?, ?, ?)"
    ).run(deviceId, commandType, JSON.stringify(params || {}));

    const cmd = db.prepare('SELECT * FROM commands WHERE id = ?').get(result.lastInsertRowid);

    const ws = wsClients.get(deviceId);
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify({ type: 'command', command: cmd }));
    }
    res.json({ ok: true, command: cmd });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Gagal kirim command' });
  }
});

function broadcast(payload) {
  for (const ws of wsClients.values()) {
    if (ws.readyState === 1) ws.send(JSON.stringify(payload));
  }
}

// ──── Start ────
server.listen(PORT, () => console.log('🚀 Server jalan di port', PORT));
