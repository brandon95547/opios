// Bounce emails that come back after sending. Gmail often accepts an address while sending and
// later emails back that it doesn't exist (a delivery status notification). Opios reads those
// from the inbox (mailbox.js), sets the contact aside the same way as a refusal while sending,
// and remembers the last email it looked at so each one is read once. A contact is only set
// aside when the bounce names an address Opios can't deliver to: permanent failures for a
// missing mailbox, not delays, full mailboxes or spam blocks.
import PostalMime from 'postal-mime';
import { now } from './db.js';
import { isEmail, normalizeEmail } from '../shared/email.js';
import { isDeadReply } from './mailer.js';
import { listInbox, mailboxReady, describeMailboxError } from './mailbox.js';

const MAX_REASON = 300;
const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();

function header(parsed, name) {
  const want = name.toLowerCase();
  const line = (parsed.headers || []).find((h) => String(h.originalKey || h.key || '').toLowerCase() === want);
  return line ? String(line.value ?? '') : '';
}

const contentName = (value) => String(value || '').toLowerCase().split(';')[0].trim();

// A message/delivery-status part: header blocks separated by blank lines (RFC 3464). Each block
// is a list of "Name: value" fields, folded lines joined back on.
function statusBlocks(text) {
  return String(text).replace(/\r\n?/g, '\n').split(/\n[ \t]*\n/).map((block) => {
    const fields = new Map();
    let last = null;
    for (const line of block.split('\n')) {
      if (!line.trim()) continue;
      if (/^[ \t]/.test(line) && last) {
        fields.set(last, `${fields.get(last)} ${line.trim()}`);
        continue;
      }
      const at = line.indexOf(':');
      if (at <= 0) continue;
      last = line.slice(0, at).trim().toLowerCase();
      fields.set(last, line.slice(at + 1).trim());
    }
    return fields;
  }).filter((fields) => fields.size > 0);
}

function addressFrom(value) {
  const raw = clean(value);
  const afterType = raw.includes(';') ? raw.slice(raw.indexOf(';') + 1) : raw.replace(/^rfc822\s+/i, '');
  const word = afterType.replace(/[<>]/g, '').split(/[\s,]+/).find((part) => part.includes('@'));
  const email = normalizeEmail(word || '');
  return isEmail(email) ? email : '';
}

const statusOf = (value) => /\b([245]\.\d{1,3}\.\d{1,3})\b/.exec(String(value || ''))?.[1] || '';

// A server's reply as it reads: "smtp; 550 5.1.1 ..." loses its type prefix.
const diagnosticText = (value) => clean(value).replace(/^[a-z][a-z0-9-]*\s*;\s*/i, '');

