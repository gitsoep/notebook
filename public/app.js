(() => {
  const $ = (id) => document.getElementById(id);
  const els = {
    status: $('status'), today: $('today'), users: $('users'), count: $('count'),
    me: $('me'), meName: $('me-name'), meRole: $('me-role'), meAvatar: $('me-avatar'),
    openPassword: $('open-password'), logout: $('logout'), notifyToggle: $('notify-toggle'), presenceToggle: $('presence-toggle'), linkPreviewToggle: $('link-preview-toggle'), openAdmin: $('open-admin'),
    page: $('page'), notes: $('notes'), empty: $('empty'),
    composer: $('composer'), text: $('text'), send: $('send'), counter: $('counter'), typing: $('typing'),
    attach: $('attach'), file: $('file'), upload: $('upload'), uploadName: $('upload-name'),
    uploadBar: $('upload-bar'), uploadPct: $('upload-pct'), uploadCancel: $('upload-cancel'),
    login: $('login'), loginForm: $('login-form'), loginUsername: $('login-username'),
    loginPassword: $('login-password'), loginError: $('login-error'), loginNotice: $('login-notice'),
    loginSubmit: $('login-submit'),
    pwDialog: $('pw-dialog'), pwForm: $('pw-form'), pwSub: $('pw-sub'), pwUsername: $('pw-username'),
    pwCurrent: $('pw-current'), pwCurrentLabel: $('pw-current-label'), pwNew: $('pw-new'), pwConfirm: $('pw-confirm'),
    pwError: $('pw-error'), pwCancel: $('pw-cancel'), pwSubmit: $('pw-submit'),
    adminDialog: $('admin-dialog'), adminClose: $('admin-close'), adminError: $('admin-error'),
    createForm: $('create-form'), newUsername: $('new-username'), newPassword: $('new-password'),
    newRole: $('new-role'), createSubmit: $('create-submit'), userList: $('user-list'), userCount: $('user-count'),
    credential: $('credential'), credentialLabel: $('credential-label'), credentialValue: $('credential-value'),
    credentialCopy: $('credential-copy'),
    toast: $('toast'),
  };

  const INKS = ['#ff8a65', '#6aa8ff', '#4fd18b', '#ffc24b', '#b79bff', '#ff7ab8', '#3fd0d4', '#e6b07e', '#8f9cff', '#f5a25d'];
  const MAX = 100000;
  const MAX_FILE = 50 * 1024 * 1024;
  const INLINE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']);
  const CLOSE_REASONS = {
    'signed-out': 'You signed out.',
    'session-revoked': 'Your session ended. Please sign in again.',
    'password-changed': 'Your password was changed in another session. Please sign in again.',
    'password-reset': 'An admin reset your password. Sign in with the temporary password you were given.',
    'account-disabled': 'Your account has been disabled by an admin.',
    'account-removed': 'Your account has been removed by an admin.',
  };

  let me = null;
  let ws = null;
  let retry = 0;
  let retryTimer = null;
  let live = false;
  let lastNote = null;
  let allNotes = [];
  const PRESENCE_KEY = 'cn_presence';
  let showPresence = localStorage.getItem(PRESENCE_KEY) !== '0';
  const LINK_PREVIEW_KEY = 'cn_link_previews';
  let showLinkPreviews = false;
  let linkPreviewUserId = null;
  let lastTypingSent = 0;
  let knownUsers = new Set();
  let pwForced = false;
  const typers = new Map();

  els.today.textContent = new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });

  // ---------- Helpers ----------

  function inkFor(name) {
    let h = 0;
    for (const ch of name) h = (h * 31 + ch.codePointAt(0)) >>> 0;
    return INKS[h % INKS.length];
  }

  function initials(name) {
    const parts = name.trim().split(/[\s._-]+/).filter(Boolean);
    const chars = parts.length > 1 ? [parts[0], parts[parts.length - 1]].map((p) => [...p][0]) : [...(parts[0] || '?')].slice(0, 2);
    return chars.join('').toUpperCase();
  }

  function setStatus(state, label) {
    els.status.className = 'status ' + (state ? 'is-' + state : '');
    els.status.querySelector('b').textContent = label;
  }

  let toastTimer;
  function toast(msg) {
    els.toast.textContent = msg;
    els.toast.classList.add('is-on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.remove('is-on'), 3200);
  }

  function showError(el, msg) {
    el.textContent = msg || '';
  }

  function setBusy(button, busy) {
    button.disabled = busy;
    button.classList.toggle('is-busy', busy);
  }

  async function api(method, url, body) {
    const opts = { method, headers: {}, credentials: 'same-origin' };
    if (method !== 'GET') {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body || {});
    }
    let res;
    try {
      res = await fetch(url, opts);
    } catch {
      throw Object.assign(new Error('Can’t reach the server. Check your connection.'), { status: 0 });
    }
    let data = {};
    try { data = await res.json(); } catch { /* empty body */ }
    if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status}).`), { status: res.status });
    return data;
  }

  const fmtTime = (ts) => new Date(ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const fmtDate = (ts) => new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  const dayKey = (ts) => new Date(ts).toDateString();

  function fmtDay(ts) {
    const d = new Date(ts);
    const today = new Date();
    const yest = new Date();
    yest.setDate(today.getDate() - 1);
    if (d.toDateString() === today.toDateString()) return 'Today';
    if (d.toDateString() === yest.toDateString()) return 'Yesterday';
    return d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
  }

  function fmtAgo(ts) {
    const s = Math.round((Date.now() - ts) / 1000);
    const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
    if (s < 60) return 'just now';
    if (s < 3600) return rtf.format(-Math.round(s / 60), 'minute');
    if (s < 86400) return rtf.format(-Math.round(s / 3600), 'hour');
    if (s < 86400 * 30) return rtf.format(-Math.round(s / 86400), 'day');
    return fmtDate(ts);
  }

  function fmtSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    const units = ['KB', 'MB', 'GB'];
    let n = bytes / 1024;
    let i = 0;
    while (n >= 1024 && i < units.length - 1) {
      n /= 1024;
      i++;
    }
    return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
  }

  // ---------- Notes ----------

  function setComposerEnabled(on) {
    els.text.disabled = !on;
    els.attach.disabled = !on;
    updateSendState();
  }

  function updateSendState() {
    const len = els.text.value.length;
    els.counter.textContent = `${len} / ${MAX}`;
    els.counter.classList.toggle('is-near', len > MAX * 0.9);
    els.send.disabled = els.text.disabled || !els.text.value.trim();
  }

  function autosize() {
    els.text.style.height = 'auto';
    els.text.style.height = Math.min(els.text.scrollHeight, 180) + 'px';
  }

  function toSafeExternalUrl(raw) {
    try {
      const u = new URL(raw);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      if (u.username || u.password) return null;
      return u.href;
    } catch {
      return null;
    }
  }

  function appendLinkified(parent, text) {
    const re = /\bhttps?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]]/g;
    let last = 0;
    for (const m of text.matchAll(re)) {
      if (m.index > last) parent.append(text.slice(last, m.index));
      const safeHref = toSafeExternalUrl(m[0]);
      if (safeHref) {
        const a = document.createElement('a');
        a.href = safeHref;
        a.textContent = m[0];
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        parent.append(a);
      } else {
        parent.append(m[0]);
      }
      last = m.index + m[0].length;
    }
    if (last < text.length) parent.append(text.slice(last));
  }

  const previewCache = new Map();
  const previewObserver = 'IntersectionObserver' in window
    ? new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        previewObserver.unobserve(entry.target);
        loadLinkPreview(entry.target);
      }
    }, { root: els.page, rootMargin: '240px' })
    : null;

  function loadLinkPreview(card) {
    const url = card.dataset.url;
    let request = previewCache.get(url);
    if (!request) {
      request = api('GET', `/api/link-preview?url=${encodeURIComponent(url)}`);
      previewCache.set(url, request);
      if (previewCache.size > 500) previewCache.delete(previewCache.keys().next().value);
    }

    const title = card.querySelector('.link-preview__title');
    const description = card.querySelector('.link-preview__description');
    request.then((metadata) => {
      title.textContent = metadata.title;
      description.textContent = metadata.description;
      description.hidden = !metadata.description;
      card.querySelector('.link-preview__site').textContent = metadata.site;
      card.classList.remove('is-loading');
    }).catch(() => {
      title.textContent = 'Preview unavailable';
      description.textContent = '';
      description.hidden = true;
      card.classList.remove('is-loading');
      card.classList.add('is-unavailable');
    });
  }

  function appendLinkPreviews(parent, text) {
    if (!me || me.role !== 'admin' || !showLinkPreviews) return;
    const re = /\bhttps?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]]/g;
    const seen = new Set();
    let count = 0;
    for (const match of text.matchAll(re)) {
      const url = toSafeExternalUrl(match[0]);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      if (count++ >= 2) break;

      const card = document.createElement('a');
      card.className = 'link-preview is-loading';
      card.href = url;
      card.target = '_blank';
      card.rel = 'noopener noreferrer';
      card.dataset.url = url;
      card.setAttribute('aria-label', `Open link preview for ${new URL(url).hostname}`);

      const site = document.createElement('span');
      site.className = 'link-preview__site';
      site.textContent = new URL(url).hostname;
      const title = document.createElement('strong');
      title.className = 'link-preview__title';
      title.textContent = 'Loading link preview…';
      const description = document.createElement('span');
      description.className = 'link-preview__description';
      description.hidden = true;
      card.append(site, title, description);
      parent.append(card);
      if (previewObserver) previewObserver.observe(card);
      else loadLinkPreview(card);
    }
  }

  const isMine = (note) => !!me && (note.authorId ? note.authorId === me.id : note.author === me.username);
  const isPresence = (note) => !!note.system && /(?:opened|closed) the notebook$/.test(note.text);
  const isVisible = (note) => showPresence || !isPresence(note);

  function renderAllNotes() {
    if (previewObserver) {
      els.notes.querySelectorAll('.link-preview').forEach((card) => previewObserver.unobserve(card));
    }
    els.notes.replaceChildren();
    lastNote = null;
    const visible = allNotes.filter(isVisible);
    els.empty.hidden = visible.length > 0;
    visible.forEach((n) => renderNote(n, false));
  }

  function renderNote(note, animate = true) {
    if (!lastNote || dayKey(lastNote.ts) !== dayKey(note.ts)) {
      const day = document.createElement('li');
      day.className = 'day';
      day.textContent = fmtDay(note.ts);
      els.notes.append(day);
      lastNote = null;
    }

    const li = document.createElement('li');
    if (!animate) li.style.animation = 'none';

    if (note.system) {
      li.className = 'note note--system';
      li.textContent = `${note.text} · ${fmtTime(note.ts)}`;
    } else {
      const cont = lastNote && !lastNote.system && lastNote.author === note.author && note.ts - lastNote.ts < 3 * 60 * 1000;
      li.className = 'note' + (isMine(note) ? ' is-mine' : '') + (cont ? ' is-cont' : '');
      li.style.setProperty('--c', inkFor(note.author));

      const avatar = document.createElement('span');
      avatar.className = 'note__avatar';
      avatar.setAttribute('aria-hidden', 'true');
      avatar.textContent = initials(note.author);

      const content = document.createElement('div');
      content.className = 'note__content';

      if (me && me.role === 'admin') {
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'note__delete';
        remove.dataset.deleteNote = note.id;
        remove.setAttribute('aria-label', `Delete message from ${note.author}`);
        remove.title = 'Delete message';
        remove.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M10 11v6M14 11v6M6.5 7l.8 13h9.4l.8-13M9 7V4h6v3" /></svg>';
        remove.addEventListener('click', () => {
          if (!confirm('Delete this message? This can’t be undone.')) return;
          if (!ws || ws.readyState !== WebSocket.OPEN) {
            toast('You’re disconnected. Try again when the connection is back.');
            return;
          }
          remove.disabled = true;
          ws.send(JSON.stringify({ type: 'delete-note', id: note.id }));
        });
        li.append(remove);
      }

      const head = document.createElement('div');
      head.className = 'note__head';
      const author = document.createElement('span');
      author.className = 'note__author';
      author.textContent = note.author;
      const time = document.createElement('time');
      time.className = 'note__time';
      time.dateTime = new Date(note.ts).toISOString();
      time.textContent = fmtTime(note.ts);
      head.append(author, time);

      const body = note.file ? fileBody(note.file) : document.createElement('p');
      body.className = 'note__body' + (note.file ? ' note__body--file' : '');
      if (!note.file) appendLinkified(body, note.text);
      body.title = new Date(note.ts).toLocaleString();

      content.append(head, body);
      if (!note.file) appendLinkPreviews(content, note.text);
      li.append(avatar, content);
    }

    els.notes.append(li);
    lastNote = note;
    els.empty.hidden = true;
  }

  function fileBody(file) {
    const url = `/api/files/${encodeURIComponent(file.id)}`;
    const body = document.createElement('div');

    if (INLINE_TYPES.has(file.type)) {
      const preview = document.createElement('a');
      preview.className = 'file__preview';
      preview.href = url;
      preview.target = '_blank';
      preview.rel = 'noopener';
      const img = document.createElement('img');
      img.src = url;
      img.alt = file.name;
      img.loading = 'lazy';
      preview.append(img);
      body.append(preview);
    }

    const link = document.createElement('a');
    link.className = 'file';
    link.href = `${url}?download=1`;
    link.download = file.name;
    const icon = document.createElement('span');
    icon.className = 'file__icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = '<svg viewBox="0 0 24 24"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5M12 11v6M9.5 14.5 12 17l2.5-2.5" /></svg>';
    const info = document.createElement('span');
    info.className = 'file__info';
    const name = document.createElement('span');
    name.className = 'file__name';
    name.textContent = file.name;
    const size = document.createElement('span');
    size.className = 'file__size';
    size.textContent = fmtSize(file.size);
    info.append(name, size);
    link.append(icon, info);
    body.append(link);
    return body;
  }

  function nearBottom() {
    const p = els.page;
    return p.scrollHeight - p.scrollTop - p.clientHeight < 120;
  }

  // Stay pinned to the newest note while content above it grows (e.g. image previews loading).
  let pinned = true;
  let autoScrolling = false;
  let lastScrollHeight = 0;

  function scrollToBottom(smooth) {
    pinned = true;
    autoScrolling = smooth;
    els.page.scrollTo({ top: els.page.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  }

  els.page.addEventListener('scroll', () => {
    // Scrolls caused by content resizing (scroll anchoring) shouldn't unpin.
    const height = els.page.scrollHeight;
    if (!autoScrolling && height === lastScrollHeight) pinned = nearBottom();
    lastScrollHeight = height;
  }, { passive: true });
  els.page.addEventListener('scrollend', () => {
    if (!autoScrolling) return;
    autoScrolling = false;
    if (pinned) els.page.scrollTop = els.page.scrollHeight;
  });
  for (const type of ['wheel', 'touchstart', 'keydown', 'mousedown']) {
    els.page.addEventListener(type, () => { autoScrolling = false; }, { passive: true });
  }
  new ResizeObserver(() => {
    if (pinned) els.page.scrollTop = els.page.scrollHeight;
  }).observe(els.notes);

  function renderUsers(users) {
    els.users.replaceChildren(...users.map((u) => {
      const li = document.createElement('li');
      li.textContent = u;
      li.style.setProperty('--c', inkFor(u));
      if (me && u === me.username) li.classList.add('is-me');
      if (knownUsers.has(u)) li.style.animation = 'none';
      return li;
    }));
    knownUsers = new Set(users);
    els.count.textContent = users.length;
  }

  function renderTyping() {
    const now = Date.now();
    for (const [n, t] of typers) if (now - t > 3500) typers.delete(n);
    const names = [...typers.keys()];
    els.typing.textContent =
      names.length === 0 ? '' :
      names.length === 1 ? `${names[0]} is writing…` :
      names.length === 2 ? `${names[0]} and ${names[1]} are writing…` :
      'Several people are writing…';
  }
  setInterval(renderTyping, 1000);

  function clearChat() {
    els.notes.replaceChildren();
    els.users.replaceChildren();
    els.count.textContent = '0';
    knownUsers = new Set();
    typers.clear();
    renderTyping();
    lastNote = null;
    allNotes = [];
    els.empty.hidden = false;
  }

  // ---------- Connection ----------

  function connect() {
    clearTimeout(retryTimer);
    live = true;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const sock = new WebSocket(`${proto}://${location.host}/ws`);
    ws = sock;
    setStatus('', 'connecting');

    sock.addEventListener('open', () => {
      retry = 0;
      setStatus('live', 'live');
    });

    sock.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }

      switch (msg.type) {
        case 'welcome':
          setMe(msg.user);
          allNotes = msg.notes.slice();
          renderAllNotes();
          renderUsers(msg.users);
          setComposerEnabled(true);
          if (!document.querySelector('dialog[open]')) els.text.focus();
          requestAnimationFrame(() => scrollToBottom(false));
          break;
        case 'note': {
          allNotes.push(msg.note);
          if (allNotes.length > 500) allNotes = allNotes.slice(-500);
          if (msg.note.author) typers.delete(msg.note.author);
          renderTyping();
          if (!isVisible(msg.note)) break;
          const stick = nearBottom() || isMine(msg.note);
          renderNote(msg.note);
          if (stick) scrollToBottom(true);
          notifyNote(msg.note);
          break;
        }
        case 'note-deleted':
          allNotes = allNotes.filter((note) => note.id !== msg.id);
          renderAllNotes();
          break;
        case 'note-delete-error': {
          const button = [...els.notes.querySelectorAll('.note__delete')]
            .find((item) => item.dataset.deleteNote === msg.id);
          if (button) button.disabled = false;
          toast(msg.message);
          break;
        }
        case 'presence':
          renderUsers(msg.users);
          break;
        case 'typing':
          if (!me || msg.name !== me.username) {
            typers.set(msg.name, Date.now());
            renderTyping();
          }
          break;
        case 'me':
          setMe(msg.user);
          break;
        case 'error':
          toast(msg.message);
          break;
      }
    });

    sock.addEventListener('close', async (ev) => {
      if (ws !== sock) return;
      ws = null;
      setComposerEnabled(false);
      if (!live) return;
      if (ev.code === 4001) {
        signedOut(CLOSE_REASONS[ev.reason] || CLOSE_REASONS['session-revoked']);
        return;
      }
      setStatus('down', 'reconnecting');
      // A rejected handshake looks like an ordinary close, so ask the API whether we're still signed in.
      try {
        const { user } = await api('GET', '/api/me');
        setMe(user);
        if (user.mustChangePassword) {
          live = false;
          openPasswordDialog(true);
          return;
        }
      } catch (err) {
        if (err.status === 401) {
          signedOut(CLOSE_REASONS['session-revoked']);
          return;
        }
      }
      if (!live) return;
      retryTimer = setTimeout(connect, Math.min(1000 * 2 ** retry++, 15000));
    });
  }

  // ---------- Session ----------

  function setMe(user) {
    const couldSeePreviews = me?.role === 'admin' && showLinkPreviews;
    me = user;
    if (linkPreviewUserId !== user.id) {
      linkPreviewUserId = user.id;
      showLinkPreviews = localStorage.getItem(`${LINK_PREVIEW_KEY}:${user.id}`) === '1';
    }
    els.meName.textContent = user.username;
    els.meRole.textContent = user.role === 'admin' ? 'Admin' : 'Member';
    els.meRole.classList.toggle('is-admin', user.role === 'admin');
    els.meAvatar.textContent = initials(user.username);
    els.meAvatar.style.setProperty('--c', inkFor(user.username));
    els.me.hidden = false;
    els.openAdmin.hidden = user.role !== 'admin' || user.mustChangePassword;
    els.presenceToggle.hidden = user.role !== 'admin';
    els.linkPreviewToggle.hidden = user.role !== 'admin';
    renderLinkPreviewToggle();
    if (couldSeePreviews !== (user.role === 'admin' && showLinkPreviews) && allNotes.length) renderAllNotes();
    if (user.role !== 'admin' && els.adminDialog.open) els.adminDialog.close();
  }

  function showLogin(message) {
    els.loginNotice.textContent = message || '';
    els.loginNotice.hidden = !message;
    showError(els.loginError, '');
    els.login.classList.remove('is-hidden');
    setTimeout(() => (els.loginUsername.value ? els.loginPassword : els.loginUsername).focus(), 60);
  }

  function signedIn(user) {
    setMe(user);
    els.login.classList.add('is-hidden');
    if (user.mustChangePassword) {
      setStatus('', 'locked');
      openPasswordDialog(true);
      return;
    }
    connect();
  }

  function signedOut(message) {
    live = false;
    clearTimeout(retryTimer);
    if (ws) {
      const sock = ws;
      ws = null;
      sock.close();
    }
    me = null;
    pwForced = false;
    cancelUploads();
    for (const d of document.querySelectorAll('dialog[open]')) d.close();
    els.me.hidden = true;
    els.openAdmin.hidden = true;
    clearChat();
    setComposerEnabled(false);
    setStatus('', 'signed out');
    showLogin(message);
  }

  async function logout() {
    live = false;
    try { await api('POST', '/api/logout'); } catch { /* sign out locally regardless */ }
    signedOut('');
  }

  els.loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const username = els.loginUsername.value.trim();
    const password = els.loginPassword.value;
    if (!username || !password) {
      showError(els.loginError, 'Enter your username and password.');
      return;
    }
    setBusy(els.loginSubmit, true);
    try {
      const { user } = await api('POST', '/api/login', { username, password });
      els.loginPassword.value = '';
      showError(els.loginError, '');
      signedIn(user);
    } catch (err) {
      showError(els.loginError, err.message);
      els.loginPassword.select();
    } finally {
      setBusy(els.loginSubmit, false);
    }
  });

  els.logout.addEventListener('click', logout);

  // ---------- Account menu ----------

  const meTrigger = $('me-trigger');
  const meMenu = $('me-menu');

  function setMenu(open, focusTrigger) {
    meMenu.hidden = !open;
    meTrigger.setAttribute('aria-expanded', String(open));
    if (open) {
      const first = meMenu.querySelector('.me__item:not([hidden])');
      if (first) first.focus();
    } else if (focusTrigger) {
      meTrigger.focus();
    }
  }

  meTrigger.addEventListener('click', () => setMenu(meMenu.hidden));
  meMenu.addEventListener('click', (e) => {
    if (e.target.closest('.me__item')) setMenu(false);
  });
  meMenu.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const items = [...meMenu.querySelectorAll('.me__item:not([hidden])')];
    const i = items.indexOf(document.activeElement);
    const next = e.key === 'ArrowDown' ? (i + 1) % items.length : (i - 1 + items.length) % items.length;
    items[next].focus();
  });
  document.addEventListener('click', (e) => {
    if (!meMenu.hidden && !els.me.contains(e.target)) setMenu(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !meMenu.hidden) setMenu(false, true);
  });
  els.me.addEventListener('focusout', (e) => {
    if (!meMenu.hidden && e.relatedTarget && !els.me.contains(e.relatedTarget)) setMenu(false);
  });

  // ---------- Log-in/out visibility (admins) ----------

  function renderPresenceToggle() {
    els.presenceToggle.textContent = showPresence ? 'Log-ins on' : 'Log-ins off';
    els.presenceToggle.setAttribute('aria-checked', String(showPresence));
    els.presenceToggle.title = showPresence
      ? 'Showing when people open and close the notebook'
      : 'Show when people open and close the notebook';
  }

  els.presenceToggle.addEventListener('click', () => {
    showPresence = !showPresence;
    localStorage.setItem(PRESENCE_KEY, showPresence ? '1' : '0');
    renderPresenceToggle();
    renderAllNotes();
    scrollToBottom(false);
  });

  function renderLinkPreviewToggle() {
    els.linkPreviewToggle.textContent = showLinkPreviews ? 'Link previews on' : 'Link previews off';
    els.linkPreviewToggle.setAttribute('aria-checked', String(showLinkPreviews));
    els.linkPreviewToggle.title = showLinkPreviews
      ? 'Hide page previews on this browser'
      : 'Show page previews on this browser';
  }

  els.linkPreviewToggle.addEventListener('click', () => {
    showLinkPreviews = !showLinkPreviews;
    localStorage.setItem(`${LINK_PREVIEW_KEY}:${me.id}`, showLinkPreviews ? '1' : '0');
    renderLinkPreviewToggle();
    renderAllNotes();
    scrollToBottom(false);
  });

  renderPresenceToggle();

  // ---------- Desktop notifications ----------

  const NOTIFY_KEY = 'cn_notify';
  const canNotify = 'Notification' in window && window.isSecureContext;

  function notifyEnabled() {
    return canNotify && Notification.permission === 'granted' && localStorage.getItem(NOTIFY_KEY) === '1';
  }

  function renderNotifyToggle() {
    const on = notifyEnabled();
    els.notifyToggle.textContent = on ? 'Alerts on' : 'Alerts off';
    els.notifyToggle.setAttribute('aria-checked', String(on));
    els.notifyToggle.classList.toggle('is-unavailable', !canNotify);
    els.notifyToggle.title = !canNotify
      ? 'Desktop notifications need a secure (HTTPS) connection'
      : on
        ? 'Desktop notifications are on for new notes'
        : 'Get a desktop notification when someone writes a note';
  }

  els.notifyToggle.addEventListener('click', async () => {
    if (!canNotify) {
      toast(window.isSecureContext
        ? 'This browser doesn’t support desktop notifications.'
        : 'Alerts need a secure connection — open the notebook over HTTPS (or via localhost).');
      return;
    }
    if (notifyEnabled()) {
      localStorage.setItem(NOTIFY_KEY, '0');
    } else {
      let permission = Notification.permission;
      if (permission === 'default') {
        try { permission = await Notification.requestPermission(); } catch { permission = 'denied'; }
      }
      if (permission === 'granted') {
        localStorage.setItem(NOTIFY_KEY, '1');
        toast('Desktop notifications enabled.');
      } else {
        toast('Notifications are blocked. Allow them for this site in your browser settings.');
      }
    }
    renderNotifyToggle();
  });

  function notifyNote(note) {
    if (!notifyEnabled() || note.system || isMine(note)) return;
    if (document.visibilityState === 'visible' && document.hasFocus()) return;
    const text = note.file ? `📎 ${note.file.name} (${fmtSize(note.file.size)})` : note.text;
    const body = text.length > 180 ? text.slice(0, 177) + '…' : text;
    try {
      const n = new Notification(`${note.author} ${note.file ? 'shared a file' : 'wrote a note'}`, { body, tag: `note-${note.id}` });
      n.addEventListener('click', () => {
        window.focus();
        scrollToBottom(true);
        n.close();
      });
    } catch { /* some platforms only allow notifications from a service worker */ }
  }

  renderNotifyToggle();

  // ---------- Change password ----------

  function openPasswordDialog(forced) {
    pwForced = forced;
    els.pwSub.textContent = forced
      ? 'You signed in with a temporary password. Choose your own to continue.'
      : 'Use at least 8 characters. Other devices will be signed out.';
    els.pwCurrentLabel.textContent = forced ? 'Temporary password' : 'Current password';
    els.pwCancel.textContent = forced ? 'Sign out' : 'Cancel';
    els.pwUsername.value = me ? me.username : '';
    els.pwForm.reset();
    els.pwUsername.value = me ? me.username : '';
    showError(els.pwError, '');
    if (!els.pwDialog.open) els.pwDialog.showModal();
    els.pwCurrent.focus();
  }

  els.pwDialog.addEventListener('cancel', (e) => {
    if (pwForced) e.preventDefault();
  });

  els.pwCancel.addEventListener('click', () => {
    if (pwForced) logout();
    else els.pwDialog.close();
  });

  els.openPassword.addEventListener('click', () => openPasswordDialog(!!(me && me.mustChangePassword)));

  els.pwForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const currentPassword = els.pwCurrent.value;
    const newPassword = els.pwNew.value;
    if (!currentPassword) return showError(els.pwError, 'Enter your current password.');
    if (newPassword.length < 8) return showError(els.pwError, 'New password needs at least 8 characters.');
    if (newPassword !== els.pwConfirm.value) return showError(els.pwError, 'The new passwords don’t match.');
    setBusy(els.pwSubmit, true);
    try {
      const { user } = await api('POST', '/api/me/password', { currentPassword, newPassword });
      const wasForced = pwForced;
      pwForced = false;
      els.pwForm.reset();
      els.pwDialog.close();
      setMe(user);
      toast('Password updated.');
      if (wasForced) connect();
    } catch (err) {
      if (err.status === 401) return signedOut(CLOSE_REASONS['session-revoked']);
      showError(els.pwError, err.message);
    } finally {
      setBusy(els.pwSubmit, false);
    }
  });

  // ---------- User management ----------

  function handleAdminError(err) {
    if (err.status === 401) return signedOut(CLOSE_REASONS['session-revoked']);
    showError(els.adminError, err.message);
  }

  async function loadUsers() {
    try {
      const { users } = await api('GET', '/api/users');
      els.userList.replaceChildren(...users.map(userRow));
      els.userCount.textContent = users.length;
    } catch (err) {
      handleAdminError(err);
    }
  }

  function showCredential(label, username, password) {
    els.credentialLabel.textContent = label;
    els.credentialValue.textContent = `username: ${username}\npassword: ${password}`;
    els.credential.hidden = false;
    els.credentialCopy.textContent = 'Copy';
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const range = document.createRange();
      range.selectNodeContents(els.credentialValue);
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      try { return document.execCommand('copy'); } catch { return false; }
    }
  }

  els.credentialCopy.addEventListener('click', async () => {
    els.credentialCopy.textContent = (await copyText(els.credentialValue.textContent)) ? 'Copied' : 'Select & copy';
  });

  function badge(text, cls) {
    const b = document.createElement('span');
    b.className = 'badge' + (cls ? ' ' + cls : '');
    b.textContent = text;
    return b;
  }

  function actionButton(label, onClick, cls) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ghost' + (cls ? ' ' + cls : '');
    b.textContent = label;
    b.addEventListener('click', async () => {
      setBusy(b, true);
      showError(els.adminError, '');
      try {
        await onClick();
      } catch (err) {
        handleAdminError(err);
      } finally {
        setBusy(b, false);
      }
    });
    return b;
  }

  function userRow(u) {
    const isSelf = me && u.id === me.id;
    const li = document.createElement('li');
    li.className = 'user-row' + (u.disabled ? ' is-disabled' : '');
    li.style.setProperty('--c', inkFor(u.username));

    const avatar = document.createElement('span');
    avatar.className = 'note__avatar';
    avatar.setAttribute('aria-hidden', 'true');
    avatar.textContent = initials(u.username);

    const info = document.createElement('div');
    info.className = 'user-row__info';
    const line = document.createElement('div');
    line.className = 'user-row__name';
    const name = document.createElement('strong');
    name.textContent = u.username;
    line.append(name);
    if (isSelf) line.append(badge('You', 'badge--self'));
    line.append(badge(u.role === 'admin' ? 'Admin' : 'Member', u.role === 'admin' ? 'badge--admin' : ''));
    if (u.disabled) line.append(badge('Disabled', 'badge--off'));
    else if (u.mustChangePassword) line.append(badge('Temporary password', 'badge--warn'));

    const meta = document.createElement('div');
    meta.className = 'user-row__meta';
    meta.textContent =
      `Added ${fmtDate(u.createdAt)}${u.createdBy && u.createdBy !== 'system' ? ` by ${u.createdBy}` : ''} · ` +
      (u.lastLoginAt ? `last sign-in ${fmtAgo(u.lastLoginAt)}` : 'never signed in');
    info.append(line, meta);

    const actions = document.createElement('div');
    actions.className = 'user-row__actions';

    if (!isSelf) {
      const role = document.createElement('select');
      role.setAttribute('aria-label', `Role for ${u.username}`);
      for (const [value, label] of [['user', 'Member'], ['admin', 'Admin']]) {
        const opt = new Option(label, value, false, u.role === value);
        role.append(opt);
      }
      role.addEventListener('change', async () => {
        role.disabled = true;
        showError(els.adminError, '');
        try {
          await api('PATCH', `/api/users/${u.id}`, { role: role.value });
          toast(`${u.username} is now ${role.value === 'admin' ? 'an admin' : 'a member'}.`);
          await loadUsers();
        } catch (err) {
          role.value = u.role;
          role.disabled = false;
          handleAdminError(err);
        }
      });

      actions.append(
        role,
        actionButton('Reset password', async () => {
          if (!confirm(`Reset the password for ${u.username}? They will be signed out everywhere.`)) return;
          const { password } = await api('POST', `/api/users/${u.id}/reset-password`, {});
          showCredential(`New temporary password for ${u.username}`, u.username, password);
          await loadUsers();
        }),
        actionButton(u.disabled ? 'Enable' : 'Disable', async () => {
          if (!u.disabled && !confirm(`Disable ${u.username}? They will be signed out and can’t sign in until re-enabled.`)) return;
          await api('PATCH', `/api/users/${u.id}`, { disabled: !u.disabled });
          toast(`${u.username} ${u.disabled ? 'enabled' : 'disabled'}.`);
          await loadUsers();
        }),
        actionButton('Delete', async () => {
          if (!confirm(`Delete ${u.username}? Their notes stay in the notebook. This can’t be undone.`)) return;
          await api('DELETE', `/api/users/${u.id}`);
          toast(`${u.username} deleted.`);
          await loadUsers();
        }, 'ghost--danger'),
      );
    }

    li.append(avatar, info, actions);
    return li;
  }

  els.openAdmin.addEventListener('click', async () => {
    els.createForm.reset();
    els.credential.hidden = true;
    showError(els.adminError, '');
    els.adminDialog.showModal();
    els.newUsername.focus();
    await loadUsers();
  });

  els.adminClose.addEventListener('click', () => els.adminDialog.close());
  els.adminDialog.addEventListener('click', (e) => {
    if (e.target === els.adminDialog) els.adminDialog.close();
  });

  els.createForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const username = els.newUsername.value.trim();
    if (!username) {
      showError(els.adminError, 'Enter a username.');
      els.newUsername.focus();
      return;
    }
    setBusy(els.createSubmit, true);
    showError(els.adminError, '');
    try {
      const body = { username, role: els.newRole.value };
      if (els.newPassword.value) body.password = els.newPassword.value;
      const { user, password } = await api('POST', '/api/users', body);
      showCredential(`Account created — share these details with ${user.username}`, user.username, password);
      els.createForm.reset();
      els.newUsername.focus();
      await loadUsers();
    } catch (err) {
      handleAdminError(err);
    } finally {
      setBusy(els.createSubmit, false);
    }
  });

  // ---------- Composer ----------

  els.composer.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = els.text.value.trim();
    if (!text || !ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: 'note', text }));
    els.text.value = '';
    lastTypingSent = 0;
    autosize();
    updateSendState();
  });

  els.text.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      els.composer.requestSubmit();
    }
  });

  els.text.addEventListener('input', () => {
    autosize();
    updateSendState();
    const now = Date.now();
    if (els.text.value && now - lastTypingSent > 2000 && ws && ws.readyState === WebSocket.OPEN) {
      lastTypingSent = now;
      ws.send(JSON.stringify({ type: 'typing' }));
    }
  });

  // ---------- File uploads ----------

  const uploadQueue = [];
  let uploadXhr = null;

  function queueFiles(files) {
    if (!me || els.attach.disabled) return;
    for (const file of files) {
      if (file.size > MAX_FILE) {
        toast(`“${file.name}” is larger than 50 MB.`);
      } else if (!file.size) {
        toast(`“${file.name}” is empty.`);
      } else {
        uploadQueue.push(file);
      }
    }
    if (!uploadXhr) nextUpload();
  }

  function showUploadProgress(file, loaded) {
    const pct = file.size ? Math.min(100, Math.round((loaded / file.size) * 100)) : 0;
    const more = uploadQueue.length ? ` (+${uploadQueue.length} more)` : '';
    els.uploadName.textContent = `${file.name}${more}`;
    els.uploadBar.style.width = `${pct}%`;
    els.uploadPct.textContent = `${pct}%`;
    els.upload.hidden = false;
  }

  function nextUpload() {
    const file = uploadQueue.shift();
    if (!file) {
      uploadXhr = null;
      els.upload.hidden = true;
      return;
    }
    const xhr = new XMLHttpRequest();
    uploadXhr = xhr;
    xhr.open('POST', `/api/files?name=${encodeURIComponent(file.name)}`);
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    xhr.upload.addEventListener('progress', (e) => showUploadProgress(file, e.loaded));
    const finish = (message) => {
      if (uploadXhr !== xhr) return;
      if (message) toast(message);
      nextUpload();
    };
    xhr.addEventListener('load', () => {
      if (xhr.status === 401) {
        uploadQueue.length = 0;
        uploadXhr = null;
        els.upload.hidden = true;
        signedOut(CLOSE_REASONS['session-revoked']);
        return;
      }
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch { /* empty body */ }
      finish(xhr.status >= 200 && xhr.status < 300 ? '' : data.error || `Upload failed (${xhr.status}).`);
    });
    xhr.addEventListener('error', () => finish(`Couldn’t upload “${file.name}”. Check your connection.`));
    xhr.addEventListener('abort', () => finish(''));
    showUploadProgress(file, 0);
    xhr.send(file);
  }

  function cancelUploads() {
    uploadQueue.length = 0;
    const xhr = uploadXhr;
    uploadXhr = null;
    els.upload.hidden = true;
    if (xhr) xhr.abort();
  }

  els.attach.addEventListener('click', () => els.file.click());
  els.file.multiple = true;
  els.file.addEventListener('change', () => {
    queueFiles([...els.file.files]);
    els.file.value = '';
  });
  els.uploadCancel.addEventListener('click', () => {
    cancelUploads();
    toast('Upload cancelled.');
  });

  els.text.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (!files.length) return;
    e.preventDefault();
    queueFiles(files);
  });

  const panel = els.composer.closest('.panel');
  let dragDepth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  panel.addEventListener('dragenter', (e) => {
    if (!hasFiles(e) || els.attach.disabled) return;
    e.preventDefault();
    dragDepth++;
    panel.classList.add('is-dropping');
  });
  panel.addEventListener('dragover', (e) => {
    if (!hasFiles(e) || els.attach.disabled) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  panel.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) panel.classList.remove('is-dropping');
  });
  panel.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    panel.classList.remove('is-dropping');
    queueFiles([...e.dataTransfer.files]);
  });

  // ---------- Boot ----------

  (async () => {
    setStatus('', 'connecting');
    try {
      const { user } = await api('GET', '/api/me');
      signedIn(user);
    } catch (err) {
      setStatus('', 'signed out');
      showLogin(err.status === 401 ? '' : err.message);
    }
  })();
})();
