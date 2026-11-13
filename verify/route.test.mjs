/**
 * Offline harness for dsh-opencode-go-usage/lib/index.js.
 *
 * Drives the real host half with a fake `fetch`, a fake Cordis context and a
 * fake `http.ServerResponse`, so the parts that decide what the widget shows —
 * key resolution, error mapping, caching, method and trust-fence handling — are
 * proven without touching the network or the running GUI.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { apply, normalizeUsage, readUsage } from '../lib/index.js'

const PAYLOAD = {
  usage: {
    rolling: { status: 'ok', percent: 4, resetsAt: '2026-10-28T21:26:02.000Z' },
    weekly: { status: 'ok', percent: 1, resetsAt: '2026-11-02T00:00:00.000Z' },
    monthly: { status: 'ok', percent: 0, resetsAt: '2026-11-28T15:58:16.000Z' },
  },
}

/** One `fetch`-compatible stub answering with `body` and `status`. */
function stubFetch({ status = 200, body = PAYLOAD } = {}) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, init })
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    }
  }
  return { impl, calls }
}

/** A fake `http.ServerResponse` collecting what the handler wrote. */
function fakeResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value
    },
    end(chunk) {
      if (chunk !== undefined) this.body = String(chunk)
    },
  }
}

/**
 * A fake Cordis context with the services the route reads.
 *
 * `keys` maps a credentials ref to a value; the route asks by name, so a test
 * can hold one slot, the other, or both. Passing `key` instead answers that
 * value for every ref asked for.
 */
function fakeContext({ key = 'oc_test_key', keys, rejection, fetchImpl } = {}) {
  const routes = []
  const ctx = {
    connection: {
      requestRejection: () => rejection,
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
    get(name) {
      if (name === 'credentials') {
        const asked = []
        return {
          resolve: async (ref) => {
            asked.push(ref)
            if (keys !== undefined) {
              const value = keys[ref]
              return typeof value === 'string' ? { value } : undefined
            }
            return key === null ? undefined : { value: key }
          },
          asked,
        }
      }
      return undefined
    },
    effect(fn) {
      return fn()
    },
  }
  return { ctx, routes, fetchImpl }
}

/** Run one request through the registered route. */
async function request(ctx, routes, { method = 'GET', url = '/opencode-go/usage' } = {}) {
  const res = fakeResponse()
  await routes[0].handler({ method, url }, res)
  return { res, body: res.body === '' ? null : JSON.parse(res.body) }
}

test('normalizeUsage keeps the three known windows and drops junk', () => {
  const { windows } = normalizeUsage(PAYLOAD)
  assert.deepEqual(Object.keys(windows), ['rolling', 'weekly', 'monthly'])
  assert.equal(windows.rolling.percent, 4)
  assert.equal(windows.weekly.resetsAt, '2026-11-02T00:00:00.000Z')
  assert.equal(normalizeUsage({ usage: { rolling: { percent: 140 } } }).windows.rolling.percent, 100)
  assert.equal(normalizeUsage({ usage: { rolling: { percent: '1' } } }).windows.rolling.percent, null)
  assert.deepEqual(normalizeUsage(null).windows, {})
})

test('readUsage maps auth, upstream and payload failures', async () => {
  const auth = await readUsage({ key: 'k', fetchImpl: stubFetch({ status: 401 }).impl })
  assert.equal(auth.ok, false)
  assert.equal(auth.code, 'auth')

  const broken = await readUsage({ key: 'k', fetchImpl: stubFetch({ status: 502 }).impl })
  assert.equal(broken.code, 'upstream')

  const junk = await readUsage({ key: 'k', fetchImpl: stubFetch({ body: { usage: {} } }).impl })
  assert.equal(junk.code, 'payload')

  const offline = await readUsage({
    key: 'k',
    fetchImpl: async () => {
      throw Object.assign(new Error('boom'), { name: 'TimeoutError' })
    },
  })
  assert.equal(offline.code, 'timeout')
})

test('the route answers a reading, caches it, and honours force=1', async () => {
  const { impl, calls } = stubFetch()
  const original = globalThis.fetch
  globalThis.fetch = impl
  try {
    const { ctx, routes } = fakeContext()
    apply(ctx)
    assert.equal(routes.length, 1)
    assert.equal(routes[0].kind, 'exact')
    assert.equal(routes[0].path, '/opencode-go/usage')

    const first = await request(ctx, routes)
    assert.equal(first.res.statusCode, 200)
    assert.equal(first.body.ok, true)
    assert.equal(first.body.windows.rolling.percent, 4)
    assert.ok(first.body.fetchedAt)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].init.headers.authorization, 'Bearer oc_test_key')

    const second = await request(ctx, routes)
    assert.equal(second.body.cached, true)
    assert.equal(calls.length, 1)

    await request(ctx, routes, { url: '/opencode-go/usage?force=1' })
    assert.equal(calls.length, 2)
  } finally {
    globalThis.fetch = original
  }
})

test('a missing key is a reading, not an error', async () => {
  const { ctx, routes } = fakeContext({ key: null })
  apply(ctx)
  const { res, body } = await request(ctx, routes)
  assert.equal(res.statusCode, 200)
  assert.equal(body.ok, false)
  assert.equal(body.code, 'no-key')
})

