/**
 * dsh-opencode-go-usage — host half.
 *
 * Serves the OpenCode Go quota readout to this profile's own Web GUI.
 *
 * Why a host half at all: `GET https://opencode.ai/zen/go/v1/usage` answers the
 * provider's three usage windows (rolling / weekly / monthly) as
 * `{usage:{<window>:{status,percent,resetsAt}}}`, but it needs the account API
 * key. The key lives in the credentials store (`OPENCODE_API_KEY`, or the older
 * `OPENCODE_GO_API_KEY` name; see `KEY_REFS`), never in the browser, so the
 * readout fetches upstream here and the client half asks this process instead:
 *
 *   GET /opencode-go/usage          cached reading
 *   GET /opencode-go/usage?force=1  bypass the cache
 *   GET /opencode-go/usage?ref=NAME prefer one credentials slot (allowlisted)
 *
 * The route sits behind the same connection trust fence as the shipped Web
 * routes (`connection.requestRejection`), so only the owner's authenticated
 * browser can read it. Responses are always JSON with `ok` first: an absent
 * key, an expired key, an upstream failure and a network timeout are ordinary
 * readings for a widget, not HTTP errors the client has to unmarshal.
 */
import { randomUUID } from 'node:crypto'

/** Cordis function-plugin name. */
export const name = 'dsh-opencode-go-usage'

/** The route carrier and its trust fence; credentials are read through `ctx.get`. */
export const inject = ['webServer', 'connection']

/** Browser-facing route (exact path, no trailing slash). */
const ROUTE = '/opencode-go/usage'

/**
 * The key's own route, for the settings page: read the status, store a value,
 * remove it.
 *
 *   GET    /opencode-go/key          which refs are configured (never values)
 *   POST   /opencode-go/key          { key, ref? } → store it
 *   DELETE /opencode-go/key?ref=     remove the stored value
 *
 * It sits behind the same `connection.requestRejection` fence as every other
 * Web route, which is what makes a write acceptable at all: only the owner's
 * authenticated page reaches it. Secrets never travel the other way — the
 * status answer carries `describe()`'s view, which has no value in it.
 */
const KEY_ROUTE = '/opencode-go/key'

/** A key longer than this is a paste accident, not a credential. */
const MAX_KEY_BYTES = 4096

/** The gateway's own quota endpoint for the Go plan. */
const UPSTREAM = 'https://opencode.ai/zen/go/v1/usage'

/**
 * Credentials references the gateway key may be stored under, in try order.
 *
 * The name moved with the provider plugin: `dsh-opencode-go` 0.4.0 and the
 * pi-ai `opencode-go` route both resolve `OPENCODE_API_KEY`, while earlier
 * installs stored the same account key as `OPENCODE_GO_API_KEY`. Trying both
 * keeps the readout working across that rename instead of reporting "no key"
 * against a credentials file that does hold a usable one.
 */
const KEY_REFS = ['OPENCODE_API_KEY', 'OPENCODE_GO_API_KEY']

/**
 * A ref the caller may name explicitly on the route (`?ref=`), so a
 * multi-account install can point the readout at one of its own slots. The
 * pattern is an allowlist: the route must never be able to resolve an arbitrary
 * credentials key just by being asked.
 */
const KEY_REF_PATTERN = /^(?:OPENCODE(?:_GO)?_API_KEY|DSH_OPENCODE_GO_ACCOUNT_[A-Za-z0-9_]+)$/

/** Windows the gateway reports, in the display order the client uses. */
const WINDOWS = ['rolling', 'weekly', 'monthly']

/** A cached reading answers this long before the next request goes upstream. */
const CACHE_MS = 20_000

/** Upstream budget: the widget re-polls, so a hung request is worthless past this. */
const TIMEOUT_MS = 8_000

/** JSON response, never cached by the browser. */
function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

/** Clamp a reported percentage into 0..100, or null when the field is unusable. */
function percentOf(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.max(0, Math.min(100, value))
}

/** Keep an ISO timestamp only when it parses, so the client never formats garbage. */
function timestampOf(value) {
  if (typeof value !== 'string') return null
  const at = Date.parse(value)
  return Number.isNaN(at) ? null : new Date(at).toISOString()
}

/**
 * Narrow one gateway payload to the shape the client renders.
 *
 * Unknown windows are dropped rather than forwarded: the client has a label
 * table, and a window it cannot name would render as a blank row. A payload
 * with no recognised window is not a reading at all.
 * @param payload - decoded upstream body.
 * @returns `{ windows }` (possibly empty) plus the raw window names found.
 */
export function normalizeUsage(payload) {
  const usage = payload !== null && typeof payload === 'object' ? payload.usage : undefined
  const source = usage !== null && typeof usage === 'object' ? usage : null
  const windows = {}
  if (source === null) return { windows, found: [] }
  for (const window of WINDOWS) {
    const entry = source[window]
    if (entry === null || typeof entry !== 'object') continue
    windows[window] = {
      status: typeof entry.status === 'string' ? entry.status : 'unknown',
      percent: percentOf(entry.percent),
      resetsAt: timestampOf(entry.resetsAt),
    }
  }
  return { windows, found: Object.keys(source) }
}

