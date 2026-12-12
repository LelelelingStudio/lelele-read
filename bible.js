/* =========================================================
   bible.js — 圣经阅读页核心控制器
   依赖：common.js（getLang / setLang / escapeHtml / toggleTheme）
        common-ui.js（Lelele.Store / UI.registerCommand）
        data/bible/books.json + data/bible/chapters/*.json
   数据按需加载，深链可分享到具体卷章节，全部状态存本地。
   ========================================================= */
(function () {
    'use strict';

    var win = window;
    var doc = document;
    var L = win.Lelele;
    var Store = L && L.Store;

    function el(id) { return doc.getElementById(id); }
    function isEn() { return !!(win.getLang && win.getLang() === 'en'); }
    function t(zh, en) { return isEn() ? en : zh; }

    // 66 卷标准英文书名（按 order 1..66）。web-books.json 的 title_en 是小写，仅作兜底。
    var BOOK_NAMES_EN = [
        'Genesis', 'Exodus', 'Leviticus', 'Numbers', 'Deuteronomy', 'Joshua', 'Judges', 'Ruth',
        '1 Samuel', '2 Samuel', '1 Kings', '2 Kings', '1 Chronicles', '2 Chronicles', 'Ezra',
        'Nehemiah', 'Esther', 'Job', 'Psalms', 'Proverbs', 'Ecclesiastes', 'Song of Solomon',
        'Isaiah', 'Jeremiah', 'Lamentations', 'Ezekiel', 'Daniel', 'Hosea', 'Joel', 'Amos',
        'Obadiah', 'Jonah', 'Micah', 'Nahum', 'Habakkuk', 'Zephaniah', 'Haggai', 'Zechariah',
        'Malachi', 'Matthew', 'Mark', 'Luke', 'John', 'Acts', 'Romans', '1 Corinthians',
        '2 Corinthians', 'Galatians', 'Ephesians', 'Philippians', 'Colossians',
        '1 Thessalonians', '2 Thessalonians', '1 Timothy', '2 Timothy', 'Titus', 'Philemon',
        'Hebrews', 'James', '1 Peter', '2 Peter', '1 John', '2 John', '3 John', 'Jude',
        'Revelation'
    ];
    function titleCase(s) {
        return String(s || '').replace(/\b[a-z]/g, function (c) { return c.toUpperCase(); });
    }
    function bookTitle(meta) {
        if (!meta) return '';
        if (!isEn()) return meta.title_zh || '';
        return BOOK_NAMES_EN[meta.order - 1] || titleCase(meta.title_en) || meta.title_zh || '';
    }
    function esc(s) {
        s = (s === null || s === undefined) ? '' : String(s);
        return win.escapeHtml ? win.escapeHtml(s) : s.replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function Tools() { return win.LeleleBibleTools || {}; }
    function isMobile() { return win.innerWidth <= 768; }
    function toast(msg) { if (win.showToast) win.showToast(msg); }

    var S = {
        books: [], order: 1, chapter: 1, verse: 1, only: null, onlyQuery: null,
        data: null, cache: {}, keyword: '',
        font: 17, palette: 'paper', view: 'books', loading: false,
        version: 'cn', cacheV: {}, translationMeta: null
    };

    /* ---------------- 译本与音频配置 ---------------- */
    // 译本：cn=中文和合本（默认），web=英文 WEB（公共领域，来源 eBible.org）
    var TRANSLATIONS = [
        { id: 'cn', name_zh: '和合本', name_en: 'CUV' },
        { id: 'web', name_zh: '英文标准', name_en: 'WEB', publicDomain: true, source: 'eBible.org', note: 'World English Bible · Public Domain' }
    ];
    // 新约戏剧化音频由用户拆成 27 个小包托管在 surge 单级子域 bibleaudio1..27.surge.sh
    // （必须用单级子域：surge 的通配符证书是 *.surge.sh，多级子域会证书不匹配）。
    // surge 不返回 CORS 头，浏览器无法 fetch 跨域 manifest.json；因此「文件名 -> 直链」
    // 的映射随仓库发布在 data/bible/audio-index.json（同源），运行时只读这一份。
    // <audio src> 跨域播放本身无需 CORS，所以音频直链可以正常播放。
    // 27 个子域 bibleaudio1..27.surge.sh 已全部部署并验证可访问（2026-11-08），听读全站启用。
    // 排错/灰度时可用 ?audio=0 临时关闭，或 localStorage 的 bible_audio=0 长期关闭。
    var AUDIO_ENABLED = true;
    // 带版本号：CDN 曾缓存过该路径的 404 响应，加 query 保证拿到真实索引
    var AUDIO_INDEX_URL = 'data/bible/audio-index.json?v=11';
    var audioMap = {};      // 文件名 -> 完整 URL
    var audioReady = false; // 索引是否已加载完毕
    var audioEl = null;     // <audio> 单例

    var booted = false;       // 启动完成后才允许 langChanged 重写地址栏
    var audioOverride = null; // '1' | '0' | null，缓存 URL 参数（save 会重写地址栏）
    function audioEnabled() {
        if (audioOverride === null) {
            try {
                var q = new URLSearchParams(location.search).get('audio');
                if (q === '1' || q === '0') audioOverride = q;
            } catch (e) { /* 忽略不支持 URLSearchParams 的环境 */ }
        }
        if (audioOverride === '1') return true;
        if (audioOverride === '0') return false;
        var saved = Store ? Store.get('bible_audio', null) : null;
        if (saved !== null && saved !== undefined) return String(saved) === '1';
        return AUDIO_ENABLED;
    }

    function pad2(n) { return (n < 10 ? '0' : '') + n; }

    /* ---------------- 数据 ---------------- */
    function fetchJson(url, ms) {
        return new Promise(function (resolve, reject) {
            var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
            var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, ms || 20000);
            var opts = ctrl ? { signal: ctrl.signal } : {};
            fetch(url, opts).then(function (res) {
                if (!res.ok) throw new Error('HTTP ' + res.status);
                return res.json();
            }).then(function (data) {
                clearTimeout(timer); resolve(data);
            }).catch(function (err) {
                clearTimeout(timer); reject(err);
            });
        });
    }

    function bookByOrder(order) {
        for (var i = 0; i < S.books.length; i++) {
            if (S.books[i].order === order) return S.books[i];
        }
        return null;
    }

    function loadBook(order) {
        var meta = bookByOrder(order);
        if (!meta) return Promise.reject(new Error('book ' + order + ' not found'));
        S.cacheV[order] = S.cacheV[order] || {};
        if (S.cacheV[order][S.version]) return Promise.resolve(S.cacheV[order][S.version]);
        var dir = S.version === 'web' ? 'web/' : 'chapters/';
        return fetchJson('data/bible/' + dir + meta.file).then(function (data) {
            if (!data || !Array.isArray(data.chapters)) throw new Error('bad chapter data');
            S.cacheV[order][S.version] = data;
            return data;
        });
    }

    function metaUrl() {
        return S.version === 'web' ? 'data/bible/web-books.json' : 'data/bible/books.json';
    }
    function loadMeta() {
        return fetchJson(metaUrl()).then(function (raw) {
            S.books = (raw && Array.isArray(raw.books)) ? raw.books : (Array.isArray(raw) ? raw : []);
            S.translationMeta = (raw && !Array.isArray(raw)) ? raw : null;
        });
    }

    /* ---------------- 译本与界面语言（二者是同一个状态） ---------------- */
    // 中文界面 = 和合本 CUV；English 界面 = World English Bible WEB。
    // 切换任一侧都同步另一侧，并用 common.js 的 lelele_read_lang 持久化，
    // 这样在站点任何页面切换语言，跳回圣经页仍是同一语言/译本。
    function langOf(v) { return v === 'web' ? 'en' : 'zh'; }
    function versionOf(l) { return l === 'en' ? 'web' : 'cn'; }

    function renderVersionSwitch() {
        Array.prototype.forEach.call(doc.querySelectorAll('#bbVersion [data-v]'), function (b) {
            var v = b.getAttribute('data-v');
            b.classList.toggle('active', v === S.version);
            b.textContent = v === 'cn' ? t('中文', 'Chinese') : t('English', 'English');
        });
    }
    function setVersion(v, skipLangSync) {
        if (v !== 'cn' && v !== 'web') return;
        var changed = v !== S.version;
        S.version = v;
        if (Store) Store.set('bible_version', v);
        if (!skipLangSync && win.setLang && (!win.getLang || win.getLang() !== langOf(v))) {
            win.setLang(langOf(v)); // 会派发 langChanged，由下方监听统一重绘
        }
        renderVersionSwitch();
        if (!changed) { applyLang(); return; }
        // 首屏还没起来时只记下译本，交给 boot 一次性渲染，避免和深链渲染抢
        if (!booted) { applyLang(); return; }
        loadMeta().then(function () {
            // 仅显示模式下切译本：同一组经节换译本重画，不能退回整章
            if (S.onlyQuery && S.onlyQuery.length) return openOnly(S.onlyQuery, 'read');
            return openBook(S.order, S.chapter, S.verse, isMobile() ? 'chapters' : 'read');
        }).catch(showError);
    }

    /* ---------------- 听读（外部托管的 WEB 新约戏剧化音频） ---------------- */
    function ensureAudio() {
        if (audioEl) return;
        audioEl = new Audio();
        audioEl.preload = 'none';
        audioEl.addEventListener('timeupdate', function () {
            var pct = audioEl.duration ? (audioEl.currentTime / audioEl.duration * 100) : 0;
            if (el('bbAudioBar')) el('bbAudioBar').style.width = pct + '%';
            if (el('bbAudioTime')) el('bbAudioTime').textContent = fmtTime(audioEl.currentTime) + ' / ' + fmtTime(audioEl.duration);
        });
        audioEl.addEventListener('ended', function () { setAudioPlaying(false); });
        audioEl.addEventListener('error', function () {
            setAudioPlaying(false);
            if (el('bbAudioTitle')) el('bbAudioTitle').textContent = t('音频加载失败', 'Audio failed to load');
        });
        if (audioEnabled()) loadAudioIndex();
    }
    function fmtTime(s) {
        if (!s || isNaN(s)) return '0:00';
        var m = Math.floor(s / 60), sec = Math.floor(s % 60);
        return m + ':' + (sec < 10 ? '0' : '') + sec;
    }
    function loadAudioIndex() {
        return fetchJson(AUDIO_INDEX_URL).then(function (idx) {
            if (!idx || typeof idx.base !== 'string' || !Array.isArray(idx.files)) {
                throw new Error('bad audio index');
            }
            idx.files.forEach(function (item) {
                if (!item || !item.f || !item.p) return;
                var base = idx.base.replace('{p}', item.p);
                if (base.charAt(base.length - 1) !== '/') base += '/';
                audioMap[item.f] = base + item.f;
            });
            audioReady = true;
            updateAudioUI();
        }).catch(function (err) {
            console.warn('[bible] audio index unavailable:', err && err.message);
        });
    }
    function audioFileFor(order, chapter) {
        if (order < 40) return null; // 仅新约（MAT..REV = 40..66）有音频
        var prefix = 'B' + pad2(order - 39) + '___' + pad2(chapter) + '_';
        for (var k in audioMap) { if (k.indexOf(prefix) === 0) return audioMap[k]; }
        return null;
    }
    function updateAudioUI() {
        var box = el('bbAudio');
        if (!box || !audioEl) return;
        // 音频是英文 WEB 新约戏剧化朗读，只在英文界面显示；中文（和合本）隐藏并停播。
        var meta = bookByOrder(S.order);
        var url = (audioReady && isEn() && audioEnabled()) ? audioFileFor(S.order, S.chapter) : null;
        if (!meta || !url) {
            box.hidden = true;
            if (audioEl && !audioEl.paused) setAudioPlaying(false);
            return;
        }
        box.hidden = false;
        var play = el('bbAudioPlay');
        if (play) play.setAttribute('aria-label', t('播放 / 暂停', 'Play / Pause'));
        el('bbAudioTitle').textContent = bookTitle(meta) + ' · ' + t('第 ' + S.chapter + ' 章', 'Chapter ' + S.chapter);
        // 章节变化时换音源：必须每次调用（goChapter / goVerse / 语言切换都会走到这里）。
        if (audioEl.src !== url) {
            audioEl.src = url;
            if (el('bbAudioBar')) el('bbAudioBar').style.width = '0%';
            if (el('bbAudioTime')) el('bbAudioTime').textContent = '0:00 / 0:00';
            setAudioPlaying(false);
        }
    }
    function setAudioPlaying(p) {
        var btn = el('bbAudioPlay');
        if (btn) btn.textContent = p ? '❙❙' : '▶';
        if (!audioEl) return;
        if (p) audioEl.play().catch(function () { toast(t('音频播放失败', 'Audio failed to play')); });
        else audioEl.pause();
    }
    function toggleAudio() { setAudioPlaying(audioEl && audioEl.paused); }

    function currentChapter() {
        return S.data && S.data.chapters ? S.data.chapters[S.chapter - 1] : null;
    }
    function verseCount() {
        var ch = currentChapter();
        return ch && ch.paragraphs ? ch.paragraphs.length : 0;
    }

    /* ---------------- 视图 ---------------- */
    function setView(v) {
        S.view = v;
        doc.body.classList.remove('bb-view-books', 'bb-view-chapters', 'bb-view-read');
        doc.body.classList.add('bb-view-' + v);
        Array.prototype.forEach.call(doc.querySelectorAll('#bbMobileNav [data-view]'), function (b) {
            b.classList.toggle('active', b.getAttribute('data-view') === v);
        });
    }

    function renderBooks() {
        var box = el('bbBookList');
        if (!box) return;
        if (!S.books.length) {
            box.innerHTML = '<div class="bb-loading">' + esc(t('正在加载目录…', 'Loading books…')) + '</div>';
            return;
        }
        var kw = S.keyword.trim().toLowerCase();
        var html = '';
        ['old', 'new'].forEach(function (group) {
            var list = S.books.filter(function (b) {
                if (b.testament !== group) return false;
                if (!kw) return true;
                return String(bookTitle(b)).toLowerCase().indexOf(kw) !== -1 ||
                    String(b.title_zh || '').toLowerCase().indexOf(kw) !== -1 ||
                    String(b.title_en || '').toLowerCase().indexOf(kw) !== -1 ||
                    String(b.order) === kw;
            });
            if (!list.length) return;
            html += '<div class="bb-group-title">' + esc(group === 'old'
                ? t('旧约 · 39 卷', 'OLD TESTAMENT · 39 BOOKS')
                : t('新约 · 27 卷', 'NEW TESTAMENT · 27 BOOKS')) + '</div>';
            list.forEach(function (b) {
                html += '<button type="button" class="bb-book' + (b.order === S.order ? ' active' : '') +
                    '" data-order="' + b.order + '"><span><span class="bb-book-no">' + b.order +
                    '</span>' + esc(bookTitle(b)) + '</span><span class="bb-book-meta">' +
                    b.chapterCount + ' ' + esc(t('章', 'chapters')) + '</span></button>';
            });
        });
        box.innerHTML = html || '<div class="bb-empty">' + esc(t('没有找到匹配的书卷', 'No matching books')) + '</div>';
        if (el('bbBookCount')) el('bbBookCount').textContent = String(S.books.length);
    }

    function renderChapters() {
        var meta = bookByOrder(S.order);
        var chGrid = el('bbChapGrid');
        var vGrid = el('bbVerseGrid');
        if (!chGrid || !vGrid || !meta) return;
        var html = '';
        for (var i = 1; i <= meta.chapterCount; i++) {
            html += '<button type="button" class="bb-chip' + (i === S.chapter ? ' active' : '') +
                '" data-chapter="' + i + '">' + i + '</button>';
        }
        chGrid.innerHTML = html;
        if (el('bbChapCount')) el('bbChapCount').textContent = meta.chapterCount + ' ' + t('章', 'ch');

        var n = verseCount();
        var vhtml = '';
        for (var j = 1; j <= n; j++) {
            vhtml += '<button type="button" class="bb-chip' + (j === S.verse ? ' active' : '') +
                '" data-verse="' + j + '">' + j + '</button>';
        }
        vGrid.innerHTML = vhtml || '<div class="bb-empty">' + esc(t('选择章节后显示', 'Select a chapter')) + '</div>';
        if (el('bbVerseCount')) el('bbVerseCount').textContent = n + ' ' + t('节', 'v');
    }

    function noteState(v) {
        var fn = Tools().getNoteState;
        return fn ? fn(S.order, S.chapter, v) : {};
    }

    function renderVerses() {
        var box = el('bbVerses');
        var head = el('bbReadHead');
        var foot = el('bbChapFoot');
        var meta = bookByOrder(S.order);
        var ch = currentChapter();
        if (!box || !head || !foot) return;
        if (!meta || !ch) {
            head.innerHTML = '<h1>' + esc(t('选择一卷开始阅读', 'Choose a book to begin')) + '</h1>';
            box.innerHTML = '<div class="bb-empty">' + esc(t('从左侧书卷目录选择', 'Pick a book from the list')) + '</div>';
            foot.innerHTML = '';
            return;
        }
        head.innerHTML = '<h1>' + esc(bookTitle(meta)) + ' · ' + esc(t('第 ' + S.chapter + ' 章', 'Chapter ' + S.chapter)) +
            '</h1><p>' + esc(t('共 ' + verseCount() + ' 节 · 点击节号可标记与分享', verseCount() + ' verses · tap a verse number to mark or share')) + '</p>';

        var html = '';
        ch.paragraphs.forEach(function (text, i) {
            var v = i + 1;
            var st = noteState(v) || {};
            var cls = 'bb-verse' + (st.bookmark ? ' bb-bookmarked' : '') +
                (st.highlight ? ' bb-highlighted' : '') +
                (st.annotation ? ' bb-marked' : '') +
                (v === S.verse ? ' bb-focused' : '');
            html += '<div class="' + cls + '" data-vrow="' + v + '">' +
                '<span class="bb-vnum" data-act="verse-menu" data-vrow="' + v + '" title="' + esc(t('节操作', 'Verse actions')) + '">' + v + '</span>' +
                '<p class="bb-vtext">' + esc(text) + '</p>' +
                (st.annotation ? '<div class="bb-vnote">' + esc(st.annotation) + '</div>' : '') +
                '<div class="bb-vactions">' +
                '<button type="button" class="bb-vaction" data-va="bookmark" data-vrow="' + v + '">' + esc(st.bookmark ? t('取消书签', 'Remove bookmark') : t('书签', 'Bookmark')) + '</button>' +
                '<button type="button" class="bb-vaction" data-va="highlight" data-vrow="' + v + '">' + esc(st.highlight ? t('取消高亮', 'Remove highlight') : t('高亮', 'Highlight')) + '</button>' +
                '<button type="button" class="bb-vaction" data-va="copy" data-vrow="' + v + '">' + esc(t('复制', 'Copy')) + '</button>' +
                '<button type="button" class="bb-vaction" data-va="more" data-vrow="' + v + '">' + esc(t('更多', 'More')) + '</button>' +
                '</div></div>';
        });
        box.innerHTML = html;
        foot.innerHTML =
            '<button type="button" data-act="prev-chapter"' + (S.chapter <= 1 ? ' disabled' : '') + '>← ' + esc(t('上一章', 'Previous chapter')) + '</button>' +
            '<button type="button" data-act="next-chapter"' + (S.chapter >= meta.chapterCount ? ' disabled' : '') + '>' + esc(t('下一章', 'Next chapter')) + ' →</button>';
        updateCrumb();
        updateFoot();
    }

    /* ---------------- 经文传参（BibleGateway 风格） ----------------
       用法：bible.html?passage=创世记1:2-3;出埃及记3:5-7,9&only=1
       · 多处用 ; 分隔，同一处内用 , 列节（3:5-7,9 里的 9 仍属第 3 章）
       · 书卷可写中文全称或简称、英文全称或缩写、或卷序 1-66
       · only=1 只显示所选经节；传了多处经文时自动进入该模式
       · 不带 only 的单独一处：打开整章并滚动到起始节 */
    var BOOK_ALIASES = [
        [1, '创世记|创|genesis|gen'],
        [2, '出埃及记|出|exodus|exod|exo'],
        [3, '利未记|利|leviticus|lev'],
        [4, '民数记|民|numbers|num'],
        [5, '申命记|申|deuteronomy|deut|deu'],
        [6, '约书亚记|书|joshua|josh|jos'],
        [7, '士师记|士|judges|judg|jdg'],
        [8, '路得记|得|ruth|rut'],
        [9, '撒母耳记上|撒上|1samuel|1sam|1sa'],
        [10, '撒母耳记下|撒下|2samuel|2sam|2sa'],
        [11, '列王纪上|王上|1kings|1kgs|1ki'],
        [12, '列王纪下|王下|2kings|2kgs|2ki'],
        [13, '历代志上|代上|1chronicles|1chron|1ch'],
        [14, '历代志下|代下|2chronicles|2chron|2ch'],
        [15, '以斯拉记|拉|ezra|ezr'],
        [16, '尼希米记|尼|nehemiah|neh'],
        [17, '以斯帖记|斯|esther|esth|est'],
        [18, '约伯记|伯|job'],
        [19, '诗篇|诗|psalms|psalm|psa|ps'],
        [20, '箴言|箴|proverbs|prov|pro'],
        [21, '传道书|传|ecclesiastes|eccl|ecc'],
        [22, '雅歌|歌|songofsongs|songofsolomon|songofsol|sng|ss'],
        [23, '以赛亚书|赛|isaiah|isa'],
        [24, '耶利米书|耶|jeremiah|jer'],
        [25, '耶利米哀歌|哀|lamentations|lam'],
        [26, '以西结书|结|ezekiel|ezek|ezk'],
        [27, '但以理书|但|daniel|dan'],
        [28, '何西阿书|何|hosea|hos'],
        [29, '约珥书|珥|joel|joe'],
        [30, '阿摩司书|摩|amos|amo'],
        [31, '俄巴底亚书|俄|obadiah|obad|oba'],
        [32, '约拿书|拿|jonah|jon'],
        [33, '弥迦书|弥|micah|mic'],
        [34, '那鸿书|鸿|nahum|nah'],
        [35, '哈巴谷书|哈|habakkuk|hab'],
        [36, '西番雅书|番|zephaniah|zeph|zep'],
        [37, '哈该书|该|haggai|hag'],
        [38, '撒迦利亚书|亚|zechariah|zech|zec'],
        [39, '玛拉基书|玛|malachi|mal'],
        [40, '马太福音|太|matthew|matt|mat'],
        [41, '马可福音|可|mark|mk|mrk'],
        [42, '路加福音|路|luke|luk'],
        [43, '约翰福音|约|john|jn|jhn'],
        [44, '使徒行传|徒|acts|act'],
        [45, '罗马书|罗|romans|rom'],
        [46, '哥林多前书|林前|1corinthians|1cor'],
        [47, '哥林多后书|林后|2corinthians|2cor'],
        [48, '加拉太书|加|galatians|gal'],
        [49, '以弗所书|弗|ephesians|eph'],
        [50, '腓立比书|腓|philippians|phil|php'],
        [51, '歌罗西书|西|colossians|col'],
        [52, '帖撒罗尼迦前书|帖前|1thessalonians|1thess|1th'],
        [53, '帖撒罗尼迦后书|帖后|2thessalonians|2thess|2th'],
        [54, '提摩太前书|提前|1timothy|1tim|1ti'],
        [55, '提摩太后书|提后|2timothy|2tim|2ti'],
        [56, '提多书|多|titus|tit'],
        [57, '腓利门书|门|philemon|phlm|phm'],
        [58, '希伯来书|来|hebrews|heb'],
        [59, '雅各书|雅|james|jas'],
        [60, '彼得前书|彼前|1peter|1pet|1pe'],
        [61, '彼得后书|彼后|2peter|2pet|2pe'],
        [62, '约翰一书|约一|1john|1jn|1jhn'],
        [63, '约翰二书|约二|2john|2jn|2jhn'],
        [64, '约翰三书|约三|3john|3jn|3jhn'],
        [65, '犹大书|犹|jude|jud'],
        [66, '启示录|启|revelation|rev']
    ];
    var aliasMapCache = null;
    function normBookKey(s) {
        return String(s || '').toLowerCase()
            .replace(/[\s.·．、,，:：\-–—_]/g, '')
            .replace(/^(the)/, '');
    }
    function bookAliasMap() {
        if (aliasMapCache) return aliasMapCache;
        var map = {};
        BOOK_ALIASES.forEach(function (row) {
            String(row[1]).split('|').forEach(function (a) { map[normBookKey(a)] = row[0]; });
        });
        aliasMapCache = map;
        return map;
    }
    function resolveBookOrder(name) {
        var s = String(name || '').trim();
        if (!s) return 0;
        if (/^\d+$/.test(s)) {
            var n = parseInt(s, 10);
            return n >= 1 && n <= 66 ? n : 0;
        }
        var map = bookAliasMap();
        var key = normBookKey(s);
        if (map[key]) return map[key];
        // 容错：去掉末尾的「书／记／福音」再试一次
        var loose = key.replace(/(书|記|记|福音)$/, '');
        if (map[loose]) return map[loose];
        return 0;
    }

    // 把 "创世记1:2-3" / "Gen 1:1-2:3" / "出3:5-7,9" 拆成 {order, c1, a1, c2, a2}
    function parsePassageRef(part) {
        var s = String(part || '').trim();
        if (!s) return null;
        s = s.replace(/[：]/g, ':').replace(/[－–—~～至]/g, '-').replace(/章/g, ':').replace(/[节節]/g, '');
        // 整章范围：Matthew 1-28 / 诗篇 23-24
        var mch = s.match(/^(.+?)\s*(\d+)\s*-\s*(\d+)$/);
        if (mch && resolveBookOrder(mch[1])) {
            var cord = resolveBookOrder(mch[1]);
            var cc1 = parseInt(mch[2], 10), cc2 = parseInt(mch[3], 10);
            var cout = { order: cord, c1: cc1, a1: 1, c2: cc2, a2: null, chapterOnly: true };
            cout.parts = [{ order: cord, c1: cc1, a1: 1, c2: cc2, a2: null, chapterOnly: true }];
            return cout;
        }
        var m = s.match(/^(.+?)\s*(\d+)(?:\s*:\s*(.*))?$/);
        if (!m) return null;
        var order = resolveBookOrder(m[1]);
        if (!order) return null;
        var ch = parseInt(m[2], 10);
        var rest = (m[3] || '').trim();
        var out = { order: order, c1: ch, a1: 1, c2: ch, a2: null };
        out.parts = [{ order: order, c1: ch, a1: 1, c2: ch, a2: null }];
        if (!rest) { out.a2 = null; out.parts[0].a2 = null; return out; }
        var first = rest.split(/[,，]/)[0].trim();
        var r;
        // 整卷章范围：Matthew 1-28 = 第 1 章到第 28 章全章
        if ((r = first.match(/^-(\d+)$/))) {
            out.c2 = parseInt(r[1], 10);
            out.a1 = 1; out.a2 = null; out.chapterOnly = true;
            out.parts[0].c2 = out.c2;
            return out;
        }
        if ((r = first.match(/^(\d+)-(\d+)\s*:\s*(\d+)$/))) {
            out.a1 = parseInt(r[1], 10); out.c2 = parseInt(r[2], 10); out.a2 = parseInt(r[3], 10);
        } else if ((r = first.match(/^(\d+)-(\d+)$/))) {
            out.a1 = parseInt(r[1], 10); out.a2 = parseInt(r[2], 10);
        } else if ((r = first.match(/^(\d+)\s*:\s*(\d+)$/))) {
            out.c2 = parseInt(r[1], 10); out.a2 = parseInt(r[2], 10);
        } else if ((r = first.match(/^(\d+)$/))) {
            out.a1 = parseInt(r[1], 10); out.a2 = parseInt(r[1], 10);
        } else {
            out.a2 = null;
        }
        return out;
    }

    // ?passage= 的值 → 一组「处」，每处含若干节段；逗号后如果只是数字就并入上一处
    function parsePassageQuery(raw) {
        if (!raw) return [];
        var out = [];
        String(raw).split(/[;；|]+/).forEach(function (seg) {
            seg = seg.trim();
            if (!seg) return;
            var cur = null;
            seg.split(/[,，、]+/).forEach(function (piece) {
                piece = piece.trim();
                if (!piece) return;
                var pure = piece.replace(/[－–—~～至]/g, '-');
                if (cur && /^\d+(-\d+)?$/.test(pure)) {
                    var r = pure.match(/^(\d+)(?:-(\d+))?$/);
                    var a = parseInt(r[1], 10);
                    var b = r[2] ? parseInt(r[2], 10) : a;
                    cur.parts.push({ c1: cur.c2, a1: a, c2: cur.c2, a2: b });
                    return;
                }
                var ref = parsePassageRef(piece);
                if (ref) { out.push(ref); cur = ref; cur.parts = [ref]; }
            });
        });
        return out;
    }

    function verseSpanText(p) {
        return (p.a2 !== null && p.a2 !== undefined && p.a2 !== p.a1) ? p.a1 + '-' + p.a2 : String(p.a1);
    }
    function passageLabel(ref) {
        var meta = bookByOrder(ref.order);
        var name = meta ? bookTitle(meta) : String(ref.order);
        var out = [];
        var lastCh = null;
        (ref.parts || [ref]).forEach(function (p) {
            if (p.chapterOnly) {
                out.push(p.c1 + '-' + p.c2 + t(' 章', ' ch'));
                lastCh = p.c2;
            } else if (p.c2 && p.c2 !== p.c1) {
                out.push(p.c1 + ':' + p.a1 + '-' + p.c2 + ':' + (p.a2 === null || p.a2 === undefined ? '' : p.a2));
                lastCh = p.c2;
            } else if (p.c1 === lastCh) {
                out.push(verseSpanText(p));
            } else if (p.a2 === null || p.a2 === undefined) {
                out.push(p.a1 > 1 ? p.c1 + ':' + p.a1 : String(p.c1));
                lastCh = p.c1;
            } else {
                out.push(p.c1 + ':' + verseSpanText(p));
                lastCh = p.c1;
            }
        });
        return name + ' ' + out.join(', ');
    }

    // 把「处」展开成按章的连续节段（跨章范围拆段，重叠节段合并）
    function expandPassage(ref, data) {
        var chs = data.chapters || [];
        var perCh = {};
        (ref.parts || [ref]).forEach(function (p) {
            var c1 = Math.max(1, p.c1);
            var c2 = Math.min(chs.length, p.c2 || p.c1);
            for (var c = c1; c <= c2; c++) {
                var n = (chs[c - 1] && chs[c - 1].paragraphs.length) || 0;
                if (!n) continue;
                var a = (c === p.c1) ? Math.max(1, p.a1) : 1;
                var b = (c === c2 && p.a2 !== null && p.a2 !== undefined) ? Math.min(n, p.a2) : n;
                if (b < a) continue;
                (perCh[c] = perCh[c] || []).push([a, b]);
            }
        });
        var units = [];
        Object.keys(perCh).map(Number).sort(function (x, y) { return x - y; }).forEach(function (c) {
            var iv = perCh[c].sort(function (x, y) { return x[0] - y[0]; });
            var cur = null;
            iv.forEach(function (r) {
                if (!cur) cur = [r[0], r[1]];
                else if (r[0] <= cur[1] + 1) cur[1] = Math.max(cur[1], r[1]);
                else { units.push({ order: ref.order, chapter: c, from: cur[0], to: cur[1] }); cur = [r[0], r[1]]; }
            });
            if (cur) units.push({ order: ref.order, chapter: c, from: cur[0], to: cur[1] });
        });
        return units;
    }

    function verseRowHtml(v, text, extraAttrs) {
        return '<div class="bb-verse' + (extraAttrs ? ' bb-only-row' : '') + '" data-vrow="' + v + '">' +
            '<span class="bb-vnum" data-act="verse-menu" data-vrow="' + v + '" title="' + esc(t('节操作', 'Verse actions')) + '">' + v + '</span>' +
            '<p class="bb-vtext">' + esc(text) + '</p>' + (extraAttrs || '') + '</div>';
    }

    function renderOnly() {
        var box = el('bbVerses'), head = el('bbReadHead'), foot = el('bbChapFoot');
        if (!box || !head || !foot || !S.only) return;
        var total = 0;
        S.only.forEach(function (sec) { total += sec.units.length; });
        head.innerHTML = '<h1>' + esc(t('所选经文', 'Selected passages')) + '</h1><p>' +
            esc(t('只显示链接里指定的经节 · 把鼠标移到某节上可以从那里继续读整章',
                'Showing only the verses in the link · hover a verse to continue into the full chapter')) + '</p>';
        var html = '';
        S.only.forEach(function (sec) {
            var cache = S.cacheV[sec.order] && S.cacheV[sec.order][S.version];
            if (!cache) return;
            html += '<section class="bb-only-sec"><h2 class="bb-only-title">' + esc(sec.label) + '</h2>';
            sec.units.forEach(function (u) {
                var ch = cache.chapters[u.chapter - 1];
                if (!ch) return;
                for (var v = u.from; v <= u.to; v++) {
                    var btn = '<button type="button" class="bb-continue" data-act="continue-read"' +
                        ' data-cro="' + u.order + '" data-crc="' + u.chapter + '" data-crv="' + v + '">' +
                        esc(t('从这里继续读', 'Continue from here')) + ' →</button>';
                    html += verseRowHtml(v, ch.paragraphs[v - 1], btn);
                }
            });
            html += '</section>';
        });
        box.innerHTML = html || '<div class="bb-empty">' + esc(t('没有可显示的经节', 'No verses to show')) + '</div>';
        var first = S.only[0] && S.only[0].units[0];
        foot.innerHTML = first
            ? '<button type="button" data-act="continue-read" data-cro="' + first.order + '" data-crc="' + first.chapter + '" data-crv="' + first.from + '">' + esc(t('读整章', 'Open the full chapter')) + ' →</button>'
            : '';
        updateFoot();
        var node = el('bbCrumb');
        if (node) {
            var names = S.only.map(function (s) { return s.label; }).join(' · ');
            node.innerHTML = '<b>' + esc(t('所选经文', 'Selected')) + '</b> · ' + esc(names);
        }
    }

    function openOnly(list, initialView) {
        var orders = {};
        list.forEach(function (r) { orders[r.order] = true; });
        var jobs = Object.keys(orders).map(function (k) { return loadBook(parseInt(k, 10)); });
        el('bbVerses').innerHTML = '<div class="bb-loading">' + esc(t('正在读取经文…', 'Loading text…')) + '</div>';
        return Promise.all(jobs).then(function () {
            var sections = [];
            list.forEach(function (ref) {
                var data = S.cacheV[ref.order] && S.cacheV[ref.order][S.version];
                if (!data) return;
                var units = expandPassage(ref, data);
                if (!units.length) return;
                sections.push({ order: ref.order, label: passageLabel(ref), units: units });
            });
            if (!sections.length) throw new Error('passage not found');
            S.only = sections;
            S.onlyQuery = list;
            var firstUnit = sections[0].units[0];
            S.order = firstUnit.order;
            S.chapter = firstUnit.chapter;
            S.verse = firstUnit.from;
            S.data = S.cacheV[S.order][S.version];
            if (isMobile()) setView(initialView || 'read');
            renderBooks();
            renderChapters();
            renderOnly();
            el('bbRead').scrollTop = 0;
            updateAudioUI();
            return sections;
        }).catch(function (err) {
            S.only = null;
            showError(err);
        });
    }

    function continueFrom(order, chapter, verse) {
        S.only = null;
        openBook(order, chapter, verse, 'read');
    }

    function updateCrumb() {
        var meta = bookByOrder(S.order);
        var node = el('bbCrumb');
        if (!node) return;
        if (!meta) { node.textContent = t('圣经 · 66 卷', 'Holy Bible · 66 books'); return; }
        node.innerHTML = '<b>' + esc(bookTitle(meta)) + '</b> · ' + esc(t('第 ' + S.chapter + ' 章', 'Ch. ' + S.chapter)) +
            ' · ' + esc(t('第 ' + S.verse + ' 节', 'v. ' + S.verse));
    }

    function updateFoot() {
        var meta = bookByOrder(S.order);
        var node = el('bbFootPos');
        if (node && meta) {
            node.textContent = bookTitle(meta) + ' ' + S.chapter + ':' + S.verse + ' · ' +
                t('共 ' + meta.chapterCount + ' 章', meta.chapterCount + ' chapters');
        }
        if (el('bbFontVal')) el('bbFontVal').textContent = String(S.font);
    }

    /* ---------------- 状态与持久化 ---------------- */
    function save() {
        if (Store) Store.set('bible_progress', { order: S.order, chapter: S.chapter, verse: S.verse });
        try {
            var q = '?book=' + S.order + '&chapter=' + S.chapter + '&verse=' + S.verse +
                '&v=' + S.version + '&lang=' + (isEn() ? 'en' : 'zh');
            if (audioOverride) q += '&audio=' + audioOverride;
            history.replaceState(null, '', location.pathname + q);
        } catch (e) { /* file:// 或隐私模式忽略 */ }
    }

    function restore() {
        var p = new URLSearchParams(location.search);
        var vParam = p.get('v'), lParam = p.get('lang');
        // 译本 == 界面语言，唯一真相是全站语言（common.js 已合并 ?lang= 与 localStorage）。
        // 优先级：显式深链 v > 显式深链 lang > 当前全站语言；不再读旧的 bible_version，
        // 否则「在别的页面切了语言、跳回圣经页」会被旧译本记忆盖掉。
        var sv;
        if (vParam === 'cn' || vParam === 'web') sv = vParam;
        else if (lParam === 'en' || lParam === 'zh') sv = versionOf(lParam);
        else sv = versionOf(win.getLang ? win.getLang() : 'zh');
        S.version = sv;
        // 译本即界面语言：无论从哪种入口进来，二者始终对齐并写入 localStorage
        var want = langOf(sv);
        if (win.setLang && (!win.getLang || win.getLang() !== want)) win.setLang(want);
        var saved = Store ? Store.get('bible_progress', {}) : {};
        var order = parseInt(p.get('book'), 10) || (saved && saved.order) || 1;
        S.order = Math.max(1, Math.min(66, order));
        S.chapter = Math.max(1, parseInt(p.get('chapter'), 10) || (saved && saved.chapter) || 1);
        S.verse = Math.max(1, parseInt(p.get('verse'), 10) || (saved && saved.verse) || 1);
        S.font = Math.max(14, Math.min(26, parseInt(Store ? Store.get('bible_font_size', 17) : 17, 10) || 17));
        S.palette = (Store && Store.get('bible_palette', 'paper')) || 'paper';
    }

    function applyFont() {
        doc.documentElement.style.setProperty('--bb-font', S.font + 'px');
        updateFoot();
    }
    function applyPalette() {
        doc.documentElement.setAttribute('data-bb-palette', S.palette);
    }
    function applySkin() {
        var raw = Store ? Store.get('bible_skin', null) : null;
        var cur = typeof raw === 'string' ? (raw || '') : (raw && raw.current ? raw.current : '');
        if (cur) {
            doc.body.classList.add('bb-custom-bg');
            doc.body.style.backgroundImage = 'url("' + cur + '")';
        } else {
            doc.body.classList.remove('bb-custom-bg');
            doc.body.style.backgroundImage = '';
        }
    }
    function setPalette(p) {
        S.palette = p;
        applyPalette();
        if (Store) Store.set('bible_palette', p);
    }

    function applyLang() {
        Array.prototype.forEach.call(doc.querySelectorAll('[data-zh]'), function (node) {
            node.textContent = t(node.getAttribute('data-zh'), node.getAttribute('data-en') || node.getAttribute('data-zh'));
        });
        Array.prototype.forEach.call(doc.querySelectorAll('[data-ph-zh]'), function (node) {
            node.setAttribute('placeholder', t(node.getAttribute('data-ph-zh'), node.getAttribute('data-ph-en') || node.getAttribute('data-ph-zh')));
        });
        Array.prototype.forEach.call(doc.querySelectorAll('[data-t-zh]'), function (node) {
            var tip = t(node.getAttribute('data-t-zh'), node.getAttribute('data-t-en') || node.getAttribute('data-t-zh'));
            if (node.hasAttribute('title')) node.setAttribute('title', tip);
            if (node.hasAttribute('aria-label')) node.setAttribute('aria-label', tip);
        });
        if (el('bbLangBtn')) {
            el('bbLangBtn').textContent = t('EN', '中');
            el('bbLangBtn').title = t('切换 English', 'Switch to Chinese');
        }
        doc.title = t('圣经 · 了了了读', 'Holy Bible · lelele Read');
        renderVersionSwitch();
        renderBooks(); renderChapters(); renderVerses();
        updateAudioUI();
    }

    /* ---------------- 打开与跳转 ---------------- */
    function showError(err) {
        var box = el('bbVerses');
        if (!box) return;
        console.warn('[bible] load failed:', err && err.message);
        box.innerHTML = '<div class="bb-empty">' + esc(t('经文加载失败', 'Failed to load the text')) + '<br>' +
            '<button type="button" class="bb-ghost" data-act="retry" style="margin-top:10px">' + esc(t('重试', 'Retry')) + '</button>' +
            ' · <a href="reader.html?book=bible">' + esc(t('回通用阅读器', 'Open universal reader')) + '</a></div>';
    }

    function scrollToVerse(v, smooth) {
        var row = el('bbVerses') && el('bbVerses').querySelector('[data-vrow="' + v + '"]');
        var read = el('bbRead');
        if (!row || !read) return;
        var top = row.offsetTop - read.offsetTop - 20;
        if (read.scrollTo) read.scrollTo({ top: Math.max(0, top), behavior: smooth ? 'smooth' : 'auto' });
        else read.scrollTop = Math.max(0, top);
    }

    function openBook(order, chapter, verse, initialView) {
        var meta = bookByOrder(order);
        if (!meta) return Promise.resolve();
        S.only = null;
        S.onlyQuery = null;
        S.order = order;
        S.chapter = Math.max(1, Math.min(chapter || 1, meta.chapterCount));
        S.verse = Math.max(1, verse || 1);
        if (isMobile()) setView(initialView || 'chapters');
        renderBooks();
        el('bbVerses').innerHTML = '<div class="bb-loading">' + esc(t('正在读取经文…', 'Loading text…')) + '</div>';
        return loadBook(order).then(function (data) {
            S.data = data;
            var ch = data.chapters[S.chapter - 1] || data.chapters[0];
            if (!ch) throw new Error('chapter not found');
            S.chapter = data.chapters.indexOf(ch) + 1;
            S.verse = Math.max(1, Math.min(S.verse, ch.paragraphs.length));
            renderChapters(); renderVerses();
            el('bbRead').scrollTop = 0;
            // 带节号深链进来时，滚到对应经节（等一帧让布局完成）
            if (S.verse > 1) {
                var target = S.verse;
                (win.requestAnimationFrame || function (fn) { setTimeout(fn, 16); })(function () {
                    scrollToVerse(target, false);
                });
            }
            save();
            updateAudioUI();
            return data;
        }).catch(showError);
    }

    function goChapter(n) {
        var meta = bookByOrder(S.order);
        if (!meta || n < 1 || n > meta.chapterCount) return;
        S.only = null;
        S.chapter = n; S.verse = 1;
        renderChapters(); renderVerses();
        el('bbRead').scrollTop = 0;
        save();
        updateAudioUI();
    }

    function goVerse(v) {
        var n = verseCount();
        if (!n) return;
        S.verse = Math.max(1, Math.min(v, n));
        renderChapters(); renderVerses();
        if (isMobile()) setView('read');
        scrollToVerse(S.verse, true);
        save();
    }

    /* ---------------- 交互 ---------------- */
    function bind() {
        doc.addEventListener('click', function (e) {
            var target = e.target;
            if (!target || !target.closest) return;
            var node;

            node = target.closest('[data-va]');
            if (node) {
                var v = parseInt(node.getAttribute('data-vrow'), 10);
                var kind = node.getAttribute('data-va');
                var T = Tools();
                if (kind === 'bookmark' && T.toggleBookmark) T.toggleBookmark(S.order, S.chapter, v);
                else if (kind === 'highlight' && T.toggleHighlight) T.toggleHighlight(S.order, S.chapter, v);
                else if (kind === 'copy' && T.copyVerse) T.copyVerse(S.order, S.chapter, v);
                else if (kind === 'more' && T.openVerseActions) T.openVerseActions(S.order, S.chapter, v);
                else if (T.openVerseActions) T.openVerseActions(S.order, S.chapter, v);
                return;
            }

            node = target.closest('[data-order]');
            if (node) { openBook(parseInt(node.getAttribute('data-order'), 10), 1, 1); return; }

            node = target.closest('[data-chapter]');
            if (node) { goChapter(parseInt(node.getAttribute('data-chapter'), 10)); if (isMobile()) setView('read'); return; }

            node = target.closest('[data-verse]');
            if (node) { goVerse(parseInt(node.getAttribute('data-verse'), 10)); return; }

            node = target.closest('[data-view]');
            if (node) { setView(node.getAttribute('data-view')); return; }

            node = target.closest('[data-v]');
            if (node) { setVersion(node.getAttribute('data-v')); return; }

            node = target.closest('[data-palette]');
            if (node) {
                S.palette = node.getAttribute('data-palette');
                applyPalette();
                if (Store) Store.set('bible_palette', S.palette);
                return;
            }

            node = target.closest('[data-act]');
            if (!node) return;
            var act = node.getAttribute('data-act');
            var T2 = Tools();
            var map = {
                search: function () { if (T2.openSearch) T2.openSearch(); },
                copy: function () { if (T2.openCopy) T2.openCopy(); },
                export: function () { if (T2.openExport) T2.openExport(); },
                notes: function () { if (T2.openNotes) T2.openNotes(); },
                skin: function () { if (T2.openSkin) T2.openSkin(); },
                changelog: function () { if (T2.openChangelog) T2.openChangelog(); },
                'verse-menu': function () { if (T2.openVerseActions) T2.openVerseActions(S.order, S.chapter, parseInt(node.getAttribute('data-vrow'), 10)); },
                'font-plus': function () { S.font = Math.min(26, S.font + 1); applyFont(); if (Store) Store.set('bible_font_size', S.font); },
                'font-minus': function () { S.font = Math.max(14, S.font - 1); applyFont(); if (Store) Store.set('bible_font_size', S.font); },
                'go-top': function () { el('bbRead').scrollTop = 0; },
                theme: function () { if (win.toggleTheme) win.toggleTheme(); },
                retry: function () { openBook(S.order, S.chapter, S.verse); },
                'prev-chapter': function () { goChapter(S.chapter - 1); },
                'next-chapter': function () { goChapter(S.chapter + 1); },
                'audio-toggle': function () { toggleAudio(); },
                'about': function () { if (Tools().openAbout) Tools().openAbout(); },
                'continue-read': function () {
                    continueFrom(parseInt(node.getAttribute('data-cro'), 10),
                        parseInt(node.getAttribute('data-crc'), 10),
                        parseInt(node.getAttribute('data-crv'), 10));
                }
            };
            if (map[act]) map[act]();
        });

        var search = el('bbBookSearch');
        if (search) {
            var timer = null;
            search.addEventListener('input', function () {
                clearTimeout(timer);
                timer = setTimeout(function () { S.keyword = search.value; renderBooks(); }, 200);
            });
        }
        if (el('bbLangBtn')) {
            el('bbLangBtn').onclick = function () {
                if (win.setLang) win.setLang(win.getLang && win.getLang() === 'zh' ? 'en' : 'zh');
            };
        }
        win.addEventListener('langChanged', function () {
            // 全站任意位置（含其它页面）切换语言都会走到这里；译本跟随语言。
            var want = versionOf(win.getLang ? win.getLang() : 'zh');
            if (want !== S.version) setVersion(want, true);
            applyLang();
            if (Tools().refreshAbout) Tools().refreshAbout();
            if (booted) save();
        });
        win.addEventListener('themeChanged', function () { applySkin(); });
        var read = el('bbRead');
        if (read) {
            read.addEventListener('scroll', function () {
                var h = read.scrollHeight - read.clientHeight;
                var pct = h > 0 ? (read.scrollTop / h) * 100 : 0;
                if (el('bbProgress')) el('bbProgress').style.width = Math.max(0, Math.min(100, pct)) + '%';
            }, { passive: true });
        }
    }

    function registerCommands() {
        if (!L || !L.UI || !L.UI.registerCommand) return;
        [
            { id: 'bible-verse-search', zh: '搜索圣经经文', en: 'Search Bible verses', icon: '⌕', section: t('圣经', 'Bible'), keywords: 'bible verse search 经文 搜索', run: function () { if (Tools().openSearch) Tools().openSearch(); } },
            { id: 'bible-notes', zh: '圣经笔记', en: 'Bible notes', icon: '✎', section: t('圣经', 'Bible'), keywords: 'bible notes 笔记', run: function () { if (Tools().openNotes) Tools().openNotes(); } },
            { id: 'bible-next', zh: '下一章', en: 'Next chapter', icon: '→', section: t('圣经', 'Bible'), keywords: 'bible next chapter 下一章', run: function () { goChapter(S.chapter + 1); } },
            { id: 'bible-prev', zh: '上一章', en: 'Previous chapter', icon: '←', section: t('圣经', 'Bible'), keywords: 'bible previous chapter 上一章', run: function () { goChapter(S.chapter - 1); } }
        ].forEach(L.UI.registerCommand);
    }

    /* ---------------- 对外接口 ---------------- */
    win.LeleleBible = {
        open: openBook,
        goChapter: goChapter,
        goVerse: goVerse,
        getBooks: function () { return S.books.slice(); },
        getBook: bookByOrder,
        getBookData: loadBook,
        getPosition: function () { return { order: S.order, chapter: S.chapter, verse: S.verse }; },
        getChapter: currentChapter,
        getBooksMeta: function () { return S; },
        refreshNotes: function () { renderVerses(); },
        setView: setView,
        applySkin: applySkin,
        setPalette: setPalette,
        t: t,
        esc: esc,
        bookTitle: bookTitle,
        Store: Store,
        toast: function (msg) { if (win.showToast) win.showToast(msg); },
        save: save,
        setVersion: setVersion,
        getVersion: function () { return S.version; }
    };

    /* ---------------- 启动 ---------------- */
    doc.addEventListener('DOMContentLoaded', function () {
        bind();
        restore();
        applyFont();
        applyPalette();
        applySkin();
        applyLang();

        renderVersionSwitch();
        ensureAudio();

        // 手机首屏：普通进入先看到 66 卷书库；带深链时直接落在阅读视图
        var bootParams = new URLSearchParams(location.search);
        var passageList = parsePassageQuery(bootParams.get('passage') || bootParams.get('passages'));
        var hadDeepLink = bootParams.has('book') || passageList.length > 0;
        // only 参数：1/true/yes/on 或只写 &only 都算开；0/false/no/off 算关
        var onlyRaw = bootParams.get('only');
        var onlyWanted = onlyRaw === null ? false : !/^(0|false|no|off)$/i.test(onlyRaw);
        loadMeta().then(function () {
            if (!S.books.length) throw new Error('empty book list');
            renderBooks();
            // 传了多处经文 → 自动只显示所选经节；单处要 only=1 才只显示
            if (passageList.length > 1 || (passageList.length === 1 && onlyWanted)) {
                return openOnly(passageList, 'read');
            }
            if (passageList.length === 1) {
                var one = passageList[0];
                return openBook(one.order, one.c1, Math.max(1, one.a1), hadDeepLink ? 'read' : 'books');
            }
            return openBook(S.order, S.chapter, S.verse, hadDeepLink ? 'read' : 'books');
        }).then(function () {
            booted = true;
        }).catch(function (err) {
            console.warn('[bible] catalog failed:', err && err.message);
            el('bbBookList').innerHTML = '<div class="bb-empty">' +
                esc(t('书卷目录加载失败', 'Failed to load the book list')) +
                '<br><button type="button" class="bb-ghost" data-act="retry" style="margin-top:10px">' + esc(t('重试', 'Retry')) + '</button>' +
                ' · <a href="reader.html?book=bible">' + esc(t('回通用阅读器', 'Open universal reader')) + '</a></div>';
        });
        registerCommands();
        if (new URLSearchParams(location.search).get('act') === 'search') {
            setTimeout(function () { if (Tools().openSearch) Tools().openSearch(); }, 350);
        }
    });
})();
