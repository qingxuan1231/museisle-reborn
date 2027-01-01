import { session } from 'electron'
import { createHash } from 'node:crypto'
import type {
  LocaleCode,
  TranslationConfigUpdateInput,
  TranslationConfigView,
  TranslationProvider,
  TranslationSettings,
  TranslationTestResult
} from '@shared/types'
import { getAccountPartition, type ElectronIsolatedRuntime } from '../isolation/viewManager'
import type { AppStore } from '../store/appStore'
import type { SecretStore } from '../store/secretStore'

const CUSTOM_API_KEY_SECRET = 'translation.customApiKey'
const DRAIN_INTERVAL_MS = 1500
const FAILURE_BACKOFF_MS = 15_000
const MAX_ITEMS_PER_TICK = 40
const MAX_BATCH_CHARS = 1600
const MAX_BATCH_ITEMS = 12
const CACHE_LIMIT = 4000

type FetchLike = (input: string, init?: {
  method?: string
  headers?: Record<string, string>
  body?: string
  signal?: AbortSignal
}) => Promise<{ ok: boolean; status: number; text(): Promise<string>; json(): Promise<unknown> }>

const CUSTOM_TARGET: Record<LocaleCode, string> = {
  'zh-CN': 'zh-CN',
  'zh-TW': 'zh-TW',
  'en-US': 'en',
  'ja-JP': 'ja'
}

const GOOGLE_TARGET: Record<LocaleCode, string> = {
  'zh-CN': 'zh-CN',
  'zh-TW': 'zh-TW',
  'en-US': 'en',
  'ja-JP': 'ja'
}

const BING_TARGET: Record<LocaleCode, string> = {
  'zh-CN': 'zh-Hans',
  'zh-TW': 'zh-Hant',
  'en-US': 'en',
  'ja-JP': 'ja'
}

