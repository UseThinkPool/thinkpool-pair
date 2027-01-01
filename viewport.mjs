// Bridge-owned visual QA for thinkpool Code lanes.
//
// Agent sandboxes should not need permission to bind localhost or launch a GUI
// process. The bridge already owns a contained static preview server
// (preview-runner.mjs), so this module adds the missing half: an exact-viewport,
// dependency-free Chrome DevTools Protocol capture worker plus per-lane tools.
//
// Security boundary:
//   - preview roots must resolve inside the lane's own cwd (symlinks included)
//   - the browser only opens the loopback URL created by startPreview()
//   - no caller-supplied commands, executables, ports, hosts, or arbitrary URLs

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { acquireBrowserJob } from './browser-job.mjs'
import { previews, startPreview } from './preview-runner.mjs'
import { designSourceIssue } from './design-edit.mjs'
import {
  DESIGN_SOURCE_MAP_FROZEN_SUFFIX,
  DESIGN_SOURCE_MAP_RELATIVE,
  MAX_DESIGN_SOURCE_MAP_BYTES,
} from './design-source-contract.mjs'

export const DEFAULT_VIEWPORTS = Object.freeze({
  desktop: Object.freeze({ width: 1440, height: 900 }),
  mobile: Object.freeze({ width: 390, height: 844, mobile: true, hasTouch: true }),
})

const MAX_CAPTURE_HEIGHT = 20000
const MAX_SETTLE_MS = 5000
const AUTH_READY_TIMEOUT_MS = 15000
const AUTH_FRESH_MARGIN_SEC = 30
const PREVIEW_LOCAL_EXPIRY_EXTENSION_SEC = 3600
const CDP_TIMEOUT_MS = 12000
const MAX_PORTABLE_SNAPSHOT_BYTES = 1_900_000
export const BROWSER_IDLE_TIMEOUT_MS = 60_000

const isInside = (parent, child) => {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

export async function resolveContainedRoot(workspaceRoot, requested = 'dist') {
  if (!workspaceRoot) throw new Error('A lane workspace is required.')
  if (path.isAbsolute(requested)) throw new Error('Preview root must be relative to the lane workspace.')
  const workspace = await fsp.realpath(path.resolve(workspaceRoot))
  const candidate = path.resolve(workspace, requested || 'dist')
  let resolved
  try { resolved = await fsp.realpath(candidate) }
  catch { throw new Error(`Preview root does not exist: ${requested || 'dist'}. Build the app first, or choose a directory containing index.html.`) }
  if (!isInside(workspace, resolved)) throw new Error('Preview root escapes the lane workspace.')
  const stat = await fsp.stat(resolved)
  if (!stat.isDirectory()) throw new Error('Preview root must be a directory.')
  if (!fs.existsSync(path.join(resolved, 'index.html'))) throw new Error(`No index.html found in preview root: ${requested || 'dist'}.`)
  return resolved
}

export async function resolvePreviewSourceMap(previewRoot) {
  if (!previewRoot) return null
  let root, sourceMap
  try {
    root = await fsp.realpath(previewRoot)
    sourceMap = await fsp.realpath(path.join(root, DESIGN_SOURCE_MAP_RELATIVE))
    const stat = await fsp.stat(sourceMap)
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_DESIGN_SOURCE_MAP_BYTES) return null
  } catch { return null }
  return isInside(root, sourceMap) ? sourceMap : null
}

export function normalizeRoute(value = '/') {
  const route = String(value || '/').trim()
  if (!route.startsWith('/') || route.startsWith('//')) throw new Error('Preview path must start with one "/" and cannot be a URL.')
  const parsed = new URL(route, 'http://127.0.0.1')
  if (parsed.origin !== 'http://127.0.0.1') throw new Error('Preview path cannot change the preview origin.')
  return `${parsed.pathname}${parsed.search}${parsed.hash}`
}

export function safeSlug(value = 'viewport') {
  return String(value || 'viewport')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 56) || 'viewport'
}

export function isSignedOutRoomPreview(route, snapshot) {
  const parsed = new URL(normalizeRoute(route), 'http://127.0.0.1')
  if (!parsed.searchParams.get('r')) return false
  return /\bid\s*=\s*["']invitation-room-title["']/i.test(String(snapshot || ''))
}

export function previewArtifactIssue(route, capture) {
  const parsed = new URL(normalizeRoute(route), 'http://127.0.0.1')
  const routeIdentity = (url) => {
    if (typeof url !== 'string' || !url.trim()) return null
    try {
      const value = new URL(url, 'http://127.0.0.1')
      const pathname = value.pathname === '/' ? '/' : value.pathname.replace(/\/+$/, '')
      return `${pathname}${value.search}`
    } catch { return null }
  }
  const expectedRoute = routeIdentity(parsed.href)
  const protectedRoute = parsed.pathname === '/code' || parsed.pathname.startsWith('/code/') || parsed.searchParams.has('r')
  for (const state of [capture?.beforeState, capture?.afterState]) {
    if (!state) return 'The captured page did not report settled rendered state.'
    const actualRoute = routeIdentity(state.url)
    if (actualRoute && actualRoute !== expectedRoute) return `Preview navigated from ${expectedRoute} to ${actualRoute}.`
    if (state.signedOutInvite) return 'Preview resolved to the signed-out room invitation instead of the authenticated Code room.'
    if (state.visibleBoot) return 'Preview was still showing the application loading shell.'
    if (state.visibleLoading) return 'Preview was still showing an application loading state.'
    if (protectedRoute && state.prerenderGeo) return 'Preview resolved to the public marketing shell instead of the authenticated Code surface.'
    if (!state.hasBody || (state.textLength < 2 && state.meaningfulVisualCount < 1)) return 'Preview rendered an empty page.'
  }
  return null
}

export function routeNeedsPreviewAuth(route) {
  const parsed = new URL(normalizeRoute(route), 'http://127.0.0.1')
  return !!parsed.searchParams.get('r') || ['/settings', '/contacts', '/code/link'].includes(parsed.pathname)
}

function decodeJwtPayload(token) {
  try {
    const payload = String(token || '').split('.')[1]
    return payload ? JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) : null
  } catch { return null }
}

