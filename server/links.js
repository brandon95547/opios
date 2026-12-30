// Link clicks: a link in a sent email points to Opios first (/c/<message>/<link>), which counts
// the click and sends the reader on to the real address. Only a number is kept for each link,
// not who opened it. With counting turned off in Settings, emails carry their links unchanged.
import express from 'express';
import { decodeEntities } from '../shared/render.js';
import { esc, page } from './page.js';
import { publicBase } from './settings.js';

const ANCHOR = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi;

// Whether messages sent now have their links counted: switched on in Settings, and Opios at a
// public web address to send readers through.
export const linkTrackingOn = (general) => general?.trackClicks !== false && Boolean(publicBase(general?.publicUrl));

const labelOf = (inner) => {
  const words = decodeEntities(inner.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  if (words) return words.slice(0, 200);
  const alt = /<img\b[^>]*\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(inner);
  return decodeEntities(alt?.[1] ?? alt?.[2] ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
};

// Rewrites the web links in one email's HTML, and their addresses in its plain-text copy,
// through track(url, label). track returns the address to use instead, or nothing to leave the
// link as it is. Links Opios doesn't count (mailto:, tel:, anchors, relative ones) are left alone.
export function rewriteLinks(html, text, track) {
  const seen = new Map();
  const replaced = [];
  const out = String(html).replace(ANCHOR, (whole, attrs, inner) => {
    const m = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    if (!m) return whole;
    const url = decodeEntities(m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (!/^https?:\/\//i.test(url)) return whole;
    let next = seen.get(url);
    if (next === undefined) {
      const tracked = track(url, labelOf(inner));
      next = /^https?:\/\//i.test(tracked || '') ? tracked : null;
      seen.set(url, next);
      if (next) replaced.push([url, next]);
    }
    if (!next) return whole;
    // attrs starts two characters into the tag ("<a"), so m.index is offset by two.
    return `${whole.slice(0, 2 + m.index)} href="${esc(next)}"${whole.slice(2 + m.index + m[0].length)}`;
  });
  // Whole addresses first, so a short one that starts a longer one never breaks it.
  let plain = String(text ?? '');
  for (const [url, next] of [...replaced].sort((a, b) => b[0].length - a[0].length)) plain = plain.split(url).join(next);
  return { html: out, text: plain };
}

// The public part of the links: counts one click and sends the reader to the link's address.
// Only addresses kept for this message in the database are ever redirected to, so it can't be
// used to send readers anywhere else. With counting turned off, old links still work but aren't
// counted.
export function clicksRouter({ db, settings }) {
  const router = express.Router();
  const find = db.prepare('SELECT id, url FROM campaign_links WHERE id = ? AND campaign_id = ?');
  const count = db.prepare('UPDATE campaign_links SET clicks = clicks + 1 WHERE id = ?');
  router.get('/:campaign/:link', (req, res) => {
    const campaignId = Number(req.params.campaign);
    const linkId = Number(req.params.link);
    const link = Number.isInteger(campaignId) && Number.isInteger(linkId) ? find.get(linkId, campaignId) : null;
    if (!link) return res.status(404).send(page('Link not found', '<h1>This link doesn’t work</h1><p>It may be from an old email that has been deleted.</p>'));
    if (req.method === 'GET' && settings.general().trackClicks !== false) count.run(link.id);
    res.set('Cache-Control', 'no-store');
    res.redirect(302, link.url);
  });
  return router;
}
