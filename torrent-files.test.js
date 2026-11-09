const crypto = require('node:crypto');
const net = require('node:net');
const { bencode, bdecode, parseTorrent, fetchMagnetMetadata, metadataFromPeer, analyzeTorrent, TorrentError } = require('./torrent-files');

const PIECE_LENGTH = 16 * 1024;
const sha1 = data => crypto.createHash('sha1').update(data).digest();
// A complete .torrent built from real bytes, piece hashes included, the way a client writes one.
function makeTorrent(name, files, extraInfo = {}) {
  const data = Buffer.concat(files.map(file => file.data));
  const pieces = [];
  for (let at = 0; at < data.length; at += PIECE_LENGTH) pieces.push(sha1(data.subarray(at, at + PIECE_LENGTH)));
  const info = files.length === 1 && !files[0].path
    ? { name, 'piece length': PIECE_LENGTH, pieces: Buffer.concat(pieces), length: data.length, ...extraInfo }
    : { name, 'piece length': PIECE_LENGTH, pieces: Buffer.concat(pieces), ...extraInfo,
      files: files.map(file => ({ length: file.data.length, path: file.path, ...(file.attr ? { attr: file.attr } : {}), ...(file.utf8 ? { 'path.utf-8': file.utf8 } : {}) })) };
  const infoBytes = bencode(info);
  const torrent = bencode({ announce: 'udp://tracker.example:1337/announce', 'creation date': 1700000000, info });
  return { torrent, infoBytes, infoHash: sha1(infoBytes).toString('hex') };
}

describe('bencode', () => {
  it('round-trips nested values and keeps strings as bytes', () => {
    const value = bdecode(bencode({ b: [1, -2, 'x'], a: { c: Buffer.from([0xff, 0]) } }));
    expect(value.b[0]).toBe(1);
    expect(value.b[1]).toBe(-2);
    expect(value.b[2].toString()).toBe('x');
    expect(value.a.c).toEqual(Buffer.from([0xff, 0]));
  });
  it('refuses something that is not bencoded (a web page instead of a .torrent)', () => {
    expect(() => parseTorrent(Buffer.from('<!doctype html><html>'))).toThrow(TorrentError);
  });
});

describe('parseTorrent', () => {
  it('reads a real .torrent: name, paths, sizes, total and the info hash of its info dict', () => {
    const files = [{ path: ['setup.exe'], data: crypto.randomBytes(40000) }, { path: ['data', 'game.bin'], data: crypto.randomBytes(70000) }];
    const { torrent, infoHash } = makeTorrent('My Game v1.0', files);
    const parsed = parseTorrent(torrent);
    expect(parsed.infoHash).toBe(infoHash);
    expect(parsed.name).toBe('My Game v1.0');
    expect(parsed.files).toEqual([{ path: 'My Game v1.0/setup.exe', size: 40000 }, { path: 'My Game v1.0/data/game.bin', size: 70000 }]);
    expect(parsed.total).toBe(110000);
    expect(parsed.count).toBe(2);
  });

  it('lists every file of a multi-file torrent, prefers UTF-8 paths and leaves padding files out', () => {
    const files = [
      { path: ['Juego', 'año.txt'], utf8: ['Juego', 'año.txt'], data: Buffer.alloc(10) },
      { path: ['.pad', '1000'], attr: 'p', data: Buffer.alloc(1000) },
      { path: ['fg-01.bin'], data: Buffer.alloc(3000) },
      { path: ['fg-02.bin'], data: Buffer.alloc(5000) },
    ];
    const parsed = parseTorrent(makeTorrent('Repack', files).torrent);
    expect(parsed.files.map(file => file.path)).toEqual(['Repack/Juego/año.txt', 'Repack/fg-01.bin', 'Repack/fg-02.bin']);
    expect(parsed.total).toBe(8010);
  });

  it('reads a single-file torrent as one file named like the torrent', () => {
    const big = 44 * 1024 ** 3; // a 44 GB single file: sizes above 2^32 must survive
    const info = { name: 'Game.iso', 'piece length': 4194304, pieces: Buffer.alloc(20), length: big };
    const parsed = parseTorrent(bencode({ info }));
    expect(parsed.files).toEqual([{ path: 'Game.iso', size: big }]);
    expect(parsed.total).toBe(big);
  });
});