function reasonFor(diagnostic, status, plainText) {
  const answer = clean(diagnostic);
  if (answer) return answer.slice(0, MAX_REASON);
  // A line with the server's reply or the reason reads better than a bare heading.
  const lines = String(plainText || '').split(/\r?\n/).map(clean).filter(Boolean);
  const line = lines.find((l) => /\b5\d\d\b|\b[45]\.\d{1,3}\.\d{1,3}\b|address not found|couldn[’']?t be found|does not exist|user unknown|no such|mailbox (full|not found)/i.test(l));
  if (line) return line.replace(/^<[^>]+>:\s*/, '').slice(0, MAX_REASON);
  return status ? `Rejected with status ${status}.` : 'The mail server returned this email as undeliverable.';
}

// What a raw email says about addresses that failed for good: a list of
// { address, status, reason }. Empty when the email isn't a bounce Opios should act on.
//
// Reads the standard delivery status notification (multipart/report with a
// message/delivery-status part) that Gmail and other mail servers send. When a server sends only
// a note with the X-Failed-Recipients header, that is used instead, but only from a mail delivery
// address and only when the message reports a permanent failure.
export async function parseBounce(source) {
  const parsed = await PostalMime.parse(source);
  const plainText = String(parsed.text || '');
  const failures = [];
  const statusParts = (parsed.attachments || [])
    .filter((part) => contentName(part.mimeType) === 'message/delivery-status');
  for (const part of statusParts) {
    for (const fields of statusBlocks(Buffer.from(part.content).toString('utf8'))) {
      const recipient = fields.get('final-recipient') || fields.get('original-recipient');
      if (!recipient) continue;
      const address = addressFrom(recipient);
      if (!address) continue;
      const action = clean(fields.get('action')).toLowerCase();
      if (action && action !== 'failed') continue;
      const diagnostic = diagnosticText(fields.get('diagnostic-code'));
      const status = statusOf(fields.get('status')) || statusOf(diagnostic);
      if (status && !status.startsWith('5.')) continue;
      if (status) {
        if (!isDeadReply(status, `${diagnostic} ${plainText}`)) continue;
      } else if (action !== 'failed' || !isDeadReply(null, `${diagnostic} ${plainText}`)) continue;
      failures.push({ address, status, reason: reasonFor(diagnostic, status, plainText) });
    }
  }
  if (statusParts.length) return { bounce: true, failures: unique(failures) };

  // A bounce without a delivery-status part: the address is in X-Failed-Recipients.
  const listed = header(parsed, 'x-failed-recipients');
  const from = header(parsed, 'from');
  if (!listed || !/mailer-daemon|postmaster|mail-daemon|mail delivery/i.test(from)) return { bounce: false, failures: [] };
  const subject = header(parsed, 'subject');
  const words = `${subject}\n${plainText}`;
  if (/delayed|delay notification|will (retry|try again)|still trying|temporar|being retried/i.test(words)) return { bounce: true, failures: [] };
  const status = statusOf(plainText);
  const dead = status ? (status.startsWith('5.') && isDeadReply(status, plainText)) : isDeadReply(null, plainText);
  if (!dead) return { bounce: true, failures: [] };
  const reason = reasonFor('', status, plainText);
  const addresses = listed.split(/[,;]/).map(addressFrom).filter(Boolean);
  return { bounce: true, failures: unique(addresses.map((address) => ({ address, status, reason }))) };
}

function unique(failures) {
  const seen = new Set();
  return failures.filter((f) => (seen.has(f.address) ? false : seen.add(f.address)));
}

const mailboxKey = (smtp) => `${smtp.imapHost}|${smtp.imapPort}|${smtp.user}`;

// Checks the inbox for bounce emails in the background every few minutes, and on demand from
// Settings. Each bounce email is read once: the mailbox's UID and UIDVALIDITY are kept in
// settings, and the first check of a mailbox looks at the last 30 days.
export function createBounceChecker({
  db, settings, log = console, list = listInbox,
  firstDelayMs = 5_000, everyMs = 5 * 60_000,
} = {}) {
  const findContact = db.prepare('SELECT id, bounced_at FROM contacts WHERE email = ?');
  const setAside = db.prepare('UPDATE contacts SET bounced_at = ?, bounce_reason = ?, updated_at = ? WHERE id = ?');
  let running = null;
  let timer = null;
  let stopped = false;

  function status() {
    const smtp = settings.smtp();
    const state = settings.bounceState();
    return {
      enabled: smtp.readBounces !== false,
      ready: mailboxReady(smtp),
      lastCheckedAt: state.lastCheckedAt || null,
      lastError: state.lastError || null,
      lastSetAside: state.lastSetAside || 0,
    };
  }

  async function run() {
    const smtp = settings.smtp();
    if (smtp.readBounces === false) return { skipped: 'off', checked: 0, bounces: 0, setAside: 0 };
    if (!mailboxReady(smtp)) return { skipped: 'not-ready', checked: 0, bounces: 0, setAside: 0 };
    const state = settings.bounceState();
    const key = mailboxKey(smtp);
    const sameMailbox = state.mailbox === key;
    let listed;
    try {
      listed = await list(smtp, {
        afterUid: sameMailbox ? state.lastUid ?? null : null,
        uidValidity: sameMailbox ? state.uidValidity ?? null : null,
      });
    } catch (err) {
      const message = describeMailboxError(err, smtp);
      // A mailbox that can't be reached yet starts from scratch once it can be.
      settings.saveBounceState(sameMailbox
        ? { mailbox: key, lastCheckedAt: now(), lastError: message }
        : { mailbox: key, uidValidity: null, lastUid: null, lastCheckedAt: now(), lastError: message });
      log.error('Reading bounce emails:', err);
      return { error: message, checked: 0, bounces: 0, setAside: 0 };
    }
    let bounces = 0;
    let setAsideCount = 0;
    for (const message of listed.messages) {
      try {
        const found = await parseBounce(message.source);
        if (!found.bounce) continue;
        bounces += 1;
        for (const failure of found.failures) {
          const contact = findContact.get(failure.address);
          if (!contact || contact.bounced_at) continue;
          const at = now();
          setAside.run(at, failure.reason, at, contact.id);
          setAsideCount += 1;
        }
      } catch (err) {
        // One email that can't be read is skipped; the rest of the inbox still counts.
        log.error(`Reading email ${message.uid} from the inbox:`, err);
      }
    }
    settings.saveBounceState({
      mailbox: key,
      uidValidity: listed.uidValidity,
      lastUid: listed.maxUid,
      lastCheckedAt: now(),
      lastError: null,
      lastSetAside: setAsideCount,
    });
    return { checked: listed.messages.length, bounces, setAside: setAsideCount };
  }

  // One check at a time: a request from Settings joins a check already running.
  function checkNow() {
    if (running) return running;
    running = run().finally(() => { running = null; });
    return running;
  }

  function schedule(ms) {
    timer = setTimeout(async () => {
      if (stopped) return;
      const smtp = settings.smtp();
      if (smtp.readBounces !== false && mailboxReady(smtp)) {
        await checkNow().catch((err) => log.error('Reading bounce emails:', err));
      }
      if (!stopped) schedule(everyMs);
    }, ms);
    timer.unref?.();
  }

  return {
    status,
    checkNow,
    start() {
      stopped = false;
      schedule(firstDelayMs);
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      if (running) await running.catch(() => {});
    },
  };
}
