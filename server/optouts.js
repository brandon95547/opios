// Who unsubscribed, remembered after their contact is deleted or gets another address, so an
// import or adding them by hand can't bring them back by accident. Only the address and what they
// left are kept. Once the address is a contact again, the contact holds the choice and the record
// goes. Run these inside a transaction.
import { now } from './db.js';

// Keeps the unsubscribes of these contacts (a JSON array of ids) before they are deleted or renamed.
// Someone who stopped all emails has left every brand they were getting.
export function keepOptOuts(db, contactIds) {
  db.prepare(`INSERT INTO opt_outs (email, unsubscribed_at)
    SELECT c.email, CASE WHEN c.status = 'unsubscribed' THEN COALESCE(c.unsubscribed_at, ?) END FROM contacts c
    WHERE c.id IN (SELECT value FROM json_each(?)) AND (c.status = 'unsubscribed'
      OR EXISTS (SELECT 1 FROM subscriptions s WHERE s.contact_id = c.id AND s.status = 'unsubscribed'))
    ON CONFLICT (email) DO UPDATE SET unsubscribed_at = COALESCE(unsubscribed_at, excluded.unsubscribed_at)`).run(now(), contactIds);
  db.prepare(`INSERT OR IGNORE INTO opt_out_brands (email, brand_id)
    SELECT c.email, s.brand_id FROM contacts c JOIN subscriptions s ON s.contact_id = c.id
    WHERE c.id IN (SELECT value FROM json_each(?)) AND (c.status = 'unsubscribed' OR s.status = 'unsubscribed')`).run(contactIds);
}

// Gives a contact the unsubscribes kept for its address. Returns null when there are none, or
// whether they had stopped all emails.
export function restoreOptOut(db, contactId, email) {
  const kept = db.prepare('SELECT unsubscribed_at FROM opt_outs WHERE email = ?').get(email);
  if (!kept) return null;
  const everything = kept.unsubscribed_at !== null;
  if (everything) {
    db.prepare("UPDATE contacts SET status = 'unsubscribed', unsubscribed_at = ?, updated_at = ? WHERE id = ?")
      .run(kept.unsubscribed_at, now(), contactId);
  }
  db.prepare(`INSERT INTO subscriptions (contact_id, brand_id, status, updated_at)
    SELECT ?, brand_id, 'unsubscribed', ? FROM opt_out_brands WHERE email = ?
    ON CONFLICT (contact_id, brand_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`)
    .run(contactId, now(), email);
  db.prepare('DELETE FROM opt_outs WHERE email = ?').run(email);
  return { everything };
}
