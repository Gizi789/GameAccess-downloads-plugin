// What a torrent holds, read on this PC before anything is downloaded: the name, path and size of every file.
// A .torrent file carries it in its bencoded `info` dict. A magnet only carries the hash, so the `info` dict is asked
// from the torrent's own peers (BEP 9, ut_metadata) found through its trackers (BEP 15 UDP, BEP 3 HTTP). Nothing goes
// through any server of ours, and nothing but the metadata is ever requested from a peer.
const crypto = require('node:crypto');
const dgram = require('node:dgram');
const net = require('node:net');
const { parseMagnet } = require('./seeds');

const FALLBACK_TRACKERS = ['udp://tracker.opentrackr.org:1337/announce', 'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce', 'udp://exodus.desync.com:6969/announce'];
const PIECE = 16 * 1024;
const MAX_METADATA = 16 * 1024 * 1024;
const MAX_TORRENT_FILE = 16 * 1024 * 1024;

// A failure the app can show: `code` is one of the keys in messages.js.
class TorrentError extends Error {
  constructor(code, detail) { super(detail || code); this.code = code; }
}

// --- Bencode -------------------------------------------------------------------------------------------------------
// Strings stay Buffers (names may be any encoding; paths can be binary); dict keys are read as UTF-8.
function decodeAt(buf, at) {
  const c = buf[at];
  if (c === 0x69) { // i<int>e
    const end = buf.indexOf(0x65, at);
    if (end < 0) throw new TorrentError('notTorrent', 'Unterminated integer');
    const text = buf.toString('ascii', at + 1, end);
    if (!/^-?\d+$/.test(text)) throw new TorrentError('notTorrent', 'Bad integer');
    return { value: Number(text), end: end + 1 };
  }
  if (c === 0x6c) { // l...e
    const list = [];
    let pos = at + 1;
    while (buf[pos] !== 0x65) {
      if (pos >= buf.length) throw new TorrentError('notTorrent', 'Unterminated list');
      const item = decodeAt(buf, pos);
      list.push(item.value);
      pos = item.end;
    }
    return { value: list, end: pos + 1 };
  }
  if (c === 0x64) { // d...e
    const dict = {};
    const spans = {};
    let pos = at + 1;
    while (buf[pos] !== 0x65) {
      if (pos >= buf.length) throw new TorrentError('notTorrent', 'Unterminated dict');
      const key = decodeAt(buf, pos);
      if (!Buffer.isBuffer(key.value)) throw new TorrentError('notTorrent', 'Dict key is not a string');
      const item = decodeAt(buf, key.end);
      const name = key.value.toString('utf8');
      dict[name] = item.value;
      spans[name] = [key.end, item.end];
      pos = item.end;
    }
    Object.defineProperty(dict, '__spans', { value: spans, enumerable: false });
    return { value: dict, end: pos + 1 };
  }
  if (c >= 0x30 && c <= 0x39) { // <len>:<bytes>
    const colon = buf.indexOf(0x3a, at);
    if (colon < 0) throw new TorrentError('notTorrent', 'Bad string');
    const length = Number(buf.toString('ascii', at, colon));
    const start = colon + 1;
    if (!Number.isInteger(length) || start + length > buf.length) throw new TorrentError('notTorrent', 'String out of range');
    return { value: buf.subarray(start, start + length), end: start + length };
  }
  throw new TorrentError('notTorrent', 'Unexpected byte ' + c);
}
// The first value in `buf` and where it ends (ut_metadata data messages carry raw bytes after their dict).
function bdecodePrefix(buf) {
  if (!buf || !buf.length) throw new TorrentError('notTorrent', 'Empty');
  return decodeAt(buf, 0);
}
function bdecode(buf) { return bdecodePrefix(buf).value; }

function bencode(value) {
  if (Buffer.isBuffer(value)) return Buffer.concat([Buffer.from(value.length + ':'), value]);
  if (typeof value === 'string') return bencode(Buffer.from(value, 'utf8'));
  if (typeof value === 'number') return Buffer.from('i' + Math.trunc(value) + 'e');
  if (Array.isArray(value)) return Buffer.concat([Buffer.from('l'), ...value.map(bencode), Buffer.from('e')]);
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).filter(key => value[key] !== undefined).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    return Buffer.concat([Buffer.from('d'), ...keys.flatMap(key => [bencode(key), bencode(value[key])]), Buffer.from('e')]);
  }
  throw new TypeError('Cannot bencode ' + typeof value);
}

