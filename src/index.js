// Worker entrypoint, declared as `main` in wrangler.jsonc.
//
// Static files in public/ are served by Cloudflare before this code runs, so this
// only sees requests with no matching file. /api/subscribe is the one that matters;
// everything else is handed back to the asset server on the last line.
//
// Was a root _worker.js under Pages advanced mode until 5 Sep 2026. The logic is
// unchanged — only its location and how it is declared.

const json = (body, status) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });

async function subscribe(request, env) {
  let email = '';
  let honeypot = '';

  try {
    const form = await request.formData();
    email = String(form.get('email') || '').trim().toLowerCase();
    honeypot = String(form.get('company') || '').trim();
  } catch {
    return json({ ok: false, message: 'Bad request.' }, 400);
  }

  // Bots fill every field they find. Humans never see this one.
  if (honeypot) return json({ ok: true, message: 'Check your inbox.' }, 200);

  if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(email)) {
    return json({ ok: false, message: "That doesn't look like an email address." }, 400);
  }

  if (!env.BUTTONDOWN_API_KEY) {
    return json({ ok: false, message: 'Signup is not configured yet.' }, 500);
  }

  // The visitor's real IP, not this Worker's. Without it every signup reaches Buttondown
  // from the same datacenter address and its firewall scores them all as very risky.
  const visitorIp = request.headers.get('CF-Connecting-IP') || '';

  const payload = { email_address: email };
  if (visitorIp) payload.ip_address = visitorIp;

  let res, text;
  try {
    res = await fetch('https://api.buttondown.com/v1/subscribers', {
      method: 'POST',
      headers: {
        Authorization: `Token ${env.BUTTONDOWN_API_KEY}`,
        'Content-Type': 'application/json',
      },
      // No `type` field on purpose — Buttondown then defaults to double opt-in.
      body: JSON.stringify(payload),
    });
    text = await res.text();
  } catch {
    return json({ ok: false, message: 'Could not reach the mail service. Try again shortly.' }, 502);
  }

  if (res.status === 201) {
    return json({ ok: true, message: 'Almost there — click the link in the confirmation email.' }, 200);
  }

  // Buttondown returns 400 for BOTH "already subscribed" and "firewall blocked it".
  // Reading the code field is the only way to tell them apart.
  let code = '';
  try { code = (JSON.parse(text) || {}).code || ''; } catch { /* non-JSON body */ }

  if (code === 'subscriber_blocked') {
    // Do not claim success, and do not explain the filter to whoever tripped it.
    return json(
      { ok: false, message: "We couldn't complete that signup. If that seems wrong, email contact@learnthespec.com." },
      422
    );
  }

  // Genuine collision: already on the list. Say the same thing as success so the form
  // can't be used to test whether an address is subscribed.
  if (res.status === 400 || res.status === 409) {
    return json({ ok: true, message: 'Almost there — check your inbox.' }, 200);
  }

  if (res.status === 401) return json({ ok: false, message: 'Signup is misconfigured.' }, 500);
  if (res.status === 403) return json({ ok: false, message: 'Signup is temporarily unavailable.' }, 503);
  if (res.status === 429) return json({ ok: false, message: 'Too many signups right now — try again in a minute.' }, 429);

  return json({ ok: false, message: 'Something went wrong. Try again shortly.' }, 502);
}

// Private study quiz at /fa-quiz/. Each finished (or abandoned) lesson is posted here
// and written as one JSON file into a PRIVATE GitHub repo, so Claude can read the
// mistakes later. Kept out of this public repo on purpose: results are personal, and
// a commit here would redeploy the site.
// Needs two Worker secrets: QUIZ_KEY (the sync code typed once in the quiz) and
// GITHUB_TOKEN (fine-grained token, Contents read+write on QUIZ_REPO only).
const QUIZ_REPO = 'tsrnoob/fa-quiz-data';

