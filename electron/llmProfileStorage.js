'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('../src/services/atomicWrite');
const { isWorkbenchEvent } = require('./navigationGuard');

function registerLlmProfileStorage({ ipcMain, safeStorage, userData, getWindow }) {
  const file = path.join(userData, 'llm-profiles.enc');
  const limit = 256 * 1024;

  ipcMain.handle('llm-profiles:read', async event => {
    if (!isWorkbenchEvent(event, getWindow()?.webContents)) throw new Error('仅工作台可读取模型设置');
    try {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) return null;
      if (!stat.isFile() || stat.size > limit * 2) throw new Error();
      return (await safeStorage.decryptStringAsync(fs.readFileSync(file))).result;
    } catch {
      throw new Error('无法解锁已有模型设置，请检查系统凭据存储后重新打开拾声集');
    }
  });

  ipcMain.handle('llm-profiles:save', async (event, serialized) => {
    if (!isWorkbenchEvent(event, getWindow()?.webContents)) throw new Error('仅工作台可保存模型设置');
    try {
      if (typeof serialized !== 'string' || Buffer.byteLength(serialized) > limit ||
          !await safeStorage.isAsyncEncryptionAvailable() ||
          (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) throw new Error();
      const encrypted = await safeStorage.encryptStringAsync(serialized);
      atomicWrite(file, encrypted, 0o600);
    } catch {
      throw new Error('无法安全保存模型设置，请检查系统凭据存储和用户目录后重试');
    }
  });
}

module.exports = { registerLlmProfileStorage };
