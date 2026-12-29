// The address a link in a message gets from what was typed, or '' when it isn’t allowed.
export function linkAddress(url) {
  if (!url) return '';
  if (/^(https?:|mailto:|tel:)/i.test(url) || url.startsWith('{{')) return url;
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return '';
  return url.includes('@') && !url.includes('/') ? `mailto:${url}` : `https://${url}`;
}
