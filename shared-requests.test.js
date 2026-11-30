'use strict';

const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const process = require('node:process');
const test = require('node:test');
const {setImmediate} = require('node:timers');
const vm = require('node:vm');
const lrucache = require('lru-cache');

function createHubkit(environment, fetch, globals = {}) {
  const context = {
    self: {}, lrucache, URL, Headers, AbortController, DOMException, Date,
    setTimeout, clearTimeout, fetch, ...globals
  };
  if (environment === 'Node') Object.assign(context, {process, module: {exports: {}}});
  vm.runInNewContext(readFileSync(require.resolve('./hubkit.js'), 'utf8'), context);
  const Hubkit = environment === 'Node' ? context.module.exports : context.self.Hubkit;
  return new Hubkit({autoQueryRateLimit: false});
}

function json(value, status = 200, headers = {}) {
  return new globalThis.Response(JSON.stringify(value), {
    status, headers: {'content-type': 'application/json', ...headers}
  });
}

test('caches headerless booleans briefly and isolates them by token and format', async t => {
  let now = Date.now(), assignable = true;
  const clock = class extends Date {static now() {return now;}};
  const fetch = t.mock.fn(async () => assignable ?
    new globalThis.Response(null, {status: 204}) : json({message: 'Not Found'}, 404));
  const hubkit = createHubkit('Node', fetch, {Date: clock});
  const path = '/repos/owner/repo/assignees/user';
  const options = {boolean: true, token: 'first-token', responseType: 'arraybuffer'};
  const otherToken = {...options, token: 'second-token'};

  assert.equal(await hubkit.request(path, options), true);
  assignable = false;
  assert.equal(await hubkit.request(path, options), true);
  assert.equal(await hubkit.request(path, otherToken), false);
  assert.equal(await hubkit.request(path, otherToken), false);
  await assert.rejects(hubkit.request(path, {
    token: otherToken.token, responseType: options.responseType
  }), {status: 404});
  assert.equal(fetch.mock.callCount(), 3);

  now += 60_000;
  assert.equal(await hubkit.request(path, options), false);
  assert.equal(fetch.mock.callCount(), 4);
  assignable = true;
  assert.equal(await hubkit.request(path, {...options, fresh: true}), true);
  assert.equal(fetch.mock.callCount(), 5);
});

test('revalidates boolean responses with an ETag and skips uncacheable responses', async t => {
  const fetch = t.mock.fn(async (url, config) => {
    if (url.pathname === '/forbidden') return json({message: 'Forbidden'}, 403);
    if (url.pathname === '/unavailable') {
      return json({message: 'Assignment unavailable'}, 404, {'cache-control': 'max-age=60'});
    }
    if (url.pathname === '/no-store') {
      return json({message: 'Not Found'}, 404, {'cache-control': 'no-store, max-age=60'});
    }
    if (config.headers['If-None-Match'] === 'assignee') {
      return new globalThis.Response(null, {status: 304, headers: {'cache-control': 'max-age=60'}});
    }
    return new globalThis.Response(null, {
      status: 204, headers: {etag: 'assignee', 'cache-control': 'max-age=0'}
    });
  });
  const hubkit = createHubkit('Node', fetch);
  const options = {boolean: true};
  for (let i = 0; i < 3; i++) assert.equal(await hubkit.request('/assignee', options), true);
  assert.equal(fetch.mock.callCount(), 2);

  for (let i = 0; i < 2; i++) {
    assert.equal(await hubkit.request('/no-store', options), false);
    await assert.rejects(hubkit.request('/unavailable', options), {status: 404});
    await assert.rejects(hubkit.request('/forbidden', options), {status: 403});
  }
  assert.equal(fetch.mock.callCount(), 8);
});

for (const [directive, status] of [['no-cache', 204], ['no-store', 404]]) {
  test(`a boolean 304 with ${directive} skips cache restoration`, async t => {
    const cacheHeaders = {etag: 'assignee', 'cache-control': 'max-age=0'};
    const assignable = status === 204;
    let attempt = 0;
    const fetch = t.mock.fn(async (_url, config) => {
      if (++attempt === 1) {
        return assignable ? new globalThis.Response(null, {status, headers: cacheHeaders}) :
          json({message: 'Not Found'}, status, cacheHeaders);
      }
      if (attempt === 2) {
        assert.equal(config.headers['If-None-Match'], 'assignee');
        return new globalThis.Response(null, {
          status: 304, headers: {'cache-control': `${directive}, max-age=60`}
        });
      }
      assert.equal(config.headers['If-None-Match'], undefined);
      return assignable ? json({message: 'Not Found'}, 404) :
        new globalThis.Response(null, {status: 204});
    });
    const hubkit = createHubkit('Node', fetch);
    const options = {boolean: true};
    assert.equal(await hubkit.request('/assignee', options), assignable);
    assert.equal(await hubkit.request('/assignee', options), assignable);
    assert.equal(await hubkit.request('/assignee', options), !assignable);
    assert.equal(fetch.mock.callCount(), 3);
  });
}

