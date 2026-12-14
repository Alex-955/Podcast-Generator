const { extractArticle, defaultFetcher } = require('../../src/services/extractor');

const articleUrl = 'https://mp.weixin.qq.com/s/offline';
function extractRedirectedArticle(params, options) {
  return extractArticle(params, { ...options, fetcher: (url, headers, opts) =>
    defaultFetcher(url, headers, { ...opts, request: async current => {
      if (current === articleUrl) return { status: 302, headers: { location: '/mp/wappoc_appmsgcaptcha?from=article' } };
      throw new Error('自动抓取应在请求验证页之前停止');
    } }) });
}

module.exports = { articleUrl, extractRedirectedArticle };
