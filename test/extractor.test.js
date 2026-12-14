'use strict';
/**
 * B0-2：抓取与正文选优回归（全离线，fetcher 注入）。
 * 复现缺陷：
 * 1. 短正文候选挡住更长的有效正文（应继续选优而不是首非空优先）；
 * 2. 标题与正文来自不同候选导致错配（应同源配对）。
 * 另覆盖：微信错误页识别、确定性截断、SSRF 目标校验、粘贴正文旁路。
 */
const test = require('node:test');
const assert = require('node:assert');
const { getEventListeners } = require('node:events');
const {
  extractArticle,
  extractArticleFromUrl,
  assertValidUrl,
  assertSafeFetchTarget,
  defaultFetcher,
  MAX_CONTENT_LENGTH,
} = require('../src/services/extractor');

const TEST_URL = 'https://article.example.com/post/1';
const WECHAT_URL = 'https://mp.weixin.qq.com/s/TEST123';
const LONG_PARA = '这是一段足够长的正文内容，用于通过最短正文长度校验，同时模拟真实文章段落的连续文字。';

function page({ title, body }) {
  const meta = title ? `<meta property="og:title" content="${title}">` : '';
  return `<!doctype html><html><head>${meta}</head><body>${body}</body></html>`;
}

// 一次性 fetcher：按调用次数依次返回预设页面
function fetcherSequence(pages) {
  let call = 0;
  return async () => ({ data: pages[Math.min(call++, pages.length - 1)] });
}

test('B0-2 选优：短正文候选不挡住更长的有效正文', async () => {
  // article 只有 120 字短文本（旧逻辑会被它挡住），.article-content 才是 480+ 字有效正文
  const shortJunk = '短'.repeat(120);
  const html = page({
    title: '正确标题',
    body: `
      <article>${shortJunk}</article>
      <div class="article-content"><p>LONG_MARKER ${LONG_PARA.repeat(8)}</p></div>
    `,
  });
  const result = await extractArticleFromUrl(TEST_URL, { fetcher: fetcherSequence([html]) });
  assert.ok(result.content.length > 200, `正文过短：${result.content.length}`);
  assert.ok(result.content.includes('LONG_MARKER'), '应选中长正文而不是短候选');
  assert.ok(!result.content.includes('短'.repeat(50)), '不应选中短候选');
  assert.strictEqual(result.title, '正确标题');
});

test('B0-2 同源：标题与正文来自同一次抓取（重试换 UA 后不混用旧标题）', async () => {
  // 第一次抓取（移动 UA）：正文不足 200 字，但标题存在——旧逻辑会把这里的标题配上第二次的正文
  const first = page({
    title: '标题A',
    body: `<article><p>${'A 方案的短内容。'.repeat(3)}</p></article>`,
  });
  // 第二次抓取（桌面 UA）：有效正文 + 自己的标题
  const second = page({
    title: '标题B',
    body: `<article><p>B_MARKER ${LONG_PARA.repeat(8)}</p></article>`,
  });

  const result = await extractArticleFromUrl(TEST_URL, { fetcher: fetcherSequence([first, second]) });
  assert.strictEqual(result.title, '标题B', '标题必须与正文同源');
  assert.ok(result.content.includes('B_MARKER'));
});

test('标题兜底：正文容器内标题 → og:title 之外的 h1；完全无标题 → 未命名文章', async () => {
  const withH1 = page({ title: null, body: `<article><h1>正文标题</h1><p>${LONG_PARA.repeat(8)}</p></article>` });
  const r1 = await extractArticleFromUrl(TEST_URL, { fetcher: fetcherSequence([withH1]) });
  assert.strictEqual(r1.title, '正文标题');

  const noTitle = page({ title: null, body: `<article><p>${LONG_PARA.repeat(8)}</p></article>` });
  const r2 = await extractArticleFromUrl(TEST_URL, { fetcher: fetcherSequence([noTitle]) });
  assert.strictEqual(r2.title, '未命名文章');
});

