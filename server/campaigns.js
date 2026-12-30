// Messages ("campaigns" in the database): written as drafts, tested, then sent to the chosen
// contacts by the sender (sender.js).
import express from 'express';
import { isEmail, normalizeEmail } from '../shared/email.js';
import { SAMPLE_CONTACT, templateHasUpdates } from '../shared/render.js';
import { instantAt, wallClock } from '../shared/schedule.js';
import { getBrand } from './brands.js';
import { now, transaction } from './db.js';
import { cleanAudience, productsFor, readyToSend, resolveAudience, startSending, updatesFor } from './delivery.js';
import { fail, idParam, ids, text } from './http.js';
import { buildMessage, describeError } from './mailer.js';
import { sendNow } from './sender.js';
import { unsubscribeFor } from './settings.js';

const NEW_BODY = '<p>Hi {{first_name|there}},</p><p></p>';

const COUNTS = `COUNT(r.id) AS total,
  COALESCE(SUM(r.status = 'sent'), 0) AS sent,
  COALESCE(SUM(r.status = 'failed'), 0) AS failed,
  COALESCE(SUM(r.status = 'skipped'), 0) AS skipped,
  COALESCE(SUM(r.status IN ('pending', 'sending')), 0) AS waiting`;

// Failed emails worth sending again: not those to an address that has been set aside.
const RETRYABLE = `status = 'failed' AND NOT EXISTS (SELECT 1 FROM contacts c
  WHERE c.id = campaign_recipients.contact_id AND c.bounced_at IS NOT NULL)`;

const cleanIds = (value) => ids(value).slice(0, 50);

