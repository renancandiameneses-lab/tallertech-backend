require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');
const { default: makeWASocket, DisconnectReason, useMultiFileAuthState, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const QRCode = require('qrcode');
const NodeCache = require('node-cache');
const pino = require('pino');
const fs = require('fs');
const path = require('path');

// ── CONFIG ──────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*';

// ── SUPABASE ─────────────────────────────────────────────────────────────────
const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

// ── EXPRESS ──────────────────────────────────────────────────────────────────
const app = express();
app.use(cors({ origin: ALLOWED_ORIGIN }));
app.use(express.json());

// Logger silencioso para Baileys
const logger = pino({ level: 'silent' });

// Cache de sesiones activas: { tallerID -> { sock, qr, connected } }
const sessions = new Map();
const msgRetryCache = new NodeCache();

// ── FUNCIÓN PRINCIPAL: crear/restaurar sesión WhatsApp por taller ─────────
async function createSession(tallerID) {
  // Directorio de auth por taller
  const authDir = path.join('/tmp', 'auth', tallerID);
  fs.mkdirSync(authDir, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger,
    auth: state,
    msgRetryCounterCache: msgRetryCache,
    generateHighQualityLinkPreview: false,
    printQRInTerminal: false,
  });

  const sessionData = { sock, qr: null, connected: false, tallerID };
  sessions.set(tallerID, sessionData);

  // Manejar credenciales
  sock.ev.on('creds.update', saveCreds);

  // Manejar QR
  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      // Convertir QR a imagen base64
      const qrBase64 = await QRCode.toDataURL(qr);
      sessionData.qr = qrBase64;
      sessionData.connected = false;
      console.log(`[${tallerID}] QR generado`);
    }

    if (connection === 'open') {
      sessionData.connected = true;
      sessionData.qr = null;
      console.log(`[${tallerID}] ✅ WhatsApp conectado`);

      // Guardar estado en Supabase
      await supabase.from('wsp_sessions').upsert({
        taller_id: tallerID,
        connected: true,
        updated_at: new Date().toISOString()
      });
    }

    if (connection === 'close') {
      sessionData.connected = false;
      const shouldReconnect = (lastDisconnect?.error instanceof Boom)
        ? lastDisconnect.error.output?.statusCode !== DisconnectReason.loggedOut
        : true;

      console.log(`[${tallerID}] Desconectado. Reconectar: ${shouldReconnect}`);

      if (shouldReconnect) {
        // Esperar 3 segundos y reconectar
        setTimeout(() => createSession(tallerID), 3000);
      } else {
        // Logged out — limpiar sesión
        sessions.delete(tallerID);
        fs.rmSync(authDir, { recursive: true, force: true });
        await supabase.from('wsp_sessions').update({
          connected: false,
          updated_at: new Date().toISOString()
        }).eq('taller_id', tallerID);
      }
    }
  });

  return sessionData;
}

// ── ANTI-BAN: delay aleatorio entre mensajes ──────────────────────────────
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

const lastSent = new Map(); // tallerID -> timestamp último envío

async function sendWithDelay(tallerID) {
  const now = Date.now();
  const last = lastSent.get(tallerID) || 0;
  const elapsed = now - last;
  const minDelay = 3000; // 3 segundos mínimo entre mensajes
  const jitter = Math.floor(Math.random() * 3000); // 0-3s aleatorio

  if (elapsed < minDelay) {
    await sleep(minDelay - elapsed + jitter);
  }
  lastSent.set(tallerID, Date.now());
}

// ── RUTAS ──────────────────────────────────────────────────────────────────

// Health check
app.get('/', (req, res) => {
  res.json({ ok: true, service: 'TallerTech Backend', version: '1.0.0' });
});

// Estado de sesión de un taller
app.get('/status/:tallerID', async (req, res) => {
  const { tallerID } = req.params;

  if (!sessions.has(tallerID)) {
    // Intentar crear sesión
    const session = await createSession(tallerID);
    // Esperar 2 segundos para que genere el QR
    await sleep(2000);
    return res.json({
      connected: session.connected,
      qr: session.qr,
      tallerID
    });
  }

  const session = sessions.get(tallerID);
  return res.json({
    connected: session.connected,
    qr: session.connected ? null : session.qr,
    tallerID
  });
});

// Enviar mensaje
app.post('/send', async (req, res) => {
  const { tallerID, numero, mensaje } = req.body;

  if (!tallerID || !numero || !mensaje) {
    return res.status(400).json({ ok: false, error: 'Faltan campos: tallerID, numero, mensaje' });
  }

  const session = sessions.get(tallerID);

  if (!session || !session.connected) {
    return res.status(503).json({
      ok: false,
      error: 'Sesión no conectada. Escanea el QR en Configuración.',
      needsQR: true
    });
  }

  try {
    // Limpiar número: solo dígitos, agregar código país si falta
    let tel = numero.replace(/[\s\-\(\)\+]/g, '');
    if (!tel.startsWith('56') && tel.length === 9) tel = '56' + tel;
    const jid = tel + '@s.whatsapp.net';

    // Anti-ban: delay antes de enviar
    await sendWithDelay(tallerID);

    await session.sock.sendMessage(jid, { text: mensaje });

    // Log en Supabase
    await supabase.from('wsp_logs').insert({
      taller_id: tallerID,
      numero: tel,
      tipo: 'enviado',
      created_at: new Date().toISOString()
    });

    return res.json({ ok: true, numero: tel });

  } catch (err) {
    console.error(`[${tallerID}] Error al enviar:`, err.message);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Desconectar sesión (logout)
app.post('/disconnect/:tallerID', async (req, res) => {
  const { tallerID } = req.params;
  const session = sessions.get(tallerID);

  if (session) {
    await session.sock.logout();
    sessions.delete(tallerID);
  }

  res.json({ ok: true });
});

// ── RESTAURAR SESIONES ACTIVAS AL INICIAR ─────────────────────────────────
async function restoreSessions() {
  try {
    const { data } = await supabase
      .from('wsp_sessions')
      .select('taller_id')
      .eq('connected', true);

    if (data && data.length > 0) {
      console.log(`Restaurando ${data.length} sesiones activas...`);
      for (const row of data) {
        await createSession(row.taller_id);
        await sleep(1000); // Pequeño delay entre sesiones
      }
    }
  } catch (err) {
    console.error('Error restaurando sesiones:', err.message);
  }
}

// ── INICIAR SERVIDOR ──────────────────────────────────────────────────────
app.listen(PORT, async () => {
  console.log(`\n🚀 TallerTech Backend corriendo en puerto ${PORT}`);
  console.log(`📦 Supabase: ${SUPABASE_URL ? '✅ configurado' : '❌ falta SUPABASE_URL'}`);
  await restoreSessions();
});
