/* GODZILLA mods server — Cloudflare Worker + D1 (database) + R2 (files).
   All security lives HERE, on the server. The website pages are only a front end. */

const MB = 1024 * 1024;
const enc = new TextEncoder();
const FAIL_WINDOW = 15 * 60e3;   // count login failures inside this window
const MAX_FAILS   = 5;           // failures allowed before lockout
const LOCK_TIME   = 30 * 60e3;   // lockout length
const SESSION_MS  = 2 * 60 * 60e3;
const UPLOADS_PER_HOUR = 5;
const MAX_PENDING_PER_IP = 10;

/* ---------------------------------------------------------------- helpers */
const SEC = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC, ...extra },
  });
}

function corsHeaders(env, req) {
  const origin = req.headers.get('Origin') || '';
  const allowed = (env.ALLOWED_ORIGIN || '').split(',').map(s => s.trim()).filter(Boolean);
  const h = { Vary: 'Origin' };
  if (allowed.includes(origin)) {
    h['Access-Control-Allow-Origin'] = origin;
    h['Access-Control-Allow-Headers'] = 'Authorization, Content-Type';
    h['Access-Control-Allow-Methods'] = 'GET, POST, DELETE, OPTIONS';
    h['Access-Control-Max-Age'] = '86400';
  }
  return h;
}

const sha = async s => new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(String(s))));
async function safeEq(a, b) {               // constant-time string compare
  const [x, y] = await Promise.all([sha(a), sha(b)]);
  let d = 0;
  for (let i = 0; i < 32; i++) d |= x[i] ^ y[i];
  return d === 0;
}
const b64u = u8 => btoa(String.fromCharCode(...u8)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function hmac(secret, data) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data))));
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function makeToken(env) {
  const nonce = b64u(crypto.getRandomValues(new Uint8Array(16)));
  const exp = Date.now() + SESSION_MS;
  const body = `${exp}.${nonce}`;
  return `${body}.${await hmac(env.SESSION_SECRET, body)}`;
}
async function authed(req, env) {
  if (!env.SESSION_SECRET) return false;
  const h = req.headers.get('Authorization') || '';
  const parts = (h.startsWith('Bearer ') ? h.slice(7) : '').split('.');
  if (parts.length !== 3 || !(Number(parts[0]) > Date.now())) return false;
  return safeEq(parts[2], await hmac(env.SESSION_SECRET, `${parts[0]}.${parts[1]}`));
}

