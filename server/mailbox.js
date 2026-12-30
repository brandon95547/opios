// The one client for the account's inbox over IMAP (bounces.js reads bounce emails from it).
// It reads without marking anything as read: the inbox is opened read-only and message bodies
// are fetched with BODY.PEEK[].
import { ImapFlow } from 'imapflow';

// The inbox can be opened: an IMAP server is set and there is a username and password to sign
// in with.
export const mailboxReady = (smtp) => Boolean(smtp?.imapHost && smtp?.user && smtp?.pass);

const DEFAULT_SCAN_DAYS = 30;
const DEFAULT_LIMIT = 500;

// New emails in the inbox, as raw RFC 5322 sources.
// - afterUid: messages after this UID are new. Omitted (or a different uidValidity, as when the
//   mailbox was rebuilt) looks at emails from the last `sinceDays` days instead.
// - maxUid: the highest UID in the mailbox now; save it and pass it as afterUid next time. It is
//   read before fetching, so an email arriving during a check is picked up next time, not lost.
export async function listInbox(smtp, { afterUid = null, uidValidity = null, sinceDays = DEFAULT_SCAN_DAYS, limit = DEFAULT_LIMIT } = {}) {
  const client = new ImapFlow({
    host: smtp.imapHost,
    port: smtp.imapPort,
    secure: smtp.imapSecurity === 'ssl',
    doSTARTTLS: smtp.imapSecurity === 'starttls',
    auth: { user: smtp.user, pass: smtp.pass },
    logger: false,
    disableAutoIdle: true,
    connectionTimeout: 20_000,
    greetingTimeout: 15_000,
    socketTimeout: 60_000,
  });
  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX', { readOnly: true });
    try {
      const box = client.mailbox;
      const currentValidity = Number(box.uidValidity);
      const maxUid = box.exists ? Number(box.uidNext) - 1 : 0;
      const resume = uidValidity !== null && afterUid !== null && Number(uidValidity) === currentValidity;
      let range = '';
      if (resume) {
        if (afterUid < maxUid) range = `${afterUid + 1}:${maxUid}`;
      } else {
        const since = new Date(Date.now() - sinceDays * 24 * 60 * 60 * 1000);
        const found = (await client.search({ since }, { uid: true })) || [];
        range = found.filter((uid) => uid <= maxUid).slice(-limit).join(',');
      }
      const messages = [];
      if (range) {
        // BODY.PEEK[] (source) leaves each email's read state alone.
        for await (const msg of client.fetch(range, { uid: true, source: true }, { uid: true })) {
          messages.push({ uid: Number(msg.uid), source: msg.source });
        }
      }
      messages.sort((a, b) => a.uid - b.uid);
      return { uidValidity: currentValidity, maxUid, messages };
    } finally {
      lock.release();
    }
  } finally {
    if (client.usable) await client.logout().catch(() => {});
    else client.close();
  }
}

// Why reading the inbox failed, in words someone can act on.
export function describeMailboxError(err, smtp = {}) {
  const where = smtp.imapHost ? `${smtp.imapHost}:${smtp.imapPort}` : 'the inbox';
  const reply = String(err?.responseText || err?.response || err?.message || '');
  if (err?.authenticationFailed || err?.serverResponseCode === 'AUTHENTICATIONFAILED' || /AUTHENTICATIONFAILED|invalid credentials|login failed|authentication failed/i.test(reply)) {
    return smtp.provider === 'gmail'
      ? 'Gmail turned down the email address or App Password when reading the inbox. Check that IMAP is turned on in Gmail (Settings › Forwarding and POP/IMAP) and use an App Password.'
      : 'The mail server turned down the username and password for the inbox.';
  }
  const code = err?.code || '';
  if (/^(ECONNECTION|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ESOCKET|EPROTO|ETLS|ERR_TLS|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_)/.test(code) || err?.tlsFailed || /connect|timeout|timed out|greeting/i.test(reply)) {
    return `Couldn’t connect to ${where}. Check the inbox server, port and security setting.`;
  }
  return String(reply || err).slice(0, 500);
}