function buildCollectScript(target: LocaleCode): string {
  return `(function () {
  var target = ${JSON.stringify(target)};
  var key = '__MUSE_ISLE_TRANSLATE_V1__';
  var st = window[key];
  function restoreState(state) {
    if (!state || !state.nodes) return;
    try {
      state.nodes.forEach(function (e) {
        try {
          if (e && e.node && e.node.isConnected && e.applied != null && e.node.nodeValue === e.applied) {
            e.node.nodeValue = e.original;
          }
        } catch (_) {}
      });
    } catch (_) {}
  }
  if (st && st.target !== target) {
    restoreState(st);
    st = null;
  }
  if (!st) {
    st = window[key] = { target: target, seq: 0, nodes: new Map(), nodeMap: new WeakMap() };
  }
  st.nodes.forEach(function (e, id) {
    if (!e || !e.node || !e.node.isConnected) st.nodes.delete(id);
  });
  function skipParent(el) {
    if (!el || el.nodeType !== 1) return true;
    if (/^(SCRIPT|STYLE|NOSCRIPT|TEXTAREA|INPUT|SELECT|OPTION|CODE|PRE|SVG|CANVAS|VIDEO|AUDIO|IFRAME)$/.test(el.tagName)) return true;
    if (el.isContentEditable) return true;
    if (el.getAttribute && (el.getAttribute('translate') === 'no' || el.getAttribute('contenteditable') === '' || el.getAttribute('contenteditable') === 'true')) return true;
    try {
      if (el.closest && el.closest('[contenteditable=""],[contenteditable="true"],[translate="no"],code,pre,script,style,noscript,textarea,input,select,option')) return true;
    } catch (_) {}
    return false;
  }
  function hasLetters(s) {
    return /[A-Za-z\\u00C0-\\u024F\\u0400-\\u04FF\\u3040-\\u30ff\\u3400-\\u9fff\\uac00-\\ud7af]/.test(s);
  }
  function looksLikeTarget(s) {
    if (target === 'en-US') return /^[A-Za-z0-9\\s.,!?;:'"()\\[\\]{}<>\\-_/+@#$%^&*=|~\\u00C0-\\u024F]+$/.test(s) && /[A-Za-z]/.test(s);
    if (target === 'ja-JP') return /[\\u3040-\\u30ff]/.test(s) && !/[A-Za-z]{4,}/.test(s);
    if (target === 'zh-CN') return /[\\u3400-\\u9fff]/.test(s) && !/[\\u3040-\\u30ff\\uac00-\\ud7af]/.test(s) && !/[A-Za-z]{4,}/.test(s);
    if (target === 'zh-TW') return false;
    return false;
  }
  function isTranslatable(text) {
    if (!text || text.length < 2 || text.length > 3500) return false;
    if (!hasLetters(text)) return false;
    if (/^(https?:\\/\\/|www\\.|#|@)/i.test(text)) return false;
    if (/^[\\w.+-]+@[\\w.-]+$/.test(text)) return false;
    if (!/[\\p{L}]/u.test(text)) return false;
    return true;
  }
  var root = document.body || document.documentElement;
  if (!root) return { items: [] };
  var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
  var items = [];
  var tail = false;
  var node;
  while ((node = walker.nextNode())) {
    var parent = node.nodeType === 3 ? node.parentElement : node;
    if (skipParent(parent)) continue;
    try {
      if (parent.getClientRects().length === 0) continue;
    } catch (_) {}
    var raw = node.nodeValue || '';
    var trimmed = raw.trim();
    if (!isTranslatable(trimmed)) continue;
    var entry = st.nodeMap.get(node);
    if (entry) {
      if (raw === entry.applied && entry.applied != null) {
        continue;
      }
      if (raw !== entry.original) {
        // Streaming/typing changes the text repeatedly; wait until it stays stable for one poll
        // interval before translating so we do not spam the provider with partial fragments.
        if (entry.candidate === raw) {
          entry.candidateHits = (entry.candidateHits || 0) + 1;
        } else {
          entry.candidate = raw;
          entry.candidateHits = 1;
        }
        if (entry.candidateHits < 2) continue;
        entry.original = raw;
        entry.candidate = undefined;
        entry.candidateHits = 0;
        entry.applied = null;
        entry.translatedText = null;
        entry.translatedFor = null;
      } else if (entry.applied != null) {
        // Framework restored the original text after our replacement; translate again.
        entry.applied = null;
        entry.translatedText = null;
        entry.translatedFor = null;
      } else {
        if (entry.candidate === raw) {
          entry.candidateHits = (entry.candidateHits || 0) + 1;
        } else {
          entry.candidate = raw;
          entry.candidateHits = 1;
        }
        if (entry.candidateHits < 2) continue;
      }
    } else {
      entry = {
        id: ++st.seq,
        original: raw,
        applied: null,
        translatedText: null,
        translatedFor: null,
        candidate: raw,
        candidateHits: 1,
        node: node
      };
      st.nodeMap.set(node, entry);
      st.nodes.set(entry.id, entry);
      continue;
    }
    entry.node = node;
    if (looksLikeTarget(trimmed)) {
      // Mark as handled without replacing it; keeps native target-language text untouched.
      entry.applied = raw;
      entry.translatedFor = trimmed;
      continue;
    }
    if (entry.translatedFor === trimmed && entry.translatedText) {
      // Translation already fetched for this exact source; apply it without another API call.
      var lead0 = (raw.match(/^\\s*/) || [''])[0];
      var trail0 = (raw.match(/\\s*$/) || [''])[0];
      entry.applied = lead0 + entry.translatedText + trail0;
      node.nodeValue = entry.applied;
      continue;
    }
    if (items.length >= ${MAX_ITEMS_PER_TICK}) {
      tail = true;
      continue;
    }
    items.push({ id: entry.id, text: trimmed });
  }
  return { items: items, hasMore: tail };
})()`
}

