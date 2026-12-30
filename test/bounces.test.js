// Bounce emails that come back after sending: the parser, and reading them from a real (local)
// IMAP server into a real Opios with a temporary data folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.js';
import { parseBounce } from '../server/bounces.js';

const quiet = { error() {} };

// A delivery status notification (RFC 3464), laid out like Gmail's: a note in plain text and a
// message/delivery-status part with one block per recipient.
function report({ recipients, from = 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>', subject = 'Delivery Status Notification (Failure)', text = 'Your message wasn’t delivered because the address couldn’t be found.', headers = '' }) {
  const lines = ['Reporting-MTA: dns; googlemail.com', 'Arrival-Date: Mon, 29 Dec 2026 10:00:00 +0000'];
  for (const r of recipients) {
    lines.push('', `Final-Recipient: rfc822; ${r.to}`, `Action: ${r.action ?? 'failed'}`);
    if (r.status !== null) lines.push(`Status: ${r.status ?? '5.1.1'}`);
    if (r.diagnostic !== null) lines.push(`Diagnostic-Code: ${r.diagnostic ?? 'smtp; 550 5.1.1 The email account that you tried to reach does not exist.'}`);
  }
  const boundary = 'b1';
  return [
    `From: ${from}`,
    'To: news@example.com',
    `Subject: ${subject}`,
    ...(headers ? [headers] : []),
    'MIME-Version: 1.0',
    `Content-Type: multipart/report; report-type=delivery-status; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    text,
    '',
    `--${boundary}`,
    'Content-Type: message/delivery-status',
    '',
    ...lines,
    '',
    `--${boundary}--`,
    '',
  ].join('\r\n');
}

test('a bounce email names the address, status and server answer', async () => {
  const found = await parseBounce(report({
    recipients: [{ to: 'Ada@Example.com', status: '5.1.1', diagnostic: 'smtp; 550 5.1.1 The email account that you tried to reach does not exist.' }],
  }));
  assert.equal(found.bounce, true);
  assert.deepEqual(found.failures, [{
    address: 'ada@example.com',
    status: '5.1.1',
    reason: '550 5.1.1 The email account that you tried to reach does not exist.',
  }]);
});

test('a folded Diagnostic-Code is joined back together', async () => {
  const found = await parseBounce(report({
    recipients: [{ to: 'who@example.com', status: '5.1.1', diagnostic: 'smtp;\r\n\t550 5.1.1 The email account that you tried to reach does not exist.' }],
  }));
  assert.equal(found.failures.length, 1);
  assert.equal(found.failures[0].reason, '550 5.1.1 The email account that you tried to reach does not exist.');
});

test('bounces are only acted on for permanent missing-address failures', async () => {
  const cases = [
    { name: 'delay', rec: { to: 'a@example.com', action: 'delayed', status: '4.4.1', diagnostic: 'smtp; 450 4.4.1 The recipient server did not accept our requests.' }, expect: 0 },
    { name: 'mailbox full', rec: { to: 'b@example.com', status: '5.2.2', diagnostic: 'smtp; 552 5.2.2 The email account that you tried to reach is over quota.' }, expect: 0 },
    { name: 'spam block that says “user not found”', rec: { to: 'c@example.com', status: '5.7.1', diagnostic: 'smtp; 550 5.7.1 Message rejected: user not found in allowed senders.' }, expect: 0 },
    { name: 'mailbox disabled', rec: { to: 'd@example.com', status: '5.2.1', diagnostic: 'smtp; 550 5.2.1 The email account that you tried to reach is disabled.' }, expect: 1 },
    { name: 'no such user', rec: { to: 'e@example.com', status: '5.1.1', diagnostic: 'smtp; 550 5.1.1 User unknown' }, expect: 1 },
    { name: 'old address', rec: { to: 'f@example.com', status: '5.1.6', diagnostic: 'smtp; 550 5.1.6 Recipient address rejected: mailbox moved' }, expect: 1 },
  ];
  for (const c of cases) {
    const found = await parseBounce(report({ recipients: [c.rec] }));
    assert.equal(found.bounce, true, c.name);
    assert.equal(found.failures.length, c.expect, c.name);
  }
});

test('a bounce for several recipients only acts on the ones that failed', async () => {
  const found = await parseBounce(report({
    recipients: [
      { to: 'gone@example.com', status: '5.1.1', diagnostic: 'smtp; 550 5.1.1 Address not found.' },
      { to: 'later@example.com', action: 'delayed', status: '4.4.1', diagnostic: 'smtp; 450 4.4.1 Try again later.' },
      { to: 'full@example.com', status: '5.2.2', diagnostic: 'smtp; 552 5.2.2 Over quota.' },
      { to: 'gone@example.com', status: '5.1.1', diagnostic: 'smtp; 550 5.1.1 Address not found.' },
    ],
  }));
  assert.deepEqual(found.failures.map((f) => f.address), ['gone@example.com']);
});

test('a failure with no Diagnostic-Code gets its reason from the note or the status', async () => {
  const withNote = await parseBounce(report({
    recipients: [{ to: 'x@example.com', status: '5.1.1', diagnostic: null }],
    text: 'Delivery failed.\n550 5.1.1 The email account does not exist.',
  }));
  assert.equal(withNote.failures[0].reason, '550 5.1.1 The email account does not exist.');
  const bare = await parseBounce(report({
    recipients: [{ to: 'y@example.com', status: '5.1.1', diagnostic: null }],
    text: 'Delivery failed.',
  }));
  assert.equal(bare.failures[0].reason, 'Rejected with status 5.1.1.');
});

test('ordinary emails and spam reports are not bounces', async () => {
  const plain = 'From: Ann <ann@example.com>\r\nTo: news@example.com\r\nSubject: Out of office\r\n\r\nI am away until Monday. User unknown? No, just away.';
  assert.deepEqual(await parseBounce(plain), { bounce: false, failures: [] });
  const feedback = [
    'From: <staff@example.com>', 'To: news@example.com', 'Subject: Report', 'MIME-Version: 1.0',
    'Content-Type: multipart/report; report-type=feedback-report; boundary="f1"', '',
    '--f1', 'Content-Type: text/plain', '', 'This is an abuse report.', '',
    '--f1', 'Content-Type: message/feedback-report', '', 'Feedback-Type: abuse', 'User-Agent: Some/1.0', '',
    '--f1', 'Content-Type: message/rfc822', '', 'From: a@example.com', 'Subject: hi', '', 'spam', '--f1--', '',
  ].join('\r\n');
  assert.deepEqual(await parseBounce(feedback), { bounce: false, failures: [] });
});

test('a bounce without a delivery-status part is read from X-Failed-Recipients, from a mailer only', async () => {
  const simple = (from, subject, text, extra = '') => `From: ${from}\r\nTo: news@example.com\r\nSubject: ${subject}\r\n${extra}\r\n${text}`;
  const failed = await parseBounce(simple('MAILER-DAEMON@mx.example.com', 'Undelivered Mail Returned to Sender',
    'This is the mail system.\n\n<ghost@example.com>: host mx.example.com said: 550 5.1.1 User unknown\n',
    'X-Failed-Recipients: ghost@example.com\r\n'));
  assert.deepEqual(failed.failures, [{ address: 'ghost@example.com', status: '5.1.1', reason: 'host mx.example.com said: 550 5.1.1 User unknown' }]);

  const delayed = await parseBounce(simple('MAILER-DAEMON@mx.example.com', 'Delayed Mail', 'Delivery is delayed; we will retry.', 'X-Failed-Recipients: ghost@example.com\r\n'));
  assert.deepEqual(delayed, { bounce: true, failures: [] });

  const notMailer = await parseBounce(simple('friend@example.com', 'Returned', '550 5.1.1 User unknown', 'X-Failed-Recipients: ghost@example.com\r\n'));
  assert.deepEqual(notMailer, { bounce: false, failures: [] });
});

// A small IMAP server on this computer: just enough of the protocol for imapflow to sign in,
// open INBOX read-only, search and fetch whole messages. It records what it was asked.
async function startImap({ user = 'mailer', pass = 'app-password', uidValidity = 42, messages = [] } = {}) {
  const state = {
    messages: messages.map((m) => ({ uid: m.uid, source: Buffer.isBuffer(m.source) ? m.source : Buffer.from(m.source) })),
    uidValidity,
    commands: [],
    fetchRanges: [],
  };
  // As on a real server, the next UID is one past the highest in the mailbox.
  const nextUid = () => Math.max(1, ...state.messages.map((m) => m.uid + 1));
  const server = net.createServer((socket) => {
    socket.write('* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] fake ready\r\n');
    let buf = Buffer.alloc(0);
    let pendingAuth = null;
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      let idx;
      while ((idx = buf.indexOf('\r\n')) !== -1) {
        const line = buf.slice(0, idx).toString('utf8');
        buf = buf.slice(idx + 2);
        if (pendingAuth) {
          const [, name, secret] = Buffer.from(line, 'base64').toString('utf8').split('\0');
          if (name === user && secret === pass) socket.write(`${pendingAuth} OK Logged in\r\n`);
          else socket.write(`${pendingAuth} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
          pendingAuth = null;
          continue;
        }
        const m = /^(\S+) (\S+)(.*)$/.exec(line);
        if (!m) continue;
        const [, tag, rawcmd, rest] = m;
        const cmd = rawcmd.toUpperCase();
        if (cmd !== 'AUTHENTICATE' && cmd !== 'LOGOUT') state.commands.push(cmd);
        if (cmd === 'AUTHENTICATE') {
          pendingAuth = tag;
          socket.write('+ \r\n');
        } else if (cmd === 'CAPABILITY') socket.write(`* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n${tag} OK done\r\n`);
        else if (cmd === 'LIST') socket.write(`* LIST (\\HasNoChildren) "/" "INBOX"\r\n${tag} OK done\r\n`);
        else if (cmd === 'LSUB') socket.write(`${tag} OK done\r\n`);
        else if (cmd === 'EXAMINE' || cmd === 'SELECT') {
          socket.write(`* ${state.messages.length} EXISTS\r\n* OK [UIDVALIDITY ${state.uidValidity}] ok\r\n* OK [UIDNEXT ${nextUid()}] ok\r\n* FLAGS (\\Seen)\r\n${tag} OK [${cmd === 'EXAMINE' ? 'READ-ONLY' : 'READ-WRITE'}] selected\r\n`);
        } else if (cmd === 'UID') {
          const sub = rest.trim().split(/\s+/)[0].toUpperCase();
          if (sub === 'SEARCH') socket.write(`* SEARCH ${state.messages.map((x) => x.uid).join(' ')}\r\n${tag} OK done\r\n`);
          else if (sub === 'FETCH') {
            const range = rest.trim().split(/\s+/)[1];
            state.fetchRanges.push(range);
            let chosen;
            if (range.includes(':')) {
              const [a, b] = range.split(':').map(Number);
              chosen = state.messages.filter((x) => x.uid >= a && x.uid <= (b === 0 ? Infinity : b));
            } else if (range.includes(',')) {
              const wanted = new Set(range.split(',').map(Number));
              chosen = state.messages.filter((x) => wanted.has(x.uid));
            } else {
              chosen = state.messages.filter((x) => x.uid === Number(range));
            }
            let out = Buffer.alloc(0);
            for (const msg of chosen) {
              const seq = state.messages.indexOf(msg) + 1;
              out = Buffer.concat([out, Buffer.from(`* ${seq} FETCH (UID ${msg.uid} BODY[] {${msg.source.length}}\r\n`), msg.source, Buffer.from(')\r\n')]);
            }
            out = Buffer.concat([out, Buffer.from(`${tag} OK FETCH completed\r\n`)]);
            socket.write(out);
          } else socket.write(`${tag} BAD unknown uid\r\n`);
        } else if (cmd === 'LOGOUT') socket.write(`* BYE bye\r\n${tag} OK done\r\n`);
        else socket.write(`${tag} BAD unknown\r\n`);
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    state,
    add(message) { state.messages.push({ uid: nextUid(), source: Buffer.from(message) }); },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function startOpios(options = {}) {
  const { dataDir: givenDir, ...rest } = options;
  const dataDir = givenDir || fs.mkdtempSync(path.join(os.tmpdir(), 'opios-bounce-'));
  const opios = createApp({ dataDir, log: quiet, bounceFirstDelayMs: 60_000_000, ...rest });
  const server = await new Promise((resolve) => { const s = opios.app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const call = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const type = res.headers.get('content-type') || '';
    return { status: res.status, body: type.includes('json') ? await res.json() : await res.text() };
  };
  if (options.signIn !== false) {
    assert.equal((await call('POST', '/api/auth/setup', { username: 'me', password: 'long-enough-1' })).status, 201);
  }
  const stop = async ({ keep = false } = {}) => {
    server.closeAllConnections();
    server.close();
    await opios.close();
    if (!keep) fs.rmSync(dataDir, { recursive: true, force: true });
  };
  return { opios, call, stop, close: stop };
}

const account = (imap, extra = {}) => ({
  provider: 'other', host: '127.0.0.1', port: 2525, security: 'none', user: 'mailer', pass: 'app-password',
  fromEmail: 'news@example.com', imapHost: '127.0.0.1', imapPort: imap.port, imapSecurity: 'none', ...extra,
});

const contactByEmail = async (o, email) => (await o.call('GET', '/api/contacts')).body.contacts.find((c) => c.email === email);

test('checking the inbox sets aside contacts named in bounce emails, once, without marking mail read', async () => {
  const imap = await startImap({
    messages: [
      { uid: 90, source: report({ recipients: [{ to: 'gone@example.com' }] }) },
      { uid: 95, source: report({ recipients: [{ to: 'full@example.com', status: '5.2.2', diagnostic: 'smtp; 552 5.2.2 Over quota.' }] }) },
      { uid: 100, source: 'From: ann@example.com\r\nTo: news@example.com\r\nSubject: Hello\r\n\r\nJust saying hi.' },
    ],
  });
  const o = await startOpios();
  try {
    for (const email of ['gone@example.com', 'full@example.com', 'stays@example.com', 'stranger@example.com']) {
      assert.equal((await o.call('POST', '/api/contacts', { email })).status, 201);
    }
    // Before an account is saved, a check says what is missing.
    const early = await o.call('POST', '/api/settings/bounces/check');
    assert.equal(early.status, 400);

    const saved = await o.call('PUT', '/api/settings/smtp', account(imap));
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.bounces, { enabled: true, ready: true, lastCheckedAt: null, lastError: null, lastSetAside: 0 });

    const first = await o.call('POST', '/api/settings/bounces/check');
    assert.equal(first.status, 200);
    assert.equal(first.body.checked, 3);
    assert.equal(first.body.bounces, 2);
    assert.equal(first.body.setAside, 1);
    assert.equal(first.body.status.lastSetAside, 1);
    assert.equal(first.body.status.lastError, null);
    assert.ok(first.body.status.lastCheckedAt);

    const gone = await contactByEmail(o, 'gone@example.com');
    assert.ok(gone.bounced_at);
    assert.equal(gone.bounce_reason, '550 5.1.1 The email account that you tried to reach does not exist.');
    assert.equal((await contactByEmail(o, 'full@example.com')).bounced_at, null);
    assert.equal((await contactByEmail(o, 'stays@example.com')).bounced_at, null);

    // The inbox was opened read-only and nothing was marked read or changed there.
    assert.ok(imap.state.commands.includes('EXAMINE'));
    assert.ok(!imap.state.commands.includes('SELECT'));
    assert.ok(!imap.state.commands.includes('STORE'));

    // A second check reads only what arrived since, and doesn't count the same bounce twice.
    imap.state.fetchRanges.length = 0;
    imap.add(report({ recipients: [{ to: 'late@example.com' }] }));
    await o.call('POST', '/api/contacts', { email: 'late@example.com' });
    const second = await o.call('POST', '/api/settings/bounces/check');
    assert.equal(second.status, 200);
    assert.equal(second.body.checked, 1);
    assert.equal(second.body.bounces, 1);
    assert.equal(second.body.setAside, 1);
    assert.deepEqual(imap.state.fetchRanges, ['101:101']);
    assert.ok((await contactByEmail(o, 'late@example.com')).bounced_at);

    const third = await o.call('POST', '/api/settings/bounces/check');
    assert.equal(third.body.checked, 0);
    assert.equal(third.body.bounces, 0);
    assert.equal(third.body.setAside, 0);
    assert.equal(third.body.status.lastSetAside, 0);
  } finally {
    await o.close();
    await imap.close();
  }
});

test('a bounce for an address that is already set aside, or not a contact, changes nothing', async () => {
  const imap = await startImap({
    messages: [{ uid: 90, source: report({ recipients: [{ to: 'gone@example.com' }, { to: 'nobody@example.com' }] }) }],
  });
  const o = await startOpios();
  try {
    assert.equal((await o.call('POST', '/api/contacts', { email: 'gone@example.com' })).status, 201);
    await o.call('PUT', '/api/settings/smtp', account(imap));
    assert.equal((await o.call('POST', '/api/settings/bounces/check')).body.setAside, 1);
    const before = await contactByEmail(o, 'gone@example.com');
    assert.ok(before.bounced_at);

    // Another bounce naming the same address doesn't set it aside a second time or change it.
    imap.add(report({ recipients: [{ to: 'gone@example.com', diagnostic: 'smtp; 550 5.1.1 Address not found.' }] }));
    const again = await o.call('POST', '/api/settings/bounces/check');
    assert.equal(again.body.bounces, 1);
    assert.equal(again.body.setAside, 0);
    const after = await contactByEmail(o, 'gone@example.com');
    assert.equal(after.bounced_at, before.bounced_at);
    assert.equal(after.bounce_reason, before.bounce_reason);

    // Choosing "send to it again" clears the badge; the old bounce isn't read again.
    assert.equal((await o.call('PUT', `/api/contacts/${after.id}`, { email: 'gone@example.com', try_again: true })).status, 200);
    assert.equal((await contactByEmail(o, 'gone@example.com')).bounced_at, null);
    const third = await o.call('POST', '/api/settings/bounces/check');
    assert.equal(third.body.bounces, 0);
    assert.equal(third.body.setAside, 0);
    assert.equal((await contactByEmail(o, 'gone@example.com')).bounced_at, null);
  } finally {
    await o.close();
    await imap.close();
  }
});

test('the bounce switch turns checking off, and a reader rebuilt mailbox starts again', async () => {
  const imap = await startImap({
    uidValidity: 42,
    messages: [{ uid: 90, source: report({ recipients: [{ to: 'a@example.com' }] }) }],
  });
  const o = await startOpios();
  try {
    await o.call('POST', '/api/contacts', { email: 'a@example.com' });
    const saved = await o.call('PUT', '/api/settings/smtp', account(imap));
    assert.equal((await o.call('POST', '/api/settings/bounces/check')).body.setAside, 1);

    // Saved without readBounces, the existing setting stays; turned off, a check is refused.
    const off = await o.call('PUT', '/api/settings/smtp', { ...saved.body.smtp, readBounces: false });
    assert.equal(off.status, 200);
    assert.equal(off.body.bounces.enabled, false);
    const refused = await o.call('POST', '/api/settings/bounces/check');
    assert.equal(refused.status, 400);
    await o.call('PUT', '/api/settings/smtp', { ...saved.body.smtp, readBounces: true });

    // The server rebuilt the mailbox with new UIDs: the check searches again instead of trusting
    // the old cursor.
    imap.state.uidValidity = 77;
    imap.state.fetchRanges.length = 0;
    imap.state.messages = [{ uid: 5, source: Buffer.from(report({ recipients: [{ to: 'b@example.com' }] })) }];
    await o.call('POST', '/api/contacts', { email: 'b@example.com' });
    const rebuilt = await o.call('POST', '/api/settings/bounces/check');
    assert.equal(rebuilt.status, 200);
    assert.equal(rebuilt.body.checked, 1);
    assert.equal(rebuilt.body.setAside, 1);
    assert.deepEqual(imap.state.fetchRanges, ['5']);
    assert.ok((await contactByEmail(o, 'b@example.com')).bounced_at);
  } finally {
    await o.close();
    await imap.close();
  }
});

test('wrong inbox password or a missing inbox server is reported in plain words', async () => {
  const imap = await startImap({ messages: [] });
  const o = await startOpios();
  try {
    await o.call('PUT', '/api/settings/smtp', account(imap, { pass: 'wrong-password' }));
    const bad = await o.call('POST', '/api/settings/bounces/check');
    assert.equal(bad.status, 502);
    assert.equal(bad.body.error, 'The mail server turned down the username and password for the inbox.');
    const status = (await o.call('GET', '/api/settings')).body.bounces;
    assert.equal(status.lastError, 'The mail server turned down the username and password for the inbox.');

    // "Other" without an inbox server: not ready, and a check says what to do.
    await o.call('PUT', '/api/settings/smtp', account(imap, { pass: 'app-password', imapHost: '' }));
    const state = (await o.call('GET', '/api/settings')).body;
    assert.equal(state.bounces.ready, false);
    const notReady = await o.call('POST', '/api/settings/bounces/check');
    assert.equal(notReady.status, 400);
    assert.match(notReady.body.error, /inbox \(IMAP\) server/i);
  } finally {
    await o.close();
    await imap.close();
  }
});

test('the bounce checker runs on its own soon after starting', async () => {
  const imap = await startImap({ messages: [{ uid: 90, source: report({ recipients: [{ to: 'auto@example.com' }] }) }] });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opios-bounce-'));
  const first = await startOpios({ dataDir });
  await first.call('POST', '/api/contacts', { email: 'auto@example.com' });
  await first.call('PUT', '/api/settings/smtp', account(imap));
  await first.stop({ keep: true });

  // Started again with a short wait, it checks the inbox by itself, with nobody signed in.
  const second = await startOpios({ dataDir, bounceFirstDelayMs: 20, signIn: false });
  try {
    let status = second.opios.bounces.status();
    for (let i = 0; i < 150 && !status.lastCheckedAt; i += 1) {
      await new Promise((r) => setTimeout(r, 30));
      status = second.opios.bounces.status();
    }
    assert.ok(status.lastCheckedAt);
    assert.equal(status.lastError, null);
    assert.equal(status.lastSetAside, 1);
  } finally {
    await second.close();
    await imap.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