// --- The file list -------------------------------------------------------------------------------------------------
const text = value => Buffer.isBuffer(value) ? value.toString('utf8') : String(value ?? '');
const isPadding = file => text(file.attr).includes('p') || /^\.pad\//.test(file.path) || /(^|\/)_____padding_file_/.test(file.path);

// { name, files: [{ path, size }], total, count } from an `info` dict (v1 single or multi-file, or v2 file tree).
function filesFromInfo(info) {
  if (!info || typeof info !== 'object') throw new TorrentError('notTorrent', 'No info dict');
  const name = text(info['name.utf-8'] ?? info.name);
  let files = [];
  if (Array.isArray(info.files)) {
    files = info.files.map(file => ({
      path: [name, ...(file['path.utf-8'] ?? file.path ?? []).map(text)].filter(Boolean).join('/'),
      size: Number(file.length) || 0, attr: file.attr,
    }));
  } else if (Number.isFinite(info.length)) {
    files = [{ path: name, size: info.length }];
  } else if (info['file tree'] && typeof info['file tree'] === 'object') {
    const walk = (node, parts) => {
      for (const [key, child] of Object.entries(node)) {
        if (key === '' && child && Number.isFinite(child.length)) files.push({ path: [name, ...parts].join('/'), size: child.length, attr: child.attr });
        else if (child && typeof child === 'object' && !Buffer.isBuffer(child)) walk(child, [...parts, key]);
      }
    };
    walk(info['file tree'], []);
  } else throw new TorrentError('notTorrent', 'Info dict lists no files');
  files = files.filter(file => !isPadding(file)).map(({ path, size }) => ({ path, size }));
  return { name, files, total: files.reduce((sum, file) => sum + file.size, 0), count: files.length };
}

// The file list of a .torrent file's bytes.
function parseTorrent(buf) {
  let root;
  try { root = bdecode(buf); } catch (error) { throw error instanceof TorrentError ? error : new TorrentError('notTorrent', error.message); }
  if (!root || typeof root !== 'object' || !root.info) throw new TorrentError('notTorrent', 'No info dict');
  const [start, end] = root.__spans.info;
  return { ...filesFromInfo(root.info), infoHash: crypto.createHash('sha1').update(buf.subarray(start, end)).digest('hex') };
}

// --- Peers from trackers -------------------------------------------------------------------------------------------
const compactPeers = buf => {
  const peers = [];
  for (let i = 0; i + 6 <= buf.length; i += 6) peers.push({ host: `${buf[i]}.${buf[i + 1]}.${buf[i + 2]}.${buf[i + 3]}`, port: buf.readUInt16BE(i + 4) });
  return peers.filter(peer => peer.port > 0);
};

function announceUdp(tracker, infoHash, peerId, timeoutMs) {
  return new Promise(resolve => {
    let url;
    try { url = new URL(tracker); } catch { return resolve([]); }
    if (url.protocol !== 'udp:' || !url.port) return resolve([]);
    const socket = dgram.createSocket('udp4');
    const tx = crypto.randomBytes(4);
    let stage = 'connect';
    let done = false;
    const finish = peers => { if (done) return; done = true; clearTimeout(timer); try { socket.close(); } catch {} resolve(peers); };
    const timer = setTimeout(() => finish([]), timeoutMs);
    socket.on('error', () => finish([]));
    socket.on('message', msg => {
      if (msg.length < 8 || !msg.subarray(4, 8).equals(tx)) return;
      const action = msg.readUInt32BE(0);
      if (stage === 'connect' && action === 0 && msg.length >= 16) {
        stage = 'announce';
        const req = Buffer.alloc(98);
        msg.subarray(8, 16).copy(req, 0);
        req.writeUInt32BE(1, 8);
        tx.copy(req, 12);
        Buffer.from(infoHash, 'hex').copy(req, 16);
        peerId.copy(req, 36);
        req.writeUInt32BE(0xffffffff, 92); // num_want: as many as the tracker gives
        req.writeUInt16BE(6881, 96);
        socket.send(req, Number(url.port), url.hostname);
      } else if (stage === 'announce' && action === 1 && msg.length >= 20) finish(compactPeers(msg.subarray(20)));
      else finish([]);
    });
    const hello = Buffer.alloc(16);
    hello.writeUInt32BE(0x417, 0);
    hello.writeUInt32BE(0x27101980, 4);
    tx.copy(hello, 12);
    socket.send(hello, Number(url.port), url.hostname, err => { if (err) finish([]); });
  });
}