for (const [notice, expectedMessage, code] of [
  ['当前环境异常，完成验证后即可继续访问。', /环境异常/, 'WECHAT_ANTISPAM'],
  ['操作频繁', /操作频繁/, 'WECHAT_ANTISPAM'],
  ['操作过于频繁，请稍后再试', /操作频繁/, 'WECHAT_ANTISPAM'],
  ['该内容已被发布者删除', /已被发布者删除/],
  ['此内容因违规无法查看', /因违规无法查看/],
  ['此内容发送过后无法被查看', /文章已失效/],
  ['参数错误', /参数不完整/],
  ['链接已过期', /链接已过期/],
]) {
  test(`微信提示「${notice}」只发起一次请求`, async t => {
    const fetcher = t.mock.fn(async () => ({ data: page({ body: `<div>${notice}</div>` }) }));
    await assert.rejects(extractArticleFromUrl(WECHAT_URL, { fetcher }), error => {
      assert.equal(error.statusCode, 502);
      assert.equal(error.code, code);
      assert.equal(error.retryable, false);
      assert.match(error.message, expectedMessage);
      return true;
    });
    assert.equal(fetcher.mock.callCount(), 1);
  });
}

test('微信系统提示区独立于页面其它文字', async () => {
  const data = page({ body: `<h2 class="weui-msg__title">访问环境异常</h2><p>${LONG_PARA.repeat(8)}</p>` });
  await assert.rejects(
    extractArticleFromUrl(WECHAT_URL, { fetcher: fetcherSequence([data]) }), { code: 'WECHAT_ANTISPAM' }
  );
  const removed = page({ body: '<article><p>该内容已被发布者删除</p><p>关闭</p></article>' });
  await assert.rejects(extractArticleFromUrl(WECHAT_URL, { fetcher: fetcherSequence([removed]) }), error =>
    error.code === undefined && error.retryable === false && error.message.includes('已被发布者删除'));
});

test('正常微信文章里引用提示、脚本中的错误词不影响提取', async () => {
  const quote = '本文讨论“环境异常”“操作频繁”和“链接已过期”这几种提示。';
  const body = `<script>const message = "参数错误";</script><p>${quote}${LONG_PARA.repeat(8)}</p>`;
  for (const markup of [body, `<div id="js_content">${body}</div>`]) {
    const result = await extractArticleFromUrl(WECHAT_URL, { fetcher: fetcherSequence([page({ body: markup })]) });
    assert.ok(result.content.startsWith(quote));
  }
  const short = page({ body: `<p>${quote}</p>` });
  await assert.rejects(extractArticleFromUrl(WECHAT_URL, { fetcher: fetcherSequence([short]) }), { code: 'WECHAT_NO_CONTENT' });
});

test('按最终主机名识别微信，查询、路径和相似域名不参与判断', async () => {
  const data = page({ body: `<h2 class="weui-msg__title">环境异常</h2><p>${LONG_PARA.repeat(8)}</p>` });
  for (const url of [
    'https://mp.weixin.qq.com.example.org/article',
    'https://article.example.com/mp.weixin.qq.com?via=mp.weixin.qq.com',
  ]) {
    assert.ok((await extractArticleFromUrl(url, { fetcher: fetcherSequence([data]) })).success);
  }
  function redirectedFetcher(destination) {
    return (url, headers, options) => defaultFetcher(url, headers, { ...options, request: async current =>
      current === destination ? { status: 200, data } : { status: 302, headers: { location: destination } }
    });
  }
  assert.ok((await extractArticleFromUrl(WECHAT_URL, { fetcher: redirectedFetcher(TEST_URL) })).success);
  await assert.rejects(extractArticleFromUrl(TEST_URL, { fetcher: redirectedFetcher(WECHAT_URL) }), { code: 'WECHAT_ANTISPAM' });
});

