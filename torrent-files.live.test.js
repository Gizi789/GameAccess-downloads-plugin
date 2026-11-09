// Real torrents, run by hand (live tests are left out of `npm test`):
//   GA_TORRENT_FILES="C:\a.torrent;C:\b.torrent" npx jest --testPathIgnorePatterns=/node_modules/ torrent-files.live
//   GA_MAGNET="magnet:?xt=urn:btih:..." npx jest --testPathIgnorePatterns=/node_modules/ torrent-files.live
const fs = require('node:fs');
const path = require('node:path');
const axios = require('axios');
const { parseTorrent, analyzeTorrent } = require('./torrent-files');

const files = (process.env.GA_TORRENT_FILES || '').split(path.delimiter).filter(Boolean);
const magnet = process.env.GA_MAGNET || '';

(files.length ? describe : describe.skip)('real .torrent files', () => {
  it.each(files)('%s', file => {
    const parsed = parseTorrent(fs.readFileSync(file));
    console.log(`${path.basename(file)}: ${parsed.count} files, ${parsed.total} bytes, ${parsed.infoHash}\n  ` + parsed.files.slice(0, 5).map(f => `${f.path} (${f.size})`).join('\n  '));
    expect(parsed.count).toBeGreaterThan(0);
    expect(parsed.infoHash).toMatch(/^[a-f0-9]{40}$/);
    expect(parsed.total).toBe(parsed.files.reduce((sum, f) => sum + f.size, 0));
  });
});

(magnet ? describe : describe.skip)('a real magnet', () => {
  it('gets its files from the swarm', async () => {
    const parsed = await analyzeTorrent(magnet, { http: axios, timeoutMs: 45000 });
    console.log(`${parsed.name}: ${parsed.count} files, ${parsed.total} bytes`);
    expect(parsed.count).toBeGreaterThan(0);
  }, 60000);
});
