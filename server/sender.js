// Sends messages in the background, one email at a time at the speed set in Settings, so a long
// list never trips the email account's limits. It picks up where it left off after a restart.
import { now } from './db.js';
import { createTransport, buildMessage, isAccountProblem, isDeadAddress, describeError } from './mailer.js';
import { linkTrackingOn } from './links.js';
import { publicBase, unsubscribeFor } from './settings.js';

export function createSender({ db, settings, log = console }) {
  const q = {
    nextCampaign: db.prepare("SELECT * FROM campaigns WHERE status = 'sending' ORDER BY started_at, id LIMIT 1"),
    nextRecipient: db.prepare(`
      SELECT r.id, COALESCE(c.email, r.email) AS email, c.first_name, c.last_name, c.status AS contact_status, c.token, c.id AS contact_id, c.bounced_at,
        (SELECT s.status FROM subscriptions s WHERE s.contact_id = c.id AND s.brand_id = ?) AS brand_status
      FROM campaign_recipients r LEFT JOIN contacts c ON c.id = r.contact_id
      WHERE r.campaign_id = ? AND r.status = 'pending' ORDER BY r.id LIMIT 1`),
    brand: db.prepare('SELECT * FROM brands WHERE id = ?'),
    mark: db.prepare('UPDATE campaign_recipients SET status = ?, error = ?, sent_at = ? WHERE id = ?'),
    setAside: db.prepare('UPDATE contacts SET bounced_at = ?, bounce_reason = ?, updated_at = ? WHERE id = ?'),
    finish: db.prepare("UPDATE campaigns SET status = 'sent', finished_at = ?, updated_at = ? WHERE id = ? AND status = 'sending'"),
    pause: db.prepare("UPDATE campaigns SET status = 'paused', pause_reason = ?, updated_at = ? WHERE id = ? AND status = 'sending'"),
    findLink: db.prepare('SELECT id, label FROM campaign_links WHERE campaign_id = ? AND url = ?'),
    addLink: db.prepare('INSERT INTO campaign_links (campaign_id, url, label) VALUES (?, ?, ?)'),
    setLinkLabel: db.prepare('UPDATE campaign_links SET label = ? WHERE id = ?'),
  };

  // The address a link in this message is sent through, or null when clicks aren't counted. The
  // same address always gets the same link row, so everyone's clicks add up to one count, with
  // no contact or token in the address. Links back into Opios itself (unsubscribe, say) stay as
  // they are.
  function linkTracker(campaign) {
    const general = settings.general();
    if (!linkTrackingOn(general)) return null;
    const base = publicBase(general.publicUrl);
    return (url, label) => {
      if (url === base || url.startsWith(`${base}/`) || url.startsWith(`${base}?`) || url.startsWith(`${base}#`)) return null;
      const found = q.findLink.get(campaign.id, url);
      if (found) {
        if (!found.label && label) q.setLinkLabel.run(label, found.id);
        return `${base}/c/${campaign.id}/${found.id}`;
      }
      const id = Number(q.addLink.run(campaign.id, url, label || '').lastInsertRowid);
      return `${base}/c/${campaign.id}/${id}`;
    };
  }

  // An email that was going out when the app stopped may or may not have arrived. It is marked
  // failed, with that said, rather than sent a second time.
  db.prepare("UPDATE campaign_recipients SET status = 'failed', error = ? WHERE status = 'sending'")
    .run('Opios stopped while this email was being sent, so it may or may not have arrived.');

  let transport = null;
  let transportFor = '';
  let running = null;
  let stopped = false;
  let wake = null;

  // One connection is kept open while a message goes out, and opened again if Settings change.
  function connection(smtp) {
    const key = JSON.stringify([smtp.host, smtp.port, smtp.security, smtp.user, smtp.pass]);
    if (!transport || key !== transportFor) {
      transport?.close();
      transport = createTransport(smtp, { pool: true });
      transportFor = key;
    }
    return transport;
  }
  function disconnect() {
    transport?.close();
    transport = null;
    transportFor = '';
  }

  const pauseFor = (ms) => new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    wake = () => { clearTimeout(timer); resolve(); };
  });

  async function sendNext() {
    const campaign = q.nextCampaign.get();
    if (!campaign) return false;
    const r = q.nextRecipient.get(campaign.brand_id, campaign.id);
    if (!r) {
      q.finish.run(now(), now(), campaign.id);
      return true;
    }
    if (!r.token) {
      q.mark.run('skipped', 'The contact was deleted before this was sent.', null, r.id);
      return true;
    }
    if (r.contact_status !== 'subscribed' || (campaign.brand_id && r.brand_status !== 'subscribed')) {
      q.mark.run('skipped', 'Unsubscribed before this was sent.', null, r.id);
      return true;
    }
    if (r.bounced_at) {
      q.mark.run('skipped', 'This address doesn’t exist, so it has been set aside.', null, r.id);
      return true;
    }
    const brand = campaign.brand_id ? q.brand.get(campaign.brand_id) || null : null;
    const smtp = settings.smtp();
    if (!settings.smtpReady(smtp)) {
      q.pause.run('The email account in Settings isn’t set up.', now(), campaign.id);
      return true;
    }
    const general = settings.general();
    q.mark.run('sending', null, null, r.id);
    try {
      await connection(smtp).sendMail(buildMessage({
        smtp,
        general,
        brand,
        message: { subject: campaign.subject, preheader: campaign.preheader, bodyHtml: campaign.body_html, templateHtml: campaign.template_html, updatesHtml: campaign.updates_html, productsHtml: campaign.products_html },
        contact: { email: r.email, first_name: r.first_name, last_name: r.last_name },
        unsubscribe: unsubscribeFor(general, smtp, r.token, brand),
        trackLink: linkTracker(campaign),
      }));
      q.mark.run('sent', null, now(), r.id);
    } catch (err) {
      if (isAccountProblem(err)) {
        // Every email after this one would fail the same way: stop, and say why.
        q.mark.run('pending', null, null, r.id);
        q.pause.run(describeError(err, smtp), now(), campaign.id);
        disconnect();
        return true;
      }
      const reason = describeError(err, smtp);
      if (isDeadAddress(err)) {
        q.setAside.run(now(), reason, now(), r.contact_id);
        q.mark.run('failed', `This address doesn’t exist, so it has been set aside. ${reason}`, null, r.id);
      } else q.mark.run('failed', reason, null, r.id);
    }
    await pauseFor(60_000 / Math.max(1, general.ratePerMinute));
    return true;
  }

  async function loop() {
    try {
      while (!stopped && await sendNext());
    } catch (err) {
      log.error('Sending stopped:', err);
    } finally {
      disconnect();
      wake = null;
      running = null;
    }
  }

  return {
    // Starts sending if there is anything to send and it isn't already going.
    kick() {
      if (!running && !stopped) running = loop();
      return running;
    },
    // Resolves once nothing is left to send (for tests).
    idle: () => running || Promise.resolve(),
    async stop() {
      stopped = true;
      wake?.();
      await running;
    },
  };
}

// One email straight away, outside the queue: a test send, or the Settings check.
export async function sendNow(smtp, message) {
  const transport = createTransport(smtp);
  try {
    return await transport.sendMail(message);
  } finally {
    transport.close();
  }
}

export async function verifyAccount(smtp) {
  const transport = createTransport(smtp);
  try {
    await transport.verify();
  } finally {
    transport.close();
  }
}
