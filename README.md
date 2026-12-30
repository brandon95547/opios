# Opios

A simple newsletter system. Keep your contacts, design a template, write a message, and send it through your own Gmail or any SMTP account.

- **Brands**: one per newsletter, such as Phansora and Skylanex. Each has its own heading ("Phansora Updates"), color, logo, From name, products and subscribers. Someone who unsubscribes from one brand keeps getting the other. Someone who stopped all emails, then signs up for one brand again, gets only that one.
- **Updates**: what's new, improved or fixed in each product, with its date. A brand's newsletter carries the newest updates it hasn't sent yet, or the ones you choose, in the order you choose. Scripts can add updates too, with an API key (see below).
- **Contacts**: import a CSV file (or rows pasted from a spreadsheet), or add people one by one. File them in lists, choose the brands they're subscribed to, search, export, and change several at once. An import never resubscribes someone who unsubscribed, even if you deleted them since: Opios keeps their address on a do-not-email record.
- **Templates**: visual ones, built from blocks: masthead, header, section heading, text, picture, button, two columns, cards, callout, divider, the message, the updates, the products and the footer. The Classic starter is a magazine-style issue: masthead, latest updates (the newest featured), products, coming soon, a callout and a footer of links. The Dark starter is a quieter one, white on near black: an opening picture with one button, the updates, the products two to a row, and a roadmap. Four simple HTML starters are made for the Phansora and Skylanex newsletters, in each brand's own look: **Phansora** (a serif wordmark over cream) and **Skylanex** (a dark band over lilac), each in a full version that carries the updates and a shorter **note** without them. All four end with the donate line, once, before the footer; its wording and address live in one place in `server/starters.js`. A template has one of two looks: Classic sets headings in capitals, Minimal in thin plain letters. You see the real email beside the editor, click a block to change it, and set the colors and font. Visual templates are compiled to email HTML with [MJML](https://mjml.io), so Outlook and Gmail show them right. HTML templates, written by hand, work too. A message goes where the template says `{{content}}`, the updates where it says `{{updates}}`, and the brand's products (with the version, description and picture set for each in Settings › Brands) where it says `{{products}}`. Every template is a 600-pixel layout of tables with styles on each tag and the extra markup Outlook for Windows needs; a test checks the Classic starter and the four brand templates against those rules (pictures with sizes and descriptions, links that work from an inbox, under Gmail's 102 KB clipping limit).
- **Messages**: a formatting editor with headings, lists, links and pictures (uploaded or by web address). Choose the brand and the recipients: everyone subscribed to the brand, some lists, or people you pick. Drafts save as you type. Send yourself a test, then send.
- **Pictures**: every upload is kept as an email carries it: at most 1200 pixels wide (twice the 600-pixel column, sharp on a phone), as JPEG for a photo and PNG for transparency or a logo's flat colors, never WebP, which Outlook for Windows can't show. A photo loses what the phone wrote into it, such as where it was taken. In a message, a picture is never wider than the column, in Outlook too. Pictures uploaded before this were made 1200 pixels wide once.
- **Sending**: in the background, one email at a time, at the speed you set. Each email is personalized, has a plain-text version and an unsubscribe link, and carries the List-Unsubscribe headers that put an Unsubscribe button in Gmail and Apple Mail.
  - The report shows who got it and what failed.
  - Links in a sent message are counted: each web link points to Opios first, which counts the click and sends the reader on. The report's **Links** tab shows a count for each link. Only a total for each link is kept, never who clicked, and the same address used twice counts together. Test emails, unsubscribe links, email addresses and links back to Opios aren't counted. Turn counting off in **Settings › Link clicks**; emails then go out with their links as written.
  - A wrong password or a full daily quota pauses sending, with the reason. Fix it, then resume.
  - Failed emails can be sent again.
  - When the mail server says an address doesn't exist, the contact is set aside (shown as **Bounced**) and gets nothing more, until you correct the address or choose to send to it again. This covers refusals made while sending, and bounce emails that come back later (as Gmail's do): Opios reads them from the account's inbox shortly after it starts and every five minutes after that, without marking them as read. Only permanent failures are set aside; a mailbox that is only full or a server that says "try again later" is left alone. Turn reading on or off, and check the inbox by hand, in **Settings › Bounce emails**. For an **Other SMTP server**, enter the inbox (IMAP) server there too. Gmail needs IMAP turned on in Gmail's settings (it is on by default for new accounts).
- **Scheduling**: a draft can go out later instead of now: **Schedule…**, then a day and time (in the time zone set in Settings), once or every week. A weekly message sends itself: each week a copy goes out with the updates no newsletter has carried yet, and a week with nothing new is skipped, so its template needs a place for updates. It keeps the same clock time through daylight saving changes. A scheduled message can't be edited until its schedule is cancelled. Opios has to be running at the time; one missed by more than six hours isn't sent, and the message says so.
- **Personal touches**: `{{first_name}}`, `{{last_name}}`, `{{email}}`, `{{brand_heading}}` and the rest, in the subject, the message or the template. A fallback covers empty names: `{{first_name|there}}`.
- **Your data**: download every contact as a CSV, or the whole database as one file, from Settings.
- **One login**: created on the first visit. Your email password is stored encrypted.

## Adding updates from scripts

Create a key in **Settings › Adding updates from elsewhere**, then post updates to it. Brands are named. A product that doesn't exist yet is added to the brand. `kind` is `new`, `improved` or `fixed` (`new` if left out); anything else is refused. Add `"status": "draft"` to keep an update out of newsletters for now.

```bash
curl -X POST https://www.example.com/opios/api/v1/updates \
  -H "Authorization: Bearer opk_…" \
  -H "Content-Type: application/json" \
  -d '{"brand": "Phansora", "product": "Talari", "title": "Spine templates", "body": "Five layouts for every frame.", "link": "https://phansora.com/talari", "kind": "new"}'
```

