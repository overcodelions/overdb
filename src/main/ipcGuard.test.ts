// Every IPC handler answers only overdb's own window, on overdb's own page.
// The preload is the first gate; this is the one main keeps for itself, so
// a frame that somehow got into the window — or a page the window was
// talked into loading — cannot reach the handlers.

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isAppUrl, isTrustedSender } from './ipcGuard';

const INDEX = path.join('/Applications', 'overdb.app', 'Contents', 'Resources', 'app', 'dist', 'renderer', 'index.html');
const PROD = { indexFile: INDEX };
const DEV = { devUrl: 'http://localhost:5173', indexFile: INDEX };
const page = pathToFileURL(INDEX).href;

describe('isAppUrl', () => {
  it('accepts the built page, with or without a route', () => {
    expect(isAppUrl(page, PROD)).toBe(true);
    expect(isAppUrl(`${page}#/connections`, PROD)).toBe(true);
    expect(isAppUrl(`${page}?tab=2`, PROD)).toBe(true);
  });

  it('refuses any other file, even beside the page', () => {
    expect(isAppUrl(pathToFileURL(path.join(path.dirname(INDEX), 'other.html')).href, PROD)).toBe(false);
    expect(isAppUrl('file:///tmp/acme/index.html', PROD)).toBe(false);
  });

  it('accepts the page from an install path with a space, a % and a #', () => {
    // Chromium and Node percent-encode file URLs differently; comparing as
    // paths, not hrefs, is what keeps an odd folder name from refusing
    // every IPC call.
    const odd = path.join('/Users', 'acme', 'My Apps 100% #1 (beta)', 'overdb', 'dist', 'renderer', 'index.html');
    const oddPage = { indexFile: odd };
    expect(isAppUrl(pathToFileURL(odd).href, oddPage)).toBe(true);
    // Every segment encoded the way a browser might, `(` and `)` included.
    // Built from the URL's own path, not the native one: on Windows the
    // native path has backslashes and a drive, and splitting it on `/` made
    // a URL no browser would send. The drive's `:` stays as it is.
    const browserish = 'file://' + new URL(pathToFileURL(odd).href).pathname.split('/')
      .map((seg) => encodeURIComponent(decodeURIComponent(seg)).replace(/%3A/g, ':').replace(/\(/g, '%28').replace(/\)/g, '%29'))
      .join('/');
    expect(browserish).not.toBe(pathToFileURL(odd).href);
    expect(isAppUrl(browserish, oddPage)).toBe(true);
    expect(isAppUrl(`${browserish}#/connections`, oddPage)).toBe(true);
    // The `#` is part of the folder name; cut there, it is another path.
    expect(isAppUrl('file:///Users/acme/My%20Apps%20100%25%20#1', oddPage)).toBe(false);
    // And a different file in that folder is still refused.
    expect(isAppUrl(pathToFileURL(path.join(path.dirname(odd), 'other.html')).href, oddPage)).toBe(false);
  });

  it('refuses a file URL naming another host', () => {
    expect(isAppUrl(`file://acme-share${INDEX}`, PROD)).toBe(false);
  });

  it('refuses the web, and the dev server outside dev', () => {
    expect(isAppUrl('https://acme.example/', PROD)).toBe(false);
    expect(isAppUrl('http://localhost:5173/', PROD)).toBe(false);
    expect(isAppUrl('not a url', PROD)).toBe(false);
  });

  it('accepts only the dev server origin in dev', () => {
    expect(isAppUrl('http://localhost:5173/', DEV)).toBe(true);
    expect(isAppUrl('http://localhost:5173/src/index.html#x', DEV)).toBe(true);
    expect(isAppUrl('http://localhost:5174/', DEV)).toBe(false);
    expect(isAppUrl('http://acme.localhost:5173/', DEV)).toBe(false);
    expect(isAppUrl(page, DEV)).toBe(false);
  });
});

describe('isTrustedSender', () => {
  const webContents = {};
  const win = { webContents };
  const top = { url: page, parent: null };

  it('trusts the main window top frame on the app page', () => {
    expect(isTrustedSender({ sender: webContents, senderFrame: top }, win, PROD)).toBe(true);
  });

  it('refuses another window', () => {
    expect(isTrustedSender({ sender: {}, senderFrame: top }, win, PROD)).toBe(false);
  });

  it('refuses a subframe, even of the right window', () => {
    const sub = { url: page, parent: top };
    expect(isTrustedSender({ sender: webContents, senderFrame: sub }, win, PROD)).toBe(false);
  });

  it('refuses a frame that navigated elsewhere, or is gone', () => {
    expect(isTrustedSender({ sender: webContents, senderFrame: { url: 'https://acme.example/', parent: null } }, win, PROD)).toBe(false);
    expect(isTrustedSender({ sender: webContents, senderFrame: null }, win, PROD)).toBe(false);
  });

  it('refuses everything while there is no window', () => {
    expect(isTrustedSender({ sender: webContents, senderFrame: top }, null, PROD)).toBe(false);
  });
});
