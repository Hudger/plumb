'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const api = Object.freeze({
  list: () => ipcRenderer.invoke('plumb:list'),
  create: (project, assets) => ipcRenderer.invoke('plumb:create', project, assets),
  read: (id) => ipcRenderer.invoke('plumb:read', id),
  asset: (id, key) => ipcRenderer.invoke('plumb:asset', id, key),
  save: (id, rev, project, assets) => ipcRenderer.invoke('plumb:save', id, rev, project, assets),
  archive: (id, rev, archived) => ipcRenderer.invoke('plumb:archive', id, rev, archived),
  history: (id) => ipcRenderer.invoke('plumb:history', id),
  revision: (id, rev) => ipcRenderer.invoke('plumb:revision', id, rev),
  issue: (id, write, ttlMinutes) => ipcRenderer.invoke('plumb:issue', id, write, ttlMinutes),
  grants: (id) => ipcRenderer.invoke('plumb:grants', id),
  revoke: (id, grantId) => ipcRenderer.invoke('plumb:revoke', id, grantId),
  info: () => ipcRenderer.invoke('plumb:info'),
  pdf: () => ipcRenderer.invoke('plumb:pdf'),
  assist: (task, text) => ipcRenderer.invoke('plumb:assist', task, text),
  sharing: (op, id, rev) => ipcRenderer.invoke('plumb:sharing', op, id, rev),
});

contextBridge.exposeInMainWorld('plumb', api);