`GET /api/v1/updates?brand=Phansora&limit=20` lists the published ones.

## Running it

Opios needs Node.js 22.13 or later.

```bash
npm install
npm run dev
```

Then open http://127.0.0.1:5340. The first visit asks you to create the login.

`npm test` runs the tests. They include sending through a real SMTP server running on this computer.

## Connecting Gmail

1. Turn on 2-Step Verification for the Google account.
2. Create an App Password at https://myaccount.google.com/apppasswords.
3. In Opios, go to **Settings › Email account**, choose **Gmail**, and enter the Gmail address and the 16-letter App Password. Do not use your Google password.
4. Use **Check connection**, then **Send me a test email**.

Gmail also needs IMAP turned on (Gmail settings › Forwarding and POP/IMAP) so Opios can read bounce emails from the inbox. Opios signs in to the inbox with the same address and App Password, and never marks an email as read.

A regular Gmail account sends about 500 emails a day (Google Workspace, 2,000). Keep the sending speed at about 20 a minute. For larger lists, use a sending service (Brevo, Mailgun, Postmark, Amazon SES and others) as an **Other SMTP server**.

## Before sending to real people

- **Mailing address.** Laws such as CAN-SPAM ask for a postal address in every newsletter. Set it in **Settings › Newsletter details**. The templates show it where they say `{{address}}`.
- **Unsubscribe links.** These need Opios at a public web address, such as https://news.example.com, set in the same place. Until then, unsubscribe links open an email to you, and you unsubscribe the person by hand in Contacts. Link clicks need that address too; without it, links go out as written and aren't counted.
- **Consent.** Only import people who agreed to get your emails.

## Putting it online

With Docker, on the server:

```bash
git clone https://github.com/brandon95547/opios.git /var/www/opios
cd /var/www/opios
cp .env.example .env              # set OPIOS_BASE_PATH and OPIOS_SETUP_CODE in it
mkdir -p data && chown 1000:1000 data
docker compose -f docker-compose.prod.yml up -d --build
```

This runs one container on 127.0.0.1:5340 (`docker-compose.prod.yml`). Docker restarts it after a reboot. Put nginx in front for HTTPS: `deploy/nginx-location.conf` serves Opios under a path of an existing site, such as https://www.example.com/opios. Then set that address as the public web address in Settings.

To release a new version, pull and rebuild:

```bash
cd /var/www/opios && git pull && docker compose -f docker-compose.prod.yml up -d --build
```

Without Docker, `npm run build`, then `npm start`.

**The first login on a server.** Whoever opens Opios first creates its login, so on a server it asks for the setup code from `.env` (`OPIOS_SETUP_CODE`). The code does nothing once the login exists. With no code set, the page stays closed; make the login on the server with `npm run reset-password` instead (with Docker, `docker compose -f docker-compose.prod.yml exec app npm run reset-password`).

Settings go in a `.env` file. See `.env.example` for:

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `5340` | The port to listen on |
| `HOST` | `127.0.0.1` | The address to listen on (`0.0.0.0` for the whole network) |
| `OPIOS_BASE_PATH` | (none) | The path Opios is served under, such as `/opios`; built in, so rebuild after changing it |
| `OPIOS_SETUP_CODE` | (none) | Needed to create the login in the browser on a server |
| `OPIOS_DATA_DIR` | `./data` | Where the database and the key are kept |
| `OPIOS_SECRET` | (a key in the data folder) | The key that encrypts the saved email password |
| `OPIOS_TRUST_PROXY` | `loopback, uniquelocal` | Which proxies to believe about the visitor's address and https |

**Keep copies of your data.** Contacts and messages are kept only in the data folder where Opios runs, never in this repository. **Settings › Your data** downloads them:

- **Export contacts**: a CSV of every contact. Import CSV takes it back, and people who unsubscribed, from everything or from one brand, stay unsubscribed. Add your brands with the same names first. Unsubscribes of people you deleted are only in the database.
- **Download database**: the whole database as one SQLite file. Sign-in sessions are left out, and the saved email password stays encrypted. Uploaded pictures are files in `data/media`, beside it.

To restore a downloaded database, stop Opios and put the file in the data folder as `opios.sqlite3`, replacing the one there. Then start Opios and enter the email password again in Settings.

The data folder also holds `secret.key`. Without it, Opios can't read the saved email password, and you enter it again in Settings.

Forgot the password? Run `npm run reset-password` in the Opios folder, on the computer it runs on.

## How it's built

- **The app:** React 19, React Router 7 and Vite (`src/`). The editor is TipTap.
- **The server:** Express 5 (`server/`). Data is in SQLite through Node's built-in `node:sqlite`; email goes out through Nodemailer, and juice copies each template's styles onto its tags for Outlook and Gmail.
- **Shared code:** `shared/` is used by both sides, so the preview and the email come from the same code: rendering (`render.js`), CSV (`csv.js`), email-address checks, and the provider presets.

| Folder | What's there |
| --- | --- |
| `server/app.js` | The API routes and the login check |
| `server/sender.js` | The background sender |
| `server/unsubscribe.js` | The public unsubscribe pages |
| `server/links.js` | Counted links: sends readers on to the real address and counts the click |
| `server/optouts.js` | Remembers who unsubscribed after their contact is deleted |
| `server/starters.js` | The HTML starter templates (the visual ones are in `shared/design.js`) |
| `shared/minimal.js` | What the Minimal look draws differently |
| `src/pages/` | One file per screen |
| `src/components/` | The editor, the preview, the recipient picker |
| `test/` | The tests |
