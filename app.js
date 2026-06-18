(function () {
  "use strict";

  /* =============================================================================
   * 配置：Finnhub 免费 API，无需 API key 即可获取基础数据
   * API 文档：https://finnhub.io/docs/api
   * 若需要更多功能，可申请免费 API key：https://finnhub.io/
   * -----------------------------------------------------------------------------
   * 若浏览器直连 finnhub.io 仍被 CORS 拦截，可自建或使用 cors-anywhere
   * 实例，把 CORS_ANYWHERE_PREFIX 设为实例根地址（不要末尾斜杠），例如：
   *   https://cors-anywhere.herokuapp.com
   * 请求将变为：PREFIX + "/" + "https://finnhub.io/api/v1/..."
   * ============================================================================= */
  const FINNHUB_API_KEY = "d7u8sm1r01qnv95mnj8gd7u8sm1r01qnv95mnj90";
  /** @type {string} 留空表示直连；填写则经 cors-anywhere 转发 */
  const CORS_ANYWHERE_PREFIX = "";

  const STORAGE_KEY = "stockplay_us_v1";
  const INITIAL_BALANCE = 10000;
  const AV_MIN_GAP_MS = 12500;
  const CACHE_DURATION_MS = 3600000; // 1小时缓存

  // 热门股票列表
  const HOT_STOCKS = [
    "AAPL", "TSLA", "MSFT", "GOOGL", "AMZN", "META", "NVDA", "NFLX", 
    "AMD", "BABA", "DIS", "UBER", "SPOT", "COIN", "PYPL", "SNAP", 
    "TWTR", "INTC", "BRKB", "SPY"
  ];

  // 市场指数代码 (Finnhub使用不同的指数符号)
  const MARKET_INDICES = {
    djia: { symbol: "DJI", name: "道琼斯" },
    nasdaq: { symbol: "IXIC", name: "纳斯达克" },
    sp500: { symbol: "SPY", name: "标普500" } // 使用SPY ETF作为标普500代理
  };

  // 股票公司名称映射
  const STOCK_NAMES = {
    "AAPL": "Apple Inc.",
    "MSFT": "Microsoft Corporation",
    "GOOGL": "Alphabet Inc.",
    "AMZN": "Amazon.com Inc.",
    "TSLA": "Tesla Inc.",
    "META": "Meta Platforms Inc.",
    "NVDA": "NVIDIA Corporation",
    "JPM": "JPMorgan Chase & Co.",
    "JNJ": "Johnson & Johnson",
    "V": "Visa Inc.",
    "PG": "Procter & Gamble Co.",
    "UNH": "UnitedHealth Group Inc.",
    "HD": "The Home Depot Inc.",
    "MA": "Mastercard Inc.",
    "PYPL": "PayPal Holdings Inc.",
    "DIS": "The Walt Disney Company",
    "NFLX": "Netflix Inc.",
    "ADBE": "Adobe Inc.",
    "CRM": "Salesforce Inc.",
    "BAC": "Bank of America Corp."
  };

  // API缓存
  const apiCache = new Map();

  /** @typedef {{ shares: number, avgCost: number }} Position */
  /** @typedef {{ id: string, symbol: string, side: "buy"|"sell", qty: number, price: number, total: number, time: string, sellPL: number | null }} TradeRecord */
  /** @typedef {{ symbol: string, longName: string, marketCap: number, pe: number, week52High: number, week52Low: number }} StockDetail */
  /** @typedef {{ date: string, totalAssets: number }} AssetHistory */
  /** @typedef {{ id: string, symbol: string, side: "buy"|"sell", qty: number, targetPrice: number, time: string, status: "active"|"filled"|"cancelled" }} LimitOrder */
  /** @typedef {{ title: string, url: string, publishedTime: string, source: string }} NewsItem */
  /** @typedef {{ id: string, name: string, description: string, icon: string, unlocked: boolean, unlockedAt?: string }} Achievement */
  /** @typedef {{ balance: number, positions: Record<string, Position>, tutorialShown: boolean, displayName?: string, tradeHistory: TradeRecord[], watchlist: string[], assetHistory: AssetHistory[], limitOrders: LimitOrder[], achievements: Achievement[] }} Profile */

  /**
   * @returns {{ profiles: Record<string, Profile>, currentUser: string | null }}
   */
  function loadRoot() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return { profiles: {}, currentUser: null };
      const data = JSON.parse(raw);
      if (!data || typeof data !== "object") return { profiles: {}, currentUser: null };
      return {
        profiles: data.profiles && typeof data.profiles === "object" ? data.profiles : {},
        currentUser: typeof data.currentUser === "string" ? data.currentUser : null,
      };
    } catch {
      return { profiles: {}, currentUser: null };
    }
  }

  function saveRoot(root) {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ profiles: root.profiles, currentUser: root.currentUser })
    );
  }

  function normUser(name) {
    return String(name || "")
      .trim()
      .toLowerCase()
      .slice(0, 32);
  }

  function getProfile(root, userKey) {
    if (!root.profiles[userKey]) {
      root.profiles[userKey] = {
        balance: INITIAL_BALANCE,
        positions: {},
        tutorialShown: false,
        tradeHistory: [],
        watchlist: [],
        assetHistory: [],
        limitOrders: [],
        achievements: [],
      };
    }
    const p = root.profiles[userKey];
    if (!Array.isArray(p.tradeHistory)) p.tradeHistory = [];
    if (!Array.isArray(p.watchlist)) p.watchlist = [];
    if (!Array.isArray(p.assetHistory)) p.assetHistory = [];
    if (!Array.isArray(p.limitOrders)) p.limitOrders = [];
    if (!Array.isArray(p.achievements)) p.achievements = [];
    return p;
  }

  function newTradeId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
  }

  /**
   * @param {TradeRecord} rec
   */
  function appendTradeRecord(rec) {
    if (!profile) return;
    profile.tradeHistory.unshift(rec);
    persist();
    const active = document.querySelector(".tab.active");
    if (active && active.getAttribute("data-tab") === "history") renderHistory();
  }

  function formatDateTime(iso) {
    try {
      const d = new Date(iso);
      if (isNaN(d.getTime())) return iso;
      return d.toLocaleString("zh-CN", { dateStyle: "short", timeStyle: "medium" });
    } catch {
      return iso;
    }
  }

  /** @type {{ symbol: string, price: number, currency: string, longName: string, change: number, changePct: number, marketCap: number | null } | null} */
  let currentQuote = null;

  const els = {
    viewLogin: document.getElementById("view-login"),
    loginForm: document.getElementById("login-form"),
    username: document.getElementById("username"),
    appShell: document.getElementById("app-shell"),
    headerUser: document.getElementById("header-user"),
    balanceDisplay: document.getElementById("balance-display"),
    btnLogout: document.getElementById("btn-logout"),
    btnSettings: document.getElementById("btn-settings"),
    tabs: document.querySelectorAll(".tab"),
    panelTrade: document.getElementById("panel-trade"),
    panelRanking: document.getElementById("panel-ranking"),
    panelWatchlist: document.getElementById("panel-watchlist"),
    panelHoldings: document.getElementById("panel-holdings"),
    panelHistory: document.getElementById("panel-history"),
    searchForm: document.getElementById("search-form"),
    searchSubmit: document.getElementById("search-submit"),
    symbolInput: document.getElementById("symbol-input"),
    searchLoading: document.getElementById("search-loading"),
    searchError: document.getElementById("search-error"),
    quoteCard: document.getElementById("quote-card"),
    quoteSymbol: document.getElementById("quote-symbol"),
    quoteName: document.getElementById("quote-name"),
    quotePrice: document.getElementById("quote-price"),
    quoteCurrency: document.getElementById("quote-currency"),
    quoteChange: document.getElementById("quote-change"),
    quotePct: document.getElementById("quote-pct"),
    quoteMcap: document.getElementById("quote-mcap"),
    tradeQty: document.getElementById("trade-qty"),
    btnBuy: document.getElementById("btn-buy"),
    btnSell: document.getElementById("btn-sell"),
    tradeMsg: document.getElementById("trade-msg"),
    holdingsMv: document.getElementById("holdings-mv"),
    holdingsPl: document.getElementById("holdings-pl"),
    holdingsEmpty: document.getElementById("holdings-empty"),
    holdingsTableWrap: document.getElementById("holdings-table-wrap"),
    holdingsBody: document.getElementById("holdings-body"),
    btnHoldingsRefresh: document.getElementById("btn-holdings-refresh"),
    holdingsRefreshStatus: document.getElementById("holdings-refresh-status"),
    historyEmpty: document.getElementById("history-empty"),
    historyTableWrap: document.getElementById("history-table-wrap"),
    historyBody: document.getElementById("history-body"),
    tutorialOverlay: document.getElementById("tutorial-overlay"),
    tutorialDots: document.getElementById("tutorial-dots"),
    tutorialTitle: document.getElementById("tutorial-title"),
    tutorialBody: document.getElementById("tutorial-body"),
    tutorialSkip: document.getElementById("tutorial-skip"),
    tutorialNext: document.getElementById("tutorial-next"),
    hotStocksGrid: document.getElementById("hot-stocks-grid"),
    chartCard: document.getElementById("chart-card"),
    priceChart: document.getElementById("price-chart"),
    btnWatchlist: document.getElementById("btn-watchlist"),
    watchlistEmpty: document.getElementById("watchlist-empty"),
    watchlistTableWrap: document.getElementById("watchlist-table-wrap"),
    watchlistBody: document.getElementById("watchlist-body"),
    assetChart: document.getElementById("asset-chart"),
    stockDetailOverlay: document.getElementById("stock-detail-overlay"),
    btnCloseDetail: document.getElementById("btn-close-detail"),
    detailSymbol: document.getElementById("detail-symbol"),
    detailName: document.getElementById("detail-name"),
    detailPrice: document.getElementById("detail-price"),
    detailCurrency: document.getElementById("detail-currency"),
    detailChange: document.getElementById("detail-change"),
    detailChangePct: document.getElementById("detail-change-pct"),
    detailMcap: document.getElementById("detail-mcap"),
    detailPe: document.getElementById("detail-pe"),
    detailWeek52High: document.getElementById("detail-week52-high"),
    detailWeek52Low: document.getElementById("detail-week52-low"),
    btnDetailBuy: document.getElementById("btn-detail-buy"),
    btnDetailSell: document.getElementById("btn-detail-sell"),
    // 涨跌幅排行相关
    rankingLoading: document.getElementById("ranking-loading"),
    rankingBody: document.getElementById("ranking-body"),
    // 限价单相关
    limitSide: document.getElementById("limit-side"),
    limitPrice: document.getElementById("limit-price"),
    limitQty: document.getElementById("limit-qty"),
    btnAddLimit: document.getElementById("btn-add-limit"),
    limitOrdersEmpty: document.getElementById("limit-orders-empty"),
    limitOrdersTableWrap: document.getElementById("limit-orders-table-wrap"),
    limitOrdersBody: document.getElementById("limit-orders-body"),
    // 新闻相关
    stockNewsLoading: document.getElementById("stock-news-loading"),
    stockNewsContent: document.getElementById("stock-news-content"),
    stockNewsEmpty: document.getElementById("stock-news-empty"),
    // 市场概况相关
    djiaValue: document.getElementById("djia-value"),
    djiaChange: document.getElementById("djia-change"),
    nasdaqValue: document.getElementById("nasdaq-value"),
    nasdaqChange: document.getElementById("nasdaq-change"),
    sp500Value: document.getElementById("sp500-value"),
    sp500Change: document.getElementById("sp500-change"),
    // 徽章系统相关
    btnBadges: document.getElementById("btn-badges"),
    badgesOverlay: document.getElementById("badges-overlay"),
    btnCloseBadges: document.getElementById("btn-close-badges"),
    unlockedCount: document.getElementById("unlocked-count"),
    totalCount: document.getElementById("total-count"),
    badgesGrid: document.getElementById("badges-grid"),
    btnGenerateShare: document.getElementById("btn-generate-share"),
    // 重置账户相关
    resetOverlay: document.getElementById("reset-overlay"),
    btnCloseReset: document.getElementById("btn-close-reset"),
    resetConfirmInput: document.getElementById("reset-confirm-input"),
    btnCancelReset: document.getElementById("btn-cancel-reset"),
    btnConfirmReset: document.getElementById("btn-confirm-reset"),
    // 分享图相关
    shareOverlay: document.getElementById("share-overlay"),
    btnCloseShare: document.getElementById("btn-close-share"),
    shareCanvas: document.getElementById("share-canvas"),
    btnDownloadShare: document.getElementById("btn-download-share"),
  };

  let root = loadRoot();
  /** @type {string | null} */
  let activeUserKey = null;
  /** @type {Profile | null} */
  let profile = null;

  // 成就系统定义
