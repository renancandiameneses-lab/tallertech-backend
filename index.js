require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');
const QRCode = require('qrcode');
const NodeCache = require('node-cache');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*';

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
const app = express();
app.use(cors({ origin: ALLOWED_ORIGIN }));
app.use(express.json());

const sessions = new Map();
const msgRetryCache = new NodeCache();

function sleep(ms){ return new Promise(r => setTimeout(r, ms)); }
const lastSent = new Map();
async function sendWithDelay(tallerID){
  const now = Date.now();
  const last = lastSent.get(tallerID) || 0;
  const elapsed = now - last;
  const minDelay = 3000;
  const jitter = Math.floor(Math.random() * 3000);
  if(elapsed < minDelay) await sleep(minDelay - elapsed + jitter);
  lastSent.set(tallerID, Date.now());
}

async function createSession(tallerID){
  const authDir = path.join('/tmp', 'auth', tallerID);
  fs.mkdirSync(authDir, { recursive: true });

  const { default: makeWASocket, DisconnectReason, useMultiFileAuthState, fetchLatestBaileysVersion } = await import('@whiskeysockets/baileys');
  const { Boom } = await import('@hapi/boom');
  const pino = (await import('pino')).default;
  const logger = pino({ level: 'silent' });

  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version, logger, auth: state,
    msgRetryCounterCache: msgRetryCache,
    generateHighQualityLinkPreview: false,
    printQRInTerminal: false,
  });

  const sessionData = { sock, qr: null, connected: false, tallerID };
  sessions.set(tallerID, sessionData);
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;
    if(qr){
      sessionData.qr = await QRCode.toDataURL(qr);
      sessionData.connected = false;
      console.log(`[${tallerID}] QR generado`);
    }
    if(connection === 'open'){
      sessionData.connected = true;
      sessionData.qr = null;
      console.log(`[${tallerID}] WhatsApp conectado`);
      await supabase.from('wsp_sessions').upsert({ taller_id: tallerID, connected: true, updated_at: new Date().toISOString() });
    }
    if(connection === 'close'){
      sessionData.connected = false;
      const shouldReconnect = (lastDisconnect?.error instanceof Boom)
        ? lastDisconnect.error.output?.statusCode !== DisconnectReason.loggedOut : true;
      if(shouldReconnect){ setTimeout(() => createSession(tallerID), 3000); }
      else {
        sessions.delete(tallerID);
        fs.rmSync(authDir, { recursive: true, force: true });
        await supabase.from('wsp_sessions').update({ connected: false, updated_at: new Date().toISOString() }).eq('taller_id', tallerID);
      }
    }
  });
  return sessionData;
}

app.get('/', (req, res) => res.json({ ok: true, service: 'TallerTech Backend', version: '1.0.0' }));

app.get('/status/:tallerID', async (req, res) => {
  const { tallerID } = req.params;
  if(!sessions.has(tallerID)){
    const session = await createSession(tallerID);
    await sleep(2000);
    return res.json({ connected: session.connected, qr: session.qr, tallerID });
  }
  const session = sessions.get(tallerID);
  return res.json({ connected: session.connected, qr: session.connected ? null : session.qr, tallerID });
});

app.post('/send', async (req, res) => {
  const { tallerID, numero, mensaje } = req.body;
  if(!tallerID || !numero || !mensaje) return res.status(400).json({ ok: false, error: 'Faltan campos' });
  const session = sessions.get(tallerID);
  if(!session || !session.connected) return res.status(503).json({ ok: false, error: 'Sesión no conectada', needsQR: true });
  try {
    let tel = numero.replace(/[\s\-\(\)\+]/g, '');
    if(!tel.startsWith('56') && tel.length === 9) tel = '56' + tel;
    await sendWithDelay(tallerID);
    await session.sock.sendMessage(tel + '@s.whatsapp.net', { text: mensaje });
    await supabase.from('wsp_logs').insert({ taller_id: tallerID, numero: tel, tipo: 'enviado', created_at: new Date().toISOString() });
    return res.json({ ok: true, numero: tel });
  } catch(err){
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/disconnect/:tallerID', async (req, res) => {
  const session = sessions.get(req.params.tallerID);
  if(session) await session.sock.logout();
  sessions.delete(req.params.tallerID);
  res.json({ ok: true });
});

async function restoreSessions(){
  try {
    const { data } = await supabase.from('wsp_sessions').select('taller_id').eq('connected', true);
    if(data && data.length > 0){
      for(const row of data){ await createSession(row.taller_id); await sleep(1000); }
    }
  } catch(err){ console.error('Error restaurando sesiones:', err.message); }
}

app.listen(PORT, async () => {
  console.log(`TallerTech Backend en puerto ${PORT}`);
  console.log(`Supabase: ${SUPABASE_URL ? 'OK' : 'FALTA SUPABASE_URL'}`);
  await restoreSessions();
});
