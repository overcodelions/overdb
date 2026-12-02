// Who may call an IPC handler.
//
// The preload exposes `invoke` to overdb's own page and nothing else, but
// main cannot see the preload — it sees a message on a channel. If anything
// else ever got a frame into this window (a navigation that slipped past
// will-navigate, an iframe, a devtools extension), the handlers would answer
// it exactly as they answer the app, and they can open databases, run
// commands and spawn the AI CLIs. So every handler checks the sender first:
// the main frame of the main window, showing the app's own page.
//
// Pure, apart from the event's shape, so the rule can be tested without
// Electron.

import path from 'node:path';
import { fileURLToPath } from 'node:url';

/// The page the app loads: the Vite dev server's origin in dev, the built
/// index.html otherwise.
export interface AppPage {
  devUrl?: string;
  indexFile: string;
}

/// Whether `url` is the app's own page. A hash or query (a route) is fine;
/// another file beside index.html, or another origin, is not.
export function isAppUrl(url: string, page: AppPage): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (page.devUrl) {
    try {
      return u.origin === new URL(page.devUrl).origin && u.origin !== 'null';
    } catch {
      return false;
    }
  }
  if (u.protocol !== 'file:') return false;
  // Compared as paths, not as hrefs. Chromium and Node do not percent-encode
  // a file URL the same way (a `%`, a `#`, a space or a non-ASCII letter in
  // the install folder), and a mismatch there refused every IPC call the
  // app made. Decoding the sender's URL to a path is the one reading both
  // sides agree on. Exact, not case-folded: the path is the one main loaded.
  u.hash = '';
  u.search = '';
  let file: string;
  try {
    file = fileURLToPath(u);
  } catch {
    // A file URL naming another host, or an encoded slash in a segment.
    return false;
  }
  return path.resolve(file) === path.resolve(page.indexFile);
}

/// The parts of an IpcMainInvokeEvent the check reads, loosely typed so a
/// test can hand in a plain object.
export interface SenderLike {
  sender: unknown;
  senderFrame: { url: string; parent: unknown } | null | undefined;
}

export interface WindowLike {
  webContents: unknown;
}

/// The main window's top frame, on the app's own page — and nothing else.
export function isTrustedSender(event: SenderLike, win: WindowLike | null | undefined, page: AppPage): boolean {
  if (!win) return false;
  const frame = event.senderFrame;
  if (!frame) return false;
  if (event.sender !== win.webContents) return false;
  // The top frame: a subframe of the right window is still someone else's
  // page. Checked by `parent` rather than by comparing frame objects, whose
  // identity Electron does not promise.
  if (frame.parent !== null) return false;
  return isAppUrl(frame.url, page);
}