const ACHIEVEMENTS = [
  {
    id: "first_buy",
    name: "初次投资",
    description: "完成第一次股票买入",
    icon: "🛒",
    check: (profile) => profile.tradeHistory.some(trade => trade.side === "buy")
  },
  {
    id: "first_profit",
    name: "首次盈利",
    description: "第一次盈利卖出股票",
    icon: "💰",
    check: (profile) => profile.tradeHistory.some(trade => trade.side === "sell" && trade.sellPL != null && trade.sellPL > 0)
  },
  {
    id: "five_stocks",
    name: "多元化投资",
    description: "同时持有5只或更多股票",
    icon: "📊",
    check: (profile) => Object.keys(profile.positions).length >= 5
  },
  {
    id: "over_12k",
    name: "投资达人",
    description: "总资产超过12,000美元",
    icon: "🚀",
    check: (profile) => {
      const totalAssets = profile.balance + calculateTotalMarketValue();
      return totalAssets > 12000;
    }
  },
  {
    id: "under_5k",
    name: "风险警示",
    description: "总资产跌破5,000美元",
    icon: "⚠️",
    check: (profile) => {
      const totalAssets = profile.balance + calculateTotalMarketValue();
      return totalAssets < 5000;
    }
  }
];

const tutorialSteps = [
    {
      title: "什么是股票？",
      html:
        "<p>股票代表你对一家公司的<strong>所有权份额</strong>。公司成长、盈利改善时，市场往往更愿意为这份所有权出价，股价可能上涨；反之则可能下跌。</p>" +
        "<p>在本模拟器中，你用虚拟美元买卖真实行情标的，体验流程与风险意识，不涉及真实资金。</p>",
    },
    {
      title: "市值是什么？",
      html:
        "<p><strong>市值（Market Cap）</strong>大致等于「股价 × 流通股本」，用来衡量公司在市场上被定价的规模层级。</p>" +
        "<p>市值大通常意味着公司体量更大、流动性更好，但不代表一定更「安全」或更值得买——仍要结合业务与估值理解。</p>",
    },
    {
      title: "买入与卖出",
      html:
        "<p><strong>买入</strong>：用可用余额按当前市价（模拟为查询到的最新价）换入股票；余额不足则无法成交。</p>" +
        "<p><strong>卖出</strong>：把持仓中的股票按当前价换回现金；卖出数量不能超过持有股数。</p>" +
        "<p>成本价会按加权平均记录，便于观察你的持仓成本变化。</p>",
    },
    {
      title: "盈亏怎么理解？",
      html:
        "<p><strong>浮动盈亏</strong>：用「当前市值 − 投入成本」衡量；只要还没卖出，数字会随行情波动。</p>" +
        "<p>实现盈亏在卖出时体现在现金余额变化里。建议小仓位练习、关注手续费与滑点等现实因素（本模拟未计入）。</p>" +
        "<p>祝你学习愉快——现在去搜索一只美股试试看吧。</p>",
    },
  ];

  let tutorialIndex = 0;

  function formatMoney(n, currency) {
    const c = currency || "USD";
    try {
      return new Intl.NumberFormat("en-US", { style: "currency", currency: c, maximumFractionDigits: 2 }).format(n);
    } catch {
      return "$" + Number(n).toFixed(2);
    }
  }

  function formatCompactUsd(n) {
    if (n == null || !isFinite(n)) return "—";
    const abs = Math.abs(n);
    if (abs >= 1e12) return "$" + (n / 1e12).toFixed(2) + "T";
    if (abs >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
    if (abs >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
    if (abs >= 1e3) return "$" + (n / 1e3).toFixed(2) + "K";
    return formatMoney(n, "USD");
  }

  function getAlphaVantageApiKey() {
    const k = String(ALPHA_VANTAGE_API_KEY || "").trim();
    if (!k || k === "YOUR_API_KEY_HERE") return null;
    return k;
  }

  /**
   * @param {Record<string, string>} params
   */
  function buildAlphaVantageUrl(params) {
    const u =
      "https://www.alphavantage.co/query?" +
      new URLSearchParams(params).toString();
    const prefix = String(CORS_ANYWHERE_PREFIX || "").trim().replace(/\/+$/, "");
    if (!prefix) return u;
    return prefix + "/" + u;
  }

  /**
   * 缓存检查
   * @param {string} key
   * @returns {any | null}
   */
  function getCachedData(key) {
    const cached = apiCache.get(key);
    if (cached && Date.now() - cached.timestamp < CACHE_DURATION_MS) {
      return cached.data;
    }
    return null;
  }

  /**
   * 设置缓存
   * @param {string} key
   * @param {any} data
   */
  function setCachedData(key, data) {
    apiCache.set(key, {
      data,
      timestamp: Date.now()
    });
  }

  /**
   * @param {string} endpoint
   * @param {Record<string, string>} [params]
   * @returns {Promise<any>}
   */
  async function finnhubGet(endpoint, params) {
    const url = new URL(`https://finnhub.io/api/v1${endpoint}`);
    if (params) {
      Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
    }
    if (FINNHUB_API_KEY) url.searchParams.set("token", FINNHUB_API_KEY);
    const finalUrl = CORS_ANYWHERE_PREFIX
      ? `${CORS_ANYWHERE_PREFIX}/${url.toString()}`
      : url.toString();
    const res = await fetch(finalUrl);
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    const data = await res.json();
    if (data.error) throw new Error(data.error);
    return data;
  }

  /**
   * @param {unknown} data
   */
  function throwIfAlphaVantageMetaError(data) {
    if (!data || typeof data !== "object") return;
    const d = /** @type {Record<string, unknown>} */ (data);
    if (typeof d.Note === "string") {
      throw new Error("今日查询次数已用完，明天再来");
    }
    if (typeof d.Information === "string")
      throw new Error("Alpha Vantage：" + d.Information);
    if (typeof d["Error Message"] === "string")
      throw new Error(d["Error Message"]);
  }

  let avQueueTail = Promise.resolve();

  /**
   * 串行请求并节流，避免免费档触发 Note 频率限制。
   * @param {Record<string, string>} params
   */
  function alphaVantageGet(params) {
    const run = avQueueTail.then(() => doAlphaVantageRequest(params));
  }

  /**
   * @param {unknown} data
   * @param {string} sym
   */
  function parseGlobalQuote(data, sym) {
    const gq =
      data &&
      typeof data === "object" &&
      /** @type {Record<string, unknown>} */ (data)["Global Quote"];
    if (!gq || typeof gq !== "object") throw new Error("未找到该代码或暂无数据");
    const q = /** @type {Record<string, string>} */ (gq);
    const price = parseFloat(q["05. price"]);
    if (!isFinite(price)) throw new Error("无法解析当前价格");

    const prev = parseFloat(q["08. previous close"]);
    const change = parseFloat(q["09. change"]);
    const symOut = (q["01. symbol"] || sym).toUpperCase();
    let changePct = NaN;
    const pctStr = q["10. change percent"];
    if (pctStr && typeof pctStr === "string")
      changePct = parseFloat(pctStr.replace("%", ""));
    if (!isFinite(changePct) && isFinite(prev) && prev !== 0)
      changePct = ((price - prev) / prev) * 100;
    if (!isFinite(changePct)) changePct = 0;

    const ch = isFinite(change) ? change : price - (isFinite(prev) ? prev : price);

    return {
      symbol: symOut,
      price,
      currency: "USD",
      longName: symOut,
      change: ch,
      changePct,
    };
  }

  /**
   * @param {unknown} data
   * @returns {number | null}
   */
  function parseOverviewMarketCap(data) {
    if (!data || typeof data !== "object") return null;
    const o = /** @type {Record<string, string>} */ (data);
    const raw = o.MarketCapitalization;
    if (raw == null || raw === "None") return null;
    const n = parseFloat(String(raw).replace(/,/g, ""));
    return isFinite(n) ? n : null;
  }

  /**
   * @param {unknown} data
   * @param {string} sym
   */
  function parseOverviewName(data, sym) {
    if (!data || typeof data !== "object") return sym;
    const o = /** @type {Record<string, string>} */ (data);
    const name = (o.Name || "").trim();
    return name || sym;
  }

  /**
   * @param {unknown} data
   * @returns {number | null}
   */
  function parseOverviewPE(data) {
    if (!data || typeof data !== "object") return null;
    const o = /** @type {Record<string, string>} */ (data);
    const raw = o.PERatio;
    if (raw == null || raw === "None") return null;
    const n = parseFloat(String(raw).replace(/,/g, ""));
    return isFinite(n) ? n : null;
  }

  /**
   * @param {unknown} data
   * @returns {number | null}
   */
  function parseOverview52WeekHigh(data) {
    if (!data || typeof data !== "object") return null;
    const o = /** @type {Record<string, string>} */ (data);
    const raw = o["52WeekHigh"];
    if (raw == null || raw === "None") return null;
    const n = parseFloat(String(raw).replace(/,/g, ""));
    return isFinite(n) ? n : null;
  }

  /**
   * @param {unknown} data
   * @returns {number | null}
   */
  function parseOverview52WeekLow(data) {
    if (!data || typeof data !== "object") return null;
    const o = /** @type {Record<string, string>} */ (data);
    const raw = o["52WeekLow"];
    if (raw == null || raw === "None") return null;
    const n = parseFloat(String(raw).replace(/,/g, ""));
    return isFinite(n) ? n : null;
  }

  /**
   * @param {string} symbol
   * @param {{ includeMcap?: boolean }} [opts]
   */
  async function fetchQuote(symbol, opts) {
    const includeMcap = !opts || opts.includeMcap !== false;

    const sym = symbol.replace(/[^A-Za-z0-9.-]/g, "").toUpperCase();
    if (!sym) throw new Error("请输入有效股票代码");

    // 检查缓存
    const cacheKey = `quote_${sym}_${includeMcap ? 'full' : 'basic'}`;
    const cached = getCachedData(cacheKey);
    if (cached) {
      return cached;
    }

    try {
      // 获取基本报价数据
      const quoteData = await finnhubGet("/quote", { symbol: sym });
      
      if (!quoteData.c || !isFinite(quoteData.c)) {
        throw new Error("未找到该代码或暂无数据");
      }

      const currentPrice = quoteData.c;
      const previousClose = quoteData.pc || quoteData.o; // 使用前收盘价或开盘价
      const change = currentPrice - previousClose;
      const changePct = previousClose !== 0 ? (change / previousClose) * 100 : 0;

      let marketCap = /** @type {number | null} */ (null);
      let longName = sym;

      if (includeMcap) {
        try {
          // 获取公司概况数据
          const profileData = await finnhubGet("/stock/profile2", { symbol: sym });
          
          if (profileData && profileData.name) {
            longName = profileData.name;
          }
          
          if (profileData && profileData.marketCapitalization && isFinite(profileData.marketCapitalization)) {
            marketCap = profileData.marketCapitalization;
          }
        } catch {
          /* 第二次请求失败时仍保留价格 */
        }
      }

      const result = {
        symbol: sym,
        price: currentPrice,
        currency: "USD",
        longName,
        change,
        changePct,
        marketCap,
      };

      // 设置缓存
      setCachedData(cacheKey, result);

      return result;
    } catch (error) {
      throw new Error(`获取${sym}数据失败: ${error.message}`);
    }
  }

  /**
   * @param {string} symbol
   */
  async function fetchStockDetail(symbol) {
    const sym = symbol.replace(/[^A-Za-z0-9.-]/g, "").toUpperCase();
    if (!sym) throw new Error("请输入有效股票代码");

    // 检查缓存
    const cacheKey = `detail_${sym}`;
    const cached = getCachedData(cacheKey);
    if (cached) {
      return cached;
    }

    try {
      // 获取公司概况数据
      const profileData = await finnhubGet("/stock/profile2", { symbol: sym });
      
      if (!profileData) {
        throw new Error("未找到该代码或暂无数据");
      }

      const marketCap = profileData.marketCapitalization && isFinite(profileData.marketCapitalization) 
        ? profileData.marketCapitalization 
        : null;
      
      const pe = profileData.pe && isFinite(profileData.pe) 
        ? profileData.pe 
        : null;
      
      const week52High = profileData.high52 && isFinite(profileData.high52) 
        ? profileData.high52 
        : null;
      
      const week52Low = profileData.low52 && isFinite(profileData.low52) 
        ? profileData.low52 
        : null;
      
      const longName = profileData.name || sym;

      const result = {
        symbol: sym,
        longName,
        marketCap,
        pe,
        week52High,
        week52Low,
      };

      // 设置缓存
      setCachedData(cacheKey, result);
      return result;
    } catch (error) {
      throw new Error(`获取${sym}详情失败: ${error.message}`);
    }
  }

  /**
   * 获取涨跌幅排行榜数据
   * @param {"gainers"|"losers"} type
   */
  async function fetchRankingData(type) {
    const cacheKey = `ranking_${type}`;
    const cached = getCachedData(cacheKey);
    if (cached) {
      return cached;
    }

    try {
      // 使用热门股票获取实时数据并排序
      const rankingPromises = HOT_STOCKS.map(async (symbol) => {
        try {
          const quote = await fetchQuote(symbol, { includeMcap: false });
          return {
            symbol: quote.symbol,
            name: quote.longName,
            price: quote.price,
            change: quote.change,
            changePct: quote.changePct,
          };
        } catch {
          return null;
        }
      });

      const results = await Promise.all(rankingPromises);
      const validResults = results.filter(r => r !== null);

      // 根据类型排序
      const sorted = validResults.sort((a, b) => {
        if (type === "gainers") {
          return b.changePct - a.changePct; // 涨幅从高到低
        } else {
          return a.changePct - b.changePct; // 跌幅从高到低（负数绝对值从大到小）
        }
      });

      // 取前5名
      const top5 = sorted.slice(0, 5);

      // 设置缓存（5分钟）
      setCachedData(cacheKey, top5);
      return top5;
    } catch (error) {
      console.error(`获取涨跌排行数据失败:`, error);
      return [];
    }
  }

  function renderRanking(type) {
    if (!els.rankingLoading || !els.rankingBody) return;

    els.rankingLoading.classList.remove("hidden");
    els.rankingBody.innerHTML = "";

    fetchRankingData(type).then(data => {
      els.rankingLoading.classList.add("hidden");
      
      // 显示排行榜内容容器
      const rankingContent = document.querySelector(".ranking-content");
      if (rankingContent) {
        rankingContent.classList.remove("hidden");
      }
      
      if (data.length === 0) {
        els.rankingBody.innerHTML = "<tr><td colspan='7' class='text-center'>暂无数据</td></tr>";
        return;
      }

      data.forEach((item, index) => {
        const tr = document.createElement("tr");
        const rankClass = index < 3 ? `rank-${index + 1}` : "";
        const changeClass = item.changePct >= 0 ? "positive" : "negative";
        const sign = item.changePct >= 0 ? "+" : "";
        
        tr.innerHTML =
          "<td class='rank-cell " + rankClass + "'>" + (index + 1) + "</td>" +
          "<td><span class='stock-symbol' data-symbol='" + escapeHtml(item.symbol) + "'>" +
          escapeHtml(item.symbol) +
          "</span></td>" +
          "<td>" + escapeHtml(item.name) + "</td>" +
          "<td>" + formatMoney(item.price, "USD") + "</td>" +
          "<td class='" + changeClass + "'>" + sign + formatMoney(item.change, "USD") + "</td>" +
          "<td class='" + changeClass + "'>" + sign + item.changePct.toFixed(2) + "%</td>" +
          "<td><button class='btn btn-ghost btn-sm trade-action' data-symbol='" + escapeHtml(item.symbol) + "'>交易</button></td>";
        
        els.rankingBody.appendChild(tr);
      });

      // 添加事件监听器
      els.rankingBody.querySelectorAll(".stock-symbol").forEach(btn => {
        btn.addEventListener("click", () => {
          const symbol = btn.getAttribute("data-symbol");
          showStockDetail(symbol);
        });
      });

      els.rankingBody.querySelectorAll(".trade-action").forEach(btn => {
        btn.addEventListener("click", () => {
          const symbol = btn.getAttribute("data-symbol");
          els.symbolInput.value = symbol;
          switchTab("trade");
          els.searchForm.dispatchEvent(new Event("submit"));
        });
      });
    }).catch(err => {
      els.rankingLoading.textContent = "加载失败，请稍后重试";
      console.error("获取排行榜数据失败:", err);
    });
  }

  function setTradeMsg(text, kind) {
    els.tradeMsg.textContent = text || "";
    els.tradeMsg.classList.remove("ok", "err");
    if (kind === "ok") els.tradeMsg.classList.add("ok");
    if (kind === "err") els.tradeMsg.classList.add("err");
  }

  function renderBalance() {
    if (!profile) return;
    els.balanceDisplay.textContent = formatMoney(profile.balance, "USD");
  }

  function persist() {
    saveRoot(root);
  }

  function showLogin() {
    els.appShell.classList.add("hidden");
    els.viewLogin.classList.remove("hidden");
    activeUserKey = null;
    profile = null;
  }

  function showApp() {
    els.viewLogin.classList.add("hidden");
    els.appShell.classList.remove("hidden");
    if (activeUserKey && profile)
      els.headerUser.textContent = profile.displayName || activeUserKey;
    renderBalance();
  }

  function renderQuote(q) {
    els.quoteCard.classList.remove("hidden");
    els.quoteSymbol.textContent = q.symbol;
    els.quoteName.textContent = q.longName;
    els.quotePrice.textContent = formatMoney(q.price, q.currency);
    els.quoteCurrency.textContent = q.currency;

    const ch = q.change;
    const sign = ch >= 0 ? "+" : "";
    els.quoteChange.textContent = sign + formatMoney(ch, q.currency);
    els.quoteChange.classList.remove("positive", "negative");
    els.quoteChange.classList.add(ch >= 0 ? "positive" : "negative");

    const signP = q.changePct >= 0 ? "+" : "";
    els.quotePct.textContent = signP + q.changePct.toFixed(2) + "%";
    els.quotePct.classList.remove("positive", "negative");
    els.quotePct.classList.add(q.changePct >= 0 ? "positive" : "negative");

    els.quoteMcap.textContent = q.marketCap != null ? formatCompactUsd(q.marketCap) : "暂无";

    // 更新自选股按钮状态
    updateWatchlistButton(q.symbol);

    // 显示图表
    renderPriceChart(q.symbol);
  }

  function updateWatchlistButton(symbol) {
    if (!profile || !els.btnWatchlist) return;
    
    const isInWatchlist = profile.watchlist.includes(symbol);
    els.btnWatchlist.textContent = isInWatchlist ? "⭐" : "☆";
    els.btnWatchlist.classList.toggle("watched", isInWatchlist);
    els.btnWatchlist.title = isInWatchlist ? "从自选股移除" : "添加到自选股";
  }

  function toggleWatchlist(symbol) {
    if (!profile) return;
    
    const index = profile.watchlist.indexOf(symbol);
    if (index > -1) {
      profile.watchlist.splice(index, 1);
    } else {
      profile.watchlist.push(symbol);
    }
    
    persist();
    updateWatchlistButton(symbol);
    renderWatchlist();
  }

  function renderWatchlist() {
    if (!profile || !els.watchlistBody) return;
    
    if (profile.watchlist.length === 0) {
      els.watchlistEmpty.classList.remove("hidden");
      els.watchlistTableWrap.classList.add("hidden");
      return;
    }
    
    els.watchlistEmpty.classList.add("hidden");
    els.watchlistTableWrap.classList.remove("hidden");
    els.watchlistBody.innerHTML = "";
    
    // 获取所有自选股的实时数据
    Promise.all(
      profile.watchlist.map(async (symbol) => {
        try {
          return await fetchQuote(symbol, { includeMcap: false });
        } catch {
          return null;
        }
      })
    ).then((quotes) => {
      quotes.forEach((quote, index) => {
        if (!quote) return;
        
        const symbol = profile.watchlist[index];
        const tr = document.createElement("tr");
        
        const ch = quote.change;
        const sign = ch >= 0 ? "+" : "";
        const changeClass = ch >= 0 ? "positive" : "negative";
        const changePct = quote.changePct >= 0 ? "+" : "";
        
        tr.innerHTML =
          "<td><span class='stock-symbol' data-symbol='" + escapeHtml(symbol) + "'>" +
          escapeHtml(symbol) +
          "</span></td>" +
          "<td>" + escapeHtml(quote.longName) + "</td>" +
          "<td>" + formatMoney(quote.price, "USD") + "</td>" +
          "<td class='" + changeClass + "'>" + sign + formatMoney(ch, "USD") + "</td>" +
          "<td class='" + changeClass + "'>" + changePct + quote.changePct.toFixed(2) + "%</td>" +
          "<td><button class='watchlist-btn remove' data-symbol='" + escapeHtml(symbol) + "'>✕</button></td>";
        
        els.watchlistBody.appendChild(tr);
      });
      
      // 添加事件监听器
      els.watchlistBody.querySelectorAll(".stock-symbol").forEach(btn => {
        btn.addEventListener("click", () => {
          const symbol = btn.getAttribute("data-symbol");
          showStockDetail(symbol);
        });
      });
      
      els.watchlistBody.querySelectorAll(".watchlist-btn.remove").forEach(btn => {
        btn.addEventListener("click", () => {
          const symbol = btn.getAttribute("data-symbol");
          toggleWatchlist(symbol);
        });
      });
    });
  }

  function showStockDetail(symbol) {
    if (!profile) return;
    
    // 获取股票详情和当前报价
    Promise.all([
      fetchQuote(symbol, { includeMcap: true }),
      fetchStockDetail(symbol),
      fetchStockNews(symbol)
    ]).then(([quote, detail, news]) => {
      // 填充详情模态框数据
      els.detailSymbol.textContent = quote.symbol;
      els.detailName.textContent = quote.longName;
      els.detailPrice.textContent = formatMoney(quote.price, quote.currency);
      els.detailCurrency.textContent = quote.currency;
      
      const ch = quote.change;
      const sign = ch >= 0 ? "+" : "";
      els.detailChange.textContent = sign + formatMoney(ch, quote.currency);
      els.detailChange.classList.remove("positive", "negative");
      els.detailChange.classList.add(ch >= 0 ? "positive" : "negative");
      
      const signP = quote.changePct >= 0 ? "+" : "";
      els.detailChangePct.textContent = signP + quote.changePct.toFixed(2) + "%";
      els.detailChangePct.classList.remove("positive", "negative");
      els.detailChangePct.classList.add(quote.changePct >= 0 ? "positive" : "negative");
      
      els.detailMcap.textContent = detail.marketCap != null ? formatCompactUsd(detail.marketCap) : "暂无";
      els.detailPe.textContent = detail.pe != null ? detail.pe.toFixed(2) : "暂无";
      els.detailWeek52High.textContent = detail.week52High != null ? formatMoney(detail.week52High, "USD") : "暂无";
      els.detailWeek52Low.textContent = detail.week52Low != null ? formatMoney(detail.week52Low, "USD") : "暂无";
      
      // 显示新闻
      renderStockNews(news);
      
      // 设置买入卖出按钮事件
      els.btnDetailBuy.onclick = () => {
        els.symbolInput.value = symbol;
        switchTab("trade");
        closeStockDetail();
        els.searchForm.dispatchEvent(new Event("submit"));
      };
      
      els.btnDetailSell.onclick = () => {
        els.symbolInput.value = symbol;
        switchTab("trade");
        closeStockDetail();
        els.searchForm.dispatchEvent(new Event("submit"));
      };
      
      // 显示模态框
      els.stockDetailOverlay.classList.remove("hidden");
      els.stockDetailOverlay.setAttribute("aria-hidden", "false");
    }).catch(err => {
      console.error("获取股票详情失败:", err);
    });
  }

  async function fetchStockNews(symbol) {
    const cacheKey = `news_${symbol}`;
    const cached = getCachedData(cacheKey);
    if (cached) {
      return cached;
    }

    try {
      // 获取公司新闻
      const newsParams = {
        symbol: symbol,
        from: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0], // 7天前
        to: new Date().toISOString().split('T')[0] // 今天
      };
      
      const newsData = await finnhubGet("/company-news", newsParams);
      
      if (!newsData || !Array.isArray(newsData)) {
        throw new Error("未找到新闻数据");
      }

      // 转换为标准格式
      const news = newsData.slice(0, 5).map(item => ({
        title: item.headline || `${symbol} 相关新闻`,
        url: item.url || "#",
        publishedTime: item.datetime ? new Date(item.datetime * 1000).toISOString() : new Date().toISOString(),
        source: item.source || "财经新闻"
      }));

      // 设置缓存（30分钟）
      setCachedData(cacheKey, news);
      return news;
    } catch (error) {
      console.error(`获取${symbol}新闻失败:`, error);
      
      // 如果API调用失败，返回模拟数据作为后备
      const fallbackNews = [
        {
          title: `${symbol} 市场动态更新`,
          url: "#",
          publishedTime: new Date(Date.now() - 3600000).toISOString(),
          source: "财经新闻"
        }
      ];
      
      setCachedData(cacheKey, fallbackNews);
      return fallbackNews;
    }
  }

  function renderStockNews(news) {
    if (!els.stockNewsLoading || !els.stockNewsContent || !els.stockNewsEmpty) return;

    els.stockNewsLoading.classList.add("hidden");
    
    if (!news || news.length === 0) {
      els.stockNewsEmpty.classList.remove("hidden");
      els.stockNewsContent.classList.add("hidden");
      return;
    }

    els.stockNewsEmpty.classList.add("hidden");
    els.stockNewsContent.classList.remove("hidden");
    els.stockNewsContent.innerHTML = "";

    news.forEach(item => {
      const newsDiv = document.createElement("div");
      newsDiv.className = "news-item";
      
      const timeAgo = getTimeAgo(new Date(item.publishedTime));
      
      newsDiv.innerHTML =
        "<a href='" + escapeHtml(item.url) + "' target='_blank' class='news-title'>" +
        escapeHtml(item.title) +
        "</a>" +
        "<div class='news-meta'>" +
        "<span class='news-source'>" + escapeHtml(item.source) + "</span>" +
        "<span class='news-time'>" + timeAgo + "</span>" +
        "</div>";
      
      els.stockNewsContent.appendChild(newsDiv);
    });
  }

  function getTimeAgo(date) {
    const now = new Date();
    const diffMs = now - date;
    const diffMins = Math.floor(diffMs / 60000);
    const diffHours = Math.floor(diffMs / 3600000);
    const diffDays = Math.floor(diffMs / 86400000);

    if (diffMins < 60) {
      return `${diffMins}分钟前`;
    } else if (diffHours < 24) {
      return `${diffHours}小时前`;
    } else {
      return `${diffDays}天前`;
    }
  }

  function closeStockDetail() {
    els.stockDetailOverlay.classList.add("hidden");
    els.stockDetailOverlay.setAttribute("aria-hidden", "true");
  }

  function updateAssetHistory() {
    if (!profile) return;
    
    const totalAssets = profile.balance + calculateTotalMarketValue();
    const today = new Date().toISOString().split('T')[0];
    
    // 检查今天是否已经记录
    const todayIndex = profile.assetHistory.findIndex(h => h.date === today);
    if (todayIndex > -1) {
      profile.assetHistory[todayIndex].totalAssets = totalAssets;
    } else {
      profile.assetHistory.push({ date: today, totalAssets });
    }
    
    // 只保留最近30天的记录
    if (profile.assetHistory.length > 30) {
      profile.assetHistory = profile.assetHistory.slice(-30);
    }
    
    persist();
  }

  function calculateTotalMarketValue() {
    if (!profile) return 0;
    
    let total = 0;
    for (const symbol in profile.positions) {
      const pos = profile.positions[symbol];
      // 这里使用最新价格，实际应用中可能需要实时获取
      total += pos.shares * pos.avgCost; // 简化计算，实际应该用市价
    }
    return total;
  }

  function renderAssetChart() {
    if (!profile || !els.assetChart || profile.assetHistory.length === 0) return;
    
    const canvas = els.assetChart;
    const ctx = canvas.getContext("2d");
    const rect = canvas.getBoundingClientRect();
    
    canvas.width = rect.width;
    canvas.height = rect.height;
    
    const padding = 40;
    const chartWidth = canvas.width - padding * 2;
    const chartHeight = canvas.height - padding * 2;
    
    // 清空画布
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    
    const data = profile.assetHistory;
    const values = data.map(h => h.totalAssets);
    const minAssets = Math.min(...values);
    const maxAssets = Math.max(...values);
    const assetRange = maxAssets - minAssets || 1;
    
    // 绘制坐标轴
    ctx.strokeStyle = "#ccc";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padding, padding);
    ctx.lineTo(padding, canvas.height - padding);
    ctx.lineTo(canvas.width - padding, canvas.height - padding);
    ctx.stroke();
    
    // 绘制资产线
    ctx.strokeStyle = "#e84a7c";
    ctx.lineWidth = 2;
    ctx.beginPath();
    
    values.forEach((value, i) => {
      const x = padding + (i / (values.length - 1)) * chartWidth;
      const y = canvas.height - padding - ((value - minAssets) / assetRange) * chartHeight;
      
      if (i === 0) {
        ctx.moveTo(x, y);
      } else {
        ctx.lineTo(x, y);
      }
    });
    
    ctx.stroke();
    
    // 绘制资产标签
    ctx.fillStyle = "#666";
    ctx.font = "12px sans-serif";
    ctx.textAlign = "right";
    
    // Y轴资产标签
    for (let i = 0; i <= 5; i++) {
      const value = minAssets + (assetRange * i / 5);
      const y = canvas.height - padding - (i / 5) * chartHeight;
      ctx.fillText(formatMoney(value, "USD"), padding - 5, y + 4);
    }
    
    // X轴日期标签
    ctx.textAlign = "center";
    const step = Math.ceil(data.length / 6);
    data.forEach((item, i) => {
      if (i % step === 0 || i === data.length - 1) {
        const x = padding + (i / (data.length - 1)) * chartWidth;
        const dateStr = new Date(item.date).toLocaleDateString("zh-CN", { 
          month: "short", 
          day: "numeric" 
        });
        ctx.fillText(dateStr, x, canvas.height - padding + 20);
      }
    });
  }

  function addLimitOrder() {
    if (!profile || !currentQuote) return;

    const side = els.limitSide.value;
    const targetPrice = parseFloat(els.limitPrice.value);
    const qty = parseInt(els.limitQty.value, 10);

    if (!isFinite(targetPrice) || targetPrice <= 0) {
      setTradeMsg("请输入有效的目标价格", "err");
      return;
    }

    if (!isFinite(qty) || qty <= 0) {
      setTradeMsg("请输入有效的数量", "err");
      return;
    }

    // 检查卖出时的持仓
    if (side === "sell") {
      const pos = profile.positions[currentQuote.symbol];
      if (!pos || pos.shares < qty) {
        setTradeMsg("持仓不足，无法设置卖出限价单", "err");
        return;
      }
    }

    // 检查买入时的余额
    if (side === "buy") {
      const required = targetPrice * qty;
      if (required > profile.balance) {
        setTradeMsg("余额不足，无法设置买入限价单", "err");
        return;
      }
    }

    const order = {
      id: newTradeId(),
      symbol: currentQuote.symbol,
      side,
      qty,
      targetPrice,
      time: new Date().toISOString(),
      status: "active",
    };

    profile.limitOrders.push(order);
    persist();
    renderLimitOrders();

    // 清空表单
    els.limitPrice.value = "";
    els.limitQty.value = "1";

    setTradeMsg(`限价单已添加：${side === "buy" ? "买入" : "卖出"} ${qty} 股 ${currentQuote.symbol} @ $${targetPrice.toFixed(2)}`, "ok");
  }

  function cancelLimitOrder(orderId) {
    if (!profile) return;

    const index = profile.limitOrders.findIndex(o => o.id === orderId);
    if (index > -1) {
      profile.limitOrders.splice(index, 1);
      persist();
      renderLimitOrders();
      setTradeMsg("限价单已取消", "ok");
    }
  }

  function renderLimitOrders() {
    if (!profile || !els.limitOrdersBody) return;

    const activeOrders = profile.limitOrders.filter(o => o.status === "active");

    if (activeOrders.length === 0) {
      els.limitOrdersEmpty.classList.remove("hidden");
      els.limitOrdersTableWrap.classList.add("hidden");
      return;
    }

    els.limitOrdersEmpty.classList.add("hidden");
    els.limitOrdersTableWrap.classList.remove("hidden");
    els.limitOrdersBody.innerHTML = "";

    activeOrders.forEach(order => {
      const tr = document.createElement("tr");
      
      const sideLabel = order.side === "buy" ? "买入" : "卖出";
      const statusClass = order.status === "active" ? "status-active" : 
                         order.status === "filled" ? "status-filled" : "status-cancelled";
      
      tr.innerHTML =
        "<td><span class='stock-symbol' data-symbol='" + escapeHtml(order.symbol) + "'>" +
        escapeHtml(order.symbol) +
        "</span></td>" +
        "<td>" + sideLabel + "</td>" +
        "<td>" + formatMoney(order.targetPrice, "USD") + "</td>" +
        "<td>" + order.qty + "</td>" +
        "<td class='" + statusClass + "'>" + (order.status === "active" ? "活跃" : 
        order.status === "filled" ? "已成交" : "已取消") + "</td>" +
        "<td>" + formatDateTime(order.time) + "</td>" +
        "<td><button class='btn btn-ghost btn-sm cancel-order' data-order-id='" + order.id + "'>取消</button></td>";
      
      els.limitOrdersBody.appendChild(tr);
    });

    // 添加事件监听器
    els.limitOrdersBody.querySelectorAll(".stock-symbol").forEach(btn => {
      btn.addEventListener("click", () => {
        const symbol = btn.getAttribute("data-symbol");
        showStockDetail(symbol);
      });
    });

    els.limitOrdersBody.querySelectorAll(".cancel-order").forEach(btn => {
      btn.addEventListener("click", () => {
        const orderId = btn.getAttribute("data-order-id");
        cancelLimitOrder(orderId);
      });
    });
  }

  function checkLimitOrders() {
    if (!profile || profile.limitOrders.length === 0) return;

    const activeOrders = profile.limitOrders.filter(o => o.status === "active");
    
    activeOrders.forEach(async order => {
      try {
        const quote = await fetchQuote(order.symbol, { includeMcap: false });
        let shouldExecute = false;

        if (order.side === "buy" && quote.price <= order.targetPrice) {
          shouldExecute = true;
        } else if (order.side === "sell" && quote.price >= order.targetPrice) {
          shouldExecute = true;
        }

        if (shouldExecute) {
          // 执行限价单
          currentQuote = quote;
          
          if (order.side === "buy") {
            // 买入逻辑
            const cost = order.qty * quote.price;
            if (cost <= profile.balance) {
              profile.balance -= cost;
              
              const pos = profile.positions[order.symbol] || { shares: 0, avgCost: 0 };
              const newShares = pos.shares + order.qty;
              const newAvg = (pos.shares * pos.avgCost + order.qty * quote.price) / newShares;
              profile.positions[order.symbol] = { shares: newShares, avgCost: newAvg };
              
              appendTradeRecord({
                id: newTradeId(),
                symbol: order.symbol,
                side: "buy",
                qty: order.qty,
                price: quote.price,
                total: cost,
                time: new Date().toISOString(),
                sellPL: null,
              });
              
              order.status = "filled";
              setTradeMsg(`限价单已成交：买入 ${order.qty} 股 ${order.symbol} @ $${quote.price.toFixed(2)}`, "ok");
            }
          } else {
            // 卖出逻辑
            const pos = profile.positions[order.symbol];
            if (pos && pos.shares >= order.qty) {
              const proceeds = order.qty * quote.price;
              profile.balance += proceeds;
              
              const newShares = pos.shares - order.qty;
              if (newShares <= 0) {
                delete profile.positions[order.symbol];
              } else {
                profile.positions[order.symbol] = { shares: newShares, avgCost: pos.avgCost };
              }
              
              const sellPL = order.qty * (quote.price - pos.avgCost);
              
              appendTradeRecord({
                id: newTradeId(),
                symbol: order.symbol,
                side: "sell",
                qty: order.qty,
                price: quote.price,
                total: proceeds,
                time: new Date().toISOString(),
                sellPL: sellPL,
              });
              
              order.status = "filled";
              setTradeMsg(`限价单已成交：卖出 ${order.qty} 股 ${order.symbol} @ $${quote.price.toFixed(2)}`, "ok");
            }
          }
          
          persist();
          renderBalance();
          renderLimitOrders();
          updateAssetHistory();
        }
      } catch (err) {
        console.error("检查限价单失败:", err);
      }
    });
  }

  // 成就系统功能
  function initializeAchievements() {
    if (!profile) return;
    
    // 确保所有成就都存在
    ACHIEVEMENTS.forEach(achievement => {
      const existing = profile.achievements.find(a => a.id === achievement.id);
      if (!existing) {
        profile.achievements.push({
          id: achievement.id,
          name: achievement.name,
          description: achievement.description,
          icon: achievement.icon,
          unlocked: false
        });
      }
    });
    
    persist();
  }

  function checkAchievements() {
    if (!profile) return;
    
    let newUnlocks = [];
    
    ACHIEVEMENTS.forEach(achievement => {
      const userAchievement = profile.achievements.find(a => a.id === achievement.id);
      if (!userAchievement || userAchievement.unlocked) return;
      
      if (achievement.check(profile)) {
        userAchievement.unlocked = true;
        userAchievement.unlockedAt = new Date().toISOString();
        newUnlocks.push(achievement);
      }
    });
    
    if (newUnlocks.length > 0) {
      persist();
      updateBadgeCount();
      showAchievementNotification(newUnlocks[0]);
    }
  }

  function updateBadgeCount() {
    if (!profile) return;
    
    const unlockedCount = profile.achievements.filter(a => a.unlocked).length;
    // 不再显示数量，只保留函数用于成就检测
  }

  function showAchievementNotification(achievement) {
    // 创建成就通知
    const notification = document.createElement("div");
    notification.className = "achievement-notification";
    notification.innerHTML = `
      <div class="achievement-popup glass-panel">
        <div class="achievement-content">
          <div class="achievement-icon">${achievement.icon}</div>
          <div class="achievement-text">
            <div class="achievement-title">🎉 成就解锁！</div>
            <div class="achievement-name">${achievement.name}</div>
            <div class="achievement-desc">${achievement.description}</div>
          </div>
        </div>
      </div>
    `;
    
    // 添加样式
    const style = document.createElement("style");
    style.textContent = `
      .achievement-notification {
        position: fixed;
        top: 20px;
        right: 20px;
        z-index: 10000;
        animation: slideInRight 0.5s ease;
      }
      
      .achievement-popup {
        padding: 1rem;
        min-width: 300px;
        border: 2px solid var(--accent);
        background: rgba(232, 74, 124, 0.1);
      }
      
      .achievement-content {
        display: flex;
        align-items: center;
        gap: 1rem;
      }
      
      .achievement-icon {
        font-size: 2rem;
      }
      
      .achievement-title {
        font-weight: 700;
        color: var(--accent);
        margin-bottom: 0.25rem;
      }
      
      .achievement-name {
        font-weight: 600;
        color: var(--text);
        margin-bottom: 0.25rem;
      }
      
      .achievement-desc {
        font-size: 0.85rem;
        color: var(--text-muted);
      }
      
      @keyframes slideInRight {
        from {
          transform: translateX(100%);
          opacity: 0;
        }
        to {
          transform: translateX(0);
          opacity: 1;
        }
      }
      
      @keyframes slideOutRight {
        from {
          transform: translateX(0);
          opacity: 1;
        }
        to {
          transform: translateX(100%);
          opacity: 0;
        }
      }
    `;
    
    document.head.appendChild(style);
    document.body.appendChild(notification);
    
    // 3秒后自动消失
    setTimeout(() => {
      notification.style.animation = "slideOutRight 0.5s ease";
      setTimeout(() => {
        document.body.removeChild(notification);
        document.head.removeChild(style);
      }, 500);
    }, 3000);
  }

  function showBadgesModal() {
    if (!profile) return;
    
    renderBadges();
    els.badgesOverlay.classList.remove("hidden");
    els.badgesOverlay.setAttribute("aria-hidden", "false");
  }

  function closeBadgesModal() {
    els.badgesOverlay.classList.add("hidden");
    els.badgesOverlay.setAttribute("aria-hidden", "true");
  }

  function renderBadges() {
    if (!profile || !els.badgesGrid) return;
    
    const unlockedCount = profile.achievements.filter(a => a.unlocked).length;
    els.unlockedCount.textContent = unlockedCount;
    els.totalCount.textContent = ACHIEVEMENTS.length;
    
    els.badgesGrid.innerHTML = "";
    
    ACHIEVEMENTS.forEach(achievement => {
      const userAchievement = profile.achievements.find(a => a.id === achievement.id);
      const isUnlocked = userAchievement && userAchievement.unlocked;
      
      const badgeDiv = document.createElement("div");
      badgeDiv.className = `badge-item ${isUnlocked ? "unlocked" : "locked"}`;
      
      badgeDiv.innerHTML = `
        <div class="badge-icon">${achievement.icon}</div>
        <div class="badge-name">${achievement.name}</div>
        <div class="badge-description">${achievement.description}</div>
        ${isUnlocked ? `<div class="badge-unlocked">已解锁 ${formatDateTime(userAchievement.unlockedAt)}</div>` : '<div class="badge-unlocked">🔒 未解锁</div>'}
      `;
      
      els.badgesGrid.appendChild(badgeDiv);
    });
  }

  function resetAccount() {
    if (!profile) return;
    
    // 重置所有数据
    profile.balance = INITIAL_BALANCE;
    profile.positions = {};
    profile.tradeHistory = [];
    profile.watchlist = [];
    profile.assetHistory = [];
    profile.limitOrders = [];
    profile.achievements.forEach(achievement => {
      achievement.unlocked = false;
      delete achievement.unlockedAt;
    });
    
    persist();
    renderBalance();
    renderLimitOrders();
    updateBadgeCount();
    updateAssetHistory();
    
    setTradeMsg("账户已重置，余额恢复到$10,000", "ok");
    closeResetModal();
  }

  function showResetModal() {
    els.resetOverlay.classList.remove("hidden");
    els.resetOverlay.setAttribute("aria-hidden", "false");
    els.resetConfirmInput.value = "";
    els.btnConfirmReset.disabled = true;
  }

  function closeResetModal() {
    els.resetOverlay.classList.add("hidden");
    els.resetOverlay.setAttribute("aria-hidden", "true");
  }

  function generateShareImage() {
    if (!profile || !els.shareCanvas) return;
    
    const canvas = els.shareCanvas;
    const ctx = canvas.getContext("2d");
    
    // 设置画布尺寸
    canvas.width = 800;
    canvas.height = 600;
    
    // 创建渐变背景
    const gradient = ctx.createLinearGradient(0, 0, 0, canvas.height);
    gradient.addColorStop(0, "#fff5f8");
    gradient.addColorStop(0.5, "#ffe4ec");
    gradient.addColorStop(1, "#ffc9d9");
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    
    // 添加磨砂玻璃效果
    ctx.fillStyle = "rgba(255, 255, 255, 0.3)";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    
    // 绘制标题
    ctx.fillStyle = "#2d1f28";
    ctx.font = "bold 48px DM Sans, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("StockPlay US", canvas.width / 2, 80);
    
    // 绘制用户名
    ctx.font = "24px DM Sans, sans-serif";
    ctx.fillStyle = "#6b5560";
    const userName = profile.displayName || activeUserKey || "投资者";
    ctx.fillText(userName + " 的投资成就", canvas.width / 2, 130);
    
    // 绘制总资产
    const totalAssets = profile.balance + calculateTotalMarketValue();
    ctx.font = "bold 36px DM Sans, sans-serif";
    ctx.fillStyle = "#e84a7c";
    ctx.fillText(formatMoney(totalAssets, "USD"), canvas.width / 2, 200);
    
    // 绘制已解锁徽章
    const unlockedBadges = profile.achievements.filter(a => a.unlocked);
    ctx.font = "18px DM Sans, sans-serif";
    ctx.fillStyle = "#2d1f28";
    ctx.fillText(`已解锁 ${unlockedBadges.length} 个成就`, canvas.width / 2, 250);
    
    // 绘制徽章网格
    const badgeSize = 80;
    const badgeSpacing = 20;
    const gridCols = 5;
    const gridStartX = (canvas.width - (gridCols * badgeSize + (gridCols - 1) * badgeSpacing)) / 2;
    const gridStartY = 300;
    
    ACHIEVEMENTS.forEach((achievement, index) => {
      const userAchievement = profile.achievements.find(a => a.id === achievement.id);
      const isUnlocked = userAchievement && userAchievement.unlocked;
      
      const row = Math.floor(index / gridCols);
      const col = index % gridCols;
      const x = gridStartX + col * (badgeSize + badgeSpacing);
      const y = gridStartY + row * (badgeSize + badgeSpacing);
      
      // 绘制徽章背景
      ctx.fillStyle = isUnlocked ? "rgba(232, 74, 124, 0.2)" : "rgba(200, 200, 200, 0.2)";
      ctx.strokeStyle = isUnlocked ? "#e84a7c" : "#ccc";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.roundRect(x, y, badgeSize, badgeSize, 15);
      ctx.fill();
      ctx.stroke();
      
      // 绘制徽章图标
      ctx.font = "32px sans-serif";
      ctx.fillStyle = isUnlocked ? "#e84a7c" : "#999";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(achievement.icon, x + badgeSize / 2, y + badgeSize / 2);
    });
    
    // 绘制底部信息
    ctx.font = "16px DM Sans, sans-serif";
    ctx.fillStyle = "#6b5560";
    ctx.textAlign = "center";
    ctx.fillText(new Date().toLocaleDateString("zh-CN"), canvas.width / 2, canvas.height - 30);
    
    // 显示分享图模态框
    closeBadgesModal();
    els.shareOverlay.classList.remove("hidden");
    els.shareOverlay.setAttribute("aria-hidden", "false");
  }

  function closeShareModal() {
    els.shareOverlay.classList.add("hidden");
    els.shareOverlay.setAttribute("aria-hidden", "true");
  }

  function downloadShareImage() {
    if (!els.shareCanvas) return;
    
    els.shareCanvas.toBlob(blob => {
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `stockplay-achievement-${new Date().toISOString().split('T')[0]}.png`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    });
  }

  async function fetchMarketIndices() {
    const indices = ["djia", "nasdaq", "sp500"];
    const promises = indices.map(async (index) => {
      try {
        const symbol = MARKET_INDICES[index].symbol;
        const quote = await fetchQuote(symbol, { includeMcap: false });
        return { index, quote };
      } catch (err) {
        console.error(`获取${MARKET_INDICES[index].name}数据失败:`, err);
        return { index, quote: null };
      }
    });
    
    const results = await Promise.all(promises);
    
    results.forEach(({ index, quote }) => {
      const valueEl = els[`${index}Value`];
      const changeEl = els[`${index}Change`];
      
      if (quote && valueEl && changeEl) {
        valueEl.textContent = quote.price.toFixed(2);
        
        const changeText = `${quote.change >= 0 ? '+' : ''}${quote.change.toFixed(2)} (${quote.changePct >= 0 ? '+' : ''}${quote.changePct.toFixed(2)}%)`;
        changeEl.textContent = changeText;
        changeEl.className = `index-change ${quote.change >= 0 ? 'positive' : 'negative'}`;
      } else if (valueEl && changeEl) {
        valueEl.textContent = "-";
        changeEl.textContent = "-";
        changeEl.className = "index-change";
      }
    });
  }

  async function fetchHotStocksData() {
    const promises = HOT_STOCKS.map(async (symbol) => {
      try {
        const quote = await fetchQuote(symbol, { includeMcap: false });
        return { symbol, quote };
      } catch (err) {
        console.error(`获取${symbol}数据失败:`, err);
        return { symbol, quote: null };
      }
    });
    
    const results = await Promise.all(promises);
    return results;
  }

  function generateHotStockButtons() {
    if (!els.hotStocksGrid) return;
    
    els.hotStocksGrid.innerHTML = "";
    
    HOT_STOCKS.forEach(symbol => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "hot-stock-btn";
      
      // 添加公司名称作为悬停提示
      const companyName = STOCK_NAMES[symbol] || symbol;
      btn.setAttribute("data-tooltip", companyName);
      
      // 创建股票代码元素
      const symbolDiv = document.createElement("div");
      symbolDiv.className = "hot-stock-symbol";
      symbolDiv.textContent = symbol;
      
      // 创建涨跌幅元素
      const changeDiv = document.createElement("div");
      changeDiv.className = "hot-stock-change";
      changeDiv.textContent = "...";
      
      btn.appendChild(symbolDiv);
      btn.appendChild(changeDiv);
      
      btn.addEventListener("click", () => {
        els.symbolInput.value = symbol;
        els.searchForm.dispatchEvent(new Event("submit"));
      });
      
      els.hotStocksGrid.appendChild(btn);
    });
    
    // 异步加载涨跌幅数据
    updateHotStocksChanges();
  }

  async function updateHotStocksChanges() {
    const results = await fetchHotStocksData();
    const buttons = els.hotStocksGrid.querySelectorAll(".hot-stock-btn");
    
    buttons.forEach((btn, index) => {
      const changeDiv = btn.querySelector(".hot-stock-change");
      const result = results[index];
      
      if (changeDiv && result && result.quote) {
        const quote = result.quote;
        const changeText = `${quote.changePct >= 0 ? '+' : ''}${quote.changePct.toFixed(2)}%`;
        changeDiv.textContent = changeText;
        changeDiv.className = `hot-stock-change ${quote.changePct >= 0 ? 'positive' : 'negative'}`;
      } else if (changeDiv) {
        changeDiv.textContent = "-";
        changeDiv.className = "hot-stock-change";
      }
    });
  }

  async function renderPriceChart(symbol) {
    if (!els.chartCard || !els.priceChart) return;
    
    els.chartCard.classList.remove("hidden");
    els.priceChart.innerHTML = '<div class="chart-loading">正在加载价格走势...</div>';
    
    try {
      // 获取历史数据
      const chartData = await fetchHistoricalData(symbol);
      drawChart(chartData);
    } catch (err) {
      els.priceChart.innerHTML = '<div class="chart-loading">暂无历史数据</div>';
    }
  }

  async function fetchHistoricalData(symbol) {
    const cacheKey = `historical_${symbol}`;
    const cached = getCachedData(cacheKey);
    if (cached) {
      return cached;
    }

    const apikey = getAlphaVantageApiKey();
    if (!apikey) throw new Error("API Key 未配置");

    const data = await alphaVantageGet({
      function: "TIME_SERIES_DAILY",
      symbol: symbol,
      apikey: apikey,
    });

    const timeSeries = data["Time Series (Daily)"];
    if (!timeSeries) throw new Error("无历史数据");

    const dates = [];
    const prices = [];
    
    // 获取最近30天的数据
    const entries = Object.entries(timeSeries).slice(0, 30);
    entries.reverse().forEach(([date, values]) => {
      dates.push(date);
      prices.push(parseFloat(values["4. close"]));
    });

    const result = { dates, prices };
    setCachedData(cacheKey, result);
    return result;
  }

  function drawChart(data) {
    const canvas = els.priceChart;
    const ctx = canvas.getContext("2d");
    const rect = canvas.getBoundingClientRect();
    
    canvas.width = rect.width;
    canvas.height = rect.height;
    
    const padding = 40;
    const chartWidth = canvas.width - padding * 2;
    const chartHeight = canvas.height - padding * 2;
    
    // 清空画布
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    
    if (data.prices.length === 0) return;
    
    const minPrice = Math.min(...data.prices);
    const maxPrice = Math.max(...data.prices);
    const priceRange = maxPrice - minPrice || 1;
    
    // 绘制坐标轴
    ctx.strokeStyle = "#ccc";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padding, padding);
    ctx.lineTo(padding, canvas.height - padding);
    ctx.lineTo(canvas.width - padding, canvas.height - padding);
    ctx.stroke();
    
    // 绘制价格线
    ctx.strokeStyle = "#e84a7c";
    ctx.lineWidth = 2;
    ctx.beginPath();
    
    data.prices.forEach((price, i) => {
      const x = padding + (i / (data.prices.length - 1)) * chartWidth;
      const y = canvas.height - padding - ((price - minPrice) / priceRange) * chartHeight;
      
      if (i === 0) {
        ctx.moveTo(x, y);
      } else {
        ctx.lineTo(x, y);
      }
    });
    
    ctx.stroke();
    
    // 绘制价格标签
    ctx.fillStyle = "#666";
    ctx.font = "12px sans-serif";
    ctx.textAlign = "right";
    
    // Y轴价格标签
    for (let i = 0; i <= 5; i++) {
      const price = minPrice + (priceRange * i / 5);
      const y = canvas.height - padding - (i / 5) * chartHeight;
      ctx.fillText(price.toFixed(2), padding - 5, y + 4);
    }
    
    // X轴日期标签（显示每隔几个日期）
    ctx.textAlign = "center";
    const step = Math.ceil(data.dates.length / 6);
    data.dates.forEach((date, i) => {
      if (i % step === 0 || i === data.dates.length - 1) {
        const x = padding + (i / (data.dates.length - 1)) * chartWidth;
        const dateStr = new Date(date).toLocaleDateString("zh-CN", { 
          month: "short", 
          day: "numeric" 
        });
        ctx.fillText(dateStr, x, canvas.height - padding + 20);
      }
    });
  }

  function openTutorial() {
    tutorialIndex = 0;
    els.tutorialOverlay.classList.remove("hidden");
    els.tutorialOverlay.setAttribute("aria-hidden", "false");
    renderTutorialStep();
  }

  function closeTutorial() {
    if (profile) {
      profile.tutorialShown = true;
      persist();
    }
    els.tutorialOverlay.classList.add("hidden");
    els.tutorialOverlay.setAttribute("aria-hidden", "true");
  }

  function renderTutorialStep() {
    const step = tutorialSteps[tutorialIndex];
    els.tutorialTitle.textContent = step.title;
    els.tutorialBody.innerHTML = step.html;
    els.tutorialNext.textContent =
      tutorialIndex >= tutorialSteps.length - 1 ? "开始交易" : "下一步";

    els.tutorialDots.innerHTML = "";
    for (let i = 0; i < tutorialSteps.length; i++) {
      const d = document.createElement("span");
      if (i === tutorialIndex) d.classList.add("active");
      els.tutorialDots.appendChild(d);
    }
  }

  function switchTab(name) {
    const tab = name === "ranking" || name === "watchlist" || name === "holdings" || name === "history" ? name : "trade";
    els.tabs.forEach((t) => {
      const on = t.getAttribute("data-tab") === tab;
      t.classList.toggle("active", on);
      t.setAttribute("aria-selected", on ? "true" : "false");
    });
    els.panelTrade.classList.toggle("active", tab === "trade");
    els.panelTrade.toggleAttribute("hidden", tab !== "trade");
    els.panelRanking.classList.toggle("active", tab === "ranking");
    els.panelRanking.toggleAttribute("hidden", tab !== "ranking");
    els.panelWatchlist.classList.toggle("active", tab === "watchlist");
    els.panelWatchlist.toggleAttribute("hidden", tab !== "watchlist");
    els.panelHoldings.classList.toggle("active", tab === "holdings");
    els.panelHoldings.toggleAttribute("hidden", tab !== "holdings");
    els.panelHistory.classList.toggle("active", tab === "history");
    els.panelHistory.toggleAttribute("hidden", tab !== "history");
    
    if (tab === "ranking") renderRanking("gainers");
    if (tab === "watchlist") renderWatchlist();
    if (tab === "holdings") {
      void refreshHoldingsView();
      renderAssetChart();
    }
    if (tab === "history") renderHistory();
  }

  function renderHistory() {
    if (!profile || !els.historyBody) return;
    const rows = profile.tradeHistory;
    if (!rows.length) {
      els.historyEmpty.classList.remove("hidden");
      els.historyTableWrap.classList.add("hidden");
      return;
    }
    els.historyEmpty.classList.add("hidden");
    els.historyTableWrap.classList.remove("hidden");
    els.historyBody.innerHTML = "";
    for (const r of rows) {
      const tr = document.createElement("tr");
      const sideLabel = r.side === "buy" ? "买入" : "卖出";
      let plCell = "<td class=\"muted-cell\">—</td>";
      if (r.side === "sell" && r.sellPL != null && isFinite(r.sellPL)) {
        const cls = r.sellPL >= 0 ? "positive" : "negative";
        const sign = r.sellPL >= 0 ? "+" : "";
        plCell =
          "<td class=\"" +
          cls +
          "\"><strong>" +
          sign +
          formatMoney(r.sellPL, "USD") +
          "</strong></td>";
      }
      tr.innerHTML =
        "<td><strong>" +
        escapeHtml(r.symbol) +
        "</strong></td>" +
        "<td>" +
        sideLabel +
        "</td>" +
        "<td>" +
        r.qty +
        "</td>" +
        "<td>" +
        formatMoney(r.price, "USD") +
        "</td>" +
        "<td>" +
        formatMoney(r.total, "USD") +
        "</td>" +
        "<td class=\"time-cell\">" +
        escapeHtml(formatDateTime(r.time)) +
        "</td>" +
        plCell;
      els.historyBody.appendChild(tr);
    }
  }

  function getQty() {
    const n = parseInt(String(els.tradeQty.value), 10);
    return isFinite(n) && n > 0 ? n : 0;
  }

  function doBuy() {
    if (!profile || !currentQuote) return;
    const qty = getQty();
    if (!qty) {
      setTradeMsg("请输入大于 0 的整数股数。", "err");
      return;
    }
    const cost = qty * currentQuote.price;
    if (cost > profile.balance + 1e-9) {
      setTradeMsg("余额不足，无法买入。", "err");
      return;
    }
    const sym = currentQuote.symbol;
    const pos = profile.positions[sym] || { shares: 0, avgCost: 0 };
    const newShares = pos.shares + qty;
    const newAvg = (pos.shares * pos.avgCost + qty * currentQuote.price) / newShares;
    profile.positions[sym] = { shares: newShares, avgCost: newAvg };
    profile.balance -= cost;
    appendTradeRecord({
      id: newTradeId(),
      symbol: sym,
      side: "buy",
      qty: qty,
      price: currentQuote.price,
      total: cost,
      time: new Date().toISOString(),
      sellPL: null,
    });
    renderBalance();
    updateAssetHistory();
    checkAchievements();
    setTradeMsg("买入成功：" + qty + " 股 " + sym + "，约 " + formatMoney(cost, currentQuote.currency) + "。", "ok");
  }

  function doSell() {
    if (!profile || !currentQuote) return;
    const qty = getQty();
    if (!qty) {
      setTradeMsg("请输入大于 0 的整数股数。", "err");
      return;
    }
    const sym = currentQuote.symbol;
    const pos = profile.positions[sym];
    if (!pos || pos.shares < qty) {
      setTradeMsg("持仓不足，无法卖出。", "err");
      return;
    }
    const sellPrice = currentQuote.price;
    const avgCostBefore = pos.avgCost;
    const sellPL = qty * (sellPrice - avgCostBefore);
    const proceeds = qty * sellPrice;
    const newShares = pos.shares - qty;
    if (newShares <= 0) delete profile.positions[sym];
    else profile.positions[sym] = { shares: newShares, avgCost: pos.avgCost };
    profile.balance += proceeds;
    appendTradeRecord({
      id: newTradeId(),
      symbol: sym,
      side: "sell",
      qty: qty,
      price: sellPrice,
      total: proceeds,
      time: new Date().toISOString(),
      sellPL: sellPL,
    });
    renderBalance();
    updateAssetHistory();
    checkAchievements();
    setTradeMsg("卖出成功：" + qty + " 股 " + sym + "，约 " + formatMoney(proceeds, currentQuote.currency) + "。", "ok");
  }

  async function refreshHoldingsView() {
    if (!profile) return;
    const symbols = Object.keys(profile.positions);
    if (symbols.length === 0) {
      els.holdingsEmpty.classList.remove("hidden");
      els.holdingsTableWrap.classList.add("hidden");
      els.holdingsMv.textContent = formatMoney(0, "USD");
      els.holdingsPl.textContent = formatMoney(0, "USD");
      return;
    }
    els.holdingsEmpty.classList.add("hidden");
    els.holdingsTableWrap.classList.remove("hidden");

    /** @type {Record<string, number>} */
    const prices = {};
    await Promise.all(
      symbols.map(async (s) => {
        try {
          const q = await fetchQuote(s, { includeMcap: false });
          prices[s] = q.price;
        } catch {
          prices[s] = NaN;
        }
      })
    );

    let totalMv = 0;
    let totalCost = 0;
    els.holdingsBody.innerHTML = "";

    for (const s of symbols) {
      const pos = profile.positions[s];
      const px = prices[s];
      const mv = isFinite(px) ? pos.shares * px : NaN;
      const cost = pos.shares * pos.avgCost;
      if (isFinite(mv)) totalMv += mv;
      totalCost += cost;

      const tr = document.createElement("tr");
      const pl = isFinite(mv) ? mv - cost : NaN;
      const plCls = !isFinite(pl) ? "" : pl >= 0 ? "positive" : "negative";

      tr.innerHTML =
        "<td><strong>" +
        escapeHtml(s) +
        "</strong></td>" +
        "<td>" +
        pos.shares +
        "</td>" +
        "<td>" +
        formatMoney(pos.avgCost, "USD") +
        "</td>" +
        "<td>" +
        (isFinite(px) ? formatMoney(px, "USD") : "—") +
        "</td>" +
        "<td>" +
        (isFinite(mv) ? formatMoney(mv, "USD") : "—") +
        "</td>" +
        "<td class=\"" +
        plCls +
        "\">" +
        (isFinite(pl) ? formatMoney(pl, "USD") : "—") +
        "</td>";
      els.holdingsBody.appendChild(tr);
    }

    const totalPl = totalMv - totalCost;
    els.holdingsMv.textContent = formatMoney(totalMv, "USD");
    els.holdingsPl.textContent = formatMoney(totalPl, "USD");
    els.holdingsPl.classList.remove("positive", "negative");
    if (isFinite(totalPl)) {
      els.holdingsPl.classList.add(totalPl >= 0 ? "positive" : "negative");
    }
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  /* --- Events --- */

  els.loginForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const trimmed = els.username.value.trim();
    const key = normUser(trimmed);
    if (!key) return;
    root = loadRoot();
    const existed = !!root.profiles[key];
    profile = getProfile(root, key);
    if (!existed || !profile.displayName)
      profile.displayName = (trimmed.slice(0, 32) || key).replace(/\s+/g, " ");
    activeUserKey = key;
    root.currentUser = key;
    persist();
    showApp();
    if (!profile.tutorialShown) openTutorial();
  });

  els.btnLogout.addEventListener("click", () => {
    root.currentUser = activeUserKey;
    persist();
    showLogin();
  });

  els.tabs.forEach((tab) => {
    tab.addEventListener("click", () => switchTab(tab.getAttribute("data-tab") || "trade"));
  });

  els.searchForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    els.searchError.classList.add("hidden");
    els.chartCard.classList.add("hidden"); // 隐藏图表
    const raw = els.symbolInput.value.trim();
    if (!raw) return;
    els.searchLoading.classList.remove("hidden");
    els.searchLoading.textContent = "正在努力加载中…";
    if (els.searchSubmit) els.searchSubmit.disabled = true;
    try {
      const q = await fetchQuote(raw);
      currentQuote = q;
      renderQuote(q);
      setTradeMsg("");
    } catch (err) {
      currentQuote = null;
      els.quoteCard.classList.add("hidden");
      els.chartCard.classList.add("hidden"); // 确保隐藏图表
      els.searchError.textContent =
        err && err.message ? err.message : "查询失败，请稍后重试或检查代码。";
      els.searchError.classList.remove("hidden");
    } finally {
      els.searchLoading.classList.add("hidden");
      if (els.searchSubmit) els.searchSubmit.disabled = false;
    }
  });

  if (els.btnHoldingsRefresh) els.btnHoldingsRefresh.addEventListener("click", async () => {
    if (!profile) return;
    const symbols = Object.keys(profile.positions);
    if (!symbols.length) {
      els.holdingsRefreshStatus.classList.remove("hidden");
      els.holdingsRefreshStatus.textContent = "暂无持仓，无需刷新。";
      setTimeout(() => els.holdingsRefreshStatus.classList.add("hidden"), 2000);
      return;
    }
    els.holdingsRefreshStatus.classList.remove("hidden");
    els.holdingsRefreshStatus.textContent = "正在刷新…";
    els.btnHoldingsRefresh.disabled = true;
    try {
      await refreshHoldingsView();
    } finally {
      els.holdingsRefreshStatus.classList.add("hidden");
      els.btnHoldingsRefresh.disabled = false;
    }
  });

  els.btnBuy.addEventListener("click", () => doBuy());
  els.btnSell.addEventListener("click", () => doSell());

  // 限价单事件
  if (els.btnAddLimit) {
    els.btnAddLimit.addEventListener("click", addLimitOrder);
  }

  // 涨跌幅排行标签事件
  document.querySelectorAll(".ranking-tab").forEach(tab => {
    tab.addEventListener("click", () => {
      const rankingType = tab.getAttribute("data-ranking");
      document.querySelectorAll(".ranking-tab").forEach(t => t.classList.remove("active"));
      tab.classList.add("active");
      renderRanking(rankingType);
    });
  });

  // 自选股按钮事件
  if (els.btnWatchlist) {
    els.btnWatchlist.addEventListener("click", () => {
      if (currentQuote) {
        toggleWatchlist(currentQuote.symbol);
      }
    });
  }

  // 股票详情模态框事件
  if (els.btnCloseDetail) {
    els.btnCloseDetail.addEventListener("click", closeStockDetail);
  }

  // 点击模态框外部关闭
  if (els.stockDetailOverlay) {
    els.stockDetailOverlay.addEventListener("click", (e) => {
      if (e.target === els.stockDetailOverlay) {
        closeStockDetail();
      }
    });
  }

  // 股票代码点击事件（显示详情）
  if (els.quoteSymbol) {
    els.quoteSymbol.addEventListener("click", () => {
      if (currentQuote) {
        showStockDetail(currentQuote.symbol);
      }
    });
    els.quoteSymbol.style.cursor = "pointer";
    els.quoteSymbol.style.color = "var(--accent)";
  }

  // 设置按钮事件
  if (els.btnSettings) {
    els.btnSettings.addEventListener("click", showResetModal);
  }

  // 徽章系统事件
  if (els.btnBadges) {
    els.btnBadges.addEventListener("click", showBadgesModal);
  }

  if (els.btnCloseBadges) {
    els.btnCloseBadges.addEventListener("click", closeBadgesModal);
  }

  if (els.btnGenerateShare) {
    els.btnGenerateShare.addEventListener("click", generateShareImage);
  }

  // 重置账户事件
  if (els.btnCloseReset) {
    els.btnCloseReset.addEventListener("click", closeResetModal);
  }

  if (els.btnCancelReset) {
    els.btnCancelReset.addEventListener("click", closeResetModal);
  }

  if (els.resetConfirmInput) {
    els.resetConfirmInput.addEventListener("input", (e) => {
      const value = e.target.value.trim();
      els.btnConfirmReset.disabled = value !== "RESET";
    });
  }

  if (els.btnConfirmReset) {
    els.btnConfirmReset.addEventListener("click", resetAccount);
  }

  // 分享图事件
  if (els.btnCloseShare) {
    els.btnCloseShare.addEventListener("click", closeShareModal);
  }

  if (els.btnDownloadShare) {
    els.btnDownloadShare.addEventListener("click", downloadShareImage);
  }

  // 点击模态框外部关闭
  if (els.badgesOverlay) {
    els.badgesOverlay.addEventListener("click", (e) => {
      if (e.target === els.badgesOverlay) {
        closeBadgesModal();
      }
    });
  }

  if (els.resetOverlay) {
    els.resetOverlay.addEventListener("click", (e) => {
      if (e.target === els.resetOverlay) {
        closeResetModal();
      }
    });
  }

  if (els.shareOverlay) {
    els.shareOverlay.addEventListener("click", (e) => {
      if (e.target === els.shareOverlay) {
        closeShareModal();
      }
    });
  }

  els.tutorialSkip.addEventListener("click", () => closeTutorial());
  els.tutorialNext.addEventListener("click", () => {
    if (tutorialIndex >= tutorialSteps.length - 1) {
      closeTutorial();
      return;
    }
    tutorialIndex += 1;
    renderTutorialStep();
  });

  /* Boot: restore session */
  (function boot() {
    root = loadRoot();
    if (root.currentUser && root.profiles[root.currentUser]) {
      activeUserKey = root.currentUser;
      profile = getProfile(root, activeUserKey);
      
      // 初始化成就系统
      initializeAchievements();
      updateBadgeCount();
      
      // 初始化资产历史记录（如果为空）
      if (profile.assetHistory.length === 0) {
        updateAssetHistory();
      }
      
      persist();
      showApp();
      if (!profile.tutorialShown) openTutorial();
      
      // 初始化限价单显示
      renderLimitOrders();
      
      // 启动限价单检查定时器（每30秒检查一次）
      setInterval(() => {
        if (profile && profile.limitOrders.length > 0) {
          checkLimitOrders();
        }
      }, 30000);
    } else {
      showLogin();
    }
    
    // 生成热门股票按钮
    generateHotStockButtons();
    
    // 加载市场指数数据
    fetchMarketIndices();
    
    // 启动市场指数和热门股票定时更新（每5分钟更新一次）
    setInterval(() => {
      fetchMarketIndices();
      updateHotStocksChanges();
    }, 300000);
  })();
})();
