import crypto from 'node:crypto';
import express from 'express';

// KOKO Facebook Page id. Messages sent by the page itself are not customer messages.
const KOKO_PAGE_ID = '1358356910695408';

function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ''), 'utf8');
  const right = Buffer.from(String(b ?? ''), 'utf8');
  if (left.length !== right.length || left.length === 0) return false;
  return crypto.timingSafeEqual(left, right);
}

// True when at least one entry carries a real inbound customer message or postback.
// Pure delivery / read receipts and echoes are ignored.
export function hasRealCustomerEvent(body) {
  if (!body || typeof body !== 'object' || body.object !== 'page' || !Array.isArray(body.entry)) return false;
  for (const entry of body.entry) {
    const events = Array.isArray(entry?.messaging) ? entry.messaging : [];
    for (const item of events) {
      if (!item || typeof item !== 'object') continue;
      if (item.postback) return true;
      if (item.message && !item.message.is_echo && String(item.sender?.id ?? '') !== KOKO_PAGE_ID) return true;
    }
  }
  return false;
}

export function signRelayBody(rawBodyString, secret, nowMs = Date.now()) {
  const t = Math.floor(nowMs / 1000);
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${rawBodyString}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

async function forwardToRoutine(rawBodyString) {
  const url = process.env.GROK_MESSENGER_WEBHOOK_URL;
  const secret = process.env.RELAY_SIGNING_SECRET;
  if (!url || !secret) {
    console.log(JSON.stringify({ event: 'messenger_relay_skipped', reason: !url ? 'missing_url' : 'missing_secret' }));
    return;
  }
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-koko-signature': signRelayBody(rawBodyString, secret),
      },
      // The exact string that was signed is the exact string sent.
      body: rawBodyString,
      signal: AbortSignal.timeout(15000),
    });
    console.log(JSON.stringify({ event: 'messenger_relay_forwarded', status: response.status }));
  } catch (error) {
    console.log(JSON.stringify({ event: 'messenger_relay_failed', code: error?.name || 'forward_failed' }));
  }
}

// Registers GET/POST /messenger-webhook. Call BEFORE any global JSON body parser so the raw body is kept.
export function registerMessengerWebhook(app) {
  app.get('/messenger-webhook', (req, res) => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    const expected = process.env.META_WEBHOOK_VERIFY_TOKEN;
    if (mode === 'subscribe' && expected && safeEqual(token, expected)) {
      res.set('Content-Type', 'text/plain; charset=utf-8');
      return res.status(200).send(String(challenge ?? ''));
    }
    return res.status(403).type('text/plain').send('Forbidden');
  });

  // Own raw parser: independent of the app-wide JSON parser and its size limit.
  const rawBody = express.raw({ type: () => true, limit: '1mb' });
  app.post('/messenger-webhook', rawBody, (req, res) => {
    const rawBodyString = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    // Answer Meta immediately so it never times out; relay afterwards.
    res.status(200).type('text/plain').send('EVENT_RECEIVED');
    let body;
    try {
      body = JSON.parse(rawBodyString);
    } catch {
      return;
    }
    if (!hasRealCustomerEvent(body)) return;
    void forwardToRoutine(rawBodyString);
  });
}
