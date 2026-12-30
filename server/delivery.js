// What it takes for a message to start going out, the same whether someone presses Send or its
// scheduled time arrives (scheduler.js).
import { templateHasProducts, templateHasUpdates } from '../shared/render.js';
import { renderUpdatesHtml, selectUpdates } from '../shared/updates.js';
import { pickProducts, renderProductsHtml } from '../shared/products.js';
import { productsOptions, updatesOptions } from '../shared/design.js';
import { getBrand, listBrands, updateCandidates } from './brands.js';
import { now } from './db.js';
import { fail, ids } from './http.js';
import { linkTrackingOn } from './links.js';

// Who a message goes to: everyone subscribed, the subscribed people on some lists, or people
// picked one by one. A brand's message goes only to people subscribed to that brand.
export function cleanAudience(a) {
  const type = ['all', 'lists', 'contacts'].includes(a?.type) ? a.type : 'all';
  return { type, listIds: type === 'lists' ? ids(a.listIds) : [], contactIds: type === 'contacts' ? ids(a.contactIds) : [] };
}

export function resolveAudience(db, audience, brandId = null) {
  const a = cleanAudience(audience);
  const subscribed = `c.status = 'subscribed' AND c.bounced_at IS NULL AND (:brand IS NULL OR EXISTS (SELECT 1 FROM subscriptions s
    WHERE s.contact_id = c.id AND s.brand_id = :brand AND s.status = 'subscribed'))`;
  const brand = brandId || null;
  if (a.type === 'all') return db.prepare(`SELECT c.id, c.email FROM contacts c WHERE ${subscribed} ORDER BY c.id`).all({ brand });
  if (a.type === 'lists') {
    return db.prepare(`SELECT DISTINCT c.id, c.email FROM contacts c JOIN contact_lists cl ON cl.contact_id = c.id
      WHERE ${subscribed} AND cl.list_id IN (SELECT value FROM json_each(:ids)) ORDER BY c.id`).all({ brand, ids: JSON.stringify(a.listIds) });
  }
  return db.prepare(`SELECT c.id, c.email FROM contacts c WHERE ${subscribed} AND c.id IN (SELECT value FROM json_each(:ids)) ORDER BY c.id`)
    .all({ brand, ids: JSON.stringify(a.contactIds) });
}

// The updates a message carries, and their HTML, for its brand and template: the newest ones no
// earlier newsletter of the brand carried (automatic), or the ones chosen, in order.
export function updatesFor(db, { brandId, mode, ids: chosen }, template, general) {
  if (!brandId || !templateHasUpdates(template?.html)) return { list: [], html: '' };
  const brand = getBrand(db, brandId);
  const options = updatesOptions(template.design ? JSON.parse(template.design) : null, brand);
  const list = selectUpdates(updateCandidates(db, brandId), { mode, ids: chosen, limit: options.limit });
  return { list, html: renderUpdatesHtml(list, { ...options, timeZone: general.timeZone }) };
}

// The brand's products as the template's Products block shows them.
export function productsFor(db, brandId, template) {
  if (!brandId || !templateHasProducts(template?.html)) return '';
  const brand = listBrands(db).find((b) => b.id === brandId);
  const options = productsOptions(template.design ? JSON.parse(template.design) : null, brand);
  return renderProductsHtml(pickProducts(brand?.products || [], options.productIds), options);
}

const hasWords = (html) => /<img\b/i.test(html) || String(html).replace(/<[^>]+>/g, '').replace(/&nbsp;|\s/g, '') !== '';

// Everything a message needs before it can go, or an error saying what is missing. `message` is a
// campaign as the database has it, with audience and update_ids read from their JSON.
export function readyToSend(db, settings, message) {
  if (!message.subject.trim()) fail(400, 'Give the message a subject.');
  if (!hasWords(message.body_html)) fail(400, 'The message is empty.');
  const template = message.template_id && db.prepare('SELECT html, design FROM templates WHERE id = ?').get(message.template_id);
  if (!template) fail(400, 'Choose a template for this message.');
  if (!message.brand_id && db.prepare('SELECT 1 FROM brands').get()) fail(400, 'Choose the brand this message is from.');
  if (!settings.smtpReady()) fail(400, 'Set up the email account in Settings first.');
  const people = resolveAudience(db, message.audience, message.brand_id);
  if (!people.length) fail(400, 'No subscribed contacts match the recipients you chose.');
  const updates = updatesFor(db, { brandId: message.brand_id, mode: message.updates_mode, ids: message.update_ids }, template, settings.general());
  return { template, people, updates };
}

// Puts a ready message in the sending queue. The template and updates are fixed here: what the
// report shows is what went out. Call it inside a transaction, then sender.kick().
export function startSending(db, settings, message, { template, people, updates }) {
  const add = db.prepare('INSERT OR IGNORE INTO campaign_recipients (campaign_id, contact_id, email) VALUES (?, ?, ?)');
  for (const p of people) add.run(message.id, p.id, p.email);
  const carry = db.prepare('INSERT OR IGNORE INTO campaign_updates (campaign_id, update_id, position) VALUES (?, ?, ?)');
  updates.list.forEach((u, i) => carry.run(message.id, u.id, i));
  db.prepare(`UPDATE campaigns SET status = 'sending', template_html = ?, updates_html = ?, products_html = ?, link_tracking = ?,
    schedule_at = NULL, schedule_note = NULL, started_at = ?, updated_at = ? WHERE id = ?`)
    .run(template.html, updates.html, productsFor(db, message.brand_id, template), linkTrackingOn(settings.general()) ? 1 : 0, now(), now(), message.id);
}
