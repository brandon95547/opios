import test from 'node:test';
import assert from 'node:assert/strict';
import { guessColumns, mapRows, parseCsv, splitNames, toCsv } from '../shared/csv.js';
import { isEmail } from '../shared/email.js';
import { linkAddress } from '../shared/link.js';
import { fillTags, htmlToText, renderEmail, renderSubject } from '../shared/render.js';

test('CSV: quotes, doubled quotes, line breaks inside quotes, CRLF and a byte-order mark', () => {
  const rows = parseCsv('﻿email,name\r\n"a@x.com","Smith, ""Jo"""\r\n"b@x.com","two\nlines"\r\n\r\n');
  assert.deepEqual(rows, [['email', 'name'], ['a@x.com', 'Smith, "Jo"'], ['b@x.com', 'two\nlines']]);
});

test('CSV: files saved with semicolons or tabs', () => {
  assert.deepEqual(parseCsv('email;first\na@x.com;Ann\n'), [['email', 'first'], ['a@x.com', 'Ann']]);
  assert.deepEqual(parseCsv('email\tfirst\na@x.com\tAnn'), [['email', 'first'], ['a@x.com', 'Ann']]);
});

test('CSV: columns are found by their names, or by their cells when there are no names', () => {
  const named = guessColumns([['Name', 'E-mail Address'], ['Ada Lovelace', 'ada@x.com']]);
  assert.equal(named.hasHeader, true);
  assert.equal(named.email, 1);
  assert.equal(named.name, 0);
  assert.deepEqual(mapRows([['Name', 'E-mail Address'], ['Ada King Lovelace', 'ada@x.com']], named), [
    { email: 'ada@x.com', first_name: 'Ada', last_name: 'King Lovelace' },
  ]);
  const bare = guessColumns([['Ann', 'ann@x.com'], ['Bo', 'bo@x.com']]);
  assert.equal(bare.hasHeader, false);
  assert.equal(bare.email, 1);
});

test('CSV: an export’s status and brand columns are read; other files get no such fields', () => {
  const rows = parseCsv(toCsv([['email', 'status', 'subscribed_to', 'unsubscribed', 'unsubscribed_from'], ['+a@x.com', 'unsubscribed', 'News; Shop', '2026-01-02', '-Deals']]));
  assert.deepEqual(mapRows(rows, guessColumns(rows)), [{
    email: '+a@x.com', first_name: '', last_name: '', status: 'unsubscribed', subscribed_to: 'News; Shop', unsubscribed_from: '-Deals', unsubscribed_at: '2026-01-02',
  }]);
  assert.deepEqual(splitNames('News; Shop;'), ['News', 'Shop']);
});

test('CSV export keeps formulas from running in spreadsheets', () => {
  assert.equal(toCsv([['=1+1', 'plain', 'a,b']]), "'=1+1,plain,\"a,b\"\r\n");
});

test('email addresses: plain ones pass, anything that could hide a second recipient fails', () => {
  for (const ok of ['a@b.co', 'first.last+tag@sub.example.org', ' Mixed@Example.COM ']) assert.equal(isEmail(ok), true, ok);
  for (const bad of ['', 'a', 'a@b', 'a b@c.com', '"a"@b.com', 'a@b.com,c@d.com', 'a@b.com>x', 'a..b@c.com', 'a@-b.com']) assert.equal(isEmail(bad), false, bad);
});

test('tags are filled and escaped, with fallbacks for empty values', () => {
  assert.equal(fillTags('Hi {{first_name|there}}, {{ email }} {{unknown}}', { first_name: '', email: '<a@b.c>' }), 'Hi there, &lt;a@b.c&gt; {{unknown}}');
  assert.equal(fillTags('{{address}}', { address: '1 Main\nTown' }), '1 Main<br>Town');
  assert.equal(fillTags('{{first_name}} & co', { first_name: 'A&B' }, { html: false }), 'A&B & co');
});

