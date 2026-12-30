// Settings: the email account messages are sent from, and the newsletter's own details. The
// account password is kept encrypted (secrets.js) and never sent back to the browser.
import { PROVIDERS, SECURITY } from '../shared/providers.js';
import { isEmail, normalizeEmail } from '../shared/email.js';
import { encrypt, decrypt } from './secrets.js';
import { fail, text } from './http.js';

const DEFAULT_SMTP = {
  provider: 'gmail', host: PROVIDERS.gmail.host, port: PROVIDERS.gmail.port, security: PROVIDERS.gmail.security,
  user: '', passSealed: '', fromName: '', fromEmail: '', replyTo: '',
  imapHost: '', imapPort: 993, imapSecurity: 'ssl',
  readBounces: true,
};
const DEFAULT_GENERAL = { orgName: '', address: '', publicUrl: '', ratePerMinute: 20, timeZone: '', trackClicks: true };
// Where the last inbox check stopped (bounces.js), and how it went.
const DEFAULT_BOUNCE_STATE = { mailbox: '', uidValidity: null, lastUid: null, lastCheckedAt: null, lastError: null, lastSetAside: 0 };

const validTimeZone = (zone) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

const oneLine = (value, max) => text(value, max).replace(/[\r\n]+/g, ' ');

// A web address recipients can reach, or '' for one only this computer can (localhost and the like).
export function publicBase(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return '';
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (/^(localhost|0\.0\.0\.0|::1?|127(\.\d+){3})$/i.test(host) || host.endsWith('.localhost') || host.endsWith('.local')) return '';
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '';
  }
}