test('服务器拒绝、限流与 Retry-After 均直接停止，微信 HTTP 429 标记为操作频繁', async t => {
  for (const status of [401, 403, 429, 503]) {
    const response = {
      status, headers: status === 503 ? { 'retry-after': '120' } : {},
      data: page({ body: '<div>环境异常</div>' }),
    };
    for (const rejects of [true, false]) {
      const fetcher = t.mock.fn(async () => {
        if (rejects) throw Object.assign(new Error('transport error'), { response });
        return response;
      });
      await assert.rejects(extractArticleFromUrl(WECHAT_URL, { fetcher }), error =>
        error.statusCode === 502 && error.retryable === false && error.code === (status === 429 ? 'WECHAT_ANTISPAM' : undefined) &&
        error.message.includes(`HTTP ${status}`));
      assert.equal(fetcher.mock.callCount(), 1);
    }
  }
});

test('HTTP 429 按实际响应主机分类，包括 axios 拒绝的跨域重定向响应', async () => {
  for (const [start, destination, expectedCode] of [[TEST_URL, WECHAT_URL, 'WECHAT_ANTISPAM'], [WECHAT_URL, TEST_URL, undefined]]) {
    const requests = [];
    const fetcher = (url, headers, options) => defaultFetcher(url, headers, { ...options, request: async current => {
      requests.push(current);
      if (current === start) return { status: 302, headers: { location: destination } };
      throw Object.assign(new Error('HTTP 429'), { response: { status: 429 } });
    } });
    await assert.rejects(extractArticleFromUrl(start, { fetcher }), error =>
      error.statusCode === 502 && error.code === expectedCode && error.retryable === false);
    assert.deepEqual(requests, [start, destination]);
  }
});

test('微信文章页收到空正文或过短正文，报 WECHAT_NO_CONTENT 且只抓取一次', async t => {
  for (const url of [WECHAT_URL, 'https://mp.weixin.qq.com/s?mid=123']) {
    for (const content of ['', '文章正文很短']) {
      const fetcher = t.mock.fn(async () => ({ status: 200, data: page({ body: `<div id="js_content">${content}</div>` }) }));
      await assert.rejects(extractArticleFromUrl(url, { fetcher }), { code: 'WECHAT_NO_CONTENT', statusCode: 502, retryable: false });
      assert.equal(fetcher.mock.callCount(), 1);
    }
  }
});

test('微信网络故障、受限目标和非文章页面各自报错', async () => {
  const network = () => { throw new Error('连接中断'); };
  await assert.rejects(extractArticleFromUrl(WECHAT_URL, { fetcher: network }), error =>
    error.code === undefined && error.statusCode === 502 && error.message.includes('连接中断'));
  const redirect = (url, headers, options) => defaultFetcher(url, headers, { ...options, publicOnly: true,
    request: async () => ({ status: 302, headers: { location: 'http://127.0.0.1/' } }) });
  await assert.rejects(extractArticleFromUrl(WECHAT_URL, { fetcher: redirect }), error =>
    error.code === undefined && error.statusCode === 400);
  await assert.rejects(extractArticleFromUrl('https://mp.weixin.qq.com/', { fetcher: fetcherSequence([page({ body: '' })]) }), error =>
    error.code === undefined && error.statusCode === 502);
  await assert.rejects(extractArticleFromUrl('https://mp.weixin.qq.com/', { fetcher: async () => ({ status: 429 }) }), error =>
    error.code === undefined && error.retryable === false);
  await assert.rejects(extractArticleFromUrl(WECHAT_URL, { fetcher: async () => ({ status: 200, data: { error: 'unavailable' } }) }), error =>
    error.code === undefined && error.statusCode === 502);
});

test('两轮都抓不到足够正文时明确报错并提示粘贴正文', async () => {
  const short = page({ title: '标题', body: '<article><p>只有短短一句话。</p></article>' });
  await assert.rejects(
    () => extractArticleFromUrl(TEST_URL, { fetcher: fetcherSequence([short, short]) }),
    (e) => e.statusCode === 502 && /直接把文章正文粘贴/.test(e.message)
  );
});

