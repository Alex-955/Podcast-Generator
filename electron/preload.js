'use strict';

const { contextBridge, ipcRenderer } = require('electron');
const version = process.argv.find(arg => arg.startsWith('--inkcast-version='))?.split('=')[1];
contextBridge.exposeInMainWorld('inkcastDesktop', Object.freeze({
  readLlmProfiles: () => ipcRenderer.invoke('llm-profiles:read'),
  saveLlmProfiles: serialized => ipcRenderer.invoke('llm-profiles:save', serialized),
  async importWechatArticle(url) {
    if (!navigator.userActivation.isActive) throw new Error('请点击工作台的导入按钮打开微信文章。');
    const result = await ipcRenderer.invoke('wechat:import', url).catch(() => null);
    if (!result || result.error) throw new Error(result?.error || '微信文章导入失败，请重新打开。');
    return result;
  },
  cancelWechatImport: () => ipcRenderer.invoke('wechat:cancel').catch(() => undefined),
  isDesktop: true, version, platform: process.platform,
}));
