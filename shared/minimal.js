// The Minimal look: thin headings in plain letters, small spaced labels, rounded pictures and
// rows split by thin lines. A design picks it with settings.look; the other look, Classic, sets
// its headings in capitals. These are the pieces the two looks draw differently.
import { esc, safeHref } from './layout.js';

export const LOOKS = { classic: 'Classic', minimal: 'Minimal' };

const LABEL = 'font-size:13px;line-height:1.4;letter-spacing:2px;text-transform:uppercase';
const name = (font, color, margin = '0') => `margin:${margin};font-family:${font};font-size:16px;line-height:1.5;font-weight:600;color:${color}`;
const words = (font, color) => `margin:0;font-family:${font};font-size:15px;line-height:1.5;color:${color}`;
const nameLink = (href, label, color) => (href ? `<a href="${esc(href)}" style="color:${color};text-decoration:none">${label}</a>` : label);

// A section's heading: a line across, its small label, then the heading.
export const sectionHeading = ({ title, tagline }, { font, headingFont, colors: c }) => (tagline ? `<p style="margin:0 0 10px;font-family:${font};${LABEL};color:${c.muted}">${esc(tagline)}</p>` : '')
  + `<h2 class="ob-h2" style="margin:0;font-family:${headingFont};font-size:26px;line-height:1.25;font-weight:300;color:${c.heading}">${esc(title)}</h2>`;

// Rows with a line between them, each with a label in a rounded outline at the right (or none).
export function rows(items, { font, colors: c }) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse">${items.map((item, i) => {
    const top = i ? `border-top:1px solid ${c.rule};` : '';
    const label = item.label
      ? `<td align="right" valign="top" style="${top}padding:18px 0 16px 16px;white-space:nowrap"><span style="display:inline-block;border:1px solid ${c.muted};border-radius:14px;padding:3px 12px;font-family:${font};font-size:13px;line-height:1.4;color:${c.text}">${esc(item.label)}</span></td>`
      : '';
    return `<tr><td valign="top"${label ? '' : ' colspan="2"'} style="${top}padding:16px 0">`
      + (item.name ? `<p style="${name(font, c.heading)}">${nameLink(safeHref(item.href), esc(item.name), c.heading)}</p>` : '')
      + (item.text ? `<p style="${words(font, c.text)}">${esc(item.text).replace(/\r?\n/g, '<br>')}</p>` : '')
      + `</td>${label}</tr>`;
  }).join('')}</table>`;
}

// An update as a row: its product, then what changed.
export const updateRow = (u, { showProducts, date }) => {
  const product = showProducts ? u.product_name : '';
  const sentence = product && u.title && u.body && !/[.!?…]$/.test(u.title) ? `${u.title}.` : u.title;
  return {
    name: product || u.title,
    text: (product ? [sentence, u.body] : [u.body]).filter(Boolean).join(' '),
    href: u.link,
    label: date,
  };
};

// Products as cards, two or three to a row; still two to a row on a phone. The picture and the
// name are the link.
export function productCards(products, { columns, showImages, showVersions, font, colors: c }, grid) {
  return grid(products, { columns, gap: 16, className: 'ob-half' }, (p, width) => {
    const href = safeHref(p.url);
    const picture = showImages && safeHref(p.image_url)
      ? `<img src="${esc(p.image_url)}" alt="${esc(p.name)}" width="${width}" style="display:block;box-sizing:border-box;width:100%;max-width:${width}px;height:auto;border:1px solid ${c.rule};border-radius:12px;margin:0 0 12px">`
      : '';
    const version = showVersions && p.version ? ` <span style="font-weight:400;font-size:13px;color:${c.muted}">${esc(/^v/i.test(p.version) ? p.version : `v${p.version}`)}</span>` : '';
    return `<div style="padding:0 0 28px">${picture && href ? `<a href="${esc(href)}">${picture}</a>` : picture}`
      + `<p style="${name(font, c.heading)}">${nameLink(href, esc(p.name), c.heading)}${version}</p>`
      + (p.description ? `<p style="${words(font, c.text)}">${esc(p.description)}</p>` : '')
      + '</div>';
  });
}