function cleanLine(s, max) {
  return String(s ?? '').normalize('NFKC').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
function cleanText(s, max) {
  return String(s ?? '').normalize('NFKC').replace(/\r/g, '').replace(/[\u0000-\u0009\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
}
const creatorKey = s => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
function safeFileName(n) {
  n = String(n || 'mod').replace(/[^\w.\- ()\[\]]+/g, '_').replace(/^\.+/, '').slice(-100);
  return n || 'mod';
}
async function sniffImage(file) {
  const b = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const at = (i, str) => [...str].every((c, j) => b[i + j] === c.charCodeAt(0));
  if (b[0] === 0x89 && at(1, 'PNG')) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (at(0, 'GIF8')) return 'image/gif';
  if (at(0, 'RIFF') && at(8, 'WEBP')) return 'image/webp';
  return null;               // SVG/HTML etc. are rejected on purpose
}
const isFile = v => v && typeof v === 'object' && typeof v.arrayBuffer === 'function' && typeof v.size === 'number';

/* ----------------------------------------------------------------- entry */
export default {
  async fetch(req, env, ctx) {
    const cors = corsHeaders(env, req);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    let res;
    try { res = await route(req, env, ctx); }
    catch (e) { console.error(e); res = json({ error: 'Server error.' }, 500); }
    for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
    return res;
  },
};

async function route(req, env, ctx) {
  const url = new URL(req.url);
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const m = req.method;
  const ip = req.headers.get('CF-Connecting-IP') || '0.0.0.0';
  let x;

  if (p === '/api/mods' && m === 'GET') return listPublic(req, env, url);
  if (p === '/api/mods' && m === 'POST') return upload(req, env, ip);
  if ((x = p.match(/^\/api\/mods\/([0-9a-f-]{36})\/(image|download)$/)) && m === 'GET')
    return x[2] === 'image' ? serveImage(env, x[1], false) : serveDownload(env, ctx, x[1]);

  if (p === '/api/admin/login' && m === 'POST') return login(req, env, ip);

  if (p.startsWith('/api/admin/')) {
    if (!(await authed(req, env))) return json({ error: 'Unauthorized' }, 401);

    if (p === '/api/admin/mods' && m === 'GET') {
      const { results } = await env.DB.prepare(
        `SELECT m.id,m.title,m.description,m.creator,m.file_name,m.file_size,m.status,m.ip,m.created_at,m.downloads,
                (b.ip IS NOT NULL) AS banned
         FROM mods m LEFT JOIN bans b ON b.ip = m.ip ORDER BY m.created_at DESC LIMIT 500`).all();
      return json({ mods: results });
    }
    if ((x = p.match(/^\/api\/admin\/mods\/([0-9a-f-]{36})\/status$/)) && m === 'POST') {
      const { status } = await req.json().catch(() => ({}));
      if (!['approved', 'denied', 'pending'].includes(status)) return json({ error: 'Bad status.' }, 400);
      const r = await env.DB.prepare('UPDATE mods SET status=?, reviewed_at=? WHERE id=?').bind(status, Date.now(), x[1]).run();
      return json({ ok: true, changed: r.meta.changes });
    }
    if ((x = p.match(/^\/api\/admin\/mods\/([0-9a-f-]{36})$/)) && m === 'DELETE') {
      const row = await env.DB.prepare('SELECT image_key,file_key FROM mods WHERE id=?').bind(x[1]).first();
      if (!row) return json({ error: 'Not found.' }, 404);
      await env.FILES.delete([row.image_key, row.file_key]);
      await env.DB.prepare('DELETE FROM mods WHERE id=?').bind(x[1]).run();
      return json({ ok: true });
    }
    if ((x = p.match(/^\/api\/admin\/mods\/([0-9a-f-]{36})\/(image|download)$/)) && m === 'GET')
      return x[2] === 'image' ? serveImage(env, x[1], true) : serveDownload(env, null, x[1], true);

    if (p === '/api/admin/bans' && m === 'GET') {
      const { results } = await env.DB.prepare('SELECT ip,reason,created_at FROM bans ORDER BY created_at DESC').all();
      return json({ bans: results });
    }
    if (p === '/api/admin/bans' && m === 'POST') {
      const b = await req.json().catch(() => ({}));
      const target = String(b.ip || '').trim();
      if (!/^[0-9a-fA-F:.]{3,45}$/.test(target)) return json({ error: 'That is not a valid IP address.' }, 400);
      await env.DB.prepare('INSERT OR REPLACE INTO bans (ip,reason,created_at) VALUES (?,?,?)')
        .bind(target, cleanLine(b.reason, 200), Date.now()).run();
      await env.DB.prepare("UPDATE mods SET status='denied', reviewed_at=? WHERE ip=? AND status='pending'").bind(Date.now(), target).run();
      return json({ ok: true });
    }
    if ((x = p.match(/^\/api\/admin\/bans\/(.+)$/)) && m === 'DELETE') {
      await env.DB.prepare('DELETE FROM bans WHERE ip=?').bind(decodeURIComponent(x[1])).run();
      return json({ ok: true });
    }
  }
  return json({ error: 'Not found.' }, 404);
}

/* ------------------------------------------------------------ public API */
async function listPublic(req, env, url) {
  const c = creatorKey(cleanLine(url.searchParams.get('creator') || '', 32));
  const q = c
    ? env.DB.prepare("SELECT * FROM mods WHERE status IN ('approved','pending') AND creator_key=? ORDER BY created_at DESC LIMIT 200").bind(c)
    : env.DB.prepare("SELECT * FROM mods WHERE status IN ('approved','pending') ORDER BY created_at DESC LIMIT 200");
  const { results } = await q.all();
  return json({
    limits: { file: Number(env.MAX_FILE_MB) || 40, image: Number(env.MAX_IMAGE_MB) || 5 },
    // IP address is never included in public output
    mods: results.map(r => ({
      id: r.id, title: r.title, description: r.description, creator: r.creator,
      status: r.status, size: r.file_size, downloads: r.downloads, created: r.created_at,
    })),
  }, 200, { 'Cache-Control': 'public, max-age=15' });
}

async function upload(req, env, ip) {
  if (await env.DB.prepare('SELECT 1 FROM bans WHERE ip=?').bind(ip).first())
    return json({ error: 'You are not allowed to upload mods.' }, 403);

  const maxFile = (Number(env.MAX_FILE_MB) || 40) * MB, maxImg = (Number(env.MAX_IMAGE_MB) || 5) * MB;
  if ((Number(req.headers.get('Content-Length')) || 0) > maxFile + maxImg + MB)
    return json({ error: 'Upload is too large.' }, 413);

  let form;
  try { form = await req.formData(); } catch { return json({ error: 'Invalid upload.' }, 400); }

  if (form.get('website')) return json({ ok: true });            // honeypot: bots fill this in

  const title = cleanLine(form.get('title'), 80);
  const description = cleanText(form.get('description'), 1000);
  const creator = cleanLine(form.get('creator'), 32);
  const image = form.get('image'), file = form.get('file');

  if (!title) return json({ error: 'Title is required.' }, 400);
  if (!description) return json({ error: 'Description is required.' }, 400);
  if (!/^[\p{L}\p{N}][\p{L}\p{N} _.\-]{1,31}$/u.test(creator))
    return json({ error: 'Creator name must be 2-32 characters: letters, numbers, spaces, . _ -' }, 400);
  if (!isFile(image) || !isFile(file)) return json({ error: 'Image and mod file are required.' }, 400);
  if (image.size < 1 || image.size > maxImg) return json({ error: `Image must be under ${env.MAX_IMAGE_MB || 5} MB.` }, 400);
  if (file.size < 1 || file.size > maxFile) return json({ error: `Mod file must be under ${env.MAX_FILE_MB || 40} MB.` }, 400);

  const imageType = await sniffImage(image);
  if (!imageType) return json({ error: 'Image must be a real PNG, JPG, GIF or WEBP.' }, 400);

  const hourAgo = Date.now() - 3600e3;
  const recent = await env.DB.prepare('SELECT COUNT(*) c FROM mods WHERE ip=? AND created_at>?').bind(ip, hourAgo).first();
  if (recent.c >= UPLOADS_PER_HOUR) return json({ error: 'Upload limit reached. Try again later.' }, 429);
  const pend = await env.DB.prepare("SELECT COUNT(*) c FROM mods WHERE ip=? AND status='pending'").bind(ip).first();
  if (pend.c >= MAX_PENDING_PER_IP) return json({ error: 'You have too many mods waiting for approval.' }, 429);

  const id = crypto.randomUUID();
  const imageKey = `img/${id}`, fileKey = `mod/${id}`;
  await env.FILES.put(imageKey, image, { httpMetadata: { contentType: imageType } });
  try {
    await env.FILES.put(fileKey, file);
    await env.DB.prepare(
      `INSERT INTO mods (id,title,description,creator,creator_key,image_key,image_type,file_key,file_name,file_size,status,ip,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,'pending',?,?)`)
      .bind(id, title, description, creator, creatorKey(creator), imageKey, imageType, fileKey, safeFileName(file.name), file.size, ip, Date.now()).run();
  } catch (e) {
    await env.FILES.delete([imageKey, fileKey]);
    throw e;
  }
  return json({ ok: true, id }, 201);
}

async function serveImage(env, id, isAdmin) {
  const row = await env.DB.prepare('SELECT image_key,image_type,status FROM mods WHERE id=?').bind(id).first();
  if (!row || (!isAdmin && row.status === 'denied')) return json({ error: 'Not found.' }, 404);
  const obj = await env.FILES.get(row.image_key);
  if (!obj) return json({ error: 'Not found.' }, 404);
  return new Response(obj.body, { headers: {
    'Content-Type': row.image_type, ...SEC,
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': isAdmin ? 'no-store' : 'public, max-age=3600',
    'Cross-Origin-Resource-Policy': 'cross-origin',
  } });
}

async function serveDownload(env, ctx, id, isAdmin = false) {
  const row = await env.DB.prepare('SELECT file_key,file_name,file_size,status FROM mods WHERE id=?').bind(id).first();
  if (!row) return json({ error: 'Not found.' }, 404);
  if (!isAdmin && row.status !== 'approved') return json({ error: 'Waiting for approval.' }, 403);
  const obj = await env.FILES.get(row.file_key);
  if (!obj) return json({ error: 'Not found.' }, 404);
  if (!isAdmin) ctx.waitUntil(env.DB.prepare('UPDATE mods SET downloads=downloads+1 WHERE id=?').bind(id).run());
  const name = row.file_name;
  return new Response(obj.body, { headers: {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${name.replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    'Content-Length': String(row.file_size),
    ...SEC, 'Cache-Control': 'no-store',
  } });
}

/* ----------------------------------------------------------- admin login */
async function login(req, env, ip) {
  if (!env.ADMIN_USER || !env.ADMIN_PASS || !env.SESSION_SECRET)
    return json({ error: 'Admin is not configured on the server.' }, 503);
  if (await env.DB.prepare('SELECT 1 FROM bans WHERE ip=?').bind(ip).first())
    return json({ error: 'Access denied.' }, 403);

  const now = Date.now();
  const row = await env.DB.prepare('SELECT * FROM login_fails WHERE ip=?').bind(ip).first();
  if (row && row.locked_until > now)
    return json({ error: 'Too many failed attempts. Try again later.' }, 429);

  const body = await req.json().catch(() => ({}));
  // both comparisons always run (no early exit), each constant-time
  const okU = await safeEq(body.username ?? '', env.ADMIN_USER);
  const okP = await safeEq(body.password ?? '', env.ADMIN_PASS);

  if (okU && okP) {
    await env.DB.prepare('DELETE FROM login_fails WHERE ip=?').bind(ip).run();
    return json({ token: await makeToken(env), expires: now + SESSION_MS });
  }

  let count = 1, first = now;
  if (row && now - row.first_at < FAIL_WINDOW) { count = row.count + 1; first = row.first_at; }
  const lockedUntil = count >= MAX_FAILS ? now + LOCK_TIME : 0;
  await env.DB.prepare('INSERT OR REPLACE INTO login_fails (ip,count,first_at,locked_until) VALUES (?,?,?,?)')
    .bind(ip, count, first, lockedUntil).run();
  await sleep(600);                                             // slow down guessing
  return json({ error: 'Invalid credentials.' }, 401);
}