test('超长正文确定性截断并置 truncated', async () => {
  const huge = page({
    title: '长文',
    body: `<article><p>${LONG_PARA.repeat(400)}</p></article>`, // 1 万字以上
  });
  const result = await extractArticleFromUrl(TEST_URL, { fetcher: fetcherSequence([huge]) });
  assert.strictEqual(result.truncated, true);
  assert.strictEqual(result.content.length, MAX_CONTENT_LENGTH);
});

test('截断语义贯通 rawText 旁路', async () => {
  const r1 = await extractArticle({ rawText: '  文章正文  ' });
  assert.strictEqual(r1.title, '');
  assert.strictEqual(r1.content, '文章正文');
  assert.strictEqual(r1.truncated, false);

  const r2 = await extractArticle({ rawText: '字'.repeat(MAX_CONTENT_LENGTH + 100) });
  assert.strictEqual(r2.truncated, true);
  assert.strictEqual(r2.content.length, MAX_CONTENT_LENGTH);
});

test('URL 校验：拒绝非 http(s) 与把正文粘进链接框的误用', () => {
  assert.throws(() => assertValidUrl('javascript:alert(1)'), (e) => e.statusCode === 400);
  assert.throws(() => assertValidUrl('ftp://example.com/a'), (e) => e.statusCode === 400);
  assert.throws(() => assertValidUrl('这是一大段正文，不是链接'), (e) => e.statusCode === 400);
  assert.strictEqual(assertValidUrl(TEST_URL), TEST_URL);
});

test('SSRF 防护：默认拒绝内网/回环目标，ALLOW_PRIVATE_FETCH=1 显式放开', () => {
  assert.throws(() => assertSafeFetchTarget('http://127.0.0.1/x'));
  assert.throws(() => assertSafeFetchTarget('http://10.0.0.5/x'));
  assert.throws(() => assertSafeFetchTarget('http://192.168.1.1/x'));
  assert.throws(() => assertSafeFetchTarget('http://172.16.0.1/x'));
  assert.throws(() => assertSafeFetchTarget('http://169.254.169.254/latest/meta-data/'));
  assert.throws(() => assertSafeFetchTarget('http://[::1]/x'));
  assert.throws(() => assertSafeFetchTarget('http://localhost/x'));
  assert.throws(() => assertSafeFetchTarget('http://intranet.local/x'));
  assert.doesNotThrow(() => assertSafeFetchTarget('https://8.8.8.8/x'));
  assert.doesNotThrow(() => assertSafeFetchTarget(TEST_URL));

  process.env.ALLOW_PRIVATE_FETCH = '1';
  try {
    assert.doesNotThrow(() => assertSafeFetchTarget('http://127.0.0.1/x'));
  } finally {
    delete process.env.ALLOW_PRIVATE_FETCH;
  }
});

test('B-F3：IPv4-mapped IPv6（点分与十六进制形态）规范化后按 IPv4 规则拒绝', () => {
  // 修复前绕过路径：URL 会把 ::ffff:127.0.0.1 序列化为 ::ffff:7f00:1，旧点分前缀检查全部失效
  assert.throws(() => assertSafeFetchTarget('http://[::ffff:127.0.0.1]/'), (e) => e.statusCode === 400);
  assert.throws(() => assertSafeFetchTarget('http://[::ffff:7f00:1]/'), (e) => e.statusCode === 400);
  assert.throws(() => assertSafeFetchTarget('http://[::ffff:a00:1]/'), (e) => e.statusCode === 400); // 10.0.0.1
  assert.throws(() => assertSafeFetchTarget('http://[::ffff:c0a8:101]/'), (e) => e.statusCode === 400); // 192.168.1.1
  assert.throws(() => assertSafeFetchTarget('http://[::ffff:a9fe:a9fe]/'), (e) => e.statusCode === 400); // 169.254.169.254
  assert.throws(() => assertSafeFetchTarget('http://[fd00::1]/x'), (e) => e.statusCode === 400);
  assert.throws(() => assertSafeFetchTarget('http://[fe80::1]/x'), (e) => e.statusCode === 400);
  assert.doesNotThrow(() => assertSafeFetchTarget('http://[::ffff:8.8.8.8]/x'));
  assert.doesNotThrow(() => assertSafeFetchTarget('http://[2001:db8::1]/x'));
});

