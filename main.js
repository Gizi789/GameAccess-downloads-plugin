const {createProfiles}=require("./execution-profiles");
const { app, BrowserWindow, ipcMain } = require('electron');
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const dns = require('dns');
dns.setDefaultResultOrder('ipv4first');
const axios = require('axios');
const http = require('node:http');
const crypto = require('node:crypto');
const { SourceState } = require('./source-state');
const { recoverOrphans, listenAvailable, removeOwnedFile } = require('./instance');
const log = require('electron-log');
const { calculateScore } = require('./matcher');
const { USER_AGENT, hoster, optionsFor, assertFileHeaders, createResolver } = require('./links');
const { rankOptions, isTorrent } = require('./source-ranking');
const { createSeedLookup } = require('./seeds');
const { languageOf, errorBody } = require('./messages');
const { mountPluginUi } = require('./plugin-ui');
const { analyzeTorrent } = require('./torrent-files');
const { readFeedCache, writeFeedCache } = require('./feed-cache');
const { feedItems, withDeadline } = require('./feed-loader');
const LIST_DEADLINE_MS = 60000;
const seedLookup = createSeedLookup();

log.transports.file.level = 'info';

let server;
let PORT = 45000;
const instanceId = crypto.randomUUID();
let ownsInstanceLock = app.requestSingleInstanceLock();
let mainWindow;
let refreshTimer;
const sourceState = new SourceState();
const watchedSourceFiles = new Map();
function markSourceDirty(reason) {
    sourceState.markDirty();
    log.info('[Sources] Catalog marked outdated: ' + reason + '; revision=' + sourceState.revision);
}
// Started by Game Access (it passes --headless and GAMEACCESS_PLUGIN_HOST): the plugin is a background service and
// shows no window. Opening the plugin by hand while it runs (a second launch) shows its window.
const headless = process.argv.includes('--headless') || process.env.GAMEACCESS_PLUGIN_HOST === '1';
// The plugin only talks to Game Access on 127.0.0.1. Chromium would otherwise open sockets on every network
// interface (cast discovery, WebRTC's mDNS on UDP 5353 from the hidden pages that read feeds, QUIC) and Windows
// would ask the player for a firewall exception the plugin never needs.
app.commandLine.appendSwitch('disable-features', 'MediaRouter,WebRtcHideLocalIpsWithMdns');
app.commandLine.appendSwitch('disable-quic');
app.commandLine.appendSwitch('force-webrtc-ip-handling-policy', 'disable_non_proxied_udp');
app.on('web-contents-created', (_event, contents) => contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp'));
app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) { void openWindow(); return; }
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
});
let cachedDownloads = [];
let downloadOptions = new Map();
let titleIndex = new Map();
let isSyncing = false;
let retrySyncTimer;



function getConfigPath() {
    return path.join(getPluginDir(), 'sources_config.json');
}

function loadConfig() {
    const configPath = getConfigPath();
    if (fs.existsSync(configPath)) {
        try {
            const data = JSON.parse(fs.readFileSync(configPath, 'utf8'));
            if (data && Array.isArray(data.sourceUrls)) {
                return data.sourceUrls;
            }
        } catch (e) { log.error("Error loading config:", e); }
    }
    return [];
}

function saveConfig(urls) {
    const configPath = getConfigPath();
    fs.writeFileSync(configPath, JSON.stringify({ sourceUrls: urls }, null, 2), 'utf8');
}

let SOURCE_URLS = loadConfig();

ipcMain.handle('get-sources', () => {
    return SOURCE_URLS;
});


const { dialog } = require('electron');

ipcMain.handle('dialog-open-file', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
        properties: ['openFile'],
        filters: [{ name: 'JSON Files', extensions: ['json'] }]
    });
    if (canceled) return [];
    return filePaths;
});

