'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('DingtuFloatingCard', Object.freeze({
  onData(listener) {
    if (typeof listener !== 'function') return () => {};
    const wrapped = (_event, payload) => {
      try { listener(payload); } catch {}
    };
    ipcRenderer.on('dingtu:floating-card-data', wrapped);
    return () => {
      try { ipcRenderer.removeListener('dingtu:floating-card-data', wrapped); } catch {}
    };
  },
  requestRefresh() {
    ipcRenderer.send('dingtu:floating-card-action', { action: 'refresh' });
  },
  relaySwitch(appId, accountId) {
    ipcRenderer.send('dingtu:floating-card-action', { action: 'relay-switch', appId, accountId });
  },
  focusMain() {
    ipcRenderer.send('dingtu:floating-card-action', { action: 'focus-main' });
  },
  close() {
    ipcRenderer.send('dingtu:floating-card-action', { action: 'close' });
  },
  setCompact(compact) {
    ipcRenderer.send('dingtu:floating-card-action', { action: 'set-compact', compact: Boolean(compact) });
  },
}));
