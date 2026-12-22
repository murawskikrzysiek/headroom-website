// All three WAVs run from one clock. Changing the view changes only the mix,
// so the guitar under the squeak stays at the same sample.
(function () {
    const demo = document.querySelector('[data-repair]');
    if (!demo) return;
    const find = selector => demo.querySelector(selector);
    const play = find('[data-play]');
    const loop = find('[data-loop]');
    const seek = find('[data-seek]');
    const head = find('.repair__head');
    const status = find('[role=status]');
    const choices = [...demo.querySelectorAll('[data-take]')];
    const urls = choices.map(button => button.dataset.take);
    const Context = window.AudioContext || window.webkitAudioContext;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    let context, buffers, frame, start, loading;
    let voices = [];
    let selected = 0, offset = 0, duration = Number(seek.max);
    let intent = 0;

    // Each image is a full-duration render of the same three-second file.
    function draw(time) {
        const x = time / duration;
        head.hidden = x < 0 || x > 1 || reduced.matches;
        head.style.left = (100 * x) + '%';
        seek.value = time;
        seek.setAttribute('aria-valuetext', time.toFixed(2) + ' seconds');
        find('[data-time]').textContent = time.toFixed(2) + ' s';
    }

    function choose(index) {
        selected = index;
        choices.forEach((button, i) => button.setAttribute('aria-pressed', String(i === index)));
        demo.dataset.view = choices[index].dataset.view;
        if (context && voices.length) {
            for (const {gain} of voices) gain.gain.cancelScheduledValues(context.currentTime);
        }
        voices.forEach(({gain}, i) => {
            gain.gain.setTargetAtTime(i === index ? 1 : 0, context.currentTime, 0.003);
        });
    }

    choices.forEach((button, index) => {
        button.addEventListener('click', () => choose(index));
    });
    draw(0);
    // Keep the native player usable with JavaScript off or Web Audio unavailable.
    const film = document.querySelector('.repair-film video');
    if (film) {
        const watch = document.querySelector('.repair-film__play');
        function showControls() {
            watch.hidden = true;
            film.controls = true;
        }
        film.addEventListener('play', () => {
            showControls();
            pause();
        });
        film.addEventListener('error', showControls);
        if (!film.error && film.canPlayType('video/mp4')) {
            film.controls = false;
            watch.hidden = false;
            watch.addEventListener('click', () => {
                showControls();
                film.focus({preventScroll: true});
                film.play().catch(showControls);
            });
        }
    }
    if (!Context) {
        status.textContent = 'Open the WAV files below to listen in your browser.';
        return;
    }
    find('[data-controls]').hidden = false;

    function position() {
        const time = Math.max(0, context.currentTime - start);
        return loop.checked ? time % duration : Math.min(duration, time);
    }

    function tick() {
        draw(position());
        frame = requestAnimationFrame(tick);
    }

    function stop(time) {
        ++intent;
        cancelAnimationFrame(frame);
        for (const {source, gain} of voices) {
            source.onended = null;
            source.stop();
            source.disconnect();
            gain.disconnect();
        }
        voices = [];
        offset = time;
        play.setAttribute('aria-label', 'Play');
        draw(offset);
    }

    function run() {
        if (offset >= duration) offset = 0;
        voices = buffers.map((buffer, i) => {
            const source = context.createBufferSource();
            const gain = context.createGain();
            source.buffer = buffer;
            source.loop = loop.checked;
            gain.gain.value = i === selected ? 1 : 0;
            source.connect(gain).connect(context.destination);
            return {source, gain};
        });
        const first = voices[0].source;
        first.onended = () => {
            if (voices[0]?.source === first) stop(0);
        };
        const when = context.currentTime + 0.015;
        start = when - offset;
        for (const {source} of voices) source.start(when, offset);
        play.setAttribute('aria-label', 'Pause');
        tick();
    }

    async function read(url, signal) {
        const response = await fetch(url, {signal});
        if (!response.ok) throw new Error('Missing audio');
        return context.decodeAudioData(await response.arrayBuffer());
    }

    play.addEventListener('click', async () => {
        if (voices.length) return stop(position());
        if (loading) return;
        film?.pause();
        const request = ++intent;
        const controller = loading = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15000);
        play.setAttribute('aria-disabled', 'true');
        status.textContent = '';
        try {
            if (!context) context = new Context();
            // Safari needs resume() in the click, before the network round trip.
            const canceled = new Promise((_, reject) => {
                controller.signal.addEventListener('abort', () => reject(new Error('Load canceled')));
            });
            const resumed = context.resume();
            if (!buffers) {
                status.textContent = 'Loading audio…';
                const [, clips] = await Promise.race([
                    Promise.all([resumed, Promise.all(urls.map(url => read(url, controller.signal)))]),
                    canceled
                ]);
                if (clips.some(b => b.length !== clips[0].length || Math.abs(b.duration - duration) > 0.001)) {
                    throw new Error('Audio files differ in length');
                }
                buffers = clips;
                duration = buffers[0].duration;
                seek.max = duration;
            } else {
                await Promise.race([resumed, canceled]);
            }
            status.textContent = '';
            if (request === intent) run();
        } catch {
            if (request === intent) {
                stop(offset);
                status.textContent = 'Audio unavailable. Try again or open the WAV files below.';
            } else {
                status.textContent = '';
            }
        } finally {
            clearTimeout(timeout);
            controller.abort();
            loading = undefined;
            play.removeAttribute('aria-disabled');
        }
    });

    function move(time) {
        const running = voices.length > 0;
        if (running) stop(time);
        else { offset = time; draw(time); }
        if (running) run();
    }
    seek.addEventListener('input', () => move(Number(seek.value)));
    // When leaving a loop, keep the position in this lap.
    loop.addEventListener('change', () => {
        if (voices.length) move(Math.max(0, context.currentTime - start) % duration);
    });
    function pause() {
        loading?.abort();
        stop(voices.length ? position() : offset);
    }
    function pauseAll() {
        film?.pause();
        pause();
    }
    // The clean-up films further down the page stop the loop too.
    document.addEventListener('play', event => { if (event.target !== film) pause(); }, true);
    document.addEventListener('visibilitychange', () => { if (document.hidden) pauseAll(); });
    window.addEventListener('pagehide', pauseAll);
})();