async function announceHttp(tracker, infoHash, peerId, timeoutMs, http) {
  if (!http) return [];
  const bytes = value => [...value].map(byte => '%' + byte.toString(16).padStart(2, '0')).join('');
  const url = tracker + (tracker.includes('?') ? '&' : '?') + 'info_hash=' + bytes(Buffer.from(infoHash, 'hex'))
    + '&peer_id=' + bytes(peerId) + '&port=6881&uploaded=0&downloaded=0&left=0&compact=1&numwant=80';
  try {
    const response = await http.get(url, { responseType: 'arraybuffer', timeout: timeoutMs, maxContentLength: 1024 * 1024 });
    const body = bdecode(Buffer.from(response.data));
    if (Buffer.isBuffer(body.peers)) return compactPeers(body.peers);
    if (Array.isArray(body.peers)) return body.peers.map(peer => ({ host: text(peer.ip), port: Number(peer.port) })).filter(peer => peer.port > 0);
  } catch {}
  return [];
}

// Calls `onPeers` as each tracker answers; resolves once every tracker answered or gave up.
function findPeers({ infoHash, trackers, peers = [] }, onPeers, { timeoutMs = 8000, http, peerId } = {}) {
  if (peers.length) onPeers(peers);
  const list = [...new Set([...trackers, ...FALLBACK_TRACKERS])].filter(tracker => /^(udp|https?):\/\//i.test(tracker)).slice(0, 12);
  return Promise.all(list.map(async tracker => {
    const found = /^udp:/i.test(tracker) ? await announceUdp(tracker, infoHash, peerId, timeoutMs) : await announceHttp(tracker, infoHash, peerId, timeoutMs, http);
    if (found.length) onPeers(found);
  }));
}

// --- Metadata from one peer (BEP 3 handshake, BEP 10 extensions, BEP 9 ut_metadata) --------------------------------
const OUR_UT_METADATA = 3;
function frame(id, payload = Buffer.alloc(0)) {
  const head = Buffer.alloc(5);
  head.writeUInt32BE(payload.length + 1, 0);
  head[4] = id;
  return Buffer.concat([head, payload]);
}
const extended = (extId, dict, tail) => frame(20, Buffer.concat([Buffer.from([extId]), bencode(dict), ...(tail ? [tail] : [])]));

function metadataFromPeer(peer, infoHash, peerId, { timeoutMs = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    const hash = Buffer.from(infoHash, 'hex');
    const socket = net.connect({ host: peer.host, port: peer.port });
    let buffer = Buffer.alloc(0);
    let shook = false;
    let theirId = 0;
    let size = 0;
    let pieces = [];
    let done = false;
    const finish = (error, value) => {
      if (done) return; done = true; clearTimeout(timer); socket.destroy();
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error('peer timeout')), timeoutMs);
    socket.on('error', error => finish(error));
    socket.on('close', () => finish(new Error('peer closed')));
    socket.on('connect', () => {
      const reserved = Buffer.alloc(8);
      reserved[5] |= 0x10; // BEP 10: extension protocol
      socket.write(Buffer.concat([Buffer.from([19]), Buffer.from('BitTorrent protocol'), reserved, hash, peerId]));
      socket.write(extended(0, { m: { ut_metadata: OUR_UT_METADATA } }));
    });
    const onExtended = payload => {
      const extId = payload[0];
      const { value: dict, end } = bdecodePrefix(payload.subarray(1));
      if (extId === 0) {
        theirId = Number(dict.m?.ut_metadata) || 0;
        size = Number(dict.metadata_size) || 0;
        if (!theirId || size <= 0 || size > MAX_METADATA) return finish(new Error('peer has no metadata'));
        pieces = new Array(Math.ceil(size / PIECE)).fill(null);
        for (let i = 0; i < pieces.length; i++) socket.write(extended(theirId, { msg_type: 0, piece: i }));
      } else if (extId === OUR_UT_METADATA) {
        if (dict.msg_type === 2) return finish(new Error('peer rejected metadata'));
        if (dict.msg_type !== 1 || !Number.isInteger(dict.piece) || dict.piece < 0 || dict.piece >= pieces.length) return;
        pieces[dict.piece] = Buffer.from(payload.subarray(1 + end));
        if (pieces.every(Boolean)) {
          const info = Buffer.concat(pieces).subarray(0, size);
          if (!crypto.createHash('sha1').update(info).digest().equals(hash)) return finish(new Error('metadata hash mismatch'));
          finish(null, info);
        }
      }
    };
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      try {
        if (!shook) {
          if (buffer.length < 68) return;
          if (buffer[0] !== 19 || !buffer.subarray(28, 48).equals(hash)) return finish(new Error('bad handshake'));
          if (!(buffer[25] & 0x10)) return finish(new Error('peer has no extension protocol'));
          shook = true;
          buffer = buffer.subarray(68);
        }
        while (buffer.length >= 4) {
          const length = buffer.readUInt32BE(0);
          if (length > MAX_METADATA + PIECE) return finish(new Error('message too large'));
          if (buffer.length < 4 + length) return;
          const message = buffer.subarray(4, 4 + length);
          buffer = buffer.subarray(4 + length);
          if (length > 0 && message[0] === 20) onExtended(message.subarray(1));
        }
      } catch (error) { finish(error); }
    });
  });
}