/**
 * Read the quota once from the gateway.
 *
 * Split out from `apply` so the offline harness can drive it with a stub
 * `fetchImpl`: the interesting part is error mapping, not the network.
 * @param options.key - gateway API key.
 * @param options.fetchImpl - `fetch`-compatible function.
 * @param options.timeoutMs - upstream budget.
 * @returns a response body carrying `ok` first.
 */
export async function readUsage({ key, fetchImpl = fetch, timeoutMs = TIMEOUT_MS }) {
  let response
  try {
    response = await fetchImpl(UPSTREAM, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${key}`,
        accept: 'application/json',
        // The gateway expects its own client session header on inference
        // traffic; the usage endpoint answers without it today, and sending a
        // fresh one keeps this request indistinguishable from a client poll.
        'x-opencode-session': randomUUID(),
        'user-agent': 'dsh-opencode-go-usage/0.1.0',
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    const timeout = error !== null && typeof error === 'object' && error.name === 'TimeoutError'
    return {
      ok: false,
      code: timeout ? 'timeout' : 'network',
      message: timeout ? '读取上游限额超时' : `无法连接 opencode.ai：${error?.message ?? error}`,
    }
  }

  if (response.status === 401 || response.status === 403) {
    return { ok: false, code: 'auth', message: 'OpenCode Go 的 API Key 无效或已失效' }
  }
  if (!response.ok) {
    return {
      ok: false,
      code: 'upstream',
      message: `上游返回 HTTP ${response.status}`,
      status: response.status,
    }
  }

  let payload
  try {
    payload = await response.json()
  } catch {
    return { ok: false, code: 'payload', message: '上游返回的不是 JSON' }
  }

  const { windows } = normalizeUsage(payload)
  if (Object.keys(windows).length === 0) {
    return { ok: false, code: 'payload', message: '上游返回里没有可识别的限额窗口' }
  }
  return { ok: true, windows }
}

/**
 * Register the readout route.
 * @param ctx - plugin context carrying `webServer`, `connection`, and the
 * optional `credentials` / `launchEnvironment` services the key is read from.
 * @param config - optional `{ cacheMs, timeoutMs }` overrides.
 */
export function apply(ctx, config = {}) {
  const cacheMs = Number.isFinite(config?.cacheMs) ? Math.max(0, config.cacheMs) : CACHE_MS
  const timeoutMs = Number.isFinite(config?.timeoutMs) ? Math.max(500, config.timeoutMs) : TIMEOUT_MS

  let cached = null
  /** In-flight reads, one per key: two slots polling at once must not share a promise. */
  const inflight = new Map()

  /** Resolve the key: each candidate ref in the credentials store, then the launch environment. */
  const readKey = async (refs) => {
    for (const ref of refs) {
      try {
        const credentials = ctx.get('credentials')
        const hit = credentials === undefined ? undefined : await credentials.resolve(ref)
        if (typeof hit?.value === 'string' && hit.value !== '') return { value: hit.value, ref }
      } catch {}
      try {
        const env = ctx.get('launchEnvironment')
        const entry = env === undefined ? undefined : env.get(ref)
        if (typeof entry?.value === 'string' && entry.value !== '') return { value: entry.value, ref }
      } catch {}
    }
    return null
  }

  /** One shared upstream read per key: concurrent polls of the same slot join its promise. */
  const reading = async (key) => {
    const joined = inflight.get(key)
    if (joined !== undefined) return joined
    const pending = readUsage({ key, timeoutMs }).finally(() => {
      inflight.delete(key)
    })
    inflight.set(key, pending)
    return pending
  }

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: ROUTE,
        handler: async (req, res) => {
          const rejection = ctx.connection.requestRejection(req)
          if (rejection !== undefined) {
            res.statusCode = rejection
            res.end()
            return
          }
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            res.statusCode = 405
            res.setHeader('allow', 'GET, HEAD')
            res.end()
            return
          }

          const params = new URL(String(req.url), 'http://localhost').searchParams
          const force = params.get('force') === '1'
          // An explicit `ref` only reorders the candidates: a slot the caller
          // named but that holds nothing must still fall back, or one stale
          // multi-account setting would blank the widget for good.
          const asked = params.get('ref')
          const refs =
            typeof asked === 'string' && KEY_REF_PATTERN.test(asked)
              ? [asked, ...KEY_REFS.filter((ref) => ref !== asked)]
              : KEY_REFS
          const slot = refs.join('|')
          if (!force && cached !== null && cached.slot === slot && Date.now() - cached.at < cacheMs) {
            sendJson(res, 200, { ...cached.body, cached: true })
            return
          }

          const key = await readKey(refs)
          if (key === null) {
            const body = {
              ok: false,
              code: 'no-key',
              message: `未找到 OpenCode Go 的 API Key（已尝试 ${refs.join(' / ')}）`,
              refs,
            }
            cached = { at: Date.now(), slot, body }
            sendJson(res, 200, body)
            return
          }

          const body = await reading(key.value)
          // Name the ref that answered: with two possible credential names,
          // "which account is this reading" is otherwise unanswerable.
          const named = { ...body, ref: key.ref }
          // Only a real reading is cached: a transient failure must not pin the
          // widget to an error for the whole TTL.
          cached = named.ok ? { at: Date.now(), slot, body: named } : null
          sendJson(res, 200, { ...named, fetchedAt: new Date().toISOString() })
        },
      }),
    `opencode-go-usage: GET ${ROUTE}`,
  )

  /** Describe every candidate ref, so the page can say what is configured where. */
  const keyStatus = async (refs) => {
    const entries = []
    for (const ref of refs) {
      let info = null
      try {
        const credentials = ctx.get('credentials')
        info = credentials === undefined ? null : await credentials.describe(ref)
      } catch {}
      if (info === null) {
        entries.push({ ref, known: false, configured: false, source: null, masked: null, writable: false })
        continue
      }
      entries.push({
        ref,
        known: true,
        configured: info.configured === true,
        // `describe` never carries a value; `masked` is the provider's own
        // preview, present only when it chooses to disclose one.
        source: typeof info.source === 'string' ? info.source : null,
        masked: typeof info.masked === 'string' ? info.masked : null,
        writable: info.writable === true,
      })
    }
    return {
      ok: true,
      refs,
      entries,
      configured: entries.some((entry) => entry.configured),
    }
  }

  /**
   * Store or remove the key.
   *
   * A write is the only thing this plugin ever does to the credentials store,
   * and it invalidates the cached reading: leaving the old numbers on screen
   * after the account changed would report someone else's quota.
   */
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: KEY_ROUTE,
        handler: async (req, res) => {
          const rejection = ctx.connection.requestRejection(req)
          if (rejection !== undefined) {
            res.statusCode = rejection
            res.end()
            return
          }

          const params = new URL(String(req.url), 'http://localhost').searchParams
          const asked = params.get('ref')
          const ref = typeof asked === 'string' && KEY_REF_PATTERN.test(asked) ? asked : KEY_REFS[0]
          const refs = [ref, ...KEY_REFS.filter((known) => known !== ref)]

          const credentials = (() => {
            try {
              return ctx.get('credentials')
            } catch {
              return undefined
            }
          })()
          if (credentials === undefined) {
            sendJson(res, 200, {
              ok: false,
              code: 'no-store',
              message: '这个 profile 没有凭据存储，无法保存 Key',
            })
            return
          }

          if (req.method === 'GET' || req.method === 'HEAD') {
            sendJson(res, 200, { ...(await keyStatus(refs)), ref })
            return
          }

          if (req.method === 'DELETE') {
            let error = null
            try {
              await credentials.unset(ref)
            } catch (failure) {
              error = failure
            }
            if (error !== null) {
              sendJson(res, 200, { ok: false, code: 'refused', message: `凭据库拒绝删除：${error?.message ?? error}` })
              return
            }
            cached = null
            sendJson(res, 200, { ...(await keyStatus(refs)), ref, cleared: true })
            return
          }

          if (req.method !== 'POST') {
            res.statusCode = 405
            res.setHeader('allow', 'GET, HEAD, POST, DELETE')
            res.end()
            return
          }

          let payload
          try {
            payload = await readJsonBody(req, MAX_KEY_BYTES)
          } catch (failure) {
            sendJson(res, 200, { ok: false, code: 'body', message: String(failure?.message ?? failure) })
            return
          }
          const value = typeof payload?.key === 'string' ? payload.key.trim() : ''
          if (value === '') {
            sendJson(res, 200, { ok: false, code: 'empty', message: 'Key 不能为空' })
            return
          }
          if (/\s/.test(value)) {
            sendJson(res, 200, { ok: false, code: 'shape', message: 'Key 里不应有空格或换行，检查是否粘贴多了内容' })
            return
          }

          let error = null
          try {
            await credentials.set(ref, value)
          } catch (failure) {
            error = failure
          }
          if (error !== null) {
            // The store refuses empty values and unwritable references; both
            // arrive here and both must reach the page as text, not as a 500.
            sendJson(res, 200, { ok: false, code: 'refused', message: `凭据库拒绝写入：${error?.message ?? error}` })
            return
          }
          cached = null
          sendJson(res, 200, { ...(await keyStatus(refs)), ref, saved: true })
        },
      }),
    `opencode-go-usage: ${KEY_ROUTE}`,
  )
}

/**
 * Read one bounded JSON body.
 *
 * The write above is reachable only from an authenticated same-origin page, so
 * this is not the outer fence — it is the local one: a request that declares
 * more than `limit` bytes, or streams past it, is refused before the whole body
 * is in memory.
 * @param req - incoming request.
 * @param limit - byte ceiling.
 * @returns the decoded body.
 */
function readJsonBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers?.['content-length'])
    if (Number.isFinite(declared) && declared > limit) {
      reject(new Error(`请求体超过 ${limit} 字节`))
      return
    }
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error(`请求体超过 ${limit} 字节`))
        req.destroy?.()
        return
      }
      chunks.push(chunk)
    })
    req.on('error', (error) => reject(error))
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(text))
      } catch {
        reject(new Error('请求体不是 JSON'))
      }
    })
  })
}
