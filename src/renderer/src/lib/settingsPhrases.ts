import type { LocaleCode } from '@shared/types'

/** [zh-TW, en-US, ja-JP] translations for settings page content (zh-CN is the source text). */
const PHRASES: Record<string, [string, string, string]> = {
  'Base URL（自动拼接 `/chat/completions`）': ['Base URL（自動拼接 `/chat/completions`）', 'Base URL (appends `/chat/completions`)', 'Base URL（`/chat/completions` を自動付加）'],
  '已安全加密存储（留空保持不变）': ['已安全加密儲存（留空保持不變）', 'Stored securely (leave blank to keep)', '安全に暗号化保存済み（空欄で維持）'],
  '尚未配置密钥': ['尚未設定金鑰', 'No API key configured', 'API キー未設定'],
  '输入新密钥可覆盖': ['輸入新金鑰可覆蓋', 'enter a new key to replace', '新しいキーで上書き'],
  '拉取中…': ['載入中…', 'Fetching…', '取得中…'],
  '拉取 /models 列表': ['取得 /models 清單', 'Fetch /models list', '/models リストを取得'],
  '例如：gpt-4.1 / deepseek-chat': ['例如：gpt-4.1 / deepseek-chat', 'e.g. gpt-4.1 / deepseek-chat', '例：gpt-4.1 / deepseek-chat'],
  'Tool Calling 模式': ['Tool Calling 模式', 'Tool Calling Mode', 'Tool Calling モード'],
  '原生 OpenAI tools（推荐）': ['原生 OpenAI tools（推薦）', 'Native OpenAI tools (recommended)', 'ネイティブ OpenAI tools（推奨）'],
  '标准 Function Calling，调度准确率最高': ['標準 Function Calling，排程準確率最高', 'Standard Function Calling, highest dispatch accuracy', '標準 Function Calling、割り当て精度が最高'],
  'JSON 协议降级兼容': ['JSON 協定降級相容', 'JSON protocol fallback', 'JSON プロトコル互換'],
  '适配不支持原生 tools 参数的中转网关': ['適配不支援原生 tools 參數的中轉閘道', 'For gateways without native tools support', 'ネイティブ tools 非対応ゲートウェイ向け'],
  '高级设置 · 自定义 User-Agent 与独立出口': ['進階設定 · 自訂 User-Agent 與獨立出口', 'Advanced · Custom User-Agent & Egress', '詳細設定 · User-Agent と独立出口'],
  '精确覆盖 HTTP User-Agent 与请求头，防止默认 Node/Undici UA 被上游或中转网关拦截。': ['精確覆寫 HTTP User-Agent 與請求標頭，防止預設 Node/Undici UA 被上游或中轉閘道攔截。', 'Overrides HTTP User-Agent and headers so the default Node/Undici UA is not blocked by upstream gateways.', 'HTTP User-Agent とヘッダーを上書きし、既定の Node/Undici UA が遮断されないようにします。'],
  '自定义 User-Agent': ['自訂 User-Agent', 'Custom User-Agent', 'カスタム User-Agent'],
  '例如：Mozilla/5.0 ... 或自定义网关白名单 UA': ['例如：Mozilla/5.0 ... 或自訂閘道白名單 UA', 'e.g. Mozilla/5.0 ... or gateway-whitelisted UA', '例：Mozilla/5.0 ... または許可された UA'],
  '自定义附加 HTTP Headers (KV)': ['自訂附加 HTTP Headers (KV)', 'Custom HTTP Headers (KV)', 'カスタム追加 HTTP Headers (KV)'],
  '添加 Header': ['新增 Header', 'Add Header', 'Header を追加'],
  '暂无附加 Headers（可选，如 HTTP-Referer / X-Title / 自定义路由头）': ['暫無附加 Headers（選填，如 HTTP-Referer / X-Title / 自訂路由標頭）', 'No extra headers (optional, e.g. HTTP-Referer / X-Title)', '追加 Headers なし（任意：HTTP-Referer / X-Title など）'],
  '独立网络出口（物理禁止复用任何 Muse 账号代理）': ['獨立網路出口（禁止複用任何 Muse 帳號代理）', 'Dedicated network egress (never reuses Muse account proxies)', '独立ネットワーク出口（Muse アカウントのプロキシを再利用禁止）'],
  '跟随系统网络': ['跟隨系統網路', 'Follow system network', 'システムネットワークに従う'],
  '本机直连': ['本機直連', 'Direct connection', 'ローカル直接接続'],
  '独立自定义代理': ['獨立自訂代理', 'Dedicated custom proxy', '独立カスタムプロキシ'],
  'http://127.0.0.1:7890 或 socks5h://...': ['http://127.0.0.1:7890 或 socks5h://...', 'http://127.0.0.1:7890 or socks5h://...', 'http://127.0.0.1:7890 または socks5h://...'],
  '正在探测连接…': ['正在探測連線…', 'Testing connection…', '接続をテスト中…'],
  '测试连接（回显实发 UA）': ['測試連線（回顯實發 UA）', 'Test connection (echo sent UA)', '接続テスト（送信 UA を表示）'],
  '保存中…': ['儲存中…', 'Saving…', '保存中…'],
  '保存协调者配置': ['儲存協調者設定', 'Save Orchestrator Config', 'オーケストレーター設定を保存'],
  '连接成功': ['連線成功', 'Connected', '接続成功'],
  '连接失败': ['連線失敗', 'Connection failed', '接続失敗'],
  '代理复用上限与大陆前置中转链路': ['代理複用上限與大陸前置中轉鏈路', 'Proxy Sharing Limit & Upstream Relay', 'プロキシ共有上限と上流リレー'],
  '所有账号始终保持独立的会话分区与浏览器指纹；如需在大陆网络环境下连接海外静态代理，可启用本地前置中转（如 Clash / v2rayN）。': ['所有帳號始終保持獨立的會話分區與瀏覽器指紋；如需在大陸網路環境下連線海外靜態代理，可啟用本機前置中轉（如 Clash / v2rayN）。', 'Every account keeps an isolated session partition and browser fingerprint. For mainland networks, enable a local upstream relay (e.g. Clash / v2rayN).', 'すべてのアカウントは独立したセッションとブラウザ指紋を維持します。中国大陸から海外プロキシへ接続する場合はローカルリレー（Clash / v2rayN など）を有効にできます。'],
  '单个静态代理最大绑定账号数': ['單一靜態代理最大綁定帳號數', 'Max accounts per static proxy', '1 プロキシの最大アカウント数'],
  '1 个 · 严格 1:1 独占': ['1 個 · 嚴格 1:1 獨佔', '1 · Strict 1:1 exclusive', '1 個 · 厳密 1:1 専用'],
  '最高隔离级别，每条静态代理仅绑定 1 个账号': ['最高隔離級別，每條靜態代理僅綁定 1 個帳號', 'Highest isolation: each proxy binds only 1 account', '最高分離：1 プロキシに 1 アカウントのみ'],
  '2 个 · 轻度共享': ['2 個 · 輕度共享', '2 · Light sharing', '2 個 · 軽度共有'],
  '每条代理最多 2 个账号，平衡成本与风险': ['每條代理最多 2 個帳號，平衡成本與風險', 'Up to 2 accounts per proxy, balancing cost and risk', '1 プロキシ最大 2 アカウント、コストとリスクのバランス'],
  '3 个 · 最多 3 号共享（默认）': ['3 個 · 最多 3 號共享（預設）', '3 · Up to 3 accounts (default)', '3 個 · 最大 3 アカウント共有（既定）'],
  '代理数量有限时推荐；自动分配优先分散到空闲代理': ['代理數量有限時推薦；自動分配優先分散到空閒代理', 'Recommended with limited proxies; auto-assign spreads across free proxies', 'プロキシが限られている場合に推奨。自動割り当ては空きプロキシへ分散します'],
  '启用大陆前置中转代理（链式连接海外静态代理）': ['啟用大陸前置中轉代理（鏈式連線海外靜態代理）', 'Enable mainland upstream relay (chains to overseas proxy)', '大陸上流リレーを有効化（海外プロキシへチェーン接続）'],
  '检测中…': ['偵測中…', 'Detecting…', '検出中…'],
  '自动检测系统代理': ['自動偵測系統代理', 'Auto-detect system proxy', 'システムプロキシを自動検出'],
  'http://127.0.0.1:7890 或 socks5://127.0.0.1:7891': ['http://127.0.0.1:7890 或 socks5://127.0.0.1:7891', 'http://127.0.0.1:7890 or socks5://127.0.0.1:7891', 'http://127.0.0.1:7890 または socks5://127.0.0.1:7891'],
  '流量路径：Muse 隔离容器 → 本机回环桥接 → 前置中转代理 → 账号专属海外静态代理 → muse.ai。': ['流量路徑：Muse 隔離容器 → 本機回環橋接 → 前置中轉代理 → 帳號專屬海外靜態代理 → muse.ai。', 'Traffic path: Muse isolated container → local loopback bridge → upstream relay → account proxy → muse.ai.', '通信経路：Muse 隔離コンテナ → ローカルループバック → 上流リレー → アカウント専用プロキシ → muse.ai。'],
  '启用后若地址不可用，将严格触发 Fail-Closed 断网保护，绝不静默直连。': ['啟用後若位址不可用，將嚴格觸發 Fail-Closed 斷網保護，絕不靜默直連。', 'If enabled and unavailable, Fail-Closed blocks traffic and never silently connects directly.', '有効後に利用できない場合は Fail-Closed で通信を遮断し、直接接続へフォールバックしません。'],
  '保存中转与复用策略': ['儲存中轉與複用策略', 'Save Relay & Sharing Policy', 'リレーと共有ポリシーを保存'],
  '批量导入静态代理': ['批次匯入靜態代理', 'Batch Import Static Proxies', '静的プロキシを一括インポート'],
  '默认协议: socks5h (远端 DNS 推荐)': ['預設協定: socks5h (遠端 DNS 推薦)', 'Default scheme: socks5h (remote DNS recommended)', '既定プロトコル: socks5h（リモート DNS 推奨）'],
  '默认协议: socks5': ['預設協定: socks5', 'Default scheme: socks5', '既定プロトコル: socks5'],
  '默认协议: http': ['預設協定: http', 'Default scheme: http', '既定プロトコル: http'],
  '默认协议: https': ['預設協定: https', 'Default scheme: https', '既定プロトコル: https'],
  '每行一条，支持：': ['每行一筆，支援：', 'One per line, supports:', '1 行に 1 件、対応形式：'],
  'socks5h://user:pass@1.2.3.4:1080': ['socks5h://user:pass@1.2.3.4:1080', 'socks5h://user:pass@1.2.3.4:1080', 'socks5h://user:pass@1.2.3.4:1080'],
  'http://user:pass@5.6.7.8:8080': ['http://user:pass@5.6.7.8:8080', 'http://user:pass@5.6.7.8:8080', 'http://user:pass@5.6.7.8:8080'],
  '1.2.3.4:1080:user:pass': ['1.2.3.4:1080:user:pass', '1.2.3.4:1080:user:pass', '1.2.3.4:1080:user:pass'],
  '批量探活中…': ['批次探活中…', 'Probing all…', '一括チェック中…'],
  '批量探活测速': ['批次探活測速', 'Probe All', '一括チェック・速度測定'],
  '按当前上限（每条代理最多': ['按目前上限（每條代理最多', 'With current limit (max accounts per proxy: ', '現在の上限（1 プロキシ最大'],
  '个账号）优先分散绑定未分配账号': ['個帳號）優先分散綁定未分配帳號', ' accounts) spreads unassigned accounts first', ' アカウント）で未割当アカウントを分散'],
  '自动分配未绑定账号（上限': ['自動分配未綁定帳號（上限', 'Auto-assign unbound accounts (limit: ', '未割当アカウントを自動割当（上限'],
  '导入中…': ['匯入中…', 'Importing…', 'インポート中…'],
  '导入至代理池': ['匯入至代理池', 'Import to Proxy Pool', 'プロキシプールへインポート'],
  '代理槽位列表 (': ['代理槽位清單 (', 'Proxy Slots (', 'プロキシスロット ('],
  '空闲': ['空閒', 'Free', '空き'],
  '可复用': ['可複用', 'Reusable', '再利用可'],
  '已满': ['已滿', 'Full', '満杯'],
  '已熔断隔离': ['已熔斷隔離', 'Quarantined', '隔離済み'],
  '代理池为空，请先在上方批量导入静态住宅或 ISP 代理': ['代理池為空，請先在上方批次匯入靜態住宅或 ISP 代理', 'Proxy pool is empty. Import static residential or ISP proxies above first.', 'プロキシプールが空です。上で静的住宅または ISP プロキシをインポートしてください。'],
  '异常': ['異常', 'Error', '異常'],
  '隔离原因：': ['隔離原因：', 'Quarantine reason: ', '隔離理由：'],
  '绑定账号 (': ['綁定帳號 (', 'Bound accounts (', '割当アカウント ('],
  '探测出口 IP 与延迟': ['探測出口 IP 與延遲', 'Probe exit IP & latency', '出口 IP と遅延を測定'],
  '解除该代理槽位的熔断隔离状态': ['解除該代理槽位的熔斷隔離狀態', 'Lift quarantine for this proxy slot', 'このプロキシスロットの隔離を解除'],
  '解封': ['解封', 'Unquarantine', '解除'],
  '手动熔断隔离': ['手動熔斷隔離', 'Manual quarantine', '手動隔離'],
  '手动熔断隔离该代理槽位，同步解绑并断网保护所有同槽账号': ['手動熔斷隔離該代理槽位，同步解綁並斷網保護所有同槽帳號', 'Quarantine this slot and unlink/protect all accounts using it', 'このスロットを隔離し、共有アカウントを解除して保護'],
  '熔断': ['熔斷', 'Quarantine', '隔離'],
  '删除代理槽位': ['刪除代理槽位', 'Delete proxy slot', 'プロキシスロットを削除'],
  '热保活池容量与跨号防关联错峰调度': ['熱保活池容量與跨號防關聯錯峰排程', 'Warm Pool Capacity & Staggered Scheduling', 'ウォームプール容量と時差スケジューリング'],
  '未置顶热保活视图池容量 (1~8)': ['未置頂熱保活視圖池容量 (1~8)', 'Unpinned warm view pool capacity (1–8)', '未ピン留めウォームビュー容量 (1〜8)'],
  '错峰最小延迟 (ms)': ['錯峰最小延遲 (ms)', 'Stagger min delay (ms)', '時差最小遅延 (ms)'],
  '错峰最大延迟 (ms)': ['錯峰最大延遲 (ms)', 'Stagger max delay (ms)', '時差最大遅延 (ms)'],
  '离开窗口后闲置延迟 (分钟)': ['離開視窗後閒置延遲 (分鐘)', 'Away idle delay (minutes)', 'ウィンドウ離脱後のアイドル遅延（分）'],
  '离开客户端窗口后，未置顶账号会继续保活所填分钟数再进入后台闲置（0 = 立即闲置）；回到窗口立即恢复，置顶常驻账号不受影响。': ['離開用戶端視窗後，未置頂帳號會繼續保活所填分鐘數再進入後台閒置（0 = 立即閒置）；回到視窗立即恢復，置頂常駐帳號不受影響。', 'After leaving the window, unpinned accounts stay awake for the configured minutes before idling (0 = immediately). Returning restores them; pinned accounts are unaffected.', 'ウィンドウ離脱後、未ピン留めアカウントは設定分数だけ保活してからアイドルになります（0 = 即時）。戻ると復帰し、ピン留めは影響を受けません。'],
  '启动前强制出口 IP 查重（拦截本机直连 IP、跨槽撞车或超出单代理复用上限）': ['啟動前強制出口 IP 查重（攔截本機直連 IP、跨槽撞車或超出單代理複用上限）', 'Enforce pre-launch exit IP uniqueness (blocks direct IP, cross-slot collisions, or sharing limit overflow)', '起動前に出口 IP の重複を強制チェック（直接 IP・スロット間衝突・共有上限超過を遮断）'],
  '首次激活账号视图前自动运行代理健康探测': ['首次啟用帳號視圖前自動執行代理健康探測', 'Run proxy health probe before first account view activation', '初回アカウント表示前にプロキシのヘルスチェックを実行'],
  '保存隔离与调度参数': ['儲存隔離與排程參數', 'Save Isolation & Scheduling Settings', '隔離とスケジュール設定を保存'],
  '停止 MCP 服务': ['停止 MCP 服務', 'Stop MCP Service', 'MCP サービスを停止'],
  '启动 MCP 服务': ['啟動 MCP 服務', 'Start MCP Service', 'MCP サービスを起動'],
  'MCP 路由策略（三档可配）': ['MCP 路由策略（三檔可配）', 'MCP Routing Policy (3 options)', 'MCP ルーティング戦略（3 段階）'],
  '双模式（推荐默认）': ['雙模式（推薦預設）', 'Dual mode (recommended default)', 'デュアルモード（既定推奨）'],
  '同时暴露 delegate_task 与 send_to_muse，由调用方按需自选': ['同時暴露 delegate_task 與 send_to_muse，由呼叫方按需自選', 'Exposes both delegate_task and send_to_muse; callers choose as needed', 'delegate_task と send_to_muse の両方を公開し、呼び出し側が選択'],
  '仅经协调者': ['僅經協調者', 'Orchestrator only', 'オーケストレーター経由のみ'],
  '仅暴露 delegate_task，统一经内置协调者统筹审核': ['僅暴露 delegate_task，統一經內建協調者統籌審核', 'Exposes only delegate_task, routed through the built-in orchestrator', 'delegate_task のみ公開し、内蔵オーケストレーターで審査'],
  '仅直连 Muse': ['僅直連 Muse', 'Direct Muse only', 'Muse 直接のみ'],
  '仅暴露 send_to_muse，零协调模型额外开销': ['僅暴露 send_to_muse，零協調模型額外開銷', 'Exposes only send_to_muse with no orchestrator overhead', 'send_to_muse のみ公開し、オーケストレーターの追加コストなし'],
  '桌面审批模式': ['桌面審批模式', 'Desktop Approval Mode', 'デスクトップ承認モード'],
  '每次写入派发均弹窗审批（安全默认）': ['每次寫入派發均跳窗審批（安全預設）', 'Prompt for every write/dispatch (safe default)', '書き込み・配信ごとに承認ダイアログ（安全な既定）'],
  '允许持有效 Token 客户端免批执行': ['允許持有效 Token 用戶端免批執行', 'Allow clients with a valid Token without prompts', '有効な Token を持つクライアントは承認不要'],
  '仅只读模式（禁用外部派发）': ['僅唯讀模式（停用外部派發）', 'Read-only mode (disable external dispatch)', '読み取り専用モード（外部配信を無効化）'],
  '本机监听端口 (127.0.0.1)': ['本機監聽連接埠 (127.0.0.1)', 'Local listen port (127.0.0.1)', 'ローカル待受ポート (127.0.0.1)'],
  '单账号最小派发冷却 (秒)': ['單帳號最小派發冷卻 (秒)', 'Min per-account dispatch cooldown (s)', 'アカウントごとの最小配信間隔（秒）'],
  '单账号每小时最高派发次数': ['單帳號每小時最高派發次數', 'Max dispatches per account per hour', '1 アカウントあたり 1 時間の最大配信回数'],
  '已加密保存': ['已加密儲存', 'Stored encrypted', '暗号化保存済み'],
  '复制 Token': ['複製 Token', 'Copy Token', 'Token をコピー'],
  '轮换 Token': ['輪換 Token', 'Rotate Token', 'Token を更新'],
  '保存 MCP 策略': ['儲存 MCP 策略', 'Save MCP Policy', 'MCP ポリシーを保存'],
  '配置片段': ['設定片段', 'Config Snippets', '設定スニペット'],
  '一键复制': ['一鍵複製', 'Copy', 'ワンクリックコピー']
}