test('B-F3：defaultFetcher 逐跳校验重定向目标，拒绝跳向内网（假传输，零网络访问）', async () => {
  const calls = [];
  const request = async (url) => {
    calls.push(url);
    if (url.endsWith('/hop1')) return { status: 302, headers: { location: '/hop2' }, data: '' };
    if (url.endsWith('/hop2')) {
      return { status: 302, headers: { location: 'http://[::ffff:169.254.169.254]/latest/meta-data/' }, data: '' };
    }
    return { status: 200, headers: {}, data: '<html>ok</html>' };
  };
  await assert.rejects(
    defaultFetcher('https://article.example.com/hop1', {}, { request }),
    (e) => e.statusCode === 400 && /内网/.test(e.message)
  );
  // 被拒的内网目标绝不能真的发出请求
  assert.strictEqual(calls.length, 2);
  assert.ok(calls.every((u) => !u.includes('169.254')));
});

test('B-F3：defaultFetcher 限制重定向跳数（最多跟随 5 次）', async () => {
  const request = async () => ({ status: 302, headers: { location: '/loop' }, data: '' });
  await assert.rejects(
    defaultFetcher('https://article.example.com/loop', {}, { request }),
    (e) => /重定向次数过多/.test(e.message)
  );
});

test('B-F3：defaultFetcher 正常跟随同域重定向', async () => {
  const request = async (url) => {
    if (url.endsWith('/a')) return { status: 301, headers: { location: '/b' }, data: '' };
    return { status: 200, headers: {}, data: '<html>正文</html>' };
  };
  const r = await defaultFetcher('https://article.example.com/a', {}, { request });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.data, '<html>正文</html>');
});

test('手机投递的每一跳通过连接自身的 DNS 回调取得公网地址，并保留 HTTP 主机名和 TLS 校验', async () => {
  const lookups = [];
  const urls = [];
  const lookup = async hostname => {
    lookups.push(hostname);
    return [{ address: '8.8.8.8', family: 4 }];
  };
  await defaultFetcher('http://article.example/start', {}, { publicOnly: true, lookup, async request(url, config) {
    urls.push(url);
    assert.equal(config.proxy, false);
    const agent = url.startsWith('https:') ? config.httpsAgent : config.httpAgent;
    assert.notEqual(agent.options.rejectUnauthorized, false);
    const records = await new Promise((resolve, reject) =>
      agent.options.lookup(new URL(url).hostname, { all: true }, (error, addresses) => error ? reject(error) : resolve(addresses)));
    assert.deepEqual(records, [{ address: '8.8.8.8', family: 4 }]);
    return urls.length === 1 ? { status: 302, headers: { location: 'https://story.example/s?mid=2' } } : { status: 200 };
  } });
  assert.deepEqual(urls, ['http://article.example/start', 'https://story.example/s?mid=2']);
  assert.deepEqual(lookups, ['article.example', 'story.example']);
});

test('手机投递独立执行公网规则，私网 DNS 答案和非公开重定向均被拒绝', async t => {
  const previous = process.env.ALLOW_PRIVATE_FETCH;
  process.env.ALLOW_PRIVATE_FETCH = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.ALLOW_PRIVATE_FETCH;
    else process.env.ALLOW_PRIVATE_FETCH = previous;
  });
  const lookup = async () => [{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }];
  const options = { publicOnly: true, lookup, request(_url, config) {
    return new Promise((resolve, reject) => config.httpsAgent.options.lookup('article.example', { all: false },
      (err, address) => err ? reject(err) : resolve({ status: 200, data: address })));
  } };
  await assert.rejects(defaultFetcher('https://article.example', {}, options), { statusCode: 400 });
  let requests = 0;
  await assert.rejects(defaultFetcher('https://article.example', {}, { publicOnly: true, request() {
    requests++;
    return { status: 302, headers: { location: 'http://127.0.0.1/' } };
  } }), { statusCode: 400 });
  assert.equal(requests, 1);
});