const fetchJsonViaWindow = (url, signal) => {
    return new Promise((resolve, reject) => {
        if (signal.aborted) return reject(new Error('Lista abortada.'));
        const win = new BrowserWindow({
            show: false,
            webPreferences: {
                nodeIntegration: false,
                contextIsolation: true
            }
        });

        const finish = (done, value) => {
            clearTimeout(timeout);
            signal.removeEventListener('abort', onAbort);
            if (!win.isDestroyed()) win.destroy();
            done(value);
        };
        const onAbort = () => finish(reject, new Error('Lista abortada.'));
        const timeout = setTimeout(() => finish(reject, new Error("Timeout esperando al servidor (o Cloudflare bloqueando).")), 15000);
        signal.addEventListener('abort', onAbort, { once: true });

        win.webContents.on('did-finish-load', async () => {
            try {
                const content = await win.webContents.executeJavaScript('document.body.innerText');
                if (content && (content.trim().startsWith('{') || content.trim().startsWith('['))) {
                    finish(resolve, JSON.parse(content));
                }
            } catch(e) {
                // Ignore, might be cloudflare challenging
            }
        });

        // A failed navigation ends with the timeout above: a challenge page may still redirect to the list.
        win.loadURL(url).catch(() => {});
    });
};

async function getJSONFromSource(url, signal) {
    if (fs.existsSync(url)) {
        return JSON.parse(fs.readFileSync(url, 'utf8'));
    }
    if (url.startsWith('http')) {
        try {
            // First try simple axios
            const resp = await axios.get(url, { signal, timeout: 8000, headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' } });
            return resp.data;
        } catch (err) {
            // If it fails with 403 or timeout, use BrowserWindow
            if (!signal.aborted && (err.response && err.response.status === 403 || err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT')) {
                log.info(`Axios failed for ${url}, trying BrowserWindow bypass...`);
                return await fetchJsonViaWindow(url, signal);
            }
            throw err;
        }
    }
    throw new Error("Ruta o URL no válida");
}

// Every list has a total time limit: axios only measures silence, so a server that trickles never times out.
const loadList = url => withDeadline(signal => getJSONFromSource(url, signal), LIST_DEADLINE_MS);

const feedCacheDir = () => path.join(app.getPath('userData'), 'source-cache');

function publishDownloads(allDownloads) {
    cachedDownloads = allDownloads;
    const nextDownloadOptions = new Map();
    for (const item of allDownloads) {
        for (const raw of item.uris || [item.uri]) {
            if (typeof raw !== 'string') continue;
            const uri = raw.trim();
            if (!uri) continue;
            const id = crypto.createHash('sha256').update(uri).digest('hex');
            if (!nextDownloadOptions.has(id)) {
                nextDownloadOptions.set(id, { ...item, uri, id });
            }
        }
    }
    downloadOptions = nextDownloadOptions;
    const { cleanTitle } = require('./matcher');
    const newIndex = new Map();
    for (const item of allDownloads) {
        const clean = cleanTitle(item.raw_title);
        newIndex.set(clean, (newIndex.get(clean) || 0) + 1);
    }
    titleIndex = newIndex;
}

// The last valid copy of each list answers from the start, while the lists are read again.
function loadSavedLists() {
    const saved = [];
    for (const url of SOURCE_URLS) {
        try {
            const data = fs.existsSync(url) ? JSON.parse(fs.readFileSync(url, 'utf8')) : readFeedCache(feedCacheDir(), url);
            if (data) saved.push(...feedItems(data, url));
        } catch (error) {
            log.warn('[Sources] Saved copy unreadable: ' + url + '; ' + error.message);
        }
    }
    publishDownloads(saved);
    log.info('[Sources] Saved lists ready; items=' + saved.length);
}

async function addSource(url) {
    if (!url || typeof url !== 'string') throw new Error("URL inválida");
    if (SOURCE_URLS.includes(url)) throw new Error("La fuente ya existe");

    // Quick validate
    const data = await loadList(url);
    if (!data) throw new Error("El JSON devolvió una respuesta vacía");

    SOURCE_URLS.push(url);
    saveConfig(SOURCE_URLS);
    markSourceDirty('feed added');
    syncSources(); // Trigger async sync
    return SOURCE_URLS;
}

function removeSource(url) {
    SOURCE_URLS = SOURCE_URLS.filter(u => u !== url);
    saveConfig(SOURCE_URLS);
    loadSavedLists();
    markSourceDirty('feed removed');
    syncSources(); // Resync everything
    return SOURCE_URLS;
}

// A list chosen in Game Access arrives as text: it is kept in the plugin's data folder and used like any local list.
async function addSourceFile(name, content) {
    const folder = path.join(app.getPath('userData'), 'source-files');
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, name);
    fs.writeFileSync(file, content, 'utf8');
    if (!SOURCE_URLS.includes(file)) await addSource(file);
    else { markSourceDirty('feed updated'); syncSources(); }
    return SOURCE_URLS;
}

ipcMain.handle('add-source', (event, url) => addSource(url));
ipcMain.handle('remove-source', (event, url) => removeSource(url));

function getPluginDir() {
    const appData = process.env.APPDATA || (process.platform === 'darwin' ? path.join(process.env.HOME, 'Library', 'Application Support') : path.join(process.env.HOME, '.local', 'share'));
    const pluginDir = path.join(appData, 'GameAccess', 'plugins');
    if (!fs.existsSync(pluginDir)) fs.mkdirSync(pluginDir, { recursive: true });
    return pluginDir;
}

function registerPlugin() {
    const manifestPath = path.join(getPluginDir(), 'torrent_provider.json');
    const manifest = {
        id: "ga-torrent-provider",
        name: "Torrent Source Provider",
        type: "source_provider",
        instanceId,
        pid: process.pid,
        endpoint: `http://127.0.0.1:${PORT}`
    };
    const temporary = manifestPath + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(manifest, null, 2));
    fs.renameSync(temporary, manifestPath);
    return manifestPath;
}

function unregisterPlugin(manifestPath) {
    removeOwnedFile(manifestPath, instanceId);
}

function updateSourceFileWatchers() {
    for (const [file, listener] of watchedSourceFiles) {
        if (!SOURCE_URLS.includes(file)) { fs.unwatchFile(file, listener); watchedSourceFiles.delete(file); }
    }
    for (const file of SOURCE_URLS) {
        if (/^https?:\/\//i.test(file) || watchedSourceFiles.has(file)) continue;
        const listener = (current, previous) => {
            if (current.mtimeMs === previous.mtimeMs && current.size === previous.size) return;
            markSourceDirty('configured JSON file changed');
            void syncSources();
        };
        watchedSourceFiles.set(file, listener);
        fs.watchFile(file, { interval: 2000, persistent: false }, listener);
    }
}

async function syncSources() {
    if (isSyncing) return;
    const configVersion = sourceState.configVersion;
    const configuredUrls = [...SOURCE_URLS];
    updateSourceFileWatchers();
    isSyncing = true;
    log.info("Sincronizando fuentes comunitarias...");
    let allDownloads = [];
    let failedSources = 0;

    for (const url of configuredUrls) {
        try {
            log.info(`Descargando: ${url}`);
            let rawData;
            const cacheDir = feedCacheDir();
            try {
                rawData = await loadList(url);
                if (!rawData || typeof rawData !== 'object') throw new Error('La fuente no devolvió un catálogo JSON.');
                writeFeedCache(cacheDir, url, rawData);
            } catch (error) {
                failedSources++;
                log.warn('[Sources] Defective list aborted: ' + url + '; ' + error.message);
                rawData = readFeedCache(cacheDir, url);
                if (!rawData) { error.countedFeedFailure = true; throw error; }
                log.warn('[Sources] Feed refresh failed; retaining last valid plugin cache: ' + url);
            }

            allDownloads.push(...feedItems(rawData, url));
        } catch (e) {
            if (!e.countedFeedFailure) failedSources++;
            log.error(`Error sincronizando ${url}:`, e.message);
        }
    }

    if (configVersion !== sourceState.configVersion) {
        isSyncing = false;
        log.info('[Sources] Configuration changed during refresh; discarding old result and resyncing.');
        void syncSources();
        return;
    }
    sourceState.accept(allDownloads, failedSources > 0);
    log.info('[Sources] Catalog revision=' + sourceState.revision + '; outdated=' + sourceState.dirty);
    publishDownloads(allDownloads);
    isSyncing = false;
    clearTimeout(retrySyncTimer);
    // Retry soon only when nothing could be read (no network); one defective list waits for the periodic refresh.
    if (failedSources && failedSources === configuredUrls.length) retrySyncTimer = setTimeout(syncSources, 60000);
    log.info(`Sincronización completa. Fuentes en caché: ${cachedDownloads.length}`);
}

// Run the host's own WT generator inside Electron's isolated renderer.
const websiteTokens = new Map();
async function websiteToken(account) {
    const cached = websiteTokens.get(account);
    if (cached && cached.expires > Date.now()) return cached.value;
    const win = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true } });
    win.webContents.setUserAgent(USER_AGENT);
    let timer;
    try {
        return await Promise.race([
            (async () => {
                await win.loadURL('https://gofile.io/');
                const value = await win.webContents.executeJavaScript(
                    '(async () => { if (typeof generateWT !== "function") throw new Error("Gofile token generator unavailable"); return await generateWT(' + JSON.stringify(account) + '); })()'
                );
                if (typeof value !== 'string' || !value) throw new Error('Gofile token generator returned no token.');
                websiteTokens.set(account, { value, expires: Date.now() + 60000 });
                return value;
            })(),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Gofile no respondió al preparar la descarga.')), 15000); })
        ]);
    } finally { clearTimeout(timer); if (!win.isDestroyed()) win.destroy(); }
}