describe('magnets (BEP 9)', () => {
  const magnetOf = hash => `magnet:?xt=urn:btih:${hash}&dn=test`;

  it('fails with noPeers when no tracker gives any peer before the timeout', async () => {
    const started = Date.now();
    const never = () => new Promise(() => {});
    await expect(fetchMagnetMetadata(magnetOf('a'.repeat(40)), { timeoutMs: 300, peerSource: never }))
      .rejects.toMatchObject({ code: 'noPeers' });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('fails with metadataTimeout when peers exist but none sends the metadata in time', async () => {
    const peerSource = (_, onPeers) => { onPeers([{ host: '10.0.0.1', port: 1 }]); return new Promise(() => {}); };
    const silent = () => new Promise(() => {});
    await expect(fetchMagnetMetadata(magnetOf('b'.repeat(40)), { timeoutMs: 300, peerSource, fetchFromPeer: silent }))
      .rejects.toMatchObject({ code: 'metadataTimeout' });
  });

  it('fails at once, without waiting for the timeout, when every tracker answered with no peers', async () => {
    const started = Date.now();
    await expect(fetchMagnetMetadata(magnetOf('c'.repeat(40)), { timeoutMs: 10000, peerSource: async () => {} }))
      .rejects.toMatchObject({ code: 'noPeers' });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('refuses a magnet without a torrent hash', async () => {
    await expect(fetchMagnetMetadata('magnet:?dn=nothing')).rejects.toMatchObject({ code: 'invalidMagnet' });
  });

  // A peer on this PC that speaks the real wire protocol: handshake, extension handshake, ut_metadata pieces.
  function fakePeer(infoBytes, infoHash, { corrupt = false } = {}) {
    const server = net.createServer(socket => {
      let buffer = Buffer.alloc(0);
      let shook = false;
      const send = (extId, dict, tail) => {
        const payload = Buffer.concat([Buffer.from([20, extId]), bencode(dict), ...(tail ? [tail] : [])]);
        const head = Buffer.alloc(4); head.writeUInt32BE(payload.length);
        socket.write(Buffer.concat([head, payload]));
      };
      let theirMetadataId = 0;
      socket.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        if (!shook && buffer.length >= 68) {
          shook = true;
          const reserved = Buffer.alloc(8); reserved[5] = 0x10;
          socket.write(Buffer.concat([Buffer.from([19]), Buffer.from('BitTorrent protocol'), reserved, Buffer.from(infoHash, 'hex'), crypto.randomBytes(20)]));
          buffer = buffer.subarray(68);
          send(0, { m: { ut_metadata: 7 }, metadata_size: infoBytes.length });
        }
        while (shook && buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32BE(0)) {
          const message = buffer.subarray(4, 4 + buffer.readUInt32BE(0));
          buffer = buffer.subarray(4 + message.length);
          if (message[0] !== 20) continue;
          const dict = bdecode(message.subarray(2));
          if (message[1] === 0) theirMetadataId = dict.m.ut_metadata;
          else if (message[1] === 7 && dict.msg_type === 0) {
            const piece = Buffer.from(infoBytes.subarray(dict.piece * 16384, (dict.piece + 1) * 16384));
            if (corrupt) piece[0] ^= 0xff;
            send(theirMetadataId, { msg_type: 1, piece: dict.piece, total_size: infoBytes.length }, piece);
          }
        }
      });
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
  }

  it('gets the file list of a magnet from a peer over the wire, in several pieces', async () => {
    const names = Array.from({ length: 900 }, (_, i) => ({ path: ['data', `chunk-${String(i).padStart(4, '0')}.bin`], data: Buffer.alloc(100) }));
    const { infoBytes, infoHash } = makeTorrent('Big Pack', names);
    expect(infoBytes.length).toBeGreaterThan(16384); // more than one metadata piece
    const server = await fakePeer(infoBytes, infoHash);
    try {
      const peerSource = (_, onPeers) => { onPeers([{ host: '127.0.0.1', port: server.address().port }]); return new Promise(() => {}); };
      const result = await fetchMagnetMetadata(magnetOf(infoHash), { timeoutMs: 5000, peerSource });
      expect(result.infoHash).toBe(infoHash);
      expect(result.count).toBe(900);
      expect(result.files[0]).toEqual({ path: 'Big Pack/data/chunk-0000.bin', size: 100 });
      expect(result.total).toBe(90000);
    } finally { server.close(); }
  });

  it('rejects metadata whose hash does not match the magnet', async () => {
    const { infoBytes, infoHash } = makeTorrent('Small', [{ path: ['a.bin'], data: Buffer.alloc(5) }]);
    const server = await fakePeer(infoBytes, infoHash, { corrupt: true });
    try {
      await expect(metadataFromPeer({ host: '127.0.0.1', port: server.address().port }, infoHash, crypto.randomBytes(20), { timeoutMs: 3000 }))
        .rejects.toThrow('metadata hash mismatch');
    } finally { server.close(); }
  });
});

describe('analyzeTorrent', () => {
  it('downloads and reads a .torrent address', async () => {
    const { torrent } = makeTorrent('Linked', [{ path: ['x.bin'], data: Buffer.alloc(7) }, { path: ['y.bin'], data: Buffer.alloc(3) }]);
    const http = { get: jest.fn(async () => ({ data: torrent })) };
    const result = await analyzeTorrent('https://example.org/file.torrent', { http });
    expect(result.files).toHaveLength(2);
    expect(http.get).toHaveBeenCalledWith('https://example.org/file.torrent', expect.objectContaining({ responseType: 'arraybuffer' }));
  });
  it('says when a .torrent address cannot be reached', async () => {
    const http = { get: async () => { throw new Error('ECONNREFUSED'); } };
    await expect(analyzeTorrent('https://example.org/file.torrent', { http })).rejects.toMatchObject({ code: 'torrentUnreachable' });
  });
});
