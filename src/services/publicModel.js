// Pure display rules shared by the LAN workbench and the provider services.
(function (factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else window.InkCastPublicModel = factory();
})(function () {
  'use strict';

  const MODEL_ID = /^[\w.:-]+(?:\/[\w.:-]+)*$/;

  /** 日志/错误消息脱敏：去掉 API Key 形态的凭据 */
  function redactSecrets(text, sensitiveValues = []) {
    let message = String(text);
    const values = sensitiveValues.filter(value => typeof value === 'string').map(value => value.trim()).filter(Boolean).sort((a, b) => b.length - a.length);
    for (const value of values) message = message.replaceAll(value, '***');
    return message
      .replace(/(?:Authorization|X-Api-(?:Access-Key|App-Id|Key)|accessKey|appId|apiKey|baseURL|endpoint|filePath)["']?\s*[:=]\s*["']?(?:Bearer\s+|Basic\s+)?[^\s,"'}]+/gi, '***')
      .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer ***')
      .replace(/sk-[A-Za-z0-9_-]{6,}/g, 'sk-***')
      .replace(/((?:api[-_]?key|token|secret)[\"'\s:=]+)[A-Za-z0-9._~+/-]{6,}/gi, '$1***');
  }

  // Match a public URL before its non-ASCII path segments can be mistaken for local paths.
  // Stop at the query so local paths in parameter values are still redacted.
  const providerPaths = new RegExp([
    /(https?:\/\/[^\s"'`<>),\]，。）】》」』；、?]+)/.source,
    /(['"`])(?:file:(?:\/\/)?\/?|~[\\/]|\\\\|\/[^/\r\n"'`<>]+\/|[a-z]:(?!\/\/)[\\/])[^"'`\r\n<>]*\2/.source,
    /\bfile:(?:\/\/)?\/?[^\s"'`<>),\]，。）】》」』；、]+/.source,
    /(^|[\s"'`=(\[:]|[^\x00-\x7f])(?:~[\\/]|\\\\|\/[^/\s"'`<>),\]，。）】》」』；、?]+\/|[a-z]:(?!\/\/)[\\/])[^\s"'`<>),\]，。）】》」』；、]*/.source,
  ].join('|'), 'giu');

  function redactProviderDetail(text, sensitive) {
    return redactSecrets(text, sensitive).replace(providerPaths,
      (match, publicUrl, quote, boundary) => publicUrl ?? (quote ? `${quote}***${quote}` : (boundary ?? '') + '***'));
  }

  function isPublicModel(id, sensitive) {
    return typeof id === 'string' && id.length <= 160 && !/\s/.test(id) && MODEL_ID.test(id) &&
      !/^[a-z]:/i.test(id) && !id.split('/').some(segment => segment === '.' || segment === '..') &&
      redactProviderDetail(id, sensitive) === id;
  }

  return { isPublicModel, redactProviderDetail, redactSecrets };
});