async function autoResolveViaBrowser(url) {
    return new Promise((resolve, reject) => {
        const win = new BrowserWindow({
            show: false, // invisible to user
            webPreferences: {
                nodeIntegration: false,
                contextIsolation: true,
                sandbox: true,
                disableDialogs: true
            }
        });

        const timeout = setTimeout(() => {
            if (!win.isDestroyed()) win.destroy();
            reject(new Error("Timeout resolviendo enlace de Datanodes/Hoster (45s)."));
        }, 45000);

        // Intercept the actual file download
        win.webContents.session.on('will-download', (event, item, webContents) => {
            event.preventDefault(); // Cancel the download in Electron
            const directUrl = item.getURL();
            log.info('[AutoResolver] Intercepted direct URL: ' + directUrl);
            clearTimeout(timeout);
            win.destroy();
            resolve(directUrl);
        });

        // Block all popups and ads
        win.webContents.setWindowOpenHandler((details) => {
    log.info('[AutoResolver] Popup intercepted: ' + details.url);
    if (details.url.includes('.rar') || details.url.includes('.zip') || details.url.includes('.7z') || details.url.includes('.iso') || details.url.includes('.exe')) {
        clearTimeout(timeout);
        if (!win.isDestroyed()) win.destroy();
        resolve(details.url);
        return { action: 'deny' };
    }
    // Datanodes triggers a popup for the download, let's just let it load in the hidden window!
    win.loadURL(details.url).catch(()=>{});
    return { action: 'deny' };
});

// Capture navigations too
win.webContents.on('will-navigate', (event, navUrl) => {
    if (navUrl.includes('.rar') || navUrl.includes('.zip') || navUrl.includes('.7z') || navUrl.includes('.iso')) {
        event.preventDefault();
        clearTimeout(timeout);
        if (!win.isDestroyed()) win.destroy();
        resolve(navUrl);
    }
});


        win.webContents.on('did-finish-load', () => {
            win.webContents.executeJavaScript(`
    (function() {
        function attemptClick() {
            try {
                document.querySelectorAll('.overlay, .popup, #popup').forEach(e => {
                    if (e && typeof e.remove === 'function') e.remove();
                });

                const texts = ['download', 'descargar', 'free download', 'get link', 'create download link'];
                const elements = Array.from(document.querySelectorAll('a, button, input[type="submit"], input[type="button"], form'));
                
                for (let el of elements) {
                    try {
                        if (el.disabled || (el.classList && el.classList.contains('disabled')) || el.getAttribute('disabled')) continue;
                        
                        if (el.tagName === 'FORM') {
                            if ((el.id && el.id.toLowerCase().includes('download')) || (el.action && typeof el.action === 'string' && el.action.toLowerCase().includes('download'))) {
                                if (typeof HTMLFormElement.prototype.submit === 'function') {
                                    HTMLFormElement.prototype.submit.call(el);
                                }
                                return;
                            }
                            continue;
                        }

                        const text = (el.innerText || el.value || '').toLowerCase();
                        let isMatch = texts.some(t => text.includes(t)) || (el.id && el.id.toLowerCase() === 'download');
                        if (!isMatch && el.className && typeof el.className === 'string') {
                            isMatch = el.className.toLowerCase().includes('download');
                        }
                        
                        if (isMatch) {
                            if (el.href && (el.href.includes('adserver') || el.href.includes('pop'))) continue;
                            if (typeof el.click === 'function') el.click();
                        }
                    } catch (innerE) {
                        console.log('Error clicking element', innerE);
                    }
                }
            } catch (e) {
                console.log('Error in attemptClick', e);
            }
        }
        setInterval(attemptClick, 2000);
        attemptClick();
    })();
`).catch(err => console.log(err));
        });

        win.loadURL(url).catch(e => {
            clearTimeout(timeout);
            if (!win.isDestroyed()) win.destroy();
            reject(e);
        });
    });
}

