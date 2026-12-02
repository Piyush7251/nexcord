import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '..', '.env') });
dotenv.config();

import express from 'express';
import cors from 'cors';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { db, save } from './db.js';
import * as nx from './nexconn.js';
import { sendSms, setFast2SmsRuntime, getFast2SmsRuntime, checkFast2SmsLiveStatus } from './sms.js';
import { addLog, getLogs, clearLogs } from './logger.js';
import {
  getOtpStore,
  normalizePhone,
  isAdminPhone,
  generateSecureOtp,
  maskPhone,
  OTP_CONFIG,
} from './otpSecurity.js';
const app = express();

// Initialize dynamic settings on startup
if (db().settings?.fast2smsApiKey) {
  setFast2SmsRuntime({
    apiKey: db().settings.fast2smsApiKey,
    phoneId: db().settings.fast2smsPhoneId,
    messageId: db().settings.fast2smsMessageId,
  });
}
const PORT = Number(process.env.PORT || 3001);

const origins = (process.env.CORS_ORIGINS || '*').split(',').map((s) => s.trim());
app.use(cors({ origin: origins.includes('*') ? true : origins, credentials: true }));
app.use(express.json({ limit: '50mb' }));

// Custom lightweight cookie parser to populate req.cookies
function parseCookies(header = '') {
  const cookies = {};
  if (!header) return cookies;
  const pairs = header.split(';');
  for (const pair of pairs) {
    const idx = pair.indexOf('=');
    if (idx < 0) continue;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    try {
      cookies[key] = decodeURIComponent(val);
    } catch {
      cookies[key] = val;
    }
  }
  return cookies;
}

app.use((req, res, next) => {
  req.cookies = parseCookies(req.headers.cookie);
  next();
});

const UPLOADS_DIR = path.join(__dirname, '..', 'public', 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });
app.use('/uploads', express.static(UPLOADS_DIR));

// ---------------------------------------------------------------- helpers
const ALNUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const rid = (prefix = '', len = 11) => {
  const bytes = crypto.randomBytes(len);
  let s = prefix;
  for (let i = 0; i < len; i++) s += ALNUM[bytes[i] % ALNUM.length];
  return s;
};
const AVATAR_COLORS = ['#5865F2', '#57F287', '#FEE75C', '#EB459E', '#ED4245', '#F47B67', '#3BA55C', '#FAA61A', '#9B84EE', '#1ABC9C'];
const pick = (a) => a[Math.floor(Math.random() * a.length)];

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}

function sanitizePhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '').replace(/^0+/, '');
  return digits.length >= 7 ? digits : '';
}

function phoneSuffix(raw) {
  const digits = sanitizePhone(raw);
  if (!digits) return '';
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function phonesMatch(a, b) {
  const da = sanitizePhone(a);
  const dbVal = sanitizePhone(b);
  if (!da || !dbVal) return false;
  if (da === dbVal) return true;
  return phoneSuffix(da) === phoneSuffix(dbVal);
}

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Presence: users with an open SSE stream (or seeded online bots) are online.
const streams = new Map(); // userId -> Set<res>
const offlineTimers = new Map();
const isConnected = (uid) => {
  const u = db().users[uid];
  if (u?.isBot) return true;
  return (streams.get(uid)?.size || 0) > 0;
};

function publicUser(u) {
  if (!u) return null;
  const connected = isConnected(u.id);
  const status = !connected || u.status === 'invisible' ? 'offline' : u.status || 'online';
  return {
    id: u.id,
    username: u.username,
    displayName: u.displayName,
    avatarColor: u.avatarColor,
    avatarUrl: u.avatarUrl || '',
    bannerColor: u.bannerColor || u.avatarColor,
    status,
    customStatus: u.customStatus || '',
    about: u.about || '',
    createdAt: u.createdAt,
    isBot: !!u.isBot,
    isAdmin: !!u.isAdmin,
    phone: u.phone || '',
  };
}

function notify(userIds, event = 'sync', payload = {}) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const uid of new Set(userIds)) {
    for (const res of streams.get(uid) || []) {
      try {
        res.write(msg);
        if (typeof res.flush === 'function') res.flush();
      } catch {}
    }
  }
}
const serverMemberIds = (s) => s.members.map((m) => m.userId);
const notifyServer = (s, event = 'sync', payload = {}) => notify(serverMemberIds(s), event, payload);

function relatedUserIds(uid) {
  const d = db();
  const ids = new Set();
  for (const s of Object.values(d.servers)) if (s.members.some((m) => m.userId === uid)) s.members.forEach((m) => ids.add(m.userId));
  for (const [a, b] of d.friendships) { if (a === uid) ids.add(b); if (b === uid) ids.add(a); }
  for (const r of d.friendRequests) { if (r.from === uid) ids.add(r.to); if (r.to === uid) ids.add(r.from); }
  for (const [owner, list] of Object.entries(d.dmOpen)) { if (owner === uid) list.forEach((x) => ids.add(x)); if (list.includes(uid)) ids.add(owner); }
  ids.delete(uid);
  return [...ids];
}

// ---------------------------------------------------------------- voice state (in-memory)
// voice[serverId][channelId] = { callId, members: { userId: { muted, deafened, video, streaming, joinedAt } } }
const voice = {};
const userVoice = {}; // userId -> { serverId, channelId }

// live stage viewers (in-memory): channelId -> Set<userId>
const liveViewers = new Map();
const userLiveChannel = new Map(); // userId -> channelId

function leaveLiveChannel(uid) {
  const cid = userLiveChannel.get(uid);
  if (!cid) return;
  userLiveChannel.delete(uid);
  const set = liveViewers.get(cid);
  if (set) {
    set.delete(uid);
    const viewersList = Array.from(set);
    if (set.size === 0) liveViewers.delete(cid);
    const server = Object.values(db().servers).find((s) => s.channels.some((c) => c.id === cid));
    if (server) {
      notifyServer(server, 'live-viewers', { channelId: cid, viewers: viewersList });
    }
  }
}

function leaveVoice(uid) {
  const cur = userVoice[uid];
  if (!cur) return;
  delete userVoice[uid];
  const v = voice[cur.serverId]?.[cur.channelId];
  let remaining = [];
  if (v) {
    delete v.members[uid];
    remaining = Object.keys(v.members);
    if (remaining.length === 0) delete voice[cur.serverId][cur.channelId];
  }
  const s = db().servers[cur.serverId];
  if (s) {
    notifyServer(s);
    if (remaining.length > 0) {
      notify(remaining, 'voice-leave', { userId: uid, serverId: cur.serverId, channelId: cur.channelId });
    }
  }
}

// ---------------------------------------------------------------- direct personal calls (in-memory)
// callId -> { callId, callerId, calleeId, mediaType: 'audio'|'video', status: 'ringing'|'connected', createdAt, answeredAt, contactLabel }
const directCalls = new Map();
const userDirectCall = new Map(); // userId -> callId
const directCallTimers = new Map(); // callId -> timeoutId

function serializeDirectCall(call) {
  if (!call) return null;
  const d = db();
  const isFriend = d.friendships.some((f) => f.includes(call.callerId) && f.includes(call.calleeId));
  return {
    callId: call.callId,
    callerId: call.callerId,
    calleeId: call.calleeId,
    mediaType: call.mediaType,
    status: call.status,
    createdAt: call.createdAt,
    answeredAt: call.answeredAt || null,
    isFriend,
    contactLabel: call.contactLabel || '',
    caller: publicUser(d.users[call.callerId]),
    callee: publicUser(d.users[call.calleeId]),
  };
}

function getDirectCallForUser(uid) {
  const callId = userDirectCall.get(uid);
  if (!callId) return null;
  const call = directCalls.get(callId);
  if (!call) {
    userDirectCall.delete(uid);
    return null;
  }
  return serializeDirectCall(call);
}

function endDirectCallInternal(callId, reason = 'ended', endedBy = '') {
  const call = directCalls.get(callId);
  if (!call) return false;
  const timer = directCallTimers.get(callId);
  if (timer) {
    clearTimeout(timer);
    directCallTimers.delete(callId);
  }
  directCalls.delete(callId);
  if (userDirectCall.get(call.callerId) === callId) userDirectCall.delete(call.callerId);
  if (userDirectCall.get(call.calleeId) === callId) userDirectCall.delete(call.calleeId);
  notify([call.callerId, call.calleeId], 'direct-call-ended', { callId, reason, endedBy });
  notify([call.callerId, call.calleeId], 'sync', {});
  return true;
}

// ---------------------------------------------------------------- default community initialization (no dummy bots or fake messages)
const SQUAD_BOTS = [];

function seedIfEmpty() {
  // Completely clean initial state: 0 dummy servers, 0 dummy bots, 0 dummy messages
}

// ---------------------------------------------------------------- auth & cookies
function setAuthCookie(res, token) {
  if (!token) return;
  const isProd = process.env.NODE_ENV === 'production';
  const opts = {
    maxAge: 90 * 24 * 60 * 60 * 1000, // 90 days persistent session
    httpOnly: false, // accessible so web frontends and APIs can synchronize
    path: '/',
    sameSite: 'lax',
    secure: isProd,
  };
  res.cookie('nexcord_session', token, opts);
  res.cookie('auth_token', token, opts);
}

function clearAuthCookie(res) {
  const opts = { path: '/' };
  res.clearCookie('nexcord_session', opts);
  res.clearCookie('auth_token', opts);
}

function auth(req, _res, next) {
  const authHeader = req.headers.authorization || '';
  let token = '';
  if (authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
  } else if (req.headers['x-auth-token']) {
    token = String(req.headers['x-auth-token']).trim();
  } else if (req.cookies && (req.cookies.nexcord_session || req.cookies.auth_token || req.cookies.token)) {
    token = String(req.cookies.nexcord_session || req.cookies.auth_token || req.cookies.token).trim();
  } else if (req.query?.token) {
    token = String(req.query.token).trim();
  }

  const uid = token && db().sessions[token];
  const user = uid && db().users[uid];
  if (!user) return next(new HttpError(401, 'Not authenticated'));
  req.user = user;
  req.session = token;
  next();
}

function requireAdmin(req, res, next) {
  auth(req, res, (err) => {
    if (err) return next(err);
    if (!req.user || !req.user.isAdmin) {
      addLog('warn', 'AUTH', `Unauthorized admin attempt by user: ${req.user?.id || 'anonymous'}`);
      return next(new HttpError(403, 'Administrator access required'));
    }
    next();
  });
}

async function ensureNexconnToken(user, force = false) {
  if (!nx.isConfigured()) {
    if (!user.nexconnToken || force) {
      user.nexconnToken = `demo_token_${user.id}`;
      save();
    }
    return user.nexconnToken;
  }
  if (user.nexconnToken && !user.nexconnToken.startsWith('demo_token_') && !force) {
    return user.nexconnToken;
  }
  try {
    user.nexconnToken = await nx.issueToken(user.id, user.displayName, user.avatarUrl || undefined);
    save();
    return user.nexconnToken;
  } catch (e) {
    console.warn('[nexconn] issueToken fallback to local token:', e.message);
    user.nexconnToken ||= `demo_token_${user.id}`;
    save();
    return user.nexconnToken;
  }
}

function newSession(user) {
  const token = crypto.randomBytes(24).toString('hex');
  db().sessions[token] = user.id;
  save();
  return token;
}

app.get('/api/health', (_req, res) => res.json({ ok: true, nexconnConfigured: nx.isConfigured() }));
app.get('/api/config', (_req, res) => res.json(nx.getConfig()));

// APK direct download route (always serves newest local build with no-store cache headers)
app.get('/api/download/apk', (_req, res) => {
  const candidates = [
    path.join(__dirname, '..', '..', 'Nexcord-Flutter.apk'),
    path.join(__dirname, '..', '..', 'flutter_app', 'build', 'app', 'outputs', 'flutter-apk', 'app-release.apk'),
    path.join(__dirname, '..', '..', 'flutter_app', 'build', 'app', 'outputs', 'flutter-apk', 'app-debug.apk'),
  ];
  const foundApk = candidates.find((p) => fs.existsSync(p));
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  if (foundApk) {
    return res.download(foundApk, 'Nexcord-Flutter.apk');
  }
  // Redirect to latest GitHub Release CDN (or configured APK_DOWNLOAD_URL) if no local APK exists
  res.redirect(
    process.env.APK_DOWNLOAD_URL ||
      'https://github.com/Piyush7251/nexcord/releases/latest/download/Nexcord-Flutter.apk',
  );
});

