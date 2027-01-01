// 小源音乐 - 基于【统一音乐源 v1.0.0】的 GD 音乐台代理服务
// GD API 文档：https://music-api.gdstudio.xyz/api.php
const http = require('http');
const https = require('https');
const { URL } = require('url');
const fs = require('fs');
const zlib = require('zlib');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3721;
const LX_REQUEST_KEY = process.env.LX_REQUEST_KEY || '';
// 小源自己的酷狗会员登录凭证（在 Render 环境变量里填，绝不写进代码/仓库）
const KUGOU_COOKIE = process.env.KUGOU_COOKIE || '';
const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const SOURCE_DIR = path.join(ROOT, 'sources');

// HTTP 连接池复用——避免每次请求重新建立 TCP 连接
const keepAliveAgent = new https.Agent({ keepAlive: true, maxSockets: 20, maxFreeSockets: 10 });

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type,Range,User-Agent,Referer',
};

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const DEFAULT_HEADERS = {
  'User-Agent': UA,
  Accept: '*/*',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
};
const NETEASE_HEADERS = {
  ...DEFAULT_HEADERS,
  Referer: 'https://music.163.com/',
};
// 访问者真实IP（Render/Cloudflare 转发头）。网易云会员播放链接绑定取链时的IP：
// 取链时带上听歌手机的IP，链接就绑手机，手机直连国内CDN能播；绑服务器IP则手机403、
// 服务器中转又被CDN拒（2026-12-21凌晨实测：/api/stream 中转失败回退302直链，异IP取链403）。
function clientIpOf(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = xff || String(req.headers['cf-connecting-ip'] || '').trim() || String(req.socket && req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  return /^[0-9a-fA-F.:]+$/.test(ip) ? ip : '';
}

// sources 目录下的音源文件
const SOURCE_FILES = (() => {
  try {
    return fs.readdirSync(SOURCE_DIR).filter((f) => f.endsWith('.js'));
  } catch {
    return [];
  }
})();

const SOURCE_INFO = {
  key: 'unified',
  name: '统一音乐源',
  color: '#e8873a',
  files: SOURCE_FILES,
  hot: [
    { name: '热歌榜', id: '3778678' },
    { name: '新歌榜', id: '3779629' },
    { name: '飙升榜', id: '19723756' },
    { name: '戏腔', id: '6642627811' },
    { name: '流行', id: '8596628206' },
    { name: '抖音热歌', id: '2809513713' },
    { name: '民谣', id: '2770902965' },
    { name: 'DJ', id: '8875052202' },
  ],
};

fs.mkdirSync(DATA_DIR, { recursive: true });

// ========== 工具函数 ==========

const APP_VERSION = '2026.12.27.32';
function writeJson(res, code, data) {
  const body = Buffer.from(JSON.stringify(data));
  if (body.length > 1024) {
    res.writeHead(code, { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip' });
    res.end(zlib.gzipSync(body));
  } else {
    res.writeHead(code, { ...CORS, 'Content-Type': 'application/json; charset=utf-8' });
    res.end(body);
  }
}

let staticGzipCache = {};
function serveFile(req, res, filePath, contentType) {
  fs.stat(filePath, (err, stats) => {
    if (err) {
      res.writeHead(404, { ...CORS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404');
      return;
    }
    var fileSize = stats.size;
    var range = req.headers.range;
    if (range) {
      // iOS Safari 要求 206 Partial Content 才播放视频
      var parts = range.replace(/bytes=/, '').split('-');
      var start = parseInt(parts[0], 10);
      var end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
      var chunkSize = end - start + 1;
      res.writeHead(206, {
        ...CORS,
        'Content-Type': contentType,
        'Content-Range': 'bytes ' + start + '-' + end + '/' + fileSize,
        'Content-Length': chunkSize,
        'Accept-Ranges': 'bytes',
        'Cache-Control': (contentType.includes('html') || filePath.endsWith('sw.js')) ? 'no-store' : (contentType.includes('video') ? 'public, max-age=604800, immutable' : 'public, max-age=3600'),
      });
      fs.createReadStream(filePath, { start: start, end: end }).pipe(res);
    } else if (/(html|javascript|json|svg)/.test(contentType) && /gzip/.test(req.headers['accept-encoding'] || '')) {
      // 国内访问海外服务器：页面压缩后体积小很多，打开更快
      const gz = (staticGzipCache.path === filePath && staticGzipCache.mtimeMs === stats.mtimeMs)
        ? staticGzipCache.gz
        : (() => { const g = zlib.gzipSync(fs.readFileSync(filePath)); staticGzipCache = { path: filePath, mtimeMs: stats.mtimeMs, gz: g }; return g; })();
      res.writeHead(200, {
        ...CORS,
        'Content-Type': contentType,
        'Content-Encoding': 'gzip',
        'Content-Length': gz.length,
        'Cache-Control': (contentType.includes('html') || filePath.endsWith('sw.js')) ? 'no-store' : 'public, max-age=3600',
      });
      res.end(gz);
    } else {
      res.writeHead(200, {
        ...CORS,
        'Content-Type': contentType,
        'Content-Length': fileSize,
        'Accept-Ranges': 'bytes',
        'Cache-Control': (contentType.includes('html') || filePath.endsWith('sw.js')) ? 'no-store' : (contentType.includes('video') ? 'public, max-age=604800, immutable' : 'public, max-age=3600'),
      });
      fs.createReadStream(filePath).pipe(res);
    }
  });
}

function requestText(target, options = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(target); } catch (e) { reject(e); return; }
    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.request(parsed, {
      method: options.method || 'GET',
      headers: { ...DEFAULT_HEADERS, ...(options.headers || {}) },
      timeout: options.timeout || 8000,
      agent: parsed.protocol === 'https:' ? keepAliveAgent : undefined,
    }, (upstream) => {
      if (upstream.statusCode >= 300 && upstream.statusCode < 400 && upstream.headers.location) {
        upstream.resume();
        requestText(new URL(upstream.headers.location, parsed).toString(), options).then(resolve).catch(reject);
        return;
      }
      let body = '';
      upstream.setEncoding('utf8');
      upstream.on('data', (c) => { body += c; });
      upstream.on('end', () => resolve({ statusCode: upstream.statusCode, headers: upstream.headers, body }));
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function getJson(target, options = {}) {
  const res = await requestText(target, options);
  try { return JSON.parse(res.body); } catch { return { raw: res.body, code: res.statusCode }; }
}

function uniqBy(items, keyFn) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = keyFn(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function fixHttpUrl(value) {
  if (!value || typeof value !== 'string') return '';
  if (value.startsWith('//')) return 'https:' + value;
  if (value.startsWith('http:')) return value.replace(/^http:/, 'https:');
  return value;
}

// ========== GD API 调用 ==========

const GD_BASE = 'https://music-api.gdstudio.xyz/api.php';

async function gdUrl(songId, quality = '740') {
  const url = `${GD_BASE}?types=url&source=netease&id=${encodeURIComponent(songId)}&br=${quality}`;
  const data = await getJson(url, {
    timeout: 5000,
    headers: { Referer: 'https://music.gdstudio.xyz/', 'X-Requested-With': 'XMLHttpRequest' },
  });
  return extractUrl(data);
}

// 对应音源文件的 extractUrlFromResponse
function extractUrl(data) {
  if (!data) return null;
  if (typeof data === 'string') return data.startsWith('http') ? data : null;
  if (Array.isArray(data)) {
    for (const item of data) {
      const u = extractUrl(item);
      if (u) return u;
    }
    return null;
  }
  if (typeof data === 'object') {
    if (typeof data.url === 'string' && data.url.startsWith('http')) return data.url;
    if (data.data) {
      const u = extractUrl(data.data);
      if (u) return u;
    }
    for (const value of Object.values(data)) {
      if (typeof value === 'string' && value.startsWith('http')) return value;
    }
  }
  return null;
}

const lyricCache = new Map();
const imgCache = new Map();

// ========== 完整版兜底：酷狗/酷我等平台同名歌曲 ==========
// 网易云直连对 VIP/版权歌曲只给 30 秒试听；GD/LX 不可用时，
// 按歌名+歌手在酷我精确匹配同名完整版，避免只能播 30s。

function normalizeSongText(value) {
  return String(value || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .toLowerCase()
    .replace(/[\s\-_·・,，.。:：;；'’"“”‘’()（）\[\]【】]/g, '');
}

function kuwoField(chunk, field) {
  const m = chunk.match(new RegExp("'" + field + "':'([^']*)'"));
  return m ? m[1] : '';
}

async function kuwoFullUrl(name, artist, quality, wantDuration) {
  const cleanName = String(name || '').trim();
  if (!cleanName) return '';
  const artists = String(artist || '').split(/[\/、&＆,，]/).map((a) => a.trim()).filter(Boolean);
  const wantName = normalizeSongText(cleanName);
  const wantArtists = artists.map(normalizeSongText).filter(Boolean);
  const keywords = [];
  if (artists[0]) keywords.push(`${cleanName} ${artists[0]}`);
  if (artists[1]) keywords.push(`${cleanName} ${artists[1]}`);
  keywords.push(cleanName);
  let best = null;
  const bodies = await Promise.all(keywords.map(async (keyword) => {
    const searchUrl = 'http://search.kuwo.cn/r.s?all=' + encodeURIComponent(keyword) +
      '&ft=music&itemset=web_2013&client=kt&pn=0&rn=30&rformat=json&encoding=utf8';
    try { return String((await requestText(searchUrl, { timeout: 8000 })).body || ''); } catch { return ''; }
  }));
  for (const body of bodies) {
    const chunks = body.split("},{'AARTIST'");
    for (const chunk of chunks) {
      const songName = kuwoField(chunk, 'SONGNAME') || kuwoField(chunk, 'NAME');
      const songArtist = kuwoField(chunk, 'ARTIST');
      const rid = kuwoField(chunk, 'MUSICRID');
      const duration = parseInt(kuwoField(chunk, 'DURATION'), 10) || 0;
      if (!rid || duration < 90) continue;
      if (kuwoField(chunk, 'listen_fragment') === '1') continue;
      const nName = normalizeSongText(songName);
      const nArtist = normalizeSongText(songArtist);
      // 拒绝翻唱/DJ/伴奏等非原唱版本（原歌名本身带这些词时除外）
      const badMarkers = ['dj', 'remix', '伴奏', '翻唱', '铃声', '纯音乐', '钢琴版', '吉他版', '抖音', '快手', '变速', '慢摇', '串烧', '完整版', '高清版'];
      if (badMarkers.some((m) => nName.includes(m) && !wantName.includes(m))) continue;
      // 歌名必须完全一致，或仅多出原唱歌手名（如“屋顶温岚周杰伦”）
      const extra = nName.startsWith(wantName) ? nName.slice(wantName.length) : null;
      const nameExact = nName === wantName;
      const nameWithArtists = extra !== null && extra.length > 0 &&
        wantArtists.length > 0 && wantArtists.every((a) => extra.includes(a));
      if (!nameExact && !nameWithArtists) continue;
      if (nName.includes('cover') && !wantName.includes('cover')) continue;
      const candArtists = String(songArtist || '').split(/[&＆\/、,，]/).map(normalizeSongText).filter(Boolean);
      const artistStrict = wantArtists.length > 0 && candArtists.length > 0 &&
        candArtists.every((a) => wantArtists.includes(a));
      let durationDiff = 0;
      if (wantDuration > 0) {
        durationDiff = Math.abs(duration - wantDuration);
        if (durationDiff > Math.max(20, wantDuration * 0.08)) continue;
      }
      // 一档：原唱歌手严格对上；二档：歌名一致且时长几乎相同（多为原版录音换名上传），
      // 保证能完整播放，又尽量不播错版本。翻唱/DJ/伴奏在上面已被拒绝。
      // 小源已确认：优先保证原唱。歌手对不上的一律不用，宁可播原唱 30 秒试听也不播错歌。
      if (!artistStrict) continue;
      const tier = 1;
      const albumText = kuwoField(chunk, 'ALBUM');
      if (albumText.includes('翻唱')) continue;
      const playCnt = parseInt(kuwoField(chunk, 'PLAYCNT'), 10) || 0;
      const score = (tier === 1 ? 1000 : 0) + (nameExact ? 100 : 60) + candArtists.length * 5 - durationDiff + Math.min(playCnt, 5000) / 1000;
      if (!best || score > best.score) best = { rid, score };
    }
  }
  if (!best) return '';
  const br = String(quality) === '128' ? '128kmp3' : '320kmp3';
  const play = await requestText(
    `http://antiserver.kuwo.cn/anti.s?format=mp3&rid=${encodeURIComponent(best.rid)}&type=convert_url&br=${br}`,
    { timeout: 8000 }
  );
  const url = String(play.body || '').trim();
  return url.startsWith('http') ? fixHttpUrl(url) : '';
}

const playUrlCache = new Map();


// ========== 酷狗扫码登录（小源用酷狗App扫一下即可，不用找秘钥） ==========
// 扫码成功后 token 只存在服务器内存和 data/ 目录里，绝不返回给浏览器、绝不写进仓库。
let kugouAuth = null;
let kugouDebug = '';
try {
  const saved = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'kugou-auth.json'), 'utf8'));
  if (saved && saved.token && saved.userid) kugouAuth = saved;
} catch {}
function kugouLoggedIn() { return Boolean(KUGOU_COOKIE || (kugouAuth && kugouAuth.token)); }
function kgMd5(str) { return crypto.createHash('md5').update(String(str)).digest('hex'); }
function kgMid() { return BigInt('0x' + kgMd5('xiaoyuan-player-' + ((kugouAuth && kugouAuth.userid) || 'guest'))).toString(); }
function kgDfid() {
  if (kugouAuth && kugouAuth.dfid) return kugouAuth.dfid;
  const chars = '1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let out = '';
  for (let i = 0; i < 24; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}
function kgCookieHeader() {
  if (KUGOU_COOKIE) return KUGOU_COOKIE;
  if (kugouAuth && kugouAuth.token) {
    return `token=${kugouAuth.token}; userid=${kugouAuth.userid}; kg_dfid=${kgDfid()}; kg_mid=${kgMid()}`;
  }
  return '';
}
function kgSign(params, type) {
  const salt = type === 'web' ? 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt' : 'OIlwieks28dk2k092lksi2UIkp';
  const str = type === 'web'
    ? Object.keys(params).map((k) => `${k}=${params[k]}`).sort().join('')
    : Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('');
  return kgMd5(salt + str + salt);
}
async function kgSignedGet(base, urlPath, params, type, extraHeaders) {
  const clienttime = Math.floor(Date.now() / 1000);
  const all = Object.assign(
    { dfid: '-', mid: kgMid(), uuid: '-', appid: 1005, clientver: 20489, clienttime },
    params
  );
  all.signature = kgSign(all, type);
  const qs = new URLSearchParams(Object.entries(all).map(([k, v]) => [k, String(v)])).toString();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const resp = await fetch(`${base}${urlPath}?${qs}`, {
      signal: ctrl.signal,
      headers: Object.assign({
        'User-Agent': 'Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi',
        dfid: String(all.dfid), clienttime: String(clienttime), mid: String(all.mid),
        'kg-rc': '1', 'kg-thash': '5d816a0', 'kg-rec': '1', 'kg-rf': 'B9EDA08A64250DEFFBCADDEE00F8F25F',
      }, extraHeaders || {}),
    });
    return await resp.json().catch(() => ({}));
  } finally { clearTimeout(timer); }
}
async function kugouQrKey() {
  const data = await kgSignedGet('https://login-user.kugou.com', '/v2/qrcode', {
    appid: 1001, type: 1, plat: 4,
    qrcode_txt: 'https://h5.kugou.com/apps/loginQRCode/html/index.html?appid=1005&',
    srcappid: 2919,
  }, 'web');
  const d = (data && data.data) || {};
  return { key: d.qrcode || '', img: d.qrcode_img || '' };
}
async function kugouQrCheck(key) {
  const data = await kgSignedGet('https://login-user.kugou.com', '/v2/get_userinfo_qrcode', {
    plat: 4, srcappid: 2919, qrcode: key,
  }, 'web');
  const d = (data && data.data) || {};
  const status = Number(d.status || 0);
  if (status === 4 && d.token && d.userid) {
    kugouAuth = { token: String(d.token), userid: String(d.userid), dfid: kgDfid(), time: Date.now() };
    try { fs.writeFileSync(path.join(DATA_DIR, 'kugou-auth.json'), JSON.stringify(kugouAuth)); } catch {}
    playUrlCache.clear();
  }
  return status;
}
// 带会员身份走酷狗官方取歌接口（v5/url）
async function kugouV5Url(cand) {
  const hash = String(cand.hash || '').toLowerCase();
  const userid = (kugouAuth && kugouAuth.userid) || '0';
  for (const quality of [128, 320]) {
    const params = {
      dfid: kgDfid(), clientver: 11430, album_id: Number(cand.albumId || 0), area_code: 1,
      hash, ssa_flag: 'is_fromtrack', version: 11430, page_id: 151369488, quality,
      album_audio_id: Number(cand.albumAudioId || 0), behavior: 'play', pid: 2, cmd: 26,
      pidversion: 3001, IsFreePart: 0, ppage_id: '463467626,350369493,788954147',
      cdnBackup: 1, module: '',
    };
    if (kugouAuth && kugouAuth.token) { params.token = kugouAuth.token; params.userid = userid; }
    params.key = kgMd5(`${hash}57ae12eb6890223e355ccfcb74edf70d1005${kgMid()}${userid}`);
    const data = await kgSignedGet('https://gateway.kugou.com', '/v5/url', params, 'android',
      { 'x-router': 'trackercdn.kugou.com' });
    const d = (data && data.data) || {};
    const pick = (v) => fixHttpUrl(Array.isArray(v) ? (v[0] || '') : (typeof v === 'string' ? v : ''));
    const url = pick(d.url) || pick(d.backup_url) || pick(d.play_url) || pick(d.playUrl);
    kugouDebug += ` v5 q=${quality} errcode=${(data && data.errcode) || 0} status=${(data && data.status) || 0} keys=${Object.keys(d).join(',').slice(0, 120)} got=${Boolean(url)}`;
    if (url && url.startsWith('http')) return url;
  }
  return '';
}

function kgAuthCookieValue() {
  if (!kugouAuth || !kugouAuth.token) return '';
  return Buffer.from(JSON.stringify(kugouAuth)).toString('base64url');
}
// 网站更新重新部署会清空服务器文件，登录就掉了。
// 扫码成功时把登录凭证存一份到小源自己手机浏览器的 Cookie 里（httpOnly，页面脚本读不到），
// 之后他打开网站时服务器自动恢复登录，不用再扫。
function kgRestoreFromCookie(req) {
  if (kugouAuth && kugouAuth.token) return;
  const m = /(?:^|;\s*)xy_kg=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return;
  try {
    const saved = JSON.parse(Buffer.from(decodeURIComponent(m[1]), 'base64url').toString('utf8'));
    if (saved && saved.token && saved.userid) {
      kugouAuth = saved;
      try { fs.writeFileSync(path.join(DATA_DIR, 'kugou-auth.json'), JSON.stringify(kugouAuth)); } catch {}
    }
  } catch {}
}


async function kgSignedPost(base, urlPath, params, dataObj, extraHeaders) {
  const clienttime = Math.floor(Date.now() / 1000);
  const all = Object.assign(
    { dfid: kgDfid(), mid: kgMid(), uuid: '-', appid: 1005, clientver: 20489, clienttime },
    params
  );
  if (kugouAuth && kugouAuth.token && !all.token) { all.token = kugouAuth.token; all.userid = kugouAuth.userid; }
  const body = JSON.stringify(dataObj);
  const salt = 'OIlwieks28dk2k092lksi2UIkp';
  const str = Object.keys(all).sort().map((k) => `${k}=${all[k]}`).join('');
  all.signature = kgMd5(salt + str + body + salt);
  const qs = new URLSearchParams(Object.entries(all).map(([k, v]) => [k, String(v)])).toString();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const resp = await fetch(`${base}${urlPath}?${qs}`, {
      method: 'POST', signal: ctrl.signal, body,
      headers: Object.assign({
        'User-Agent': 'Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi',
        'Content-Type': 'application/json;charset=utf-8',
        dfid: String(all.dfid), clienttime: String(clienttime), mid: String(all.mid),
        'kg-rc': '1', 'kg-thash': '5d816a0', 'kg-rec': '1', 'kg-rf': 'B9EDA08A64250DEFFBCADDEE00F8F25F',
      }, extraHeaders || {}),
    });
    return await resp.json().catch(() => ({}));
  } finally { clearTimeout(timer); }
}
let kugouVipToken = '';
async function kugouFetchVipToken() {
  if (kugouVipToken || !kugouAuth || !kugouAuth.token) return kugouVipToken;
  try {
    const data = await kgSignedGet('https://kugouvip.kugou.com', '/v1/get_union_vip',
      { busi_type: 'concept', token: kugouAuth.token, userid: kugouAuth.userid, dfid: kgDfid() }, 'android');
    const d = (data && data.data) || {};
    kugouVipToken = d.vip_token || d.viptoken || (d.vip && d.vip.vip_token) || '';
    kugouDebug += ` isVip=${d.is_vip} vipType=${d.vip_type} vipEnd=${d.m_y_endtime || d.vip_end_time || ''} vipTok=${Boolean(kugouVipToken)}`;
  } catch (e) { kugouDebug += ' vipErr=' + (e && e.message); }
  return kugouVipToken;
}
// 新版取歌接口 v6/priv_url（带会员 token）
async function kugouV6Url(cand) {
  const hash = String(cand.hash || '').toLowerCase();
  const userid = Number((kugouAuth && kugouAuth.userid) || 0);
  const vipToken = await kugouFetchVipToken();
  const variants = [
    { pid: '2', salt: '57ae12eb6890223e355ccfcb74edf70d', label: 'std' },
    { pid: '411', salt: '185672dd44712f60bb1736df5a377e82', label: 'lite' },
  ];
  for (const v of variants) {
    const dataMap = {
      area_code: '1', behavior: 'play',
      qualities: ['128', '320', 'flac', 'high'],
      resource: {
        album_audio_id: Number(cand.albumAudioId || 0), collect_list_id: '3',
        collect_time: Date.now(), hash, id: 0, page_id: 1, type: 'audio',
      },
      token: (kugouAuth && kugouAuth.token) || '',
      tracker_param: {
        all_m: 1, auth: '', is_free_part: 0,
        key: kgMd5(`${hash}${v.salt}1005${kgMid()}${userid}`),
        module_id: 0, need_climax: 1, need_xcdn: 1, open_time: '',
        pid: v.pid, pidversion: '3001', priv_vip_type: '6', viptoken: vipToken || '',
      },
      userid: String(userid), vip: 6,
    };
    const data = await kgSignedPost('http://gateway.kugou.com', '/v6/priv_url', {}, dataMap,
      { 'x-router': 'tracker.kugou.com' });
    const d = (data && data.data) || {};
    let url = '';
    const scan = (x) => {
      if (url || !x) return;
      if (typeof x === 'string' && x.startsWith('http') && /\.(mp3|m4a|flac)/i.test(x)) { url = fixHttpUrl(x); return; }
      if (Array.isArray(x)) x.forEach(scan);
      else if (typeof x === 'object') Object.values(x).forEach(scan);
    };
    scan(d);
    kugouDebug += ` v6${v.label} err=${(data && data.errcode) || 0} st=${(data && data.status) || 0} keys=${Object.keys(d).join(',').slice(0, 80)} got=${Boolean(url)}`;
    if (url && url.startsWith('http')) return url;
  }
  return '';
}
const KG_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDIAG7QOELSYoIJvTFJhMpe1s/gbjDJX51HBNnEl5HXqTW6lQ7LC8jr9fWZTwusknp+sVGzwd40MwP6U5yDE27M/X1+UR4tvOGOqp94TJtQ1EPnWGWXngpeIW5GxoQGao1rmYWAu6oi1z9XkChrsUdC6DJE5E221wf/4WLFxwAtRQIDAQAB
-----END PUBLIC KEY-----`;
function kgPlaylistAesEncrypt(dataObj) {
  const key = crypto.randomBytes(3).toString('hex');
  const md5Key = kgMd5(key);
  const cipher = crypto.createCipheriv('aes-128-cbc',
    Buffer.from(md5Key.substring(0, 16)), Buffer.from(md5Key.substring(16, 32)));
  const str = Buffer.concat([cipher.update(JSON.stringify(dataObj), 'utf8'), cipher.final()]).toString('base64');
  return { key, str };
}
function kgPlaylistAesDecrypt(base64, key) {
  const md5Key = kgMd5(key);
  const decipher = crypto.createDecipheriv('aes-128-cbc',
    Buffer.from(md5Key.substring(0, 16)), Buffer.from(md5Key.substring(16, 32)));
  const text = Buffer.concat([decipher.update(Buffer.from(base64, 'base64')), decipher.final()]).toString('utf8');
  try { return JSON.parse(text); } catch { return text; }
}
// 注册设备拿 dfid：酷狗取歌接口认注册过的设备，没注册时返回空地址
async function kugouRegisterDev() {
  if (!kugouAuth || kugouAuth.registered) return;
  const guid = kgMd5('xiaoyuan-' + kugouAuth.userid).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, '$1-$2-$3-$4-$5');
  const dataMap = {
    availableRamSize: 4983533568, availableRomSize: 48114719, availableSDSize: 48114717,
    basebandVer: '', batteryLevel: 100, batteryStatus: 3, brand: 'Redmi',
    buildSerial: 'unknown', device: 'marble', imei: guid, imsi: '',
    manufacturer: 'Xiaomi', uuid: guid, accelerometer: false, accelerometerValue: '',
    gravity: false, gravityValue: '', gyroscope: false, gyroscopeValue: '',
    light: false, lightValue: '', magnetic: false, magneticValue: '',
    orientation: false, orientationValue: '', pressure: false, pressureValue: '',
    step_counter: false, step_counterValue: '', temperature: false, temperatureValue: '',
  };
  const aes = kgPlaylistAesEncrypt(dataMap);
  const pParam = crypto.publicEncrypt(
    { key: KG_PUBLIC_KEY, padding: crypto.constants.RSA_PKCS1_PADDING },
    Buffer.from(JSON.stringify({ aes: aes.key, uid: Number(kugouAuth.userid) || 0, token: kugouAuth.token }))
  ).toString('hex');
  const clienttime = Math.floor(Date.now() / 1000);
  const params = {
    dfid: '-', mid: kgMid(), uuid: '-', appid: 1005, clientver: 20489, clienttime,
    token: kugouAuth.token, userid: kugouAuth.userid, part: 1, platid: 1, p: pParam,
  };
  const salt = 'OIlwieks28dk2k092lksi2UIkp';
  const str = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('');
  params.signature = kgMd5(salt + str + aes.str + salt);
  const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const resp = await fetch(`https://userservice.kugou.com/risk/v3/r_register_dev?${qs}`, {
      method: 'POST', signal: ctrl.signal, body: aes.str,
      headers: {
        'User-Agent': 'Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi',
        dfid: '-', clienttime: String(clienttime), mid: kgMid(),
        'kg-rc': '1', 'kg-thash': '5d816a0', 'kg-rec': '1', 'kg-rf': 'B9EDA08A64250DEFFBCADDEE00F8F25F',
      },
    });
    const buf = Buffer.from(await resp.arrayBuffer());
    let body = null;
    try { body = kgPlaylistAesDecrypt(buf.toString('base64'), aes.key); } catch {}
    kugouDebug += ` regStatus=${body && body.status} regDfid=${Boolean(body && body.data && body.data.dfid)}`;
    if (body && body.status === 1 && body.data && body.data.dfid) {
      kugouAuth.dfid = String(body.data.dfid);
      kugouAuth.registered = true;
      kugouVipToken = '';
      try { fs.writeFileSync(path.join(DATA_DIR, 'kugou-auth.json'), JSON.stringify(kugouAuth)); } catch {}
    }
  } finally { clearTimeout(timer); }
}


function kgAesEncryptHex(plain, key, iv) {
  const algo = key.length === 32 ? 'aes-256-cbc' : 'aes-128-cbc';
  const cipher = crypto.createCipheriv(algo, Buffer.from(key), Buffer.from(iv));
  return Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]).toString('hex');
}
function kgAesDecryptHex(hex, key, iv) {
  const algo = key.length === 32 ? 'aes-256-cbc' : 'aes-128-cbc';
  const decipher = crypto.createDecipheriv(algo, Buffer.from(key), Buffer.from(iv));
  return Buffer.concat([decipher.update(Buffer.from(hex, 'hex')), decipher.final()]).toString('utf8');
}
function kgRsaRawEncryptHex(dataObj) {
  const jwk = crypto.createPublicKey(KG_PUBLIC_KEY).export({ format: 'jwk' });
  const n = BigInt('0x' + Buffer.from(jwk.n, 'base64url').toString('hex'));
  const e = BigInt('0x' + Buffer.from(jwk.e, 'base64url').toString('hex'));
  const buf = Buffer.alloc(128);
  Buffer.from(JSON.stringify(dataObj), 'utf8').copy(buf);
  let m = BigInt('0x' + buf.toString('hex'));
  let result = 1n, base = m % n, exp = e;
  while (exp > 0n) { if (exp & 1n) result = (result * base) % n; exp >>= 1n; base = (base * base) % n; }
  return result.toString(16).padStart(256, '0');
}
// 用扫码 token 换正式登录 token（酷狗取歌认这个）
async function kugouLoginByToken() {
  if (!kugouAuth || kugouAuth.tokenRefreshed) return;
  const dateNow = Date.now();
  const p3 = kgAesEncryptHex(JSON.stringify({ clienttime: Math.floor(dateNow / 1000), token: kugouAuth.token }),
    '90b8382a1bb4ccdcf063102053fd75b8', 'f063102053fd75b8');
  const tempKey = crypto.randomBytes(8).toString('hex');
  const aesKey = kgMd5(tempKey).substring(0, 32);
  const paramsStr = kgAesEncryptHex('{}', aesKey, aesKey.substring(16));
  const pk = kgRsaRawEncryptHex({ clienttime_ms: dateNow, key: tempKey });
  const dataMap = {
    dfid: kgDfid(), p3, plat: 1, t1: 0, t2: 0, t3: 'MCwwLDAsMCwwLDAsMCwwLDA=',
    pk, params: paramsStr, userid: kugouAuth.userid, clienttime_ms: dateNow,
  };
  const data = await kgSignedPost('http://login.user.kugou.com', '/v5/login_by_token', {}, dataMap);
  const d = (data && data.data) || {};
  kugouDebug += ` loginTok status=${(data && data.status) || 0} err=${(data && data.error_code) || 0} keys=${Object.keys(d).join(',').slice(0, 80)}`;
  if (data && data.status === 1) {
    let extra = {};
    if (d.secu_params) {
      try { extra = JSON.parse(kgAesDecryptHex(d.secu_params, aesKey, aesKey.substring(16))); } catch {}
    }
    const newToken = extra.token || d.token;
    if (newToken) kugouAuth.token = String(newToken);
    if (extra.vip_token) kugouVipToken = String(extra.vip_token);
    kugouAuth.tokenRefreshed = true;
    try { fs.writeFileSync(path.join(DATA_DIR, 'kugou-auth.json'), JSON.stringify(kugouAuth)); } catch {}
  }
}

const KUGOU_LOGIN_PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>酷狗会员扫码登录 - 小源音乐</title>
<style>body{margin:0;font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:linear-gradient(160deg,#fdf3f5,#f3f6fd);min-height:100dvh;display:flex;align-items:center;justify-content:center;padding:20px;box-sizing:border-box}
.card{background:#fff;border-radius:24px;box-shadow:0 12px 40px rgba(0,0,0,.12);padding:28px 24px;max-width:360px;width:100%;text-align:center}
h1{font-size:20px;margin:0 0 6px;color:#222}p{color:#666;font-size:14px;line-height:1.7;margin:8px 0}
#qr{width:240px;height:240px;border-radius:16px;background:#f5f5f5}
.btn{display:block;margin:14px 0 0;padding:14px;border-radius:999px;background:linear-gradient(90deg,#f35c78,#f08c2e);color:#fff;text-decoration:none;font-size:16px;font-weight:600;border:0;width:100%;cursor:pointer}
.btn2{background:#eef1f6;color:#333}
#status{font-size:15px;color:#f35c78;font-weight:600;min-height:24px}</style></head><body>
<div class="card"><h1>酷狗会员扫码登录</h1>
<p>登录后，你的音乐网站就能用你的酷狗会员听完整版歌曲了。</p>
<img id="qr" alt="二维码加载中">
<div id="status">正在生成二维码…</div>
<a class="btn" id="openApp" href="#">点这里打开酷狗确认登录</a>
<button class="btn btn2" id="refresh">二维码过期了，换一个</button>
<p>如果点上面按钮没反应：长按二维码保存图片，打开酷狗App → 扫一扫 → 相册，选刚保存的图片，再点确认登录。</p>
<p><a href="/" style="color:#888">回到小源音乐</a></p></div>
<script>
var key='',timer=null;
function setStatus(t){document.getElementById('status').textContent=t;}
function load(){
  clearInterval(timer);setStatus('正在生成二维码…');
  fetch('/api/kugou/qr/key?t='+Date.now()).then(function(r){return r.json();}).then(function(d){
    if(d.loggedIn){setStatus('已经登录酷狗会员啦，可以回去听歌了');}
    key=d.key;document.getElementById('qr').src=d.img;
    document.getElementById('openApp').href='https://h5.kugou.com/apps/loginQRCode/html/index.html?qrcode='+encodeURIComponent(key);
    if(!d.loggedIn)setStatus('等待扫码…');
    timer=setInterval(check,2000);
  }).catch(function(){setStatus('生成失败，点下面按钮重试');});
}
function check(){
  if(!key)return;
  fetch('/api/kugou/qr/check?key='+encodeURIComponent(key)).then(function(r){return r.json();}).then(function(d){
    if(d.status===2)setStatus('已扫码，请在酷狗App里点确认登录');
    else if(d.status===4){clearInterval(timer);if(d.restore){try{localStorage.setItem('xy_kg_restore',d.restore);}catch(e){}}setStatus('登录成功！回去播一首VIP歌试试吧');}
    else if(d.status===0){clearInterval(timer);setStatus('二维码过期了，点下面按钮换一个');}
  }).catch(function(){});
}
document.getElementById('refresh').onclick=load;
(function(){var r='';try{r=localStorage.getItem('xy_kg_restore')||'';}catch(e){}
if(r){fetch('/api/kugou/restore',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({restore:r})}).then(function(){load();}).catch(load);}
else load();})();
</script></body></html>`;


// ========== 网易云扫码登录（小源用网易云App扫一下，别人打开网站也能听VIP） ==========
let neteaseAuth = null;
let neteaseDebug = '';
try {
  const saved = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'netease-auth.json'), 'utf8'));
  if (saved && saved.cookie) neteaseAuth = saved;
} catch {}
function neteaseLoggedIn() { return Boolean(neteaseAuth && neteaseAuth.cookie); }
function neAuthHeaders() {
  return neteaseLoggedIn() ? { ...NETEASE_HEADERS, Cookie: neteaseAuth.cookie } : NETEASE_HEADERS;
}
function mapNeteaseSong(item) {
  const al = item.al || item.album || {};
  const ar = item.ar || item.artists || [];
  return {
    id: String(item.id), source: 'unified', provider: 'netease',
    name: String(item.name || ''),
    artist: ar.map((a) => a.name).filter(Boolean).join(' / '),
    album: al.name || '', pic: fixHttpUrl(al.picUrl || ''),
    pop: Number(item.pop || item.playCount || 0),
    duration: Math.round(Number(item.dt || item.duration || 0) / 1000),
    vip: Number(item.fee) === 1,
    artistId: ar[0] ? String(ar[0].id || '') : '',
    albumId: al.id ? String(al.id) : '',
  };
}
async function neteaseDailySongs() {
  // 已扫码登录：用官方个性化推荐
  if (neteaseLoggedIn()) {
    try {
      const data = await getJson('https://music.163.com/api/v3/discovery/recommend/songs', { headers: neAuthHeaders(), timeout: 6000 });
      const list = (data && data.data && data.data.dailySongs) || [];
      return list.map(mapNeteaseSong).filter((x) => x.id && x.name);
    } catch {}
  }
  // 未登录兜底：聚合热歌/新歌/飙升榜单，按日期种子打乱，每天推荐不同
  try {
    const pools = await Promise.all([
      playlistDetail('3778678').catch(() => ({ songs: [] })),   // 热歌榜
      playlistDetail('3779629').catch(() => ({ songs: [] })),   // 新歌榜
      playlistDetail('19723756').catch(() => ({ songs: [] })),  // 飙升榜
    ]);
    const seen = new Set();
    const merged = [];
    for (const p of pools) for (const s of (p.songs || [])) {
      if (seen.has(s.id)) continue;
      seen.add(s.id); merged.push(s);
    }
    const day = Math.floor(Date.now() / 86400000);
    let seed = day * 2654435761 % 2147483647;
    const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    for (let i = merged.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [merged[i], merged[j]] = [merged[j], merged[i]];
    }
    return merged.slice(0, 30);
  } catch { return []; }
}
function neAuthCookieValue() {
  return neteaseLoggedIn() ? Buffer.from(JSON.stringify(neteaseAuth)).toString('base64url') : '';
}
function neRestoreFromCookie(req) {
  if (neteaseLoggedIn()) return;
  const m = /(?:^|;\s*)xy_ne=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return;
  try {
    const saved = JSON.parse(Buffer.from(decodeURIComponent(m[1]), 'base64url').toString('utf8'));
    if (saved && saved.cookie) {
      neteaseAuth = saved;
      try { fs.writeFileSync(path.join(DATA_DIR, 'netease-auth.json'), JSON.stringify(neteaseAuth)); } catch {}
    }
  } catch {}
}
async function neFetch(url, options, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 8000);
  try {
    return await fetch(url, Object.assign({ signal: ctrl.signal }, options || {}, {
      headers: Object.assign({ 'User-Agent': UA, Referer: 'https://music.163.com/' }, (options && options.headers) || {}),
    }));
  } finally { clearTimeout(timer); }
}
const neDeviceId = kgMd5('xiaoyuan-netease-device');
const neQrSessions = new Map();
function neBaseCookie() {
  return `os=pc; appver=3.0.18; deviceId=${neDeviceId}; _ntes_nuid=${kgMd5('nuid' + neDeviceId)}; WNMCID=${kgMd5('wnmcid' + neDeviceId).slice(0, 16)}.${Date.now()}.01.0`;
}
async function neteaseQrKey() {
  const resp = await neFetch('https://interface.music.163.com/api/login/qrcode/unikey', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: neBaseCookie() },
    body: 'type=3',
  });
  const data = await resp.json().catch(() => ({}));
  const key = data.unikey || '';
  if (key) {
    const setCookies = (resp.headers.getSetCookie ? resp.headers.getSetCookie() : []) || [];
    const extra = setCookies.map((c) => String(c).split(';')[0].trim()).filter(Boolean);
    neQrSessions.set(key, extra.join('; '));
    if (neQrSessions.size > 20) neQrSessions.delete(neQrSessions.keys().next().value);
  }
  let img = '';
  if (key) {
    try {
      const chainId = `v1_${neDeviceId}_web_login_${Date.now()}`;
      const qrResp = await neFetch('https://api.qrserver.com/v1/create-qr-code/?size=480x480&margin=16&data=' +
        encodeURIComponent(`https://music.163.com/login?codekey=${key}&chainId=${chainId}`));
      const buf = Buffer.from(await qrResp.arrayBuffer());
      if (buf.length > 100) img = 'data:image/png;base64,' + buf.toString('base64');
    } catch {}
  }
  return { key, img, url: key ? `https://music.163.com/login?codekey=${key}&chainId=v1_${neDeviceId}_web_login_${Date.now()}` : '' };
}
async function neteaseQrCheck(key) {
  const sessionCookie = neQrSessions.get(key) || '';
  const resp = await neFetch('https://interface.music.163.com/api/login/qrcode/client/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: neBaseCookie() + (sessionCookie ? '; ' + sessionCookie : '') },
    body: `type=3&key=${encodeURIComponent(key)}&timestamp=${Date.now()}`,
  });
  const data = await resp.json().catch(() => ({}));
  const code = Number(data.code || 0);
  neteaseDebug = 'qrCheck=' + code;
  if (code === 803) {
    const setCookies = (resp.headers.getSetCookie ? resp.headers.getSetCookie() : []) || [];
    const parts = [];
    for (const c of setCookies) {
      const kv = String(c).split(';')[0].trim();
      if (/^(MUSIC_U|__csrf|MUSIC_A)=/.test(kv)) parts.push(kv);
    }
    if (data.cookie) {
      for (const kv of String(data.cookie).split(';')) {
        const t = kv.trim();
        if (/^(MUSIC_U|__csrf|MUSIC_A)=/.test(t) && !parts.some((x) => x.startsWith(t.split('=')[0] + '='))) parts.push(t);
      }
    }
    neteaseDebug += ' cookieNames=' + parts.map((x) => x.split('=')[0]).join(',');
    if (parts.some((x) => x.startsWith('MUSIC_U='))) {
      neteaseAuth = { cookie: parts.join('; '), time: Date.now() };
      try { fs.writeFileSync(path.join(DATA_DIR, 'netease-auth.json'), JSON.stringify(neteaseAuth)); } catch {}
      playUrlCache.clear();
    }
  }
  return code;
}
async function neteaseVipUrl(songId, quality, clientIp) {
  // 主播放源：小源的网易云会员。按歌曲ID取会员完整版，音质与会员特权一致：
  // 默认极高320k（手机能播、加载快）；明确选无损时取FLAC；失败自动降档重试。
  if (!neteaseLoggedIn()) return '';
  const headers = { Cookie: neteaseAuth.cookie };
  if (clientIp) { headers['X-Real-IP'] = clientIp; headers['X-Forwarded-For'] = clientIp; }
  const ids = encodeURIComponent('[' + songId + ']');
  const attempts = [];
  if (String(quality) === '999') attempts.push({ level: 'lossless', url: `https://music.163.com/api/song/enhance/player/url/v1?ids=${ids}&level=lossless&encodeType=flac` });
  attempts.push({ level: 'exhigh', url: `https://music.163.com/api/song/enhance/player/url/v1?ids=${ids}&level=exhigh&encodeType=mp3` });
  attempts.push({ level: 'br320', url: `https://music.163.com/api/song/enhance/player/url?id=${encodeURIComponent(songId)}&ids=${ids}&br=320000` });
  attempts.push({ level: 'standard', url: `https://music.163.com/api/song/enhance/player/url/v1?ids=${ids}&level=standard&encodeType=mp3` });
  const tryOne = async (a) => {
    const resp = await neFetch(a.url, { headers }, 4500);
    const data = await resp.json().catch(() => ({}));
    const item = data && Array.isArray(data.data) ? data.data[0] : null;
    // 校验返回歌曲 id 与点击一致，不一致绝不用（防播错歌）
    if (item && item.id != null && String(item.id) !== String(songId)) return '';
    const url = fixHttpUrl((item && item.url) || '');
    neteaseDebug = `neVip level=${a.level} code=${(item && item.code) || data.code || 0} br=${(item && item.br) || 0} got=${Boolean(url)}`;
    // 去掉绑定IP的签名参数(vuutv/authSecret)，直链才能在任何手机上播
    return url && url.startsWith('http') ? url.split('?')[0] : '';
  };
  const raceFirstUrl = (list) => new Promise((resolve) => {
    let pending = list.length, done = false;
    if (!pending) return resolve('');
    list.forEach((a) => tryOne(a).then((u) => {
      if (u && !done) { done = true; resolve(u); }
      else if (--pending === 0 && !done) resolve('');
    }).catch(() => { if (--pending === 0 && !done) resolve(''); }));
  });
  for (let round = 0; round < 2; round++) {
    const primary = attempts.filter((a) => a.level !== 'standard');
    const url = await raceFirstUrl(primary.length ? primary : attempts);
    if (url) return url;
    const std = attempts.filter((a) => a.level === 'standard');
    if (std.length) { const u2 = await raceFirstUrl(std); if (u2) return u2; }
  }
  return '';
}
const NETEASE_LOGIN_PAGE = KUGOU_LOGIN_PAGE
  .replace(/酷狗会员扫码登录/g, '网易云会员扫码登录')
  .replace('登录后，你的音乐网站就能用你的酷狗会员听完整版歌曲了。', '登录后，别人打开你的音乐网站也能用你的网易云会员听完整版歌曲了。')
  .replace('点这里打开酷狗确认登录', '点这里打开网易云确认登录')
  .replace('打开酷狗App → 扫一扫 → 相册', '打开网易云App → 扫一扫 → 相册')
  .replace('已扫码，请在酷狗App里点确认登录', '已扫码，请在网易云App里点确认登录')
  .replace('已经登录酷狗会员啦，可以回去听歌了', '已经登录网易云会员啦，可以回去听歌了')
  .replace(/\/api\/kugou\/qr\/key/g, '/api/netease/qr/key')
  .replace(/\/api\/kugou\/qr\/check/g, '/api/netease/qr/check')
  .replace(/\/api\/kugou\/restore/g, '/api/netease/restore')
  .replace(/xy_kg_restore/g, 'xy_ne_restore')
  .replace("'https://h5.kugou.com/apps/loginQRCode/html/index.html?qrcode='+encodeURIComponent(key)",
           "'https://music.163.com/login?codekey='+encodeURIComponent(key)")
  .replace('if(d.status===2)', 'if(d.status===802)')
  .replace('else if(d.status===4)', 'else if(d.status===803)')
  .replace('else if(d.status===0)', 'else if(d.status===800)');

// 酷狗严格原唱完整版：中国大陆平台、国内 CDN 直连，适合中国网络。
// 只接受歌名完全一致、歌手全部是标注原唱、时长接近的版本；付费歌曲接口不给地址时自动放弃。
async function kugouFullUrl(name, artist, duration) {
  if (!name || !artist) return '';
  const wantName = normalizeSongText(name);
  const wantArtists = String(artist).split(/\/|、|,|，|&/).map(normalizeSongText).filter(Boolean);
  const wantDuration = Number(duration) || 0;
  const badMarkers = ['dj', 'remix', '伴奏', '翻唱', '铃声', '纯音乐', 'live', '现场', '演唱会', '网友改编', '抖音', '变速', '串烧', 'cover'];
  const keyword = encodeURIComponent(`${name} ${wantArtists[0] || ''}`.trim());
  let data = null;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    const resp = await fetch(`http://mobilecdn.kugou.com/api/v3/search/song?format=json&keyword=${keyword}&page=1&pagesize=20&showtype=1`, { signal: ctrl.signal, headers: { 'User-Agent': UA } });
    clearTimeout(timer);
    data = await resp.json().catch(() => null);
  } catch (e) { kugouDebug = 'searchErr=' + (e && e.message); }
  const list = data && data.data && Array.isArray(data.data.info) ? data.data.info : [];
  const candidates = [];
  for (const item of list) {
    const candName = normalizeSongText(item.songname || '');
    if (candName !== wantName) continue;
    const rawName = String(item.songname || '').toLowerCase();
    if (badMarkers.some((m) => rawName.includes(m) && !String(name).toLowerCase().includes(m))) continue;
    const candArtists = String(item.singername || '').split(/、|,|，|&|\//).map(normalizeSongText).filter(Boolean);
    if (!candArtists.length || !candArtists.every((a) => wantArtists.includes(a))) continue;
    const diff = wantDuration > 0 && item.duration ? Math.abs(Number(item.duration) - wantDuration) : 0;
    if (wantDuration > 0 && diff > Math.max(60, wantDuration * 0.2)) continue;
    if (wantDuration > 180 && Number(item.duration || 0) < 120) continue;
    candidates.push({ hash: item.hash, albumId: item.album_id, albumAudioId: item.album_audio_id || item.audio_id || 0, diff, artists: candArtists.length });
  }
  candidates.sort((a, b) => b.artists - a.artists || a.diff - b.diff);
  kugouDebug = `search=${list.length} cand=${candidates.length}`;
  for (const cand of candidates.slice(0, 3)) {
    try {
      const cookie = kgCookieHeader();
      const kgHeaders = cookie ? { Cookie: cookie, Referer: 'https://www.kugou.com/' } : { Referer: 'https://www.kugou.com/' };
      let url = '';
      // 已扫码登录会员：先走官方 v5/url 带会员身份取完整版
      if (kugouAuth && kugouAuth.token) {
        kugouDebug = '';
        await kugouRegisterDev().catch((e) => { kugouDebug += ' regErr=' + (e && e.message); });
        await kugouLoginByToken().catch((e) => { kugouDebug += ' loginTokErr=' + (e && e.message); });
        url = await kugouV6Url(cand).catch(() => '');
        if (!url) url = await kugouV5Url(cand).catch(() => '');
      }
      if (!url || !url.startsWith('http')) {
        const info = await getJson(`https://m.kugou.com/app/i/getSongInfo.php?cmd=playInfo&hash=${encodeURIComponent(cand.hash)}`, { timeout: 6000, headers: kgHeaders });
        url = fixHttpUrl((info && info.url) || '');
        if ((!url || !url.startsWith('http')) && cookie) {
          const dfid = (/(?:^|;\s*)kg_dfid=([^;]+)/.exec(cookie) || [])[1] || kgDfid();
          const mid = (/(?:^|;\s*)kg_mid=([^;]+)/.exec(cookie) || [])[1] || kgMid();
          const data2 = await getJson(`https://wwwapi.kugou.com/yy/index.php?r=play/getdata&hash=${encodeURIComponent(cand.hash)}&album_id=${encodeURIComponent(cand.albumId || '')}&dfid=${encodeURIComponent(dfid)}&mid=${encodeURIComponent(mid)}&platid=4`, { timeout: 6000, headers: kgHeaders });
          url = fixHttpUrl((data2 && data2.data && data2.data.play_url) || '');
          kugouDebug += ` wwwapi=${Boolean(url && url.startsWith('http'))} werr=${(data2 && (data2.err_code || data2.error_code)) || 0}`;
        }
      }
      if (url && url.startsWith('http')) return url;
    } catch {}
  }
  return '';
}
async function resolvePlayUrl(songId, quality, name, artist, duration, clientIp, fresh) {
  const cacheKey = `${songId}|${quality}|${name || ''}|${clientIp || ''}`;
  const cached = playUrlCache.get(cacheKey);
  if (!fresh && cached && Date.now() - cached.time < 600000) return cached.url;
  const url = await resolvePlayUrlUncached(songId, quality, name, artist, duration, clientIp);
  if (url && !url.includes('music.163.com/song/media/outer/url')) {
    if (playUrlCache.size > 300) playUrlCache.delete(playUrlCache.keys().next().value);
    playUrlCache.set(cacheKey, { time: Date.now(), url });
  }
  return url;
}

async function resolvePlayUrlUncached(songId, quality, name, artist, duration, clientIp) {
  // 网易云会员已登录：只用会员源，按歌曲ID取完整版，其他音乐源不参与、不干扰
  if (neteaseLoggedIn()) {
    const vipUrl = await neteaseVipUrl(songId, quality, clientIp).catch(() => '');
    if (vipUrl && vipUrl.startsWith('http')) return vipUrl;
    return `https://music.163.com/song/media/outer/url?id=${encodeURIComponent(songId)}.mp3`;
  }
  // GD 接口限流且间歇 503：只快速试一次，失败立刻走兜底，避免歌曲迟迟不开始播放
  const gdResult = fixHttpUrl(await gdUrl(songId, quality).catch(() => ''));
  if (gdResult && gdResult.startsWith('http')) return gdResult;
  // 中国网络多源竞速：酷我 + 酷狗严格原唱完整版并行，谁先拿到用谁（都是国内 CDN）
  try {
    const results = await Promise.all([
      kuwoFullUrl(name, artist, quality, Number(duration) || 0).catch(() => ''),
      kugouFullUrl(name, artist, Number(duration) || 0).catch(() => ''),
    ]);
    const url = results.find((u) => u && u.startsWith('http'));
    if (url) return url;
  } catch {}
  // LX Music API 兜底（没配密钥时跳过，避免每首歌白等超时）
  if (LX_REQUEST_KEY) try {
    const lxData = await getJson(`https://lxmusicapi.onrender.com/url/wy/${encodeURIComponent(songId)}/320k`, {
      headers: LX_REQUEST_KEY ? { 'X-Request-Key': LX_REQUEST_KEY } : {},
      timeout: 8000,
    });
    const url = fixHttpUrl(extractUrl(lxData) || '');
    if (url && url.startsWith('http')) return url;
  } catch {}
  // 最后才是网易云直连（部分歌曲只有 30 秒试听）
  return `https://music.163.com/song/media/outer/url?id=${encodeURIComponent(songId)}.mp3`;
}

function extractLyric(data) {
  if (!data || typeof data !== 'object') return '';
  if (typeof data.lyric === 'string' && data.lyric.trim()) return data.lyric;
  if (data.lrc && typeof data.lrc.lyric === 'string' && data.lrc.lyric.trim()) return data.lrc.lyric;
  if (data.data) return extractLyric(data.data);
  return '';
}

async function gdLyric(songId, force) {
  const cached = lyricCache.get(songId);
  if (!force && cached && cached.text && Date.now() - cached.time < 600000) return cached.text;
  // lv=1 对部分新歌返回空歌词（实测 3472139655 等），lv=-1 能拿到，必须以 -1 为主；
  // 再加新版 interface 接口与 os=pc 变体多路兜底，部分歌只在其中一路有歌词。
  const neLyric = (url) => neFetch(url,
    { headers: neAuthHeaders() }).then((r) => r.json()).then((data) => ({
      lyric: extractLyric(data),
      tlyric: (data && data.tlyric && data.tlyric.lyric) || '',
    })).catch(() => ({ lyric: '', tlyric: '' }));
  const eid = encodeURIComponent(songId);
  let results = await Promise.all([
    neLyric(`https://music.163.com/api/song/lyric?id=${eid}&lv=-1&kv=-1&tv=-1`),
    neLyric(`https://interface.music.163.com/api/song/lyric?os=pc&id=${eid}&lv=-1&kv=-1&tv=-1`),
    neLyric(`https://music.163.com/api/song/lyric?os=pc&id=${eid}&lv=-1&kv=-1&tv=-1`),
    neLyric(`https://music.163.com/api/song/lyric?id=${eid}&lv=1&kv=1&tv=1`),
    getJson(`${GD_BASE}?types=lyric&source=netease&id=${encodeURIComponent(songId)}`,
      { timeout: 5000 }).then((data) => ({ lyric: extractLyric(data), tlyric: '' })).catch(() => ({ lyric: '', tlyric: '' })),
  ]);
  let text = results.filter((r) => r.lyric).sort((a, b) => (b.tlyric ? 1 : 0) - (a.tlyric ? 1 : 0) || b.lyric.length - a.lyric.length)[0];
  if (!text) { // 全空再重试一轮网易云，防接口抖动
    text = await neLyric(`https://interface.music.163.com/api/song/lyric?os=pc&id=${eid}&lv=-1&kv=-1&tv=-1`);
    if (!text.lyric) text = { lyric: '', tlyric: '' };
  }
  if (text.lyric) {
    if (lyricCache.size > 300) { const first = lyricCache.keys().next().value; lyricCache.delete(first); }
    lyricCache.set(songId, { time: Date.now(), text });
  }
  return text;
}

// 启动时预热搜索+分类缓存
setTimeout(async () => {
  try { await searchSongs('周杰伦'); console.log('搜索缓存已预热'); } catch {}
  try {
    const cats = await Promise.all(SOURCE_INFO.hot.map(async (item) => {
      let songs = await playlistSongs(item.id).catch(() => []);
      return { name: item.name, id: item.id, songs: songs.slice(0, 200) };
    }));
    if (cats.some((c) => c.songs && c.songs.length)) searchCache.set('__cats__', { time: Date.now(), data: cats });
    console.log('分类缓存已预热');
  } catch {}
}, 2000);

// ========== 搜索缓存 ==========

const searchCache = new Map();
const CACHE_TTL = 5 * 60 * 1000; // 5 分钟

function scoreSong(song, keyword) {
  const kw = keyword.toLowerCase();
  const name = (song.name || '').toLowerCase();
  const artist = (song.artist || '').toLowerCase();
  let score = 0;
  if (name === kw) score += 80;
  if (name.startsWith(kw)) score += 50;
  else if (name.includes(kw)) score += 35;
  if (artist.includes(kw)) score += 65;
  score += Math.min(song.pop || 0, 100);
  return score;
}

// 网易云 cloudsearch
async function searchNeteaseCS(keyword, offset = 0) {
  const url =
    'https://music.163.com/api/cloudsearch/pc?s=' +
    encodeURIComponent(keyword) +
    '&type=1&limit=100&offset=' + offset;
  const data = await getJson(url, { headers: NETEASE_HEADERS, timeout: 4000 });
  const songs = data && data.result && Array.isArray(data.result.songs) ? data.result.songs : [];
  return songs.map((item) => {
    const al = item.al || {};
    const ar = item.ar || [];
    return {
      id: String(item.id),
      source: 'unified',
      provider: 'netease',
      name: String(item.name || ''),
      artist: ar.map((a) => a.name).filter(Boolean).join(' / '),
      album: al.name || '',
      pic: fixHttpUrl(al.picUrl || ''),
      pop: Number(item.pop || item.playCount || 0),
      duration: Math.round(Number(item.dt || 0) / 1000),
      vip: Number(item.fee) === 1,
      artistId: ar[0] ? String(ar[0].id || '') : '',
      albumId: al.id ? String(al.id) : '',
    };
  }).filter((s) => s.id && s.name);
}

async function searchSongs(keyword) {
  const kw = keyword.trim();
  const cached = searchCache.get(kw);
  if (cached && Date.now() - cached.time < CACHE_TTL) return cached.songs;

  const kwLower = kw.toLowerCase();
  const isMatch = (s) => (s.name || '').toLowerCase().includes(kwLower) || (s.artist || '').toLowerCase().includes(kwLower);

  // 并行拉取 3 页，速度提升 3 倍
  const baseUrl = 'https://music.163.com/api/cloudsearch/pc?type=1&s=' + encodeURIComponent(kw) + '&limit=100';
  const pages = await Promise.all([0, 100, 200].map((offset) =>
    getJson(baseUrl + '&offset=' + offset, { headers: neAuthHeaders(), timeout: 6000 }).catch(() => null)
  ));

  const results = [];
  const seenId = new Set();
  for (const data of pages) {
    const songs = data && data.result && Array.isArray(data.result.songs) ? data.result.songs : [];
    if (!songs.length) continue;
    for (const item of songs) {
      const al = item.al || {};
      const ar = item.ar || [];
      const song = {
        id: String(item.id),
        source: 'unified',
        provider: 'netease',
        name: String(item.name || ''),
        artist: ar.map((a) => a.name).filter(Boolean).join(' / '),
        album: al.name || '',
        pic: fixHttpUrl(al.picUrl || ''),
        pop: Number(item.pop || item.playCount || 0),
        duration: Math.round(Number(item.dt || 0) / 1000),
        vip: Number(item.fee) === 1,
        artistId: ar[0] ? String(ar[0].id || '') : '',
        albumId: al.id ? String(al.id) : '',
      };
      if (!song.id || !song.name) continue;
      if (!isMatch(song)) continue;
      if (seenId.has(song.id)) continue;
      seenId.add(song.id);
      results.push(song);
    }
  }

  if (searchCache.size > 200) { const first = searchCache.keys().next().value; searchCache.delete(first); }
  searchCache.set(kw, { time: Date.now(), songs: results });

  return results;
}

// ========== 歌单（网易云，GD 不支持） ==========

async function playlistSongs(pid) {
  const data = await getJson(
    `https://music.163.com/api/v6/playlist/detail?id=${encodeURIComponent(pid)}&n=1000`,
    { headers: NETEASE_HEADERS, timeout: 10000 }
  );
  const tracks = (data && data.playlist && Array.isArray(data.playlist.tracks)) ? data.playlist.tracks : [];
  return tracks.map((item) => {
    const al = item.al || {};
    const ar = item.ar || [];
    return {
      id: String(item.id),
      source: 'unified',
      provider: 'netease',
      name: String(item.name || ''),
      artist: ar.map((a) => a.name).filter(Boolean).join(' / '),
      album: al.name || '',
      pic: fixHttpUrl(al.picUrl || ''),
      pop: Number(item.pop || 0),
      duration: Math.round(Number(item.dt || 0) / 1000),
      vip: Number(item.fee) === 1,
      artistId: ar[0] ? String(ar[0].id || '') : '',
      albumId: al.id ? String(al.id) : '',
    };
  }).filter((s) => s.id && s.name);
}


// ========== 发现页/分类搜索/歌手/专辑（网易云公开接口，带缓存防风控） ==========

async function neJson(url, headers) {
  const resp = await neFetch(url, { headers: { ...(neteaseLoggedIn() ? { Cookie: neteaseAuth.cookie } : {}), ...(headers || {}) } });
  return resp.json().catch(() => ({}));
}
const discoverCache = new Map();
async function cachedJson(key, ttl, loader) {
  const hit = discoverCache.get(key);
  if (hit && Date.now() - hit.time < ttl) return hit.data;
  const data = await loader();
  if (discoverCache.size > 100) discoverCache.delete(discoverCache.keys().next().value);
  discoverCache.set(key, { time: Date.now(), data });
  return data;
}
function mapPlaylistCard(item) {
  return {
    id: String(item.id), name: String(item.name || ''),
    pic: fixHttpUrl(item.picUrl || item.coverImgUrl || ''),
    playCount: Number(item.playCount || 0),
    trackCount: Number(item.trackCount || 0),
    creator: (item.creator && item.creator.nickname) || '',
    updateFrequency: item.updateFrequency || '',
  };
}
// 榜单官方封面是文字设计图，小源要图片：改用榜首歌曲专辑封面（并行取、缓存30分钟，失败回退官方封面）
const topCoverCache = new Map();
async function toplistFirstCover(id) {
  const hit = topCoverCache.get(id);
  if (hit && Date.now() - hit.time < 30 * 60 * 1000) return hit.data;
  try {
    const data = await neJson('https://music.163.com/api/v6/playlist/detail?id=' + encodeURIComponent(id) + '&n=12');
    const tracks = (data && data.playlist && data.playlist.tracks) || [];
    const track = tracks[0];
    const covers = [...new Set(tracks.map((x) => fixHttpUrl((x && x.al && x.al.picUrl) || '')).filter(Boolean))];
    const pic = covers[0] || '';
    if (!pic) return null;
    const out = { pic, covers, topSong: String((track && track.name) || '') };
    if (topCoverCache.size > 50) topCoverCache.delete(topCoverCache.keys().next().value);
    topCoverCache.set(id, { time: Date.now(), data: out });
    return out;
  } catch { return null; }
}
async function discoverData() {
  return cachedJson('discover', 30 * 60 * 1000, async () => {
    const [playlists, toplists, artists, newsongs, daily] = await Promise.all([
      neJson('https://music.163.com/api/personalized/playlist?limit=18').catch(() => ({})),
      neJson('https://music.163.com/api/toplist').catch(() => ({})),
      neJson('https://music.163.com/api/artist/top?limit=18&offset=0').catch(() => ({})),
      neJson('https://music.163.com/api/personalized/newsong?limit=18').catch(() => ({})),
      neteaseDailySongs().catch(() => []),
    ]);
    const chartCards = ((toplists && toplists.list) || []).slice(0, 12).map(mapPlaylistCard).filter((x) => x.id && x.name);
    await Promise.all(chartCards.map(async (card) => {
      card.chart = true;
      const first = await toplistFirstCover(card.id);
      if (first && first.pic) { card.pic = first.pic; card.covers = first.covers || [first.pic]; card.topSong = first.topSong; }
    }));
    return {
      playlists: ((playlists && playlists.result) || []).map(mapPlaylistCard).filter((x) => x.id && x.name),
      toplists: chartCards,
      artists: ((artists && artists.artists) || []).map((a) => ({
        id: String(a.id), name: String(a.name || ''),
        pic: fixHttpUrl(a.img1v1Url || a.picUrl || ''),
        albumSize: Number(a.albumSize || 0), musicSize: Number(a.musicSize || 0),
      })).filter((x) => x.id && x.name),
      newSongs: ((newsongs && newsongs.result) || []).map((r) => r.song ? mapNeteaseSong(r.song) : null).filter(Boolean),
      daily: daily || [],
    };
  });
}
async function searchAll(keyword, type) {
  const typeMap = { song: 1, album: 10, artist: 100, playlist: 1000 };
  const t = typeMap[type] || 1;
  return cachedJson('searchall:' + t + ':' + keyword, 5 * 60 * 1000, async () => {
    const data = await neJson('https://music.163.com/api/cloudsearch/pc?s=' + encodeURIComponent(keyword) + '&type=' + t + '&limit=50&offset=0');
    const result = (data && data.result) || {};
    if (t === 1) return { type: 'song', songs: (result.songs || []).map(mapNeteaseSong) };
    if (t === 10) return { type: 'album', albums: (result.albums || []).map((a) => ({
      id: String(a.id), name: String(a.name || ''), pic: fixHttpUrl(a.picUrl || ''),
      artist: (a.artist && a.artist.name) || '', size: Number(a.size || 0),
      publishTime: Number(a.publishTime || 0),
    })) };
    if (t === 100) return { type: 'artist', artists: (result.artists || []).map((a) => ({
      id: String(a.id), name: String(a.name || ''), pic: fixHttpUrl(a.img1v1Url || a.picUrl || ''),
      alias: (a.alias || []).join(' / '), albumSize: Number(a.albumSize || 0), musicSize: Number(a.musicSize || 0),
    })) };
    return { type: 'playlist', playlists: (result.playlists || []).map(mapPlaylistCard) };
  });
}
async function artistDetail(id) {
  return cachedJson('artist:' + id, 30 * 60 * 1000, async () => {
    const data = await neJson('https://music.163.com/api/v1/artist/' + encodeURIComponent(id));
    const a = (data && data.artist) || {};
    return {
      artist: { id: String(a.id || id), name: String(a.name || ''), pic: fixHttpUrl(a.picUrl || a.img1v1Url || ''),
        briefDesc: String(a.briefDesc || ''), albumSize: Number(a.albumSize || 0), musicSize: Number(a.musicSize || 0) },
      songs: ((data && data.hotSongs) || []).map(mapNeteaseSong),
      covers: [...new Set(((data && data.hotSongs) || []).map((x) => fixHttpUrl((x.al && x.al.picUrl) || '')).filter(Boolean))].slice(0, 12),
    };
  });
}
async function albumDetail(id) {
  return cachedJson('album:' + id, 30 * 60 * 1000, async () => {
    const data = await neJson('https://music.163.com/api/v1/album/' + encodeURIComponent(id));
    const songs = ((data && data.songs) || []).map(mapNeteaseSong);
    const al = (data && data.album) || (songs[0] ? { name: songs[0].album, picUrl: songs[0].pic } : {});
    return {
      album: { id: String(id), name: String(al.name || (songs[0] && songs[0].album) || ''),
        pic: fixHttpUrl(al.picUrl || (songs[0] && songs[0].pic) || ''),
        artist: (al.artist && al.artist.name) || (songs[0] && songs[0].artist) || '',
        description: String(al.description || ''), publishTime: Number(al.publishTime || 0) },
      covers: [...new Set(songs.map((x) => x.pic).filter(Boolean))].slice(0, 12),
      songs,
    };
  });
}
async function playlistDetail(id) {
  return cachedJson('pldetail:' + id, 15 * 60 * 1000, async () => {
    const data = await neJson('https://music.163.com/api/v6/playlist/detail?id=' + encodeURIComponent(id) + '&n=1000');
    const pl = (data && data.playlist) || {};
    const songs = (pl.tracks || []).map(mapNeteaseSong).filter((x) => x.id && x.name);
    // 详情页顶部不用官方文字封面：给前端一池歌曲专辑封面，每次打开随机选一张，不单一
    const covers = [...new Set(songs.slice(0, 40).map((x) => x.pic).filter(Boolean))].slice(0, 16);
    return {
      playlist: { id: String(pl.id || id), name: String(pl.name || ''),
        pic: covers[0] || fixHttpUrl(pl.coverImgUrl || ''), covers,
        description: String(pl.description || ''), playCount: Number(pl.playCount || 0),
        trackCount: Number(pl.trackCount || (pl.tracks || []).length),
        creator: (pl.creator && pl.creator.nickname) || '',
        creatorAvatar: fixHttpUrl((pl.creator && pl.creator.avatarUrl) || '') },
      songs,
    };
  });
}

// ========== 流媒体代理 ==========

let proxyDebug = '';
async function streamRemote(req, res, target, depth, onFail, isImage) {
  // 会员直链绑定服务器IP，只有服务器中转才能播。依次尝试多种请求方式，记录状态便于排查。
  const isNeteaseCDN = target.includes('music.126.net') || target.includes('music.163.com');
  const variants = isNeteaseCDN ? [
    { name: 'https+cookie', url: target, headers: { ...NETEASE_HEADERS, ...(neteaseLoggedIn() ? { Cookie: neteaseAuth.cookie } : {}) } },
    { name: 'http+cookie', url: target.replace(/^https:/, 'http:'), headers: { ...NETEASE_HEADERS, ...(neteaseLoggedIn() ? { Cookie: neteaseAuth.cookie } : {}) } },
    { name: 'https-plain', url: target, headers: { 'User-Agent': UA } },
  ] : [{ name: 'plain', url: target, headers: { ...DEFAULT_HEADERS } }];
  for (const v of variants) {
    try {
      const headers = { ...v.headers };
      if (req.headers.range) headers.Range = req.headers.range;
      const upstream = await fetch(v.url, { headers, redirect: 'follow' });
      proxyDebug = `${v.name} status=${upstream.status} type=${upstream.headers.get('content-type') || ''}`;
      const ct = upstream.headers.get('content-type') || '';
      if ((upstream.ok || upstream.status === 206) && (isImage || ct.includes('audio') || ct.includes('octet') || ct.includes('mpeg'))) {
        const headersOut = {
          ...CORS,
          'Content-Type': ct || (isImage ? 'image/jpeg' : 'audio/mpeg'),
          'Accept-Ranges': 'bytes',
          'Cache-Control': isImage ? 'public, max-age=86400' : 'no-store',
        };
        const len = upstream.headers.get('content-length');
        const range = upstream.headers.get('content-range');
        if (len) headersOut['Content-Length'] = len;
        if (range) headersOut['Content-Range'] = range;
        if (res.headersSent) return;
        res.writeHead(upstream.status === 206 ? 206 : 200, headersOut);
        const { Readable } = require('stream');
        Readable.fromWeb(upstream.body).pipe(res);
        return;
      }
      try { await upstream.body.cancel(); } catch {}
    } catch (e) { proxyDebug = `${v.name} err=${e && e.message}`; }
  }
  onFail();
}

// ========== 数据持久化 ==========

function readBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 1024 * 1024) req.destroy();
    });
    req.on('end', () => resolve(body));
  });
}