async function startApiServer() {
    sourceState.loadFromFile(path.join(app.getPath('userData'), 'source-index-state.json'));
    const profiles=createProfiles(path.join(getPluginDir(),"execution-profiles.json"),log);
    let cachedProfileRevision = profiles.revision();
    const expressApp = express();
    expressApp.use(cors());
    expressApp.use(express.json({ limit: "50mb" }));
    expressApp.get('/api/health', (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.json({ id: 'ga-torrent-provider', instanceId, pid: process.pid, revision: sourceState.revision + "-" + cachedProfileRevision,
            dirty: sourceState.dirty, syncing: isSyncing, updatedAt: sourceState.updatedAt,
            sourceCount: cachedDownloads.length || sourceState.entries.size, windowOpen: Boolean(mainWindow && !mainWindow.isDestroyed()),
            capabilities: ['health', 'ui', 'source-index', 'titles', 'bulk_check', 'execution-profile', 'sources', 'prepare', 'download', 'resolve'] });
    });
    expressApp.get('/api/source-index', (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        const since = typeof req.query.since === 'string' ? req.query.since : '';
        res.json(sourceState.getSourceIndex(since, cachedProfileRevision));
    });
    // Titles of every loaded source, so the client only checks the catalog games that can match (read only).
    expressApp.get('/api/titles', (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.json([...new Set(cachedDownloads.map(item => item.raw_title).filter(title => typeof title === 'string' && title))]);
    });
    resolver = createResolver({ http: axios, websiteToken, log });
    const findOption = id => downloadOptions.get(id);
    mountPluginUi(expressApp, {
        sources: () => SOURCE_URLS, syncing: () => isSyncing, downloadCount: () => cachedDownloads.length || sourceState.entries.size,
        addSource, addSourceFile, removeSource, search: searchDownloads, link: resolveLink, files: torrentFiles,
    }, languageOf);

    expressApp.post('/api/bulk_check', (req, res) => {
        const results = {};
        for (const game of req.body.games || []) {
            if (!game.name) continue;
            const options = optionsFor(cachedDownloads, game.name, calculateScore);
            if (options.length) results[game.id || game.app_id] = req.body.include_sources
                ? { count: options.length, sources: [...new Set(options.map(item => item.source_name))] } : options.length;
        }
        res.json(results);
    });
    expressApp.get('/api/execution-profile', (req,res)=>{res.setHeader('Cache-Control','no-store');const profile=profiles.forGame(req.query.app_id);cachedProfileRevision=profiles.revision();res.json(profile);});
    expressApp.get('/api/sources', async (req, res) => {
        const matched = req.query.name ? optionsFor(cachedDownloads, req.query.name, calculateScore) : [];
        let seeds = new Map();
        try { seeds = await seedLookup.lookup(matched.filter(isTorrent).map(item => item.uri), { timeoutMs: 10000, deadlineMs: 10000 }); }
        catch (err) { log.warn('[Sources] Seed lookup failed: ' + err.message); }
        const options = rankOptions(matched, seeds);
        log.info('[Sources] AppID=' + req.query.app_id + '; matched download options=' + options.length);
        res.json(options.map(item => ({
            title: item.raw_title, url: item.uri, type: item.uri.startsWith('magnet:') || /\.torrent(?:$|\?)/i.test(item.uri) ? 'torrent' : 'http',
            seeds: item.seeds, multiplayer: item.multiplayer,
            size: item.file_size, score: item.score, sourceName: item.source_name,
            delivery: 'download',
            resolverUrl: 'http://127.0.0.1:' + PORT + '/api/prepare/' + item.id + '?app_id=' + encodeURIComponent(req.query.app_id || '')
        })));
    });
    expressApp.get('/api/prepare/:id', async (req, res) => {
        const item = findOption(req.params.id);
        if (!item) return res.status(404).json(errorBody(languageOf(req), 'sourceGone'));
        try {
            log.info('[Sources] Preparing selected option; provider=' + item.source_name + '; title=' + item.raw_title);
            let file;
            try {
                file = await resolver.prepare(item.uri);
            } catch (err) {
                log.warn('[Sources] Native resolver failed: ' + err.message + '. Falling back to browser/AutoResolver.');
                file = { url: item.uri, mode: 'browser', size: item.file_size };
            }
            
            

            const url = file.mode === 'proxy'
                ? 'http://127.0.0.1:' + PORT + '/api/download/' + item.id + '/' + encodeURIComponent(file.name || 'download')
                : file.url;
            res.json({ url, mode: file.mode, size: item.file_size, executionProfile: profiles.forGame(req.query.app_id,item.source_name) });
        } catch (error) {
            log.warn('[Sources] Selected option resolution failed: ' + error.message);
            res.status(422).json({ code: 'resolveFailed', error: error.message });
        }
    });

    async function proxyFile(uri, req, res) {
        try {
            const file = await resolver.prepare(uri);
            if (file.mode !== 'proxy') return res.status(422).json(errorBody(languageOf(req), 'browserOnly'));
            const headers = { ...file.headers, 'Accept-Encoding': 'identity' };
            if (req.headers.range) headers.Range = req.headers.range;
            const upstream = await axios({ method: req.method === 'HEAD' ? 'HEAD' : 'GET', url: file.url, headers, responseType: 'stream', timeout: 30000 });
            try { assertFileHeaders(upstream.headers); } catch (error) { upstream.data?.destroy?.(); throw error; }
            res.status(upstream.status);
            for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
                if (upstream.headers[name]) res.setHeader(name, upstream.headers[name]);
            }
            res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(path.basename(file.name)));
            if (req.method === 'HEAD') { upstream.data?.destroy?.(); return res.end(); }
            req.on('aborted', () => upstream.data.destroy());
            res.on('close', () => { if (!res.writableFinished) upstream.data.destroy(); });
            upstream.data.on('error', () => res.destroy());
            upstream.data.pipe(res);
        } catch (error) {
            log.warn('[Sources] Download link processing failed: ' + error.message);
            if (!res.headersSent) res.status(422).json({ code: 'resolveFailed', error: error.message });
            else res.destroy();
        }
    }
    expressApp.get('/api/download/:id/:name', async (req, res) => {
        const item = findOption(req.params.id);
        if (!item) return res.status(404).json(errorBody(languageOf(req), 'sourceUnavailable'));
        await proxyFile(item.uri, req, res);
    });
    // Legacy clients receive a file or an explicit failure, never a landing-page redirect.
    expressApp.get('/api/resolve', async (req, res) => {
        const uri = req.query.url;
        const known = cachedDownloads.some(item => (item.uris || [item.uri]).includes(uri));
        if (!known) return res.status(404).json(errorBody(languageOf(req), 'sourceUnavailable'));
        await proxyFile(uri, req, res);
    });
    let previousPort;
    try { previousPort = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'provider-port.json'), 'utf8')).port; } catch {}
    server = await listenAvailable(() => http.createServer(expressApp), 45000, previousPort, log);
    PORT = server.address().port;
    fs.writeFileSync(path.join(app.getPath('userData'), 'provider-port.json'), JSON.stringify({ port: PORT }));
    server.on('error', error => log.error('[Startup] API server error: ' + error.message));
    fs.writeFileSync(path.join(app.getPath('userData'), 'provider-runtime.json'),
        JSON.stringify({ instanceId, pid: process.pid, port: PORT }));
    log.info('[Startup] Plugin API listening on 127.0.0.1:' + PORT);

}

