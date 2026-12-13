/* Login + progress sync shared by the private quizzes and the /quizzes/ directory.
   Log in once per device with the quiz password (the Worker's QUIZ_KEY secret). After that
   every save is sent to /api/progress, which merges it with the copy saved online and sends
   the merged state back, so phone and laptop show the same progress.
   Progress still lives in localStorage as before; this file only keeps it in step.

   Use in a page:
     const QS = QSync.attach('faquiz1', () => S, v => { S = v }, () => { if (!$('home').hidden) home() });
     ... call QS.push() after every save ...
     QSync.ui(document.getElementById('qlogin'));   // the login / logged-in line
   mergeProgress is duplicated in src/index.js: change both together. */
(function () {
  const LK = 'quizLogin';
  const getPw = () => { try { return JSON.parse(localStorage.getItem(LK)) || ''; } catch (e) { return ''; } };
  const setPw = (v) => { try { v ? localStorage.setItem(LK, JSON.stringify(v)) : localStorage.removeItem(LK); } catch (e) {} };
  // The FA quiz used to keep the same code under its own key: carry it over.
  if (!getPw()) { try { const old = JSON.parse(localStorage.getItem('faquizSync')); if (old) setPw(old); } catch (e) {} }

  function mergeProgress(a, b) {
    a = a && typeof a === 'object' ? a : {};
    b = b && typeof b === 'object' ? b : {};
    const reset = Math.max(+a.reset || 0, +b.reset || 0);
    if (reset && (+a.t || 0) < reset) a = {};
    if (reset && (+b.t || 0) < reset) b = {};
    const newer = (+a.t || 0) >= (+b.t || 0) ? a : b;
    const out = Object.assign({}, newer === a ? b : a, newer);
    out.m = Object.assign({}, a.m, b.m);
    out.days = [...new Set([...(a.days || []), ...(b.days || [])])].sort();
    out.xp = Math.max(+a.xp || 0, +b.xp || 0);
    if (a.w || b.w) {
      out.w = {};
      for (const k of new Set([...Object.keys(a.w || {}), ...Object.keys(b.w || {})]))
        out.w[k] = Math.max((a.w || {})[k] || 0, (b.w || {})[k] || 0);
    }
    out.mis = (newer.mis || []).slice();
    out.t = Math.max(+a.t || 0, +b.t || 0);
    if (reset) out.reset = reset;
    return out;
  }

  const quizzes = [];          // {key, get, set, redraw, timer, busy, again}
  const uis = [];
  let note = '';               // last status line, e.g. "Synced 10:42"
  const hhmm = () => new Date().toTimeString().slice(0, 5);

  function readLocal(key) { try { return JSON.parse(localStorage.getItem(key)) || {}; } catch (e) { return {}; } }

  async function sync(q, keepalive) {
    const pw = getPw();
    if (!pw) return false;
    if (q.busy) { q.again = true; return; }
    q.busy = true;
    try {
      const r = await fetch('/api/progress?quiz=' + q.key, {
        method: 'POST', keepalive: !!keepalive,
        headers: { 'content-type': 'application/json', 'x-quiz-key': pw },
        body: JSON.stringify(q.get() || {}),
      });
      if (r.status === 401) { setPw(''); note = 'Wrong password. Please log in again.'; paintUi(); return 401; }
      let j = {};
      try { j = await r.json(); } catch (e) {}
      if (!r.ok || !j.ok) throw new Error('Not saved, server says: ' + (j.message || 'error ' + r.status));
      // Merge with what is here now: answers given while the request was out stay.
      const merged = mergeProgress(q.get(), j.state);
      if (JSON.stringify(merged) !== JSON.stringify(q.get())) {
        try { localStorage.setItem(q.key, JSON.stringify(merged)); } catch (e) {}
        if (q.set) q.set(merged);
        if (q.redraw) q.redraw();
      }
      note = 'Synced ' + hhmm();
      return true;
    } catch (e) {
      // Show the server's reason (e.g. "GitHub said 403.") so a setup problem is visible.
      note = e && e.message && e.message.startsWith('Not saved') ? e.message : 'Offline, will sync later';
      return false;
    } finally {
      q.busy = false;
      paintUi();
      if (q.again) { q.again = false; schedule(q, 1500); }
    }
  }
  function schedule(q, ms) { clearTimeout(q.timer); q.timer = setTimeout(() => sync(q), ms); }
  const syncAll = () => Promise.all(quizzes.map((q) => sync(q)));

  function attach(key, get, set, redraw) {
    const q = { key, get: get || (() => readLocal(key)), set, redraw };
    quizzes.push(q);
    setTimeout(() => sync(q), 0);
    return { push: () => schedule(q, 4000), now: () => sync(q) };
  }

  // Send what is waiting when the tab is hidden or closed (phones rarely fire unload).
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') quizzes.forEach((q) => { if (q.timer) { clearTimeout(q.timer); q.timer = 0; sync(q, true); } });
    else syncAll();
  });

  const inputCss = 'flex:1;font:16px Nunito,system-ui,sans-serif;padding:9px 12px;border:2px solid var(--line,#ccc);border-radius:12px;background:var(--card,#fff);color:var(--ink,#000)';
  const btnCss = 'font:800 15px Nunito,system-ui,sans-serif;padding:9px 14px;border:2px solid var(--line,#ccc);border-bottom-width:4px;border-radius:12px;background:var(--card,#fff);color:var(--ink,#000);cursor:pointer;text-decoration:none';
  const linkCss = 'font:inherit;color:inherit;background:none;border:0;padding:0;text-decoration:underline;cursor:pointer';

  function paintUi() { uis.forEach(draw); }
  function draw(el) {
    el.textContent = '';
    if (getPw()) {
      const ok = !note || note.startsWith('Synced') || note.startsWith('Checking');
      el.append(ok ? 'Logged in, progress syncs between your devices. ' + (note ? note + '. ' : '') : 'Logged in. ' + note + ' ');
      const out = document.createElement('button');
      out.type = 'button'; out.textContent = 'Log out'; out.style.cssText = linkCss;
      out.onclick = () => { setPw(''); note = ''; paintUi(); window.dispatchEvent(new Event('quizlogin')); };
      el.append(out);
      return;
    }
    if (note) el.append(note + ' ');
    const open = document.createElement('button');
    open.type = 'button'; open.textContent = 'Log in to sync phone and laptop'; open.style.cssText = linkCss;
    const f = document.createElement('form');
    f.style.cssText = 'display:none;gap:8px;margin-top:8px';
    f.innerHTML = '<input type="password" autocomplete="current-password" placeholder="Password" aria-label="Password" style="' + inputCss + '"><button style="' + btnCss + '">Log in</button>';
    const inp = f.querySelector('input');
    open.onclick = () => { f.style.display = f.style.display === 'none' ? 'flex' : 'none'; if (f.style.display === 'flex') inp.focus(); };
    f.onsubmit = async (e) => {
      e.preventDefault();
      const pw = inp.value.trim(); if (!pw) return;
      setPw(pw); note = 'Checking…'; paintUi();
      const res = quizzes.length ? await syncAll() : [true];
      if (res.includes(401)) return; // sync() already logged out and said so
      if (res.every((x) => x === false) && note.startsWith('Offline')) note = 'Could not reach the server, saved the password and will try again';
      paintUi();
      window.dispatchEvent(new Event('quizlogin'));
    };
    el.append(open, f);
  }
  function ui(el) { if (el) { uis.push(el); draw(el); } }

  window.QSync = { attach, ui, merge: mergeProgress, password: getPw };
})();
