// 小源音乐 - 基于【统一音乐源 v1.0.0】的 GD 音乐台代理服务
// GD API 文档：https://music-api.gdstudio.xyz/api.php
const http = require('http');
const https = require('https');
const { URL } = require('url');
const fs = require('fs');
const path = require('path');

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

function writeJson(res, code, data) {
  res.writeHead(code, { ...CORS, 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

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
        'Cache-Control': contentType.includes('html') ? 'no-cache' : (contentType.includes('video') ? 'public, max-age=604800, immutable' : 'public, max-age=3600'),
      });
      fs.createReadStream(filePath, { start: start, end: end }).pipe(res);
    } else {
      res.writeHead(200, {
        ...CORS,
        'Content-Type': contentType,
        'Content-Length': fileSize,
        'Accept-Ranges': 'bytes',
        'Cache-Control': contentType.includes('html') ? 'no-cache' : (contentType.includes('video') ? 'public, max-age=604800, immutable' : 'public, max-age=3600'),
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

// 酷狗严格原唱完整版：中国大陆平台、国内 CDN 直连，适合中国网络。
// 只接受歌名完全一致、歌手全部是标注原唱、时长接近的版本；付费歌曲接口不给地址时自动放弃。
async function kugouFullUrl(name, artist, duration) {
  if (!name || !artist) return '';
  const wantName = normalizeText(name);
  const wantArtists = String(artist).split(/\/|、|,|，|&/).map(normalizeText).filter(Boolean);
  const wantDuration = Number(duration) || 0;
  const badMarkers = ['dj', 'remix', '伴奏', '翻唱', '铃声', '纯音乐', 'live', '现场', '演唱会', '网友改编', '抖音', '变速', '串烧', 'cover'];
  const keyword = encodeURIComponent(`${name} ${wantArtists[0] || ''}`.trim());
  const data = await getJson(`http://mobilecdn.kugou.com/api/v3/search/song?format=json&keyword=${keyword}&page=1&pagesize=20&showtype=1`, { timeout: 6000 });
  const list = data && data.data && Array.isArray(data.data.info) ? data.data.info : [];
  const candidates = [];
  for (const item of list) {
    const candName = normalizeText(item.songname || '');
    if (candName !== wantName) continue;
    const rawName = String(item.songname || '').toLowerCase();
    if (badMarkers.some((m) => rawName.includes(m) && !String(name).toLowerCase().includes(m))) continue;
    const candArtists = String(item.singername || '').split(/、|,|，|&|\//).map(normalizeText).filter(Boolean);
    if (!candArtists.length || !candArtists.every((a) => wantArtists.includes(a))) continue;
    const diff = wantDuration > 0 && item.duration ? Math.abs(Number(item.duration) - wantDuration) : 0;
    if (wantDuration > 0 && diff > Math.max(15, wantDuration * 0.08)) continue;
    candidates.push({ hash: item.hash, albumId: item.album_id, diff, artists: candArtists.length });
  }
  candidates.sort((a, b) => b.artists - a.artists || a.diff - b.diff);
  for (const cand of candidates.slice(0, 3)) {
    try {
      const kgHeaders = KUGOU_COOKIE ? { Cookie: KUGOU_COOKIE, Referer: 'https://www.kugou.com/' } : { Referer: 'https://www.kugou.com/' };
      const info = await getJson(`https://m.kugou.com/app/i/getSongInfo.php?cmd=playInfo&hash=${encodeURIComponent(cand.hash)}`, { timeout: 6000, headers: kgHeaders });
      let url = fixHttpUrl((info && info.url) || '');
      if ((!url || !url.startsWith('http')) && KUGOU_COOKIE) {
        const dfid = (/(?:^|;\s*)kg_dfid=([^;]+)/.exec(KUGOU_COOKIE) || [])[1] || '';
        const mid = (/(?:^|;\s*)kg_mid=([^;]+)/.exec(KUGOU_COOKIE) || [])[1] || '';
        const data2 = await getJson(`https://wwwapi.kugou.com/yy/index.php?r=play/getdata&hash=${encodeURIComponent(cand.hash)}&album_id=${encodeURIComponent(cand.albumId || '')}&dfid=${encodeURIComponent(dfid)}&mid=${encodeURIComponent(mid)}&platid=4`, { timeout: 6000, headers: kgHeaders });
        url = fixHttpUrl((data2 && data2.data && data2.data.play_url) || '');
      }
      if (url && url.startsWith('http')) return url;
    } catch {}
  }
  return '';
}
async function resolvePlayUrl(songId, quality, name, artist, duration) {
  const cacheKey = `${songId}|${quality}|${name || ''}`;
  const cached = playUrlCache.get(cacheKey);
  if (cached && Date.now() - cached.time < 1200000) return cached.url;
  const url = await resolvePlayUrlUncached(songId, quality, name, artist, duration);
  if (url && !url.includes('music.163.com/song/media/outer/url')) {
    if (playUrlCache.size > 300) playUrlCache.delete(playUrlCache.keys().next().value);
    playUrlCache.set(cacheKey, { time: Date.now(), url });
  }
  return url;
}

async function resolvePlayUrlUncached(songId, quality, name, artist, duration) {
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

async function gdLyric(songId) {
  const cached = lyricCache.get(songId);
  if (cached && cached.text && Date.now() - cached.time < 600000) return cached.text;
  // GD 与网易云歌词并行竞速，谁先返回非空歌词用谁，网络差时也不干等
  const attempts = [
    getJson(`https://music.163.com/api/song/lyric?id=${encodeURIComponent(songId)}&lv=1&kv=1&tv=-1`,
      { headers: NETEASE_HEADERS, timeout: 8000 }).then(extractLyric).catch(() => ''),
    getJson(`${GD_BASE}?types=lyric&source=netease&id=${encodeURIComponent(songId)}`,
      { timeout: 5000 }).then(extractLyric).catch(() => ''),
  ];
  let text = '';
  const results = await Promise.all(attempts);
  text = results.find((t) => t) || '';
  if (text) {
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
    searchCache.set('__cats__', { time: Date.now(), data: cats });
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
    getJson(baseUrl + '&offset=' + offset, { headers: NETEASE_HEADERS, timeout: 6000 }).catch(() => null)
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
    };
  }).filter((s) => s.id && s.name);
}

// ========== 流媒体代理 ==========

function streamRemote(req, res, target, depth, onFail, isImage) {
  if (depth > 5) { onFail(); return; }
  let parsed;
  try { parsed = new URL(target); } catch { onFail(); return; }
  const client = parsed.protocol === 'https:' ? https : http;
  const isNeteaseCDN = target.includes('music.126.net') || target.includes('music.163.com');
  const headers = { ...(isNeteaseCDN ? NETEASE_HEADERS : DEFAULT_HEADERS) };
  if (req.headers.range) headers.Range = req.headers.range;

  const upstreamReq = client.get(parsed, { headers, timeout: 12000, agent: isNeteaseCDN ? keepAliveAgent : undefined }, (upstream) => {
    if (upstream.statusCode >= 300 && upstream.statusCode < 400 && upstream.headers.location) {
      upstream.resume();
      streamRemote(req, res, new URL(upstream.headers.location, parsed).toString(), depth + 1, onFail, isImage);
      return;
    }
    if (upstream.statusCode >= 400) { upstream.resume(); onFail(); return; }
    const headersOut = {
      ...CORS,
      'Content-Type': upstream.headers['content-type'] || (isImage ? 'image/jpeg' : 'audio/mpeg'),
      'Accept-Ranges': 'bytes',
      'Cache-Control': isImage ? 'public, max-age=86400' : 'no-store',
    };
    if (upstream.headers['content-length']) headersOut['Content-Length'] = upstream.headers['content-length'];
    if (upstream.headers['content-range']) headersOut['Content-Range'] = upstream.headers['content-range'];
    if (res.headersSent) return;
    res.writeHead(upstream.statusCode === 206 ? 206 : 200, headersOut);
    upstream.pipe(res);
  });
  upstreamReq.on('timeout', () => upstreamReq.destroy(new Error('音频请求超时')));
  upstreamReq.on('error', onFail);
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

function userFile(uid) {
  const safe = String(uid || 'guest').replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(DATA_DIR, `${safe}.json`);
}

// ========== API 路由 ==========

async function handleApi(req, res, pathname, query) {
  // 音源信息
  if (pathname === '/api/sources') {
    writeJson(res, 200, [SOURCE_INFO]);
    return true;
  }

  // 搜索
  if (pathname === '/api/search') {
    const keyword = String(query.get('keyword') || '').trim();
    if (!keyword) writeJson(res, 400, { error: '请输入搜索关键词' });
    else writeJson(res, 200, await searchSongs(keyword));
    return true;
  }

  // 歌单
  if (pathname === '/api/playlist') {
    const id = String(query.get('id') || '').trim();
    if (!id) writeJson(res, 400, { error: '缺少歌单 ID' });
    else {
      try { writeJson(res, 200, await playlistSongs(id)); }
      catch { writeJson(res, 200, []); }
    }
    return true;
  }

  // 推荐（合并四个中文歌单）
  if (pathname === '/api/recommend') {
    try {
      const [douyin, up, hot, newsongs] = await Promise.all([
        playlistSongs('2809513713').catch(() => []), // 抖音热歌
        playlistSongs('19723756').catch(() => []),  // 飙升榜
        playlistSongs('3778678').catch(() => []),    // 热歌榜
        playlistSongs('3779629').catch(() => []),    // 新歌榜
      ]);
      const isChinese = (s) => /[一-鿿]/.test(s.name || '');
      const lists = [douyin.filter(isChinese), up.filter(isChinese), hot.filter(isChinese), newsongs.filter(isChinese)];
      const merged = [];
      const seen = new Set();
      const maxLen = Math.max(...lists.map((l) => l.length));
      for (let i = 0; i < maxLen; i++) {
        for (const list of lists) {
          if (i < list.length && !seen.has(list[i].id)) {
            seen.add(list[i].id);
            merged.push(list[i]);
          }
        }
      }
      writeJson(res, 200, merged.slice(0, 600));
    } catch {
      writeJson(res, 200, []);
    }
    return true;
  }

  // 分类板块（30分钟缓存 + 启动预热）
  const CATS_CACHE_KEY = '__cats__';
  const CATS_CACHE_TTL = 30 * 60 * 1000;

  if (pathname === '/api/categories') {
    try {
      const cachedCat = searchCache.get(CATS_CACHE_KEY);
      if (cachedCat && Date.now() - cachedCat.time < CATS_CACHE_TTL) {
        writeJson(res, 200, cachedCat.data);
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
      searchCache.set(CATS_CACHE_KEY, { time: Date.now(), data: categories });
      writeJson(res, 200, categories);
    } catch {
      writeJson(res, 200, []);
    }
    return true;
  }

  // 歌词（GD API）
  if (pathname === '/api/lyric') {
    const id = String(query.get('id') || '').trim();
    if (!id) writeJson(res, 400, { error: '缺少歌曲 ID' });
    else {
      try { writeJson(res, 200, { lyric: await gdLyric(id) }); }
      catch { writeJson(res, 200, { lyric: '' }); }
    }
    return true;
  }

  // URL 解析
  if (pathname === '/api/urls') {
    const id = String(query.get('id') || '').trim();
    const source = String(query.get('provider') || 'netease');
    if (!id) writeJson(res, 400, { error: '缺少歌曲 ID' });
    else {
      let urls = [];
      try {
        const url = await resolvePlayUrl(id, String(query.get('quality') || '320'), query.get('name') || '', query.get('artist') || '', query.get('duration') || '');
        if (url && url.startsWith('http')) urls.push({ url });
      } catch {}
      writeJson(res, 200, { id, source: 'unified', urls });
    }
    return true;
  }

  // 流媒体
  if (pathname === '/api/stream') {
    const songId = String(query.get('id') || '').trim();
    const quality = String(query.get('quality') || '740');
    if (!songId) {
      res.writeHead(400, { ...CORS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('缺少歌曲 ID');
    } else {
      try {
        const cdnUrl = await resolvePlayUrl(songId, quality, query.get('name') || '', query.get('artist') || '', query.get('duration') || '');
        if (cdnUrl && cdnUrl.startsWith('http')) {
          // 国内 CDN 直连：用户在中国时直接连酷我/网易云节点，不再绕海外服务器中转，
          // 避免跨境链路慢导致播放失败/卡顿。其他来源才走代理。
          const domestic = /(kuwo\.cn|music\.126\.net|music\.163\.com)/.test(cdnUrl);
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

  // 图片代理
  if (pathname === '/api/img') {
    const imageUrl = String(query.get('url') || '');
    if (!imageUrl.startsWith('http')) {
      res.writeHead(400, CORS);
      res.end('bad url');
      return true;
    }
    streamRemote(req, res, imageUrl, 0, () => {
      if (!res.headersSent) { res.writeHead(502, CORS); res.end('图片加载失败'); }
    }, true);
    return true;
  }

  // 下载（代理转发 CDN 流，确保 Content-Disposition 生效）
  if (pathname === '/api/download') {
    const id = String(query.get('id') || '').trim();
    const quality = String(query.get('quality') || '740');
    const name = String(query.get('name') || 'song').replace(/[\\/:*?"<>|]/g, '_');
    if (!id) { res.writeHead(400, CORS); res.end('缺少歌曲 ID'); }
    else {
      try {
        const nameParts = name.split(' - ');
        const cdnUrl = await resolvePlayUrl(id, quality, nameParts[0] || '', nameParts.slice(1).join(' - ') || '', query.get('duration') || '');
        if (cdnUrl && cdnUrl.startsWith('http')) {
          const origWriteHead = res.writeHead.bind(res);
          res.writeHead = function (code, headers) {
            origWriteHead(code, {
              ...headers,
              'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}.mp3`,
              'Cache-Control': 'no-store',
            });
          };
          streamRemote(req, res, cdnUrl, 0, () => {
            if (!res.headersSent) { res.writeHead(404, CORS); res.end('下载失败'); }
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

  // 用户数据
  if (pathname === '/api/user/save' && req.method === 'POST') {
    try {
      const uid = query.get('uid') || 'guest';
      const body = await readBody(req);
      JSON.parse(body);
      fs.writeFileSync(userFile(uid), body);
      writeJson(res, 200, { ok: true });
    } catch { writeJson(res, 400, { error: '数据格式错误' }); }
    return true;
  }

  if (pathname === '/api/user/load') {
    try {
      const uid = query.get('uid') || 'guest';
      writeJson(res, 200, JSON.parse(fs.readFileSync(userFile(uid), 'utf8')));
    } catch { writeJson(res, 200, {}); }
    return true;
  }

  // 轻量健康检查（网站看守保活用，不触发搜索）
  if (pathname === '/healthz') {
    writeJson(res, 200, { ok: true, kugouVip: Boolean(KUGOU_COOKIE), time: new Date().toISOString() });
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

// 压缩版背景视频以 base64 分片存仓库，启动时拼回内存（原 1.mp4 16MB 且 moov 在尾部，手机加载慢）
let bgVideoBuffer = null;
try {
  const partsDir = path.join(ROOT, 'bg-parts');
  const names = fs.readdirSync(partsDir).filter((n) => n.endsWith('.txt')).sort();
  if (names.length) bgVideoBuffer = Buffer.from(names.map((n) => fs.readFileSync(path.join(partsDir, n), 'utf8')).join(''), 'base64');
} catch {}

// ========== HTTP 服务 ==========

http
  .createServer(async (req, res) => {
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); res.end(); return; }
    const parsed = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = decodeURIComponent(parsed.pathname);

    if (pathname === '/bg.mp4' && bgVideoBuffer) {
      const total = bgVideoBuffer.length;
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
      res.setHeader('Accept-Ranges', 'bytes');
      const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
      if (m) {
        let start = m[1] ? parseInt(m[1], 10) : 0;
        let end = m[2] ? parseInt(m[2], 10) : total - 1;
        if (start > end || start >= total) { res.writeHead(416, { 'Content-Range': `bytes */${total}` }); res.end(); return; }
        end = Math.min(end, total - 1);
        res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${total}`, 'Content-Length': end - start + 1 });
        res.end(bgVideoBuffer.subarray(start, end + 1));
        return;
      }
      res.writeHead(200, { 'Content-Length': total });
      res.end(bgVideoBuffer);
      return;
    }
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
      '/1.mp4': ['1.mp4', 'video/mp4'],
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