test('charges all successful REST pages once and retains their size on revalidation', async t => {
  const firstPage = [{title: 'Résumé'}];
  const lastPage = [{title: 'Final page'}];
  const pageSize = JSON.stringify(firstPage).length + JSON.stringify(lastPage).length;
  let lastPageAttempts = 0;
  const fetch = t.mock.fn(async (url, config) => {
    if (url.searchParams.has('page')) {
      if (++lastPageAttempts === 1) return json({message: 'Service unavailable'}, 503);
      return json(lastPage, 200, {etag: 'last', 'cache-control': 'max-age=0'});
    }
    if (config.headers['If-None-Match'] === 'last') {
      return new globalThis.Response(null, {status: 304, headers: {'cache-control': 'max-age=60'}});
    }
    return json(firstPage, 200, {link: '<https://api.github.com/pages?page=2>; rel="next"'});
  });
  const hubkit = createHubkit('Node', fetch);
  const {cache, stats} = hubkit.defaultOptions;
  const value = await hubkit.request('/pages');
  assert.equal(JSON.stringify(value), JSON.stringify([...firstPage, ...lastPage]));
  assert.equal(lastPageAttempts, 2);
  assert.equal(cache.calculatedSize, pageSize);
  assert.equal(stats.missesSize, pageSize + 1);

  assert.equal(await hubkit.request('/pages'), value);
  assert.equal(cache.calculatedSize, pageSize);
  assert.equal(await hubkit.request('/pages'), value);
  assert.equal(stats.hits, 2);
  assert.equal(stats.hitsSize, 2 * pageSize);
  assert.equal(fetch.mock.callCount(), 4);
});

test('records hits and misses for each automatic REST page', async t => {
  const firstResponse = Promise.withResolvers();
  const resumeSecondCaller = Promise.withResolvers();
  const firstPage = ['shared page'];
  const lastPage = ['last page'];
  const firstSize = JSON.stringify(firstPage).length;
  const lastSize = JSON.stringify(lastPage).length;
  const fetch = t.mock.fn(async url => url.searchParams.has('page') ?
    json(lastPage, 200, {'cache-control': 'max-age=60'}) : firstResponse.promise);
  const hubkit = createHubkit('Node', fetch);
  const first = hubkit.request('/pages');
  const second = hubkit.request('/pages', {
    onSend: cause => cause === 'page' ? resumeSecondCaller.promise : undefined
  });
  await new Promise(setImmediate);
  assert.equal(fetch.mock.callCount(), 1);
  firstResponse.resolve(json(firstPage, 200, {
    link: '<https://api.github.com/pages?page=2>; rel="next"'
  }));
  const firstValue = await first;
  resumeSecondCaller.resolve();
  for (const value of [firstValue, await second]) {
    assert.deepEqual(Array.from(value), [...firstPage, ...lastPage]);
  }

  const {stats, cache} = hubkit.defaultOptions;
  assert.equal(fetch.mock.callCount(), 3);
  assert.equal(stats.hits, 1);
  assert.equal(stats.misses, 3);
  assert.equal(stats.hitsSize, firstSize);
  assert.equal(stats.missesSize, firstSize + 2 * lastSize);
  assert.equal(cache.calculatedSize, firstSize + lastSize);
});

test('applies the item size limit to the combined REST result and caches manual pages separately',
  async t => {
    const firstPage = ['x'.repeat(92)];
    const lastPage = ['y'.repeat(20)];
    const headers = {'cache-control': 'max-age=60'};
    const fetch = t.mock.fn(async url => {
      if (url.searchParams.has('page')) return json(lastPage, 200, headers);
      return json(firstPage, 200, {...headers, link: '<https://api.github.com/pages?page=2>; rel="next"'});
    });
    const cache = new lrucache.LRUCache({maxSize: 1000, sizeCalculation: item => item.size});
    const hubkit = createHubkit('Node', fetch).scope({cache});
    const value = await hubkit.request('/pages');
    assert.deepEqual(Array.from(value), [...firstPage, ...lastPage]);
    assert.equal(cache.size, 0);

    const first = await hubkit.request('/pages', {allPages: false});
    assert.deepEqual(Array.from(first), firstPage);
    assert.equal(cache.calculatedSize, JSON.stringify(firstPage).length);
    assert.deepEqual(Array.from(await first.next()), lastPage);
    assert.equal(cache.size, 2);
    assert.equal(cache.calculatedSize,
      JSON.stringify(firstPage).length + JSON.stringify(lastPage).length);
    const cached = await hubkit.request('/pages', {allPages: false});
    assert.deepEqual(Array.from(await cached.next()), lastPage);
    assert.equal(fetch.mock.callCount(), 4);
  });

