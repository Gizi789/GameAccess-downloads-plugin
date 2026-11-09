// The form this plugin shares with Game Access (Settings > Plugins): GET /api/ui describes it as data and the routes
// below serve it. The app draws it with its own controls, so nothing here is HTML. The same actions as the plugin's
// own window: list the sources, add one by address or from a file, remove one, and search them by name. A torrent
// result can also list the files inside it (torrent-files.js), read on this PC before anything is downloaded.
const HOMEPAGE = 'https://github.com/Gizi789/GameAccess-downloads-plugin';

const TEXT = {
  es: {
    description: 'Lee listas de descargas (JSON) y las ofrece a Game Access para cada juego.',
    sources: 'Fuentes', sourcesHint: 'Las listas (JSON) de donde el plugin saca los enlaces. Podés sumar una por su dirección o cargar un archivo de esta PC.',
    address: 'Dirección de la lista (https://…)', add: 'Agregar', loadFile: 'Cargar archivo JSON', remove: 'Quitar', reading: 'Leyendo las listas…',
    search: 'Buscar en las fuentes', searchPlaceholder: 'Nombre del juego', searchButton: 'Buscar', none: 'No hay resultados.',
    count: n => `Descargas en sus listas: ${n}`, invalidAddress: 'Dirección no válida.', invalidFile: 'El archivo no es un JSON válido.', forbidden: 'Pedido rechazado.',
  },
  en: {
    description: 'Reads download lists (JSON) and offers them to Game Access for each game.',
    sources: 'Sources', sourcesHint: 'The lists (JSON) the plugin takes its links from. Add one by its address or load a file from this PC.',
    address: 'List address (https://…)', add: 'Add', loadFile: 'Load JSON file', remove: 'Remove', reading: 'Reading the lists…',
    search: 'Search the sources', searchPlaceholder: 'Game name', searchButton: 'Search', none: 'No results.',
    count: n => `Downloads in its lists: ${n}`, invalidAddress: 'Invalid address.', invalidFile: 'The file is not valid JSON.', forbidden: 'Request refused.',
  },
};
const textFor = lang => TEXT[lang] || TEXT.es;

function describeUi(lang) {
  const t = textFor(lang);
  return {
    schema: 1, description: t.description, homepage: HOMEPAGE,
    sections: [
      { type: 'list', id: 'sources', title: t.sources, hint: t.sourcesHint, path: '/api/manage/sources', removeLabel: t.remove,
        add: { placeholder: t.address, label: t.add, pattern: '^https?://' },
        addFile: { path: '/api/manage/sources/file', label: t.loadFile, accept: '.json,application/json' } },
      { type: 'search', id: 'search', title: t.search, path: '/api/manage/search', placeholder: t.searchPlaceholder, button: t.searchButton, empty: t.none, linkPath: '/api/manage/link', filesPath: '/api/manage/files' },
    ],
  };
}

// The API listens on this PC with open CORS for its read routes: only the app itself may change the sources, never a
// web page the player happens to have open.
const fromApp = origin => !origin || /^(tauri:\/\/localhost|https?:\/\/tauri\.localhost|https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?)$/i.test(origin);

const isTorrentLink = url => /^magnet:/i.test(url) || /\.torrent(?:$|\?)/i.test(url);
const fileLabel = source => String(source).split(/[\\/]/).pop().replace(/\.json$/i, '') || String(source);
const safeFileName = name => (String(name).split(/[\\/]/).pop().replace(/[^\w.\- ]+/g, '_').replace(/^\.+/, '') || 'list.json');

// `plugin`: { sources(), addSource(address), addSourceFile(name, content), removeSource(address), search(query), link(address),
//   files(address, lang) → { name, files: [{ path, size }], total, count }, syncing(), downloadCount() }.
function mountPluginUi(app, plugin, languageOf) {
  const lang = req => languageOf(req);
  const list = req => {
    const t = textFor(lang(req));
    const syncing = plugin.syncing();
    return { items: plugin.sources(), busy: syncing, busyText: t.reading, summary: t.count(plugin.downloadCount()) };
  };
  const guarded = work => async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!fromApp(req.headers.origin)) return res.status(403).json({ error: textFor(lang(req)).forbidden });
    try { await work(req, res); } catch (error) { res.status(422).json({ error: error.message }); }
  };
  app.get('/api/ui', (req, res) => { res.setHeader('Cache-Control', 'no-store'); res.json(describeUi(lang(req))); });
  app.get('/api/manage/sources', guarded((req, res) => res.json(list(req))));
  app.post('/api/manage/sources', guarded(async (req, res) => {
    const value = typeof req.body?.value === 'string' ? req.body.value.trim() : '';
    if (!/^https?:\/\//i.test(value)) return res.status(422).json({ error: textFor(lang(req)).invalidAddress });
    await plugin.addSource(value);
    res.json(list(req));
  }));
  app.post('/api/manage/sources/file', guarded(async (req, res) => {
    const content = typeof req.body?.content === 'string' ? req.body.content : '';
    try { JSON.parse(content); } catch { return res.status(422).json({ error: textFor(lang(req)).invalidFile }); }
    await plugin.addSourceFile(safeFileName(req.body?.name), content);
    res.json(list(req));
  }));
  app.delete('/api/manage/sources', guarded(async (req, res) => {
    await plugin.removeSource(String(req.body?.value ?? ''));
    res.json(list(req));
  }));
  app.get('/api/manage/search', guarded(async (req, res) => {
    const found = await plugin.search(String(req.query.q ?? ''));
    res.json({ results: found.map(item => ({ title: item.title, link: item.url, meta: [item.size, item.source ? fileLabel(item.source) : ''].filter(Boolean).join(' · '),
      ...(isTorrentLink(item.url) ? { files: true } : {}) })) });
  }));
  app.get('/api/manage/link', guarded(async (req, res) => res.json({ url: await plugin.link(String(req.query.url ?? '')) })));
  // Up to the analyzer's own timeout (a magnet asks its peers): the app waits longer than that.
  app.get('/api/manage/files', guarded(async (req, res) => {
    const { name, files, total, count } = await plugin.files(String(req.query.url ?? ''), lang(req));
    res.json({ name, files, total, count });
  }));
}

module.exports = { describeUi, fromApp, mountPluginUi, safeFileName };
