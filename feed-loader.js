const path = require('node:path');

// The downloads a list offers, whatever shape it has.
function feedItems(rawData, url) {
    const items = [];
    let rawList = [];
    if (rawData.downloads && Array.isArray(rawData.downloads)) rawList = rawData.downloads;
    else if (rawData.items && Array.isArray(rawData.items)) rawList = rawData.items;
    else if (Array.isArray(rawData)) rawList = rawData;

    for (const item of rawList) {
        const title = item.title || item.name || "";
        if (!title) continue;

        let uris = item.uris || item.urls || [];
        if (typeof uris === 'string') uris = [uris];
        if (!uris.length && item.uri) uris = [item.uri];
        if (!uris.length && item.url) uris = [item.url];

        const validUris = uris.filter(u => typeof u === 'string' && u.trim() !== '');
        if (!validUris.length) continue;

        items.push({
            raw_title: title.trim(),
            uri: validUris[0],
            uris: validUris,
            file_size: item.fileSize || item.file_size || item.size || "Desconocido",
            upload_date: item.uploadDate || item.date || "",
            source_url: url,
            source_name: typeof rawData.name === "string" ? rawData.name : path.basename(url).replace(/\.json$/, "")
        });
    }
    return items;
}

// Runs task(signal) for at most ms: past that it is aborted and rejected, even if it ignores the signal.
async function withDeadline(task, ms) {
    const controller = new AbortController();
    let timer;
    try {
        return await Promise.race([
            task(controller.signal),
            new Promise((_, reject) => {
                timer = setTimeout(() => {
                    controller.abort();
                    reject(new Error('No terminó de cargar en ' + Math.round(ms / 1000) + ' s.'));
                }, ms);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

module.exports = { feedItems, withDeadline };
