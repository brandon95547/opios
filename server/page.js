// The plain pages a reader sees from an email or a signup form: no login, no scripts.
export const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const page = (title, body) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f4f5f7; color: #1d2433;
    font: 16px/1.55 system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; padding: 16px; box-sizing: border-box; }
  main { background: #fff; border-radius: 12px; box-shadow: 0 1px 3px rgba(16, 24, 40, .1); padding: 32px; max-width: 440px; width: 100%; box-sizing: border-box; }
  h1 { font-size: 22px; margin: 0 0 8px; }
  p { margin: 0 0 16px; color: #475467; }
  button { font: inherit; font-weight: 600; border: 0; border-radius: 8px; padding: 10px 18px; cursor: pointer; background: #2f6fed; color: #fff; }
  button.quiet { background: #eef0f4; color: #1d2433; }
  form { margin: 0; }
</style>
</head>
<body><main>${body}</main></body>
</html>`;