async function quizResult(request, env) {
  if (!env.QUIZ_KEY || !env.GITHUB_TOKEN) return json({ ok: false, message: 'Quiz sync is not configured.' }, 500);
  if (request.headers.get('x-quiz-key') !== env.QUIZ_KEY) return json({ ok: false, message: 'Wrong sync code.' }, 401);

  const raw = await request.text();
  if (raw.length > 200000) return json({ ok: false, message: 'Too large.' }, 413);
  let report;
  try { report = JSON.parse(raw); } catch { return json({ ok: false, message: 'Bad JSON.' }, 400); }

  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  const stamp = now.toISOString().slice(11, 19).replace(/:/g, '');
  const lesson = String(report.lesson || 'lesson').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40);
  const path = `results/${day}/${stamp}-${lesson}-${crypto.randomUUID().slice(0, 6)}.json`;
  const body = JSON.stringify({ received: now.toISOString(), ...report }, null, 2);
  const bytes = new TextEncoder().encode(body);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);

  const res = await fetch(`https://api.github.com/repos/${QUIZ_REPO}/contents/${path}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'learnthespec-quiz',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ message: `Quiz result ${day} ${lesson}`, content: btoa(bin) }),
  });
  if (res.status === 201) return json({ ok: true }, 200);
  return json({ ok: false, message: `GitHub said ${res.status}.` }, 502);
}

// Login + progress sync for the quizzes, so phone and laptop show the same progress.
// The "password" is the same QUIZ_KEY as above (typed once per device on /quizzes/ or in a
// quiz). POST /api/progress?quiz=<localStorage key> with this device's state as the body;
// the Worker merges it with the saved copy in QUIZ_REPO (progress/<quiz>.json), saves the
// result and returns it, so one call both uploads and downloads. An empty body {} just reads.
// mergeProgress is duplicated in public/quizzes/sync.js: change both together.
const QUIZZES = new Set(['faquiz1', 'eipiquiz1']);

function mergeProgress(a, b) {
  a = a && typeof a === 'object' ? a : {};
  b = b && typeof b === 'object' ? b : {};
  // "Reset progress" stamps reset=time; a copy last changed before that stamp is dropped,
  // otherwise the other device would bring the erased progress straight back.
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
  out.mis = (newer.mis || []).slice(); // open mistakes: the newer copy decides
  out.t = Math.max(+a.t || 0, +b.t || 0);
  if (reset) out.reset = reset;
  return out;
}

const b64encode = (text) => {
  let bin = '';
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
  return btoa(bin);
};
const b64decode = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s/g, '')), (c) => c.charCodeAt(0)));

function github(env, method, path, body) {
  return fetch(`https://api.github.com/repos/${QUIZ_REPO}/contents/${path}`, {
    method,
    cache: 'no-store',
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'learnthespec-quiz',
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function quizProgress(request, env, url) {
  if (!env.QUIZ_KEY || !env.GITHUB_TOKEN) return json({ ok: false, message: 'Quiz sync is not configured.' }, 500);
  if (request.headers.get('x-quiz-key') !== env.QUIZ_KEY) return json({ ok: false, message: 'Wrong password.' }, 401);
  const quiz = url.searchParams.get('quiz') || '';
  if (!QUIZZES.has(quiz)) return json({ ok: false, message: 'Unknown quiz.' }, 400);

  const raw = await request.text();
  if (raw.length > 500000) return json({ ok: false, message: 'Too large.' }, 413);
  let mine;
  try { mine = JSON.parse(raw || '{}'); } catch { return json({ ok: false, message: 'Bad JSON.' }, 400); }

  const path = `progress/${quiz}.json`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const cur = await github(env, 'GET', path);
    let saved = {}, sha;
    if (cur.status === 200) {
      const file = await cur.json();
      sha = file.sha;
      try { saved = JSON.parse(b64decode(file.content)); } catch { saved = {}; }
    } else if (cur.status !== 404) {
      return json({ ok: false, message: `GitHub said ${cur.status}.` }, 502);
    }
    const merged = mergeProgress(saved, mine);
    if (sha && JSON.stringify(merged) === JSON.stringify(saved)) return json({ ok: true, state: merged }, 200);
    const put = await github(env, 'PUT', path, {
      message: `Progress ${quiz}`,
      content: b64encode(JSON.stringify(merged)),
      ...(sha ? { sha } : {}),
    });
    if (put.ok) return json({ ok: true, state: merged }, 200);
    if (put.status !== 409 && put.status !== 422) return json({ ok: false, message: `GitHub said ${put.status}.` }, 502);
    // 409/422: another device saved in between; read again and merge once more.
  }
  return json({ ok: false, message: 'Busy, try again.' }, 503);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/subscribe') {
      if (request.method !== 'POST') {
        return new Response('Method not allowed', { status: 405, headers: { allow: 'POST' } });
      }
      return subscribe(request, env);
    }
    if (url.pathname === '/api/quiz-result') {
      if (request.method !== 'POST') {
        return new Response('Method not allowed', { status: 405, headers: { allow: 'POST' } });
      }
      return quizResult(request, env);
    }
    if (url.pathname === '/api/progress') {
      if (request.method !== 'POST') {
        return new Response('Method not allowed', { status: 405, headers: { allow: 'POST' } });
      }
      return quizProgress(request, env, url);
    }
    return env.ASSETS.fetch(request);
  },
};