for (const wrapped of [false, true]) {
  const shape = wrapped ? 'wrapped results' : 'arrays';
  test(`manual REST ${shape} get caller-specific pagers across cache refreshes`, async t => {
    const nextUrl = 'https://api.github.com/pages?page=2';
    const body = id => wrapped ? {items: [{id}]} : [{id}];
    let firstPageRequests = 0;
    const fetch = t.mock.fn(async (url, config) => {
      if (url.searchParams.has('page')) return json(body(2));
      if (++firstPageRequests === 1) {
        return json(body(1), 200, {
          etag: 'first', 'cache-control': 'max-age=0', link: `<${nextUrl}>; rel="next"`
        });
      }
      if (firstPageRequests === 2) {
        assert.equal(config.headers['If-None-Match'], 'first');
        return new globalThis.Response(null, {
          status: 304, headers: {'cache-control': 'max-age=60'}
        });
      }
      return json(body(3), 200, {'cache-control': 'max-age=60'});
    });
    const hubkit = createHubkit('Node', fetch).scope({allPages: false});
    const {cache} = hubkit.defaultOptions;
    const callers = ['initial', 'revalidating', 'joining', 'cached'].map(lease => {
      const event = {lease};
      const onSend = t.mock.fn();
      const scoped = hubkit.scope({event, onSend});
      const request = t.mock.method(scoped, 'request');
      return {event, onSend, scoped, request};
    });

    const initial = await callers[0].scoped.request('/pages');
    const [revalidated, joined] = await Promise.all([
      callers[1].scoped.request('/pages'), callers[2].scoped.request('/pages')
    ]);
    const cached = await callers[3].scoped.request('/pages');
    assert.equal(fetch.mock.callCount(), 2);

    const [entry] = cache.values();
    assert.equal(entry.value.next, undefined);
    assert.equal(Object.getOwnPropertySymbols(entry.value).length, 0);
    assert.equal(entry.nextPage.url, nextUrl);
    const pages = [initial, revalidated, joined, cached];
    assert.equal(new Set([...pages, entry.value]).size, 5);
    const cachedItems = wrapped ? entry.value.items : entry.value;
    for (const page of pages) {
      assert.equal(JSON.stringify(page), JSON.stringify(body(1)));
      assert.equal((wrapped ? page.items : page)[0], cachedItems[0]);
    }

    const replacement = await hubkit.request('/pages', {fresh: true});
    assert.equal(JSON.stringify(replacement), JSON.stringify(body(3)));
    assert.equal(replacement.next, undefined);
    assert.equal(await hubkit.request('/pages'), replacement);

    const lastPages = await Promise.all(pages.map(page => page.next()));
    for (const page of lastPages) {
      assert.equal(JSON.stringify(page), JSON.stringify(body(2)));
      assert.equal(page.next, undefined);
    }
    assert.equal(fetch.mock.callCount(), 4);
    for (const [index, {event, onSend, request}] of callers.entries()) {
      assert.equal(request.mock.callCount(), 2);
      assert.equal(request.mock.calls[1].arguments[0], nextUrl);
      assert.equal(request.mock.calls[1].arguments[1].event, event);
      assert.deepEqual(onSend.mock.calls.map(call => call.arguments[0]),
        index === 3 ? ['page'] : ['initial', 'page']);
    }
  });
}