test('the current credential name answers the reading', async () => {
  const { impl } = stubFetch()
  const original = globalThis.fetch
  globalThis.fetch = impl
  try {
    // The provider rename: dsh-opencode-go 0.4.0 stores the account key as
    // OPENCODE_API_KEY, while the readout was written against the old name.
    const { ctx, routes } = fakeContext({ keys: { OPENCODE_API_KEY: 'oc_new' } })
    apply(ctx)
    const { body } = await request(ctx, routes)
    assert.equal(body.ok, true)
    assert.equal(body.ref, 'OPENCODE_API_KEY')
    assert.equal(body.windows.weekly.percent, 1)
  } finally {
    globalThis.fetch = original
  }
})

test('the older credential name still resolves, and is named in the reading', async () => {
  const { impl } = stubFetch()
  const original = globalThis.fetch
  globalThis.fetch = impl
  try {
    const { ctx, routes } = fakeContext({ keys: { OPENCODE_GO_API_KEY: 'oc_old' } })
    apply(ctx)
    const { body } = await request(ctx, routes)
    assert.equal(body.ok, true)
    assert.equal(body.ref, 'OPENCODE_GO_API_KEY')
  } finally {
    globalThis.fetch = original
  }
})

test('an explicit ref reorders the candidates and never dead-ends', async () => {
  const { impl, calls } = stubFetch()
  const original = globalThis.fetch
  globalThis.fetch = impl
  try {
    // A named slot that holds a key is used first.
    const { ctx, routes } = fakeContext({
      keys: { OPENCODE_API_KEY: 'oc_default', DSH_OPENCODE_GO_ACCOUNT_B: 'oc_second' },
    })
    apply(ctx)
    const named = await request(ctx, routes, { url: '/opencode-go/usage?ref=DSH_OPENCODE_GO_ACCOUNT_B' })
    assert.equal(named.body.ref, 'DSH_OPENCODE_GO_ACCOUNT_B')
    assert.equal(calls.at(-1).init.headers.authorization, 'Bearer oc_second')

    // A named slot that holds nothing falls back instead of blanking the row.
    const empty = await request(ctx, routes, { url: '/opencode-go/usage?ref=DSH_OPENCODE_GO_ACCOUNT_MISSING&force=1' })
    assert.equal(empty.body.ok, true)
    assert.equal(empty.body.ref, 'OPENCODE_API_KEY')

    // A ref outside the allowlist is ignored: the route cannot be used to
    // resolve arbitrary credentials entries.
    const refused = await request(ctx, routes, { url: '/opencode-go/usage?ref=DEEPSEEK_API_KEY&force=1' })
    assert.equal(refused.body.ref, 'OPENCODE_API_KEY')
  } finally {
    globalThis.fetch = original
  }
})

test('the cache is keyed by the ref set, so a named slot is never served another slot\'s reading', async () => {
  const { impl, calls } = stubFetch()
  const original = globalThis.fetch
  globalThis.fetch = impl
  try {
    const { ctx, routes } = fakeContext({
      keys: { OPENCODE_API_KEY: 'oc_default', DSH_OPENCODE_GO_ACCOUNT_B: 'oc_second' },
    })
    apply(ctx)
    const first = await request(ctx, routes)
    assert.equal(first.body.cached, undefined)
    const second = await request(ctx, routes)
    assert.equal(second.body.cached, true)
    assert.equal(calls.length, 1)

    const other = await request(ctx, routes, { url: '/opencode-go/usage?ref=DSH_OPENCODE_GO_ACCOUNT_B' })
    assert.equal(other.body.cached, undefined)
    assert.equal(other.body.ref, 'DSH_OPENCODE_GO_ACCOUNT_B')
    assert.equal(calls.length, 2)
  } finally {
    globalThis.fetch = original
  }
})

test('a keyless install names the refs that were tried', async () => {
  const { ctx, routes } = fakeContext({ key: null })
  apply(ctx)
  const { body } = await request(ctx, routes)
  assert.equal(body.code, 'no-key')
  assert.deepEqual(body.refs, ['OPENCODE_API_KEY', 'OPENCODE_GO_API_KEY'])
  assert.match(body.message, /OPENCODE_API_KEY/)
  assert.match(body.message, /OPENCODE_GO_API_KEY/)
})

test('the trust fence and method guard answer before any upstream read', async () => {
  const { impl, calls } = stubFetch()
  const original = globalThis.fetch
  globalThis.fetch = impl
  try {
    const blocked = fakeContext({ rejection: 401 })
    apply(blocked.ctx)
    const denied = await request(blocked.ctx, blocked.routes)
    assert.equal(denied.res.statusCode, 401)
    assert.equal(calls.length, 0)

    const open = fakeContext()
    apply(open.ctx)
    const wrongMethod = await request(open.ctx, open.routes, { method: 'POST' })
    assert.equal(wrongMethod.res.statusCode, 405)
    assert.equal(wrongMethod.res.headers.allow, 'GET, HEAD')
    assert.equal(calls.length, 0)
  } finally {
    globalThis.fetch = original
  }
})
