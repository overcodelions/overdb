import { useEffect, useRef, useState } from 'react';
import { isTarget, itemForDigit, routeAllToServers, routeTo, useTickets, useTicketsLive } from './ticketsStore';
import { BottomRail } from './BottomRail';
import { CommandPalette } from './CommandPalette';
import { ConfirmHost } from './ConfirmHost';
import { QueryPane } from './QueryPane';
import { Resizer } from './Resizer';
import { Sidebar } from './Sidebar';
import { SheetHost } from './Sheets';
import { TitleBar } from './TitleBar';
import { UpdateToast } from './UpdateToast';
import { BuildPill } from './BuildPill';
import { subscribeToMainEvents } from './queryStore';
import { useStore } from './store';
import { useThemeEffect } from './useThemeEffect';
import { Welcome } from './Welcome';

export function App(): JSX.Element {
  const ready = useStore((s) => s.ready);
  const hydrate = useStore((s) => s.hydrate);
  const settings = useStore((s) => s.settings);
  const selection = useStore((s) => s.selection);
  const setPaletteOpen = useStore((s) => s.setPaletteOpen);
  const toasts = useStore((s) => s.toasts);

  useThemeEffect();

  useEffect(() => {
    void hydrate();
  }, [hydrate]);

  // One subscription for the whole app: result chunks, completion, and
  // failures all arrive on the single main:event channel.
  useEffect(() => subscribeToMainEvents(), []);

  // Connection state is pushed, so a window that has just loaded knows
  // nothing about hosts that have been open since before it existed — a
  // reload used to leave every status dot hollow on connections it was
  // still querying. Asked after the subscription is installed, so a push
  // that lands during the round trip is not the one that gets overwritten.
  useEffect(() => {
    let live = true;
    void window.overdb.invoke('conn:states').then((open) => {
      if (live) useStore.getState().seedConnStates(open);
    });
    return () => {
      live = false;
    };
  }, []);

  useTicketsLive();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen(!useStore.getState().paletteOpen);
      } else if (mod && e.key === '/') {
        // Inside the editor ⌘/ toggles a comment; everywhere else it is
        // the shortcut list, which the Help menu advertises.
        if ((e.target as HTMLElement | null)?.closest?.('.cm-editor')) return;
        e.preventDefault();
        const st = useStore.getState();
        st.setSheet(st.sheet?.kind === 'shortcuts' ? null : { kind: 'shortcuts' });
      } else if (mod && e.key === '\\') {
        e.preventDefault();
        useStore.getState().toggleSidebar();
      } else if (e.metaKey && e.altKey && /^Digit[0-9]$/.test(e.code)) {
        // ⌥⌘0 every base's services to its own server, ⌥⌘1–9 a branch —
        // oldest first, moving only the proxy of the base it came from. From
        // anywhere. ⌘0 is the View menu's Actual Size, so ⌥ joins it.
        const tk = useTickets.getState();
        const digit = Number(e.code.slice(5));
        if (digit === 0) {
          if (!tk.proxies.some((p) => p.running && p.config.target.kind === 'ticket')) return;
          e.preventDefault();
          void routeAllToServers();
          return;
        }
        const item = itemForDigit(tk, digit);
        if (!item || !tk.proxies.some((p) => p.source === item.source && p.running)) return;
        e.preventDefault();
        if (!isTarget(tk, item.source, item.target)) void routeTo(item);
      } else if (mod && !e.shiftKey && e.key.toLowerCase() === 't') {
        // Not with ⇧: that is the File menu's Reopen Closed Tab.
        // A clean slate on the connection you are looking at. Only when one
        // is selected — there is nothing to open a tab on otherwise.
        const sel = useStore.getState().selection;
        if (sel?.kind === 'connection') {
          e.preventDefault();
          useStore.getState().newBuffer(sel.id);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setPaletteOpen]);

  return (
    <div className="h-full flex flex-col bg-surface text-ink">
      <TitleBar />
      <div className="flex-1 flex min-h-0">
        {settings.sidebarVisible && <SidebarWithResize />}
        <div className="flex-1 min-w-0">
          {!ready ? null : selection ? <QueryPane /> : <Welcome />}
        </div>
      </div>
      <BottomRail />
      <SheetHost />
      <CommandPalette />
      <ConfirmHost />
      <div className="fixed bottom-4 right-4 z-50 flex flex-col items-end gap-2">
        <UpdateToast />
        <BuildPill />
        {toasts.map((t) => (
          <div
            key={t.id}
            className={`px-3 py-2 rounded border text-xs shadow-lg ${
              t.tone === 'error'
                ? 'bg-bad/10 border-bad/40 text-bad-strong'
                : 'bg-surface-elevated border-card text-ink'
            }`}
          >
            {t.text}
          </div>
        ))}
      </div>
    </div>
  );
}

/// Width lives in settings so it survives a restart. The drag is tracked
/// through a ref rather than state: re-rendering the whole tree on every
/// mousemove makes the divider feel like it's lagging behind the cursor.
function SidebarWithResize(): JSX.Element {
  const width = useStore((s) => s.settings.sidebarWidth);
  const saveSettings = useStore((s) => s.saveSettings);

  return (
    <>
      <div style={{ width }} className="shrink-0 min-w-0">
        <Sidebar />
      </div>
      <Resizer
        axis="x"
        label="Sidebar width"
        value={width}
        min={180}
        max={480}
        fallback={260}
        onChange={(w) => saveSettings({ sidebarWidth: w })}
      />
    </>
  );
}