for (const environment of ['Node', 'browser']) {
  for (const api of ['core', 'graph']) {
    test(`${environment}: unshared ${api} responses parse only once with onReceive`, async t => {
      const parse = t.mock.fn(JSON.parse);
      const fetch = t.mock.fn(async () => json(api === 'graph' ?
        {data: {viewer: {login: 'user'}, rateLimit: {cost: 3}}} : {login: 'user'}));
      const hubkit = createHubkit(environment, fetch, {JSON: {parse, stringify: JSON.stringify}});
      const onReceive = t.mock.fn();
      const result = api === 'graph' ?
        await hubkit.graph('query { viewer { login } }', {onReceive}) :
        await hubkit.request('/user', {onReceive});
      assert.equal((api === 'graph' ? result.viewer : result).login, 'user');
      assert.equal(parse.mock.callCount(), 1);
      assert.equal(onReceive.mock.callCount(), 1);
      assert.equal(onReceive.mock.calls[0].arguments[0].cost, api === 'graph' ? 3 : 1);
    });

    test(`${environment}: malformed ${api} JSON still reports the completed fetch`, async t => {
      const fetch = t.mock.fn(async () => new globalThis.Response('invalid JSON', {
        headers: {'content-type': 'application/json'}
      }));
      const hubkit = createHubkit(environment, fetch);
      const onReceive = t.mock.fn();
      const request = api === 'graph' ?
        hubkit.graph('query { viewer { login } }', {onReceive}) :
        hubkit.request('/user', {onReceive});
      await assert.rejects(request, {name: 'SyntaxError'});
      assert.equal(fetch.mock.callCount(), 1);
      assert.equal(onReceive.mock.callCount(), 1);
      const [call, latency] = onReceive.mock.calls[0].arguments;
      assert.equal(call.api, api);
      assert.equal(call.cost, api === 'graph' ? undefined : 1);
      assert.equal(typeof latency, 'number');
    });
  }

  test(`${environment}: shared callers prepare separately and receive isolated data and metadata`,
    async t => {
      const fetch = t.mock.fn(async () => json({items: [1]}, 200, {
        'x-ratelimit-remaining': '42', 'cache-control': 'max-age=60'
      }));
      const parse = t.mock.fn(JSON.parse);
      const hubkit = createHubkit(environment, fetch, {JSON: {parse, stringify: JSON.stringify}});
      const callbacks = [0, 1].map(() => ({
        onRequest: t.mock.fn(), onSend: t.mock.fn(async () => 1000),
        onReceive: t.mock.fn(), metadata: {}
      }));
      const values = await Promise.all(callbacks.map(options =>
        hubkit.request('/shared', options)));
      assert.equal(fetch.mock.callCount(), 1);
      assert.equal(parse.mock.callCount(), 2);
      assert.equal(hubkit.defaultOptions.stats.hitRate, 0.5);
      assert.equal(hubkit.defaultOptions.stats.hitSizeRate, 0.5);
      for (const [i, options] of callbacks.entries()) {
        assert.equal(options.onRequest.mock.callCount(), 1);
        assert.equal(options.onSend.mock.calls[0].arguments[0], 'initial');
        assert.equal(options.onReceive.mock.callCount(), i ? 0 : 1);
        assert.equal(options.metadata.rateLimitRemaining, 42);
      }
      const [call, latency] = callbacks[0].onReceive.mock.calls[0].arguments;
      assert.equal(call.cost, 1);
      assert.equal(call.api, 'core');
      assert.equal(typeof latency, 'number');
      values[0].items.push(2);
      assert.equal(values[1].items.length, 1);
    });

  for (const bodyFails of [false, true]) {
    test(`${environment}: shared quota arrives before the body ${bodyFails ? 'fails' : 'finishes'}`,
      async t => {
        let now = 1000;
        t.mock.method(Date, 'now', () => now);
        const headersReady = Promise.withResolvers();
        const bodyReady = Promise.withResolvers();
        const fetch = t.mock.fn(() => headersReady.promise);
        const hubkit = createHubkit(environment, fetch);
        const metadata = [{}, {}, {}];
        const receive = t.mock.fn();
        const calls = metadata.slice(0, 2).map(value => hubkit.request('/quota-body', {
          metadata: value, maxTries: 1,
          onReceive: receive,
          onError() {assert.equal(value.rateLimitRemaining, 42);}
        }));
        const response = json({ok: true}, 200, {
          'x-ratelimit-remaining': '42', 'x-oauth-scopes': 'repo'
        });
        response.text = () => bodyReady.promise;
        headersReady.resolve(response);
        await new Promise(setImmediate);
        for (const value of metadata.slice(0, 2)) {
          assert.equal(value.rateLimitRemaining, 42);
          assert.equal(value.rateLimitTimestamp, 1000);
          assert.equal(value.oAuthScopes.join(','), 'repo');
          assert.equal(value.oAuthScopesTimestamp, 1000);
        }
        assert.equal(receive.mock.callCount(), 0);
        now = 2000;
        calls.push(hubkit.request('/quota-body', {metadata: metadata[2], maxTries: 1}));
        const results = Promise.allSettled(calls);
        await new Promise(setImmediate);
        assert.equal(metadata[2].rateLimitRemaining, 42);
        assert.equal(metadata[2].rateLimitTimestamp, 1000);
        assert.equal(metadata[2].oAuthScopes.join(','), 'repo');
        assert.equal(metadata[2].oAuthScopesTimestamp, 1000);
        if (bodyFails) bodyReady.reject(new Error('Body failed'));
        else bodyReady.resolve('{"ok":true}');
        for (const result of await results) {
          if (bodyFails) assert.match(result.reason.message, /Body failed/);
          else assert.equal(result.value.ok, true);
        }
        for (const value of metadata) {
          assert.equal(value.rateLimitTimestamp, 1000);
          assert.equal(value.oAuthScopesTimestamp, 1000);
        }
        assert.equal(receive.mock.callCount(), 1);
        assert.equal(receive.mock.calls[0].arguments[1], 1000);
        assert.equal(receive.mock.calls[0].arguments[0]?.cost, bodyFails ? undefined : 1);
        assert.equal(fetch.mock.callCount(), 1);
      });
  }

  for (const timestamp of [1000, 2000]) {
    test(`${environment}: late joiners preserve metadata at ${timestamp}`, async t => {
      let now = 1000;
      t.mock.method(Date, 'now', () => now);
      const bodyReady = Promise.withResolvers();
      const fetch = t.mock.fn(async url => {
        const response = json({}, 200, {
          'x-ratelimit-remaining': url.pathname === '/older' ? '42' : '41',
          'x-oauth-scopes': url.pathname === '/older' ? 'repo' : 'public_repo'
        });
        if (url.pathname === '/older') response.text = () => bodyReady.promise;
        return response;
      });
      const hubkit = createHubkit(environment, fetch);
      const metadata = {};
      const original = hubkit.request('/older', {metadata});
      await new Promise(setImmediate);
      now = timestamp;
      await hubkit.request('/newer', {metadata});
      const joining = hubkit.request('/older', {metadata});
      await new Promise(setImmediate);
      assert.equal(metadata.rateLimitRemaining, 41);
      assert.equal(metadata.rateLimitTimestamp, timestamp);
      assert.equal(metadata.oAuthScopes.join(','), 'public_repo');
      assert.equal(metadata.oAuthScopesTimestamp, timestamp);
      bodyReady.resolve('{}');
      await Promise.all([original, joining]);
      assert.equal(metadata.rateLimitRemaining, 41);
      assert.equal(metadata.rateLimitTimestamp, timestamp);
      assert.equal(metadata.oAuthScopes.join(','), 'public_repo');
      assert.equal(metadata.oAuthScopesTimestamp, timestamp);
      assert.equal(fetch.mock.callCount(), 2);
    });
  }

  for (const outcome of ['zero', 'throw', 'positive']) {
    test(`${environment}: an async joining onSend can return ${outcome} independently`, async t => {
      let releaseResponse, releaseCallback;
      const response = new Promise(resolve => {releaseResponse = resolve;});
      const callback = new Promise(resolve => {releaseCallback = resolve;});
      const fetch = t.mock.fn(() => response);
      const hubkit = createHubkit(environment, fetch);
      const original = hubkit.request('/prepare');
      await new Promise(setImmediate);
      const onReceive = t.mock.fn();
      const onError = t.mock.fn();
      const waiter = hubkit.request('/prepare', {
        timeout: 0, onReceive, onError,
        async onSend() {
          await callback;
          if (outcome === 'throw') throw new Error('Own preparation failed');
          return outcome === 'zero' ? 0 : 1000;
        }
      });
      const settled = Promise.allSettled([original, waiter]);
      releaseCallback();
      await new Promise(setImmediate);
      assert.equal(fetch.mock.callCount(), 1);
      releaseResponse(json({ok: true}));
      const [first, second] = await settled;
      assert.equal(first.value.ok, true);
      if (outcome === 'positive') {
        assert.equal(second.value.ok, true);
      } else {
        assert.equal(second.reason.name, outcome === 'zero' ? 'TimeoutError' : 'Error');
        assert.equal(onReceive.mock.callCount(), 0);
      }
      assert.equal(onReceive.mock.callCount(), 0);
      assert.equal(onError.mock.callCount(), outcome === 'zero' ? 1 : 0);
    });
  }

  test(`${environment}: the initiating caller can time out while a joiner succeeds`, async t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    let now = 1000;
    t.mock.method(Date, 'now', () => now);
    let releaseResponse, signal;
    const response = new Promise(resolve => {releaseResponse = resolve;});
    const fetch = t.mock.fn((url, config) => {signal = config.signal; return response;});
    const hubkit = createHubkit(environment, fetch);
    const firstReceive = t.mock.fn();
    const secondReceive = t.mock.fn();
    const thirdReceive = t.mock.fn();
    const first = hubkit.request('/deadline', {timeout: 10, maxTries: 1, onReceive: firstReceive});
    const second = hubkit.request('/deadline', {timeout: 100, onReceive: secondReceive});
    const third = hubkit.request('/deadline', {timeout: 100, onReceive: thirdReceive});
    const rejected = assert.rejects(first, {name: 'TimeoutError', networkFailure: true});
    await new Promise(setImmediate);
    now = 1010;
    t.mock.timers.tick(10);
    await rejected;
    assert.equal(signal.aborted, false);
    assert.equal(firstReceive.mock.callCount(), 0);
    now = 1050;
    releaseResponse(json({ok: true}, 200, {'cache-control': 'max-age=60'}));
    assert.equal((await second).ok, true);
    assert.equal((await third).ok, true);
    assert.equal(firstReceive.mock.callCount(), 1);
    assert.equal(firstReceive.mock.calls[0].arguments[0].cost, 1);
    assert.equal(firstReceive.mock.calls[0].arguments[1], 50);
    assert.equal(secondReceive.mock.callCount(), 0);
    assert.equal(thirdReceive.mock.callCount(), 0);
    assert.equal((await hubkit.request('/deadline')).ok, true);
    assert.equal(fetch.mock.callCount(), 1);
  });

  for (const firstCallback of ['absent', 'throwing']) {
    test(`${environment}: only the initiating onReceive runs when it is ${firstCallback}`,
      async t => {
        const fetch = t.mock.fn(async () => json({ok: true}));
        const hubkit = createHubkit(environment, fetch);
        const receive = t.mock.fn();
        const onReceive = firstCallback === 'throwing' ? (...args) => {
          receive(...args);
          throw new Error('Callback failed');
        } : undefined;
        const results = await Promise.allSettled([
          hubkit.request('/cost', {onReceive}),
          hubkit.request('/cost', {onReceive: receive}),
          hubkit.request('/cost', {onReceive: receive})
        ]);
        for (const result of results) {
          if (firstCallback === 'throwing') {
            assert.equal(result.status, 'rejected');
            assert.equal(result.reason.originalMessage, 'Callback failed');
          } else {
            assert.equal(result.value.ok, true);
          }
        }
        assert.deepEqual(receive.mock.calls.map(call => call.arguments[0].cost),
          firstCallback === 'throwing' ? [1] : []);
        assert.equal(fetch.mock.callCount(), 1);
      });
  }

  test(`${environment}: a timed-out initiator's onReceive can fail remaining callers`, async t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const response = Promise.withResolvers();
    const fetch = t.mock.fn(() => response.promise);
    const hubkit = createHubkit(environment, fetch);
    const receive = t.mock.fn(() => {throw new Error('Callback failed');});
    const original = hubkit.request('/late-callback', {
      timeout: 10, maxTries: 1, onReceive: receive
    });
    const joining = hubkit.request('/late-callback');
    const expired = assert.rejects(original, {name: 'TimeoutError'});
    const failed = assert.rejects(joining, {originalMessage: 'Callback failed'});
    await new Promise(setImmediate);
    t.mock.timers.tick(10);
    await expired;
    assert.equal(receive.mock.callCount(), 0);
    response.resolve(json({ok: true}));
    await failed;
    assert.equal(receive.mock.callCount(), 1);
    assert.equal(fetch.mock.callCount(), 1);
  });

  test(`${environment}: an onReceive error preserves each caller's recovery and retry policy`,
    async t => {
      const fetch = t.mock.fn(async () => json({ok: true}));
      const hubkit = createHubkit(environment, fetch);
      const receive = t.mock.fn(() => {throw new Error('Callback failed');});
      const retryReceive = t.mock.fn();
      const retrySend = t.mock.fn();
      const errors = [];
      const results = await Promise.allSettled([
        hubkit.request('/callback-policy', {onReceive: receive, onError(error) {
          errors.push(error);
          error.handled = true;
        }}),
        hubkit.request('/callback-policy', {onError(error) {
          errors.push(error);
          return 'recovered';
        }}),
        hubkit.request('/callback-policy', {
          onSend: retrySend, onReceive: retryReceive,
          onError(error) {errors.push(error); return hubkit.constructor.RETRY;}
        })
      ]);
      assert.equal(results[0].reason.originalMessage, 'Callback failed');
      assert.equal(results[1].value, 'recovered');
      assert.equal(results[2].value.ok, true);
      assert.equal(new Set(errors).size, 3);
      for (const error of errors.slice(1)) assert.equal(error.handled, undefined);
      assert.equal(receive.mock.callCount(), 1);
      assert.equal(retryReceive.mock.callCount(), 1);
      assert.equal(retryReceive.mock.calls[0].arguments[0].cost, 1);
      assert.deepEqual(retrySend.mock.calls.map(call => call.arguments[0]), ['initial', 'retry']);
      assert.equal(fetch.mock.callCount(), 2);
    });

  test(`${environment}: onReceive throwing after a transport failure runs only once`, async t => {
    const fetch = t.mock.fn(async () => {throw new Error('Connection failed');});
    const hubkit = createHubkit(environment, fetch);
    const receive = t.mock.fn(() => {throw new Error('Callback failed');});
    const results = await Promise.allSettled([
      hubkit.request('/failed-callback', {onReceive: receive}),
      hubkit.request('/failed-callback', {onReceive: receive})
    ]);
    for (const result of results) assert.equal(result.reason.originalMessage, 'Callback failed');
    assert.equal(receive.mock.callCount(), 1);
    assert.equal(receive.mock.calls[0].arguments[0], undefined);
    assert.equal(fetch.mock.callCount(), 1);
  });

  test(`${environment}: GraphQL cost is reported after the body finishes`, async t => {
    let now = 1000;
    t.mock.method(Date, 'now', () => now);
    const body = Promise.withResolvers();
    const fetch = t.mock.fn(async () => {
      const response = json({});
      response.text = () => body.promise;
      return response;
    });
    const hubkit = createHubkit(environment, fetch);
    const receive = t.mock.fn();
    const result = hubkit.graph('query { viewer { login } }', {
      onReceive: receive
    });
    await new Promise(setImmediate);
    assert.equal(receive.mock.callCount(), 0);
    now = 1050;
    body.resolve('{"data":{"viewer":{"login":"user"},"rateLimit":{"cost":3}}}');
    assert.equal((await result).viewer.login, 'user');
    assert.equal(receive.mock.callCount(), 1);
    const [call, latency] = receive.mock.calls[0].arguments;
    assert.equal(call.api, 'graph');
    assert.equal(call.cost, 3);
    assert.equal(latency, 50);
    assert.equal(fetch.mock.callCount(), 1);
  });

  test(`${environment}: the last timeout aborts the fetch and clears pending state`, async t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    let now = 1000;
    t.mock.method(Date, 'now', () => now);
    const receive = t.mock.fn();
    let signal;
    const fetch = t.mock.fn((url, config) => {
      signal = config.signal;
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {once: true});
      });
    });
    const hubkit = createHubkit(environment, fetch);
    const first = hubkit.request('/abandon', {timeout: 10, maxTries: 1, onReceive: receive});
    const second = hubkit.request('/abandon', {timeout: 20, maxTries: 1, onReceive: receive});
    const rejected = [first, second].map(p => assert.rejects(p, {name: 'TimeoutError'}));
    await new Promise(setImmediate);
    now = 1010;
    t.mock.timers.tick(10);
    await rejected[0];
    assert.equal(signal.aborted, false);
    assert.equal(receive.mock.callCount(), 0);
    now = 1020;
    t.mock.timers.tick(10);
    await rejected[1];
    assert.equal(signal.aborted, true);
    assert.equal(receive.mock.callCount(), 1);
    assert.deepEqual(Array.from(receive.mock.calls[0].arguments), [undefined, 20]);
    assert.equal(hubkit.defaultOptions.cache.size, 0);
    fetch.mock.mockImplementation(async () => json({ok: true}));
    assert.equal((await hubkit.request('/abandon')).ok, true);
    assert.equal(fetch.mock.callCount(), 2);
  });

  test(`${environment}: one caller's HTTP recovery and mutations cannot change another's error`,
    async t => {
      const fetch = t.mock.fn(async () => json({message: 'Forbidden', detail: {value: 1}}, 403));
      const hubkit = createHubkit(environment, fetch);
      let firstError, secondError;
      const first = hubkit.request('/recover', {onError(error) {
        firstError = error;
        error.response.data.detail.value = 2;
        error.handled = true;
        return null;
      }});
      const second = hubkit.request('/recover', {onError(error) {secondError = error;}});
      const results = await Promise.allSettled([first, second]);
      assert.equal(results[0].value, null);
      assert.equal(results[1].reason, secondError);
      assert.notEqual(firstError, secondError);
      assert.equal(secondError.handled, undefined);
      assert.equal(secondError.response.data.detail.value, 1);
      assert.equal(fetch.mock.callCount(), 1);
      assert.equal(hubkit.defaultOptions.cache.size, 0);
    });

  for (const [status, option] of [[404, 'ifNotFound'], [410, 'ifGone']]) {
    test(`${environment}: ${option} and cache stats are evaluated for each caller`, async t => {
      const fetch = t.mock.fn(async () => json({message: 'Missing'}, status));
      const hubkit = createHubkit(environment, fetch);
      const results = await Promise.allSettled([
        hubkit.request('/missing'), hubkit.request('/missing', {[option]: null})
      ]);
      assert.equal(results[0].reason.status, status);
      assert.equal(results[1].value, null);
      assert.equal(fetch.mock.callCount(), 1);
      assert.equal(hubkit.defaultOptions.stats.hitRate, 0.5);
    });
  }

  for (const maxTries of [1, 2]) {
    test(`${environment}: shared rejected 500 responses count reuse across ${maxTries} attempts`,
      async t => {
        const fetch = t.mock.fn(async () => json({message: 'Server error'}, 500));
        const hubkit = createHubkit(environment, fetch);
        const results = await Promise.allSettled([
          hubkit.request('/shared-failure', {maxTries}),
          hubkit.request('/shared-failure', {maxTries})
        ]);
        for (const result of results) {
          assert.equal(result.status, 'rejected');
          assert.equal(result.reason.status, 500);
        }
        const stats = hubkit.defaultOptions.stats;
        assert.equal(fetch.mock.callCount(), maxTries);
        assert.equal(stats.hits, maxTries);
        assert.equal(stats.misses, maxTries);
        assert.equal(stats.hitRate, 0.5);
        assert.equal(stats.hitSizeRate, 0.5);
        assert.equal(hubkit.defaultOptions.cache.size, 0);
      });
  }

  test(`${environment}: shared ArrayBuffer responses reuse the original buffer`, async t => {
    const buffer = new Uint8Array([1, 2, 3]).buffer;
    const arrayBuffer = t.mock.fn(async () => buffer);
    const fetch = t.mock.fn(async () => ({
      status: 200, headers: new globalThis.Headers(), arrayBuffer
    }));
    const hubkit = createHubkit(environment, fetch);
    const values = await Promise.all([
      hubkit.request('/buffer', {responseType: 'arraybuffer'}),
      hubkit.request('/buffer', {responseType: 'arraybuffer'})
    ]);
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(arrayBuffer.mock.callCount(), 1);
    assert.equal(values[0], buffer);
    assert.equal(values[1], buffer);
  });

  test(`${environment}: a throwing error handler rejects only its caller once`, async t => {
    const fetch = t.mock.fn(async () => json({message: 'Forbidden'}, 403));
    const hubkit = createHubkit(environment, fetch);
    const onError = t.mock.fn(() => {throw new Error('Handler failed');});
    const results = await Promise.allSettled([
      hubkit.request('/handler', {onError}),
      hubkit.request('/handler', {onError: () => 'recovered'})
    ]);
    assert.equal(results[0].reason.message, 'Handler failed');
    assert.equal(results[1].value, 'recovered');
    assert.equal(onError.mock.callCount(), 1);
    assert.equal(fetch.mock.callCount(), 1);
  });

  test(`${environment}: different request headers cannot share a fetch`, async t => {
    const fetch = t.mock.fn(async (url, {headers}) =>
      json({version: headers['X-GitHub-Api-Version']}));
    const hubkit = createHubkit(environment, fetch);
    const values = await Promise.all(['2022-11-28', '2026-03-10'].map(apiVersion =>
      hubkit.request('/versions', {apiVersion})));
    assert.equal(values[0].version, '2022-11-28');
    assert.equal(values[1].version, '2026-03-10');
    assert.equal(fetch.mock.callCount(), 2);
  });

  for (const bothRetry of [false, true]) {
    const policies = bothRetry ? 'both' : 'independent';
    test(`${environment}: shared errors preserve ${policies} retry policies`,
      async t => {
        let sends = 0;
        const fetch = t.mock.fn(async () => ++sends === 1 ?
          json({message: 'Try again'}, 500) : json({ok: true}));
        const hubkit = createHubkit(environment, fetch);
        const firstSend = t.mock.fn();
        const secondSend = t.mock.fn();
        const results = await Promise.allSettled([
          hubkit.request('/retry', {maxTries: bothRetry ? 2 : 1, onSend: firstSend}),
          hubkit.request('/retry', {maxTries: 2, onSend: secondSend})
        ]);
        if (bothRetry) assert.equal(results[0].value.ok, true);
        else assert.equal(results[0].reason.status, 500);
        assert.equal(results[1].value.ok, true);
        assert.equal(firstSend.mock.callCount(), bothRetry ? 2 : 1);
        assert.deepEqual(
          secondSend.mock.calls.map(call => call.arguments[0]), ['initial', 'retry']);
        assert.equal(fetch.mock.callCount(), 2);
      });
  }

  test(`${environment}: callers annotate their own copies of transport errors`, async t => {
    const error = new TypeError('Failed to fetch');
    const fetch = t.mock.fn(async () => {throw error;});
    const hubkit = createHubkit(environment, fetch);
    const receive = t.mock.fn();
    const results = await Promise.allSettled([
      hubkit.request('/network', {maxTries: 1, onReceive: receive,
        onError(e) {e.handled = true;}}),
      hubkit.request('/network', {maxTries: 1, onReceive: receive})
    ]);
    assert.notEqual(results[0].reason, results[1].reason);
    assert.equal(results[1].reason.handled, undefined);
    assert.equal(results[1].reason.originalMessage, 'Failed to fetch');
    assert.equal(results[1].reason instanceof TypeError, true);
    assert.equal(error.message, 'Failed to fetch');
    assert.equal(receive.mock.callCount(), 1);
    assert.equal(receive.mock.calls[0].arguments[0], undefined);
    assert.equal(typeof receive.mock.calls[0].arguments[1], 'number');
    assert.equal(fetch.mock.callCount(), 1);
  });

  for (const allPages of [false, true]) {
    const paging = allPages ? 'automatic' : 'manual';
    test(`${environment}: shared ${paging} pages retain caller callbacks`,
      async t => {
        const fetch = t.mock.fn(async url => url.searchParams.has('page') ? json([2]) :
          json([1], 200, {link: '<https://api.github.com/pages?page=2>; rel="next"'}));
        const hubkit = createHubkit(environment, fetch);
        const sends = [t.mock.fn(), t.mock.fn()];
        let values = await Promise.all(sends.map(onSend =>
          hubkit.request('/pages', {allPages, onSend})));
        if (!allPages) values = await Promise.all(values.map(value => value.next()));
        assert.notEqual(values[0], values[1]);
        for (const value of values) assert.deepEqual(Array.from(value), allPages ? [1, 2] : [2]);
        for (const onSend of sends) {
          assert.deepEqual(onSend.mock.calls.map(call => call.arguments[0]), ['initial', 'page']);
        }
        assert.equal(fetch.mock.callCount(), 2);
      });
  }

  test(`${environment}: callers on different automatic pages cannot share the wrong page`,
    async t => {
      let releaseCallback, releasePage;
      const callback = new Promise(resolve => {releaseCallback = resolve;});
      const page = new Promise(resolve => {releasePage = resolve;});
      const fetch = t.mock.fn(async url => url.searchParams.has('page') ? page :
        json([1], 200, {link: '<https://api.github.com/pages?page=2>; rel="next"'}));
      const hubkit = createHubkit(environment, fetch);
      const first = hubkit.request('/pages', {allPages: true});
      const second = hubkit.request('/pages', {
        allPages: true, onSend: cause => cause === 'initial' ? callback : undefined
      });
      await new Promise(setImmediate);
      assert.equal(fetch.mock.callCount(), 2);
      releaseCallback();
      await new Promise(setImmediate);
      assert.equal(fetch.mock.callCount(), 3);
      releasePage(json([2]));
      for (const value of await Promise.all([first, second])) {
        assert.deepEqual(Array.from(value), [1, 2]);
      }
    });

  test(`${environment}: shared conditional requests retain the pinned 304 response`, async t => {
    let sends = 0;
    const fetch = t.mock.fn(async (url, config) => {
      if (++sends === 1) return json({ok: true}, 200, {etag: 'one', 'cache-control': 'max-age=0'});
      assert.equal(config.headers['If-None-Match'], 'one');
      return new globalThis.Response(null, {status: 304, headers: {'cache-control': 'max-age=60'}});
    });
    const hubkit = createHubkit(environment, fetch);
    await hubkit.request('/conditional');
    const values = await Promise.all([
      hubkit.request('/conditional'), hubkit.request('/conditional')
    ]);
    for (const value of values) assert.equal(value.ok, true);
    assert.equal((await hubkit.request('/conditional')).ok, true);
    assert.equal(fetch.mock.callCount(), 2);
  });

  for (const invalidate of ['fresh', 'clear']) {
    test(`${environment}: ${invalidate} isolates and protects a newer fetch`, async t => {
      const releases = [];
      const fetch = t.mock.fn(() => new Promise(resolve => releases.push(resolve)));
      const hubkit = createHubkit(environment, fetch);
      const old = hubkit.request('/replace');
      await new Promise(setImmediate);
      if (invalidate === 'clear') hubkit.defaultOptions.cache.clear();
      const newer = hubkit.request('/replace', {fresh: invalidate === 'fresh'});
      await new Promise(setImmediate);
      assert.equal(fetch.mock.callCount(), 2);
      releases[1](json({value: 'new'}, 200, {'cache-control': 'max-age=60'}));
      await newer;
      releases[0](json({value: 'old'}, 200, {'cache-control': 'max-age=60'}));
      assert.equal((await old).value, 'old');
      assert.equal((await hubkit.request('/replace')).value, 'new');
    });
  }
}
