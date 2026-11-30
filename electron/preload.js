'use strict';

const { contextBridge, ipcRenderer } = require('electron');
const version = process.argv.find(arg => arg.startsWith('--inkcast-version='))?.split('=')[1];
contextBridge.exposeInMainWorld('inkcastDesktop', Object.freeze({
  readLlmProfiles: () => ipcRenderer.invoke('llm-profiles:read'),
  saveLlmProfiles: serialized => ipcRenderer.invoke('llm-profiles:save', serialized),
  isDesktop: true, version, platform: process.platform,
}));