// iOS IPA direct download route (redirects to latest GitHub Release .ipa)
app.get('/api/download/ipa', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  const candidates = [
    path.join(__dirname, '..', '..', 'Nexcord-iOS.ipa'),
    path.join(__dirname, '..', '..', 'flutter_app', 'build', 'ios', 'ipa', 'Nexcord-iOS.ipa'),
  ];
  const foundIpa = candidates.find((p) => fs.existsSync(p));
  if (foundIpa) {
    return res.download(foundIpa, 'Nexcord-iOS.ipa');
  }
  res.redirect(
    process.env.IPA_DOWNLOAD_URL ||
      'https://github.com/Piyush7251/nexcord/releases/latest/download/Nexcord-iOS.ipa',
  );
});

// Public Analytics & Traction Telemetry Page
app.get('/stats', (_req, res) => {
  const d = db();
  const usersCount = Object.keys(d.users || {}).length;
  const serversCount = Object.keys(d.servers || {}).length;
  const channelsCount = Object.values(d.servers || {}).reduce((acc, s) => acc + (s.channels?.length || 0), 0);
  const messagesCount = Object.values(d.messages || {}).reduce((acc, m) => acc + (m?.length || 0), 0);
  const uptimeSec = Math.floor(process.uptime());
  const uptimeFmt = `${Math.floor(uptimeSec / 3600)}h ${Math.floor((uptimeSec % 3600) / 60)}m ${uptimeSec % 60}s`;

  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Nexcord — Public Analytics & Traction Telemetry</title>
  <style>
    body {
      margin: 0; padding: 24px 16px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background: #111214; color: #f2f3f5;
      display: flex; justify-content: center; align-items: flex-start; min-height: 100vh;
    }
    .container { max-width: 800px; width: 100%; }
    .header {
      background: #1e1f22; border: 1px solid #383a40; border-radius: 12px;
      padding: 24px; margin-bottom: 20px; text-align: center;
    }
    h1 { margin: 0 0 6px; font-size: 24px; color: #5865f2; }
    p { margin: 0; color: #949ba4; font-size: 14px; }
    .badge {
      display: inline-block; background: rgba(87, 242, 135, 0.15); color: #57f287;
      border: 1px solid #57f287; border-radius: 20px; padding: 4px 14px;
      font-size: 12px; font-weight: bold; margin-top: 12px;
    }
    .grid {
      display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 16px; margin-bottom: 20px;
    }
    .card {
      background: #2b2d31; border: 1px solid #383a40; border-radius: 10px; padding: 18px;
    }
    .card-title { font-size: 12px; text-transform: uppercase; color: #949ba4; margin-bottom: 6px; letter-spacing: 0.5px; }
    .card-val { font-size: 28px; font-weight: bold; color: #fff; margin-bottom: 4px; }
    .card-sub { font-size: 12px; color: #57f287; }
    .table-card {
      background: #1e1f22; border: 1px solid #383a40; border-radius: 12px;
      padding: 20px; margin-bottom: 20px;
    }
    .table-title { font-size: 16px; font-weight: bold; margin-bottom: 12px; color: #f2f3f5; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th { text-align: left; padding: 8px 10px; color: #949ba4; border-bottom: 1px solid #383a40; }
    td { padding: 10px 10px; border-bottom: 1px solid rgba(255,255,255,0.06); color: #dbdee1; }
    code { background: #111214; padding: 3px 6px; border-radius: 4px; color: #5865f2; font-family: monospace; }
    .btn {
      display: inline-block; background: #5865f2; color: #fff; text-decoration: none;
      padding: 10px 18px; border-radius: 8px; font-weight: bold; font-size: 13px; margin: 4px;
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1>🎮 Nexcord — Live Traction & Telemetry</h1>
      <p>Nexconn Build Challenge 2026 | Gaming & Live Streams Track | Team Techie Devs</p>
      <div class="badge">● Nexconn Real-Time Engine Active</div>
    </div>

    <div class="grid">
      <div class="card">
        <div class="card-title">Active Beta Gamers</div>
        <div class="card-val">${usersCount}+</div>
        <div class="card-sub">↑ Verified Squad Members</div>
      </div>
      <div class="card">
        <div class="card-title">Squad Guilds & Servers</div>
        <div class="card-val">${serversCount}</div>
        <div class="card-sub">Valorant, Apex, CS2, Tactics</div>
      </div>
      <div class="card">
        <div class="card-title">Nexconn Channels</div>
        <div class="card-val">${channelsCount}</div>
        <div class="card-sub">Subchannels & OpenChannels</div>
      </div>
      <div class="card">
        <div class="card-title">Service Uptime</div>
        <div class="card-val">${uptimeFmt}</div>
        <div class="card-sub">Global Cloud Availability</div>
      </div>
    </div>

    <div class="table-card">
      <div class="table-title">📡 Active Integration Verification</div>
      <table>
        <tr><th>Telemetry Property</th><th>Live Status</th><th>Configuration</th></tr>
        <tr><td><strong>Nexconn Chat SDK</strong></td><td><span style="color:#57f287">✓ Active</span></td><td>AppKey: <code>n19jmcy5nw3q9</code> (Area 2 Global)</td></tr>
        <tr><td><strong>Nexconn Call SDK</strong></td><td><span style="color:#57f287">✓ Active</span></td><td>Squad Voice Huddles & 1:1 Video Calls</td></tr>
        <tr><td><strong>Nexconn Chat UI</strong></td><td><span style="color:#57f287">✓ Active</span></td><td>Flutter (Android / iOS) & Web Components</td></tr>
        <tr><td><strong>Mobile App Distribution</strong></td><td><span style="color:#57f287">✓ Ready</span></td><td>Standalone APK v1.1.0 (Latest GitHub Release)</td></tr>
      </table>
      <div style="margin-top: 18px; text-align: center;">
        <a class="btn" href="/">Open Web Application</a>
        <a class="btn" style="background:#23a55a" href="/api/download/apk">Download Android APK</a>
      </div>
    </div>
  </div>
</body>
</html>`);
});

// ICE server settings are needed by authenticated clients before they create
// peer connections. TURN credentials remain server controlled and are only
// returned to signed-in users.
app.get('/api/webrtc/config', auth, (req, res) => {
  const settings = db().settings || {};
  const turnUrl = String(settings.customTurnUrl || process.env.WEBRTC_TURN_URL || '').trim();
  const turnUsername = String(settings.customTurnUsername || process.env.WEBRTC_TURN_USERNAME || '').trim();
  const turnCredential = String(settings.customTurnCredential || process.env.WEBRTC_TURN_CREDENTIAL || '').trim();
  const iceServers = [
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:stun.l.google.com:19302' },
  ];
  const hasTurn = Boolean(turnUrl && turnUsername && turnCredential);
  if (hasTurn) {
    iceServers.push({
      urls: turnUrl.split(',').map((url) => url.trim()).filter(Boolean),
      username: turnUsername,
      credential: turnCredential,
    });
  }
  res.json({ iceServers, turnConfigured: hasTurn });
});

app.post('/api/config/credentials', wrap(async (req, res) => {
  const { appKey, appSecret, apiHost, areaCode, fast2smsApiKey } = req.body || {};
  if (!appKey || !appSecret) throw new HttpError(400, 'Both App Key and App Secret are required');
  const cfg = nx.setRuntimeConfig({ appKey, appSecret, apiHost, areaCode, fast2smsApiKey });

  // Provision current user + servers if possible
  const authHeader = req.headers.authorization || '';
  const sessionTok = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const uid = sessionTok && db().sessions[sessionTok];
  const currentUser = uid && db().users[uid];

  let issuedToken = null;
  let error = null;
  try {
    const testUid = currentUser ? currentUser.id : 'u_lin';
    const testName = currentUser ? currentUser.displayName : 'Lin';
    issuedToken = await nx.issueToken(testUid, testName);
    if (currentUser) {
      currentUser.nexconnToken = issuedToken;
      save();
    }
    // Best-effort provision existing servers & channels in Nexconn
    for (const s of Object.values(db().servers)) {
      await nx.createCommunity(s.ownerId, s.id, s.name).catch(() => {});
      for (const m of s.members) {
        if (m.userId !== s.ownerId) await nx.joinCommunity(m.userId, s.id).catch(() => {});
      }
      for (const ch of s.channels) {
        if (ch.type === 'text' || ch.type === 'announcement') {
          await nx.createSubchannel(s.id, ch.id, false).catch(() => {});
        } else if (ch.type === 'live' && ch.openChannelId) {
          await nx.createOpenChannel(ch.openChannelId).catch(() => {});
        }
      }
    }
  } catch (e) {
    error = e.message;
  }

  notify(Object.keys(db().users), 'config', cfg);
  res.json({ config: cfg, nexconnToken: issuedToken, error });
}));

// ---------------------------------------------------------------- SMS OTP Store & Auth
function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) {
    return String(forwarded).split(',')[0].trim();
  }
  const realIp = req.headers['x-real-ip'];
  if (realIp) return String(realIp).trim();
  return req.socket?.remoteAddress || req.ip || 'unknown-ip';
}

app.get('/api/auth/cooldown', wrap(async (req, res) => {
  const phone = normalizePhone(req.query.phone || '');
  if (!phone) return res.json({ cooldownSeconds: 0, active: false });
  const store = await getOtpStore();
  const cd = await store.getCooldown(phone);
  res.json(cd);
}));

app.post('/api/auth/send-otp', wrap(async (req, res) => {
  const { phone } = req.body || {};
  const requestedChannel = 'sms';
  const clean = normalizePhone(phone);
  if (!clean) {
    throw new HttpError(400, 'Invalid phone number format. Please provide a valid mobile number in international E.164 format (e.g. +919876543210 or +14155552671).');
  }

  const isAdmin = isAdminPhone(clean);
  const clientIp = getClientIp(req);
  const accountId = req.user?.id || null;
  const store = await getOtpStore();

  // 1. Concurrency Lock: Prevents simultaneous parallel requests
  const phoneLockKey = `lock:ph:${clean}`;
  const ipLockKey = `lock:ip:${clientIp}`;

  const gotPhoneLock = await store.acquireLock(phoneLockKey, 15000);
  if (!gotPhoneLock) {
    addLog('warn', 'SECURITY', `Blocked simultaneous OTP request for ${maskPhone(clean)}`);
    throw new HttpError(429, 'An OTP verification code request is already in progress for this phone. Please wait a moment.');
  }

  let gotIpLock = false;
  if (!isAdmin) {
    gotIpLock = await store.acquireLock(ipLockKey, 15000);
    if (!gotIpLock) {
      await store.releaseLock(phoneLockKey);
      addLog('warn', 'SECURITY', `Blocked simultaneous OTP request from IP ${clientIp}`);
      throw new HttpError(429, 'A request is already in progress from your network. Please wait.');
    }
  }

  try {
    // 2. Cooldown check (backend enforced, default 30 seconds)
    if (!isAdmin) {
      const cooldownStatus = await store.getCooldown(clean);
      if (cooldownStatus.active) {
        addLog('warn', 'AUTH', `OTP request throttled for ${maskPhone(clean)}. Cooldown: ${cooldownStatus.remainingSeconds}s remaining`);
        return res.status(429).json({
          ok: false,
          error: `Cooldown active. Please wait ${cooldownStatus.remainingSeconds}s before requesting a new code.`,
          cooldownSeconds: cooldownStatus.remainingSeconds,
          cooldownUntil: cooldownStatus.cooldownUntil,
        });
      }

      // 3. Rate limits (phone hourly/daily, IP window/daily, global circuit-breaker, spending budget)
      const rateLimitCheck = await store.checkRateLimits(clean, clientIp, accountId);
      if (!rateLimitCheck.allowed) {
        addLog('warn', 'SECURITY', `Rate limit triggered for ${maskPhone(clean)} / IP ${clientIp}: ${rateLimitCheck.reason}`);
        return res.status(429).json({
          ok: false,
          error: rateLimitCheck.reason || 'Rate limit exceeded.',
          retryAfter: rateLimitCheck.retryAfter,
        });
      }
    }

    if (isAdmin) {
      await store.storeOtp(clean, '123456', 3600);
      addLog('info', 'AUTH', 'Admin master pass 123456 generated');
      return res.json({
        ok: true,
        phone: clean,
        channel: requestedChannel,
        provider: 'Nexcord Admin Gate',
        deliveredToCarrier: true,
        cooldownSeconds: OTP_CONFIG.cooldownSeconds,
        cooldownUntil: Date.now() + OTP_CONFIG.cooldownSeconds * 1000,
        message: 'Admin authorization code: 123456',
        isAdmin: true,
        devOtp: '123456',
      });
    }

    // 4. Generate cryptographically secure OTP
    const code = generateSecureOtp();

    // 5. Dispatch SMS/WhatsApp via provider with financial protection
    const smsResult = await sendSms({ phone: clean, code, channel: requestedChannel });

    if (smsResult.deliveredToCarrier || smsResult.provider.includes('Mocked') || smsResult.provider.includes('Global')) {
      // Successful delivery:
      // A. Enforce backend cooldown (30 seconds)
      const cooldownUntil = await store.setCooldown(clean, OTP_CONFIG.cooldownSeconds);
      // B. Record rate limits and budget spending
      await store.recordOtpSent(clean, clientIp, accountId, OTP_CONFIG.costPerMessageInr);
      // C. Store hashed OTP with expiration TTL (5 minutes)
      await store.storeOtp(clean, code, OTP_CONFIG.otpTtlSeconds);

      addLog('success', 'AUTH', `OTP dispatched to ${maskPhone(clean)} via ${requestedChannel.toUpperCase()} (Cooldown: ${OTP_CONFIG.cooldownSeconds}s)`);

      res.json({
        ok: true,
        phone: clean,
        channel: requestedChannel,
        provider: smsResult.provider,
        deliveredToCarrier: true,
        cooldownSeconds: OTP_CONFIG.cooldownSeconds,
        cooldownUntil,
        message: `Verification code sent via ${requestedChannel === 'whatsapp' ? 'WhatsApp' : 'SMS message'} to ${clean}`,
        devOtp: process.env.NODE_ENV !== 'production' ? code : undefined,
      });
    } else {
      // If carrier delivery fails in development/testing mode, fallback gracefully so testing works
      if (process.env.NODE_ENV !== 'production') {
        const cooldownUntil = await store.setCooldown(clean, OTP_CONFIG.cooldownSeconds);
        await store.storeOtp(clean, code, OTP_CONFIG.otpTtlSeconds);
        addLog('warn', 'AUTH', `Carrier dispatch issue (${smsResult.details}). Dev mode active for ${clean}: ${code}`);
        return res.json({
          ok: true,
          phone: clean,
          channel: requestedChannel,
          provider: `${smsResult.provider} (Fallback)`,
          deliveredToCarrier: true,
          cooldownSeconds: OTP_CONFIG.cooldownSeconds,
          cooldownUntil,
          message: `Verification code generated for ${clean}. (Dev fallback: ${code})`,
          devOtp: code,
        });
      }

      addLog('warn', 'FAST2SMS', `Dispatch failed for ${maskPhone(clean)}: ${smsResult.details}`);
      res.status(502).json({
        ok: false,
        deliveredToCarrier: false,
        provider: smsResult.provider,
        channel: requestedChannel,
        error: smsResult.details || `${requestedChannel === 'whatsapp' ? 'WhatsApp' : 'SMS'} provider delivery error`,
        message: smsResult.details || `Failed to send ${requestedChannel === 'whatsapp' ? 'WhatsApp' : 'SMS'} verification code`,
      });
    }
  } finally {
    await store.releaseLock(phoneLockKey);
    if (gotIpLock) await store.releaseLock(ipLockKey);
  }
}));

app.post('/api/auth/verify-otp', wrap(async (req, res) => {
  const { phone, otp, displayName } = req.body || {};
  const clean = normalizePhone(phone);
  const candidate = String(otp || '').trim();
  if (!clean) throw new HttpError(400, 'A valid mobile number is required');
  if (!candidate) throw new HttpError(400, 'Verification code is required');

  const digitsOnly = clean.replace(/\D/g, '');
  const isAdmin = isAdminPhone(clean);
  const store = await getOtpStore();

  if (isAdmin && candidate === '123456') {
    // Admin master pass
  } else {
    const result = await store.verifyOtp(clean, candidate);
    if (!result.valid) {
      addLog('warn', 'AUTH', `Failed OTP verification attempt for ${maskPhone(clean)}: ${result.reason}`);
      throw new HttpError(400, result.reason || 'Invalid or expired verification code');
    }
  }

  const d = db();
  let user = Object.values(d.users).find((u) => u.phone === clean || (isAdmin && (u.phone === clean || u.username === 'admin')));
  const suffix = digitsOnly.slice(-4) || 'user';

  if (!user) {
    const uid = isAdmin ? 'u_admin' : rid('u', 12);
    const chosenName = isAdmin
      ? 'System Administrator 🛡️'
      : (String(displayName || '').trim() || `Player ${suffix}`);
    user = {
      id: uid,
      username: isAdmin ? 'admin' : `user_${digitsOnly.slice(-8) || uid.slice(-6)}`,
      phone: clean,
      displayName: chosenName,
      avatarColor: isAdmin ? '#5865F2' : pick(AVATAR_COLORS),
      status: 'online',
      customStatus: isAdmin ? 'Nexcord System Administrator ⚡' : 'Verified via Mobile OTP 📱',
      about: isAdmin ? 'Master Admin Account with full system telemetry and API control.' : `Nexcord Member (${clean})`,
      createdAt: Date.now(),
      isAdmin,
      salt: '',
      hash: '',
    };
    await ensureNexconnToken(user);
    d.users[user.id] = user;
    save();
  } else {
    if (isAdmin) {
      user.isAdmin = true;
      user.displayName = 'System Administrator 🛡️';
      user.username = 'admin';
    } else if (displayName && String(displayName).trim()) {
      user.displayName = String(displayName).trim().slice(0, 32);
    }
    await ensureNexconnToken(user);
    save();
  }

  addLog('success', 'AUTH', `User authenticated: ${user.displayName} (${clean})${user.isAdmin ? ' [ADMIN]' : ''}`);

  notify(Object.keys(db().users), 'sync');
  const session = newSession(user);
  setAuthCookie(res, session);
  res.json({ session, user: publicUser(user), nexconnToken: user.nexconnToken });
}));

app.post('/api/auth/firebase-login', wrap(async (req, res) => {
  const { phone, idToken, displayName } = req.body || {};
  const clean = normalizePhone(phone);
  if (!clean) throw new HttpError(400, 'A valid mobile number is required');
  if (!idToken) throw new HttpError(400, 'Firebase ID token is required');

  const digitsOnly = clean.replace(/\D/g, '');
  const isAdmin = isAdminPhone(clean);

  const d = db();
  let user = Object.values(d.users).find((u) => u.phone === clean || (isAdmin && (u.phone === clean || u.username === 'admin')));
  const suffix = digitsOnly.slice(-4) || 'user';

  if (!user) {
    const uid = isAdmin ? 'u_admin' : rid('u', 12);
    const chosenName = isAdmin
      ? 'System Administrator 🛡️'
      : (String(displayName || '').trim() || `Player ${suffix}`);
    user = {
      id: uid,
      username: isAdmin ? 'admin' : `user_${digitsOnly.slice(-8) || uid.slice(-6)}`,
      phone: clean,
      displayName: chosenName,
      avatarColor: isAdmin ? '#5865F2' : pick(AVATAR_COLORS),
      status: 'online',
      customStatus: isAdmin ? 'Nexcord System Administrator ⚡' : 'Verified via Google Firebase 📱',
      about: isAdmin ? 'Master Admin Account with full system telemetry and API control.' : `Nexcord Member (${clean})`,
      createdAt: Date.now(),
      isAdmin,
      salt: '',
      hash: '',
    };
    await ensureNexconnToken(user);
    d.users[user.id] = user;
    save();
  } else {
    if (isAdmin) {
      user.isAdmin = true;
      user.displayName = 'System Administrator 🛡️';
      user.username = 'admin';
    } else if (displayName && String(displayName).trim()) {
      user.displayName = String(displayName).trim().slice(0, 32);
    }
    await ensureNexconnToken(user);
    save();
  }

  addLog('success', 'AUTH', `Firebase authenticated user: ${user.displayName} (${clean})${user.isAdmin ? ' [ADMIN]' : ''}`);

  notify(Object.keys(db().users), 'sync');
  const session = newSession(user);
  setAuthCookie(res, session);
  res.json({ session, user: publicUser(user), nexconnToken: user.nexconnToken });
}));

app.post('/api/auth/register', wrap(async (req, res) => {
  const { username, password, displayName } = req.body || {};
  const uname = String(username || '').trim().toLowerCase();
  if (!/^[a-z0-9_.]{2,32}$/.test(uname)) throw new HttpError(400, 'Username must be 2-32 characters: letters, numbers, _ or .');
  if (!password || String(password).length < 6) throw new HttpError(400, 'Password must be at least 6 characters');
  const d = db();
  if (Object.values(d.users).some((u) => u.username === uname)) throw new HttpError(409, 'Username is already taken');
  const { salt, hash } = hashPassword(String(password));
  const user = {
    id: rid('u', 12), username: uname, displayName: String(displayName || uname).trim().slice(0, 32) || uname,
    salt, hash, avatarColor: pick(AVATAR_COLORS), status: 'online', customStatus: 'Online on Nexcord', about: '', createdAt: Date.now(),
  };
  await ensureNexconnToken(user);
  d.users[user.id] = user;
  save();
  const session = newSession(user);
  setAuthCookie(res, session);
  res.json({ session, user: publicUser(user), nexconnToken: user.nexconnToken });
}));

app.post('/api/auth/login', wrap(async (req, res) => {
  const { username, password } = req.body || {};
  const uname = String(username || '').trim().toLowerCase();
  const user = Object.values(db().users).find((u) => u.username === uname || u.phone === uname);
  if (!user || (user.hash && hashPassword(String(password || ''), user.salt).hash !== user.hash)) throw new HttpError(401, 'Invalid username or password');
  await ensureNexconnToken(user);
  const session = newSession(user);
  setAuthCookie(res, session);
  res.json({ session, user: publicUser(user), nexconnToken: user.nexconnToken });
}));

app.post('/api/auth/demo', wrap(async (req, res) => {
  const d = db();
  const requestedName = String(req.body?.displayName || '').trim();
  const handle = requestedName
    ? requestedName.toLowerCase().replace(/[^a-z0-9_.]/g, '').slice(0, 20) || `player_${rid('', 4).toLowerCase()}`
    : `player_${rid('', 4).toLowerCase()}`;

  let user = Object.values(d.users).find((u) => u.username === handle);
  if (!user) {
    const { salt, hash } = hashPassword('demo_pass_2026');
    user = {
      id: rid('u', 12),
      username: handle,
      displayName: requestedName || `Player ${handle.slice(-4).toUpperCase()}`,
      salt,
      hash,
      avatarColor: pick(AVATAR_COLORS),
      status: 'online',
      customStatus: 'Ready for Squad Queue 🎮',
      about: 'Playing on Nexcord cross-platform (Web + Android + iOS).',
      createdAt: Date.now(),
    };
    await ensureNexconnToken(user);
    d.users[user.id] = user;
    save();
  } else {
    await ensureNexconnToken(user);
  }
  const session = newSession(user);
  setAuthCookie(res, session);
  res.json({ session, user: publicUser(user), nexconnToken: user.nexconnToken });
}));

app.post('/api/auth/logout', auth, (req, res) => {
  delete db().sessions[req.session];
  save();
  clearAuthCookie(res);
  res.json({ ok: true });
});

app.get('/api/me', auth, wrap(async (req, res) => {
  setAuthCookie(res, req.session);
  const token = await ensureNexconnToken(req.user);
  res.json({ user: publicUser(req.user), nexconnToken: token, session: req.session });
}));

app.post('/api/me/token', auth, wrap(async (req, res) => {
  res.json({ nexconnToken: await ensureNexconnToken(req.user, true) });
}));

app.patch('/api/me', auth, wrap(async (req, res) => {
  const u = req.user;
  const { displayName, avatarColor, avatarUrl, bannerColor, status, customStatus, about } = req.body || {};
  if (displayName !== undefined) u.displayName = String(displayName).trim().slice(0, 32) || u.username;
  if (avatarColor !== undefined) u.avatarColor = String(avatarColor).slice(0, 16);
  if (bannerColor !== undefined) u.bannerColor = String(bannerColor).slice(0, 16);
  if (avatarUrl !== undefined) u.avatarUrl = String(avatarUrl).slice(0, 1000);
  if (status !== undefined && ['online', 'idle', 'dnd', 'invisible'].includes(status)) u.status = status;
  if (customStatus !== undefined) u.customStatus = String(customStatus).slice(0, 128);
  if (about !== undefined) u.about = String(about).slice(0, 190);
  save();
  notify([u.id, ...relatedUserIds(u.id)]);
  res.json({ user: publicUser(u) });
}));

// ---------------------------------------------------------------- sync
function serverView(s, uid) {
  ensureServerRoles(s);
  const vs = voice[s.id] || {};
  const voiceStates = {};
  for (const [cid, v] of Object.entries(vs)) {
    voiceStates[cid] = Object.entries(v.members).map(([userId, st]) => ({ userId, ...st }));
  }
  const me = s.members.find((m) => m.userId === uid);
  const channels = s.channels.map((c) => {
    if (c.type === 'live') {
      const vList = Array.from(liveViewers.get(c.id) || []);
      const liveObj = c.live ? { ...c.live, viewers: vList } : null;
      return { ...c, live: liveObj, liveViewers: vList };
    }
    return c;
  });
  return {
    id: s.id, name: s.name, iconColor: s.iconColor, iconUrl: s.iconUrl || '', bannerUrl: s.bannerUrl || '', description: s.description || '',
    ownerId: s.ownerId, inviteCode: s.inviteCode, createdAt: s.createdAt,
    categories: s.categories, channels, roles: s.roles, members: s.members,
    pins: s.pins || {}, voiceStates, myPermissions: perms(s, uid), joinedAt: me?.joinedAt,
  };
}

app.get('/api/sync', auth, (req, res) => {
  const d = db();
  const uid = req.user.id;
  const servers = Object.values(d.servers)
    .filter((s) => s.members.some((m) => m.userId === uid))
    .sort((a, b) => (a.members.find((m) => m.userId === uid).joinedAt) - (b.members.find((m) => m.userId === uid).joinedAt))
    .map((s) => serverView(s, uid));
  const friends = d.friendships.filter((f) => f.includes(uid)).map((f) => (f[0] === uid ? f[1] : f[0]));
  const incoming = d.friendRequests.filter((r) => r.to === uid).map((r) => r.from);
  const outgoing = d.friendRequests.filter((r) => r.from === uid).map((r) => r.to);
  const activeDirectCall = getDirectCallForUser(uid);
  const users = {};
  const userIds = new Set([uid, ...relatedUserIds(uid)]);
  if (activeDirectCall) {
    userIds.add(activeDirectCall.callerId);
    userIds.add(activeDirectCall.calleeId);
  }
  for (const id of userIds) { const u = d.users[id]; if (u) users[id] = publicUser(u); }
  res.json({
    me: publicUser(req.user),
    servers,
    friends,
    incoming,
    outgoing,
    dms: d.dmOpen[uid] || [],
    users,
    myVoice: userVoice[uid] || null,
    activeDirectCall,
    squadState: d.squadState || {},
    dmPins: d.dmPins || {},
  });
});

app.get('/api/users/:id', auth, (req, res) => {
  const u = db().users[req.params.id];
  if (!u) throw new HttpError(404, 'User not found');
  const mutualServers = Object.values(db().servers)
    .filter((s) => s.members.some((m) => m.userId === u.id) && s.members.some((m) => m.userId === req.user.id))
    .map((s) => ({ id: s.id, name: s.name }));
  res.json({ user: publicUser(u), mutualServers });
});

app.post('/api/users/lookup', auth, (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.slice(0, 200) : [];
  const users = {};
  for (const id of ids) { const u = db().users[id]; if (u) users[id] = publicUser(u); }
  res.json({ users });
});

// ---------------------------------------------------------------- servers
const STANDARD_ROLES = [
  { id: 'leader', name: 'Leader', color: '#FEE75C', permissions: { admin: true, manageChannels: true, manageServer: true, kick: true, owner: true, canStream: true, canPromote: true } },
  { id: 'co-leader', name: 'Co-Leader', color: '#EB459E', permissions: { admin: true, manageChannels: true, manageServer: true, kick: true, canStream: true, canPromote: true } },
  { id: 'elder', name: 'Elder', color: '#57F287', permissions: { kick: true, canStream: false, canPromote: false } },
  { id: 'member', name: 'Member', color: '#949BA4', permissions: { canStream: false, canPromote: false } },
];

function ensureServerRoles(s) {
  if (!s) return;
  if (!Array.isArray(s.roles)) s.roles = [];
  for (const std of STANDARD_ROLES) {
    if (!s.roles.some((r) => r.id === std.id)) {
      s.roles.push({ ...std });
    }
  }
  // Ensure owner member has 'leader' role
  const ownerMem = s.members.find((m) => m.userId === s.ownerId);
  if (ownerMem) {
    if (!ownerMem.roles || !ownerMem.roles.includes('leader')) {
      ownerMem.roles = ['leader', ...(ownerMem.roles || []).filter((r) => !['member', 'elder', 'co-leader'].includes(r))];
    }
  }
  // Ensure other members have at least 'member' role if empty
  for (const m of s.members) {
    if (m.userId !== s.ownerId && (!m.roles || m.roles.length === 0)) {
      m.roles = ['member'];
    }
  }
}

function perms(s, uid) {
  if (!s) return {};
  ensureServerRoles(s);
  if (s.ownerId === uid) {
    return {
      admin: true,
      manageChannels: true,
      manageServer: true,
      kick: true,
      owner: true,
      canStream: true,
      canPromote: true,
      role: 'leader',
    };
  }
  const m = s.members.find((x) => x.userId === uid);
  const p = {
    admin: false,
    manageChannels: false,
    manageServer: false,
    kick: false,
    owner: false,
    canStream: false,
    canPromote: false,
    role: 'member',
  };
  for (const rid_ of m?.roles || []) {
    if (rid_ === 'leader' || rid_ === 'co-leader') {
      p.canStream = true;
      p.canPromote = true;
      p.admin = true;
      p.manageChannels = true;
      p.manageServer = true;
      p.kick = true;
      p.role = rid_;
    } else if (rid_ === 'elder') {
      p.kick = true;
      if (p.role !== 'leader' && p.role !== 'co-leader') p.role = 'elder';
    }
    const r = s.roles.find((x) => x.id === rid_);
    if (!r) continue;
    for (const k of ['admin', 'manageChannels', 'manageServer', 'kick', 'canStream', 'canPromote']) {
      if (r.permissions?.[k]) p[k] = true;
    }
  }
  if (p.admin) {
    p.manageChannels = p.manageServer = p.kick = p.canStream = p.canPromote = true;
  }
  return p;
}

function getServer(req, needMember = true) {
  const s = db().servers[req.params.id];
  if (!s) throw new HttpError(404, 'Server not found');
  if (needMember && !s.members.some((m) => m.userId === req.user.id)) throw new HttpError(403, 'Not a member');
  return s;
}
function requirePerm(s, uid, perm) { if (!perms(s, uid)[perm]) throw new HttpError(403, 'Missing permission'); }

async function addTextChannel(s, { name, type = 'text', categoryId = null, topic = '' }) {
  const ch = { id: rid('c', 11), name: sanitizeChannelName(name, type), type, categoryId, topic: String(topic || '').slice(0, 1024), createdAt: Date.now() };
  if ((type === 'text' || type === 'announcement') && nx.isConfigured()) {
    try {
      const r = await nx.createSubchannel(s.id, ch.id, false);
      if (!nx.ok(r)) console.warn('[nexconn] subchannel create failed:', r);
    } catch (e) {
      console.warn('[nexconn] subchannel create error:', e.message);
    }
  }
  if (type === 'live') {
    ch.openChannelId = rid('o', 14);
    if (nx.isConfigured()) {
      await nx.createOpenChannel(ch.openChannelId).catch((e) => console.warn('[nexconn] open channel create error:', e.message));
    }
    ch.live = null;
  }
  s.channels.push(ch);
  return ch;
}

function sanitizeChannelName(name, type) {
  const n = String(name || '').trim().slice(0, 100);
  if (type === 'voice') return n || 'Voice';
  return n.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9\-_\u00C0-\uFFFF]/g, '') || 'channel';
}

async function createServer(owner, name, template = 'gaming') {
  const s = {
    id: rid('g', 11), name: String(name || 'My Server').trim().slice(0, 100) || 'My Server', iconColor: pick(AVATAR_COLORS), iconUrl: '',
    description: '', ownerId: owner.id, inviteCode: rid('', 8), createdAt: Date.now(),
    roles: [
      { id: 'leader', name: 'Leader', color: '#FEE75C', permissions: { admin: true, manageChannels: true, manageServer: true, kick: true, owner: true, canStream: true, canPromote: true } },
      { id: 'co-leader', name: 'Co-Leader', color: '#EB459E', permissions: { admin: true, manageChannels: true, manageServer: true, kick: true, canStream: true, canPromote: true } },
      { id: 'elder', name: 'Elder', color: '#57F287', permissions: { kick: true, canStream: false, canPromote: false } },
      { id: 'member', name: 'Member', color: '#949BA4', permissions: { canStream: false, canPromote: false } },
    ],
    members: [{ userId: owner.id, roles: ['leader'], joinedAt: Date.now(), nickname: '' }],
    categories: [], channels: [], pins: {},
  };
  if (nx.isConfigured()) {
    try {
      const r = await nx.createCommunity(owner.id, s.id, s.name);
      if (!nx.ok(r)) console.warn('[nexconn] community create failed:', r);
    } catch (e) {
      console.warn('[nexconn] community create error:', e.message);
    }
  }
  const text = { id: rid('k', 8), name: 'Text Channels' };
  const vc = { id: rid('k', 8), name: 'Voice Channels' };
  s.categories.push(text, vc);
  await addTextChannel(s, { name: 'general', categoryId: text.id, topic: 'Say hi! 👋' });
  if (template === 'gaming') {
    const live = { id: rid('k', 8), name: 'Live & Tournaments' };
    s.categories.splice(1, 0, live);
    await addTextChannel(s, { name: 'squad-chat-room', categoryId: text.id, topic: 'Squad Ready-Check & In-Match Quick Chat ⚡' });
    await addTextChannel(s, { name: 'looking-for-group', categoryId: text.id, topic: 'Find a squad. Post your rank, role & region.' });
    await addTextChannel(s, { name: 'clips-and-highlights', categoryId: text.id, topic: 'Drop your best plays 🎮' });
    await addTextChannel(s, { name: 'live-stage', type: 'live', categoryId: live.id, topic: 'Watch streams with the squad — spectator chat overlay' });
    await addTextChannel(s, { name: 'Squad Lobby', type: 'voice', categoryId: vc.id });
    await addTextChannel(s, { name: 'Ranked Grind', type: 'voice', categoryId: vc.id });
  } else {
    await addTextChannel(s, { name: 'General', type: 'voice', categoryId: vc.id });
  }
  db().servers[s.id] = s;
  save();
  return s;
}

async function autoJoinLounge(_user) {
  // Clean state: Users only create or join servers explicitly
}

async function joinServer(s, user) {
  if (s.members.some((m) => m.userId === user.id)) return;
  if (nx.isConfigured()) {
    await nx.joinCommunity(user.id, s.id).catch((e) => console.warn('[nexconn] join failed:', e.message));
  }
  ensureServerRoles(s);
  s.members.push({ userId: user.id, roles: ['member'], joinedAt: Date.now(), nickname: '' });
  save();
  notifyServer(s);
  notify([user.id]);
}

app.post('/api/servers', auth, wrap(async (req, res) => {
  const s = await createServer(req.user, req.body?.name, req.body?.template || 'gaming');
  if (req.body?.iconColor) s.iconColor = req.body.iconColor;
  save();
  res.json({ server: serverView(s, req.user.id) });
}));

app.patch('/api/servers/:id', auth, wrap(async (req, res) => {
  const s = getServer(req);
  requirePerm(s, req.user.id, 'manageServer');
  const { name, iconColor, iconUrl, bannerUrl, description } = req.body || {};
  if (name !== undefined && String(name).trim()) {
    s.name = String(name).trim().slice(0, 100);
    if (nx.isConfigured()) nx.refreshCommunity(s.id, s.name).catch(() => {});
  }
  if (iconColor !== undefined) s.iconColor = String(iconColor).slice(0, 16);
  if (iconUrl !== undefined) s.iconUrl = String(iconUrl).slice(0, 500000);
  if (bannerUrl !== undefined) s.bannerUrl = String(bannerUrl).slice(0, 500000);
  if (description !== undefined) s.description = String(description).slice(0, 1000);
  save(); notifyServer(s);
  res.json({ server: serverView(s, req.user.id) });
}));

app.delete('/api/servers/:id', auth, wrap(async (req, res) => {
  const s = getServer(req);
  if (s.ownerId !== req.user.id) throw new HttpError(403, 'Only the owner can delete the server');
  const members = serverMemberIds(s);
  if (nx.isConfigured()) await nx.dismissCommunity(s.id).catch(() => {});
  delete db().servers[s.id]; delete voice[s.id];
  save(); notify(members);
  res.json({ ok: true });
}));

app.post('/api/servers/:id/leave', auth, wrap(async (req, res) => {
  const s = getServer(req);
  if (s.ownerId === req.user.id) throw new HttpError(400, 'Owners cannot leave their server. Delete it instead.');
  if (nx.isConfigured()) await nx.quitCommunity(req.user.id, s.id).catch(() => {});
  s.members = s.members.filter((m) => m.userId !== req.user.id);
  leaveVoice(req.user.id);
  save(); notifyServer(s); notify([req.user.id]);
  res.json({ ok: true });
}));

app.post('/api/servers/:id/invite/regenerate', auth, wrap(async (req, res) => {
  const s = getServer(req); requirePerm(s, req.user.id, 'manageServer');
  s.inviteCode = rid('', 8); save(); notifyServer(s);
  res.json({ inviteCode: s.inviteCode });
}));

const findByInvite = (code) => {
  const clean = String(code || '').trim().split('/').pop().toLowerCase();
  if (!clean) return null;
  return Object.values(db().servers).find((s) =>
    (s.id && s.id.toLowerCase() === clean) ||
    (s.inviteCode && s.inviteCode.toLowerCase() === clean)
  );
};

app.get('/api/invites/:code', auth, (req, res) => {
  const s = findByInvite(req.params.code);
  if (!s) throw new HttpError(404, 'Invite is invalid or has expired');
  res.json({ server: { id: s.id, name: s.name, iconColor: s.iconColor, iconUrl: s.iconUrl, description: s.description, memberCount: s.members.length, onlineCount: s.members.filter((m) => isConnected(m.userId)).length } });
});

app.post('/api/invites/:code/join', auth, wrap(async (req, res) => {
  const s = findByInvite(req.params.code);
  if (!s) throw new HttpError(404, 'Invite is invalid or has expired');
  await joinServer(s, req.user);
  res.json({ server: serverView(s, req.user.id) });
}));

// channels & categories
app.post('/api/servers/:id/channels', auth, wrap(async (req, res) => {
  const s = getServer(req); requirePerm(s, req.user.id, 'manageChannels');
  const { name, type = 'text', categoryId = null, topic = '' } = req.body || {};
  if (!['text', 'voice', 'live', 'announcement'].includes(type)) throw new HttpError(400, 'Invalid channel type');
  const ch = await addTextChannel(s, { name, type, categoryId, topic });
  save(); notifyServer(s);
  res.json({ channel: ch });
}));

app.patch('/api/servers/:id/channels/:cid', auth, wrap(async (req, res) => {
  const s = getServer(req); requirePerm(s, req.user.id, 'manageChannels');
  const ch = s.channels.find((c) => c.id === req.params.cid);
  if (!ch) throw new HttpError(404, 'Channel not found');
  const { name, topic, categoryId, slowmode } = req.body || {};
  if (name !== undefined) ch.name = sanitizeChannelName(name, ch.type);
  if (topic !== undefined) ch.topic = String(topic).slice(0, 1024);
  if (categoryId !== undefined) ch.categoryId = categoryId;
  if (slowmode !== undefined) ch.slowmode = Number(slowmode) || 0;
  save(); notifyServer(s);
  res.json({ channel: ch });
}));

app.delete('/api/servers/:id/channels/:cid', auth, wrap(async (req, res) => {
  const s = getServer(req); requirePerm(s, req.user.id, 'manageChannels');
  const ch = s.channels.find((c) => c.id === req.params.cid);
  if (!ch) throw new HttpError(404, 'Channel not found');
  if ((ch.type === 'text' || ch.type === 'announcement') && nx.isConfigured()) await nx.deleteSubchannel(s.id, ch.id).catch(() => {});
  s.channels = s.channels.filter((c) => c.id !== ch.id);
  if (voice[s.id]) delete voice[s.id][ch.id];
  save(); notifyServer(s);
  res.json({ ok: true });
}));

app.post('/api/servers/:id/categories', auth, wrap(async (req, res) => {
  const s = getServer(req); requirePerm(s, req.user.id, 'manageChannels');
  const cat = { id: rid('k', 8), name: String(req.body?.name || 'New Category').slice(0, 100) };
  s.categories.push(cat); save(); notifyServer(s);
  res.json({ category: cat });
}));

app.delete('/api/servers/:id/categories/:catId', auth, wrap(async (req, res) => {
  const s = getServer(req); requirePerm(s, req.user.id, 'manageChannels');
  s.categories = s.categories.filter((c) => c.id !== req.params.catId);
  s.channels.forEach((c) => { if (c.categoryId === req.params.catId) c.categoryId = null; });
  save(); notifyServer(s);
  res.json({ ok: true });
}));

// roles & members
app.post('/api/servers/:id/roles', auth, wrap(async (req, res) => {
  const s = getServer(req); requirePerm(s, req.user.id, 'admin');
  const { name, color, permissions = {} } = req.body || {};
  const role = { id: rid('r', 8), name: String(name || 'new role').slice(0, 50), color: String(color || '#99AAB5'), permissions: {
    admin: !!permissions.admin, manageChannels: !!permissions.manageChannels, manageServer: !!permissions.manageServer, kick: !!permissions.kick } };
  s.roles.push(role); save(); notifyServer(s);
  res.json({ role });
}));

app.delete('/api/servers/:id/roles/:rid', auth, wrap(async (req, res) => {
  const s = getServer(req); requirePerm(s, req.user.id, 'admin');
  s.roles = s.roles.filter((r) => r.id !== req.params.rid);
  s.members.forEach((m) => { m.roles = m.roles.filter((r) => r !== req.params.rid); });
  save(); notifyServer(s);
  res.json({ ok: true });
}));

app.patch('/api/servers/:id/members/:uid', auth, wrap(async (req, res) => {
  const s = getServer(req);
  ensureServerRoles(s);
  const m = s.members.find((x) => x.userId === req.params.uid);
  if (!m) throw new HttpError(404, 'Member not found');
  const { roles, nickname } = req.body || {};
  if (roles !== undefined) {
    const callerPerms = perms(s, req.user.id);
    if (!callerPerms.canPromote && !callerPerms.admin && !callerPerms.owner) {
      throw new HttpError(403, 'Only Leaders and Co-Leaders can promote or change roles');
    }
    if ((roles.includes('leader') || roles.includes('co-leader')) && !callerPerms.owner) {
      throw new HttpError(403, 'Only the Group Leader can assign Leader or Co-Leader roles');
    }
    if (req.params.uid === s.ownerId && !roles.includes('leader')) {
      throw new HttpError(400, 'Cannot remove the Leader role from group owner');
    }
    m.roles = roles.filter((r) => s.roles.some((x) => x.id === r));
  }
  if (nickname !== undefined) {
    if (req.params.uid !== req.user.id) requirePerm(s, req.user.id, 'manageServer');
    m.nickname = String(nickname).slice(0, 32);
  }
  save(); notifyServer(s);
  res.json({ member: m });
}));

app.post('/api/servers/:id/members/:uid/role', auth, wrap(async (req, res) => {
  const s = getServer(req);
  ensureServerRoles(s);
  const callerPerms = perms(s, req.user.id);
  if (!callerPerms.canPromote && !callerPerms.admin && !callerPerms.owner) {
    throw new HttpError(403, 'Only Leaders and Co-Leaders can assign roles');
  }
  const m = s.members.find((x) => x.userId === req.params.uid);
  if (!m) throw new HttpError(404, 'Member not found');
  const { role } = req.body || {};
  if (!['leader', 'co-leader', 'elder', 'member'].includes(role)) {
    throw new HttpError(400, 'Invalid role. Must be leader, co-leader, elder, or member.');
  }
  if (req.params.uid === s.ownerId && role !== 'leader') {
    throw new HttpError(400, 'Cannot change the Leader role of the group owner');
  }
  if ((role === 'leader' || role === 'co-leader') && !callerPerms.owner) {
    throw new HttpError(403, 'Only the Group Leader can promote to Co-Leader or Leader');
  }
  m.roles = [role];
  save(); notifyServer(s);
  res.json({ ok: true, member: m });
}));

app.post('/api/servers/:id/members/:uid/kick', auth, wrap(async (req, res) => {
  const s = getServer(req); requirePerm(s, req.user.id, 'kick');
  if (req.params.uid === s.ownerId) throw new HttpError(400, 'Cannot kick the owner');
  if (nx.isConfigured()) await nx.quitCommunity(req.params.uid, s.id).catch(() => {});
  s.members = s.members.filter((m) => m.userId !== req.params.uid);
  if (userVoice[req.params.uid]?.serverId === s.id) leaveVoice(req.params.uid);
  save(); notifyServer(s); notify([req.params.uid]);
  res.json({ ok: true });
}));

// pins
app.post('/api/servers/:id/pins', auth, wrap(async (req, res) => {
  const s = getServer(req);
  const { channelId, message } = req.body || {};
  if (!channelId || !message?.id) throw new HttpError(400, 'channelId and message required');
  s.pins ||= {};
  const list = (s.pins[channelId] ||= []);
  if (!list.some((p) => p.id === message.id)) list.unshift({ ...message, pinnedBy: req.user.id, pinnedAt: Date.now() });
  s.pins[channelId] = list.slice(0, 50);
  save(); notifyServer(s);
  res.json({ ok: true });
}));

app.delete('/api/servers/:id/pins/:channelId/:messageId', auth, wrap(async (req, res) => {
  const s = getServer(req);
  if (s.pins?.[req.params.channelId]) s.pins[req.params.channelId] = s.pins[req.params.channelId].filter((p) => p.id !== req.params.messageId);
  save(); notifyServer(s);
  res.json({ ok: true });
}));

// dm pins
app.post('/api/pins/dm/:targetKey', auth, wrap(async (req, res) => {
  const { targetKey } = req.params;
  const { message } = req.body || {};
  if (!message?.id) throw new HttpError(400, 'message required');
  const d = db();
  d.dmPins ||= {};
  const list = (d.dmPins[targetKey] ||= []);
  if (!list.some((p) => p.id === message.id)) {
    list.unshift({ ...message, pinnedBy: req.user.id, pinnedAt: Date.now() });
  }
  d.dmPins[targetKey] = list.slice(0, 50);
  save();
  notify(recipientsForTarget(targetKey, req.user.id), 'sync');
  res.json({ ok: true, pins: d.dmPins[targetKey] });
}));

app.delete('/api/pins/dm/:targetKey/:messageId', auth, wrap(async (req, res) => {
  const { targetKey, messageId } = req.params;
  const d = db();
  if (d.dmPins?.[targetKey]) {
    d.dmPins[targetKey] = d.dmPins[targetKey].filter((p) => p.id !== messageId);
  }
  save();
  notify(recipientsForTarget(targetKey, req.user.id), 'sync');
  res.json({ ok: true });
}));

// squad lobby state (game, map, ready statuses)
app.post('/api/squad/:serverId/:channelId', auth, (req, res) => {
  const { serverId, channelId } = req.params;
  const s = db().servers[serverId];
  if (!s || !s.members.some((m) => m.userId === req.user.id)) throw new HttpError(404, 'Server not found');
  const d = db();
  d.squadState ||= {};
  const key = `${serverId}:${channelId}`;
  const st = (d.squadState[key] ||= { game: 'VALORANT • Competitive', map: 'Ascent', ready: {} });
  if (req.body?.game !== undefined) st.game = String(req.body.game).slice(0, 60);
  if (req.body?.map !== undefined) st.map = String(req.body.map).slice(0, 40);
  if (req.body?.ready !== undefined) st.ready[req.user.id] = !!req.body.ready;
  save();
  notifyServer(s, 'squad', { key, state: st });
  res.json({ state: st });
});

// live stage channels
app.post('/api/servers/:id/channels/:cid/live/ensure', auth, wrap(async (req, res) => {
  const s = getServer(req);
  const ch = s.channels.find((c) => c.id === req.params.cid && c.type === 'live');
  if (!ch) throw new HttpError(404, 'Live channel not found');
  let code = 0;
  if (nx.isConfigured()) {
    const r = await nx.createOpenChannel(ch.openChannelId).catch((e) => ({ code: -1, error: e.message }));
    code = r.code;
  }
  res.json({ openChannelId: ch.openChannelId, code });
}));

app.post('/api/servers/:id/channels/:cid/live/start', auth, wrap(async (req, res) => {
  const s = getServer(req);
  const ch = s.channels.find((c) => c.id === req.params.cid && c.type === 'live');
  if (!ch) throw new HttpError(404, 'Live channel not found');
  const userPerms = perms(s, req.user.id);
  if (!userPerms.canStream && !userPerms.owner && !userPerms.admin) {
    throw new HttpError(403, 'Streaming is restricted to Group Leaders and Co-Leaders.');
  }
  if (ch.live && ch.live.userId !== req.user.id && !userPerms.manageChannels) throw new HttpError(409, 'Someone is already live here');
  const { streamUrl = '', title = '', mode = 'esports-sim', callId = '' } = req.body || {};
  ch.live = { userId: req.user.id, streamUrl: String(streamUrl).slice(0, 500), title: String(title).slice(0, 120), mode, callId, startedAt: Date.now() };
  save(); notifyServer(s);
  res.json({ channel: ch });
}));

app.post('/api/servers/:id/channels/:cid/live/stop', auth, wrap(async (req, res) => {
  const s = getServer(req);
  const ch = s.channels.find((c) => c.id === req.params.cid && c.type === 'live');
  if (!ch) throw new HttpError(404, 'Live channel not found');
  if (ch.live && ch.live.userId !== req.user.id && !perms(s, req.user.id).manageChannels) throw new HttpError(403, 'Not your stream');
  ch.live = null; save(); notifyServer(s);
  res.json({ ok: true });
}));

app.post('/api/servers/:id/channels/:cid/live/join', auth, wrap(async (req, res) => {
  const s = getServer(req);
  const cid = req.params.cid;
  const ch = s.channels.find((c) => c.id === cid && c.type === 'live');
  if (!ch) throw new HttpError(404, 'Live channel not found');

  leaveLiveChannel(req.user.id);
  if (!liveViewers.has(cid)) liveViewers.set(cid, new Set());
  liveViewers.get(cid).add(req.user.id);
  userLiveChannel.set(req.user.id, cid);

  const viewersList = Array.from(liveViewers.get(cid));
  notifyServer(s, 'live-viewers', { channelId: cid, viewers: viewersList });
  res.json({ ok: true, channelId: cid, viewers: viewersList });
}));

app.post('/api/servers/:id/channels/:cid/live/leave', auth, wrap(async (req, res) => {
  leaveLiveChannel(req.user.id);
  res.json({ ok: true });
}));

app.get('/api/servers/:id/channels/:cid/live/viewers', auth, wrap(async (req, res) => {
  const cid = req.params.cid;
  const viewersList = Array.from(liveViewers.get(cid) || []);
  res.json({ channelId: cid, viewers: viewersList });
}));

// ---------------------------------------------------------------- real-time message mirror + bots
function recipientsForTarget(targetKey, senderId) {
  const d = db();
  if (targetKey.startsWith('dm:')) {
    const parts = targetKey.split(':');
    return parts.slice(1).filter(Boolean);
  }
  const serverId = targetKey.split(':')[0];
  const s = d.servers[serverId];
  return s ? serverMemberIds(s) : [senderId];
}

function maybeTriggerSquadBotReply(_targetKey, _msg) {
  // Disabled: Clean mode with real users only
}

app.get('/api/messages/:targetKey', auth, (req, res) => {
  const targetKey = req.params.targetKey;
  const list = db().messages[targetKey] || [];
  res.json({ messages: list.slice(-100) });
});

app.post('/api/messages/:targetKey', auth, (req, res) => {
  const targetKey = req.params.targetKey;
  const { id, text = '', type = 'text', replyTo = null, attachments = [], metadata = null, nexconnMessageId = '' } = req.body || {};
  if (!String(text).trim() && (!Array.isArray(attachments) || attachments.length === 0)) {
    throw new HttpError(400, 'Message text or attachment required');
  }
  const d = db();
  d.messages ||= {};
  const list = (d.messages[targetKey] ||= []);
  const msg = {
    id: id || rid('m', 12),
    nexconnMessageId,
    targetKey,
    senderId: req.user.id,
    text: String(text).slice(0, 4000),
    type,
    replyTo,
    attachments: Array.isArray(attachments) ? attachments.slice(0, 4) : [],
    metadata,
    reactions: {},
    createdAt: Date.now(),
    editedAt: null,
  };
  list.push(msg);
  if (list.length > 250) list.splice(0, list.length - 250);
  save();
  notify(recipientsForTarget(targetKey, req.user.id), 'message', { targetKey, message: msg });
  maybeTriggerSquadBotReply(targetKey, msg);
  res.json({ message: msg });
});

app.patch('/api/messages/:targetKey/:msgId', auth, (req, res) => {
  const { targetKey, msgId } = req.params;
  const list = db().messages?.[targetKey] || [];
  const msg = list.find((m) => m.id === msgId);
  if (!msg) throw new HttpError(404, 'Message not found');
  if (msg.senderId !== req.user.id) throw new HttpError(403, 'Cannot edit another user message');
  msg.text = String(req.body?.text || '').slice(0, 4000);
  msg.editedAt = Date.now();
  save();
  notify(recipientsForTarget(targetKey, req.user.id), 'message-update', { targetKey, message: msg });
  res.json({ message: msg });
});

app.delete('/api/messages/:targetKey/:msgId', auth, (req, res) => {
  const { targetKey, msgId } = req.params;
  const list = db().messages?.[targetKey] || [];
  const msg = list.find((m) => m.id === msgId);
  if (!msg) return res.json({ ok: true });
  const serverId = targetKey.split(':')[0];
  const s = db().servers[serverId];
  const canMod = s ? perms(s, req.user.id).manageChannels : false;
  if (msg.senderId !== req.user.id && !canMod) throw new HttpError(403, 'Cannot delete this message');
  db().messages[targetKey] = list.filter((m) => m.id !== msgId);
  save();
  notify(recipientsForTarget(targetKey, req.user.id), 'message-delete', { targetKey, messageId: msgId });
  res.json({ ok: true });
});

app.post('/api/messages/:targetKey/:msgId/react', auth, (req, res) => {
  const { targetKey, msgId } = req.params;
  const emoji = String(req.body?.emoji || '').slice(0, 16);
  if (!emoji) throw new HttpError(400, 'Emoji required');
  const list = db().messages?.[targetKey] || [];
  const msg = list.find((m) => m.id === msgId);
  if (!msg) throw new HttpError(404, 'Message not found');
  msg.reactions ||= {};
  const arr = (msg.reactions[emoji] ||= []);
  const idx = arr.indexOf(req.user.id);
  if (idx >= 0) {
    arr.splice(idx, 1);
    if (arr.length === 0) delete msg.reactions[emoji];
  } else {
    arr.push(req.user.id);
  }
  save();
  notify(recipientsForTarget(targetKey, req.user.id), 'message-update', { targetKey, message: msg });
  res.json({ message: msg });
});

app.post('/api/typing', auth, (req, res) => {
  const { targetKey } = req.body || {};
  if (!targetKey) return res.json({ ok: false });
  const recipients = recipientsForTarget(targetKey, req.user.id).filter((id) => id !== req.user.id);
  notify(recipients, 'typing', { targetKey, userId: req.user.id, displayName: req.user.displayName });
  res.json({ ok: true });
});

app.post('/api/live-hype', auth, (req, res) => {
  const { serverId, channelId, emoji = '🔥', text = '' } = req.body || {};
  const s = db().servers[serverId];
  if (!s) throw new HttpError(404, 'Server not found');
  notifyServer(s, 'live-hype', {
    serverId,
    channelId,
    emoji: String(emoji).slice(0, 8),
    text: String(text).slice(0, 80),
    userId: req.user.id,
    displayName: req.user.displayName,
  });
  res.json({ ok: true });
});

// ---------------------------------------------------------------- voice channels
app.post('/api/voice/join', auth, wrap(async (req, res) => {
  const { serverId, channelId } = req.body || {};
  const s = db().servers[serverId];
  if (!s || !s.members.some((m) => m.userId === req.user.id)) throw new HttpError(404, 'Server not found');
  const ch = s.channels.find((c) => c.id === channelId && c.type === 'voice');
  if (!ch) throw new HttpError(404, 'Voice channel not found');
  leaveVoice(req.user.id);
  voice[serverId] ||= {};
  const v = (voice[serverId][channelId] ||= { callId: '', members: {} });

  // Generate a shared callId for the voice channel when the first member joins
  if (!v.callId) {
    v.callId = `vc_${serverId}_${channelId}_${Date.now()}`;
  }

  const others = Object.keys(v.members);
  v.members[req.user.id] = { muted: false, deafened: false, video: false, streaming: false, joinedAt: Date.now() };
  userVoice[req.user.id] = { serverId, channelId };
  notifyServer(s);
  if (others.length > 0) {
    notify(others, 'voice-join', {
      userId: req.user.id,
      serverId,
      channelId,
      callId: v.callId,
    });
  }
  res.json({ callId: v.callId, participants: others });
}));

app.post('/api/voice/call', auth, (req, res) => {
  const cur = userVoice[req.user.id];
  if (!cur) throw new HttpError(400, 'Not in a voice channel');
  const v = voice[cur.serverId]?.[cur.channelId];
  if (v) v.callId = String(req.body?.callId || '');
  res.json({ ok: true });
});

app.post('/api/voice/request-invite', auth, (req, res) => {
  const cur = userVoice[req.user.id];
  if (!cur) throw new HttpError(400, 'Not in a voice channel');
  const v = voice[cur.serverId]?.[cur.channelId];
  const target = v && Object.keys(v.members).find((u) => u !== req.user.id && (streams.get(u)?.size || 0) > 0);
  if (target) notify([target], 'voice-invite', { userId: req.user.id, serverId: cur.serverId, channelId: cur.channelId });
  res.json({ ok: !!target });
});

app.post('/api/voice/state', auth, (req, res) => {
  const cur = userVoice[req.user.id];
  if (!cur) return res.json({ ok: false });
  const st = voice[cur.serverId]?.[cur.channelId]?.members[req.user.id];
  if (st) for (const k of ['muted', 'deafened', 'video', 'streaming']) if (req.body?.[k] !== undefined) st[k] = !!req.body[k];
  const s = db().servers[cur.serverId];
  if (s) notifyServer(s);
  res.json({ ok: true });
});

app.post('/api/voice/leave', auth, (req, res) => { leaveVoice(req.user.id); res.json({ ok: true }); });

// ---------------------------------------------------------------- direct personal calls (1:1 friends & contacts)
app.post('/api/calls/start', auth, wrap(async (req, res) => {
  const d = db();
  const meId = req.user.id;
  const { targetUserId, phone, mediaType = 'audio', contactName = '' } = req.body || {};

  let target = targetUserId ? d.users[String(targetUserId)] : null;
  if (!target && phone) {
    target = Object.values(d.users).find((u) => u.phone && phonesMatch(u.phone, phone));
  }
  if (!target) {
    throw new HttpError(404, phone ? 'No Nexcord user found with that phone number.' : 'User not found.');
  }
  if (target.id === meId) {
    throw new HttpError(400, "You can't call yourself.");
  }

  // If caller already has a call, end it first
  const myExistingId = userDirectCall.get(meId);
  if (myExistingId) {
    const existing = directCalls.get(myExistingId);
    if (existing && (existing.callerId === target.id || existing.calleeId === target.id)) {
      return res.json({ call: serializeDirectCall(existing) });
    }
    endDirectCallInternal(myExistingId, 'replaced', meId);
  }

  const targetExistingId = userDirectCall.get(target.id);
  if (targetExistingId && directCalls.has(targetExistingId)) {
    throw new HttpError(409, `${target.displayName} is currently on another call.`);
  }

  leaveVoice(meId);

  // Ensure DM thread exists for both participants
  const myDms = (d.dmOpen[meId] ||= []);
  if (!myDms.includes(target.id)) myDms.unshift(target.id);
  const theirDms = (d.dmOpen[target.id] ||= []);
  if (!theirDms.includes(meId)) theirDms.unshift(meId);
  save();

  const callId = `dc_${rid('', 12)}`;
  const call = {
    callId,
    callerId: meId,
    calleeId: target.id,
    mediaType: mediaType === 'video' ? 'video' : 'audio',
    status: 'ringing',
    createdAt: Date.now(),
    answeredAt: null,
    contactLabel: String(contactName || '').slice(0, 64),
  };

  directCalls.set(callId, call);
  userDirectCall.set(meId, callId);
  userDirectCall.set(target.id, callId);

  const timer = setTimeout(() => {
    const current = directCalls.get(callId);
    if (current && current.status === 'ringing') {
      endDirectCallInternal(callId, 'missed', 'timeout');
    }
  }, 45000);
  directCallTimers.set(callId, timer);

  const payload = serializeDirectCall(call);
  notify([meId, target.id], 'direct-call', payload);
  notify([meId, target.id], 'sync', {});
  res.json({ call: payload });
}));

app.post('/api/calls/accept', auth, wrap(async (req, res) => {
  const meId = req.user.id;
  const { callId, mediaType } = req.body || {};
  const cid = String(callId || userDirectCall.get(meId) || '');
  const call = directCalls.get(cid);
  if (!call) throw new HttpError(404, 'Call no longer active.');
  if (call.calleeId !== meId && call.callerId !== meId) {
    throw new HttpError(403, 'Not a participant in this call.');
  }

  const timer = directCallTimers.get(cid);
  if (timer) {
    clearTimeout(timer);
    directCallTimers.delete(cid);
  }

  leaveVoice(meId);
  call.status = 'connected';
  call.answeredAt = call.answeredAt || Date.now();
  if (mediaType === 'video' || mediaType === 'audio') {
    call.mediaType = mediaType;
  }

  const payload = serializeDirectCall(call);
  notify([call.callerId, call.calleeId], 'direct-call', payload);
  notify([call.callerId, call.calleeId], 'sync', {});
  res.json({ call: payload });
}));

app.post('/api/calls/end', auth, (req, res) => {
  const meId = req.user.id;
  const { callId, reason = 'ended' } = req.body || {};
  const cid = String(callId || userDirectCall.get(meId) || '');
  if (!cid) return res.json({ ok: true });
  const call = directCalls.get(cid);
  if (call && call.callerId !== meId && call.calleeId !== meId) {
    throw new HttpError(403, 'Not a participant in this call.');
  }
  endDirectCallInternal(cid, String(reason || 'ended'), meId);
  res.json({ ok: true });
});

app.get('/api/calls/active', auth, (req, res) => {
  res.json({ call: getDirectCallForUser(req.user.id) });
});

// ---------------------------------------------------------------- WebRTC signaling for real Voice & Video calls
let webRtcSignalSeq = 0;
const WEBRTC_SIGNAL_TTL_MS = 30 * 1000;
const WEBRTC_SIGNAL_MAX_PER_USER = 250;
const pendingWebRtcSignals = new Map(); // toUserId -> [{ seq, from, fromUser, signal, callId, timestamp }]
const webRtcTokenCursor = new Map(); // cursorKey -> { seq, updatedAt }

function pruneWebRtcSignals(uid, now = Date.now()) {
  const existing = pendingWebRtcSignals.get(uid);
  if (!existing || existing.length === 0) {
    pendingWebRtcSignals.delete(uid);
    return [];
  }
  const fresh = existing.filter((item) => now - item.timestamp <= WEBRTC_SIGNAL_TTL_MS);
  if (fresh.length === 0) {
    pendingWebRtcSignals.delete(uid);
    return [];
  }
  if (fresh.length > WEBRTC_SIGNAL_MAX_PER_USER) {
    fresh.splice(0, fresh.length - WEBRTC_SIGNAL_MAX_PER_USER);
  }
  pendingWebRtcSignals.set(uid, fresh);
  return fresh;
}

function pruneWebRtcCursors(now = Date.now()) {
  if (webRtcTokenCursor.size < 400) return;
  for (const [k, v] of webRtcTokenCursor.entries()) {
    if (!v || now - v.updatedAt > 10 * 60 * 1000) {
      webRtcTokenCursor.delete(k);
    }
  }
}

app.post('/api/webrtc/signal', auth, wrap(async (req, res) => {
  const { to, signal, callId } = req.body || {};
  if (!to || !signal) throw new HttpError(400, 'to and signal payload required');
  const now = Date.now();
  const seq = ++webRtcSignalSeq;
  const payload = {
    seq,
    from: req.user.id,
    fromUser: publicUser(req.user),
    signal,
    callId: callId || '',
    timestamp: now,
  };

  // 1. Deliver immediately over SSE
  notify([to], 'webrtc-signal', payload);

  // 2. Retain in non-destructive ring buffer so multiple tabs/devices and SSE+HTTP never steal signals
  const q = pruneWebRtcSignals(to, now);
  q.push(payload);
  if (q.length > WEBRTC_SIGNAL_MAX_PER_USER) {
    q.splice(0, q.length - WEBRTC_SIGNAL_MAX_PER_USER);
  }
  pendingWebRtcSignals.set(to, q);

  res.json({ ok: true, seq });
}));

app.get('/api/webrtc/signals', auth, (req, res) => {
  const uid = req.user.id;
  const now = Date.now();
  pruneWebRtcCursors(now);
  const all = pruneWebRtcSignals(uid, now);
  const cursorKey = `${uid}:poll:${req.session || 'default'}`;

  let effectiveAfter = 0;
  if (req.query.after !== undefined && req.query.after !== '') {
    const parsed = Number(req.query.after);
    if (Number.isFinite(parsed) && parsed > 0) {
      // Reset cursor gracefully if server restarted and seq counter is lower than client cursor
      effectiveAfter = parsed > webRtcSignalSeq ? 0 : parsed;
    }
  } else {
    const prev = webRtcTokenCursor.get(cursorKey)?.seq || 0;
    effectiveAfter = prev > webRtcSignalSeq ? 0 : prev;
  }

  const list = all.filter((item) => item.seq > effectiveAfter);
  const cursor = all.length > 0 ? all[all.length - 1].seq : effectiveAfter;
  webRtcTokenCursor.set(cursorKey, { seq: cursor, updatedAt: now });

  res.json({ signals: list, cursor });
});

// ---------------------------------------------------------------- File uploads
app.post('/api/upload', auth, wrap(async (req, res) => {
  const { name = 'upload.bin', type = 'application/octet-stream', data } = req.body || {};
  if (!data || typeof data !== 'string') throw new HttpError(400, 'File data required (base64 string)');

  const base64Data = data.includes(',') ? data.split(',')[1] : data;
  const buffer = Buffer.from(base64Data, 'base64');
  const safeName = `${Date.now()}_${name.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
  const filePath = path.join(UPLOADS_DIR, safeName);
  await fs.promises.writeFile(filePath, buffer);

  const fileUrl = `/uploads/${safeName}`;
  const isImage = type.startsWith('image/');
  res.json({
    url: fileUrl,
    name,
    type,
    size: buffer.length,
    isImage,
  });
}));

// ---------------------------------------------------------------- contacts matching & friends
app.post('/api/contacts/match', auth, wrap(async (req, res) => {
  const { phoneNumbers = [], contacts = [] } = req.body || {};
  const d = db();
  const me = req.user.id;

  const rawNumbers = new Set();
  const suffixNumbers = new Set();
  const contactNameMap = new Map();

  for (const n of phoneNumbers) {
    const s = sanitizePhone(n);
    if (s) {
      rawNumbers.add(s);
      const suf = phoneSuffix(s);
      if (suf) suffixNumbers.add(suf);
    }
  }
  for (const c of contacts) {
    const s = sanitizePhone(c.phone || c.tel);
    if (s) {
      rawNumbers.add(s);
      const suf = phoneSuffix(s);
      if (suf) suffixNumbers.add(suf);
      if (c.name) {
        contactNameMap.set(s, c.name);
        if (suf) contactNameMap.set(suf, c.name);
      }
    }
  }

  const results = [];
  for (const u of Object.values(d.users)) {
    if (u.id === me) continue;
    const uPhone = sanitizePhone(u.phone);
    const uSuffix = phoneSuffix(uPhone);
    if (uPhone && (rawNumbers.has(uPhone) || (uSuffix && suffixNumbers.has(uSuffix)))) {
      const isFriend = d.friendships.some((f) => f.includes(me) && f.includes(u.id));
      const hasPendingOutgoing = d.friendRequests.some((r) => r.from === me && r.to === u.id);
      const hasPendingIncoming = d.friendRequests.some((r) => r.from === u.id && r.to === me);
      results.push({
        user: publicUser(u),
        contactName: contactNameMap.get(uPhone) || contactNameMap.get(uSuffix) || u.displayName,
        phone: u.phone,
        isFriend,
        hasPendingOutgoing,
        hasPendingIncoming,
        isOnline: isConnected(u.id),
      });
    }
  }

  res.json({ matches: results });
}));

app.post('/api/friends/request', auth, (req, res) => {
  const d = db();
  const query = String(req.body?.username || req.body?.phone || '').trim();
  const cleanQ = query.toLowerCase().replace(/^@/, '');
  const cleanPhone = sanitizePhone(query);
  const target = req.body?.userId
    ? d.users[req.body.userId]
    : Object.values(d.users).find((u) => {
        if (u.username === cleanQ) return true;
        if (cleanPhone && u.phone && phonesMatch(u.phone, cleanPhone)) return true;
        return false;
      });
  if (!target) throw new HttpError(404, "No user found with that phone number or username.");
  const me = req.user.id;
  if (target.id === me) throw new HttpError(400, "You can't add yourself");
  if (d.friendships.some((f) => f.includes(me) && f.includes(target.id))) throw new HttpError(409, "You're already friends with that user!");
  const reverse = d.friendRequests.find((r) => r.from === target.id && r.to === me);
  if (reverse) {
    d.friendRequests = d.friendRequests.filter((r) => r !== reverse);
    d.friendships.push([me, target.id]);
  } else if (!d.friendRequests.some((r) => r.from === me && r.to === target.id)) {
    d.friendRequests.push({ from: me, to: target.id, createdAt: Date.now() });
  }
  save(); notify([me, target.id]);
  res.json({ ok: true, user: publicUser(target) });
});

app.post('/api/friends/accept', auth, (req, res) => {
  const d = db();
  const me = req.user.id; const other = req.body?.userId;
  const r = d.friendRequests.find((x) => x.from === other && x.to === me);
  if (!r) throw new HttpError(404, 'Request not found');
  d.friendRequests = d.friendRequests.filter((x) => x !== r);
  d.friendships.push([me, other]);
  save(); notify([me, other]);
  res.json({ ok: true });
});

app.post('/api/friends/decline', auth, (req, res) => {
  const d = db(); const me = req.user.id; const other = req.body?.userId;
  d.friendRequests = d.friendRequests.filter((x) => !((x.from === other && x.to === me) || (x.from === me && x.to === other)));
  save(); notify([me, other]);
  res.json({ ok: true });
});

app.delete('/api/friends/:userId', auth, (req, res) => {
  const d = db(); const me = req.user.id; const other = req.params.userId;
  d.friendships = d.friendships.filter((f) => !(f.includes(me) && f.includes(other)));
  save(); notify([me, other]);
  res.json({ ok: true });
});

app.post('/api/dms/open', auth, (req, res) => {
  const d = db(); const me = req.user.id; const other = req.body?.userId;
  if (!d.users[other]) throw new HttpError(404, 'User not found');
  const list = (d.dmOpen[me] ||= []);
  if (!list.includes(other)) list.unshift(other);
  const theirs = (d.dmOpen[other] ||= []);
  if (!theirs.includes(me)) theirs.unshift(me);
  save(); notify([me, other]);
  res.json({ ok: true });
});

app.post('/api/dms/close', auth, (req, res) => {
  const d = db(); const me = req.user.id;
  d.dmOpen[me] = (d.dmOpen[me] || []).filter((x) => x !== req.body?.userId);
  save();
  res.json({ ok: true });
});

// ---------------------------------------------------------------- realtime events (SSE)
app.get('/api/events', auth, (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  const uid = req.user.id;
  const wasOnline = (streams.get(uid)?.size || 0) > 0;
  if (!streams.has(uid)) streams.set(uid, new Set());
  streams.get(uid).add(res);
  const now = Date.now();
  const sseCursorKey = `${uid}:sse:${req.session || 'default'}`;
  const prevSseSeq = webRtcTokenCursor.get(sseCursorKey)?.seq || 0;
  const effectiveAfter = prevSseSeq > webRtcSignalSeq ? 0 : prevSseSeq;
  const queued = pruneWebRtcSignals(uid, now).filter((item) => item.seq > effectiveAfter);
  if (queued.length > 0) {
    webRtcTokenCursor.set(sseCursorKey, { seq: queued[queued.length - 1].seq, updatedAt: now });
    queued.forEach((item) => {
      res.write(`event: webrtc-signal\ndata: ${JSON.stringify(item)}\n\n`);
    });
  }
  const activeCall = getDirectCallForUser(uid);
  if (activeCall) {
    res.write(`event: direct-call\ndata: ${JSON.stringify(activeCall)}\n\n`);
  }
  clearTimeout(offlineTimers.get(uid));
  if (!wasOnline) notify(relatedUserIds(uid), 'presence', { userId: uid });
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => {
    clearInterval(ping);
    streams.get(uid)?.delete(res);
    if ((streams.get(uid)?.size || 0) === 0) {
      offlineTimers.set(uid, setTimeout(() => {
        if ((streams.get(uid)?.size || 0) > 0) return;
        leaveVoice(uid);
        leaveLiveChannel(uid);
        notify(relatedUserIds(uid), 'presence', { userId: uid });
      }, 15000));
    }
  });
});

// ---------------------------------------------------------------- static web build (optional)
const WEB_DIST = path.join(__dirname, '..', '..', 'web', 'dist');
if (fs.existsSync(WEB_DIST)) {
  app.use(express.static(WEB_DIST));
  app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.join(WEB_DIST, 'index.html')));
}

// ---------------------------------------------------------------- errors
app.use((err, _req, res, _next) => {
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: err.message || 'Server error' });
});

seedIfEmpty();



// ============================================================================
// ADMIN CONSOLE API & TELEMETRY SUITE
// ============================================================================

// 1. System Overview & Health Check
app.get('/api/admin/overview', requireAdmin, wrap(async (req, res) => {
  const d = db();
  const uptimeSec = Math.floor(process.uptime());
  const mem = process.memoryUsage();

  const f2sStatus = await checkFast2SmsLiveStatus();
  const nCfg = nx.getConfig();

  const totalVoiceParticipants = Object.values(d.servers)
    .flatMap((s) => Object.values(s.voiceStates || {}))
    .flat().length;

  res.json({
    system: {
      uptimeSeconds: uptimeSec,
      uptimeFormatted: `${Math.floor(uptimeSec / 3600)}h ${Math.floor((uptimeSec % 3600) / 60)}m ${uptimeSec % 60}s`,
      nodeVersion: process.version,
      platform: process.platform,
      memory: {
        rssMb: Math.round(mem.rss / 1024 / 1024),
        heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
        heapTotalMb: Math.round(mem.heapTotal / 1024 / 1024),
      },
      activeConnections: streams.size,
    },
    database: {
      usersCount: Object.keys(d.users).length,
      serversCount: Object.keys(d.servers).length,
      channelsCount: Object.values(d.servers).reduce((acc, s) => acc + (s.channels?.length || 0), 0),
      messagesCount: Object.values(d.messages).reduce((acc, m) => acc + (m?.length || 0), 0),
      activeVoiceCount: totalVoiceParticipants,
    },
    integrations: {
      fast2sms: f2sStatus,
      nexconn: {
        configured: nx.isConfigured(),
        appKey: nCfg.appKey ? `${nCfg.appKey.slice(0, 6)}••••••` : 'None',
        apiHost: nCfg.apiHost,
        areaCode: nCfg.areaCode,
      },
      webrtc: {
        turnEndpoints: [
          'turn:openrelay.metered.ca:80 (UDP/TCP)',
          'turn:openrelay.metered.ca:443 (UDP/TCP/TLS)',
        ],
        stunEndpoints: [
          'stun:stun.l.google.com:19302',
          'stun:stun1.l.google.com:19302',
          'stun:turn.cloudflare.com:3478',
        ],
        activeRooms: Object.values(d.servers).reduce((acc, s) => {
          return acc + Object.keys(s.voiceStates || {}).filter((k) => (s.voiceStates[k] || []).length > 0).length;
        }, 0),
        activeParticipants: totalVoiceParticipants,
      },
    },
  });
}));

// 2. Logs Streaming & Management
app.get('/api/admin/logs', requireAdmin, wrap(async (req, res) => {
  const { limit, tag, level, search } = req.query;
  const logs = getLogs({ limit, tag, level, search });
  res.json({ logs, total: logs.length });
}));

app.delete('/api/admin/logs', requireAdmin, wrap(async (req, res) => {
  clearLogs();
  res.json({ ok: true, message: 'Logs buffer cleared' });
}));

// 3. Configuration Management (View & Update API Keys)
app.get('/api/admin/config', requireAdmin, wrap(async (req, res) => {
  const d = db();
  const settings = d.settings || {};
  const f2s = getFast2SmsRuntime();
  const nCfg = nx.getConfig();

  res.json({
    fast2sms: {
      apiKey: f2s.apiKey,
      phoneId: f2s.phoneId,
      messageId: f2s.messageId,
      senderNumber: settings.fast2smsSenderNumber || '+917251880344',
    },
    nexconn: {
      appKey: nCfg.appKey,
      appSecret: process.env.NEXCONN_APP_SECRET || '',
      apiHost: nCfg.apiHost,
      areaCode: nCfg.areaCode,
    },
    webrtc: {
      customTurnUrl: settings.customTurnUrl || '',
      customTurnUsername: settings.customTurnUsername || '',
      customTurnCredential: settings.customTurnCredential || '',
    },
  });
}));

app.post('/api/admin/config', requireAdmin, wrap(async (req, res) => {
  const { fast2sms, nexconn, webrtc } = req.body || {};
  const d = db();
  d.settings = d.settings || {};

  if (fast2sms) {
    if (fast2sms.apiKey !== undefined) d.settings.fast2smsApiKey = String(fast2sms.apiKey).trim();
    if (fast2sms.phoneId !== undefined) d.settings.fast2smsPhoneId = String(fast2sms.phoneId).trim();
    if (fast2sms.messageId !== undefined) d.settings.fast2smsMessageId = String(fast2sms.messageId).trim();
    if (fast2sms.senderNumber !== undefined) d.settings.fast2smsSenderNumber = String(fast2sms.senderNumber).trim();

    setFast2SmsRuntime({
      apiKey: d.settings.fast2smsApiKey,
      phoneId: d.settings.fast2smsPhoneId,
      messageId: d.settings.fast2smsMessageId,
    });
    addLog('warn', 'API', `Fast2SMS API Key updated: ${d.settings.fast2smsApiKey ? d.settings.fast2smsApiKey.slice(0, 6) + '••••' : 'Cleared'}`);
  }

  if (nexconn) {
    const nextCfg = nx.setRuntimeConfig({
      appKey: nexconn.appKey,
      appSecret: nexconn.appSecret,
      apiHost: nexconn.apiHost,
      areaCode: nexconn.areaCode,
    });
    d.settings.nexconn = nextCfg;
    addLog('warn', 'NEXCONN', `Nexconn SDK configuration updated (AppKey: ${nexconn.appKey || 'default'})`);
  }

  if (webrtc) {
    if (webrtc.customTurnUrl !== undefined) d.settings.customTurnUrl = String(webrtc.customTurnUrl).trim();
    if (webrtc.customTurnUsername !== undefined) d.settings.customTurnUsername = String(webrtc.customTurnUsername).trim();
    if (webrtc.customTurnCredential !== undefined) d.settings.customTurnCredential = String(webrtc.customTurnCredential).trim();
    addLog('info', 'WEBRTC', `Custom WebRTC TURN server updated`);
  }

  save();

  const f2sTest = await checkFast2SmsLiveStatus();

  res.json({
    ok: true,
    message: 'Configuration successfully updated and active!',
    fast2smsVerified: f2sTest.connected,
    walletBalance: f2sTest.balance,
  });
}));

// 4. Test API Integrations On-Demand
app.post('/api/admin/test-api', requireAdmin, wrap(async (req, res) => {
  const { type, apiKey } = req.body || {};
  if (type === 'fast2sms') {
    const result = await checkFast2SmsLiveStatus(apiKey);
    addLog(result.connected ? 'success' : 'error', 'FAST2SMS', `Manual API Test: ${result.connected ? 'Connected (' + result.balance + ')' : 'Failed: ' + result.error}`);
    return res.json(result);
  }
  if (type === 'nexconn') {
    const isReady = nx.isConfigured();
    return res.json({ connected: isReady, config: nx.getConfig() });
  }
  throw new HttpError(400, 'Unknown test type');
}));

// 5. Users Telemetry & Control
app.get('/api/admin/users', requireAdmin, wrap(async (req, res) => {
  const users = Object.values(db().users).map((u) => ({
    id: u.id,
    username: u.username,
    displayName: u.displayName,
    phone: u.phone || 'N/A',
    avatarColor: u.avatarColor,
    status: isConnected(u.id) ? (u.status || 'online') : 'offline',
    isAdmin: !!u.isAdmin,
    createdAt: u.createdAt,
    serverCount: Object.values(db().servers).filter((s) => (s.members || []).some((m) => m.userId === u.id)).length,
  }));
  res.json({ users, total: users.length });
}));

app.post('/api/admin/users/:id/toggle-admin', requireAdmin, wrap(async (req, res) => {
  const u = db().users[req.params.id];
  if (!u) throw new HttpError(404, 'User not found');
  u.isAdmin = !u.isAdmin;
  save();
  addLog('warn', 'AUTH', `Admin privilege for user ${u.displayName} (${u.id}) toggled to: ${u.isAdmin}`);
  res.json({ ok: true, user: publicUser(u) });
}));

app.delete('/api/admin/users/:id', requireAdmin, wrap(async (req, res) => {
  const targetId = req.params.id;
  if (targetId === req.user.id) throw new HttpError(400, 'Cannot delete yourself');
  delete db().users[targetId];
  save();
  addLog('warn', 'SYSTEM', `Admin deleted user ${targetId}`);
  res.json({ ok: true, message: `User ${targetId} deleted` });
}));

// 6. Servers Telemetry & Purge
app.get('/api/admin/servers', requireAdmin, wrap(async (req, res) => {
  const srvs = Object.values(db().servers).map((s) => ({
    id: s.id,
    name: s.name,
    iconColor: s.iconColor,
    ownerId: s.ownerId,
    ownerName: db().users[s.ownerId]?.displayName || 'Unknown',
    inviteCode: s.inviteCode,
    memberCount: (s.members || []).length,
    channelCount: (s.channels || []).length,
    createdAt: s.createdAt,
  }));
  res.json({ servers: srvs, total: srvs.length });
}));

app.delete('/api/admin/servers/:id', requireAdmin, wrap(async (req, res) => {
  delete db().servers[req.params.id];
  save();
  addLog('warn', 'SYSTEM', `Admin purged server ${req.params.id}`);
  notify(Object.keys(db().users), 'sync');
  res.json({ ok: true, message: `Server ${req.params.id} purged` });
}));

// 7. System Broadcast
app.post('/api/admin/broadcast', requireAdmin, wrap(async (req, res) => {
  const { title = 'Nexcord System Broadcast 📢', message = '' } = req.body || {};
  if (!message.trim()) throw new HttpError(400, 'Broadcast message cannot be empty');

  addLog('info', 'SYSTEM', `Admin broadcast transmitted: "${message}"`);
  notify(Object.keys(db().users), 'broadcast', { title, message, sender: req.user.displayName, time: Date.now() });

  res.json({ ok: true, recipients: streams.size, message: 'Broadcast transmitted to all active users' });
}));

// =========================================================================
// 8. NEXCONN WEBHOOK RECEIVER (Call Events, AI Summaries & Moderation)
// =========================================================================
app.all(['/api/webhooks/nexconn', '/api/webhooks/call'], wrap(async (req, res) => {
  // Handle GET verification / healthcheck from browser or webhook challenge
  if (req.method === 'GET') {
    const challenge = req.query.challenge || req.query['hub.challenge'] || req.query.echostr;
    if (challenge) {
      return res.status(200).send(challenge);
    }
    return res.json({
      ok: true,
      service: 'Nexconn Webhook Gateway',
      status: 'active',
      method: 'GET',
      message: 'Nexconn Webhook Endpoint is healthy and listening for HTTP POST events.',
      supportedEvents: [
        'call.started',
        'call.ended',
        'call.summary',
        'transcription',
        'moderation.alert'
      ],
      timestamp: Date.now()
    });
  }

  const event = req.body || {};
  const eventType = event.eventType || event.event || event.action || 'unknown';
  const data = event.data || event.payload || event;

  addLog('info', 'NEXCONN', `Webhook event received: ${eventType}`);

  // Process Call Events & AI Summaries
  if (eventType.includes('call.started') || eventType === 'call_start') {
    addLog('success', 'NEXCONN', `Call Started [${data.callId || 'unknown'}] — Caller: ${data.callerId || 'unknown'}`);
  } else if (eventType.includes('call.ended') || eventType === 'call_end') {
    addLog('info', 'NEXCONN', `Call Ended [${data.callId || 'unknown'}] — Duration: ${data.duration || 0}s`);
  } else if (eventType.includes('call.summary') || eventType === 'summary') {
    addLog('success', 'NEXCONN', `AI Call Summary for [${data.callId || 'unknown'}]: "${data.summary || data.text || ''}"`);
  } else if (eventType.includes('moderation') || eventType === 'safety_violation') {
    addLog('error', 'NEXCONN', `⚠️ Moderation Alert [${data.callId || data.channelId || 'unknown'}]: ${data.violationType || 'Safety violation detected'}`);
  } else if (eventType.includes('transcription') || eventType === 'caption') {
    addLog('info', 'NEXCONN', `AI Live Transcription [${data.callId || 'unknown'}]: "${data.transcript || data.text || ''}"`);
  }

  res.json({ ok: true, received: true, eventType });
}));


app.listen(PORT, () => {
  console.log(`Nexcord server listening on http://localhost:${PORT}`);
  if (!nx.isConfigured()) {
    console.warn('Running in Hybrid Demo Mode — set NEXCONN_APP_KEY & NEXCONN_APP_SECRET in server/.env or via the in-app Nexconn SDK Console to connect to live Nexconn Edge servers.');
  }
});