function buildApplyScript(results: Array<{ id: number; text: string }>): string {
  return `(function (results) {
  var state = window.__MUSE_ISLE_TRANSLATE_V1__;
  if (!state || !state.nodes) return 0;
  var applied = 0;
  for (var i = 0; i < results.length; i++) {
    var r = results[i];
    if (!r || typeof r.text !== 'string' || !r.text.trim()) continue;
    var entry = state.nodes.get(r.id);
    if (!entry || !entry.node || !entry.node.isConnected) continue;
    var raw = entry.node.nodeValue || '';
    if (raw !== entry.original && raw !== entry.applied) continue;
    var lead = (raw.match(/^\\s*/) || [''])[0];
    var trail = (raw.match(/\\s*$/) || [''])[0];
    var translated = r.text.trim();
    entry.translatedText = translated;
    entry.translatedFor = entry.original.trim();
    entry.applied = lead + translated + trail;
    entry.node.nodeValue = entry.applied;
    applied++;
  }
  return applied;
})(${JSON.stringify(results)})`
}

function buildRestoreScript(): string {
  return `(function () {
  var key = '__MUSE_ISLE_TRANSLATE_V1__';
  var state = window[key];
  if (!state || !state.nodes) return 0;
  var restored = 0;
  state.nodes.forEach(function (e) {
    try {
      if (e && e.node && e.node.isConnected && e.applied != null && e.node.nodeValue === e.applied) {
        e.node.nodeValue = e.original;
        restored++;
      }
    } catch (_) {}
  });
  try { delete window[key]; } catch (_) { window[key] = undefined; }
  return restored;
})()`
}

