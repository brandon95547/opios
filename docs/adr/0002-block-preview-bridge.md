# Block preview bridge

## Context

The template editor shows the email in a frame and lets a click inside it pick a block. The frame
was `sandbox="allow-same-origin"` without scripts, and the editor page attached listeners to the
frame's document. Safari and WebKit refuse to run a parent's script in a sandboxed frame without
`allow-scripts`, so tapping a block in Preview did nothing there.

## Choice

- The preview frame is `sandbox="allow-scripts"` alone: it has its own origin, and the page cannot
  read into it.
- The HTML put into the frame gets a CSP `script-src 'nonce-…'` (a fresh nonce per render) and one
  inline script with that nonce, the bridge. Nothing in the email itself can run.
- The bridge posts `block-click`, `history-key` and `scroll` messages to the parent and applies
  `select` and `scroll` messages back. The parent accepts a message only when
  `event.source` is the frame's window.

## Why

It works in Safari, WebKit and Chromium, keeps the email's own scripts blocked, and needs no
dependency or second preview. The cost is a small piece of script inside the preview document.
