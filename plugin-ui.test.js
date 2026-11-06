const http = require('http');
const express = require('express');
const { describeUi, fromApp, mountPluginUi, safeFileName } = require('./plugin-ui');

function fakePlugin() {
  const sources = ['https://a.test/list.json'];
  return {
    sources: () => sources, syncing: () => false, downloadCount: () => 7,
    addSource: async address => { sources.push(address); },
    addSourceFile: async name => { sources.push('C:\\feeds\\' + name); },
    removeSource: async address => { sources.splice(sources.indexOf(address), 1); },
    search: async query => [{ title: 'Game ' + query, url: 'magnet:?x', size: '1 GB', source: 'https://a.test/list.json' }],
    link: async address => address + '#file',
  };
}

let server, base;
beforeAll(done => {
  const app = express();
  app.use(express.json());
  mountPluginUi(app, fakePlugin(), req => (req.query.lang === 'en' ? 'en' : 'es'));
  server = http.createServer(app).listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; done(); });
});
afterAll(done => { server.close(done); });
const send = (path, method, body, headers = {}) => fetch(base + path, { method, body: body && JSON.stringify(body), headers: { 'Content-Type': 'application/json', ...headers } });

test('the form describes sources and search, in the language asked for', async () => {
  const ui = await (await fetch(base + '/api/ui?lang=en')).json();
  expect(ui.schema).toBe(1);
  expect(ui.sections.map(section => section.type)).toEqual(['list', 'search']);
  expect(ui.sections[0].title).toBe('Sources');
  expect(describeUi('es').sections[0].title).toBe('Fuentes');
  for (const section of ui.sections) expect(section.path.startsWith('/')).toBe(true);
});

test('sources are listed, added by address, added from a file and removed', async () => {
  let data = await (await fetch(base + '/api/manage/sources')).json();
  expect(data.items).toEqual(['https://a.test/list.json']);
  expect(data.summary).toContain('7');
  data = await (await send('/api/manage/sources', 'POST', { value: 'https://b.test/x.json' })).json();
  expect(data.items).toContain('https://b.test/x.json');
  expect((await send('/api/manage/sources', 'POST', { value: 'file:///c:/x' })).status).toBe(422);
  data = await (await send('/api/manage/sources/file', 'POST', { name: '../../evil.json', content: '{}' })).json();
  expect(data.items).toContain('C:\\feeds\\evil.json');
  expect((await send('/api/manage/sources/file', 'POST', { name: 'a.json', content: 'not json' })).status).toBe(422);
  data = await (await send('/api/manage/sources', 'DELETE', { value: 'https://b.test/x.json' })).json();
  expect(data.items).not.toContain('https://b.test/x.json');
});

test('search answers the form shape and a link resolves', async () => {
  const { results } = await (await fetch(base + '/api/manage/search?q=zelda')).json();
  expect(results).toEqual([{ title: 'Game zelda', link: 'magnet:?x', meta: '1 GB · list' }]);
  expect((await (await fetch(base + '/api/manage/link?url=abc')).json()).url).toBe('abc#file');
});

test('a web page cannot change the sources', async () => {
  const refused = await send('/api/manage/sources', 'POST', { value: 'https://evil.test/x.json' }, { Origin: 'https://evil.test' });
  expect(refused.status).toBe(403);
  expect(fromApp('http://tauri.localhost')).toBe(true);
  expect(fromApp('tauri://localhost')).toBe(true);
  expect(fromApp('http://127.0.0.1:38148')).toBe(true);
  expect(fromApp('https://localhost.evil.test')).toBe(false);
});

test('a file name stays a file name', () => {
  expect(safeFileName('..\\..\\a b.json')).toBe('a b.json');
  expect(safeFileName('../..')).toBe('list.json');
});