function messageFromError(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

export class TranslationManager {
  private readonly enabled = new Set<string>()
  private timer: NodeJS.Timeout | undefined
  private readonly inFlight = new Set<string>()
  private readonly failureBackoffUntil = new Map<string, number>()
  private readonly cache = new Map<string, string>()
  private googleCooldownUntil = 0
  private readonly bingAuth = new Map<
    string,
    { ig: string; iid: string; key: string; token: string; expiresAt: number }
  >()
  private disposed = false

  constructor(
    private readonly deps: {
      runtime: ElectronIsolatedRuntime
      store: AppStore
      secretStore: SecretStore
    }
  ) {}

  async getConfig(): Promise<TranslationConfigView> {
    const settings = this.deps.store.getSettings().translation
    const apiKey = await this.deps.secretStore.getSecret(CUSTOM_API_KEY_SECRET)
    return {
      ...settings,
      hasCustomApiKey: Boolean(apiKey && apiKey.trim())
    }
  }

  async updateConfig(patch: TranslationConfigUpdateInput): Promise<TranslationConfigView> {
    const current = this.deps.store.getSettings().translation
    const next: TranslationSettings = {
      provider: this.normalizeProvider(patch.provider ?? current.provider),
      customApiUrl:
        patch.customApiUrl !== undefined ? patch.customApiUrl.trim() : current.customApiUrl
    }
    if (patch.clearCustomApiKey) {
      await this.deps.secretStore.deleteSecret(CUSTOM_API_KEY_SECRET)
    } else if (patch.customApiKey !== undefined && patch.customApiKey.trim()) {
      await this.deps.secretStore.setSecret(CUSTOM_API_KEY_SECRET, patch.customApiKey.trim())
    }
    await this.deps.store.updateSettings({ translation: next })
    this.cache.clear()
    this.bingAuth.clear()
    return this.getConfig()
  }

  async test(): Promise<TranslationTestResult> {
    try {
      const settings = this.deps.store.getSettings()
      const target = settings.locale
      const sample = 'Hello, this is a translation test.'
      const testAccountId =
        this.deps.store
          .listAccounts()
          .find((account) => account.health === 'active')?.id ?? ''
      const fetchImpl = this.getFetch(testAccountId)
      if (!fetchImpl) {
        return { ok: false, message: '当前环境无法发起翻译请求' }
      }
      const translated = await this.translateTexts(
        [sample],
        target,
        settings.translation,
        await this.readApiKey(),
        fetchImpl,
        testAccountId
      )
      return {
        ok: Boolean(translated[0]),
        message: translated[0] ? '翻译接口连接成功' : '翻译接口返回为空',
        sample: translated[0]
      }
    } catch (err) {
      return { ok: false, message: messageFromError(err) }
    }
  }

  setTranslation(accountId: string, enabled: boolean): boolean {
    if (this.disposed) return false
    if (enabled) {
      this.enabled.add(accountId)
      this.failureBackoffUntil.delete(accountId)
      this.ensureTimer()
      void this.drainAccount(accountId)
    } else {
      this.enabled.delete(accountId)
      this.failureBackoffUntil.delete(accountId)
      void this.restoreAccount(accountId)
      if (this.enabled.size === 0) this.stopTimer()
    }
    return this.enabled.has(accountId)
  }

  getTranslationStates(): Record<string, boolean> {
    const states: Record<string, boolean> = {}
    for (const id of this.enabled) states[id] = true
    return states
  }

  dispose(): void {
    this.disposed = true
    this.stopTimer()
    for (const id of Array.from(this.enabled)) {
      void this.restoreAccount(id)
    }
    this.enabled.clear()
    this.cache.clear()
    this.bingAuth.clear()
  }

  private normalizeProvider(value: unknown): TranslationProvider {
    return value === 'bing' || value === 'custom' ? value : 'google'
  }

  private async readApiKey(): Promise<string | undefined> {
    const raw = await this.deps.secretStore.getSecret(CUSTOM_API_KEY_SECRET)
    const trimmed = raw?.trim()
    return trimmed ? trimmed : undefined
  }

  private ensureTimer(): void {
    if (this.timer || this.disposed) return
    this.timer = setInterval(() => {
      for (const accountId of Array.from(this.enabled)) {
        void this.drainAccount(accountId)
      }
    }, DRAIN_INTERVAL_MS)
    this.timer.unref?.()
  }

  private stopTimer(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  private getFetch(accountId: string): FetchLike | undefined {
    try {
      const partition = accountId ? getAccountPartition(accountId) : 'persist:muse-translation'
      const ses = session.fromPartition(partition) as unknown as { fetch?: FetchLike }
      if (typeof ses.fetch === 'function') {
        return ses.fetch.bind(ses)
      }
    } catch {
      // Fall through to unavailable.
    }
    return undefined
  }

  private async restoreAccount(accountId: string): Promise<void> {
    const wc = this.deps.runtime.getAccountWebContents(accountId)
    if (!wc || wc.isDestroyed()) return
    try {
      await wc.executeJavaScript(buildRestoreScript())
    } catch {
      // Ignore restore failures on navigating/destroyed views.
    }
  }

  private async drainAccount(accountId: string): Promise<void> {
    if (this.disposed || !this.enabled.has(accountId)) return
    if (this.inFlight.has(accountId)) return
    if (Date.now() < (this.failureBackoffUntil.get(accountId) ?? 0)) return
    const wc = this.deps.runtime.getAccountWebContents(accountId)
    if (!wc || wc.isDestroyed()) return
    if (wc.isCrashed?.() === true) return
    this.inFlight.add(accountId)
    try {
      const settings = this.deps.store.getSettings()
      const target = settings.locale
      const collected = await wc.executeJavaScript<{ items?: Array<{ id: number; text: string }> }>(
        buildCollectScript(target)
      )
      if (this.disposed || !this.enabled.has(accountId)) return
      const items = Array.isArray(collected?.items) ? collected.items : []
      if (items.length === 0) return

      const fetchImpl = this.getFetch(accountId)
      if (!fetchImpl) throw new Error('当前环境无法发起翻译请求')
      const apiKey = await this.readApiKey()

      let index = 0
      while (index < items.length) {
        if (this.disposed || !this.enabled.has(accountId)) return
        const batch: Array<{ id: number; text: string }> = []
        let chars = 0
        while (
          index < items.length &&
          batch.length < MAX_BATCH_ITEMS &&
          (batch.length === 0 || chars + items[index]!.text.length <= MAX_BATCH_CHARS)
        ) {
          const item = items[index]!
          batch.push(item)
          chars += item.text.length
          index += 1
        }
        const translated = await this.translateWithCache(
          batch.map((item) => item.text),
          target,
          settings.translation,
          apiKey,
          fetchImpl,
          accountId
        )
        if (this.disposed || !this.enabled.has(accountId)) return
        const results = batch
          .map((item, i) => ({ id: item.id, text: translated[i] ?? '' }))
          .filter((item) => item.text.trim().length > 0)
        if (results.length > 0) {
          await wc.executeJavaScript(buildApplyScript(results))
        }
      }
      this.failureBackoffUntil.delete(accountId)
    } catch (err) {
      this.failureBackoffUntil.set(accountId, Date.now() + FAILURE_BACKOFF_MS)
      console.warn(`[translation] ${accountId}:`, messageFromError(err))
    } finally {
      this.inFlight.delete(accountId)
    }
  }

  private async translateWithCache(
    texts: string[],
    target: LocaleCode,
    settings: TranslationSettings,
    apiKey: string | undefined,
    fetchImpl: FetchLike,
    accountId: string
  ): Promise<string[]> {
    const providerKey = `${settings.provider}:${settings.provider === 'custom' ? settings.customApiUrl : ''}`
    const results: Array<string | undefined> = texts.map((text) => {
      const key = createHash('sha1').update(`${providerKey}\n${target}\n${text}`).digest('hex')
      return this.cache.get(key)
    })
    const missingTexts: string[] = []
    const missingIndexes: number[] = []
    results.forEach((value, idx) => {
      if (value === undefined) {
        missingTexts.push(texts[idx]!)
        missingIndexes.push(idx)
      }
    })
    if (missingTexts.length > 0) {
      const fresh = await this.translateTexts(
        missingTexts,
        target,
        settings,
        apiKey,
        fetchImpl,
        accountId
      )
      missingIndexes.forEach((originalIndex, i) => {
        const translated = fresh[i]
        if (!translated) return
        results[originalIndex] = translated
        const text = texts[originalIndex]!
        const key = createHash('sha1').update(`${providerKey}\n${target}\n${text}`).digest('hex')
        this.cache.set(key, translated)
        if (this.cache.size > CACHE_LIMIT) {
          const oldest = this.cache.keys().next().value
          if (oldest !== undefined) this.cache.delete(oldest)
        }
      })
    }
    return results.map((value, idx) => value ?? texts[idx]!)
  }

  private async translateTexts(
    texts: string[],
    target: LocaleCode,
    settings: TranslationSettings,
    apiKey: string | undefined,
    fetchImpl: FetchLike,
    accountId: string
  ): Promise<string[]> {
    if (texts.length === 0) return []
    if (settings.provider === 'bing') {
      try {
        return await this.translateBing(texts, target, fetchImpl, accountId)
      } catch (bingError) {
        // Bing's public web endpoint can occasionally rate-limit / change tokens; fall back to
        // Google for built-in providers so the translation toggle still works.
        if (Date.now() >= this.googleCooldownUntil) {
          try {
            return await this.translateGoogle(texts, target, fetchImpl)
          } catch {
            throw bingError
          }
        }
        throw bingError
      }
    }
    if (settings.provider === 'custom') {
      return await this.translateCustom(texts, target, settings, apiKey, fetchImpl)
    }
    if (Date.now() >= this.googleCooldownUntil) {
      try {
        return await this.translateGoogle(texts, target, fetchImpl)
      } catch (googleError) {
        // Google's free endpoint frequently returns HTTP 429 for shared proxy exit IPs; cool down
        // and fall back to the built-in Bing endpoint instead of leaving the page untranslated.
        if (/429|Too Many/i.test(messageFromError(googleError))) {
          this.googleCooldownUntil = Date.now() + 5 * 60_000
        }
        try {
          return await this.translateBing(texts, target, fetchImpl, accountId)
        } catch {
          throw googleError
        }
      }
    }
    return await this.translateBing(texts, target, fetchImpl, accountId)
  }

  private async fetchWithTimeout(
    fetchImpl: FetchLike,
    url: string,
    init: {
      method?: string
      headers?: Record<string, string>
      body?: string
    },
    timeoutMs = 20_000
  ): Promise<{ ok: boolean; status: number; text(): Promise<string>; json(): Promise<unknown> }> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref?.()
    try {
      return await fetchImpl(url, { ...init, signal: controller.signal })
    } finally {
      clearTimeout(timer)
    }
  }

  private async translateGoogle(
    texts: string[],
    target: LocaleCode,
    fetchImpl: FetchLike
  ): Promise<string[]> {
    const tl = GOOGLE_TARGET[target]
    const translateOne = async (text: string): Promise<string> => {
      const url =
        'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&dt=t&tl=' +
        encodeURIComponent(tl) +
        '&q=' +
        encodeURIComponent(text)
      const res = await this.fetchWithTimeout(fetchImpl, url, { method: 'GET' })
      if (!res.ok) throw new Error(`Google 翻译请求失败（HTTP ${res.status}）`)
      const data = (await res.json()) as unknown
      if (!Array.isArray(data) || !Array.isArray(data[0])) {
        throw new Error('Google 翻译返回格式异常')
      }
      const translated = (data[0] as unknown[])
        .map((seg) => (Array.isArray(seg) && typeof seg[0] === 'string' ? seg[0] : ''))
        .join('')
      if (!translated.trim()) throw new Error('Google 翻译返回为空')
      return translated
    }
    const results: string[] = []
    for (let i = 0; i < texts.length; i += 4) {
      const chunk = texts.slice(i, i + 4)
      const settled = await Promise.all(chunk.map((text) => translateOne(text)))
      results.push(...settled)
    }
    return results
  }

  private async getBingAuth(
    accountId: string,
    fetchImpl: FetchLike
  ): Promise<{ ig: string; iid: string; key: string; token: string }> {
    const cached = this.bingAuth.get(accountId)
    if (cached && Date.now() < cached.expiresAt) {
      return cached
    }
    const res = await this.fetchWithTimeout(
      fetchImpl,
      'https://www.bing.com/translator',
      {
        method: 'GET',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
        }
      }
    )
    if (!res.ok) throw new Error(`必应翻译鉴权失败（HTTP ${res.status}）`)
    const html = await res.text()
    const ig = /IG:"([^"]+)"/.exec(html)?.[1] ?? ''
    const iid = /data-iid="(translator\.\d+)"/.exec(html)?.[1] ?? ''
    const helper = /params_AbusePreventionHelper\s*=\s*\[(\d+),"([^"]+)",(\d+)\]/.exec(html)
    const key = helper?.[1] ?? ''
    const token = helper?.[2] ?? ''
    if (!ig || !iid || !key || !token) {
      throw new Error('必应翻译页面令牌解析失败')
    }
    const ttl = Math.max(60_000, Math.min(Number(helper?.[3] ?? 3_600_000), 30 * 60_000) - 60_000)
    const auth = {
      ig,
      iid,
      key,
      token,
      expiresAt: Date.now() + ttl
    }
    this.bingAuth.set(accountId, auth)
    return auth
  }

  private async translateBing(
    texts: string[],
    target: LocaleCode,
    fetchImpl: FetchLike,
    accountId: string
  ): Promise<string[]> {
    const to = BING_TARGET[target]
    const translateOne = async (text: string, retry = true): Promise<string> => {
      const auth = await this.getBingAuth(accountId, fetchImpl)
      const body = new URLSearchParams({
        fromLang: 'auto-detect',
        to,
        text,
        token: auth.token,
        key: auth.key
      }).toString()
      const res = await this.fetchWithTimeout(
        fetchImpl,
        `https://www.bing.com/ttranslatev3?isVertical=1&&IG=${encodeURIComponent(auth.ig)}&IID=${encodeURIComponent(auth.iid)}.1`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
            Referer: 'https://www.bing.com/translator'
          },
          body
        }
      )
      if (!res.ok) throw new Error(`必应翻译请求失败（HTTP ${res.status}）`)
      const raw = await res.text()
      let data: unknown
      try {
        data = JSON.parse(raw)
      } catch {
        throw new Error('必应翻译返回格式异常')
      }
      if (data && !Array.isArray(data) && typeof data === 'object' && 'statusCode' in data) {
        if (retry) {
          this.bingAuth.delete(accountId)
          return await translateOne(text, false)
        }
        throw new Error('必应翻译鉴权失效，请稍后重试')
      }
      if (!Array.isArray(data) || !data.length) {
        throw new Error('必应翻译返回格式异常')
      }
      const translated = (
        data[0] as { translations?: Array<{ text?: string }> }
      )?.translations?.[0]?.text
      if (!translated || !translated.trim()) throw new Error('必应翻译返回为空')
      return translated
    }
    const results: string[] = []
    for (let i = 0; i < texts.length; i += 4) {
      const chunk = texts.slice(i, i + 4)
      results.push(...(await Promise.all(chunk.map((text) => translateOne(text)))))
    }
    return results
  }

  private async translateCustom(
    texts: string[],
    target: LocaleCode,
    settings: TranslationSettings,
    apiKey: string | undefined,
    fetchImpl: FetchLike
  ): Promise<string[]> {
    const url = this.normalizeCustomUrl(settings.customApiUrl)
    if (!url) throw new Error('请先填写自定义翻译 API 地址')
    const targetCode = CUSTOM_TARGET[target]
    const translateOne = async (text: string): Promise<string> => {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`
      const res = await this.fetchWithTimeout(
        fetchImpl,
        url,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            q: text,
            source: 'auto',
            target: targetCode,
            format: 'text'
          })
        },
        30_000
      )
      if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 200)
        throw new Error(`自定义翻译接口请求失败（HTTP ${res.status}${detail ? `: ${detail}` : ''}）`)
      }
      const raw = await res.text()
      let data: unknown = raw
      try {
        data = JSON.parse(raw)
      } catch {
        // Some simple translation endpoints return the translated text directly.
      }
      const translated = this.extractCustomTranslation(data)
      if (!translated) throw new Error('自定义翻译接口返回为空或格式不受支持')
      return translated
    }
    const results: string[] = []
    for (let i = 0; i < texts.length; i += 4) {
      const chunk = texts.slice(i, i + 4)
      results.push(...(await Promise.all(chunk.map((text) => translateOne(text)))))
    }
    return results
  }

  private extractCustomTranslation(data: unknown, depth = 0): string {
    if (data === null || data === undefined || depth > 5) return ''
    if (typeof data === 'string') return data.trim()
    if (Array.isArray(data)) {
      for (const item of data) {
        const found = this.extractCustomTranslation(item, depth + 1)
        if (found) return found
      }
      return ''
    }
    if (typeof data !== 'object') return ''
    const record = data as Record<string, unknown>
    for (const key of ['translatedText', 'translation', 'text', 'result', 'translated']) {
      const value = record[key]
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
    for (const key of ['translations', 'data', 'result']) {
      if (key in record) {
        const found = this.extractCustomTranslation(record[key], depth + 1)
        if (found) return found
      }
    }
    return ''
  }

  private normalizeCustomUrl(raw: string): string {
    const trimmed = raw.trim()
    if (!trimmed) return ''
    try {
      const parsed = new URL(trimmed)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    } catch {
      return ''
    }
    return trimmed
  }
}
