// Run with node tools/check-specula-demo.cjs. No browser or network required.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname, '../specula', file), 'utf8');
const index = read('index.html');
const version = index.match(/"softwareVersion": "([^"]+)"/)[1];
const trial = 'https://releases.headroomstudio.dev/Specula-' + version + '.dmg';
for (const name of ['index', 'audiobook', 'automation', 'compare', 'compliance', 'editing',
    'mastering', 'podcast', 'recording', 'repair', 'routing', 'songs']) {
    assert.equal(read(name + '.html').split(trial).length - 1, 2, name + ' trial links');
}

const demo = html => html.match(/<section class="repair".*?<\/section>/s)[0];
const movie = html => html.match(/<section class="repair-film".*?<\/section>/s)[0];
const filmHTML = movie(index);
assert.equal(filmHTML, movie(read('repair.html')), 'both pages use the same video');
assert.match(filmHTML, /controls playsinline preload="none"/);
for (const asset of ['wand-repair.mp4', 'wand-repair.webp', 'wand-repair.vtt']) {
    assert.ok(filmHTML.includes('"' + asset + '"'));
    const bytes = fs.readFileSync(path.join(__dirname, '../specula', asset));
    assert.ok(bytes.length > 100);
    if (asset.endsWith('.mp4')) assert.equal(bytes.toString('ascii', 4, 8), 'ftyp');
    if (asset.endsWith('.vtt')) assert.ok(bytes.toString().startsWith('WEBVTT'));
}

for (const [page, name] of [['compare', 'compare-mixes'], ['podcast', 'level-speech']]) {
    const html = movie(read(page + '.html'));
    assert.match(html, /controls playsinline preload="none"/);
    for (const ext of ['mp4', 'webp', 'vtt']) {
        assert.ok(html.includes('"' + name + '.' + ext + '"'));
        const bytes = fs.readFileSync(path.join(__dirname, '../specula', name + '.' + ext));
        if (ext === 'mp4') assert.equal(bytes.toString('ascii', 4, 8), 'ftyp');
        if (ext === 'vtt') assert.ok(bytes.toString().startsWith('WEBVTT'));
    }
    assert.ok(read(page + '.html').includes('src="film.js'));
}

const cleanup = read('repair.html').match(/<section class="cleanup".*?<\/section>/s)[0];
for (const [id, name] of [['de-noise', 'reduce-noise'], ['de-hum', 'remove-hum'],
    ['de-clip', 'rebuild-peaks'], ['de-click', 'remove-clicks']]) {
    assert.ok(cleanup.includes('data-film="' + id + '"') && cleanup.includes('id="' + id + '"'));
    for (const ext of ['mp4', 'webp', 'vtt']) {
        assert.ok(cleanup.includes('"' + name + '.' + ext + '"'));
        const bytes = fs.readFileSync(path.join(__dirname, '../specula', name + '.' + ext));
        if (ext === 'mp4') assert.equal(bytes.toString('ascii', 4, 8), 'ftyp');
        if (ext === 'vtt') assert.ok(bytes.toString().startsWith('WEBVTT'));
    }
}
assert.equal(cleanup.match(/preload="none"/g).length, 4);
assert.ok(read('repair.html').includes('src="cleanup-films.js'));

const markup = demo(index);
assert.equal(markup, demo(read('repair.html')), 'both demos use the same assets and controls');
assert.match(markup, /class="repair__time"[^>]*>\s*<button [^>]*data-play aria-label="Play"/);
const duration = Number(markup.match(/max="([\d.]+)"/)[1]);
const takes = [...markup.matchAll(/data-view="(\w+)" data-take="([^"]+)"/g)];
assert.deepEqual(takes.map(m => m[2]), ['repair-before.wav', 'repair-after.wav', 'repair-removed.wav']);
for (const [, view, url] of takes) {
    assert.ok(markup.includes('href="' + url + '" download'));
    assert.ok(markup.includes('repair-' + view + '.webp'));
}

const pcm = takes.map(([, view, url]) => {
    const file = fs.readFileSync(path.join(__dirname, '../specula', url));
    assert.equal(file.toString('ascii', 0, 4), 'RIFF');
    assert.equal(file.readUInt16LE(22), 1);
    assert.equal(file.readUInt32LE(24), 48000);
    assert.equal(file.readUInt16LE(34), 16);
    assert.equal(file.length, 44 + 2 * duration * 48000);
    assert.ok(fs.statSync(path.join(__dirname, '../specula', 'repair-' + view + '.webp')).size > 1000);
    return file.subarray(44);
});
let peak = 0;
for (let i = 0; i < pcm[0].length; i += 2) {
    const [before, after, removed] = pcm.map(file => file.readInt16LE(i));
    peak = Math.max(peak, Math.abs(removed));
    assert.ok(Math.abs(before - after - removed) <= 1, 'unity gain residual');
    if (i / 2 < 40960 || i / 2 >= 87040) assert.equal(removed, 0);
}
assert.ok(peak > 1000, 'audible edit');

function element() {
    const attributes = {};
    return {
        dataset: {}, style: {}, attributes,
        addEventListener(event, fn) { this[event] = fn; },
        setAttribute(name, value) { attributes[name] = value; },
        removeAttribute(name) { delete attributes[name]; }
    };
}

