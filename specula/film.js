// Watch button over a film's poster. Without JavaScript the native controls stay.
document.querySelectorAll('.repair-film').forEach(section => {
    const film = section.querySelector('video');
    const watch = section.querySelector('.repair-film__play');
    function showControls() {
        watch.hidden = true;
        film.controls = true;
    }
    film.addEventListener('play', showControls);
    film.addEventListener('error', showControls);
    if (film.error || !film.canPlayType('video/mp4')) return;
    film.controls = false;
    watch.hidden = false;
    watch.addEventListener('click', () => {
        showControls();
        film.focus({preventScroll: true});
        film.play().catch(showControls);
    });
});

// One film plays at a time.
document.addEventListener('play', event => {
    document.querySelectorAll('video').forEach(film => {
        if (film !== event.target) film.pause();
    });
}, true);

// A row of buttons that shows one of several films. Each film's id works as a
// link to it. Without JavaScript all of them show.
document.querySelectorAll('[data-films]').forEach(root => {
    const films = [...root.querySelectorAll('.repair-film')];
    const buttons = [...root.querySelectorAll('[data-film]')];

    function show(id) {
        films.forEach(film => {
            film.hidden = film.id !== id;
            if (film.hidden) film.querySelector('video').pause();
        });
        buttons.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.film === id)));
    }
    function fromHash() {
        const id = location.hash.slice(1);
        if (!films.some(film => film.id === id)) return;
        show(id);
        root.scrollIntoView({behavior: 'instant'});
    }

    buttons.forEach(button => button.addEventListener('click', () => show(button.dataset.film)));
    root.querySelector('.repair__bar').hidden = false;
    show(films[0].id);
    fromHash();
    // The browser scrolls to the film itself first, so scroll again once the page has loaded.
    window.addEventListener('load', fromHash);
    window.addEventListener('hashchange', fromHash);
});
