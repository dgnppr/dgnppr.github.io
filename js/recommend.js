/* 햄버거 "글 추천" — front matter에 featured 가 붙은 대표 글 중 하나로 랜덤 이동.
 * 후보 URL은 header.html 이 data-urls 로 내려준다. 현재 보고 있는 글은 제외. */
(function () {
    var btn = document.getElementById('nav-recommend');
    if (!btn) return;

    btn.addEventListener('click', function () {
        var dd = document.getElementById('nav-dropdown');
        if (dd) dd.classList.remove('is-open');

        var pool = (btn.getAttribute('data-urls') || '').split(' ').filter(function (url) {
            return url && url !== location.pathname;
        });
        if (pool.length) location.href = pool[Math.floor(Math.random() * pool.length)];
    });
})();
