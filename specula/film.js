// Watch button over a film's poster. Without JavaScript the native controls stay.
document.querySelectorAll('.repair-film').forEach(section => {
    const film = section.querySelector('video');
    const watch = section.querySelector('.repair-film__play');
    function showControls() {
        watch.hidden = true;
        film.controls = true;
    }
    if (film.error || !film.canPlayType('video/mp4')) return;
    film.controls = false;
    watch.hidden = false;
    film.addEventListener('play', showControls);
    film.addEventListener('error', showControls);
    watch.addEventListener('click', () => {
        showControls();
        film.focus({preventScroll: true});
        film.play().catch(showControls);
    });
});