function fixture() {
    const nodes = {};
    const choices = takes.map(([, view, take]) => ({...element(), dataset: {view, take}}));
    const find = key => nodes[key] ??= element();
    const root = find('[data-repair]');
    const film = find('.repair-film video');
    const watch = find('.repair-film__play');
    const listeners = {};
    Object.assign(film, {
        paused: true, canPlayType: () => 'probably', focus() {},
        addEventListener(event, fn) { listeners[event] = fn; },
        pause() { this.paused = true; },
        async play() { this.paused = false; listeners.play(); }
    });
    root.querySelector = find;
    root.querySelectorAll = () => choices;
    const seek = find('[data-seek]');
    seek.max = duration;
    const loop = find('[data-loop]');
    loop.checked = true;
    const sources = [], fetched = [];
    let frame;
    const context = {
        currentTime: 0,
        async resume() {},
        async decodeAudioData() { return {duration, length: Math.round(duration * 48000)}; },
        createBufferSource() {
            const source = {
                connect(gain) { this.gain = gain.gain; return gain; },
                start(when, offset) { this.startAt = [when, offset]; },
                stop() { this.stopped = true; }, disconnect() {}
            };
            sources.push(source);
            return source;
        },
        createGain() {
            return {connect() {}, disconnect() {}, gain: {
                cancelScheduledValues() {}, setTargetAtTime(value) { this.value = value; }
            }};
        }
    };
    const window = {...element(), matchMedia: () => ({}), AudioContext: function() { return context; }};
    const sandbox = {
        window, document: {...element(), querySelector: find}, AbortController, setTimeout, clearTimeout,
        requestAnimationFrame(fn) { frame = fn; }, cancelAnimationFrame() { frame = null; },
        async fetch(url) { fetched.push(url); return {ok: true, arrayBuffer() {}}; }
    };
    vm.runInNewContext(read('repair-demo.js'), sandbox);
    return {film, watch, choices, root, seek, loop, context, fetched, sources, window, sandbox,
        frame: () => frame(), head: find('.repair__head'), play: find('[data-play]'), status: find('[role=status]')};
}

(async () => {
    const f = fixture();
    const {play, sources, choices, context, loop, seek, head} = f;
    assert.equal(f.fetched.length, 0, 'no preloading or autoplay');
    await play.click();
    assert.equal(play.attributes['aria-label'], 'Pause');
    assert.equal(sources.length, 3);
    const [start] = sources[0].startAt;
    assert.ok(sources.every(s => s.loop && s.startAt[0] === start && s.startAt[1] === 0));
    context.currentTime = start + duration * 0.5;
    f.frame();
    assert.ok(!head.hidden && Math.abs(parseFloat(head.style.left) - 50) < 0.001, 'full view midpoint');
    choices[1].click();
    assert.equal(f.root.dataset.view, 'after');
    assert.deepEqual(sources.map(s => s.gain.value), [0, 1, 0]);
    choices[2].click();
    assert.equal(f.root.dataset.view, 'removed');
    assert.deepEqual(sources.map(s => s.gain.value), [0, 0, 1]);
    assert.ok(sources.every(s => !s.stopped), 'switches never restart the audio');
    context.currentTime = start + 1.8;
    f.frame();
    assert.ok(!head.hidden && Math.abs(parseFloat(head.style.left) - 60) < 0.001, 'cursor after edit');
    context.currentTime = start + duration + 0.25;
    loop.checked = false;
    loop.change();
    assert.ok(sources.slice(-3).every(s => !s.loop && Math.abs(s.startAt[1] - 0.25) < 0.001));
    context.currentTime += 0.2;
    await play.click();
    const pausedAt = seek.value;
    await play.click();
    assert.equal(sources.at(-1).startAt[1], pausedAt);
    seek.value = '1.2';
    seek.input();
    assert.equal(sources.at(-1).startAt[1], 1.2);
    sources.at(-3).onended();
    assert.equal(play.attributes['aria-label'], 'Play');
    assert.equal(f.fetched.length, 3, 'reuses decoded clips');

    const media = fixture();
    await media.play.click();
    media.watch.click();
    assert.ok(media.sources.every(s => s.stopped), 'starting film stops the loop');
    assert.ok(media.film.controls && !media.film.paused && media.watch.hidden);
    await media.play.click();
    assert.ok(media.film.paused, 'starting the loop pauses the film');
    const loading = fixture();
    const waiting = loading.play.click();
    loading.watch.click();
    await waiting;
    assert.equal(loading.sources.length, 0, 'film cancels pending audio');

    const retry = fixture();
    const good = retry.sandbox.fetch;
    retry.sandbox.fetch = async () => ({ok: false});
    await retry.play.click();
    assert.match(retry.status.textContent, /unavailable/);
    retry.sandbox.fetch = good;
    await retry.play.click();
    assert.equal(retry.status.textContent, '');
    retry.window.pagehide();
    assert.ok(retry.sources.every(s => s.stopped));

    const interrupted = fixture();
    const pending = interrupted.play.click();
    interrupted.window.pagehide();
    await pending;
    assert.equal(interrupted.sources.length, 0, 'never starts after pagehide');
    console.log('Specula demo and trial links OK');
})().catch(err => { console.error(err); process.exitCode = 1; });