test('手机链接的真实 HTTP 和 HTTPS 传输使用指定解析器，解析失败即停止', async () => {
  const names = [];
  const lookup = async hostname => { names.push(hostname); throw new Error('离线解析失败'); };
  for (const protocol of ['http', 'https']) {
    await assert.rejects(defaultFetcher(protocol + '://article.example/story', {}, { publicOnly: true, lookup }), /离线解析失败/);
  }
  assert.deepEqual(names, ['article.example', 'article.example']);
});

test('预先取消时，抓取器与文章入口均直接抛 AbortError', async () => {
  const signal = AbortSignal.abort(new Error('自定义取消原因'));
  const unreachable = () => assert.fail('已取消，不应发起请求');

  await assert.rejects(defaultFetcher(TEST_URL, {}, { signal, request: unreachable }), { name: 'AbortError' });
  await assert.rejects(extractArticleFromUrl(TEST_URL, { signal, fetcher: unreachable }), { name: 'AbortError' });
  await assert.rejects(extractArticle({ rawText: '文章正文' }, { signal }), { name: 'AbortError' });
});

test('抓取中途取消会中止底层请求，不换 UA 重试，也不报 502', async () => {
  const controller = new AbortController();
  const { signal } = controller;
  let calls = 0;
  let requestSignal;
  const fetcher = (url, headers, options) => defaultFetcher(url, headers, {
    ...options,
    request(_url, config) {
      calls += 1;
      requestSignal = config.signal;
      return new Promise((_, reject) => {
        requestSignal.addEventListener('abort', () => reject(new Error('transport cancelled')), { once: true });
      });
    },
  });

  const result = extractArticle({ url: TEST_URL }, { signal, fetcher });
  assert.notStrictEqual(requestSignal, signal);
  assert.strictEqual(getEventListeners(signal, 'abort').length, 1);
  controller.abort('cancel');
  assert.strictEqual(requestSignal.aborted, true);
  await assert.rejects(result, (error) => error.name === 'AbortError' && error.statusCode === undefined);
  assert.strictEqual(calls, 1);
  assert.strictEqual(getEventListeners(signal, 'abort').length, 0);
});

test('抓取完成后移除外部取消监听', async () => {
  const controller = new AbortController();
  let requestSignal;
  await defaultFetcher(TEST_URL, {}, {
    signal: controller.signal,
    request: async (_url, config) => {
      requestSignal = config.signal;
      return { status: 200 };
    },
  });
  assert.strictEqual(getEventListeners(controller.signal, 'abort').length, 0);
  controller.abort();
  assert.strictEqual(requestSignal.aborted, false);
});

test('ALLOW_INSECURE_TLS 每次发请求时读取，仅值为 1 时使用宽松 TLS Agent', async () => {
  const original = process.env.ALLOW_INSECURE_TLS;
  const agents = [];
  const request = async (_url, config) => {
    agents.push(config.httpsAgent);
    if (agents.length === 1) {
      process.env.ALLOW_INSECURE_TLS = '1';
      return { status: 302, headers: { location: '/next' } };
    }
    return { status: 200 };
  };

  try {
    delete process.env.ALLOW_INSECURE_TLS;
    await defaultFetcher(TEST_URL, {}, { request });
    await defaultFetcher(TEST_URL, {}, { request });
    process.env.ALLOW_INSECURE_TLS = '0';
    await defaultFetcher(TEST_URL, {}, { request });

    assert.strictEqual(agents[0], undefined);
    assert.strictEqual(agents[1].options.rejectUnauthorized, false);
    assert.strictEqual(agents[2].options.rejectUnauthorized, false);
    assert.notStrictEqual(agents[1], agents[2]);
    assert.strictEqual(agents[3], undefined);
  } finally {
    if (original === undefined) delete process.env.ALLOW_INSECURE_TLS;
    else process.env.ALLOW_INSECURE_TLS = original;
  }
});