// The `info` dict of a magnet, asked from several peers at once; the first complete, verified answer wins.
function fetchMagnetMetadata(uri, options = {}) {
  const { timeoutMs = 25000, peerTimeoutMs = 10000, concurrency = 8, http,
    peerSource = findPeers, fetchFromPeer = metadataFromPeer } = options;
  const parsed = parseMagnet(uri);
  if (!parsed) return Promise.reject(new TorrentError('invalidMagnet'));
  const peerHints = new URLSearchParams(String(uri).replace(/&amp;/gi, '&').split('?')[1] || '').getAll('x.pe')
    .map(value => { const match = value.match(/^(.+):(\d+)$/); return match ? { host: match[1].replace(/^\[|\]$/g, ''), port: Number(match[2]) } : null; })
    .filter(Boolean);
  const peerId = Buffer.concat([Buffer.from('-GA0001-'), crypto.randomBytes(12)]);
  return new Promise((resolve, reject) => {
    const seen = new Set();
    const queue = [];
    let active = 0;
    let tried = 0;
    let trackersDone = false;
    let done = false;
    const finish = (error, value) => { if (done) return; done = true; clearTimeout(timer); if (error) reject(error); else resolve(value); };
    // No peer at all is a different problem than peers that never sent the metadata: say which.
    const failure = () => new TorrentError(tried ? 'metadataTimeout' : 'noPeers');
    const timer = setTimeout(() => finish(failure()), timeoutMs);
    const next = () => {
      while (!done && active < concurrency && queue.length) {
        const peer = queue.shift();
        active++; tried++;
        fetchFromPeer(peer, parsed.infoHash, peerId, { timeoutMs: peerTimeoutMs })
          .then(info => finish(null, info), () => {})
          .finally(() => { active--; next(); if (!done && trackersDone && !active && !queue.length) finish(failure()); });
      }
    };
    const onPeers = peers => {
      for (const peer of peers) {
        const key = peer.host + ':' + peer.port;
        if (!seen.has(key)) { seen.add(key); queue.push(peer); }
      }
      next();
    };
    Promise.resolve(peerSource({ ...parsed, peers: peerHints }, onPeers, { timeoutMs: Math.min(8000, timeoutMs), http, peerId }))
      .catch(() => {})
      .finally(() => { trackersDone = true; if (!done && !active && !queue.length) finish(failure()); });
  }).then(info => ({ ...filesFromInfo(bdecode(info)), infoHash: parsed.infoHash }));
}

// The files of a search result: a magnet, or the address of a .torrent file.
async function analyzeTorrent(uri, { http, ...options } = {}) {
  if (/^magnet:/i.test(uri)) return fetchMagnetMetadata(uri, { http, ...options });
  if (!/^https?:\/\//i.test(uri)) throw new TorrentError('notTorrent', 'Unsupported address');
  if (!http) throw new TorrentError('notTorrent', 'No HTTP client');
  let response;
  try {
    response = await http.get(uri, { responseType: 'arraybuffer', timeout: options.timeoutMs || 25000, maxContentLength: MAX_TORRENT_FILE, maxRedirects: 5 });
  } catch (error) { throw new TorrentError('torrentUnreachable', error.message); }
  return parseTorrent(Buffer.from(response.data));
}

module.exports = { TorrentError, bdecode, bdecodePrefix, bencode, filesFromInfo, parseTorrent, findPeers, metadataFromPeer, fetchMagnetMetadata, analyzeTorrent };