let manifestPath;
let resolver;


function searchDownloads(query) {
    if (!query) return [];
    const q = query.toLowerCase().trim();
    let scored = [];

    for (const item of cachedDownloads) {
        const titleLow = (item.raw_title || '').toLowerCase();
        if (titleLow.includes(q)) {
            let score = 1.0 - (titleLow.length - q.length) / 100.0;
            if (titleLow === q) score = 1.0;
            scored.push({ score, item });
        }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, 50).map(s => ({
        title: s.item.raw_title,
        url: s.item.uri,
        size: s.item.file_size,
        score: s.score,
        source: s.item.source_url || s.item.source_name || 'Desconocido'
    }));
}

// The files inside a torrent the sources list (never any other address), read on this PC (torrent-files.js).
const torrentAnswers = new Map();
async function torrentFiles(uri, lang) {
    const known = cachedDownloads.some(item => (item.uris || [item.uri]).includes(uri));
    if (!known || !isTorrent({ uri })) throw new Error(errorBody(lang, 'sourceUnavailable').error);
    const hit = torrentAnswers.get(uri);
    if (hit) return hit;
    try {
        log.info('[Files] Reading torrent file list; ' + (uri.startsWith('magnet:') ? 'magnet' : 'torrent file'));
        const answer = await analyzeTorrent(uri, { http: axios });
        log.info('[Files] Torrent lists ' + answer.count + ' files, ' + answer.total + ' bytes');
        torrentAnswers.set(uri, answer);
        if (torrentAnswers.size > 200) torrentAnswers.delete(torrentAnswers.keys().next().value);
        return answer;
    } catch (error) {
        log.warn('[Files] Torrent file list failed: ' + (error.code || '') + ' ' + error.message);
        throw new Error(error.code ? errorBody(lang, error.code).error : error.message);
    }
}