// ========== API 路由 ==========

async function handleApi(req, res, pathname, query) {
  kgRestoreFromCookie(req);
  neRestoreFromCookie(req);

  // 搜索
  if (pathname === '/api/search') {
    const keyword = String(query.get('keyword') || '').trim();
    if (!keyword) writeJson(res, 400, { error: '请输入搜索关键词' });
    else writeJson(res, 200, await searchSongs(keyword));
    return true;
  }



  // 分类板块（30分钟缓存 + 启动预热）
  const CATS_CACHE_KEY = '__cats__';
  const CATS_CACHE_TTL = 30 * 60 * 1000;

  if (pathname === '/api/categories') {
    try {
      const cachedCat = searchCache.get(CATS_CACHE_KEY);
      if (cachedCat && Date.now() - cachedCat.time < CATS_CACHE_TTL) {
        const daily = await neteaseDailySongs();
        writeJson(res, 200, daily.length ? [{ name: '每日推荐', id: 'daily', songs: daily }, ...cachedCat.data] : cachedCat.data);
        return true;
      }
      const categories = await Promise.all(SOURCE_INFO.hot.map(async (item) => {
        let songs = await playlistSongs(item.id).catch(() => []);
        if (songs.length < 200) {
          const searched = await searchNeteaseCS(item.name).catch(() => []);
          const existIds = new Set(songs.map((s) => s.id));
          for (const s of searched) {
            if (!existIds.has(s.id)) { existIds.add(s.id); songs.push(s); }
            if (songs.length >= 200) break;
          }
        }
        return { name: item.name, id: item.id, songs: songs.slice(0, 200) };
      }));
      if (categories.some((c) => c.songs && c.songs.length)) searchCache.set(CATS_CACHE_KEY, { time: Date.now(), data: categories }); // 空结果不缓存，避免接口抖动毒化30分钟
      const daily = await neteaseDailySongs();
      writeJson(res, 200, daily.length ? [{ name: '每日推荐', id: 'daily', songs: daily }, ...categories] : categories);
    } catch {
      writeJson(res, 200, []);
    }
    return true;
  }


  // 发现页（推荐歌单/排行榜/热门歌手/新歌/每日推荐）
  if (pathname === '/api/discover') {
    try { writeJson(res, 200, await discoverData()); }
    catch { writeJson(res, 200, { playlists: [], toplists: [], artists: [], newSongs: [], daily: [] }); }
    return true;
  }
  // 分类搜索（歌曲/专辑/歌手/歌单）
  if (pathname === '/api/search-all') {
    const keyword = String(query.get('keyword') || '').trim();
    const type = String(query.get('type') || 'song');
    if (!keyword) writeJson(res, 400, { error: '请输入搜索关键词' });
    else {
      try { writeJson(res, 200, await searchAll(keyword, type)); }
      catch { writeJson(res, 200, { type, songs: [], albums: [], artists: [], playlists: [] }); }
    }
    return true;
  }
  if (pathname === '/api/artist') {
    const id = String(query.get('id') || '').trim();
    if (!id) writeJson(res, 400, { error: '缺少歌手 ID' });
    else { try { writeJson(res, 200, await artistDetail(id)); } catch { writeJson(res, 200, { artist: {}, songs: [] }); } }
    return true;
  }
  if (pathname === '/api/album') {
    const id = String(query.get('id') || '').trim();
    if (!id) writeJson(res, 400, { error: '缺少专辑 ID' });
    else { try { writeJson(res, 200, await albumDetail(id)); } catch { writeJson(res, 200, { album: {}, songs: [] }); } }
    return true;
  }
  if (pathname === '/api/playlist-detail') {
    const id = String(query.get('id') || '').trim();
    if (!id) writeJson(res, 400, { error: '缺少歌单 ID' });
    else { try { writeJson(res, 200, await playlistDetail(id)); } catch { writeJson(res, 200, { playlist: {}, songs: [] }); } }
    return true;
  }
  // 热搜榜单歌曲（热搜词接口不可用，用热歌榜真实歌曲）
  if (pathname === '/api/hot') {
    try {
      const songs = (await playlistDetail('3778678')).songs;
      writeJson(res, 200, songs.slice(0, 20).map((x) => ({ keyword: x.name, artist: x.artist, song: x })));
    } catch { writeJson(res, 200, []); }
    return true;
  }

  // 歌词（GD API）
  if (pathname === '/api/lyric') {
    const id = String(query.get('id') || '').trim();
    if (!id) writeJson(res, 400, { error: '缺少歌曲 ID' });
    else {
      try { writeJson(res, 200, await gdLyric(id, query.get('force') === '1')); }
      catch { writeJson(res, 200, { lyric: '', tlyric: '' }); }
    }
    return true;
  }


  // 预取下一首播放链接：只填服务端取链缓存，不下发音频，切歌时 /api/stream 命中缓存秒回 302
  if (pathname === '/api/prefetch') {
    const songId = String(query.get('id') || '').trim();
    let quality = String(query.get('quality') || '740');
    if (quality === '999') quality = '740';
    if (!songId) { writeJson(res, 400, { ok: false }); return true; }
    resolvePlayUrl(songId, quality, query.get('name') || '', query.get('artist') || '', query.get('duration') || '', clientIpOf(req))
      .then((u) => writeJson(res, 200, { ok: !!u }))
      .catch(() => writeJson(res, 200, { ok: false }));
    return true;
  }

  // 流媒体
  if (pathname === '/api/stream') {
    const songId = String(query.get('id') || '').trim();
    let quality = String(query.get('quality') || '740');
    if (quality === '999') quality = '740'; // 播放走极高320k，无损FLAC只用于下载
    if (!songId) {
      res.writeHead(400, { ...CORS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('缺少歌曲 ID');
    } else {
      try {
        const cdnUrl = await resolvePlayUrl(songId, quality, query.get('name') || '', query.get('artist') || '', query.get('duration') || '', clientIpOf(req), query.get('fresh') === '1');
        if (cdnUrl && cdnUrl.startsWith('http')) {
          // 国内 CDN 直连：用户在中国时直接连酷我/网易云节点，不再绕海外服务器中转，
          // 避免跨境链路慢导致播放失败/卡顿。其他来源才走代理。
          // 网易云会员直链已按听歌手机IP取链（见 clientIpOf），手机直连国内CDN即可；
          // 服务器中转实测被CDN拒绝，不能走中转。
          const domestic = /(kuwo\.cn|kugou\.com|music\.126\.net)/.test(cdnUrl);
          if (domestic) {
            res.writeHead(302, { ...CORS, Location: cdnUrl, 'Cache-Control': 'no-store' });
            res.end();
          } else {
            streamRemote(req, res, cdnUrl, 0, () => {
              if (!res.headersSent) { res.writeHead(302, { ...CORS, Location: cdnUrl }); res.end(); }
            });
          }
        } else {
          res.writeHead(404, { ...CORS, 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('没有可播放的音乐地址');
        }
      } catch {
        res.writeHead(404, { ...CORS, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('没有可播放的音乐地址');
      }
    }
    return true;
  }

  // 图片代理：所有卡片图默认走这里（真机直连 126.net 不显示）。
  // 白名单域名防 SSRF；服务端内存缓存，二次打开秒出；小图 param 已由前端控制。
  if (pathname === '/api/img') {
    const imageUrl = String(query.get('url') || '');
    let host = '';
    try { host = new URL(imageUrl).hostname; } catch {}
    const allowed = /(^|\.)music\.126\.net$/.test(host) || host === 'music.163.com' || /(^|\.)kuwo\.cn$/.test(host) || /(^|\.)kugou\.com$/.test(host);
    if (!allowed) {
      res.writeHead(400, CORS);
      res.end('bad url');
      return true;
    }
    const hit = imgCache.get(imageUrl);
    if (hit && Date.now() - hit.time < 86400000) {
      res.writeHead(200, { ...CORS, 'Content-Type': hit.type, 'Content-Length': hit.buf.length, 'Cache-Control': 'public, max-age=604800, immutable' });
      res.end(hit.buf);
      return true;
    }
    try {
      const upstream = await fetch(imageUrl, { headers: { 'User-Agent': UA, Referer: 'https://music.163.com/' }, redirect: 'follow' });
      const ct = upstream.headers.get('content-type') || 'image/jpeg';
      if (!upstream.ok || !ct.startsWith('image/')) throw new Error('bad image');
      const buf = Buffer.from(await upstream.arrayBuffer());
      if (buf.length > 3 * 1024 * 1024) throw new Error('too big');
      if (imgCache.size > 300) imgCache.delete(imgCache.keys().next().value);
      imgCache.set(imageUrl, { time: Date.now(), type: ct, buf });
      res.writeHead(200, { ...CORS, 'Content-Type': ct, 'Content-Length': buf.length, 'Cache-Control': 'public, max-age=604800, immutable' });
      res.end(buf);
    } catch {
      if (!res.headersSent) { res.writeHead(502, CORS); res.end('图片加载失败'); }
    }
    return true;
  }

  // 下载（代理转发 CDN 流，确保 Content-Disposition 生效）
  if (pathname === '/api/download') {
    const id = String(query.get('id') || '').trim();
    let quality = String(query.get('quality') || '740');
    if (neteaseLoggedIn() && quality === '740') quality = '999'; // 会员下载无损，与会员特权一致
    const name = String(query.get('name') || 'song').replace(/[\\/:*?"<>|]/g, '_');
    if (!id) { res.writeHead(400, CORS); res.end('缺少歌曲 ID'); }
    else {
      try {
        const nameParts = name.split(' - ');
        const cdnUrl = await resolvePlayUrl(id, quality, nameParts[0] || '', nameParts.slice(1).join(' - ') || '', query.get('duration') || '', clientIpOf(req));
        if (cdnUrl && cdnUrl.startsWith('http')) {
          // 一律服务器中转并带 Content-Disposition，手机浏览器才会真正下载；
          // 以前会员直链 302 跳 CDN 没有下载头，会被浏览器/微信当打开音频拦截。
          // 直链签名参数已在取链时去掉，中转可达；中转失败才回退 302 直链。
          const origWriteHead = res.writeHead.bind(res);
          res.writeHead = function (code, headers) {
            origWriteHead(code, {
              ...headers,
              'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}.${/\.flac(\?|$)/i.test(cdnUrl) ? 'flac' : 'mp3'}`,
              'Cache-Control': 'no-store',
            });
          };
          streamRemote(req, res, cdnUrl, 0, () => {
            if (!res.headersSent) { res.writeHead(302, { ...CORS, Location: cdnUrl, 'Cache-Control': 'no-store' }); res.end(); }
          });
        } else {
          res.writeHead(404, CORS); res.end('没有可播放的音乐地址');
        }
      } catch {
        res.writeHead(404, CORS); res.end('没有可播放的音乐地址');
      }
    }
    return true;
  }


  // 酷狗扫码登录页与接口（token 只存服务器，不返回浏览器）
  if (pathname === '/kugou-login') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(KUGOU_LOGIN_PAGE);
    return true;
  }
  if (pathname === '/api/kugou/qr/key') {
    try {
      const qr = await kugouQrKey();
      writeJson(res, 200, { key: qr.key, img: qr.img, loggedIn: kugouLoggedIn() });
    } catch { writeJson(res, 502, { error: '二维码生成失败' }); }
    return true;
  }
  if (pathname === '/api/kugou/qr/check') {
    try {
      const status = await kugouQrCheck(query.get('key') || '');
      let restore = '';
      if (status === 4 && kgAuthCookieValue()) {
        restore = kgAuthCookieValue();
        res.setHeader('Set-Cookie', `xy_kg=${restore}; Path=/; Max-Age=${180 * 24 * 3600}; HttpOnly; Secure; SameSite=Lax`);
      }
      writeJson(res, 200, { status, loggedIn: kugouLoggedIn(), restore });
    } catch { writeJson(res, 200, { status: 1, loggedIn: kugouLoggedIn() }); }
    return true;
  }
  if (pathname === '/api/kugou/restore' && req.method === 'POST') {
    try {
      const body = JSON.parse(await readBody(req));
      const saved = JSON.parse(Buffer.from(String(body.restore || ''), 'base64url').toString('utf8'));
      if (saved && saved.token && saved.userid) {
        kugouAuth = saved;
        try { fs.writeFileSync(path.join(DATA_DIR, 'kugou-auth.json'), JSON.stringify(kugouAuth)); } catch {}
        res.setHeader('Set-Cookie', `xy_kg=${kgAuthCookieValue()}; Path=/; Max-Age=${180 * 24 * 3600}; HttpOnly; Secure; SameSite=Lax`);
      }
    } catch {}
    writeJson(res, 200, { loggedIn: kugouLoggedIn() });
    return true;
  }
  if (pathname === '/api/kugou/status') {
    writeJson(res, 200, { loggedIn: kugouLoggedIn(), debug: kugouDebug });
    return true;
  }

  // 网易云扫码登录页与接口
  if (pathname === '/netease-login') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(NETEASE_LOGIN_PAGE);
    return true;
  }
  if (pathname === '/api/netease/qr/key') {
    try {
      const qr = await neteaseQrKey();
      writeJson(res, 200, { key: qr.key, img: qr.img, url: qr.url, loggedIn: neteaseLoggedIn() });
    } catch { writeJson(res, 502, { error: '二维码生成失败' }); }
    return true;
  }
  if (pathname === '/api/netease/qr/check') {
    try {
      const status = await neteaseQrCheck(query.get('key') || '');
      let restore = '';
      if (status === 803 && neAuthCookieValue()) {
        restore = neAuthCookieValue();
        res.setHeader('Set-Cookie', `xy_ne=${restore}; Path=/; Max-Age=${180 * 24 * 3600}; HttpOnly; Secure; SameSite=Lax`);
      }
      writeJson(res, 200, { status, loggedIn: neteaseLoggedIn(), restore });
    } catch { writeJson(res, 200, { status: 801, loggedIn: neteaseLoggedIn() }); }
    return true;
  }
  if (pathname === '/api/netease/restore' && req.method === 'POST') {
    try {
      const body = JSON.parse(await readBody(req));
      const saved = JSON.parse(Buffer.from(String(body.restore || ''), 'base64url').toString('utf8'));
      if (saved && saved.cookie) {
        neteaseAuth = saved;
        try { fs.writeFileSync(path.join(DATA_DIR, 'netease-auth.json'), JSON.stringify(neteaseAuth)); } catch {}
        res.setHeader('Set-Cookie', `xy_ne=${neAuthCookieValue()}; Path=/; Max-Age=${180 * 24 * 3600}; HttpOnly; Secure; SameSite=Lax`);
      }
    } catch {}
    writeJson(res, 200, { loggedIn: neteaseLoggedIn() });
    return true;
  }
  if (pathname === '/api/netease/status') {
    writeJson(res, 200, { loggedIn: neteaseLoggedIn(), debug: neteaseDebug, proxy: proxyDebug });
    return true;
  }

  // 轻量健康检查（网站看守保活用，不触发搜索）
  if (pathname === '/api/version') { writeJson(res, 200, { version: APP_VERSION }); return true; }
  if (pathname === '/healthz') {
    writeJson(res, 200, { ok: true, version: APP_VERSION, kugouVip: kugouLoggedIn(), neteaseVip: neteaseLoggedIn(), time: new Date().toISOString() });
    return true;
  }

  // 诊断
  if (pathname === '/ping') {
    const diagnostics = { ok: true, source: SOURCE_INFO };
    try {
      const demo = await searchSongs('周杰伦');
      diagnostics.searchCount = demo.length;
      diagnostics.firstSong = demo[0] || null;
    } catch (error) {
      diagnostics.ok = false;
      diagnostics.error = error.message;
    }
    writeJson(res, 200, diagnostics);
    return true;
  }

  return false;
}


// ========== HTTP 服务 ==========

http
  .createServer(async (req, res) => {
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); res.end(); return; }
    const parsed = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = decodeURIComponent(parsed.pathname);

    try {
      if (await handleApi(req, res, pathname, parsed.searchParams)) return;
    } catch (error) {
      if (!res.headersSent) writeJson(res, 500, { error: error.message || '服务器错误' });
      return;
    }

    const staticMap = {
      '/': ['index.html', 'text/html; charset=utf-8'],
      '/index.html': ['index.html', 'text/html; charset=utf-8'],
      '/manifest.json': ['manifest.json', 'application/manifest+json; charset=utf-8'],
      '/sw.js': ['sw.js', 'application/javascript; charset=utf-8'],
      '/donate.png': ['donate.png', 'image/png'],
      '/icon-192.png': ['icon-192.png', 'image/png'],
      '/icon-512.png': ['icon-512.png', 'image/png'],
      '/icon.svg': ['icon.svg', 'image/svg+xml; charset=utf-8'],
    };
    if (staticMap[pathname]) {
      const [fileName, contentType] = staticMap[pathname];
      serveFile(req, res, path.join(ROOT, fileName), contentType);
      return;
    }
    writeJson(res, 404, { error: '接口不存在' });
  })
  .listen(PORT, () => {
    console.log(`小源音乐已启动（统一音乐源）：http://localhost:${PORT}`);
  });