test('an email has the message in the template, the preview text, and always an unsubscribe link', () => {
  const html = renderEmail({
    templateHtml: '<html><body><main>{{content}}</main></body></html>',
    bodyHtml: '<p>Hi {{first_name}}</p>',
    subject: 'News for {{first_name}}',
    preheader: 'Quick update',
    contact: { first_name: 'Ann', email: 'ann@x.com' },
    general: { orgName: 'Acme' },
    unsubscribeUrl: 'https://n.example.com/u/abc',
  });
  assert.match(html, /<main><p>Hi Ann<\/p><\/main>/);
  assert.match(html, /data-preheader[^>]*>Quick update</);
  assert.match(html, /href="https:\/\/n\.example\.com\/u\/abc"/);
  assert.equal(renderSubject('News for {{first_name|you}}', { first_name: '' }), 'News for you');
});

test('the plain-text version keeps words and links, and drops styles and the preview text', () => {
  const text = htmlToText('<style>p{color:red}</style><div data-preheader>hidden</div><h2>Title</h2><p>See <a href="https://x.com/a?b=1&amp;c=2">this</a> &middot; now &rarr;</p><ul><li>One</li><li>Two</li></ul>');
  assert.equal(text, 'Title\n\nSee this (https://x.com/a?b=1&c=2) · now →\n\n• One\n• Two');
});

