// One clean-up film at a time. Without JavaScript all four show, with native controls.
(function () {
    const root = document.querySelector('[data-cleanup]');
    if (!root) return;
    const films = [...root.querySelectorAll('.repair-film')];
    const buttons = [...root.querySelectorAll('[data-film]')];
    const videos = films.map(film => film.querySelector('video'));

    function show(id) {
        films.forEach((film, i) => {
            film.hidden = film.id !== id;
            if (film.hidden) videos[i].pause();
        });
        buttons.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.film === id)));
    }
    function fromHash() {
        const id = location.hash.slice(1);
        if (!films.some(film => film.id === id)) return;
        show(id);
        root.scrollIntoView({behavior: 'instant'});
    }

    films.forEach((film, i) => {
        const video = videos[i];
        const watch = film.querySelector('.repair-film__play');
        function showControls() {
            watch.hidden = true;
            video.controls = true;
        }
        video.addEventListener('play', showControls);
        video.addEventListener('error', showControls);
        if (video.error || !video.canPlayType('video/mp4')) return;
        video.controls = false;
        watch.hidden = false;
        watch.addEventListener('click', () => {
            showControls();
            video.focus({preventScroll: true});
            video.play().catch(showControls);
        });
    });
    buttons.forEach(button => button.addEventListener('click', () => show(button.dataset.film)));
    root.querySelector('.repair__bar').hidden = false;
    show(films[0].id);
    fromHash();
    // The browser scrolls to the film itself first, so scroll again once the page has loaded.
    window.addEventListener('load', fromHash);
    window.addEventListener('hashchange', fromHash);

    // Only one thing on the page plays at a time.
    document.addEventListener('play', event => {
        document.querySelectorAll('video').forEach(video => {
            if (video !== event.target) video.pause();
        });
    }, true);
    document.querySelector('[data-play]')?.addEventListener('click', () => videos.forEach(video => video.pause()));
})();
