// ============================================================
// server.js — Backend Remote Monitoring (Railway-ready)
// ============================================================
require('dotenv').config();
const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const { v4: uuidv4 } = require('uuid');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'ganti-ini-rahasia-banget';

// ---------- Database ----------
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes('railway')
    ? { rejectUnauthorized: false }
    : false,
});

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS devices (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      device_name TEXT NOT NULL,
      token TEXT UNIQUE NOT NULL,
      paired BOOLEAN DEFAULT false,
      last_seen TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS locations (
      id SERIAL PRIMARY KEY,
      device_id UUID REFERENCES devices(id) ON DELETE CASCADE,
      lat DOUBLE PRECISION,
      lng DOUBLE PRECISION,
      battery INT,
      timestamp TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS media (
      id SERIAL PRIMARY KEY,
      device_id UUID REFERENCES devices(id) ON DELETE CASCADE,
      type TEXT,
      filename TEXT,
      timestamp TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS commands (
      id SERIAL PRIMARY KEY,
      device_id UUID REFERENCES devices(id) ON DELETE CASCADE,
      command_type TEXT,
      params JSONB,
      status TEXT DEFAULT 'pending',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  console.log('✅ Database siap');
}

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

// Auth helper
function authTarget(req, res, next) {
  const token = req.headers['x-device-token'];
  if (!token) return res.status(401).json({ error: 'Token device wajib' });
  req.deviceToken = token;
  next();
}

function authController(req, res, next) {
  const token = req.headers['authorization']?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Token controller wajib' });
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    req.controller = payload;
    next();
  } catch (e) {
    return res.status(401).json({ error: 'Token tidak valid' });
  }
}

// ---------- WebSocket tracking ----------
const wsClients = new Map(); // deviceId -> ws

wss.on('connection', (ws) => {
  ws.on('message', (msg) => {
    try {
      const data = JSON.parse(msg);
      if (data.type === 'register' && data.deviceId) {
        wsClients.set(data.deviceId, ws);
        console.log(`🔌 WS device terhubung: ${data.deviceId}`);
      }
    } catch (e) {}
  });
  ws.on('close', () => {
    for (const [id, client] of wsClients.entries()) {
      if (client === ws) wsClients.delete(id);
    }
  });
});

// ============================================================
// TARGET ENDPOINTS
// ============================================================

// Daftar device target → dapat token
app.post('/api/register', async (req, res) => {
  try {
    const { deviceName } = req.body;
    if (!deviceName) return res.status(400).json({ error: 'deviceName wajib' });
    const token = uuidv4();
    const r = await pool.query(
      'INSERT INTO devices (device_name, token) VALUES ($1,$2) RETURNING *',
      [deviceName, token]
    );
    res.json({ deviceId: r.rows[0].id, token });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Gagal register' });
  }
});

// Heartbeat — lokasi + baterai
app.post('/api/heartbeat', authTarget, async (req, res) => {
  try {
    const { lat, lng, battery } = req.body;
    const d = await pool.query('SELECT id FROM devices WHERE token=$1', [req.deviceToken]);
    if (!d.rows[0]) return res.status(404).json({ error: 'Device tidak dikenal' });
    const deviceId = d.rows[0].id;

    await pool.query(
      'INSERT INTO locations (device_id, lat, lng, battery) VALUES ($1,$2,$3,$4)',
      [deviceId, lat, lng, battery]
    );
    await pool.query('UPDATE devices SET last_seen=NOW() WHERE id=$1', [deviceId]);

    // broadcast ke controller via WS (opsional)
    broadcast('location', { deviceId, lat, lng, battery });

    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Gagal heartbeat' });
  }
});

// Upload media (foto/audio/screenshot)
app.post('/api/capture/:type', authTarget, upload.single('file'), async (req, res) => {
  try {
    const { type } = req.params;
    const d = await pool.query('SELECT id FROM devices WHERE token=$1', [req.deviceToken]);
    if (!d.rows[0]) return res.status(404).json({ error: 'Device tidak dikenal' });
    const deviceId = d.rows[0].id;

    if (!req.file) return res.status(400).json({ error: 'File wajib' });

    await pool.query(
      'INSERT INTO media (device_id, type, filename) VALUES ($1,$2,$3)',
      [deviceId, type, req.file.filename]
    );
    broadcast('media', { deviceId, type, filename: req.file.filename });
    res.json({ ok: true, filename: req.file.filename });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Gagal upload' });
  }
});

// Target polling command
app.get('/api/target/commands/:deviceId', authTarget, async (req, res) => {
  try {
    const { deviceId } = req.params;
    const r = await pool.query(
      `SELECT * FROM commands WHERE device_id=$1 AND status='pending' ORDER BY created_at ASC`,
      [deviceId]
    );
    if (r.rows.length) {
      const ids = r.rows.map((x) => x.id);
      await pool.query(`UPDATE commands SET status='sent' WHERE id = ANY($1)`, [ids]);
    }
    res.json({ commands: r.rows });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Gagal ambil command' });
  }
});

// ============================================================
// CONTROLLER ENDPOINTS
// ============================================================

// Login controller → dapat JWT
app.post('/api/controller/login', async (req, res) => {
  const { password } = req.body;
  if (password !== (process.env.CONTROLLER_PASSWORD || 'admin123')) {
    return res.status(401).json({ error: 'Password salah' });
  }
  const token = jwt.sign({ role: 'controller' }, JWT_SECRET, { expiresIn: '30d' });
  res.json({ token });
});

// Daftar device
app.get('/api/controller/devices', authController, async (req, res) => {
  const r = await pool.query(
    `SELECT id, device_name, paired, last_seen, created_at FROM devices ORDER BY last_seen DESC NULLS LAST`
  );
  res.json({ devices: r.rows });
});

// History lokasi
app.get('/api/controller/location/:deviceId', authController, async (req, res) => {
  const r = await pool.query(
    `SELECT lat, lng, battery, timestamp FROM locations
     WHERE device_id=$1 ORDER BY timestamp DESC LIMIT 100`,
    [req.params.deviceId]
  );
  res.json({ locations: r.rows });
});

// Daftar media
app.get('/api/controller/media/:deviceId', authController, async (req, res) => {
  const r = await pool.query(
    `SELECT id, type, filename, timestamp FROM media
     WHERE device_id=$1 ORDER BY timestamp DESC LIMIT 100`,
    [req.params.deviceId]
  );
  res.json({ media: r.rows });
});

// Kirim command ke target
app.post('/api/controller/command', authController, async (req, res) => {
  try {
    const { deviceId, commandType, params } = req.body;
    if (!deviceId || !commandType)
      return res.status(400).json({ error: 'deviceId & commandType wajib' });

    const r = await pool.query(
      `INSERT INTO commands (device_id, command_type, params)
       VALUES ($1,$2,$3) RETURNING *`,
      [deviceId, commandType, params || {}]
    );

    // push via WS kalau target sedang online
    const ws = wsClients.get(deviceId);
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'command', command: r.rows[0] }));
    }
    res.json({ ok: true, command: r.rows[0] });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Gagal kirim command' });
  }
});

// Broadcast helper
function broadcast(event, payload) {
  for (const ws of wsClients.values()) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: event, ...payload }));
    }
  }
}

// ---------- Start ----------
initDb()
  .then(() => {
    server.listen(PORT, () => console.log(`🚀 Server jalan di port ${PORT}`));
  })
  .catch((e) => {
    console.error('❌ Gagal init DB:', e);
    process.exit(1);
  });