const SORTED_PHRASES = Object.entries(PHRASES).sort((a, b) => b[0].length - a[0].length)

export function translateSettingsPhrase(text: string, locale: LocaleCode | undefined): string {
  if (!text || !locale || locale === 'zh-CN') return text
  const index = locale === 'zh-TW' ? 0 : locale === 'en-US' ? 1 : 2
  let result = text
  for (const [source, targets] of SORTED_PHRASES) {
    if (result.includes(source)) {
      result = result.split(source).join(targets[index])
    }
  }
  return result
}

const originalText = new WeakMap<Text, string>()
const lastTranslatedText = new WeakMap<Text, string>()
const originalPlaceholder = new WeakMap<Element, string>()
const lastTranslatedPlaceholder = new WeakMap<Element, string>()

function translateTextNode(node: Text, locale: LocaleCode): void {
  const current = node.nodeValue ?? ''
  const previous = lastTranslatedText.get(node)
  // React may replace the text content while the page is translated; only reuse the stored
  // original when the DOM still contains our last translation, otherwise treat current as source.
  const original = previous !== undefined && current === previous
    ? (originalText.get(node) ?? current)
    : current
  originalText.set(node, original)
  const next = translateSettingsPhrase(original, locale)
  if (current !== next) node.nodeValue = next
  lastTranslatedText.set(node, next)
}

/**
 * Translate all text nodes under a settings panel scene, including dynamically re-rendered
 * fragments, while preserving original Chinese text for switching back to zh-CN.
 */
export function translateSettingsRoot(root: Element, locale: LocaleCode): void {
  const visit = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      translateTextNode(node as Text, locale)
      return
    }
    if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return
    if (node.nodeType === Node.ELEMENT_NODE) {
      const element = node as Element
      if (element.hasAttribute('placeholder')) {
        const current = element.getAttribute('placeholder') ?? ''
        const previous = lastTranslatedPlaceholder.get(element)
        const original = previous !== undefined && current === previous
          ? (originalPlaceholder.get(element) ?? current)
          : current
        originalPlaceholder.set(element, original)
        const next = translateSettingsPhrase(original, locale)
        if (next !== current) element.setAttribute('placeholder', next)
        lastTranslatedPlaceholder.set(element, next)
      }
    }
    node.childNodes.forEach(visit)
  }
  visit(root)
}