export function createSettings(db, key) {
  const read = (name, defaults) => {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(name);
    return { ...defaults, ...(row ? JSON.parse(row.value) : {}) };
  };
  const write = (name, value) => db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(name, JSON.stringify(value));

  // Older saves may not carry the inbox settings: the provider's IMAP server fills them in.
  function withInbox(saved) {
    const imap = (PROVIDERS[saved.provider] || PROVIDERS.other).imap;
    return {
      ...saved,
      imapHost: saved.imapHost || imap.host,
      imapPort: Number(saved.imapPort) || imap.port,
      imapSecurity: saved.imapSecurity in SECURITY ? saved.imapSecurity : imap.security,
      readBounces: saved.readBounces !== false,
    };
  }

  // The account as the mailer needs it, password included.
  function smtp() {
    const { passSealed, ...rest } = read('smtp', DEFAULT_SMTP);
    return {
      ...withInbox(rest),
      pass: passSealed ? decrypt(key, passSealed) : '',
      passUnreadable: Boolean(passSealed) && decrypt(key, passSealed) === null,
    };
  }

  // The account as the Settings page shows it.
  function smtpForBrowser() {
    const { pass, passUnreadable, ...rest } = smtp();
    return { ...rest, hasPassword: Boolean(pass), passUnreadable };
  }

  const general = () => read('general', DEFAULT_GENERAL);

  // Checks what the Settings page sent. An empty password keeps the saved one.
  function cleanSmtp(input) {
    const provider = input?.provider in PROVIDERS ? input.provider : 'other';
    const host = text(input?.host, 253).toLowerCase();
    if (!host || !/^[a-z0-9.-]+$/.test(host)) fail(400, 'Enter the mail server’s address, such as smtp.example.com.');
    const port = Number(input?.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) fail(400, 'The port is a number from 1 to 65535.');
    const security = input?.security in SECURITY ? input.security : 'starttls';
    const fromEmail = normalizeEmail(input?.fromEmail);
    if (!isEmail(fromEmail)) fail(400, 'Enter the email address messages come from.');
    const replyTo = normalizeEmail(input?.replyTo);
    if (replyTo && !isEmail(replyTo)) fail(400, 'The reply-to address isn’t a valid email address.');
    // The inbox bounce emails are read from: the provider's server unless another was entered.
    const imapPreset = PROVIDERS[provider].imap;
    const imapHost = input?.imapHost === undefined ? imapPreset.host : text(input.imapHost, 253).toLowerCase();
    if (imapHost && !/^[a-z0-9.-]+$/.test(imapHost)) fail(400, 'Enter the inbox server’s address, such as imap.example.com.');
    const imapPort = input?.imapPort === undefined || input.imapPort === '' ? (imapPreset.port || 993) : Number(input.imapPort);
    if (!Number.isInteger(imapPort) || imapPort < 1 || imapPort > 65535) fail(400, 'The inbox port is a number from 1 to 65535.');
    const imapSecurity = input?.imapSecurity in SECURITY ? input.imapSecurity : imapPreset.security;
    const saved = smtp();
    const pass = typeof input?.pass === 'string' && input.pass !== '' ? input.pass : saved.pass;
    const readBounces = input?.readBounces === undefined
      ? saved.readBounces !== false
      : input.readBounces !== false && input.readBounces !== 'false';
    return {
      provider, host, port, security,
      user: oneLine(input?.user, 254),
      pass,
      fromName: oneLine(input?.fromName, 100),
      fromEmail,
      replyTo,
      imapHost, imapPort, imapSecurity,
      readBounces,
    };
  }

  function saveSmtp(clean) {
    const { pass, ...rest } = clean;
    write('smtp', { ...rest, passSealed: pass ? encrypt(key, pass) : '' });
  }

  function saveGeneral(input) {
    const publicUrl = text(input?.publicUrl, 300);
    if (publicUrl) {
      let u;
      try { u = new URL(publicUrl); } catch { fail(400, 'The app’s web address should look like https://news.example.com.'); }
      if (!/^https?:$/.test(u.protocol)) fail(400, 'The app’s web address starts with https:// or http://.');
    }
    const rate = Number(input?.ratePerMinute);
    if (!Number.isInteger(rate) || rate < 1 || rate > 600) fail(400, 'Sending speed is a whole number from 1 to 600 emails a minute.');
    const timeZone = text(input?.timeZone, 60);
    if (timeZone && !validTimeZone(timeZone)) fail(400, 'That time zone isn’t one Opios knows, such as America/New_York.');
    // A form that doesn't carry the click-counting switch leaves it as it is.
    const trackClicks = input?.trackClicks === undefined
      ? general().trackClicks !== false
      : input.trackClicks !== false && input.trackClicks !== 'false';
    const value = {
      orgName: oneLine(input?.orgName, 100),
      address: text(input?.address, 500),
      publicUrl: publicUrl.replace(/\/+$/, ''),
      ratePerMinute: rate,
      timeZone,
      trackClicks,
    };
    write('general', value);
    return value;
  }

  const smtpReady = (s = smtp()) => Boolean(s.host && s.fromEmail && (!s.user || s.pass));

  // Where the last inbox check stopped, and how it went.
  const bounceState = () => read('bounce', DEFAULT_BOUNCE_STATE);
  function saveBounceState(patch) {
    const next = { ...bounceState(), ...patch };
    write('bounce', next);
    return next;
  }

  return { smtp, smtpForBrowser, general, cleanSmtp, saveSmtp, saveGeneral, smtpReady, bounceState, saveBounceState };
}

// Where a contact's unsubscribe link points, and the List-Unsubscribe headers that put an
// Unsubscribe button in Gmail, Apple Mail and others. A brand's newsletter unsubscribes from that
// brand only. Until the app is at a public web address, the link opens an email to the sender
// instead, and the unsubscribe is done by hand.
export function unsubscribeFor(general, smtp, token, brand = null) {
  const base = publicBase(general.publicUrl);
  const to = brand?.reply_to || smtp.replyTo || brand?.from_email || smtp.fromEmail;
  const mailto = `mailto:${to}?subject=${encodeURIComponent('Unsubscribe')}&body=${encodeURIComponent('Please take me off this list.')}`;
  if (!base) return { url: mailto, headers: { 'List-Unsubscribe': `<${mailto}>` } };
  const url = `${base}/u/${token}${brand ? `?b=${brand.id}` : ''}`;
  const headers = { 'List-Unsubscribe': `<${url}>, <${mailto}>` };
  if (base.startsWith('https://')) headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
  return { url, headers };
}