async function resolveLink(uri) {
    if (!resolver) throw new Error("Resolver not ready");
    let file;
    try {
        file = await resolver.prepare(uri);
    } catch (err) {
        file = { url: uri, mode: 'browser' };
    }
    return file.url;
}

ipcMain.handle('search-games', (event, query) => searchDownloads(query));
ipcMain.handle('resolve-link', (event, uri) => resolveLink(uri));

async function openWindow() {
    const win = new BrowserWindow({
        width: 800,
        height: 600,
        autoHideMenuBar: true,
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false
        }
    });
    mainWindow = win;
    // Headless, the window is only a view: closing it leaves the service running for Game Access.
    win.on('closed', () => { mainWindow = null; if (!headless) app.quit(); });
    await win.loadFile(path.join(__dirname, 'index.html'));
}

app.whenReady().then(async () => {
    await recoverOrphans({ app, log });
    if (!ownsInstanceLock) ownsInstanceLock = app.requestSingleInstanceLock();
    if (!ownsInstanceLock) {
        log.info('[Startup] Existing plugin instance reused; duplicate launch exits.');
        app.exit(0);
        return;
    }
    loadSavedLists();
    await startApiServer();
    manifestPath = registerPlugin();

    if (headless) log.info('[Startup] Running headless for Game Access.');
    else await openWindow();
    void syncSources();
    refreshTimer = setInterval(syncSources, 30 * 60 * 1000);
}).catch(error => {
    log.error('[Startup] Plugin initialization failed: ' + error.message);
    dialog.showErrorBox('Game Access · Plugin', 'No se pudo iniciar el plugin. Revisa su registro para más detalles.');
    app.exit(1);
});

app.on('will-quit', () => {
    clearTimeout(retrySyncTimer);
    clearInterval(refreshTimer);
    for (const [file, listener] of watchedSourceFiles) fs.unwatchFile(file, listener);
    removeOwnedFile(path.join(app.getPath('userData'), 'provider-runtime.json'), instanceId);
    if (manifestPath) unregisterPlugin(manifestPath);
    if (server) server.close();
});

app.on('window-all-closed', () => {
    // Headless there is often no window at all (and the hidden link resolvers come and go): keep serving.
    if (!headless && process.platform !== 'darwin') app.quit();
});