// Build the minimum Supabase local-storage session needed for a short-lived,
// read-only visual capture. Never expose the bridge refresh token to Chrome.
export function previewAuthBootstrap({ accessToken, supabaseUrl, nowSec = Math.floor(Date.now() / 1000), minTtlSec = 0 } = {}) {
  const claims = decodeJwtPayload(accessToken)
  let endpoint
  try { endpoint = new URL(supabaseUrl) } catch { return null }
  if (!accessToken || endpoint.protocol !== 'https:' || !claims?.sub || !claims?.exp || claims.exp - nowSec <= minTtlSec) return null
  const projectRef = endpoint.hostname.split('.')[0]
  if (!projectRef) return null
  return {
    storageKey: `sb-${projectRef}-auth-token`,
    allowedReadOrigins: [endpoint.origin],
    allowedSocketOrigins: [`wss://${endpoint.host}`],
    session: {
      access_token: accessToken,
      refresh_token: '',
      // auth-js refreshes 90s early. Extend only its browser-local marker; the
      // signed JWT keeps its real expiry and is still server-validated per read.
      expires_in: Math.max(1, claims.exp - nowSec) + PREVIEW_LOCAL_EXPIRY_EXTENSION_SEC,
      expires_at: claims.exp + PREVIEW_LOCAL_EXPIRY_EXTENSION_SEC,
      token_type: 'bearer',
      user: {
        id: claims.sub,
        aud: claims.aud || 'authenticated',
        role: claims.role || 'authenticated',
        email: claims.email || null,
        phone: claims.phone || '',
        app_metadata: claims.app_metadata || {},
        user_metadata: claims.user_metadata || {},
        identities: [],
        created_at: claims.created_at || new Date(nowSec * 1000).toISOString(),
        updated_at: new Date(nowSec * 1000).toISOString(),
      },
    },
  }
}