test('a visual design compiles to email HTML with places for the message and the updates', async () => {
  const { default: mjml } = await import('mjml');
  const { STARTER_DESIGNS, designProblem, designToMjml, normalizeDesign } = await import('../shared/design.js');
  const design = normalizeDesign({ ...STARTER_DESIGNS.updates.design, blocks: [...STARTER_DESIGNS.updates.design.blocks, { type: 'nope' }, { type: 'spacer', height: 9999 }] });
  assert.equal(design.blocks.at(-1).height, 120, 'values are kept in range');
  assert.equal(design.blocks.some((b) => b.type === 'nope'), false, 'unknown blocks are dropped');
  const { html, errors } = await mjml(designToMjml(design, { brand: { color: '#7c3aed' } }), { validationLevel: 'soft' });
  assert.deepEqual(errors, []);
  for (const tag of ['{{content}}', '{{updates}}', '{{brand_heading}}', '{{unsubscribe_url}}', '{{preheader}}']) assert.ok(html.includes(tag), tag);
  assert.match(html, /#7c3aed/i);
  assert.equal(designProblem({ blocks: [] }), 'A template needs a Message block, where each message goes.');
});

test('updates as email HTML: escaped, only web links, dated in the chosen time zone', async () => {
  const { renderUpdatesHtml, autoUpdates } = await import('../shared/updates.js');
  const html = renderUpdatesHtml([{ id: 1, kind: 'fixed', title: '<b>Bold</b> claim', body: 'Line one\nLine two', link: 'javascript:alert(1)', product_name: 'Talari', happened_at: '2026-10-27T03:00:00Z' }], { timeZone: 'America/New_York' });
  assert.match(html, /&lt;b&gt;Bold&lt;\/b&gt; claim/);
  assert.match(html, /Line one<br>Line two/);
  assert.doesNotMatch(html, /javascript:/);
  assert.match(html, /Oct 26, 2026/, 'still the 26th in New York');
  assert.equal(renderUpdatesHtml([]), '');
  const picked = autoUpdates([
    { id: 1, status: 'published', sent: false, happened_at: '2026-10-01' },
    { id: 2, status: 'published', sent: true, happened_at: '2026-10-05' },
    { id: 3, status: 'draft', sent: false, happened_at: '2026-10-06' },
    { id: 4, status: 'published', sent: false, happened_at: '2026-10-04' },
  ], 5);
  assert.deepEqual(picked.map((u) => u.id), [4, 1]);
});

test('the Classic template follows the rules for email that works in every common mail app', async () => {
  const { default: mjml } = await import('mjml');
  const { default: juice } = await import('juice');
  const { STARTER_DESIGNS, designToMjml, productsOptions, updatesOptions } = await import('../shared/design.js');
  const { renderUpdatesHtml } = await import('../shared/updates.js');
  const { renderProductsHtml } = await import('../shared/products.js');
  const design = structuredClone(STARTER_DESIGNS.classic.design);
  for (const b of design.blocks) {
    if (b.type === 'masthead') b.image = 'https://example.com/wordmark.png';
    if (b.type === 'cards') b.items.forEach((i) => { i.image = 'https://example.com/card.jpg'; });
    if (b.type === 'callout') { b.image = 'https://example.com/moon.png'; b.buttonHref = 'https://example.com/donate'; }
    if (b.type === 'footer') { b.logo = 'https://example.com/logo.png'; b.ornament = 'https://example.com/moons.png'; }
  }
  const brand = { id: 1, name: 'Phansora', heading: 'Phansora Updates', website: 'https://phansora.com', color: '#111111' };
  const updates = [1, 2, 3].map((n) => ({ id: n, kind: 'new', title: `Update ${n}`, body: 'A sentence about it.', link: 'https://example.com/u', image_url: 'https://example.com/u.jpg', product_name: 'Talari', happened_at: '2026-10-2' + n + 'T12:00:00Z' }));
  const products = [1, 2, 3, 4, 5].map((n) => ({ id: n, name: `Product ${n}`, version: '1.0', description: 'What it does.', url: 'https://example.com/p', image_url: 'https://example.com/p.jpg' }));
  const { html: template } = await mjml(designToMjml(design, { brand }), { validationLevel: 'soft' });
  const html = juice(renderEmail({
    templateHtml: template,
    bodyHtml: '<p>Hi {{first_name}},</p><p>The news.</p>',
    updatesHtml: renderUpdatesHtml(updates, updatesOptions(design, brand)),
    productsHtml: renderProductsHtml(products, productsOptions(design, brand)),
    subject: 'October', preheader: 'What’s new', contact: { first_name: 'Ann', email: 'ann@example.com' },
    general: { address: '1 Main St' }, brand, unsubscribeUrl: 'https://example.com/u/abc?b=1',
  }), { preserveImportant: true });

  assert.ok(Buffer.byteLength(html) < 102 * 1024, `under Gmail’s 102 KB clipping limit (${Math.round(Buffer.byteLength(html) / 1024)} KB)`);
  assert.match(html, /<meta name="viewport"/);
  assert.match(html, /<title>October<\/title>/);
  assert.match(html, /max-width:600px/, '600 pixels wide');
  assert.match(html, /<!--\[if mso/, 'markup for Outlook for Windows');
  assert.match(html, /role="presentation"/, 'layout tables marked as such for screen readers');
  assert.doesNotMatch(html, /<script|display:\s*(flex|grid)|position:\s*(absolute|fixed)/i, 'no scripts, flexbox, grid or positioning');
  for (const img of html.match(/<img\b[^>]*>/g)) {
    assert.match(img, /\salt(="|[\s>])/, `alt text, or an empty alt for decoration: ${img.slice(0, 80)}`);
    assert.match(img, /\s(width|height)="\d+"/, `a size Outlook reads: ${img.slice(0, 80)}`);
    assert.match(img, /\ssrc="https:\/\//, `a full web address: ${img.slice(0, 80)}`);
  }
  for (const [, href] of html.matchAll(/\shref="([^"]*)"/g)) {
    if (href.startsWith('https://fonts.googleapis.com')) continue;
    assert.match(href, /^(https:\/\/|mailto:)/, `a link that works from an inbox: ${href}`);
  }
  assert.doesNotMatch(html, /\{\{[a-z_]+\}\}/, 'every tag filled');
  const { today } = await import('../shared/render.js');
  assert.equal(html.split(today()).length - 1, 1, 'the date it’s sent, once');
  assert.doesNotMatch(html, /Oct 2\d, 2026/, 'no date on each update');
  assert.equal((html.match(/&bull;|•/g) || []).length, 3, 'the updates as bullets');
  assert.match(html, /Georgia/, 'a fallback for the web font');
});

test('the Dark template: the Minimal look, products two to a row, and the roadmap as rows', async () => {
  const { default: mjml } = await import('mjml');
  const { STARTER_DESIGNS, designToMjml, normalizeDesign, productsOptions, updatesOptions } = await import('../shared/design.js');
  const { renderUpdatesHtml } = await import('../shared/updates.js');
  const { renderProductsHtml } = await import('../shared/products.js');
  const design = structuredClone(STARTER_DESIGNS.dark.design);
  design.blocks.filter((b) => b.type === 'image').forEach((b) => { b.src = 'https://example.com/picture.jpg'; });
  const { html: template, errors } = await mjml(designToMjml(design), { validationLevel: 'soft' });
  assert.deepEqual(errors, []);
  const updates = [{ id: 1, kind: 'new', title: 'Six new looks', body: 'From <film> noir.', link: 'javascript:alert(1)', product_name: 'Studio', happened_at: '2026-12-20T12:00:00Z' }];
  const products = [1, 2, 3].map((n) => ({ id: n, name: `Product ${n}`, version: '1.0', description: 'What it does.', url: 'https://example.com/p', image_url: 'https://example.com/p.jpg' }));
  const html = renderEmail({
    templateHtml: template, bodyHtml: '<p>Hi.</p>', general: {}, contact: {}, subject: 'News', unsubscribeUrl: 'https://example.com/u',
    updatesHtml: renderUpdatesHtml(updates, updatesOptions(design)), productsHtml: renderProductsHtml(products, productsOptions(design)),
  });
  assert.ok(Buffer.byteLength(html) < 102 * 1024, 'under Gmail’s clipping limit');
  assert.match(html, /<img[^>]* width="600"/, 'the opening picture, edge to edge');
  assert.match(html, /Six new looks\. From &lt;film&gt; noir\./, 'an update as one line of words, escaped');
  assert.doesNotMatch(html, /javascript:/);
  assert.equal((html.match(/class="ob-half/g) || []).length, 3, 'products two to a row, on a phone too');
  assert.equal((html.match(/class="ob-half ob-half-end"/g) || []).length, 1, 'the second of a row ends it');
  assert.match(html, /border-radius:14px[^>]*>In progress</, 'a roadmap row with its label');
  assert.equal(normalizeDesign({ settings: { look: 'nope' } }).settings.look, 'classic', 'an unknown look is Classic');
  assert.equal(normalizeDesign({ settings: {} }).settings.look, 'classic', 'templates saved before looks stay Classic');
});

test('the Phansora and Skylanex templates: their brand on top, the message and news inside, and the donate line once at the end', async () => {
  const { default: juice } = await import('juice');
  const { BRAND_TEMPLATES } = await import('../server/starters.js');
  const { updatesOptions } = await import('../shared/design.js');
  const { renderUpdatesHtml } = await import('../shared/updates.js');
  // The donate line (Workflows.md): its words, once, with the link going to the donate page.
  const ASK = 'If this was worth your time, you can support the work:';
  const DONATE = `${ASK} https://www.phansora.com/donate`;
  const brands = {
    phansora: { id: 1, name: 'Phansora', heading: 'Phansora Updates', website: 'https://www.phansora.com/', color: '#2f6fed' },
    skylanex: { id: 2, name: 'Skylanex', heading: 'Skylanex Updates', website: 'https://www.skylanex.com', color: '#2f6fed' },
  };
  const updates = [{ id: 1, kind: 'new', title: 'Spine templates', body: 'Five layouts for every frame.', link: 'https://www.phansora.com/talari', product_name: 'Talari', happened_at: '2026-12-20T12:00:00Z' }];
  assert.deepEqual(BRAND_TEMPLATES.map((t) => t.key), ['phansora', 'phansora-note', 'skylanex', 'skylanex-note']);

  for (const starter of BRAND_TEMPLATES) {
    const name = starter.name;
    const brand = starter.key.startsWith('phansora') ? brands.phansora : brands.skylanex;
    const withUpdates = !starter.key.endsWith('-note');
    assert.match(starter.html, /\{\{\s*content\s*\}\}/, `${name}: a place for the message`);
    assert.equal(starter.html.includes('{{updates}}'), withUpdates, `${name}: the news belongs in the full ones only`);

    const render = (list) => juice(renderEmail({
      templateHtml: starter.html,
      bodyHtml: '<p>Hi {{first_name|there}},</p><h2>This month</h2><p>The news.</p>',
      updatesHtml: withUpdates ? renderUpdatesHtml(list, updatesOptions(null, brand)) : '',
      subject: 'December news', preheader: 'What’s new this month',
      contact: { first_name: 'Ann', email: 'ann@example.com' },
      general: { address: '2106 McCraw Road, Mooresboro, NC 28114' },
      brand, unsubscribeUrl: 'https://www.skylanex.com/opios/u/abc?b=1',
    }), { preserveImportant: true });
    const html = render(updates);
    const text = htmlToText(html);

    assert.ok(Buffer.byteLength(html) < 102 * 1024, `${name}: under Gmail’s 102 KB clipping limit (${Math.round(Buffer.byteLength(html) / 1024)} KB)`);
    assert.match(html, /<meta name="viewport"/);
    assert.match(html, /max-width: ?600px/, `${name}: 600 pixels wide`);
    assert.match(html, /role="presentation"/, `${name}: layout tables marked as such`);
    assert.doesNotMatch(html, /<script|display:\s*(flex|grid)|position:\s*(absolute|fixed)/i, `${name}: no scripts, flexbox, grid or positioning`);
    assert.doesNotMatch(html, /<img\b/i, `${name}: no pictures that can fail to load`);
    for (const [, href] of html.matchAll(/\shref="([^"]*)"/g)) assert.match(href, /^(https:\/\/|mailto:)/, `${name}: a link that works from an inbox: ${href}`);
    assert.doesNotMatch(html, /\{\{[a-z_]+\}\}/, `${name}: every tag filled`);

    assert.match(html, new RegExp(`<title>December news</title>`));
    assert.match(html, new RegExp(brand.name), `${name}: its own name on top`);
    assert.match(html, new RegExp(brand.heading), `${name}: the brand heading filled in`);
    assert.match(html, new RegExp(`href="${brand.website.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`), `${name}: the name links to the site`);
    assert.match(html, /Hi Ann,/);
    assert.match(html, /<h2[^>]*>This month<\/h2>/, `${name}: the message’s headings styled`);
    assert.match(html, /2106 McCraw Road, Mooresboro, NC 28114/, `${name}: the mailing address in the footer`);
    assert.match(html, /href="https:\/\/www\.skylanex\.com\/opios\/u\/abc\?b=1"/, `${name}: the unsubscribe link`);
    if (withUpdates) {
      assert.match(html, /Spine templates/, `${name}: the news in place`);
      assert.match(text, /Five layouts for every frame/, `${name}: the news in the plain-text version`);
      assert.ok(html.indexOf('Spine templates') < html.indexOf(ASK), `${name}: the donate line comes after the news`);
    } else {
      assert.doesNotMatch(html, /Spine templates/, `${name}: no news section`);
    }

    assert.equal(html.split(ASK).length - 1, 1, `${name}: the donate line exactly once`);
    assert.equal((html.match(/href="https:\/\/www\.phansora\.com\/donate"/g) || []).length, 1, `${name}: its link going to the donate page`);
    assert.ok(text.includes(DONATE), `${name}: the donate line in the plain-text version`);
    assert.equal(text.split(ASK).length - 1, 1, `${name}: once in the plain-text version too`);
    assert.doesNotMatch(html + text, /charity|nonprofit|non-profit|tax[- ]deductible/i, `${name}: never called a charity`);
    assert.ok(html.indexOf(ASK) < html.indexOf('Unsubscribe'), `${name}: before the footer`);

    if (withUpdates) {
      const empty = render([]);
      assert.doesNotMatch(empty, />What’s new</, `${name}: no heading or gap for news when there is none`);
      assert.equal(empty.split(ASK).length - 1, 1, `${name}: still the donate line once without news`);
    }
  }
});

test('every block of a design has an id of its own, whatever was sent', async () => {
  const { normalizeDesign } = await import('../shared/design.js');
  const { blocks } = normalizeDesign({ blocks: [{ type: 'text', id: 'same1' }, { type: 'text', id: 'same1' }, { type: 'text' }, { type: 'text', id: undefined }] });
  assert.equal(blocks[0].id, 'same1', 'a good id is kept');
  assert.equal(new Set(blocks.map((b) => b.id)).size, 4);
  assert.ok(blocks.every((b) => typeof b.id === 'string'));
});

test('a link typed into a message: completed when it can be, refused when it isn’t allowed', () => {
  assert.equal(linkAddress('example.com/a'), 'https://example.com/a');
  assert.equal(linkAddress('ann@example.com'), 'mailto:ann@example.com');
  assert.equal(linkAddress('tel:+15550100'), 'tel:+15550100');
  assert.equal(linkAddress('{{unsubscribe_url}}'), '{{unsubscribe_url}}');
  for (const bad of ['javascript:alert(1)', 'JavaScript:alert(1)', 'data:text/html,x', 'ftp://example.com']) assert.equal(linkAddress(bad), '', bad);
});