export function campaignsRouter({ db, settings, sender }) {
  const router = express.Router();

  const list = () => db.prepare(`
    SELECT c.id, c.subject, c.status, c.template_id, c.brand_id, c.pause_reason, c.schedule_at, c.schedule_repeat, c.schedule_zone, c.schedule_note, c.created_at, c.updated_at, c.started_at, c.finished_at,
      t.name AS template_name, b.name AS brand_name, ${COUNTS}
    FROM campaigns c LEFT JOIN templates t ON t.id = c.template_id LEFT JOIN brands b ON b.id = c.brand_id
    LEFT JOIN campaign_recipients r ON r.campaign_id = c.id
    GROUP BY c.id ORDER BY COALESCE(c.started_at, c.updated_at) DESC, c.id DESC`).all();

  function get(id) {
    const c = db.prepare(`SELECT c.*, t.name AS template_name, t.html AS current_template_html, b.name AS brand_name, ${COUNTS}
      FROM campaigns c LEFT JOIN templates t ON t.id = c.template_id LEFT JOIN brands b ON b.id = c.brand_id
      LEFT JOIN campaign_recipients r ON r.campaign_id = c.id
      WHERE c.id = ? GROUP BY c.id`).get(id);
    if (!c) fail(404, 'That message no longer exists.');
    const { current_template_html: current, ...rest } = c;
    return {
      ...rest,
      retryable: db.prepare(`SELECT COUNT(*) AS n FROM campaign_recipients WHERE campaign_id = ? AND ${RETRYABLE}`).get(id).n,
      audience: cleanAudience(JSON.parse(c.audience)),
      update_ids: JSON.parse(c.update_ids || '[]'),
      template_html: c.template_html ?? current ?? null,
    };
  }

  const draft = (id) => {
    const c = get(id);
    if (c.status !== 'draft') fail(409, 'This message has been sent, so it can’t be changed. Duplicate it to send it again.');
    return c;
  };
  const unscheduled = (id) => {
    const c = draft(id);
    if (c.schedule_at) fail(409, 'This message is scheduled. Cancel the schedule first.');
    return c;
  };

  router.get('/campaigns', (req, res) => res.json(list()));

  // A new draft: the brand asked for, or the last message's, or the first; the template the
  // brand's last message used, or one made for the brand, or else the first.
  router.post('/campaigns', (req, res) => {
    const brandId = (getBrand(db, Number(req.body?.brand_id)) || db.prepare('SELECT b.id FROM campaigns c JOIN brands b ON b.id = c.brand_id ORDER BY c.id DESC LIMIT 1').get()
      || db.prepare('SELECT id FROM brands ORDER BY name COLLATE NOCASE LIMIT 1').get())?.id ?? null;
    const template = db.prepare('SELECT t.id FROM campaigns c JOIN templates t ON t.id = c.template_id WHERE c.brand_id IS ? ORDER BY c.id DESC LIMIT 1').get(brandId)
      || db.prepare('SELECT id FROM templates WHERE brand_id = ? ORDER BY updated_at DESC LIMIT 1').get(brandId)
      || db.prepare('SELECT t.id FROM campaigns c JOIN templates t ON t.id = c.template_id ORDER BY c.id DESC LIMIT 1').get()
      || db.prepare('SELECT id FROM templates ORDER BY id LIMIT 1').get();
    const { lastInsertRowid } = db.prepare(`INSERT INTO campaigns (subject, template_id, brand_id, body_html, created_at, updated_at)
      VALUES ('', ?, ?, ?, ?, ?)`).run(template?.id ?? null, brandId, NEW_BODY, now(), now());
    res.status(201).json(get(Number(lastInsertRowid)));
  });

  router.post('/campaigns/audience', (req, res) => res.json({ count: resolveAudience(db, req.body?.audience, Number(req.body?.brand_id) || null).length }));

  // A test email to one address, of the message as it is on screen (saved or not).
  router.post('/campaigns/test', async (req, res) => {
    const to = normalizeEmail(req.body?.to);
    if (!isEmail(to)) fail(400, 'Enter the email address to send the test to.');
    const smtp = settings.smtp();
    if (!settings.smtpReady(smtp)) fail(400, 'Set up the email account in Settings first.');
    const template = db.prepare('SELECT html, design FROM templates WHERE id = ?').get(Number(req.body?.template_id));
    const general = settings.general();
    const brand = getBrand(db, Number(req.body?.brand_id));
    const contact = db.prepare('SELECT email, first_name, last_name FROM contacts WHERE email = ?').get(to) || { ...SAMPLE_CONTACT, email: to };
    const updates = updatesFor(db, { brandId: brand?.id, mode: req.body?.updates_mode, ids: cleanIds(req.body?.update_ids) }, template, general);
    const message = buildMessage({
      smtp,
      general,
      brand,
      message: {
        subject: `[Test] ${text(req.body?.subject, 300) || '(no subject)'}`,
        preheader: text(req.body?.preheader, 300),
        bodyHtml: String(req.body?.body_html ?? ''),
        templateHtml: template?.html,
        updatesHtml: updates.html,
        productsHtml: productsFor(db, brand?.id, template),
      },
      contact,
      unsubscribe: unsubscribeFor(general, smtp, 'test', brand),
    });
    try {
      await sendNow(smtp, message);
    } catch (err) {
      fail(502, describeError(err, smtp));
    }
    res.json({ ok: true });
  });

  router.get('/campaigns/:id', (req, res) => {
    const c = get(idParam(req));
    const recipients = c.status === 'draft' ? [] : db.prepare(
      'SELECT id, email, status, error, sent_at FROM campaign_recipients WHERE campaign_id = ? ORDER BY id',
    ).all(c.id);
    const links = c.status === 'draft' ? [] : db.prepare(
      'SELECT id, url, label, clicks FROM campaign_links WHERE campaign_id = ? ORDER BY id',
    ).all(c.id);
    res.json({ ...c, recipients, links });
  });

  router.put('/campaigns/:id', (req, res) => {
    const c = unscheduled(idParam(req));
    const b = req.body || {};
    const templateId = b.template_id == null ? c.template_id : Number(b.template_id) || null;
    if (templateId && !db.prepare('SELECT 1 FROM templates WHERE id = ?').get(templateId)) fail(404, 'That template no longer exists.');
    const brandId = b.brand_id === undefined ? c.brand_id : Number(b.brand_id) || null;
    if (brandId && !getBrand(db, brandId)) fail(404, 'That brand no longer exists.');
    db.prepare(`UPDATE campaigns SET subject = ?, preheader = ?, template_id = ?, brand_id = ?, body_html = ?, audience = ?,
      updates_mode = ?, update_ids = ?, updated_at = ? WHERE id = ?`).run(
      text(b.subject ?? c.subject, 300).replace(/[\r\n]+/g, ' '),
      text(b.preheader ?? c.preheader, 300).replace(/[\r\n]+/g, ' '),
      templateId,
      brandId,
      String(b.body_html ?? c.body_html).slice(0, 1_000_000),
      JSON.stringify(cleanAudience(b.audience ?? c.audience)),
      (b.updates_mode ?? c.updates_mode) === 'pick' ? 'pick' : 'auto',
      JSON.stringify(b.update_ids === undefined ? c.update_ids : cleanIds(b.update_ids)),
      now(),
      c.id,
    );
    res.json(get(c.id));
  });

  router.delete('/campaigns/:id', (req, res) => {
    const c = get(idParam(req));
    if (c.status === 'sending') fail(409, 'Stop sending this message before deleting it.');
    db.prepare('DELETE FROM campaigns WHERE id = ?').run(c.id);
    res.json({ ok: true });
  });

  // A new draft with the same subject, message, template, recipients and product updates.
  router.post('/campaigns/:id/duplicate', (req, res) => {
    const c = get(idParam(req));
    const templateId = c.template_id && db.prepare('SELECT 1 FROM templates WHERE id = ?').get(c.template_id) ? c.template_id : null;
    const brandId = getBrand(db, c.brand_id)?.id ?? null;
    // A message that has gone out carries updates that now count as sent, so automatic mode would
    // leave them out: the copy picks the ones it carried, less any since taken back to draft.
    const carried = db.prepare(`SELECT u.id, u.status FROM campaign_updates cu JOIN updates u ON u.id = cu.update_id
      WHERE cu.campaign_id = ? ORDER BY cu.position`).all(c.id);
    const mode = carried.length ? 'pick' : c.updates_mode;
    const chosen = carried.length ? carried.filter((u) => u.status === 'published').map((u) => u.id) : c.update_ids;
    const { lastInsertRowid } = db.prepare(`INSERT INTO campaigns (subject, preheader, template_id, brand_id, body_html, audience, updates_mode, update_ids, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(c.subject, c.preheader, templateId, brandId, c.body_html, JSON.stringify(c.audience), mode, JSON.stringify(chosen), now(), now());
    res.status(201).json(get(Number(lastInsertRowid)));
  });

  router.post('/campaigns/:id/send', (req, res) => {
    const c = unscheduled(idParam(req));
    transaction(db, () => startSending(db, settings, c, readyToSend(db, settings, c)));
    sender.kick();
    res.json(get(c.id));
  });

  // Sends a draft later: once, or every week at the same day and clock time (scheduler.js). The
  // time zone is the one in Settings, or else the browser's.
  router.put('/campaigns/:id/schedule', (req, res) => {
    const c = unscheduled(idParam(req));
    const { date, time, repeat } = req.body || {};
    const zone = settings.general().timeZone || text(req.body?.time_zone, 60) || 'UTC';
    let at = null;
    try {
      if (/^\d{4}-\d{2}-\d{2}$/.test(date) && /^([01]\d|2[0-3]):[0-5]\d$/.test(time)) at = instantAt(date, time, zone);
    } catch { /* not a real day, or not a time zone */ }
    if (!at || wallClock(at, zone).date !== date) fail(400, 'Choose the day and time to send it.');
    if (at <= new Date()) fail(400, 'Choose a time that hasn’t passed.');
    const weekly = repeat === 'weekly';
    const { template } = readyToSend(db, settings, c);
    if (weekly && !templateHasUpdates(template.html)) fail(400, 'A weekly message sends each week’s new updates, so its template needs a place for them.');
    db.prepare('UPDATE campaigns SET schedule_at = ?, schedule_repeat = ?, schedule_time = ?, schedule_zone = ?, schedule_note = NULL, updated_at = ? WHERE id = ?')
      .run(at.toISOString(), weekly ? 'weekly' : '', time, zone, now(), c.id);
    res.json(get(c.id));
  });

  router.delete('/campaigns/:id/schedule', (req, res) => {
    const c = draft(idParam(req));
    db.prepare('UPDATE campaigns SET schedule_at = NULL, schedule_note = NULL, updated_at = ? WHERE id = ?').run(now(), c.id);
    res.json(get(c.id));
  });

  // Stops a message part way. Who has it, has it; the rest are marked as not sent.
  router.post('/campaigns/:id/cancel', (req, res) => {
    const c = get(idParam(req));
    if (!['sending', 'paused'].includes(c.status)) fail(409, 'This message isn’t being sent.');
    transaction(db, () => {
      db.prepare("UPDATE campaigns SET status = 'cancelled', finished_at = ?, updated_at = ? WHERE id = ?").run(now(), now(), c.id);
      db.prepare("UPDATE campaign_recipients SET status = 'skipped', error = 'Sending was stopped.' WHERE campaign_id = ? AND status = 'pending'").run(c.id);
    });
    res.json(get(c.id));
  });

  router.post('/campaigns/:id/resume', (req, res) => {
    const c = get(idParam(req));
    if (c.status !== 'paused') fail(409, 'This message isn’t paused.');
    if (!settings.smtpReady()) fail(400, 'Set up the email account in Settings first.');
    db.prepare("UPDATE campaigns SET status = 'sending', pause_reason = NULL, updated_at = ? WHERE id = ?").run(now(), c.id);
    sender.kick();
    res.json(get(c.id));
  });

  // Sends the ones that failed again, for instance after fixing a typo in an address.
  router.post('/campaigns/:id/retry', (req, res) => {
    const c = get(idParam(req));
    if (!['sent', 'cancelled', 'paused'].includes(c.status)) fail(409, 'Wait until this message has finished sending.');
    if (!settings.smtpReady()) fail(400, 'Set up the email account in Settings first.');
    transaction(db, () => {
      const { changes } = db.prepare(`UPDATE campaign_recipients SET status = 'pending', error = NULL WHERE campaign_id = ? AND ${RETRYABLE}`).run(c.id);
      if (!changes) fail(400, 'Nothing failed, so there is nothing to send again.');
      db.prepare("UPDATE campaigns SET status = 'sending', pause_reason = NULL, finished_at = NULL, updated_at = ? WHERE id = ?").run(now(), c.id);
    });
    sender.kick();
    res.json(get(c.id));
  });

  return router;
}