export function findBrowserExecutable({ env = process.env, platform = process.platform, exists = fs.existsSync } = {}) {
  const candidates = [
    env.TP_BROWSER_PATH,
    platform === 'darwin' && '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    platform === 'darwin' && '/Applications/Chromium.app/Contents/MacOS/Chromium',
    platform === 'win32' && env.PROGRAMFILES && path.join(env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    platform === 'win32' && env['PROGRAMFILES(X86)'] && path.join(env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
    platform === 'linux' && '/usr/bin/google-chrome',
    platform === 'linux' && '/usr/bin/google-chrome-stable',
    platform === 'linux' && '/usr/bin/chromium',
    platform === 'linux' && '/usr/bin/chromium-browser',
  ].filter(Boolean)
  return candidates.find((candidate) => {
    try { return exists(candidate) } catch { return false }
  }) || null
}

class CdpPipe {
  constructor(child, timeoutMs = CDP_TIMEOUT_MS) {
    this.child = child
    this.timeoutMs = timeoutMs
    this.nextId = 1
    this.buffer = Buffer.alloc(0)
    this.pending = new Map()
    this.waiters = new Set()
    this.subscribers = new Set()
    child.stdio[4].on('data', (chunk) => this.onData(chunk))
    child.once('exit', (code, signal) => this.failAll(new Error(`Chrome exited (${signal || code || 'unknown'}).`)))
    child.once('error', (error) => this.failAll(error))
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk])
    for (;;) {
      const end = this.buffer.indexOf(0)
      if (end < 0) break
      const raw = this.buffer.subarray(0, end).toString('utf8')
      this.buffer = this.buffer.subarray(end + 1)
      if (!raw) continue
      let message
      try { message = JSON.parse(raw) } catch { continue }
      if (message.id) {
        const pending = this.pending.get(message.id)
        if (!pending) continue
        clearTimeout(pending.timer)
        this.pending.delete(message.id)
        if (message.error) pending.reject(new Error(message.error.message || 'Chrome DevTools error'))
        else pending.resolve(message.result || {})
        continue
      }
      for (const waiter of [...this.waiters]) {
        if (waiter.method !== message.method) continue
        if (waiter.sessionId && waiter.sessionId !== message.sessionId) continue
        if (waiter.predicate && !waiter.predicate(message.params || {})) continue
        clearTimeout(waiter.timer)
        this.waiters.delete(waiter)
        waiter.resolve(message.params || {})
      }
      for (const subscriber of [...this.subscribers]) {
        if (subscriber.method !== message.method) continue
        if (subscriber.sessionId && subscriber.sessionId !== message.sessionId) continue
        try { subscriber.handler(message.params || {}) } catch { /* subscriber owns recovery */ }
      }
    }
  }

  failAll(error) {
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error) }
    this.pending.clear()
    for (const waiter of this.waiters) { clearTimeout(waiter.timer); waiter.reject(error) }
    this.waiters.clear()
    this.subscribers.clear()
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Chrome timed out running ${method}.`))
      }, this.timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      const message = { id, method, params, ...(sessionId ? { sessionId } : {}) }
      this.child.stdio[3].write(`${JSON.stringify(message)}\0`)
    })
  }

  waitFor(method, sessionId, predicate) {
    return new Promise((resolve, reject) => {
      const waiter = { method, sessionId, predicate, resolve, reject, timer: null }
      waiter.timer = setTimeout(() => {
        this.waiters.delete(waiter)
        reject(new Error(`Chrome timed out waiting for ${method}.`))
      }, this.timeoutMs)
      this.waiters.add(waiter)
    })
  }

  subscribe(method, sessionId, handler) {
    const subscriber = { method, sessionId, handler }
    this.subscribers.add(subscriber)
    return () => this.subscribers.delete(subscriber)
  }

  cancelWaiters(sessionId) {
    for (const waiter of [...this.waiters]) {
      if (waiter.sessionId !== sessionId) continue
      clearTimeout(waiter.timer)
      this.waiters.delete(waiter)
      waiter.reject(new Error('Preview page closed.'))
    }
  }
}

export class CdpBrowser {
  constructor({ executable, spawnImpl = spawn, timeoutMs = CDP_TIMEOUT_MS, idleTimeoutMs = BROWSER_IDLE_TIMEOUT_MS, acquireJob = acquireBrowserJob } = {}) {
    this.executable = executable || null
    this.spawnImpl = spawnImpl
    this.timeoutMs = timeoutMs
    this.child = null
    this.pipe = null
    this.profileDir = null
    this.starting = null
    this.closing = null
    this.idleTimer = null
    this.idleTimeoutMs = idleTimeoutMs
    this.acquireJob = acquireJob
    this.jobs = 0
    this.version = null
    this.stderr = ''
  }

  async ensureStarted() {
    if (this.closing) await this.closing
    if (this.starting) return this.starting
    if (this.child && (this.child.exitCode != null || this.child.signalCode != null)) await this.close()
    if (this.child && this.pipe) return
    this.starting = this.start().finally(() => { this.starting = null })
    return this.starting
  }

  async start() {
    const executable = this.executable || findBrowserExecutable()
    if (!executable) throw new Error('No supported Chrome/Chromium executable found. Install Google Chrome or set TP_BROWSER_PATH on the bridge host.')
    this.profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'thinkpool-viewport-'))
    const args = [
      '--headless=new', '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check',
      '--disable-background-networking', '--disable-component-update', '--disable-sync',
      '--disable-extensions', '--disable-default-apps',
      '--metrics-recording-only', '--mute-audio', '--hide-scrollbars',
      `--user-data-dir=${this.profileDir}`, 'about:blank',
    ]
    const child = this.spawnImpl(executable, args, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] })
    this.child = child
    child.stderr?.on('data', (chunk) => { this.stderr = (this.stderr + chunk.toString('utf8')).slice(-4000) })
    this.pipe = new CdpPipe(child, this.timeoutMs)
    try { this.version = await this.pipe.send('Browser.getVersion') }
    catch (error) {
      await this.close()
      const detail = this.stderr.trim().split('\n').slice(-2).join(' ')
      throw new Error(`Could not start Chrome for viewport capture: ${detail || error.message}`)
    }
  }

  async withPage({ url, viewport, waitMs = 300, auth = null }, fn) {
    this.jobs++
    clearTimeout(this.idleTimer)
    this.idleTimer = null
    let releaseJob = null
    let pipe = null
    let browserContextId = null
    let sessionId = null
    let unsubscribeRequests = null
    let unsubscribeResponses = null
    let unsubscribeExceptions = null
    const authResponses = []
    const localResponses = []
    const runtimeExceptions = []
    try {
      releaseJob = await this.acquireJob()
      await this.ensureStarted()
      pipe = this.pipe
      const context = await pipe.send('Target.createBrowserContext', { disposeOnDetach: true })
      browserContextId = context.browserContextId
      if (!browserContextId) throw new Error('Chrome did not create an isolated preview context.')
      const { targetId } = await pipe.send('Target.createTarget', { url: 'about:blank', browserContextId })
      const attached = await pipe.send('Target.attachToTarget', { targetId, flatten: true })
      sessionId = attached.sessionId
      await pipe.send('Page.enable', {}, sessionId)
      await pipe.send('Runtime.enable', {}, sessionId)
      await pipe.send('Network.enable', {}, sessionId).catch(() => {})
      if (auth?.storageKey && auth?.session) {
        const source = `(() => { try { localStorage.setItem(${JSON.stringify(auth.storageKey)}, ${JSON.stringify(JSON.stringify(auth.session))}); window.__TP_READ_ONLY_PREVIEW__ = true; } catch {} })()`
        await pipe.send('Page.addScriptToEvaluateOnNewDocument', { source }, sessionId)
      }
      // The page is untrusted build output. Keep its network authority narrower
      // than the lane sandbox: same preview origin plus read-only requests to
      // the exact Supabase origin provided by the bridge auth context.
      const allowedOrigin = new URL(url).origin
      const allowedReadOrigins = new Set(auth?.allowedReadOrigins || [])
      const allowedSocketOrigins = new Set(auth?.allowedSocketOrigins || [])
      unsubscribeResponses = pipe.subscribe('Network.responseReceived', sessionId, (params) => {
        try {
          const responseUrl = new URL(params.response?.url || '')
          if (allowedReadOrigins.has(responseUrl.origin) && authResponses.length < 20) authResponses.push(`${params.response?.status || 0}:${responseUrl.pathname}`)
          if (responseUrl.origin === allowedOrigin && localResponses.length < 20) localResponses.push(`${params.response?.status || 0}:${responseUrl.pathname}`)
        } catch { /* diagnostics only */ }
      })
      unsubscribeExceptions = pipe.subscribe('Runtime.exceptionThrown', sessionId, (params) => {
        if (runtimeExceptions.length >= 5) return
        const detail = params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || 'runtime error'
        runtimeExceptions.push(String(detail).split('\n')[0].slice(0, 180))
      })
      unsubscribeRequests = pipe.subscribe('Fetch.requestPaused', sessionId, (params) => {
        let allowed = false
        try {
          const requestUrl = new URL(params.request?.url || '')
          const requestMethod = String(params.request?.method || 'GET').toUpperCase()
          allowed = requestUrl.origin === allowedOrigin ||
            (allowedReadOrigins.has(requestUrl.origin) && ['GET', 'HEAD', 'OPTIONS'].includes(requestMethod)) ||
            (allowedSocketOrigins.has(requestUrl.origin) && requestMethod === 'GET')
        } catch { allowed = false }
        const method = allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest'
        const request = allowed
          ? { requestId: params.requestId }
          : { requestId: params.requestId, errorReason: 'BlockedByClient' }
        void pipe.send(method, request, sessionId).catch(() => {})
      })
      await pipe.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sessionId)
      await pipe.send('Network.setBypassServiceWorker', { bypass: true }, sessionId).catch(() => {})
      await pipe.send('Emulation.setDeviceMetricsOverride', {
        width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: viewport.mobile === true,
        screenWidth: viewport.width, screenHeight: viewport.height,
      }, sessionId)
      await pipe.send('Emulation.setTouchEmulationEnabled', {
        enabled: viewport.hasTouch === true, maxTouchPoints: viewport.hasTouch ? 5 : 1,
      }, sessionId)
      if (viewport.mobile) {
        const chrome = this.version?.product?.match(/(?:Chrome|Chromium)\/([\d.]+)/)?.[1]
        if (!chrome) throw new Error('Chrome did not report its version for mobile emulation.')
        await pipe.send('Emulation.setUserAgentOverride', {
          userAgent: `Mozilla/5.0 (Linux; Android 13; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chrome} Mobile Safari/537.36`,
          platform: 'Android',
          userAgentMetadata: { platform: 'Android', platformVersion: '13.0.0', architecture: '', model: '', mobile: true },
        }, sessionId)
      }
      const loaded = pipe.waitFor('Page.loadEventFired', sessionId)
      // Navigation may fail before we await the load event. Its rejection must
      // remain handled while the job's finally block cancels that waiter.
      void loaded.catch(() => {})
      const nav = await pipe.send('Page.navigate', { url }, sessionId)
      if (nav.errorText) throw new Error(`Preview navigation failed: ${nav.errorText}`)
      await loaded
      await pipe.send('Runtime.evaluate', {
        expression: 'document.fonts && document.fonts.ready', awaitPromise: true, returnByValue: true,
      }, sessionId).catch(() => {})
      if (auth) {
        const deadline = Date.now() + AUTH_READY_TIMEOUT_MS
        let ready = false
        let readySince = 0
        while (Date.now() < deadline) {
          const state = await pipe.send('Runtime.evaluate', {
            expression: `(() => {
              if (document.querySelector('#invitation-room-title')) return true;
              if (document.querySelector('#boot, .boot-loader')) return false;
              const room = document.querySelector('[data-tp-preview-room-status]');
              if (room?.dataset.tpPreviewRoomStatus === 'pending') return false;
              const loading = [...document.querySelectorAll('span')].some((node) => /^(loading session|restoring terminals…|connecting(?:…|\.\.\.))$/i.test((node.textContent || '').trim()));
              return !loading && (document.body?.innerText || '').trim().length > 1;
            })()`,
            returnByValue: true,
          }, sessionId)
          if (state.result?.value === true) {
            if (!readySince) readySince = Date.now()
            if (Date.now() - readySince >= 800) { ready = true; break }
          } else readySince = 0
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
        if (!ready) {
          const diagnostic = await pipe.send('Runtime.evaluate', {
            expression: `(async () => {
              let locks = { held: [], pending: [] };
              try { locks = await navigator.locks.query(); } catch {}
              return {
                sessionPresent: !!localStorage.getItem(${JSON.stringify(auth.storageKey || '')}),
                inlineBoot: !!document.querySelector('#boot, .boot-loader'),
                loadingSession: [...document.querySelectorAll('span')].some((node) => (node.textContent || '').trim() === 'Loading session'),
                connecting: [...document.querySelectorAll('span')].some((node) => (node.textContent || '').trim().toLowerCase() === 'connecting…'),
                invitation: !!document.querySelector('#invitation-room-title'),
                roomStatus: document.querySelector('[data-tp-preview-room-status]')?.dataset.tpPreviewRoomStatus || null,
                heldLocks: locks.held?.length || 0,
                pendingLocks: locks.pending?.length || 0,
              };
            })()`,
            awaitPromise: true,
            returnByValue: true,
          }, sessionId).catch(() => ({ result: { value: {} } }))
          const d = diagnostic.result?.value || {}
          throw new Error(`Authenticated preview did not leave its loading state within 15 seconds (session=${d.sessionPresent ? 'present' : 'missing'}, inlineBoot=${d.inlineBoot ? 'yes' : 'no'}, loadingSession=${d.loadingSession ? 'yes' : 'no'}, connecting=${d.connecting ? 'yes' : 'no'}, roomStatus=${d.roomStatus || 'none'}, authLocks=${d.heldLocks || 0}/${d.pendingLocks || 0}, invitation=${d.invitation ? 'yes' : 'no'}, reads=${authResponses.join(',') || 'none'}, local=${localResponses.join(',') || 'none'}, runtime=${runtimeExceptions.join(' | ') || 'none'}); no screenshot was created.`)
        }
      }
      const settle = auth
        ? Math.min(300, Math.max(0, Number(waitMs) || 0))
        : Math.min(MAX_SETTLE_MS, Math.max(0, Number(waitMs) || 0))
      if (settle) await new Promise((resolve) => setTimeout(resolve, settle))
      return await fn({ pipe, sessionId })
    } finally {
      unsubscribeRequests?.()
      unsubscribeResponses?.()
      unsubscribeExceptions?.()
      if (sessionId) pipe.cancelWaiters(sessionId)
      try {
        if (browserContextId) {
          try { await pipe.send('Target.disposeBrowserContext', { browserContextId }) }
          catch { await this.close() } // Never release capacity with a leaked preview page.
        }
      } finally {
        try { await releaseJob?.() }
        finally {
          this.jobs--
          this.scheduleIdleClose()
        }
      }
    }
  }

  scheduleIdleClose() {
    clearTimeout(this.idleTimer)
    this.idleTimer = null
    if (this.jobs || !this.child) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (!this.jobs) void this.close().catch(() => {})
    }, this.idleTimeoutMs)
    this.idleTimer.unref?.()
  }

  async renderedState(pipe, sessionId) {
    const expression = `(() => {
      const visible = (node) => {
        if (!node) return false;
        const style = getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || 1) > 0 && rect.width > 0 && rect.height > 0;
      };
      const boot = document.querySelector('#boot');
      const meaningful = [...document.querySelectorAll('main,article,section,img,video,canvas,svg,[role="dialog"],[role="main"],[role="img"]')]
        .filter((node) => !node.closest('#boot') && visible(node));
      return {
        title: document.title || '', url: location.href,
        hasBody: !!document.body,
        textLength: (document.body?.innerText || '').trim().length,
        meaningfulVisualCount: meaningful.length,
        visibleBoot: visible(boot),
        visibleLoading: [...document.querySelectorAll('span')].some((node) => {
          const text = (node.textContent || '').trim();
          return visible(node) && /^(loading session|restoring terminals…|connecting(?:…|\.\.\.))$/i.test(text);
        }),
        signedOutInvite: !!document.querySelector('#invitation-room-title'),
        prerenderGeo: !!document.querySelector('[data-prerender="geo"]'),
      };
    })()`
    const result = await pipe.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId)
    if (result.exceptionDetails) throw new Error('Could not inspect the rendered preview state.')
    return result.result?.value || null
  }

  async freezeCurrentPage(pipe, sessionId) {
    // Freeze the rendered DOM, not the build entry document. A Vite/React entry
    // depends on root-relative chunks and often boots to an empty shell in a
    // sandboxed srcDoc; the settled DOM plus same-origin CSS/assets is portable.
    const expression = `(async () => {
      const clone = document.documentElement.cloneNode(true);
      clone.querySelectorAll('script,link[rel="modulepreload"],link[rel="preload"]').forEach((node) => node.remove());
      clone.querySelectorAll('*').forEach((node) => {
        for (const attr of [...node.attributes]) if (/^on/i.test(attr.name)) node.removeAttribute(attr.name);
        if (node instanceof HTMLInputElement) node.removeAttribute('value');
        if (node instanceof HTMLTextAreaElement) node.textContent = '';
      });
      const css = [];
      for (const sheet of [...document.styleSheets]) {
        try { css.push([...sheet.cssRules].map((rule) => rule.cssText).join('\\n')); } catch {}
      }
      clone.querySelectorAll('style,link[rel="stylesheet"]').forEach((node) => node.remove());
      const head = clone.querySelector('head') || clone.insertBefore(document.createElement('head'), clone.firstChild);
      const style = document.createElement('style');
      style.setAttribute('data-thinkpool-snapshot', '');
      style.textContent = css.join('\\n');
      head.appendChild(style);

      const assetUrls = new Set();
      const remember = (raw) => {
        if (!raw || /^(data:|blob:|#)/i.test(raw)) return;
        try {
          const absolute = new URL(raw, location.href);
          if (absolute.origin === location.origin) assetUrls.add(absolute.href);
        } catch {}
      };
      clone.querySelectorAll('[src],[poster]').forEach((node) => {
        remember(node.getAttribute('src'));
        remember(node.getAttribute('poster'));
      });
      for (const match of style.textContent.matchAll(/url\\(\\s*(['"]?)([^'"\\)]+)\\1\\s*\\)/gi)) remember(match[2]);

      const replacements = new Map();
      let inlinedBytes = 0;
      for (const absolute of assetUrls) {
        try {
          const response = await fetch(absolute);
          const buffer = await response.arrayBuffer();
          if (!response.ok || buffer.byteLength > 512000 || inlinedBytes + buffer.byteLength > 1000000) continue;
          const bytes = new Uint8Array(buffer);
          let binary = '';
          for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
          replacements.set(absolute, 'data:' + (response.headers.get('content-type') || 'application/octet-stream') + ';base64,' + btoa(binary));
          inlinedBytes += buffer.byteLength;
        } catch {}
      }
      const replaceAsset = (raw) => {
        try { return replacements.get(new URL(raw, location.href).href) || raw; } catch { return raw; }
      };
      clone.querySelectorAll('[src],[poster]').forEach((node) => {
        for (const name of ['src', 'poster']) if (node.hasAttribute(name)) node.setAttribute(name, replaceAsset(node.getAttribute(name)));
        node.removeAttribute('srcset');
      });
      style.textContent = style.textContent.replace(/url\\(\\s*(['"]?)([^'"\\)]+)\\1\\s*\\)/gi, (_all, quote, raw) => 'url("' + replaceAsset(raw) + '")');
      return '<!doctype html>\\n' + clone.outerHTML;
    })()`
    const result = await pipe.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId)
    if (result.exceptionDetails || typeof result.result?.value !== 'string') {
      const detail = result.exceptionDetails?.exception?.description || result.exceptionDetails?.text || result.result?.description
      throw new Error(`Could not freeze the rendered preview for Design${detail ? `: ${detail}` : '.'}`)
    }
    const html = result.result.value
    if (!html.trim() || Buffer.byteLength(html) > MAX_PORTABLE_SNAPSHOT_BYTES) throw new Error('The rendered preview is too large to make editable.')
    return html
  }

  async capture({ url, viewport, fullPage = true, waitMs = 300, includeSnapshot = false, auth = null }) {
    return this.withPage({ url, viewport, waitMs, auth }, async ({ pipe, sessionId }) => {
      const beforeState = await this.renderedState(pipe, sessionId)
      const metrics = await pipe.send('Page.getLayoutMetrics', {}, sessionId)
      const contentHeight = Math.ceil(metrics.cssContentSize?.height || viewport.height)
      const height = fullPage ? Math.min(MAX_CAPTURE_HEIGHT, Math.max(viewport.height, contentHeight)) : viewport.height
      const result = await pipe.send('Page.captureScreenshot', {
        format: 'png', fromSurface: true, captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: viewport.width, height, scale: 1 },
      }, sessionId)
      const afterState = await this.renderedState(pipe, sessionId)
      const snapshot = includeSnapshot ? await this.freezeCurrentPage(pipe, sessionId) : null
      return { png: Buffer.from(result.data, 'base64'), width: viewport.width, height, contentHeight, capped: contentHeight > MAX_CAPTURE_HEIGHT, beforeState, afterState, snapshot }
    })
  }

  async snapshot({ url, viewport = DEFAULT_VIEWPORTS.desktop, waitMs = 300, auth = null }) {
    return this.withPage({ url, viewport, waitMs, auth }, ({ pipe, sessionId }) => this.freezeCurrentPage(pipe, sessionId))
  }

  async inspect({ url, viewport = DEFAULT_VIEWPORTS.mobile, selector, waitMs = 300, auth = null }) {
    return this.withPage({ url, viewport, waitMs, auth }, async ({ pipe, sessionId }) => {
      const expression = `(() => {
        const selector = ${JSON.stringify(selector || null)};
        const el = selector ? document.querySelector(selector) : null;
        const r = el && el.getBoundingClientRect();
        return {
          title: document.title, url: location.href,
          viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio, touchPoints: navigator.maxTouchPoints, coarsePointer: matchMedia('(pointer: coarse)').matches, userAgent: navigator.userAgent },
          document: { width: Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth || 0), height: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0) },
          selector: selector ? { query: selector, found: !!el, tag: el?.tagName || null, text: el?.innerText?.slice(0, 2000) || '', rect: r ? { x:r.x, y:r.y, width:r.width, height:r.height } : null } : null,
          text: document.body?.innerText?.slice(0, 12000) || ''
        };
      })()`
      const result = await pipe.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId)
      if (result.exceptionDetails) throw new Error('DOM inspection failed in the preview page.')
      return result.result?.value || {}
    })
  }

  async close() {
    clearTimeout(this.idleTimer)
    this.idleTimer = null
    if (this.closing) return this.closing
    const child = this.child
    const pipe = this.pipe
    const profileDir = this.profileDir
    this.child = null
    this.pipe = null
    this.profileDir = null
    this.closing = (async () => {
      if (pipe && child?.exitCode == null && child?.signalCode == null) await pipe.send('Browser.close').catch(() => {})
      if (child && child.exitCode == null) { try { child.kill('SIGTERM') } catch { /* already gone */ } }
      if (profileDir) await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => {})
    })().finally(() => { this.closing = null })
    return this.closing
  }
}

export const sharedViewportBrowser = new CdpBrowser()

export class ViewportManager {
  constructor({ workspaceRoot, ownerId, roomCode, outbox, browser = sharedViewportBrowser, startPreviewImpl = startPreview, designContext = null, authContext = null } = {}) {
    this.workspaceRoot = path.resolve(workspaceRoot || process.cwd())
    this.ownerId = ownerId || randomUUID()
    this.roomCode = typeof roomCode === 'string' && roomCode.trim() ? roomCode.trim() : null
    this.outbox = outbox || path.join(os.tmpdir(), 'thinkpool-viewport-captures', this.ownerId)
    this.browser = browser
    this.startPreviewImpl = startPreviewImpl
    this.designContext = typeof designContext === 'function' ? designContext : () => null
    this.authContext = typeof authContext === 'function' ? authContext : () => null
    this.previewId = `viewport:${this.ownerId}`
    this.preview = null
    this.root = null
  }

  setWorkspaceRoot(workspaceRoot) {
    if (!workspaceRoot) throw new Error('A lane workspace is required.')
    this.workspaceRoot = path.resolve(workspaceRoot)
    return this.workspaceRoot
  }

  async start({ root = 'dist' } = {}) {
    const resolved = await resolveContainedRoot(this.workspaceRoot, root)
    await this.stop()
    const preview = await this.startPreviewImpl({ dir: resolved, host: '127.0.0.1', port: 0, id: this.previewId })
    const parsed = new URL(preview.url)
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
      await preview.stop?.()
      throw new Error('Preview server did not bind to loopback.')
    }
    this.preview = preview
    this.root = resolved
    return { url: preview.url, root: resolved }
  }

  requirePreview() {
    if (!this.preview?.url) throw new Error('No preview is running. Call preview_start after building the app.')
    return this.preview
  }

  defaultRoute() {
    return this.roomCode ? `/?r=${encodeURIComponent(this.roomCode)}` : '/'
  }

  resolveRoute(route) {
    return normalizeRoute(route ?? this.defaultRoute())
  }

  pageUrl(route) {
    const preview = this.requirePreview()
    return new URL(normalizeRoute(route), preview.url).href
  }

  async previewAuth(route) {
    if (!routeNeedsPreviewAuth(route)) return null
    let context = this.authContext() || {}
    if (!context.accessToken) return null
    const deadline = Date.now() + AUTH_READY_TIMEOUT_MS
    for (;;) {
      const auth = previewAuthBootstrap({ ...context, minTtlSec: AUTH_FRESH_MARGIN_SEC })
      if (auth) return auth
      if (Date.now() >= deadline) throw new Error('The bridge account token did not refresh in time for an authenticated preview; no screenshot was created.')
      await new Promise((resolve) => setTimeout(resolve, 250))
      context = this.authContext() || {}
    }
  }

  async capture({ route, viewports = 'both', title = 'Viewport capture', fullPage = true, waitMs = 300, card = false } = {}) {
    const normalizedRoute = this.resolveRoute(route)
    const url = this.pageUrl(normalizedRoute)
    const names = viewports === 'both' ? ['desktop', 'mobile'] : [viewports]
    if (names.some((name) => !DEFAULT_VIEWPORTS[name])) throw new Error('viewports must be "both", "desktop", or "mobile".')
    const slug = `${safeSlug(title)}-${Date.now().toString(36)}`
    const workspace = await fsp.realpath(this.workspaceRoot)
    const previewRoot = path.relative(workspace, this.root) || '.'
    const captureKey = JSON.stringify([previewRoot, normalizedRoute])
    const active = this.designContext() || null
    const correlation = active?.captureKey === captureKey
      ? { designRequestId: active.requestId, parentRevision: active.parentRevision }
      : {}
    // A correlated Design revision is already an explicit room deliverable;
    // ordinary verification still needs the caller to opt in with card=true.
    const cardRequested = card === true || !!correlation.designRequestId
    const captures = {}
    for (const name of names) {
      captures[name] = await this.browser.capture({
        url, viewport: DEFAULT_VIEWPORTS[name], fullPage, waitMs,
        includeSnapshot: cardRequested && name === (names.includes('desktop') ? 'desktop' : names[0]),
        auth: await this.previewAuth(normalizedRoute),
      })
    }
    // The screenshot and readiness state must come from the SAME page. The old
    // preflight loaded one page and then opened fresh pages for each PNG;
    // production proved the preflight could see marketing content while the
    // screenshot caught only the boot spinner.
    const cardReady = cardRequested && !!(captures.desktop && captures.mobile)
    if (cardReady || routeNeedsPreviewAuth(normalizedRoute)) {
      for (const [name, capture] of Object.entries(captures)) {
        const issue = previewArtifactIssue(normalizedRoute, capture)
        if (issue) throw new Error(`${name} preview rejected: ${issue} No screenshot or mockup card was created.`)
      }
    }
    const snapshot = captures.desktop?.snapshot || captures.mobile?.snapshot || null
    if (cardReady && (typeof snapshot !== 'string' || !snapshot.trim())) {
      throw new Error('The deliverable could not freeze its rendered source. No mockup card was created.')
    }
    await fsp.mkdir(this.outbox, { recursive: true })
    for (const [name, capture] of Object.entries(captures)) {
      capture.file = path.join(this.outbox, `${slug}--${name}.png`)
      await fsp.writeFile(capture.file, capture.png)
    }
    const snapshotPath = cardReady ? path.join(this.outbox, `${slug}--source.html`) : null
    if (snapshotPath) await fsp.writeFile(snapshotPath, snapshot)
    let manifestPath = null
    let editIssue = null
    if (cardReady) {
      // Freeze the source map beside the snapshot. The card is delivered after the
      // final response and reopened much later, when this build may be gone.
      const builtSourceMap = await resolvePreviewSourceMap(this.root)
      const sourceMap = builtSourceMap ? path.join(this.outbox, `${slug}${DESIGN_SOURCE_MAP_FROZEN_SUFFIX}`) : null
      if (sourceMap) await fsp.copyFile(builtSourceMap, sourceMap)
      const manifest = {
        slug, title: String(title || 'Viewport capture').slice(0, 120),
        desktop: captures.desktop.file, mobile: captures.mobile.file, ts: Date.now(),
        sourceKind: 'preview', deliveryIntent: 'card', readinessValidated: true,
        snapshot: snapshotPath, previewRoot, route: normalizedRoute, captureKey,
        ...(sourceMap ? { sourceMap } : {}),
        ...correlation,
      }
      editIssue = designSourceIssue(manifest, workspace, { box: this.outbox })
      manifestPath = path.join(this.outbox, `${slug}.json`)
      const tmp = `${manifestPath}.tmp`
      await fsp.writeFile(tmp, JSON.stringify(manifest))
      await fsp.rename(tmp, manifestPath)
    }
    return { url, route: normalizedRoute, slug, manifestPath, captures, snapshotPath, cardReady, editIssue }
  }

  async inspect({ route, viewport = 'mobile', selector, waitMs = 300 } = {}) {
    if (!DEFAULT_VIEWPORTS[viewport]) throw new Error('viewport must be "desktop" or "mobile".')
    const normalizedRoute = this.resolveRoute(route)
    return this.browser.inspect({
      url: this.pageUrl(normalizedRoute), viewport: DEFAULT_VIEWPORTS[viewport], selector, waitMs,
      auth: await this.previewAuth(normalizedRoute),
    })
  }

  async stop() {
    const preview = this.preview || previews.get(this.previewId)
    this.preview = null
    this.root = null
    if (preview?.stop) await preview.stop()
  }
}

const textResult = (text) => ({ content: [{ type: 'text', text }] })
const errorResult = (error) => textResult(`Viewport error: ${error?.message || error}`)

export function createViewportTools({ tool, z, manager }) {
  return [
    tool(
      'preview_start',
      'Start a bridge-owned, read-only localhost preview for built files inside this lane workspace. Run the project build first. The default root is dist; pass another relative directory only when its index.html is the intended preview.',
      { root: z.string().max(240).optional().describe('relative directory inside this lane workspace; default: dist') },
      async (args) => {
        try {
          const started = await manager.start({ root: args?.root || 'dist' })
          return textResult(`Preview ready from ${path.relative(manager.workspaceRoot, started.root) || '.'}. Use preview_capture to see desktop/mobile, or preview_inspect for DOM text and geometry.`)
        } catch (error) { return errorResult(error) }
      },
    ),
    tool(
      'preview_capture',
      'Capture this lane preview in a fresh isolated browser at exact desktop (1440×900) and mobile (390×844) CSS viewports. Omit path to preview the current authenticated room; pass / explicitly for the public landing page. Defaults to both and full-page. Captures are inline verification evidence by default. Room and protected routes automatically use the bridge account as a read-only authenticated visual harness; external REST writes, presence, and room broadcasts are blocked, apart from non-mutating roster/transcript snapshot requests. Set card=true only for a user-requested mockup or visual deliverable that should remain editable in the transcript; complete desktop+mobile settled content is then required and the card arrives after the final response.',
      {
        path: z.string().max(500).optional().describe('route within the preview; omit for the current authenticated room, or pass / for the public landing page; never a full URL'),
        viewports: z.enum(['both', 'desktop', 'mobile']).optional(),
        title: z.string().max(120).optional(),
        fullPage: z.boolean().optional(),
        card: z.boolean().optional().describe('default false; true only for an intentional user-facing mockup/Design deliverable'),
        waitMs: z.number().int().min(0).max(MAX_SETTLE_MS).optional().describe('settle time after load, max 5000ms'),
      },
      async (args) => {
        try {
          const result = await manager.capture({
            route: args?.path, viewports: args?.viewports || 'both', title: args?.title || 'Viewport capture',
            fullPage: args?.fullPage !== false, waitMs: args?.waitMs ?? 300, card: args?.card === true,
          })
          const delivery = result.cardReady
            ? result.editIssue
              ? `The room card is queued after your final response, but it will be VIEW ONLY, without Edit in Design: ${result.editIssue}. Fix that and capture again before you finish.`
              : 'The complete room preview card is queued after your final response.'
            : 'This is verification evidence only; no room card was created.'
          const content = [{ type: 'text', text: `Captured ${Object.keys(result.captures).join(' + ')} for ${result.route}. ${delivery}` }]
          for (const [name, capture] of Object.entries(result.captures)) {
            content.push({ type: 'text', text: `${name}: ${capture.width}×${capture.height}${capture.capped ? ' (height capped)' : ''}` })
            content.push({ type: 'image', data: capture.png.toString('base64'), mimeType: 'image/png' })
          }
          return { content }
        } catch (error) { return errorResult(error) }
      },
    ),
    tool(
      'preview_inspect',
      'Inspect rendered DOM state in this lane preview at an exact desktop or mobile viewport. Omit path for the current authenticated room; pass / explicitly for the public landing page. Returns page text, document dimensions, and optional selector text/geometry without changing the page.',
      {
        path: z.string().max(500).optional().describe('route within the preview; omit for the current authenticated room, or pass / for the public landing page; never a full URL'),
        viewport: z.enum(['desktop', 'mobile']).optional(),
        selector: z.string().max(500).optional(),
        waitMs: z.number().int().min(0).max(MAX_SETTLE_MS).optional(),
      },
      async (args) => {
        try {
          const result = await manager.inspect({ route: args?.path, viewport: args?.viewport || 'mobile', selector: args?.selector, waitMs: args?.waitMs ?? 300 })
          return textResult(JSON.stringify(result, null, 2))
        } catch (error) { return errorResult(error) }
      },
    ),
    tool(
      'preview_stop',
      'Stop this lane\'s bridge-owned preview server and release its port.',
      {},
      async () => {
        try { await manager.stop(); return textResult('Preview stopped.') }
        catch (error) { return errorResult(error) }
      },
    ),
  ]
}
