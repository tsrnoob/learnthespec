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
    return env.ASSETS.fetch(request);
  },
};
