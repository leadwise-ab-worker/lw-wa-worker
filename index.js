import * as baileys from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import http from 'http';
const { makeWASocket, DisconnectReason, initAuthCreds, BufferJSON, proto, fetchLatestBaileysVersion, Browsers } = baileys;
const SUPA = process.env.SUPA_URL || 'https://pyzkyadxhutrodvotczz.supabase.co';
const ANON = process.env.SUPA_ANON || 'sb_publishable_IQ1GPJQixAarCoDhjskVvw_bt3k_N0-';
const ADMIN = process.env.WA_ADMIN || '';
const KEYS = (process.env.LW_KEYS || '').split(',').map(s => s.trim()).filter(Boolean);
const log = pino({ level: 'warn' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function rpc(name, body) {
  const r = await fetch(`${SUPA}/rest/v1/rpc/${name}`, { method: 'POST', headers: { apikey: ANON, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const t = await r.text(); if (!r.ok) throw new Error(`${name} ${r.status} ${t.slice(0, 120)}`);
  try { return JSON.parse(t); } catch { return t; }
}
async function useDbAuth(k) {
  const get = async key => { const v = await rpc('wa_kv_get', { k, kk: key }); return v ? JSON.parse(v, BufferJSON.reviver) : null; };
  const set = (key, val) => rpc('wa_kv_set', { k, kk: key, v: JSON.stringify(val, BufferJSON.replacer) });
  const creds = (await get('creds')) || initAuthCreds();
  return {
    state: { creds, keys: {
      get: async (type, ids) => { const out = {}; await Promise.all(ids.map(async id => { let v = await get(`${type}-${id}`); if (type === 'app-state-sync-key' && v) v = proto.Message.AppStateSyncKeyData.fromObject(v); out[id] = v; })); return out; },
      set: async data => { const jobs = []; for (const type in data) for (const id in data[type]) { const v = data[type][id]; jobs.push(v ? set(`${type}-${id}`, v) : rpc('wa_kv_set', { k, kk: `${type}-${id}`, v: 'null' })); } await Promise.all(jobs); },
    } },
    saveCreds: () => set('creds', creds),
  };
}
class Session {
  constructor(k) { this.k = k; this.sock = null; this.status = 'idle'; this.starting = false; this.lastPub = ''; this.mode = null; }
  async pub(st, det = '', q = '', pc = '') { const sig = [st, det, q.length, pc].join('|'); if (sig === this.lastPub) return; this.lastPub = sig; try { await rpc('wa_publish', { k: this.k, st, det, q, pc }); } catch (e) { console.log('pub fail', e.message); } }
  async start(pairPhone) {
    if (this.starting || this.sock) return; this.starting = true; this.status = 'connecting';
    try {
      const { state, saveCreds } = await useDbAuth(this.k);
      const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));
      const sock = makeWASocket({ version, auth: state, logger: log, printQRInTerminal: false, browser: Browsers.macOS('Chrome'), markOnlineOnConnect: false, syncFullHistory: false });
      this.sock = sock; this.mode = pairPhone || '';
      sock.ev.on('creds.update', saveCreds);
      let pairAsked = false;
      sock.ev.on('connection.update', async u => {
        const { connection, lastDisconnect, qr } = u;
        if (qr) {
          if (pairPhone && !pairAsked && !state.creds.registered) { pairAsked = true; try { const code = await sock.requestPairingCode(pairPhone); await this.pub('needs_qr', 'pairing code', '', code); } catch (e) { await this.pub('error', 'pairing failed: ' + e.message); } }
          else if (!pairPhone) await this.pub('needs_qr', 'scan the QR', await QRCode.toDataURL(qr, { margin: 1, width: 320 }));
        }
        if (connection === 'open') { this.status = 'connected'; await this.pub('connected', 'linked: ' + (sock.user?.id || '').split(':')[0].split('@')[0]); }
        if (connection === 'close') {
          const code = lastDisconnect?.error?.output?.statusCode; this.sock = null; this.starting = false; this.status = 'idle';
          if (code === DisconnectReason.loggedOut) { await rpc('wa_kv_clear', { k: this.k }).catch(() => {}); await this.pub('not_connected', 'logged out from phone'); await rpc('wa_reset', { k: this.k }).catch(() => {}); }
          else { await this.pub('connecting', 'reconnecting'); await sleep(4000); }
        }
      });
    } catch (e) { console.log('start fail', e.message); this.sock = null; await this.pub('error', e.message); }
    this.starting = false;
  }
  async stop() { try { await this.sock?.logout(); } catch {} this.sock = null; await rpc('wa_kv_clear', { k: this.k }).catch(() => {}); this.lastPub = ''; await this.pub('not_connected', 'disconnected'); }
  async tick() {
    const cmd = await rpc('wa_cmd', { k: this.k });
    const want = cmd.pair_phone || '';
    if (cmd.want === 'connect' && this.sock && this.status !== 'connected' && this.mode !== null && this.mode !== want) { try { this.sock.ev.removeAllListeners('connection.update'); this.sock.end(undefined); } catch {} this.sock = null; this.starting = false; this.status = 'idle'; this.lastPub = ''; await sleep(1500); }
    if (cmd.want === 'connect' && !this.sock) await this.start(want);
    if (cmd.want === 'disconnect' && (this.sock || this.status !== 'idle')) { await this.stop(); this.status = 'idle'; }
    if (this.status === 'connected' && this.sock) await this.send();
  }
  async send() {
    const rows = await rpc('outbox_pull', { k: this.k, n: 1 });
    for (const r of rows) {
      if (r.channel !== 'whatsapp') { await rpc('outbox_report', { k: this.k, oid: r.id, st: 'skipped', idem_key: r.id + '-skip', err: 'channel not handled by worker' }); continue; }
      const idem = r.id + '-1';
      try {
        const jid = r.handle + '@s.whatsapp.net';
        const ex = await this.sock.onWhatsApp(jid);
        if (!ex?.[0]?.exists) { await rpc('outbox_report', { k: this.k, oid: r.id, st: 'skipped', idem_key: idem, err: 'not_on_whatsapp' }); continue; }
        await this.sock.presenceSubscribe(jid); await this.sock.sendPresenceUpdate('composing', jid);
        await sleep(3000 + Math.random() * 5000);
        await this.sock.sendMessage(jid, { text: r.body });
        await this.sock.sendPresenceUpdate('paused', jid);
        await rpc('outbox_report', { k: this.k, oid: r.id, st: 'sent', idem_key: idem, txt: r.body });
      } catch (e) { await rpc('outbox_report', { k: this.k, oid: r.id, st: 'failed', idem_key: idem, err: String(e.message).slice(0, 150) }).catch(() => {}); }
    }
  }
}
const sessions = KEYS.map(k => new Session(k));
const known = new Set(KEYS);
(async () => { for (;;) {
  if (ADMIN) { try { const ks = await rpc('wa_pending', { s: ADMIN }); for (const k of ks || []) if (!known.has(k)) { known.add(k); sessions.push(new Session(k)); console.log('new session, total', sessions.length); } } catch (e) { console.log('pending', e.message); } }
  for (const s of sessions) { try { await s.tick(); } catch (e) { console.log('tick', e.message); } }
  await sleep(6000); } })();
http.createServer((q, s) => { s.writeHead(200, { 'content-type': 'text/plain' }); s.end('leadwise-wa ok ' + sessions.map(x => x.status).join(',')); }).listen(process.env.PORT || 7860);
console.log('worker up, sessions:', sessions.length);
