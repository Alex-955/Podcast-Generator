'use strict';

const { ipcRenderer } = require('electron');

window.addEventListener('DOMContentLoaded', () => {
  ipcRenderer.on('wechat:notice', (_event, message) => {
    document.getElementById('status').textContent = message;
  });
  for (const action of ['import', 'cancel']) {
    document.getElementById(action).addEventListener('click', event => {
      if (event.isTrusted) ipcRenderer.send('wechat:action', action);
    });
  }
});
