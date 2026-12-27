// Preload script. Runs in a privileged-but-sandboxed context before the
// renderer loads. Exposes a typed `window.overdb` API via contextBridge
// so the renderer never directly touches Node or Electron internals.

import { contextBridge, ipcRenderer, IpcRendererEvent } from 'electron';
import type { IPCInvokeMap, MainToRendererEvent } from '../shared/types';

type InvokeChannel = keyof IPCInvokeMap;

/// Every channel the window may invoke, and nothing else.
///
/// The type above already says which channels exist, but a type is gone at
/// runtime: without this list, anything running in the page could call
/// `invoke` with any string and reach whatever main happens to listen on.
/// Written out here rather than imported because a sandboxed preload can
/// only require 'electron'. src/main/ipcContract.test.ts fails if this
/// drifts from IPCInvokeMap in either direction.
/// An array rather than a Set: freezing a Set does not stop `add`.
const CHANNELS: readonly string[] = Object.freeze([
  'store:load', 'store:saveConnections', 'store:saveGroups', 'store:saveEnvSets',
  'store:saveSettings', 'store:saveBuffer', 'store:dropBuffer', 'store:saveBufferState',
  'store:saveClosedBuffers',
  'store:saveAskThread', 'store:recordRun', 'store:clearHistory', 'store:saveQueries',
  'store:saveParams',
  'app:version', 'app:openExternal', 'app:showLog', 'app:pickSqliteFile', 'app:pickFolder',
  'app:createSample', 'app:saveFile', 'app:copyText', 'app:pickKeyFile',
  'update:quitAndInstall',
  'overcli:status', 'overcli:pushState', 'overcli:send', 'overcli:pickRepo',
  'repo:pickMany', 'repo:suggestSchemas',
  'import:scan', 'import:commit',
  'conn:secretsEncrypted', 'conn:setSecret', 'conn:hasSecret', 'conn:copySecret',
  'conn:deleteSecret', 'conn:probeSecret', 'conn:test', 'conn:open', 'conn:close', 'conn:isOpen',
  'conn:states', 'conn:introspect', 'conn:previewTableFilter', 'conn:listTables',
  'conn:listSchemas', 'conn:useSchema', 'conn:currentSchema', 'conn:discoverLocal',
  'conn:setWrites', 'conn:setMcpExposed', 'conn:hostedPreview', 'conn:publishHosted',
  'conn:setTxnMode',
  'catalog:list', 'catalog:save',
  'agents:context', 'agents:setContext', 'agents:activity', 'agents:preview',
  'txn:commit', 'txn:rollback',
  'query:run', 'query:ack', 'query:cancel', 'query:explain',
  'perf:slowQuerySupport', 'perf:slowQueries', 'perf:slowQueryExample', 'perf:resetSlowQueries',
  'perf:health', 'perf:killSession',
  'seed:check', 'seed:investigate', 'seed:write', 'seed:cancel',
  'map:status', 'map:build', 'map:cancel', 'map:clear', 'map:read', 'map:schemasFor',
  'baseline:discover', 'baseline:find', 'baseline:distinct', 'baseline:measure', 'baseline:save',
  'baseline:build', 'baseline:cancelBuild', 'baseline:readCode', 'baseline:cancelReadCode',
  'baseline:rename', 'baseline:serverFor', 'baseline:installServer', 'baseline:instances',
  'ticket:create', 'ticket:start', 'ticket:stop', 'ticket:reset', 'ticket:delete',
  'ticket:connection',
  'proxy:configure', 'proxy:route', 'proxy:clients', 'proxy:connection',
  'helper:status', 'helper:enable', 'helper:disable',
  'ai:detect', 'ai:ask',
]);

const api = {
  invoke<K extends InvokeChannel>(
    channel: K,
    ...args: Parameters<IPCInvokeMap[K]>
  ): Promise<ReturnType<IPCInvokeMap[K]>> {
    if (typeof channel !== 'string' || !CHANNELS.includes(channel)) {
      return Promise.reject(new Error(`overdb has no IPC channel called ${String(channel)}.`));
    }
    return ipcRenderer.invoke(channel, ...(args as unknown[])) as Promise<
      ReturnType<IPCInvokeMap[K]>
    >;
  },
  onMainEvent(handler: (event: MainToRendererEvent) => void): () => void {
    const listener = (_e: IpcRendererEvent, payload: MainToRendererEvent) => handler(payload);
    ipcRenderer.on('main:event', listener);
    return () => ipcRenderer.off('main:event', listener);
  },
};

contextBridge.exposeInMainWorld('overdb', api);

declare global {
  interface Window {
    overdb: typeof api;
  }
}
