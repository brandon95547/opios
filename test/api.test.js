// The server end to end: a real Opios on a temporary data folder, sending through a real (local)
// SMTP server.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SMTPServer } from 'smtp-server';
import sharp from 'sharp';
import { createApp } from '../server/app.js';
import { guessColumns, mapRows, parseCsv } from '../shared/csv.js';

const quiet = { error() {} };

async function startSmtp({ user = 'mailer', pass = 'right-password', refuse = {} } = {}) {
  const received = [];
  const server = new SMTPServer({
    allowInsecureAuth: true,
    disabledCommands: ['STARTTLS'],
    logger: false,
    onAuth(auth, session, done) {
      if (auth.username === user && auth.password === pass) done(null, { user });
      else done(new Error('Invalid username or password'));
    },
    // refuse: { address: [code, reply] } for addresses the server turns down.
    onRcptTo({ address }, session, done) {
      if (!refuse[address]) return done();
      const [responseCode, message] = refuse[address];
      return done(Object.assign(new Error(message), { responseCode }));
    },
    onData(stream, session, done) {
      let raw = '';
      stream.on('data', (chunk) => { raw += chunk; });
      stream.on('end', () => {
        // Long headers are wrapped onto a second line; unwrapped here to match them whole.
        received.push({ to: session.envelope.rcptTo.map((r) => r.address), raw: raw.replace(/\r\n[ \t]+/g, ' '), text: decode(raw) });
        done();
      });
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, received, port: server.server.address().port, close: () => new Promise((r) => server.close(r)) };
}

// Undoes quoted-printable and base64 bodies well enough to search the text.
function decode(raw) {
  const qp = raw.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
  const b64 = [...raw.matchAll(/Content-Transfer-Encoding: base64\r?\n(?:[^\r\n]+\r?\n)*\r?\n([A-Za-z0-9+/=\r\n]+)/g)]
    .map((m) => Buffer.from(m[1].replace(/\s/g, ''), 'base64').toString('utf8')).join('\n');
  return Buffer.from(qp, 'latin1').toString('utf8') + b64;
}

async function startOpios(options = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opios-test-'));
  const opios = createApp({ dataDir, log: quiet, ...options });
  const server = await new Promise((resolve) => { const s = opios.app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const call = async (method, url, body, headers = {}) => {
    const res = await fetch(base + url, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const type = res.headers.get('content-type') || '';
    const reply = type.includes('json') ? await res.json() : /^text\//.test(type) ? await res.text() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, body: reply };
  };
  // A request with a raw body (an upload), signed in like call().
  const callRaw = async (method, url, buffer, headers = {}) => {
    const res = await fetch(base + url, { method, headers: { ...(cookie ? { cookie } : {}), ...headers }, body: buffer });
    const type = res.headers.get('content-type') || '';
    return { status: res.status, body: type.includes('json') ? await res.json() : await res.text() };
  };
  const waitUntilSent = async (id) => {
    for (let i = 0; i < 200; i += 1) {
      const c = await call('GET', `/api/campaigns/${id}`);
      if (c.body.status !== 'sending') return c.body;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('Sending did not finish');
  };
  return {
    opios, base, call, callRaw, dataDir, waitUntilSent,
    forgetCookie: () => { cookie = ''; },
    async close() {
      server.closeAllConnections();
      server.close();
      await opios.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test('the login: set up once, then sign in; wrong passwords and other sites are turned away', async () => {
  const o = await startOpios();
  try {
    assert.deepEqual((await o.call('GET', '/api/auth/state')).body, { user: null, needsSetup: true, setup: 'open' });
    assert.equal((await o.call('GET', '/api/contacts')).status, 401);
    assert.equal((await o.call('POST', '/api/auth/setup', { username: 'me', password: 'short' })).status, 400);
    assert.equal((await o.call('POST', '/api/auth/setup', { username: 'me', password: 'long-enough-1' })).status, 201);
    assert.equal((await o.call('GET', '/api/contacts')).status, 200);
    assert.equal((await o.call('POST', '/api/auth/setup', { username: 'other', password: 'long-enough-2' })).status, 403);

    // Another site's page can't make changes, even with the cookie.
    const forged = await o.call('POST', '/api/contacts', { email: 'x@y.com' }, { origin: 'https://evil.example' });
    assert.equal(forged.status, 403);

    await o.call('POST', '/api/auth/logout');
    assert.equal((await o.call('GET', '/api/contacts')).status, 401);
    assert.equal((await o.call('POST', '/api/auth/login', { username: 'me', password: 'wrong-password' })).status, 401);
    assert.equal((await o.call('POST', '/api/auth/login', { username: 'nobody', password: 'wrong-password' })).status, 401);
    assert.equal((await o.call('POST', '/api/auth/login', { username: 'ME', password: 'long-enough-1' })).status, 200);

    // A new password signs out other browsers.
    assert.equal((await o.call('PUT', '/api/auth/account', { currentPassword: 'nope', newPassword: 'another-one-3' })).status, 400);
    assert.equal((await o.call('PUT', '/api/auth/account', { currentPassword: 'long-enough-1', newPassword: 'another-one-3' })).status, 200);
    assert.equal((await o.call('GET', '/api/contacts')).status, 200);
  } finally {
    await o.close();
  }
});

test('on a server: served under its path, and the first login needs the setup code', async () => {
  const o = await startOpios({ basePath: '/opios', setupCode: 'four-word-setup-code', production: true });
  try {
    assert.equal((await o.call('GET', '/api/auth/state')).status, 404);
    assert.deepEqual((await o.call('GET', '/opios/api/auth/state')).body, { user: null, needsSetup: true, setup: 'code' });
    const login = { username: 'me', password: 'long-enough-1' };
    assert.equal((await o.call('POST', '/opios/api/auth/setup', login)).status, 403);
    assert.equal((await o.call('POST', '/opios/api/auth/setup', { ...login, setupCode: 'wrong' })).status, 403);
    const made = await o.call('POST', '/opios/api/auth/setup', { ...login, setupCode: ' four-word-setup-code ' });
    assert.equal(made.status, 201);
    assert.match(made.headers.get('set-cookie'), /; Path=\/opios;/);
    assert.equal((await o.call('GET', '/opios/api/contacts')).status, 200);
    // Once the login exists, the code opens nothing.
    assert.equal((await o.call('POST', '/opios/api/auth/setup', { username: 'x', password: 'long-enough-2', setupCode: 'four-word-setup-code' })).status, 403);
    assert.match((await o.call('GET', '/opios/u/not-a-real-token-at-all')).body, /This link doesn’t work/);
  } finally {
    await o.close();
  }

  // On a server with no setup code, the login can only be made there (npm run reset-password).
  const closed = await startOpios({ production: true });
  try {
    assert.equal((await closed.call('GET', '/api/auth/state')).body.setup, 'closed');
    assert.equal((await closed.call('POST', '/api/auth/setup', { username: 'me', password: 'long-enough-1' })).status, 403);
  } finally {
    await closed.close();
  }
});

test('contacts: added by hand, imported from rows, exported; an import keeps unsubscribes', async () => {
  const o = await startOpios();
  try {
    await o.call('POST', '/api/auth/setup', { username: 'me', password: 'long-enough-1' });
    const ann = await o.call('POST', '/api/contacts', { email: ' Ann@Example.com ', first_name: 'Ann' });
    assert.equal(ann.status, 201);
    assert.equal(ann.body.email, 'ann@example.com');
    assert.equal((await o.call('POST', '/api/contacts', { email: 'ann@example.com' })).status, 409);
    assert.equal((await o.call('POST', '/api/contacts', { email: 'not an email' })).status, 400);
    await o.call('PUT', `/api/contacts/${ann.body.id}`, { ...ann.body, status: 'unsubscribed' });

    const imported = await o.call('POST', '/api/contacts/import', {
      new_list: 'Customers',
      update_existing: true,
      rows: [
        { email: 'bo@example.com', first_name: 'Bo', last_name: 'Diaz' },
        { email: 'BO@example.com', first_name: 'Again' },
        { email: 'ann@example.com', first_name: 'Annie' },
        { email: 'broken', first_name: 'X' },
        { email: 'cy@example.com' },
      ],
    });
    assert.equal(imported.status, 200);
    assert.deepEqual(
      { added: imported.body.added, updated: imported.body.updated, invalid: imported.body.invalid, duplicates: imported.body.duplicates, keptUnsubscribed: imported.body.keptUnsubscribed },
      { added: 2, updated: 1, invalid: 1, duplicates: 1, keptUnsubscribed: 1 },
    );
    assert.deepEqual(imported.body.invalidExamples, [{ row: 4, email: 'broken' }]);

    const { body } = await o.call('GET', '/api/contacts');
    const annNow = body.contacts.find((c) => c.email === 'ann@example.com');
    assert.equal(annNow.status, 'unsubscribed');
    assert.equal(annNow.first_name, 'Annie');
    assert.equal(body.lists[0].name, 'Customers');
    assert.equal(body.lists[0].count, 3);
    assert.equal(body.lists[0].subscribed, 2);

    const csv = await o.call('GET', '/api/contacts/export.csv');
    assert.match(csv.headers.get('content-disposition'), /attachment; filename="?opios-contacts-\d{4}-\d\d-\d\d\.csv/);
    assert.match(csv.body, /bo@example.com,Bo,Diaz,subscribed,,Customers/);

    const bulk = await o.call('POST', '/api/contacts/bulk', { action: 'delete', ids: [annNow.id] });
    assert.equal(bulk.body.changed, 1);
  } finally {
    await o.close();
  }
});

test('an export imported into another Opios keeps who unsubscribed, overall and from each brand', async () => {
  const from = await startOpios();
  const into = await startOpios();
  try {
    const brandIds = {};
    for (const o of [into, from]) {
      await o.call('POST', '/api/auth/setup', { username: 'me', password: 'long-enough-1' });
      // Added in another order in each, so the ids differ and only the names match.
      for (const name of o === into ? ['Shop', 'News'] : ['News', 'Shop']) {
        const made = await o.call('POST', '/api/brands', { name });
        assert.equal(made.status, 201);
        if (o === from) brandIds[name] = made.body.id;
      }
    }
    const { News, Shop } = brandIds;
    const add = async (email, brands, status = 'subscribed') => {
      const { body } = await from.call('POST', '/api/contacts', { email });
      await from.call('PUT', `/api/contacts/${body.id}`, { ...body, status, brands });
    };
    await add('all@x.com', { [News]: 'subscribed', [Shop]: 'subscribed' });
    await add('gone@x.com', { [News]: 'subscribed' }, 'unsubscribed');
    await add('left-shop@x.com', { [News]: 'subscribed', [Shop]: 'unsubscribed' });
    await add('news-only@x.com', { [News]: 'subscribed' });

    const rows = parseCsv((await from.call('GET', '/api/contacts/export.csv')).body);
    const mapped = mapRows(rows, guessColumns(rows));
    const allBrands = (await into.call('GET', '/api/brands')).body;
    const importRows = (list) => into.call('POST', '/api/contacts/import', { rows: list, brand_ids: allBrands.map((b) => b.id) });
    const state = async () => Object.fromEntries((await into.call('GET', '/api/contacts')).body.contacts.map((c) => [c.email, {
      status: c.status, ...Object.fromEntries(allBrands.filter((b) => c.brands[b.id]).map((b) => [b.name, c.brands[b.id]])),
    }]));

    const expected = {
      'all@x.com': { status: 'subscribed', News: 'subscribed', Shop: 'subscribed' },
      'gone@x.com': { status: 'unsubscribed', News: 'subscribed' },
      'left-shop@x.com': { status: 'subscribed', News: 'subscribed', Shop: 'unsubscribed' },
      'news-only@x.com': { status: 'subscribed', News: 'subscribed' },
    };
    const first = await importRows(mapped);
    assert.equal(first.body.added, 4);
    assert.equal(first.body.keptUnsubscribed, 2);
    assert.deepEqual(await state(), expected);

    // The date comes along, and a second import changes nothing.
    await importRows([{ email: 'dated@x.com', status: 'Unsubscribed', unsubscribed_at: '2025-03-04' }]);
    const dated = (await into.call('GET', '/api/contacts')).body.contacts.find((c) => c.email === 'dated@x.com');
    assert.equal(dated.unsubscribed_at.slice(0, 10), '2025-03-04');
    assert.deepEqual(dated.brands, {});
    await importRows(mapped);
    assert.deepEqual(await state(), { ...expected, 'dated@x.com': { status: 'unsubscribed' } });

    // Someone subscribed here whom the file marks as unsubscribed is unsubscribed; never the reverse.
    await importRows([{ email: 'all@x.com', status: 'unsubscribed' }, { email: 'gone@x.com', status: 'subscribed' }]);
    const after = await state();
    assert.equal(after['all@x.com'].status, 'unsubscribed');
    assert.equal(after['gone@x.com'].status, 'unsubscribed');
  } finally {
    await from.close();
    await into.close();
  }
});

test('a deleted contact who unsubscribed stays unsubscribed when their address comes back', async () => {
  const smtp = await startSmtp();
  const o = await startOpios();
  const post = (url, fields = {}) => fetch(o.base + url, { method: 'POST', body: new URLSearchParams(fields) });
  try {
    await o.call('POST', '/api/auth/setup', { username: 'me', password: 'long-enough-1' });
    await o.call('PUT', '/api/settings/smtp', { provider: 'other', host: '127.0.0.1', port: smtp.port, security: 'none', user: 'mailer', pass: 'right-password', fromEmail: 'news@example.com' });
    await o.call('PUT', '/api/settings/general', { publicUrl: 'https://news.example.com', ratePerMinute: 20 });
    const a = (await o.call('POST', '/api/brands', { name: 'Phansora' })).body.id;
    const b = (await o.call('POST', '/api/brands', { name: 'Skylanex' })).body.id;
    const both = { [a]: 'subscribed', [b]: 'subscribed' };
    const add = async (email, change = {}) => {
      const { body } = await o.call('POST', '/api/contacts', { email, brand_ids: [a, b] });
      return (await o.call('PUT', `/api/contacts/${body.id}`, { ...body, brands: both, ...change })).body;
    };
    const find = async (email) => (await o.call('GET', '/api/contacts')).body.contacts.find((c) => c.email === email);
    const state = async (email) => { const c = await find(email); return { status: c.status, a: c.brands[a], b: c.brands[b] }; };
    const importAll = (...emails) => o.call('POST', '/api/contacts/import', { rows: emails.map((email) => ({ email })), brand_ids: [a, b] });
    const records = () => o.opios.db.prepare('SELECT email FROM opt_outs ORDER BY email').all().map((r) => r.email);

    const gone = await add('gone@x.com', { status: 'unsubscribed' });
    const left = await add('left@x.com', { brands: { [a]: 'subscribed', [b]: 'unsubscribed' } });
    const fine = await add('fine@x.com');
    o.opios.db.prepare("UPDATE contacts SET unsubscribed_at = '2025-03-04T00:00:00.000Z' WHERE id = ?").run(gone.id);

    // Deleted one at a time and together. Only those who unsubscribed are remembered.
    await o.call('DELETE', `/api/contacts/${gone.id}`);
    assert.equal((await o.call('POST', '/api/contacts/bulk', { action: 'delete', ids: [left.id, fine.id] })).body.changed, 2);
    assert.equal((await o.call('GET', '/api/contacts')).body.contacts.length, 0);
    assert.deepEqual(records(), ['gone@x.com', 'left@x.com']);

    // Imported again: they keep their choice, and the contact holds it from then on.
    const again = await importAll('GONE@x.com', 'left@x.com', 'fine@x.com');
    assert.equal(again.body.added, 3);
    assert.equal(again.body.keptUnsubscribed, 2);
    assert.deepEqual(await state('gone@x.com'), { status: 'unsubscribed', a: 'unsubscribed', b: 'unsubscribed' });
    assert.equal((await find('gone@x.com')).unsubscribed_at, '2025-03-04T00:00:00.000Z');
    assert.deepEqual(await state('left@x.com'), { status: 'subscribed', a: 'subscribed', b: 'unsubscribed' });
    assert.deepEqual(await state('fine@x.com'), { status: 'subscribed', a: 'subscribed', b: 'subscribed' });
    assert.deepEqual(records(), []);

    // Added by hand: the same, and the reply says so.
    await o.call('DELETE', `/api/contacts/${(await find('left@x.com')).id}`);
    const byHand = await o.call('POST', '/api/contacts', { email: 'left@x.com', brand_ids: [a, b] });
    assert.equal(byHand.body.kept_unsubscribed, true);
    assert.deepEqual(await state('left@x.com'), { status: 'subscribed', a: 'subscribed', b: 'unsubscribed' });
    assert.equal((await o.call('POST', '/api/contacts', { email: 'new@x.com' })).body.kept_unsubscribed, false);

    // Allowed again before being deleted: nothing to remember.
    const back = await find('left@x.com');
    await o.call('PUT', `/api/contacts/${back.id}`, { ...back, brands: both });
    await o.call('DELETE', `/api/contacts/${back.id}`);
    assert.deepEqual(records(), []);

    // Signing up on a brand's website is a fresh yes to that brand alone.
    await o.call('DELETE', `/api/contacts/${(await find('gone@x.com')).id}`);
    await post('/join', { brand: 'Phansora', email: 'gone@x.com' });
    const t = smtp.received.at(-1).text.replace(/\r\n/g, '\n').match(/join\/confirm\?t=([\w-]+\.[\w-]+)/)[1];
    assert.equal((await post(`/join/confirm?t=${t}`)).status, 200);
    assert.deepEqual(await state('gone@x.com'), { status: 'subscribed', a: 'subscribed', b: 'unsubscribed' });

    // An unsubscribed contact given another address: the old address is remembered too.
    const old = await add('old@x.com', { status: 'unsubscribed' });
    await o.call('PUT', `/api/contacts/${old.id}`, { ...old, email: 'moved@x.com' });
    await importAll('old@x.com');
    assert.equal((await find('old@x.com')).status, 'unsubscribed');
    assert.equal((await find('moved@x.com')).status, 'unsubscribed');
  } finally {
    await o.close();
    await smtp.close();
  }
});

test('every starter can be chosen: both Classics make their own kind of template', async () => {
  const o = await startOpios();
  try {
    await o.call('POST', '/api/auth/setup', { username: 'me', password: 'long-enough-1' });
    const starters = (await o.call('GET', '/api/templates/starters')).body;
    assert.equal(new Set(starters.map((s) => s.key)).size, starters.length, 'no two starters share a key');
    for (const starter of starters) {
      const made = (await o.call('POST', '/api/templates', { starter: starter.key })).body;
      assert.equal(made.kind, starter.kind, `${starter.name} (${starter.kind})`);
    }
  } finally {
    await o.close();
  }
});

test('the whole database downloads as a SQLite copy, without sign-in sessions', async () => {
  const o = await startOpios();
  try {
    assert.equal((await o.call('GET', '/api/export/database')).status, 401);
    await o.call('POST', '/api/auth/setup', { username: 'me', password: 'long-enough-1' });
    await o.call('POST', '/api/contacts', { email: 'ann@example.com', first_name: 'Ann' });
    await o.call('PUT', '/api/settings/smtp', { provider: 'gmail', host: 'smtp.gmail.com', port: 465, security: 'ssl', user: 'me@gmail.com', pass: 'app-password-1', fromEmail: 'me@gmail.com' });

    const { status, headers, body } = await o.call('GET', '/api/export/database');
    assert.equal(status, 200);
    assert.match(headers.get('content-disposition'), /attachment; filename="?opios-database-\d{4}-\d\d-\d\d\.sqlite3/);

    // Read the downloaded file back as a database.
    const file = path.join(o.dataDir, 'downloaded.sqlite3');
    fs.writeFileSync(file, body);
    assert.equal(fs.readFileSync(file).subarray(0, 15).toString(), 'SQLite format 3');
    const copy = new DatabaseSync(file);
    assert.deepEqual(copy.prepare('SELECT email, first_name FROM contacts').all().map((r) => ({ ...r })), [{ email: 'ann@example.com', first_name: 'Ann' }]);
    assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM templates').get().n, 3);
    assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 0);
    assert.equal(copy.prepare("SELECT value FROM settings WHERE key = 'smtp'").get().value.includes('app-password-1'), false);
    copy.close();
    const leftover = () => fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('opios-export-'));
    for (let i = 0; i < 40 && leftover().length; i += 1) await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(leftover(), [], 'the temporary copy is removed');
  } finally {
    await o.close();
  }
});

test('the email password is stored encrypted and never sent back', async () => {
  const o = await startOpios();
  try {
    await o.call('POST', '/api/auth/setup', { username: 'me', password: 'long-enough-1' });
    const saved = await o.call('PUT', '/api/settings/smtp', {
      provider: 'gmail', host: 'smtp.gmail.com', port: 465, security: 'ssl', user: 'me@gmail.com', pass: 'abcd efgh ijkl mnop', fromEmail: 'me@gmail.com',
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.smtp.hasPassword, true);
    assert.equal(JSON.stringify(saved.body).includes('abcd'), false);
    const raw = o.opios.db.prepare("SELECT value FROM settings WHERE key = 'smtp'").get().value;
    assert.equal(raw.includes('abcd'), false);
    assert.equal(o.opios.settings.smtp().pass, 'abcd efgh ijkl mnop');
    // Saving again without a password keeps the one saved.
    await o.call('PUT', '/api/settings/smtp', { ...saved.body.smtp, fromName: 'Me' });
    assert.equal(o.opios.settings.smtp().pass, 'abcd efgh ijkl mnop');
  } finally {
    await o.close();
  }
});

test('a message is sent to its list, personalized, with an unsubscribe link and header', async () => {
  const smtp = await startSmtp();
  const o = await startOpios();
  try {
    await o.call('POST', '/api/auth/setup', { username: 'me', password: 'long-enough-1' });
    await o.call('PUT', '/api/settings/smtp', {
      provider: 'other', host: '127.0.0.1', port: smtp.port, security: 'none', user: 'mailer', pass: 'right-password', fromName: 'Acme News', fromEmail: 'news@acme.test',
    });
    await o.call('PUT', '/api/settings/general', { orgName: 'Acme', address: '1 Main St', publicUrl: 'https://news.acme.test', ratePerMinute: 600 });
    const { body: imported } = await o.call('POST', '/api/contacts/import', {
      new_list: 'Friends',
      rows: [{ email: 'ann@example.com', first_name: 'Ann' }, { email: 'bo@example.com', first_name: '' }, { email: 'cy@example.com', first_name: 'Cy' }],
    });
    await o.call('POST', '/api/contacts', { email: 'not-on-list@example.com' });
    const cy = (await o.call('GET', '/api/contacts')).body.contacts.find((c) => c.email === 'cy@example.com');
    await o.call('POST', '/api/contacts/bulk', { action: 'unsubscribe', ids: [cy.id] });

    const draft = (await o.call('POST', '/api/campaigns')).body;
    assert.equal(draft.status, 'draft');
    const template = (await o.call('GET', '/api/templates')).body.find((t) => t.name === 'Classic');
    await o.call('PUT', `/api/campaigns/${draft.id}`, {
      subject: 'Hello {{first_name|friend}}',
      preheader: 'This month',
      template_id: template.id,
      body_html: '<p>Hi {{first_name|there}}, <a href="https://acme.test/sale">see the sale</a>.</p>',
      audience: { type: 'lists', listIds: [imported.listId] },
    });
    assert.equal((await o.call('POST', '/api/campaigns/audience', { audience: { type: 'lists', listIds: [imported.listId] } })).body.count, 2);

    const started = await o.call('POST', `/api/campaigns/${draft.id}/send`);
    assert.equal(started.status, 200);
    assert.equal(started.body.status, 'sending');
    assert.equal((await o.call('PUT', `/api/campaigns/${draft.id}`, { subject: 'changed' })).status, 409);

    const done = await o.waitUntilSent(draft.id);
    assert.equal(done.status, 'sent');
    assert.deepEqual({ sent: done.sent, failed: done.failed, total: done.total }, { sent: 2, failed: 0, total: 2 });
    assert.deepEqual(smtp.received.map((m) => m.to[0]).sort(), ['ann@example.com', 'bo@example.com']);

    const toAnn = smtp.received.find((m) => m.to[0] === 'ann@example.com');
    assert.match(toAnn.raw, /^Subject: Hello Ann$/m);
    assert.match(toAnn.raw, /^From: Acme News <news@acme\.test>$/m);
    assert.match(toAnn.raw, /^List-Unsubscribe: <https:\/\/news\.acme\.test\/u\/[A-Za-z0-9_-]+>, <mailto:news@acme\.test/m);
    assert.match(toAnn.raw, /^List-Unsubscribe-Post: List-Unsubscribe=One-Click$/m);
    // Links are counted through Opios (tested in full below); the message still opens the sale.
    assert.match(toAnn.text, /Hi Ann, <a href="https:\/\/news\.acme\.test\/c\/\d+\/\d+"/);
    assert.match(toAnn.text, /see the sale \(https:\/\/news\.acme\.test\/c\/\d+\/\d+\)/, 'plain-text part');
    assert.match(toAnn.text, /1 Main St/);
    assert.match(toAnn.text, /<td class="content" style="[^"]*font-family/, 'styles copied onto the tags');
    const toBo = smtp.received.find((m) => m.to[0] === 'bo@example.com');
    assert.match(toBo.raw, /^Subject: Hello friend$/m);
    assert.match(toBo.text, /Hi there,/);

    // The unsubscribe link in the email works.
    const link = toAnn.raw.match(/https:\/\/news\.acme\.test\/u\/([A-Za-z0-9_-]+)/)[1];
    const pageBefore = await o.call('GET', `/u/${link}`);
    assert.match(pageBefore.body, /Unsubscribe\?/);
    const after = await fetch(`${o.base}/u/${link}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' });
    assert.equal(after.status, 200);
    const ann = (await o.call('GET', '/api/contacts')).body.contacts.find((c) => c.email === 'ann@example.com');
    assert.equal(ann.status, 'unsubscribed');
    assert.equal((await o.call('GET', '/u/not-a-real-token-at-all')).status, 404);

    // A duplicate is a fresh draft; it now goes only to Bo.
    const copy = (await o.call('POST', `/api/campaigns/${draft.id}/duplicate`)).body;
    assert.equal(copy.status, 'draft');
    assert.equal((await o.call('POST', '/api/campaigns/audience', { audience: copy.audience })).body.count, 1);
  } finally {
    await o.close();
    await smtp.close();
  }
});

test('a wrong email password pauses sending; resume once it is fixed', async () => {
  const smtp = await startSmtp();
  const o = await startOpios();
  try {
    await o.call('POST', '/api/auth/setup', { username: 'me', password: 'long-enough-1' });
    const account = { provider: 'other', host: '127.0.0.1', port: smtp.port, security: 'none', user: 'mailer', pass: 'wrong-password', fromEmail: 'news@acme.test' };
    await o.call('PUT', '/api/settings/smtp', account);
    await o.call('PUT', '/api/settings/general', { ratePerMinute: 600 });
    await o.call('POST', '/api/contacts', { email: 'ann@example.com' });
    await o.call('POST', '/api/contacts', { email: 'bo@example.com' });

    const verify = await o.call('POST', '/api/settings/smtp/verify', account);
    assert.equal(verify.status, 502);
    assert.match(verify.body.error, /turned down the username and password/);

    const draft = (await o.call('POST', '/api/campaigns')).body;
    await o.call('PUT', `/api/campaigns/${draft.id}`, { subject: 'Hi', body_html: '<p>Hello</p>' });
    await o.call('POST', `/api/campaigns/${draft.id}/send`);
    const paused = await o.waitUntilSent(draft.id);
    assert.equal(paused.status, 'paused');
    assert.match(paused.pause_reason, /turned down the username and password/);
    assert.equal(paused.waiting, 2);
    assert.equal(smtp.received.length, 0);

    await o.call('PUT', '/api/settings/smtp', { ...account, pass: 'right-password' });
    assert.equal((await o.call('POST', `/api/campaigns/${draft.id}/resume`)).status, 200);
    const done = await o.waitUntilSent(draft.id);
    assert.equal(done.status, 'sent');
    assert.equal(done.sent, 2);

    // A test email goes straight out, marked as a test.
    const sent = await o.call('POST', '/api/campaigns/test', { to: 'me@acme.test', subject: 'Draft', body_html: '<p>Body</p>' });
    assert.equal(sent.status, 200);
    assert.match(smtp.received.at(-1).raw, /^Subject: \[Test\] Draft$/m);
  } finally {
    await o.close();
    await smtp.close();
  }
});

test('an email cut off by a restart is marked failed, not sent twice', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opios-test-'));
  try {
    const first = createApp({ dataDir, log: quiet });
    first.db.prepare("INSERT INTO campaigns (subject, body_html, status, created_at, updated_at) VALUES ('x', '<p>x</p>', 'cancelled', '', '')").run();
    first.db.prepare("INSERT INTO campaign_recipients (campaign_id, email, status) VALUES (1, 'a@b.co', 'sending')").run();
    await first.close();
    const again = createApp({ dataDir, log: quiet });
    const row = again.db.prepare('SELECT status, error FROM campaign_recipients').get();
    assert.equal(row.status, 'failed');
    assert.match(row.error, /may or may not have arrived/);
    await again.close();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('brands: updates go into the brand’s newsletter once, to its subscribers, who unsubscribe from it alone', async () => {
  const smtp = await startSmtp();
  const o = await startOpios();
  try {
    await o.call('POST', '/api/auth/setup', { username: 'me', password: 'long-enough-1' });
    await o.call('PUT', '/api/settings/smtp', { provider: 'other', host: '127.0.0.1', port: smtp.port, security: 'none', user: 'mailer', pass: 'right-password', fromEmail: 'news@acme.test' });
    await o.call('PUT', '/api/settings/general', { publicUrl: 'https://news.acme.test', ratePerMinute: 600, timeZone: 'America/New_York' });

    const phansora = (await o.call('POST', '/api/brands', { name: 'Phansora', color: '#7c3aed', from_name: 'Phansora' })).body;
    assert.equal(phansora.heading, 'Phansora Updates');
    const skylanex = (await o.call('POST', '/api/brands', { name: 'Skylanex' })).body;
    const talari = (await o.call('POST', `/api/brands/${phansora.id}/products`, { name: 'Talari' })).body.products[0];
    await o.call('POST', '/api/updates', { product_id: talari.id, title: 'Spine templates', body: 'Five layouts\nfor every frame.', link: 'https://phansora.com/talari', happened_at: '2026-10-20T15:00:00Z' });
    await o.call('POST', '/api/updates', { product_id: talari.id, title: 'Not ready yet', status: 'draft' });
    assert.equal((await o.call('POST', '/api/updates', { product_id: talari.id, title: 'Bad link', link: 'javascript:alert(1)' })).status, 400);

    // A script adds an update with an API key, naming a product that doesn't exist yet.
    const key = (await o.call('POST', '/api/api-keys', { name: 'Deploys' })).body.key;
    assert.match(key, /^opk_/);
    const post = (k, body) => fetch(`${o.base}/api/v1/updates`, { method: 'POST', headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await post('opk_wrong', { brand: 'Phansora', product: 'X', title: 'Y' })).status, 401);
    const viaApi = await post(key, { brand: 'Phansora', product: 'Narrava Studio', title: 'Lyric captions', kind: 'improved' });
    assert.equal(viaApi.status, 201);
    assert.equal((await viaApi.json()).product_name, 'Narrava Studio');
    assert.equal((await post(key, { brand: 'Nope', product: 'X', title: 'Y' })).status, 404);
    for (const kind of ['banana', 'toString']) {
      assert.equal((await post(key, { brand: 'Phansora', product: 'Never Added', title: 'Y', kind })).status, 400, kind);
    }
    assert.doesNotMatch(JSON.stringify((await o.call('GET', '/api/brands')).body), /Never Added/);

    await o.call('POST', '/api/contacts', { email: 'ann@example.com', first_name: 'Ann', brand_ids: [phansora.id, skylanex.id] });
    await o.call('POST', '/api/contacts', { email: 'bo@example.com', brand_ids: [skylanex.id] });
    const cy = (await o.call('POST', '/api/contacts', { email: 'cy@example.com', brand_ids: [phansora.id] })).body;
    await o.call('POST', '/api/contacts/bulk', { action: 'unsubscribe_brand', brand_id: phansora.id, ids: [cy.id] });

    const template = (await o.call('POST', '/api/templates', { starter: 'updates', brand_id: phansora.id })).body;
    assert.equal(template.kind, 'blocks');
    assert.equal(template.name, 'Phansora updates');
    assert.match(template.html, /\{\{updates\}\}/);
    assert.match(template.html, /#7c3aed/i);
    const noMessage = { ...template.design, blocks: template.design.blocks.filter((b) => b.type !== 'content') };
    assert.equal((await o.call('PUT', `/api/templates/${template.id}`, { name: 'x', brand_id: phansora.id, design: noMessage })).status, 400);

    const send = async (subject) => {
      const draft = (await o.call('POST', '/api/campaigns', { brand_id: phansora.id })).body;
      assert.equal(draft.template_id, template.id, 'the brand’s own template');
      await o.call('PUT', `/api/campaigns/${draft.id}`, { subject, body_html: '<p>Hi {{first_name}}</p>' });
      assert.equal((await o.call('POST', '/api/campaigns/audience', { audience: draft.audience, brand_id: phansora.id })).body.count, 1);
      assert.equal((await o.call('POST', `/api/campaigns/${draft.id}/send`)).status, 200);
      return o.waitUntilSent(draft.id);
    };
    const first = await send('October');
    assert.equal(first.sent, 1);
    const mail = smtp.received.at(-1);
    assert.deepEqual(mail.to, ['ann@example.com']);
    assert.match(mail.raw, /^From: Phansora <news@acme\.test>$/m);
    assert.match(mail.text, /Phansora Updates/);
    assert.match(mail.text, /Spine templates/);
    assert.match(mail.text, /Lyric captions/);
    assert.match(mail.text, /Oct 20, 2026/);
    assert.doesNotMatch(mail.text, /Not ready yet/);
    const link = mail.raw.match(/https:\/\/news\.acme\.test\/u\/([A-Za-z0-9_-]+)\?b=(\d+)/);
    assert.equal(Number(link[2]), phansora.id);

    // Both updates went out, so the next newsletter has none to repeat.
    const updates = (await o.call('GET', `/api/updates?brand_id=${phansora.id}`)).body;
    assert.deepEqual(updates.filter((u) => u.sent).map((u) => u.title).sort(), ['Lyric captions', 'Spine templates']);
    await send('November');
    assert.doesNotMatch(smtp.received.at(-1).text, /Spine templates/);

    // A copy of a message that went out carries the same updates, though they count as sent now.
    const carried = updates.filter((u) => u.sent).map((u) => u.id);
    const duplicate = async (id) => (await o.call('POST', `/api/campaigns/${id}/duplicate`)).body;
    const again = await duplicate(first.id);
    assert.equal(again.updates_mode, 'pick');
    assert.deepEqual(again.update_ids, carried);
    await o.call('POST', `/api/campaigns/${again.id}/send`);
    await o.waitUntilSent(again.id);
    assert.match(smtp.received.at(-1).text, /Spine templates/);
    assert.match(smtp.received.at(-1).text, /Lyric captions/);

    // A copy of a draft keeps its choice: picked ones in their order, or automatic.
    const picked = (await o.call('POST', '/api/campaigns', { brand_id: phansora.id })).body;
    assert.equal((await duplicate(picked.id)).updates_mode, 'auto');
    await o.call('PUT', `/api/campaigns/${picked.id}`, { updates_mode: 'pick', update_ids: [...carried].reverse() });
    const pickedCopy = await duplicate(picked.id);
    assert.equal(pickedCopy.updates_mode, 'pick');
    assert.deepEqual(pickedCopy.update_ids, [...carried].reverse());

    // An update taken back to draft since it went out is not carried again.
    const [kept, takenBack] = updates.filter((u) => u.sent);
    await o.call('PUT', `/api/updates/${takenBack.id}`, { ...takenBack, status: 'draft' });
    assert.deepEqual((await duplicate(first.id)).update_ids, [kept.id]);

    // Unsubscribing from Phansora leaves Skylanex alone.
    await fetch(`${o.base}/u/${link[1]}?b=${phansora.id}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' });
    const ann = (await o.call('GET', '/api/contacts')).body.contacts.find((c) => c.email === 'ann@example.com');
    assert.equal(ann.status, 'subscribed');
    assert.deepEqual(ann.brands, { [phansora.id]: 'unsubscribed', [skylanex.id]: 'subscribed' });
  } finally {
    await o.close();
    await smtp.close();
  }
});

test('pictures upload, are checked by their bytes, and are served publicly for mail apps', async () => {
  const o = await startOpios();
  try {
    await o.call('POST', '/api/auth/setup', { username: 'me', password: 'long-enough-1' });
    const png = await sharp({ create: { width: 40, height: 20, channels: 4, background: { r: 20, g: 90, b: 200, alpha: 0.5 } } }).png().toBuffer();
    const anonymous = await fetch(`${o.base}/api/media`, { method: 'POST', headers: { 'content-type': 'image/png' }, body: png });
    assert.equal(anonymous.status, 401, 'needs the login');
    assert.equal((await o.callRaw('POST', '/api/media', Buffer.alloc(0), { 'content-type': 'image/png' })).status, 400, 'an empty upload is turned away');
    const sent = await o.callRaw('POST', '/api/media', png, { 'content-type': 'image/png', 'x-file-name': 'logo.png' });
    assert.equal(sent.status, 201);
    assert.match(sent.body.url, /\/media\/[A-Za-z0-9_-]+\.png$/);
    const file = await fetch(sent.body.url.replace(/^https?:\/\/[^/]+/, o.base));
    assert.equal(file.status, 200);
    assert.equal(file.headers.get('content-type'), 'image/png');
    const notPicture = await o.callRaw('POST', '/api/media', Buffer.from('<svg onload="alert(1)"></svg>'), { 'content-type': 'image/png' });
    assert.equal(notPicture.status, 415);
    // Only a PNG's first bytes, and nothing a picture could be drawn from.
    const header = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
    assert.equal((await o.callRaw('POST', '/api/media', header, { 'content-type': 'image/png' })).status, 415);
    assert.deepEqual([sent.body.width, sent.body.height], [40, 20]);

    // A phone photo is made 1200 px wide, as a JPEG, and the library knows its size.
    const photo = await sharp({ create: { width: 3000, height: 2000, channels: 3, noise: { type: 'gaussian', mean: 128, sigma: 40 } } }).png().toBuffer();
    const big = await o.callRaw('POST', '/api/media', photo, { 'content-type': 'image/png', 'x-file-name': 'IMG_0001.png' });
    assert.equal(big.status, 201);
    assert.match(big.body.url, /\.jpg$/);
    assert.deepEqual([big.body.width, big.body.height, big.body.type], [1200, 800, 'image/jpeg']);
    const kept = fs.readFileSync(path.join(o.dataDir, 'media', big.body.file));
    assert.deepEqual([(await sharp(kept).metadata()).width, big.body.size], [1200, kept.length]);
    assert.ok(kept.length < photo.length / 4);
  } finally {
    await o.close();
  }
});

test('signup from a website: closed until email is set up, then stored only once confirmed', async () => {
  const smtp = await startSmtp();
  const o = await startOpios();
  const post = (url, fields) => fetch(o.base + url, { method: 'POST', body: new URLSearchParams(fields) })
    .then(async (r) => ({ status: r.status, body: await r.text() }));
  try {
    await o.call('POST', '/api/auth/setup', { username: 'me', password: 'long-enough-1' });
    await o.call('POST', '/api/brands', { name: 'Phansora' });
    assert.deepEqual((await o.call('GET', '/join/open?brand=Phansora')).body, { open: false });
    assert.equal((await post('/join', { brand: 'Phansora', email: 'new@example.com' })).status, 503);

    await o.call('PUT', '/api/settings/smtp', { provider: 'other', host: '127.0.0.1', port: smtp.port, security: 'none', user: 'mailer', pass: 'right-password', fromEmail: 'news@example.com' });
    await o.call('PUT', '/api/settings/general', { publicUrl: 'https://news.example.com', ratePerMinute: 20 });
    assert.deepEqual((await o.call('GET', '/join/open?brand=Phansora')).body, { open: true });
    assert.equal((await post('/join', { brand: 'Phansora', email: 'nope' })).status, 400);
    assert.equal((await post('/join', { brand: 'Phansora', email: 'bot@example.com', company: 'x' })).status, 200);
    assert.equal(smtp.received.length, 0);

    assert.equal((await post('/join', { brand: 'Phansora', email: ' New@Example.com ' })).status, 200);
    assert.deepEqual(smtp.received[0].to, ['new@example.com']);
    assert.equal((await o.call('GET', '/api/contacts')).body.contacts.length, 0);

    const t = smtp.received[0].text.replace(/\r\n/g, '\n').match(/join\/confirm\?t=([\w-]+\.[\w-]+)/)[1];
    assert.equal((await post(`/join/confirm?t=${t}x`, {})).status, 404);
    assert.equal((await post(`/join/confirm?t=${t}`, {})).status, 200);
    const { contacts } = (await o.call('GET', '/api/contacts')).body;
    assert.equal(contacts[0].email, 'new@example.com');
    assert.equal(contacts[0].source, 'signup');
    assert.deepEqual(Object.values(contacts[0].brands), ['subscribed']);
  } finally {
    await o.close();
    await smtp.close();
  }
});

test('coming back for one brand after stopping all emails brings back only that brand', async () => {
  const smtp = await startSmtp();
  const o = await startOpios();
  const post = (url, fields = {}) => fetch(o.base + url, { method: 'POST', body: new URLSearchParams(fields) })
    .then(async (r) => ({ status: r.status, body: await r.text() }));
  try {
    await o.call('POST', '/api/auth/setup', { username: 'me', password: 'long-enough-1' });
    await o.call('PUT', '/api/settings/smtp', { provider: 'other', host: '127.0.0.1', port: smtp.port, security: 'none', user: 'mailer', pass: 'right-password', fromEmail: 'news@example.com' });
    await o.call('PUT', '/api/settings/general', { publicUrl: 'https://news.example.com', ratePerMinute: 20 });
    const a = (await o.call('POST', '/api/brands', { name: 'Phansora' })).body.id;
    const b = (await o.call('POST', '/api/brands', { name: 'Skylanex' })).body.id;
    const add = async (email) => {
      const { id } = (await o.call('POST', '/api/contacts', { email, brand_ids: [a, b] })).body;
      return { id, token: o.opios.db.prepare('SELECT token FROM contacts WHERE id = ?').get(id).token };
    };
    const state = async ({ id }) => {
      const c = (await o.call('GET', '/api/contacts')).body.contacts.find((x) => x.id === id);
      return { status: c.status, a: c.brands[a], b: c.brands[b] };
    };
    const onlyA = { status: 'subscribed', a: 'subscribed', b: 'unsubscribed' };
    const both = { status: 'subscribed', a: 'subscribed', b: 'subscribed' };

    // Signing up on one brand's website.
    const ann = await add('ann@example.com');
    await post(`/u/${ann.token}/all`);
    await post('/join', { brand: 'Phansora', email: 'ann@example.com' });
    const t = smtp.received.at(-1).text.replace(/\r\n/g, '\n').match(/join\/confirm\?t=([\w-]+\.[\w-]+)/)[1];
    assert.equal((await post(`/join/confirm?t=${t}`)).status, 200);
    assert.deepEqual(await state(ann), onlyA);

    // The button on the page one brand's email opens, which names that brand.
    const bo = await add('bo@example.com');
    await post(`/u/${bo.token}/all`);
    const opened = await (await fetch(`${o.base}/u/${bo.token}?b=${a}`)).text();
    assert.match(opened, /subscribe me again to Phansora Updates/);
    assert.match(opened, new RegExp(`action="${bo.token}/resubscribe\\?b=${a}"`));
    await post(`/u/${bo.token}/resubscribe?b=${a}`);
    assert.deepEqual(await state(bo), onlyA);

    // Undoing "stop all" itself brings back what they had, and one brand never touches another
    // for someone who hadn't stopped all emails.
    const cy = await add('cy@example.com');
    const stopped = await post(`/u/${cy.token}/all`);
    assert.doesNotMatch(stopped.body, /resubscribe\?b=/);
    await post(`/u/${cy.token}/resubscribe`);
    assert.deepEqual(await state(cy), both);
    await post(`/u/${cy.token}?b=${a}`);
    await post(`/u/${cy.token}/resubscribe?b=${a}`);
    assert.deepEqual(await state(cy), both);
  } finally {
    await o.close();
    await smtp.close();
  }
});

test('an address the mail server says doesn’t exist is set aside; other refusals are not', async () => {
  const refuse = {
    'gone@example.com': [550, '5.1.1 The email account that you tried to reach does not exist'],
    'full@example.com': [552, '5.2.2 Mailbox full'],
    'blocked@example.com': [550, '5.7.1 Message refused as spam, user not found on allow list'],
  };
  const smtp = await startSmtp({ refuse });
  const o = await startOpios();
  try {
    await o.call('POST', '/api/auth/setup', { username: 'me', password: 'long-enough-1' });
    await o.call('PUT', '/api/settings/smtp', { provider: 'other', host: '127.0.0.1', port: smtp.port, security: 'none', user: 'mailer', pass: 'right-password', fromEmail: 'news@acme.test' });
    await o.call('PUT', '/api/settings/general', { ratePerMinute: 600 });
    for (const email of ['ann@example.com', ...Object.keys(refuse)]) await o.call('POST', '/api/contacts', { email });
    const send = async () => {
      const draft = (await o.call('POST', '/api/campaigns')).body;
      await o.call('PUT', `/api/campaigns/${draft.id}`, { subject: 'Hi', body_html: '<p>Hello</p>' });
      await o.call('POST', `/api/campaigns/${draft.id}/send`);
      return o.waitUntilSent(draft.id);
    };
    const gone = async () => (await o.call('GET', '/api/contacts')).body.contacts.find((c) => c.email === 'gone@example.com');

    const first = await send();
    assert.deepEqual({ status: first.status, sent: first.sent, failed: first.failed, retryable: first.retryable }, { status: 'sent', sent: 1, failed: 3, retryable: 2 });
    assert.match(first.recipients.find((r) => r.email === 'gone@example.com').error, /set aside.*does not exist/);
    assert.ok((await gone()).bounced_at);
    assert.equal((await gone()).status, 'subscribed');
    const { body: overview } = await o.call('GET', '/api/overview');
    assert.equal(overview.contacts.subscribed, 3);

    const second = await send();
    assert.equal(second.total, 3, 'the set-aside address is left out of the next message');

    // Sending the failed ones again leaves it out too.
    await o.call('POST', `/api/campaigns/${first.id}/retry`);
    const retried = await o.waitUntilSent(first.id);
    assert.equal(retried.failed, 3);
    assert.equal(retried.retryable, 2);

    // Asking to try the address again brings it back; so does correcting it.
    const contact = await gone();
    await o.call('PUT', `/api/contacts/${contact.id}`, { email: contact.email, try_again: true });
    assert.equal((await gone()).bounced_at, null);
    assert.equal((await send()).total, 4);
    assert.ok((await gone()).bounced_at);
    const fixed = await o.call('PUT', `/api/contacts/${contact.id}`, { email: 'found@example.com' });
    assert.equal(fixed.body.bounced_at, null);
  } finally {
    await o.close();
    await smtp.close();
  }
});

test('link clicks: each link is counted when opened, nobody is identified, and the off switch leaves links unchanged', async () => {
  const smtp = await startSmtp();
  const o = await startOpios();
  try {
    await o.call('POST', '/api/auth/setup', { username: 'me', password: 'long-enough-1' });
    await o.call('PUT', '/api/settings/smtp', { provider: 'other', host: '127.0.0.1', port: smtp.port, security: 'none', user: 'mailer', pass: 'right-password', fromEmail: 'news@acme.test' });
    await o.call('PUT', '/api/settings/general', { publicUrl: 'https://news.acme.test', ratePerMinute: 600 });
    assert.equal((await o.call('GET', '/api/settings')).body.general.trackClicks, true, 'counting is on unless turned off');
    await o.call('POST', '/api/contacts', { email: 'ann@example.com', first_name: 'Ann' });
    await o.call('POST', '/api/contacts', { email: 'bo@example.com', first_name: 'Bo' });

    const body = '<p>Hi {{first_name}}, <a href="https://acme.test/sale?a=1&amp;b=2">see the sale</a>, '
      + '<a href="https://acme.test/sale?a=1&amp;b=2">the same sale again</a>, <a href="mailto:help@acme.test">write to us</a>, '
      + '<a href="https://acme.test/about">About us</a>, or <a href="https://acme.test/pic"><img src="https://acme.test/i.png" alt="Product picture" width="10" height="10"></a>.</p>';
    const draft = (await o.call('POST', '/api/campaigns')).body;
    await o.call('PUT', `/api/campaigns/${draft.id}`, { subject: 'Hi {{first_name}}', body_html: body });
    assert.equal((await o.call('POST', `/api/campaigns/${draft.id}/send`)).status, 200);
    const done = await o.waitUntilSent(draft.id);
    assert.equal(done.link_tracking, 1);
    assert.deepEqual(done.links.map(({ url, label, clicks }) => ({ url, label, clicks })), [
      { url: 'https://acme.test/sale?a=1&b=2', label: 'see the sale', clicks: 0 },
      { url: 'https://acme.test/about', label: 'About us', clicks: 0 },
      { url: 'https://acme.test/pic', label: 'Product picture', clicks: 0 },
    ]);
    const [sale, about, pic] = done.links;
    const [ann, bo] = ['ann@example.com', 'bo@example.com'].map((email) => smtp.received.find((m) => m.to[0] === email));
    const tracked = (link) => `https://news.acme.test/c/${done.id}/${link.id}`;

    // Emails carry Opios's short address for each web link, with no contact or token in it, so
    // everyone's clicks on a link count together. The same address is the same link row.
    assert.match(ann.text, new RegExp(`href="${tracked(sale).replace(/[.]/g, '\\.')}"`));
    assert.match(bo.text, new RegExp(`href="${tracked(sale).replace(/[.]/g, '\\.')}"`));
    assert.doesNotMatch(ann.text, /href="https:\/\/acme\.test\/sale/);
    assert.match(ann.text, /href="mailto:help@acme\.test"/, 'email addresses stay as they are');
    assert.match(ann.text, /href="https:\/\/news\.acme\.test\/u\/[A-Za-z0-9_-]+"/, 'the unsubscribe link is not counted');
    const sold = ann.text.match(/see the sale \(https:\/\/news\.acme\.test\/c\/\d+\/\d+\)/);
    assert.ok(sold, 'the plain-text part has the counted link too');
    assert.doesNotMatch(sold[0], /ann@|example|token/i);
    assert.match(bo.text, /see the sale \(https:\/\/news\.acme\.test\/c\/\d+\/\d+\)/);

    // Opening a link counts it and sends the reader on to the real address.
    const click = (link) => o.call('GET', `/c/${done.id}/${link.id}`);
    const first = await click(sale);
    assert.equal(first.status, 302);
    assert.equal(first.headers.get('location'), 'https://acme.test/sale?a=1&b=2');
    assert.equal(first.headers.get('cache-control'), 'no-store');
    await click(sale);
    const head = await fetch(`${o.base}/c/${done.id}/${about.id}`, { method: 'HEAD', redirect: 'manual' });
    assert.equal(head.status, 302);
    await click(about);
    const after = (await o.call('GET', `/api/campaigns/${draft.id}`)).body;
    assert.deepEqual(after.links.map((l) => l.clicks), [2, 1, 0], 'a HEAD check does not count as a click');
    assert.equal((await o.call('GET', `/c/${done.id}/999999`)).status, 404);
    assert.equal((await o.call('GET', `/c/abc/${sale.id}`)).status, 404);
    assert.equal(pic.clicks, 0);

    // A test email's links aren't counted either.
    assert.equal((await o.call('POST', '/api/campaigns/test', { to: 'me@acme.test', subject: 'Draft', body_html: '<p><a href="https://acme.test/sale">sale</a></p>' })).status, 200);
    assert.match(smtp.received.at(-1).text, /href="https:\/\/acme\.test\/sale"/);
    assert.deepEqual((await o.call('GET', `/api/campaigns/${draft.id}`)).body.links.map((l) => l.clicks), [2, 1, 0]);

    // The off switch: old links still take readers where they point, but no longer count.
    const rest = (await o.call('GET', '/api/settings')).body.general;
    await o.call('PUT', '/api/settings/general', { ...rest, trackClicks: false });
    const old = await click(sale);
    assert.equal(old.status, 302);
    assert.equal(old.headers.get('location'), 'https://acme.test/sale?a=1&b=2');
    assert.deepEqual((await o.call('GET', `/api/campaigns/${draft.id}`)).body.links.map((l) => l.clicks), [2, 1, 0]);
    // A form that leaves the switch out keeps it off.
    const { trackClicks, ...withoutSwitch } = rest;
    await o.call('PUT', '/api/settings/general', withoutSwitch);
    assert.equal((await o.call('GET', '/api/settings')).body.general.trackClicks, false);
    const { trackClicks: _left, ...saved } = rest;

    // A message sent with counting off has plain links and says so in its report.
    const plain = (await o.call('POST', '/api/campaigns')).body;
    await o.call('PUT', `/api/campaigns/${plain.id}`, { subject: 'Off', body_html: body });
    await o.call('POST', `/api/campaigns/${plain.id}/send`);
    const off = await o.waitUntilSent(plain.id);
    assert.equal(off.link_tracking, 0);
    assert.deepEqual(off.links, []);
    const offMail = smtp.received.at(-1);
    assert.match(offMail.text, /href="https:\/\/acme\.test\/sale\?a=1&amp;b=2"/);
    assert.match(offMail.text, /see the sale \(https:\/\/acme\.test\/sale\?a=1&b=2\)/);
    assert.doesNotMatch(offMail.text, /news\.acme\.test\/c\//);

    // Switched back on without a public web address, links are sent unchanged too.
    await o.call('PUT', '/api/settings/general', { ...saved, trackClicks: true, publicUrl: '' });
    const nowhere = (await o.call('POST', '/api/campaigns')).body;
    await o.call('PUT', `/api/campaigns/${nowhere.id}`, { subject: 'No address', body_html: body });
    await o.call('POST', `/api/campaigns/${nowhere.id}/send`);
    const untracked = await o.waitUntilSent(nowhere.id);
    assert.equal(untracked.link_tracking, 0);
    assert.deepEqual(untracked.links, []);
    assert.doesNotMatch(smtp.received.at(-1).text, /\/c\//);
  } finally {
    await o.close();
    await smtp.close();
  }
});

test('schedule: a draft goes out at its time, weekly sends only what is new, and a late one is skipped', async () => {
  const smtp = await startSmtp();
  const o = await startOpios();
  try {
    await o.call('POST', '/api/auth/setup', { username: 'me', password: 'long-enough-1' });
    await o.call('PUT', '/api/settings/smtp', { provider: 'other', host: '127.0.0.1', port: smtp.port, security: 'none', user: 'mailer', pass: 'right-password', fromEmail: 'news@acme.test' });
    await o.call('PUT', '/api/settings/general', { publicUrl: 'https://news.acme.test', ratePerMinute: 600, timeZone: 'America/New_York' });
    const brand = (await o.call('POST', '/api/brands', { name: 'Acme' })).body;
    const product = (await o.call('POST', `/api/brands/${brand.id}/products`, { name: 'App' })).body.products[0];
    const update = (title) => o.call('POST', '/api/updates', { product_id: product.id, title });
    await update('First thing');
    await o.call('POST', '/api/contacts', { email: 'ann@example.com', brand_ids: [brand.id] });
    await o.call('POST', '/api/templates', { starter: 'updates', brand_id: brand.id });

    const draft = (await o.call('POST', '/api/campaigns', { brand_id: brand.id })).body;
    await o.call('PUT', `/api/campaigns/${draft.id}`, { subject: 'Weekly news', body_html: '<p>Hi</p>' });
    const url = `/api/campaigns/${draft.id}/schedule`;
    const when = { date: '2035-01-07', time: '09:00', repeat: 'weekly', time_zone: 'America/New_York' };
    assert.equal((await o.call('PUT', url, { ...when, date: '2020-01-05' })).status, 400, 'in the past');
    assert.equal((await o.call('PUT', url, { ...when, date: 'soon' })).status, 400);

    // The time zone in Settings wins over the browser’s.
    const scheduled = (await o.call('PUT', url, { ...when, time_zone: 'Europe/Paris' })).body;
    assert.equal(scheduled.schedule_at, '2035-01-07T14:00:00.000Z');
    assert.equal(scheduled.status, 'draft');
    // Locked until cancelled.
    assert.equal((await o.call('PUT', `/api/campaigns/${draft.id}`, { subject: 'Other' })).status, 409);
    assert.equal((await o.call('POST', `/api/campaigns/${draft.id}/send`)).status, 409);

    const tick = (at) => o.opios.scheduler.tick(new Date(at));
    const get = async (id) => (await o.call('GET', `/api/campaigns/${id}`)).body;
    const all = async () => (await o.call('GET', '/api/campaigns')).body;

    tick('2035-01-07T13:59:00Z');
    assert.equal((await all()).length, 1, 'not yet');
    tick('2035-01-07T14:00:10Z');
    const [first] = (await all()).filter((m) => m.id !== draft.id);
    assert.equal((await o.waitUntilSent(first.id)).sent, 1);
    assert.match(smtp.received.at(-1).text, /First thing/);
    assert.equal((await get(draft.id)).schedule_at, '2035-01-14T14:00:00.000Z');

    // Nothing new: the week is skipped and says so.
    tick('2035-01-14T14:00:10Z');
    assert.equal((await all()).length, 2);
    assert.match((await get(draft.id)).schedule_note, /no new updates/);

    // Opios was off all day: missed, not sent late.
    await update('Second thing');
    tick('2035-01-21T23:00:00Z');
    assert.equal((await all()).length, 2);
    assert.match((await get(draft.id)).schedule_note, /wasn’t running/);

    tick('2035-01-28T14:00:10Z');
    const second = (await all()).find((m) => m.id !== draft.id && m.id !== first.id);
    await o.waitUntilSent(second.id);
    assert.match(smtp.received.at(-1).text, /Second thing/);
    assert.doesNotMatch(smtp.received.at(-1).text, /First thing/);
    assert.equal((await get(draft.id)).schedule_note, null);

    // Cancelled, then scheduled once: the draft itself goes out.
    assert.equal((await o.call('DELETE', url)).body.schedule_at, null);
    await o.call('PUT', url, { ...when, repeat: '' });
    await update('Third thing');
    tick('2035-01-07T14:00:10Z');
    const sent = await o.waitUntilSent(draft.id);
    assert.equal(sent.sent, 1);
    assert.equal(sent.schedule_at, null);
    assert.equal((await all()).length, 3);

    // Signed out, neither route answers.
    for (const method of ['PUT', 'DELETE']) {
      assert.equal((await fetch(`${o.base}${url}`, { method })).status, 401, method);
    }
  } finally {
    await o.close();
    await smtp.close();
  }
});
