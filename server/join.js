// Signing up from a website's own form. Anyone can type any address, so nothing is stored until
// the person opens the link emailed to them and presses the button there (double opt-in). The
// link carries the address and brand, signed, so there is no table of half-finished signups.
//
//   GET  /join/open?brand=Name   whether signups work yet, so a site can hide its form until then
//   POST /join                   from the site's form: sends the confirmation email
//   GET  /join/confirm?t=…       the page with the button (mail scanners open links)
//   POST /join/confirm?t=…       adds the subscriber
import crypto from 'node:crypto';
import express from 'express';
import { isEmail, normalizeEmail } from '../shared/email.js';
import { newToken, subscribeToBrand } from './contacts.js';
import { now, transaction } from './db.js';
import { restoreOptOut } from './optouts.js';
import { createTransport } from './mailer.js';
import { esc, page } from './page.js';
import { publicBase } from './settings.js';

const LINK_DAYS = 3;
const HOUR = 60 * 60 * 1000;

// At most `max` of a key within `windowMs`. In memory: a restart forgets, which is fine here.
function limiter(max, windowMs) {
  const seen = new Map();
  return (key) => {
    const since = Date.now() - windowMs;
    if (seen.size > 5000) for (const [k, times] of seen) if (times.at(-1) < since) seen.delete(k);
    const times = (seen.get(key) || []).filter((t) => t > since);
    if (times.length >= max) return false;
    seen.set(key, [...times, Date.now()]);
    return true;
  };
}

export function joinRouter({ db, settings, key, log = console }) {
  const router = express.Router();
  router.use(express.urlencoded({ extended: false, limit: '4kb' }));

  const perVisitor = limiter(5, HOUR);
  const perAddress = limiter(2, 24 * HOUR);
  const overall = limiter(200, 24 * HOUR);

  const brandByName = (name) => db.prepare('SELECT * FROM brands WHERE name = ?').get(String(name || '').slice(0, 80));
  // The link has to reach the reader, so both the mail account and a public address are needed.
  const linkBase = () => (settings.smtpReady() ? publicBase(settings.general().publicUrl) : '');
  const sign = (data) => crypto.createHmac('sha256', key).update(`join:${data}`).digest('base64url');

  const readLink = (t) => {
    const [data = '', mac = ''] = String(t || '').split('.');
    const expected = Buffer.from(sign(data));
    const given = Buffer.from(mac);
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
    const { email, brand, until } = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    const found = db.prepare('SELECT * FROM brands WHERE id = ?').get(brand);
    return found && Date.now() < until ? { email, brand: found } : null;
  };

  const say = (res, status, title, text) => res.status(status).send(page(title, `<h1>${esc(title)}</h1><p>${esc(text)}</p>`));
  const checkInbox = (res, email) => say(res, 200, 'Check your email', `If ${email} can receive it, a message with a confirmation link is on its way.`);
  const badLink = (res) => say(res, 404, 'This link doesn’t work', 'It may have expired. Sign up again on the website.');

  router.get('/open', (req, res) => {
    // Read by the sites' own pages, which may be on another domain. It says only yes or no.
    res.set('Access-Control-Allow-Origin', '*');
    res.json({ open: Boolean(linkBase() && brandByName(req.query.brand)) });
  });

  router.post('/', async (req, res) => {
    const brand = brandByName(req.body?.brand);
    const email = normalizeEmail(req.body?.email);
    const base = linkBase();
    if (!brand || !base) return say(res, 503, 'Signups aren’t open yet', 'Please try again another day.');
    if (!isEmail(email)) return say(res, 400, 'That address doesn’t look right', 'Go back and check your email address.');
    // A field no person sees or fills in; a script that fills every field gets the same answer.
    if (req.body?.company) return checkInbox(res, email);
    if (!perVisitor(req.ip)) return say(res, 429, 'Too many tries', 'Please try again in an hour.');
    if (!perAddress(email) || !overall('all')) return checkInbox(res, email);

    const data = Buffer.from(JSON.stringify({ email, brand: brand.id, until: Date.now() + LINK_DAYS * 24 * HOUR })).toString('base64url');
    const url = `${base}/join/confirm?t=${data}.${sign(data)}`;
    const name = brand.heading || brand.name;
    const smtp = settings.smtp();
    const transport = createTransport(smtp);
    try {
      await transport.sendMail({
        from: { name: brand.from_name || brand.name, address: brand.from_email || smtp.fromEmail },
        to: { name: '', address: email },
        replyTo: brand.reply_to || smtp.replyTo || undefined,
        subject: `Confirm your signup to ${name}`,
        text: `Someone, hopefully you, asked to get ${name} at this address.\n\nTo confirm, open this link within ${LINK_DAYS} days:\n${url}\n\nIf it wasn't you, ignore this email and nothing will be sent again.\n`,
      });
    } catch (err) {
      log.error('Sending a signup confirmation:', err);
      return say(res, 502, 'That didn’t send', 'Please try again later.');
    } finally {
      transport.close();
    }
    return checkInbox(res, email);
  });

  router.get('/confirm', (req, res) => {
    const link = readLink(req.query.t);
    if (!link) return badLink(res);
    return res.send(page('Confirm your signup', `
      <h1>One more step</h1>
      <p>Send ${esc(link.brand.heading || link.brand.name)} to ${esc(link.email)}.</p>
      <form method="post" action="confirm?t=${esc(req.query.t)}"><button type="submit">Confirm</button></form>`));
  });

  router.post('/confirm', (req, res) => {
    const link = readLink(req.query.t);
    if (!link) return badLink(res);
    transaction(db, () => {
      // Pressing Confirm is a fresh yes to this brand, so it also undoes an earlier unsubscribe from it.
      // Other brands they left stay left, also if their contact had been deleted.
      db.prepare(`INSERT INTO contacts (email, token, source, created_at, updated_at) VALUES (?, ?, 'signup', ?, ?)
        ON CONFLICT (email) DO NOTHING`)
        .run(link.email, newToken(), now(), now());
      const { id } = db.prepare('SELECT id FROM contacts WHERE email = ?').get(link.email);
      restoreOptOut(db, id, link.email);
      // They opened the emailed link, so the address works.
      db.prepare('UPDATE contacts SET bounced_at = NULL, bounce_reason = NULL WHERE id = ?').run(id);
      subscribeToBrand(db, id, link.brand.id);
    });
    return say(res, 200, 'You’re subscribed', `${link.email} will get ${link.brand.heading || link.brand.name}.`);
  });

  return router;
}
