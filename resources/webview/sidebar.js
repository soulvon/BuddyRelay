(function () {
  'use strict';

  // ── [1] I18n, Icons & State ───────────────────────────────────────────────
  const __I18N__ = window.__I18N__ || {};
  function t(key) {
    let s = (__I18N__ && __I18N__[key] !== undefined) ? __I18N__[key] : key;
    for (let i = 1; i < arguments.length; i++) s = s.split('{' + (i - 1) + '}').join(String(arguments[i]));
    return s;
  }

  const vscode = acquireVsCodeApi();
  const savedState = vscode.getState() || {};
  const $ = (id) => document.getElementById(id);
  const saveStatePatch = (patch) => { const st = Object.assign(vscode.getState() || {}, patch); vscode.setState(st); };

  const ICONS = {
    tok: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3v18h18"/><rect x="7" y="12" width="3" height="6" rx="0.5"/><rect x="12" y="8" width="3" height="10" rx="0.5"/><rect x="17" y="5" width="3" height="13" rx="0.5"/></svg>',
    edit: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>',
    refresh: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/></svg>',
    trash: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>',
    check: '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
    caret: '<svg class="usage-group-caret" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>',
    toastOk: '<svg class="toast-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M3 8l3 3 7-7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    toastErr: '<svg class="toast-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2"><circle cx="8" cy="8" r="6.5"/><line x1="8" y1="5" x2="8" y2="9" stroke-linecap="round"/><circle cx="8" cy="11.5" r="0.6" fill="currentColor"/></svg>'
  };
  const PALETTE = ['#10b981', '#3b82f6', '#06b6d4', '#f59e0b', '#64748b'];

  let currentAccounts = [];
  let accountById = new Map();
  let currentLockedUids = [];
  let currentSettings = {};
  let privacyMode = savedState.privacyMode === true;
  let activeTag = savedState.activeTag || 'all';
  let sortBy = savedState.sortBy || 'default';
  let searchQuery = '';

  let switchingId = '';
  let switchElapsed = 0;
  let _switchTimeout = null;
  let _switchTicker = null;
  let checkingId = '';
  let _checkinFallback = 0;
  const refreshingIds = new Set();
  let _refreshAllFallback = 0;
  const acceptingTaskCodes = new Map();

  let lastCardsFingerprint = '';
  let lastCooldownEvents = null;
  let lastCooldownSig = '';
  let lastCooldownEventsError = '';
  let lastUsageRecords = [];
  let lastUsageSummary = null;
  let lastUsageFingerprint = '';
  let usageRefreshLockTs = 0;
  const usageOpenState = new Map();

  let lastModelStats = null;
  let modelStatsDays = 7;
  let modelStatsAccount = 'all';
  let modelStatsModel = 'all';
  let modelStatsSyncRequested = false;
  let modelStatsFingerprint = '';

  let activeUsageTab = 'model';
  let lastTokenLedger = null;
  let tokenRange = 'today';
  let tokenMode = 'total';
  let tokenAccountFilter = 'all';
  let tokenSourceFilter = 'all';
  let tokenStatsFingerprint = '';

  let currentTasks = [];
  let viewingAccountId = null;
  let editingMetaAccountId = '';
  const selectedAccountIds = new Set(
    Array.isArray(savedState.taskSelection) ? savedState.taskSelection.filter((id) => typeof id === 'string' && id) : []
  );

  function persistTaskSelection() {
    const st = vscode.getState() || {};
    st.taskSelection = Array.from(selectedAccountIds);
    vscode.setState(st);
  }

  // ── [2] Escaping, Masking & Formatters ────────────────────────────────────
  const escHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const escAttr = escHtml;
  const pad2 = (n) => String(n).padStart(2, '0');

  function maskEmail(email) {
    const str = String(email || '');
    const at = str.indexOf('@');
    if (at < 0) return str;
    const u = str.slice(0, at);
    return (u.length <= 2 ? (u[0] || '*') : u.slice(0, 2)) + '***@***';
  }

  function maskName(name) {
    if (!name) return t('common.unknown');
    if (!privacyMode) return name;
    const str = String(name);
    if (/^1\d{10}$/.test(str)) return str.slice(0, 3) + '****' + str.slice(7);
    if (str.includes('@')) return maskEmail(str);
    if (str.length === 2) return str[0] + '*';
    if (str.length === 3) return str[0] + '**';
    return str.length > 3 ? str[0] + '***' + str.slice(-1) : str;
  }

  function maskUid(uid) {
    if (!uid) return '—';
    const str = String(uid);
    return privacyMode ? str.slice(0, 4) + '****' + str.slice(-2) : str.slice(0, 8) + '...' + str.slice(-4);
  }

  function fmtNum(n) {
    const v = Number(n || 0);
    return Number.isInteger(v) ? String(v) : String(Math.round(v * 100) / 100);
  }

  function fmtCompactTok(n) {
    const v = Number(n || 0);
    if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B tok';
    if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M tok';
    if (v >= 1e3) return (v / 1e3).toFixed(1) + 'K tok';
    return Math.round(v) + ' tok';
  }

  function fmtUsd(n) {
    const v = Number(n || 0);
    if (v <= 0) return '$0.00';
    if (v < 0.01) return '<$0.01';
    return '$' + v.toFixed(v < 100 ? 2 : 1);
  }

  function fmtCooldownTime(ts) {
    const d = new Date(ts);
    return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function fmtDateCN(ts) {
    const raw = Number(ts || 0);
    if (!Number.isFinite(raw) || raw <= 0) return '';
    const d = new Date((raw < 1e12 ? raw * 1000 : raw) + 8 * 3600000);
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
  }

  const isEntAccount = (acc) => Boolean(acc && (acc.enterpriseId || ['enterprise', 'ultimate', 'exclusive'].includes(String(acc.paymentType || '').toLowerCase())));
  const isLowQuotaAccount = (acc) => Boolean(acc && !acc.quotaUnlimited && (isEntAccount(acc)
    ? (acc.basePackage && acc.basePackage.total > 0 && acc.basePackage.percent <= 30)
    : (acc.activityPackage && acc.activityPackage.percent <= 30)));
  const getAccountOriginName = (acc) => (acc && (acc.nickname || acc.email)) || '';
  function getAccountRawName(acc) {
    const custom = acc && acc.displayName ? String(acc.displayName).trim() : '';
    return custom || getAccountOriginName(acc);
  }
  const levelClass = (percent, remain) => (remain <= 0 || percent <= 10 ? 'is-danger' : percent <= 30 ? 'is-warn' : 'is-ok');

  function safeRender(panelName, containerEl, fn) {
    try { fn(); }
    catch (err) {
      console.error('[BuddyRelay][Render:' + panelName + ']', err);
      if (containerEl) containerEl.innerHTML = '<div class="panel-error-fallback">' + escHtml(t('err.unknownError')) + '</div>';
    }
  }

  // ── [3] Core DOM References (declared before event binding for TDZ safety) ─
  const appRoot = document.getElementById('appRoot') || document.querySelector('.app');
  const btnBatchCheckin = document.getElementById('btnBatchCheckin');
  const refreshAllBtn = document.getElementById('refreshAllBtn');
  const privacyModeBtn = document.getElementById('privacyModeBtn');
  const searchInput = document.getElementById('searchInput');
  const searchClear = document.getElementById('searchClear');
  const sortSelect = document.getElementById('sortSelect');
  const filterTrigger = document.getElementById('filterTrigger');
  const filterDropdown = document.getElementById('filterDropdown');
  const filterWrap = document.getElementById('filterWrap');
  const filterOptions = document.getElementById('filterOptions');
  const tagList = document.getElementById('tagList');
  const accountGrid = document.getElementById('accountGrid');
  const emptyState = document.getElementById('emptyState');

  const settingsModalOverlay = document.getElementById('settingsModalOverlay');
  const addAccountOverlay = document.getElementById('addAccountOverlay');
  const btnGrowthTasks = document.getElementById('btnGrowthTasks');
  const taskModalOverlay = document.getElementById('taskModalOverlay');
  const btnTaskRefresh = document.getElementById('btnTaskRefresh');
  const taskListEl = document.getElementById('taskList');
  const taskAccountBar = document.getElementById('taskAccountBar');
  const taskAccountDrawer = document.getElementById('taskAccountDrawer');
  const taskAccountSummary = document.getElementById('taskAccountSummary');
  const taskAcctList = document.getElementById('taskAcctList');
  const taskSelAll = document.getElementById('taskSelAll');
  const taskProgressOverlay = document.getElementById('taskProgressOverlay');
  const taskProgressStage = document.getElementById('taskProgressStage');
  const taskResultStage = document.getElementById('taskResultStage');
  const usageModalOverlay = document.getElementById('usageModalOverlay');
  const usageModalTabs = document.getElementById('usageModalTabs');
  const tokenStatsRange = document.getElementById('tokenStatsRange');
  const tokenStatsMode = document.getElementById('tokenStatsMode');
  const tokenStatsAccount = document.getElementById('tokenStatsAccount');
  const tokenStatsSource = document.getElementById('tokenStatsSource');
  const tokenStatsBody = document.getElementById('tokenStatsBody');
  const restartModalOverlay = document.getElementById('restartModalOverlay');
  const exportModalOverlay = document.getElementById('exportModalOverlay');
  const editMetaModalOverlay = document.getElementById('editMetaModalOverlay');
  const editMetaDisplayName = document.getElementById('editMetaDisplayName');
  const editMetaTags = document.getElementById('editMetaTags');
  const editMetaNotes = document.getElementById('editMetaNotes');

  // ── [4] Modal Lifecycle, Backdrop Binding & Toast System ──────────────────
  let lastFocusedElement = null;
  const hasOpenModals = () => Boolean(document.querySelector('.modal-overlay:not([hidden])'));

  function openModal(overlay, initialFocusEl) {
    if (!overlay) return;
    if (!hasOpenModals()) {
      lastFocusedElement = document.activeElement;
      if (appRoot) { appRoot.inert = true; appRoot.setAttribute('aria-hidden', 'true'); }
    }
    overlay.hidden = false;
    setTimeout(() => {
      const target = initialFocusEl || overlay.querySelector('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])');
      if (target && typeof target.focus === 'function') target.focus();
    }, 0);
  }

  function closeModal(overlay) {
    if (!overlay) return;
    overlay.hidden = true;
    if (!hasOpenModals()) {
      if (appRoot) { appRoot.inert = false; appRoot.removeAttribute('aria-hidden'); }
      if (lastFocusedElement && typeof lastFocusedElement.focus === 'function' && lastFocusedElement.isConnected) lastFocusedElement.focus();
      lastFocusedElement = null;
    }
  }

  function bindModalClose(overlay, closeIds, closeFn) {
    const fn = closeFn || (() => closeModal(overlay));
    closeIds.forEach((id) => $(id)?.addEventListener('click', fn));
    if (overlay) overlay.addEventListener('click', (e) => { if (e.target === overlay) fn(); });
  }

  function setSheetBodyClass(cls, open) {
    document.documentElement.classList.toggle(cls, open);
    document.body.classList.toggle(cls, open);
  }

  const _toastByKey = new Map();
  function removeToast(toast, immediate = false) {
    if (!toast || !toast.parentNode) return;
    if (toast._hideTimer) clearTimeout(toast._hideTimer);
    if (toast.dataset?.toastKey && _toastByKey.get(toast.dataset.toastKey) === toast) _toastByKey.delete(toast.dataset.toastKey);
    if (immediate) { toast.remove(); return; }
    toast.classList.remove('toast-in');
    toast.classList.add('toast-out');
    setTimeout(() => { if (toast.parentNode) toast.remove(); }, 220);
  }

  function removeToastByKey(key) {
    const existing = _toastByKey.get(key);
    if (existing) removeToast(existing);
    _toastByKey.delete(key);
  }

  function createToast(msg, type, key, detail = '') {
    const container = $('toastContainer');
    if (!container) return null;
    if (key && _toastByKey.has(key)) removeToast(_toastByKey.get(key), true);

    const toast = document.createElement('div');
    toast.className = 'toast toast-' + type;
    if (key) toast.dataset.toastKey = key;

    const iconHtml = type === 'loading' ? '<span class="toast-spinner"></span>' : (type === 'success' ? ICONS.toastOk : ICONS.toastErr);
    const closeBtn = '<button type="button" class="toast-close" aria-label="' + escAttr(t('common.close')) + '">&times;</button>';

    if (detail) {
      toast.classList.add('toast-with-actions');
      toast.innerHTML = '<div class="toast-main">' + iconHtml + '<span class="toast-msg">' + escHtml(msg) + '</span>' + closeBtn + '</div>'
        + '<div class="toast-acts"><button type="button" class="toast-act" data-act="copy">' + escHtml(t('err.copyDetail')) + '</button>'
        + '<button type="button" class="toast-act" data-act="report">' + escHtml(t('err.reportIssue')) + '</button></div>';
      const copyBtn = toast.querySelector('.toast-act[data-act="copy"]');
      const copyLabel = copyBtn.textContent;
      copyBtn.addEventListener('click', () => {
        if (copyBtn.disabled) return;
        vscode.postMessage({ command: 'copyText', text: detail });
        copyBtn.textContent = t('err.copied');
        copyBtn.disabled = true;
        setTimeout(() => { if (copyBtn.isConnected) { copyBtn.textContent = copyLabel; copyBtn.disabled = false; } }, 1500);
      });
      toast.querySelector('.toast-act[data-act="report"]').addEventListener('click', () => vscode.postMessage({ command: 'reportIssue', text: detail }));
    } else {
      toast.innerHTML = iconHtml + '<span class="toast-msg">' + escHtml(msg) + '</span>' + closeBtn;
    }

    toast.querySelector('.toast-close').addEventListener('click', () => removeToast(toast));
    container.appendChild(toast);
    if (key) _toastByKey.set(key, toast);
    while (container.children.length > 4) {
      const victim = Array.from(container.children).find((el) => el !== toast && !el.classList.contains('toast-error') && !el.classList.contains('toast-with-actions')) || container.firstElementChild;
      removeToast(victim, true);
    }
    requestAnimationFrame(() => toast.classList.add('toast-in'));
    return toast;
  }

  function sanitizeToastText(text) {
    const raw = String(text ?? '');
    if (!privacyMode) return raw;
    let out = raw.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (m) => maskEmail(m));
    for (const acc of currentAccounts) {
      for (const [val, minLen, maskFn] of [
        [acc.displayName, 2, maskName], [acc.nickname, 2, maskName],
        [acc.email, 4, maskName], [acc.uid, 6, maskUid]
      ]) {
        const s = val && String(val).trim();
        if (s && s.length >= minLen && out.includes(s)) out = out.split(s).join(maskFn(s));
      }
    }
    return out;
  }

  function showToast(msg, type = 'success', ttl = 2200, key = '', detail = '') {
    const toast = createToast(sanitizeToastText(msg), type, key, detail);
    if (toast && ttl > 0) {
      if (toast._hideTimer) clearTimeout(toast._hideTimer);
      toast._hideTimer = setTimeout(() => removeToast(toast), ttl);
    }
  }

  function showConfirm(message, title = t('ui.confirmTitle'), okText = t('common.ok'), isDanger = false) {
    return new Promise((resolve) => {
      const overlay = $('confirmOverlay');
      const okBtn = $('confirmOk');
      const cancelBtn = $('confirmCancel');
      const closeBtn = $('confirmClose');
      if (!overlay) { resolve(false); return; }
      if ($('confirmTitle')) $('confirmTitle').textContent = title;
      if ($('confirmMsg')) $('confirmMsg').textContent = message;
      if (okBtn) {
        okBtn.textContent = okText;
        okBtn.style.background = isDanger ? 'var(--gh-red, #ef4444)' : 'var(--ac-blue, #3b82f6)';
      }
      const cleanup = (result) => {
        okBtn?.removeEventListener('click', onOk);
        cancelBtn?.removeEventListener('click', onCancel);
        closeBtn?.removeEventListener('click', onCancel);
        overlay.removeEventListener('click', onBackdrop);
        overlay._cancelConfirm = null;
        closeModal(overlay);
        resolve(result);
      };
      const onOk = () => cleanup(true);
      const onCancel = () => cleanup(false);
      const onBackdrop = (e) => { if (e.target === overlay) cleanup(false); };
      overlay._cancelConfirm = onCancel;
      okBtn?.addEventListener('click', onOk);
      cancelBtn?.addEventListener('click', onCancel);
      closeBtn?.addEventListener('click', onCancel);
      overlay.addEventListener('click', onBackdrop);
      openModal(overlay, cancelBtn);
    });
  }

  // ── [5] Settings (Table-Driven), Add Account, Export, Restart & Edit Meta ─
  function readClampedInt(el, fallback, min, max) {
    const parsed = Number.parseInt(el && el.value, 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, parsed));
  }

  const SETTINGS_SPEC = [
    { key: 'autoCheckin', id: 'setCheckinEnabled', type: 'bool', def: true },
    { key: 'dailyTime', id: 'setDailyTime', type: 'time', def: '00:10' },
    { key: 'randomJitterMinutes', id: 'setRandomJitter', type: 'int', def: 30, min: 0, max: 180 },
    { key: 'perAccountDelaySeconds', id: 'setPerAccountDelay', type: 'int', def: 15, min: 1, max: 60 },
    { key: 'refreshIntervalMinutes', id: 'setRefreshInterval', type: 'int', def: 15, min: 5, max: 120 },
    { key: 'growthTasksAutoAfterCheckin', id: 'setGrowthAfterCheckin', type: 'bool', def: true },
    { key: 'startupMakeup', id: 'setStartupMakeup', type: 'bool', def: true },
    { key: 'autoUseMakeupCard', id: 'setAutoUseMakeupCard', type: 'bool', def: true },
    { key: 'autoSwitchEnabled', id: 'setAutoSwitchEnabled', type: 'bool', def: true },
    { key: 'quotaThresholdPercent', id: 'setQuotaThreshold', type: 'int', def: 10, min: 0, max: 90 },
    { key: 'autoSwitchStrategy', id: 'setAutoSwitchStrategy', type: 'str', def: 'highest_quota' },
    { key: 'cooldownMinutes', id: 'setCooldownMinutes', type: 'int', def: 5, min: 1, max: 60 },
    { key: 'autoSwitchOn429', id: 'setAutoSwitchOn429', type: 'bool', def: true },
    { key: 'autoSwitchNotify', id: 'setAutoSwitchNotify', type: 'bool', def: true },
    { key: 'privacyModeDefault', id: 'setPrivacyModeDefault', type: 'bool', def: false },
    { key: 'updateAutoCheck', id: 'setUpdateAutoCheck', type: 'bool', def: true },
    { key: 'updateAutoInstall', id: 'setUpdateAutoInstall', type: 'bool', def: true },
    { key: 'locale', id: 'setLocale', type: 'str', def: 'auto' }
  ];

  function populateSettingsForm(cfg = {}) {
    for (const f of SETTINGS_SPEC) {
      const el = $(f.id);
      if (!el) continue;
      if (f.type === 'bool') el.checked = f.def ? cfg[f.key] !== false : cfg[f.key] === true;
      else if (f.type === 'int') el.value = cfg[f.key] != null ? cfg[f.key] : f.def;
      else el.value = cfg[f.key] || f.def;
    }
  }

  function openSettingsModal() {
    if (!settingsModalOverlay) return;
    setSheetBodyClass('settings-modal-open', true);
    populateSettingsForm(currentSettings);
    openModal(settingsModalOverlay, $('settingsModalClose'));
  }
  function closeSettingsModal() { setSheetBodyClass('settings-modal-open', false); closeModal(settingsModalOverlay); }

  $('btnSettings')?.addEventListener('click', openSettingsModal);
  bindModalClose(settingsModalOverlay, ['settingsModalClose', 'btnSettingsCancel'], closeSettingsModal);
  $('btnSettingsReset')?.addEventListener('click', () => populateSettingsForm(Object.fromEntries(SETTINGS_SPEC.map((f) => [f.key, f.def]))));
  $('btnSettingsSave')?.addEventListener('click', () => {
    const timeEl = $('setDailyTime');
    const timeMatch = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec((timeEl?.value || '').trim() || '00:10');
    if (!timeMatch) { showToast(t('js.invalidDailyTime'), 'error', 10000); timeEl?.focus(); return; }
    const s = {};
    for (const f of SETTINGS_SPEC) {
      const el = $(f.id);
      if (f.type === 'bool') s[f.key] = Boolean(el?.checked);
      else if (f.type === 'time') s[f.key] = timeMatch[1].padStart(2, '0') + ':' + timeMatch[2];
      else if (f.type === 'int') s[f.key] = readClampedInt(el, f.def, f.min, f.max);
      else s[f.key] = el?.value || f.def;
    }
    currentSettings = s;
    vscode.postMessage({ command: 'saveSettings', settings: s });
    closeSettingsModal();
  });

  const ADD_TABS = [['oauth', 'addTabOauth'], ['cockpit', 'addTabCockpit'], ['local', 'addTabLocal'], ['json', 'addTabJson']];
  function switchAddTab(tab) {
    document.querySelectorAll('.add-tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    ADD_TABS.forEach(([key, elId]) => { const el = $(elId); if (el) el.hidden = tab !== key; });
  }
  let oauthPolling = false;
  let oauthUrl = '';
  const oauthLinkBlock = $('oauthLinkBlock');
  const oauthLinkUrl = $('oauthLinkUrl');
  const oauthLinkMeta = $('oauthLinkMeta');
  const oauthStatus = $('oauthStatus');
  const oauthStatusText = $('oauthStatusText');
  const oauthStatusHint = $('oauthStatusHint');
  const btnOpenOAuth = $('btnOpenOAuth');

  function resetOAuthUi() {
    oauthPolling = false;
    oauthUrl = '';
    if (oauthLinkBlock) oauthLinkBlock.hidden = true;
    if (oauthLinkUrl) { oauthLinkUrl.textContent = ''; oauthLinkUrl.removeAttribute('title'); }
    if (oauthLinkMeta) oauthLinkMeta.textContent = '';
    if (oauthStatus) oauthStatus.hidden = true;
    if (oauthStatusHint) oauthStatusHint.hidden = true;
    if (btnOpenOAuth) btnOpenOAuth.hidden = true;
    const startBtn = $('btnStartOAuth');
    if (startBtn) { startBtn.hidden = true; startBtn.disabled = false; }
  }
  function beginOAuthFlow() {
    resetOAuthUi();
    oauthPolling = true;
    if (oauthStatus) oauthStatus.hidden = false;
    if (oauthStatusText) oauthStatusText.textContent = t('ui.oauthLinkGenerating');
    vscode.postMessage({ command: 'oauthBegin' });
  }
  function applyOAuthSession(data) {
    oauthPolling = true;
    oauthUrl = String(data.authUrl || '');
    if (oauthLinkBlock) oauthLinkBlock.hidden = !oauthUrl;
    if (oauthLinkUrl) { oauthLinkUrl.textContent = oauthUrl; if (oauthUrl) oauthLinkUrl.title = oauthUrl; }
    if (oauthLinkMeta) oauthLinkMeta.textContent = oauthUrl ? t('ui.oauthLinkMeta', data.timeoutSec || 120, data.intervalSec || 1.5) : '';
    if (oauthStatus) oauthStatus.hidden = false;
    if (oauthStatusText) oauthStatusText.textContent = t('ui.oauthWaiting');
    if (oauthStatusHint) oauthStatusHint.hidden = !oauthUrl;
    if (btnOpenOAuth) btnOpenOAuth.hidden = !oauthUrl;
    const startBtn = $('btnStartOAuth');
    if (startBtn) startBtn.hidden = true;
  }
  function failOAuthFlow() {
    resetOAuthUi();
    const startBtn = $('btnStartOAuth');
    if (startBtn) { startBtn.hidden = false; startBtn.disabled = false; }
  }
  function cancelOAuthFlow() {
    if (oauthPolling) vscode.postMessage({ command: 'oauthCancel' });
    resetOAuthUi();
  }
  const openAddModal = () => { switchAddTab('oauth'); openModal(addAccountOverlay, $('addAccountClose')); beginOAuthFlow(); };
  const closeAddModal = () => { cancelOAuthFlow(); closeModal(addAccountOverlay); };

  document.querySelectorAll('.add-tab').forEach((b) => b.addEventListener('click', () => switchAddTab(b.dataset.tab)));
  bindModalClose(addAccountOverlay, ['addAccountClose'], closeAddModal);
  $('btnAddOAuth')?.addEventListener('click', openAddModal);
  $('btnEmptyAddAccount')?.addEventListener('click', openAddModal);
  $('btnStartOAuth')?.addEventListener('click', () => beginOAuthFlow());
  $('btnOpenOAuth')?.addEventListener('click', () => { if (oauthUrl) vscode.postMessage({ command: 'oauthOpenBrowser' }); });
  $('btnOAuthCopy')?.addEventListener('click', () => {
    if (!oauthUrl) return;
    vscode.postMessage({ command: 'copyText', text: oauthUrl });
    showToast(t('ui.oauthLinkCopied'), 'success', 1800, 'oauth-link-copy');
  });
  $('btnStartCockpitImport')?.addEventListener('click', () => vscode.postMessage({ command: 'importCockpit' }));
  $('btnImportLocal')?.addEventListener('click', () => vscode.postMessage({ command: 'importLocal' }));
  $('btnImportJson')?.addEventListener('click', () => vscode.postMessage({ command: 'importJson', text: $('importJsonText').value }));
  $('btnImportAccountsFile')?.addEventListener('click', () => { vscode.postMessage({ command: 'importAccountsFile' }); closeAddModal(); });

  const btnManualCheckUpdate = $('btnManualCheckUpdate');
  btnManualCheckUpdate?.addEventListener('click', () => {
    btnManualCheckUpdate.disabled = true;
    btnManualCheckUpdate.textContent = t('js.checkingLabel');
    vscode.postMessage({ command: 'checkUpdate' });
    setTimeout(() => { btnManualCheckUpdate.disabled = false; btnManualCheckUpdate.textContent = t('ui.checkUpdateBtn'); }, 3000);
  });

  function stopRefreshAllSpin() {
    if (_refreshAllFallback) { clearTimeout(_refreshAllFallback); _refreshAllFallback = 0; }
    if (refreshAllBtn) { refreshAllBtn.classList.remove('is-spinning'); refreshAllBtn.disabled = false; }
  }
  btnBatchCheckin.addEventListener('click', () => vscode.postMessage({ command: 'batchCheckin' }));
  refreshAllBtn.addEventListener('click', () => {
    if (refreshAllBtn.disabled) return;
    refreshAllBtn.classList.add('is-spinning');
    refreshAllBtn.disabled = true;
    if (_refreshAllFallback) clearTimeout(_refreshAllFallback);
    _refreshAllFallback = setTimeout(stopRefreshAllSpin, 30000);
    vscode.postMessage({ command: 'refreshStatus' });
  });

  const btnDoctor = $('btnDoctor');
  btnDoctor?.addEventListener('click', () => {
    if (btnDoctor.disabled) return;
    btnDoctor.disabled = true;
    setTimeout(() => { btnDoctor.disabled = false; }, 1200);
    vscode.postMessage({ command: 'runDoctor' });
  });

  $('btnExportPool')?.addEventListener('click', () => openModal(exportModalOverlay, $('btnExportFull')));
  bindModalClose(exportModalOverlay, ['exportModalClose']);
  $('btnExportFull')?.addEventListener('click', () => { closeModal(exportModalOverlay); vscode.postMessage({ command: 'exportAccounts', mode: 'full' }); });
  $('btnExportMasked')?.addEventListener('click', () => { closeModal(exportModalOverlay); vscode.postMessage({ command: 'exportAccounts', mode: 'masked' }); });

  const restartNowBtn = $('restartNowBtn');
  restartNowBtn?.addEventListener('click', () => {
    restartNowBtn.disabled = true;
    restartNowBtn.textContent = t('ui.restarting');
    vscode.postMessage({ command: 'restartApp' });
    setTimeout(() => {
      if (restartModalOverlay && !restartModalOverlay.hidden) { restartNowBtn.disabled = false; restartNowBtn.textContent = t('ui.restartNow'); }
    }, 8000);
  });
  bindModalClose(restartModalOverlay, ['restartLaterBtn', 'restartModalClose']);

  function submitEditMeta() {
    if (!editingMetaAccountId) return;
    const displayName = editMetaDisplayName ? editMetaDisplayName.value.trim() : '';
    const notes = editMetaNotes.value.trim();
    const tags = editMetaTags.value.trim().split(/\s+/).filter(Boolean);
    vscode.postMessage({ command: 'updateAccountMeta', accountId: editingMetaAccountId, displayName, notes, tags });
    closeModal(editMetaModalOverlay);
  }
  window.onEditMeta = function (id) {
    editingMetaAccountId = id;
    const acc = accountById.get(id);
    if (!acc) return;
    const originName = getAccountOriginName(acc);
    $('editMetaAccountName').textContent = privacyMode ? maskName(originName) : originName;
    if (editMetaDisplayName) editMetaDisplayName.value = acc.displayName || '';
    editMetaTags.value = Array.isArray(acc.tags) ? acc.tags.join(' ') : '';
    editMetaNotes.value = acc.notes || '';
    openModal(editMetaModalOverlay, editMetaDisplayName || editMetaTags);
  };
  bindModalClose(editMetaModalOverlay, ['editMetaClose', 'editMetaCancel']);
  $('editMetaSave')?.addEventListener('click', submitEditMeta);
  if (editMetaDisplayName) editMetaDisplayName.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); submitEditMeta(); } });
  if (editMetaTags) editMetaTags.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); submitEditMeta(); } });

  // ── [6] Privacy Mode ──────────────────────────────────────────────────────
  function updatePrivacyUi() {
    if (!privacyModeBtn) return;
    privacyModeBtn.classList.toggle('is-privacy', privacyMode);
    const titleText = privacyMode ? t('ui.privacyTitleOn') : t('ui.privacyTitleOff');
    privacyModeBtn.title = titleText;
    privacyModeBtn.setAttribute('aria-label', titleText);
    const eye = privacyModeBtn.querySelector('.privacy-eye');
    const eyeOff = privacyModeBtn.querySelector('.privacy-eye-off');
    if (eye) eye.toggleAttribute('hidden', privacyMode);
    if (eyeOff) eyeOff.toggleAttribute('hidden', !privacyMode);
    if (editingMetaAccountId && editMetaModalOverlay && !editMetaModalOverlay.hidden) {
      const acc = accountById.get(editingMetaAccountId);
      if (acc) $('editMetaAccountName').textContent = maskName(getAccountOriginName(acc));
    }
    if (lastUsageRecords.length) safeRender('usage', $('usageRecordsList'), () => renderUsageRecords(lastUsageRecords, lastUsageSummary));
  }

  privacyModeBtn.addEventListener('click', () => {
    privacyMode = !privacyMode;
    saveStatePatch({ privacyMode });
    updatePrivacyUi();
    renderCards();
    renderAcctChips();
    vscode.postMessage({ command: 'togglePrivacyMode', enabled: privacyMode });
  });
  updatePrivacyUi();

  // ── [7] Search, Sort, Tags & Filter ───────────────────────────────────────
  if (sortSelect) {
    sortSelect.value = sortBy;
    sortSelect.addEventListener('change', () => {
      sortBy = sortSelect.value || 'default';
      saveStatePatch({ sortBy });
      renderCards();
    });
  }

  function clearSearchInput() { searchInput.value = ''; searchQuery = ''; searchClear.hidden = true; renderCards(); }
  searchInput.addEventListener('input', () => { searchQuery = searchInput.value.trim().toLowerCase(); searchClear.hidden = !searchQuery; renderCards(); });
  searchInput.addEventListener('keydown', (e) => { if (e.key === 'Escape' && searchInput.value) { e.stopPropagation(); clearSearchInput(); } });
  searchClear.addEventListener('click', clearSearchInput);

  const SYSTEM_TAG_DEFS = [
    { key: 'all', label: t('js.tagAll') },
    { key: 'checked', label: t('js.tagChecked') },
    { key: 'unchecked', label: t('js.tagUnchecked') },
    { key: 'low', label: t('js.tagLow') }
  ];

  function computeTagMeta() {
    let checked = 0, low = 0;
    const customCounts = new Map();
    for (const a of currentAccounts) {
      if (a.todayCheckedIn) checked++;
      if (isLowQuotaAccount(a)) low++;
      if (Array.isArray(a.tags)) {
        const seen = new Set();
        for (const raw of a.tags) {
          const clean = String(raw).trim();
          if (clean && !seen.has(clean)) { seen.add(clean); customCounts.set(clean, (customCounts.get(clean) || 0) + 1); }
        }
      }
    }
    const defs = [...SYSTEM_TAG_DEFS];
    const counts = { all: currentAccounts.length, checked, unchecked: currentAccounts.length - checked, low };
    for (const tag of Array.from(customCounts.keys()).sort()) {
      const key = 'custom:' + tag;
      defs.push({ key, label: tag, isCustom: true });
      counts[key] = customCounts.get(tag) || 0;
    }
    return { defs, counts };
  }
  function getEffectiveTagDefs() { return computeTagMeta().defs; }

  function applyActiveTag(tagKey) {
    activeTag = tagKey;
    saveStatePatch({ activeTag });
    renderTagBar();
    renderCards();
  }

  function renderTagBar() {
    const { defs, counts } = computeTagMeta();
    tagList.innerHTML = defs.map((def) =>
      '<button type="button" class="tag-chip' + (activeTag === def.key ? ' is-active' : '') + (def.isCustom ? ' is-custom' : '') + '" data-tag="' + escAttr(def.key) + '">' + escHtml(def.label) + '(' + (counts[def.key] || 0) + ')</button>'
    ).join('');
    const def = defs.find((d) => d.key === activeTag) || defs[0];
    $('filterLabel').textContent = def.key === 'all' ? t('ui.tagAll') : def.label;
    $('filterCount').textContent = '(' + (counts[activeTag] || 0) + ')';
    if (filterDropdown && !filterDropdown.hidden) renderFilterDropdown(defs, counts);
  }

  function renderFilterDropdown(defsArg, countsArg) {
    const { defs, counts } = defsArg ? { defs: defsArg, counts: countsArg } : computeTagMeta();
    filterOptions.innerHTML = defs.map((def) => {
      const active = activeTag === def.key;
      return '<div class="filter-option' + (active ? ' is-active' : '') + '" role="button" tabindex="0" data-tag="' + escAttr(def.key) + '">'
        + '<span class="filter-option-check">' + (active ? ICONS.check : '') + '</span>'
        + '<span class="filter-option-label">' + escHtml(def.label) + '</span>'
        + '<span class="filter-option-count">' + (counts[def.key] || 0) + '</span></div>';
    }).join('');
  }

  tagList.addEventListener('click', (e) => { const c = e.target.closest?.('.tag-chip[data-tag]'); if (c) applyActiveTag(c.dataset.tag || 'all'); });
  filterOptions.addEventListener('click', (e) => { const o = e.target.closest?.('.filter-option[data-tag]'); if (o) { filterDropdown.hidden = true; applyActiveTag(o.dataset.tag || 'all'); } });
  filterTrigger.addEventListener('click', (e) => { e.stopPropagation(); if (filterDropdown.hidden) { renderFilterDropdown(); filterDropdown.hidden = false; } else filterDropdown.hidden = true; });
  document.addEventListener('click', (e) => { if (!filterWrap.contains(e.target)) filterDropdown.hidden = true; });

  // ── [8] Summary & Account Cards ───────────────────────────────────────────
  function renderSummary() {
    safeRender('summary', $('summaryCard'), () => {
      const total = currentAccounts.length;
      const checked = currentAccounts.filter((a) => a.todayCheckedIn).length;
      $('gridCount').textContent = t('ui.accountCount', total);

      const checkinPct = total > 0 ? Math.round((checked / total) * 1000) / 10 : 0;
      $('summaryDailyPct').textContent = checkinPct + '%';
      $('summaryDailyBar').style.width = checkinPct + '%';
      $('summaryDailyNum').textContent = checked;
      $('summaryDailyMax').textContent = '/ ' + total;

      const activeAccounts = currentAccounts.filter((a) => a.status !== 'disabled');
      let totalRemain = 0, totalCap = 0;
      for (const a of activeAccounts) {
        if (a.quotaUnlimited) continue;
        totalRemain += Math.max(0, a.totalCredits || 0);
        const base = Math.max(0, (a.basePackage && a.basePackage.total) || 0);
        const act = isEntAccount(a) ? 0 : Math.max(0, (a.activityPackage && a.activityPackage.total) || 0);
        totalCap += base + act;
      }
      const creditPct = totalCap > 0 ? Math.round((totalRemain / totalCap) * 1000) / 10 : 0;
      $('summaryWeeklyPct').textContent = t('js.pctRemaining', creditPct);
      const weeklyBar = $('summaryWeeklyBar');
      weeklyBar.style.width = Math.min(100, creditPct) + '%';
      weeklyBar.className = 'summary-bar-fill ' + levelClass(creditPct, totalRemain);
      $('summaryWeeklyNum').textContent = fmtNum(Math.round(totalRemain));
      $('summaryWeeklyMax').textContent = '/ ' + fmtNum(totalCap);
    });
  }

  function renderTokenSummaryBar() {
    const today = lastTokenLedger?.totals?.today;
    const last30d = lastTokenLedger?.totals?.last30d;
    const tokBadge = $('todayTokensBadge');
    const costBadge = $('todayCostBadge');
    const bar = $('tokenStatsBar');
    if (tokBadge) tokBadge.textContent = fmtCompactTok(today ? today.total : 0);
    if (costBadge) costBadge.textContent = fmtUsd(today ? today.costUsd : 0);
    if (bar) {
      bar.title = today
        ? t('ui.tokenStatsTitle') + ' (' + t('js.cardTokensToday', fmtCompactTok(today.total), fmtUsd(today.costUsd)) + ' · ' + t('ui.range30d') + ' ' + fmtCompactTok(last30d ? last30d.total : 0) + ' / ' + fmtUsd(last30d ? last30d.costUsd : 0) + ')'
        : t('ui.tokenStatsTitle');
    }
  }

  function sortAccountList(list) {
    if (sortBy === 'quota') return [...list].sort((a, b) => (b.quotaUnlimited ? Number.MAX_SAFE_INTEGER : (b.totalCredits || 0)) - (a.quotaUnlimited ? Number.MAX_SAFE_INTEGER : (a.totalCredits || 0)));
    if (sortBy === 'recent') return [...list].sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0));
    if (sortBy === 'name') return [...list].sort((a, b) => String(getAccountRawName(a)).localeCompare(String(getAccountRawName(b))));
    return list;
  }

  function renderCooldownBlock(acc, nowMs) {
    const cdNameMap = (lastCooldownEvents && lastCooldownEvents.modelNames) || {};
    let statuses = [];
    if (Array.isArray(acc.modelStatuses)) {
      statuses = acc.modelStatuses.filter((s) => s && !(s.resetAt > 0 && s.resetAt <= nowMs));
    } else if (lastCooldownEvents?.byUid?.[acc.uid]) {
      const evMap = lastCooldownEvents.byUid[acc.uid];
      statuses = Object.keys(evMap).filter((m) => evMap[m]?.resetAt > nowMs).map((m) => ({
        modelId: m, displayName: cdNameMap[m] || m, status: 'exhausted', remainPercent: 0, usedPercent: 100,
        resetAt: evMap[m].resetAt, hitAt: evMap[m].hitAt, source: 'log'
      }));
    }
    const cdRows = statuses.map((item) => {
      const label = item.displayName || cdNameMap[item.modelId] || item.modelId;
      const resetLabel = item.resetAt > 0 ? fmtCooldownTime(item.resetAt) : '';
      const remainPct = Math.max(0, Math.min(100, Number(item.remainPercent || 0)));
      const exhausted = item.status === 'exhausted';
      const toneCls = exhausted ? 'is-exhausted' : (item.status === 'low' ? 'is-low' : 'is-normal');
      const stateText = exhausted ? t('cooldown.exhaustedTag') : t('cooldown.remainOnly', remainPct);
      const resetText = resetLabel ? t('cooldown.resetAtShort', resetLabel) : (exhausted ? t('cooldown.exhaustedNoTime') : '');
      const detail = exhausted
        ? ((item.hitAt && resetLabel) ? t('cooldown.detail', fmtCooldownTime(item.hitAt), resetLabel) : (resetLabel ? t('cooldown.exhaustedDetail', resetLabel) : t('cooldown.exhaustedNoTime')))
        : (resetLabel ? t('cooldown.remainDetail', remainPct, resetLabel) : t('cooldown.remainDetailNoTime', remainPct));
      return '<div class="grid-cooldown-item" title="' + escAttr(label + '  ' + detail) + '">'
        + '<div class="grid-cooldown-row"><span class="grid-cooldown-model">' + escHtml(label) + '</span><span class="grid-cooldown-time ' + toneCls + '">' + escHtml(stateText) + '</span></div>'
        + '<div class="grid-cooldown-sub"><div class="grid-cooldown-bar"><div class="grid-cooldown-bar-fill ' + toneCls + '" style="width:' + (exhausted ? 0 : remainPct) + '%"></div></div>'
        + (resetText ? '<span class="grid-cooldown-reset">' + escHtml(resetText) + '</span>' : '') + '</div></div>';
    });
    const shownIds = new Set(statuses.map((s) => String(s.modelId || '').toLowerCase()));
    const unused = Array.isArray(acc.trackedFreeModels) ? acc.trackedFreeModels.filter((m) => m && m.status === 'unused' && !shownIds.has(String(m.modelId || '').toLowerCase())) : [];
    const unusedNames = unused.map((m) => m.displayName || cdNameMap[m.modelId] || m.modelId);
    const unusedTip = unusedNames.length ? t('cooldown.freeFullTip', unusedNames.join('、')) : '';

    let body = '';
    if (cdRows.length) {
      body = cdRows.join('') + (unused.length ? '<div class="grid-cooldown-note" title="' + escAttr(unusedTip) + '">' + escHtml(t('cooldown.freeFullOthers', unused.length)) + '</div>' : '');
    } else if (lastCooldownEventsError) {
      body = '<span class="grid-cooldown-empty is-error" title="' + escAttr(lastCooldownEventsError) + '">' + escHtml(t('cooldown.readError')) + '</span>';
    } else if (acc.modelQuotaError && !unused.length) {
      body = '<span class="grid-cooldown-empty is-warn" title="' + escAttr(t('cooldown.syncErrorDetail', acc.modelQuotaError)) + '">' + escHtml(t('cooldown.syncError')) + '</span>';
    } else if (unused.length === 1) {
      body = '<div class="grid-cooldown-summary" title="' + escAttr(unusedTip) + '"><span class="grid-cooldown-summary-label">' + escHtml(t('cooldown.freeFullOne', unusedNames[0])) + '</span><span class="grid-cooldown-summary-val">' + escHtml(t('cooldown.freeFullTag')) + '</span></div>';
    } else if (unused.length > 1) {
      body = '<div class="grid-cooldown-summary" title="' + escAttr(unusedTip) + '"><span class="grid-cooldown-summary-label">' + escHtml(t('cooldown.freeFullMany', unused.length)) + '</span><span class="grid-cooldown-summary-val">100%</span></div>';
    } else {
      body = '<span class="grid-cooldown-empty">' + escHtml(t('cooldown.normal')) + '</span>';
    }
    return '<div class="grid-cooldown-block' + (cdRows.length === 0 ? ' is-empty' : '') + '">' + body + '</div>';
  }

  function renderQuotaBars(acc, isEntAcc, isUnlimited) {
    const base = acc.basePackage || { title: t('pkg.base'), count: 1, remain: 0, total: 500, percent: 0 };
    const basePct = Math.max(0, Math.min(100, Number(base.percent || 0)));
    const baseLevel = levelClass(base.percent, base.remain);
    const barItem = (title, field, barField, level, valHtml, pct, extra = '') =>
      '<div class="grid-quota-item"><div class="grid-quota-head"><span>' + escHtml(title) + '</span><span class="grid-quota-val ' + level + '" data-field="' + field + '">' + valHtml + '</span></div>'
      + '<div class="quota-bar"><div class="quota-bar-fill ' + level + '" data-field="' + barField + '" style="width:' + pct + '%"></div></div>' + extra + '</div>';

    if (isEntAcc) {
      const entRemain = Math.max(0, Number(base.remain || 0));
      const entTotal = Math.max(0, Number(base.total || 0));
      const entUsedText = (isUnlimited || entTotal > 0) ? escHtml(t('js.enterpriseUsed', fmtNum(isUnlimited ? entRemain : Math.max(0, entTotal - entRemain)))) : '';
      const resetStr = fmtDateCN(acc.quotaResetAt);
      const entResetText = resetStr ? escHtml(t('js.enterpriseResetAt', resetStr)) : '';
      const subhint = (entUsedText || entResetText) ? '<div class="grid-quota-subhint"><span>' + entUsedText + '</span><span>' + entResetText + '</span></div>' : '';
      return barItem(acc.basePackage?.title || t('pkg.enterpriseQuota'), 'base', 'baseBar', isUnlimited ? 'is-ok' : baseLevel, isUnlimited ? escHtml(t('js.unlimitedQuota')) : (fmtNum(entRemain) + ' / ' + fmtNum(entTotal)), isUnlimited ? 100 : basePct, subhint);
    }
    const act = acc.activityPackage || { title: t('pkg.activity'), count: 30, remain: acc.totalCredits || 0, total: 3000, percent: 50 };
    const actPct = Math.max(0, Math.min(100, Number(act.percent || 0)));
    return barItem(base.title, 'base', 'baseBar', baseLevel, fmtNum(base.remain) + ' / ' + fmtNum(base.total), basePct)
      + barItem(act.title, 'act', 'actBar', levelClass(act.percent, act.remain), fmtNum(act.remain) + ' / ' + fmtNum(act.total), actPct);
  }

  function renderTokenBar(acc) {
    const ts = acc.tokenStats;
    const btn = (cls, mainText, subText) =>
      '<button type="button" class="grid-card-tokens' + cls + '" data-action="openAccountTokens" data-uid="' + escAttr(acc.uid) + '" title="' + escAttr(t('js.cardTokensHint')) + '">'
      + '<span class="grid-card-tokens-main">' + ICONS.tok + '<span>' + escHtml(mainText) + '</span></span>'
      + (subText ? '<span class="grid-card-tokens-sub">' + escHtml(subText) + '</span>' : '') + '</button>';
    if (ts && ts.todayTokens > 0) return btn('', t('js.cardTokensToday', fmtCompactTok(ts.todayTokens), fmtUsd(ts.todayCostUsd)), t('js.cardTokensTotal', fmtCompactTok(ts.totalTokens)));
    if (ts && ts.totalTokens > 0) return btn('', t('js.cardTokensTotalOnly', fmtCompactTok(ts.totalTokens), fmtUsd(ts.totalCostUsd)), t('ui.tokenCallsFmt', fmtNum(ts.totalCalls)));
    return acc.isActive ? btn(' is-pending', t('js.cardTokensPending'), '') : '';
  }

  function renderCards() {
    safeRender('cards', accountGrid, () => {
      renderTagBar();
      let list = currentAccounts;
      if (searchQuery) {
        list = list.filter((a) =>
          (a.displayName || '').toLowerCase().includes(searchQuery) ||
          (a.nickname || '').toLowerCase().includes(searchQuery) ||
          (a.email || '').toLowerCase().includes(searchQuery) ||
          (a.enterpriseName || '').toLowerCase().includes(searchQuery) ||
          (a.uid || '').toLowerCase().includes(searchQuery) ||
          (a.notes || '').toLowerCase().includes(searchQuery) ||
          (Array.isArray(a.tags) && a.tags.some((tag) => String(tag).toLowerCase().includes(searchQuery))));
      }
      if (activeTag === 'checked') list = list.filter((a) => a.todayCheckedIn);
      else if (activeTag === 'unchecked') list = list.filter((a) => !a.todayCheckedIn);
      else if (activeTag === 'low') list = list.filter((a) => isLowQuotaAccount(a));
      else if (activeTag.startsWith('custom:')) { const tag = activeTag.slice(7); list = list.filter((a) => Array.isArray(a.tags) && a.tags.includes(tag)); }
      list = sortAccountList(list);

      if (!currentAccounts.length) { lastCardsFingerprint = ''; accountGrid.innerHTML = ''; emptyState.hidden = false; return; }
      emptyState.hidden = true;

      if (!list.length) {
        const emptyFp = 'empty#' + activeTag + '#' + searchQuery + '#' + sortBy;
        if (emptyFp === lastCardsFingerprint && accountGrid.children.length) return;
        lastCardsFingerprint = emptyFp;
        accountGrid.innerHTML = '<div class="empty-state"><div>' + escHtml(t('js.noMatchAccounts')) + '</div><button type="button" class="empty-reset-btn" id="btnResetFilter">' + escHtml(t('js.clearFilterBtn')) + '</button></div>';
        return;
      }

      const cardsFp = [
        privacyMode ? '1' : '0', activeTag, searchQuery, sortBy, switchingId, switchingId ? switchElapsed : 0, checkingId,
        Array.from(refreshingIds).sort().join(','), currentLockedUids.join(','), lastCooldownEventsError, lastCooldownSig,
        list.map((a) => [
          a.id, a.uid, a.displayName || '', a.nickname, a.email, a.status, a.isActive ? 1 : 0, a.paymentType || '', a.enterpriseId || '', a.enterpriseName || '',
          a.quotaUnlimited ? 1 : 0, a.quotaResetAt || 0, a.totalCredits, a.todayConsumed, a.todayGrants, a.todayCheckedIn ? 1 : 0, a.checkinStreak, a.notes || '', (a.tags || []).join('|'),
          a.tokenStats ? [a.tokenStats.todayTokens, a.tokenStats.todayCostUsd, a.tokenStats.totalTokens, a.tokenStats.totalCalls].join('/') : '',
          Array.isArray(a.modelStatuses) ? a.modelStatuses.map((s) => s.modelId + '/' + s.status + '/' + s.remainPercent + '/' + s.resetAt).join(',') : '',
          Array.isArray(a.trackedFreeModels) ? a.trackedFreeModels.map((m) => m.modelId + '/' + m.status + '/' + m.remainPercent).join(',') : '',
          a.modelQuotaError || '',
          a.basePackage ? a.basePackage.remain + '/' + a.basePackage.total : '',
          a.activityPackage ? a.activityPackage.remain + '/' + a.activityPackage.total : ''
        ].join(':')).join(';')
      ].join('#');
      if (cardsFp === lastCardsFingerprint && accountGrid.children.length) return;
      lastCardsFingerprint = cardsFp;

      const prevGridScroll = accountGrid.scrollTop;
      const prevDocScroll = window.scrollY || 0;
      const nowMs = Date.now();
      const lockedSet = new Set(currentLockedUids);
      const PLAN_TIERS = new Set(['free', 'trial', 'pro', 'team', 'enterprise', 'ultimate', 'exclusive']);
      const PLAN_LABEL_KEYS = { ultimate: 'js.planUltimate', exclusive: 'js.planExclusive', enterprise: 'js.planEnterprise' };

      accountGrid.innerHTML = list.map((acc) => {
        const isActive = acc.isActive;
        const safeId = escAttr(acc.id);
        const displayName = maskName(getAccountRawName(acc));
        const originRaw = getAccountOriginName(acc);
        const customTrimmed = acc.displayName ? String(acc.displayName).trim() : '';
        const titleTip = (customTrimmed && originRaw && customTrimmed !== originRaw) ? (displayName + ' (' + maskName(originRaw) + ')') : displayName;
        const displayUid = maskUid(acc.uid);
        const planText = String(acc.paymentType || 'free').toLowerCase().replace(/[^a-z0-9_-]/g, '');
        const planLabel = PLAN_LABEL_KEYS[planText] ? t(PLAN_LABEL_KEYS[planText]) : (planText ? planText[0].toUpperCase() + planText.slice(1) : 'Free');
        const planTier = 'tier-' + (PLAN_TIERS.has(planText) ? planText : 'unknown');
        const isEntAcc = isEntAccount(acc);
        const isUnlimited = Boolean(acc.quotaUnlimited);
        const displayEntName = acc.enterpriseName?.trim() ? maskName(acc.enterpriseName.trim()) : '';
        const entChipHtml = (isEntAcc && displayEntName) ? '<span class="grid-enterprise-chip" title="' + escAttr(displayEntName) + '">' + escHtml(displayEntName) + '</span>' : '';

        const totalVal = isUnlimited ? escHtml(t('js.unlimitedQuota')) : fmtNum(acc.totalCredits);
        const totalUnitHtml = isUnlimited ? '' : ('<span class="grid-quota-unit">' + escHtml(t('js.unitPoint')) + '</span>');
        const todayStatsHtml = `<span class="grid-today-stats" data-field="todayStats" title="${escAttr(t('js.todayStatsTitle'))}">${escHtml(t('js.todayConsumed'))}&nbsp;<span class="today-val is-consumed">${fmtNum(acc.todayConsumed || 0)}</span><span class="today-sep">·</span>${escHtml(t('js.todayGained'))}&nbsp;<span class="today-val is-gained">+${fmtNum(acc.todayGrants || 0)}</span></span>`;

        const isDisabled = acc.status === 'disabled';
        const healthBadge = (!isActive && lockedSet.has(acc.uid))
          ? '<span class="grid-health-badge grid-health-warn" title="' + escAttr(t('js.lockedElsewhereTitle')) + '">' + escHtml(t('js.lockedElsewhere')) + '</span>'
          : acc.status === 'rate_limited' ? '<span class="grid-health-badge grid-health-warn">' + escHtml(t('js.cooling429')) + '</span>'
          : acc.status === 'expired' ? '<span class="grid-health-badge grid-health-warn">' + escHtml(t('js.expired')) + '</span>'
          : isDisabled ? '<span class="grid-disabled-tag">' + escHtml(t('js.disabled')) + '</span>' : '';

        const tagsHtml = acc.tags?.length ? '<div class="grid-card-tags">' + acc.tags.map((tag) => '<span class="grid-card-tag" data-action="filterTag" data-tag="' + escAttr(tag) + '">' + escHtml(tag) + '</span>').join('') + '</div>' : '';
        const cleanNotes = (acc.notes && !acc.notes.includes('额度见底标记') && !acc.notes.includes('探针预检失败')) ? acc.notes.trim() : '';
        const notesHtml = cleanNotes ? '<div class="grid-card-notes" data-action="editMeta" data-id="' + safeId + '" title="' + escAttr(t('js.notesEditTitle')) + '">' + escHtml(cleanNotes) + '</div>' : '';

        const isSwitchingThis = switchingId === acc.id;
        const switchBtnLabel = isSwitchingThis ? '<span class="btn-mini-spinner"></span>' + escHtml(switchElapsed >= 1 ? t('js.switchingElapsed', switchElapsed) : t('js.switching')) : escHtml(t('js.switchBtn'));
        const leftAction = acc.status === 'expired'
          ? '<button type="button" class="grid-switch-btn is-reauth" data-action="reauth" data-id="' + safeId + '" title="' + escAttr(t('js.reauthTitle')) + '">' + escHtml(t('js.reauthBtn')) + '</button>'
          : isActive ? '<span class="grid-current-label"><span class="grid-current-dot">●</span> ' + escHtml(t('js.inUse')) + '</span>'
          : '<button type="button" class="grid-switch-btn" data-action="switch" data-id="' + safeId + '" ' + (isSwitchingThis || isDisabled ? 'disabled' : '') + ' title="' + escAttr(isDisabled ? t('js.switchDisabledTitle') : t('js.switchTitle')) + '">' + switchBtnLabel + '</button>';

        const isCheckingThis = checkingId === acc.id;
        const checkinDisabled = isEntAcc || acc.todayCheckedIn || isDisabled || isCheckingThis;
        const checkinTitle = isEntAcc ? t('ci.skipEnterprise') : (acc.todayCheckedIn ? t('js.checkinDoneTitle') : (isDisabled ? t('js.checkinDisabledTitle') : t('js.checkinDoTitle')));
        const checkinBtn = '<button type="button" class="status-toggle-btn ' + (acc.todayCheckedIn ? 'is-enabled is-done' : 'is-disabled is-pending') + '" data-action="checkin" data-id="' + safeId + '" ' + (checkinDisabled ? 'disabled' : '') + ' title="' + escAttr(checkinTitle) + '">' + (isCheckingThis ? '<span class="btn-mini-spinner"></span>' : '') + escHtml(acc.todayCheckedIn ? t('js.checkedInShort') : t('js.checkinBtn')) + '</button>';
        const isRefreshingThis = refreshingIds.has(acc.id);
        const statusToggleBtn = '<button type="button" class="status-switch ' + (isDisabled ? 'is-off' : 'is-on') + '" data-action="toggleStatus" data-id="' + safeId + '" title="' + escAttr(isDisabled ? t('js.enableTitle') : t('js.disableTitle')) + '" aria-label="' + escAttr(isDisabled ? t('js.ariaEnable') : t('js.ariaDisable')) + '"><span class="status-switch-thumb"></span></button>';

        return `
          <div class="grid-card ${isActive ? 'is-active' : ''} ${isDisabled ? 'is-disabled' : ''}" data-id="${safeId}">
            <div class="grid-card-head">
              <div class="grid-card-email" title="${escAttr(titleTip)}">${escHtml(displayName)}</div>
              ${isActive ? '<span class="grid-active-tag">' + escHtml(t('js.currentSuffix').trim()) + '</span>' : (isDisabled ? '<span class="grid-disabled-tag">' + escHtml(t('js.disabled')) + '</span>' : '')}
            </div>
            <div class="grid-card-meta"><span class="grid-plan-chip ${planTier}">${escHtml(planLabel)}</span>${entChipHtml}${healthBadge}${tagsHtml}</div>
            ${notesHtml}${renderCooldownBlock(acc, nowMs)}
            <div class="grid-card-quotas">
              <div class="grid-quota-item" style="margin-bottom:2px;"><div class="grid-quota-head" style="align-items:center;"><span style="font-weight:500;">${escHtml(t('js.totalCredits'))}</span><span class="grid-quota-val is-neutral" data-field="total">${totalVal}${totalUnitHtml}</span></div></div>
              ${renderQuotaBars(acc, isEntAcc, isUnlimited)}
            </div>
            <div class="grid-card-extra">
              <div class="grid-extra-row"><span>${escHtml(t('js.streakLabel'))}</span><span class="grid-extra-val" data-field="streak">${escHtml(t('js.streakDaysUnit', acc.checkinStreak || 0))}</span></div>
              <div class="grid-extra-row"><span class="grid-extra-val" data-field="uid" title="${escAttr(t('js.copyUidTitle'))}">${escHtml(displayUid)}</span>${todayStatsHtml}</div>
            </div>
            ${renderTokenBar(acc)}
            <div class="grid-card-actions">
              ${leftAction}
              <div class="grid-actions-right">
                ${checkinBtn}
                <button type="button" class="icon-btn" data-action="editMeta" data-id="${safeId}" title="${escAttr(t('js.editMetaBtnTitle'))}" aria-label="${escAttr(t('js.editMetaBtnTitle'))}">${ICONS.edit}</button>
                <button type="button" class="icon-btn ${isRefreshingThis ? 'is-spinning' : ''}" data-action="refresh" data-id="${safeId}" ${isRefreshingThis ? 'disabled' : ''} title="${escAttr(t('js.refreshOneTitle'))}" aria-label="${escAttr(t('js.refreshOneTitle'))}">${ICONS.refresh}</button>
                <button type="button" class="icon-btn is-danger-icon" data-action="delete" data-id="${safeId}" title="${escAttr(t('js.removeTitle'))}" aria-label="${escAttr(t('js.removeTitle'))}">${ICONS.trash}</button>
                ${statusToggleBtn}
              </div>
            </div>
          </div>`;
      }).join('');

      accountGrid.scrollTop = prevGridScroll;
      if (window.scrollY !== prevDocScroll) window.scrollTo(0, prevDocScroll);
    });
  }

  function clearSwitchPending() {
    switchingId = '';
    switchElapsed = 0;
    if (_switchTimeout) { clearTimeout(_switchTimeout); _switchTimeout = null; }
    if (_switchTicker) { clearInterval(_switchTicker); _switchTicker = null; }
  }

  window.onToggleStatus = function (id) { vscode.postMessage({ command: 'toggleAccountStatus', accountId: id }); };
  window.onSwitch = function (id) {
    clearSwitchPending();
    switchingId = id;
    switchElapsed = 0;
    renderCards();
    vscode.postMessage({ command: 'switchAccount', accountId: id });
    _switchTicker = setInterval(() => {
      if (switchingId !== id) { clearInterval(_switchTicker); _switchTicker = null; return; }
      switchElapsed += 1;
      renderCards();
    }, 1000);
    _switchTimeout = setTimeout(() => { if (switchingId === id) { clearSwitchPending(); renderCards(); } }, 15000);
  };
  window.onCheckin = function (id) {
    if (checkingId === id) return;
    checkingId = id;
    renderCards();
    if (_checkinFallback) clearTimeout(_checkinFallback);
    _checkinFallback = setTimeout(() => { if (checkingId === id) { checkingId = ''; renderCards(); } }, 15000);
    vscode.postMessage({ command: 'checkinAccount', accountId: id });
  };
  window.onDelete = async function (id) {
    const acc = accountById.get(id);
    const rawName = acc ? getAccountRawName(acc) : t('js.thisAccount');
    const ok = await showConfirm(t('js.removeConfirm', privacyMode ? maskName(rawName) : rawName), t('js.removeConfirmTitle'), t('js.removeConfirmBtn'), true);
    if (ok) vscode.postMessage({ command: 'deleteAccount', accountId: id, confirmed: true });
  };
  window.onRefresh = function (id) {
    if (!id || refreshingIds.has(id)) return;
    refreshingIds.add(id);
    renderCards();
    setTimeout(() => { if (refreshingIds.delete(id)) renderCards(); }, 15000);
    vscode.postMessage({ command: 'refreshAccount', accountId: id });
  };
  window.onReauth = function (id) { vscode.postMessage({ command: 'reauthAccount', accountId: id }); };
  window.onFilterByTag = function (tag) { applyActiveTag('custom:' + tag); };

  accountGrid?.addEventListener('click', (e) => {
    const resetBtn = e.target.closest ? e.target.closest('#btnResetFilter') : null;
    if (resetBtn) {
      activeTag = 'all';
      saveStatePatch({ activeTag: 'all' });
      searchInput.value = ''; searchQuery = ''; searchClear.hidden = true;
      renderTagBar(); renderCards();
      return;
    }
    const uidEl = e.target.closest ? e.target.closest('[data-field="uid"]') : null;
    if (uidEl) {
      const acc = accountById.get(uidEl.closest('.grid-card')?.getAttribute('data-id') || '');
      if (acc?.uid) { vscode.postMessage({ command: 'copyText', text: acc.uid }); showToast(t('js.uidCopied'), 'success', 1800, 'uid-copy'); }
      return;
    }
    const el = e.target.closest?.('[data-action]');
    if (!el) return;
    const action = el.dataset.action;
    const id = el.dataset.id || '';
    if (action === 'filterTag') { e.stopPropagation(); window.onFilterByTag(el.dataset.tag || ''); }
    else if (action === 'editMeta') window.onEditMeta(id);
    else if (action === 'reauth') window.onReauth(id);
    else if (action === 'switch') window.onSwitch(id);
    else if (action === 'checkin') window.onCheckin(id);
    else if (action === 'refresh') window.onRefresh(id);
    else if (action === 'delete') void window.onDelete(id);
    else if (action === 'toggleStatus') window.onToggleStatus(id);
    else if (action === 'openAccountTokens') openTokenModalForAccount(el.dataset.uid || '');
  });

  // ── [9] Growth Tasks Center ───────────────────────────────────────────────
  const isTaskClaimable = (task) => !(task.locked || task.claimed || task.acceptStatus === 'claimed') && (task.target > 0 ? task.current >= task.target : task.acceptStatus === 'completed');

  function requestTaskListFor(id, showSkeleton = true) {
    if (showSkeleton) { $('taskSkeleton').style.display = 'flex'; taskListEl.innerHTML = ''; }
    btnTaskRefresh.querySelector('.refresh-icon')?.classList.add('is-spinning');
    vscode.postMessage({ command: 'taskList', accountId: id });
  }

  function syncViewingAccountIfSingle() {
    if (selectedAccountIds.size === 1) {
      const id = Array.from(selectedAccountIds)[0];
      if (viewingAccountId !== id) { viewingAccountId = id; requestTaskListFor(id); }
    }
  }

  function renderAcctChips() {
    safeRender('taskAcctList', taskAcctList, () => {
      const selCount = $('taskSelCount');
      const footerHint = $('taskFooterHint');
      if (!currentAccounts.length) {
        taskAcctList.innerHTML = '<span style="font-size:12px;color:var(--muted);">' + escHtml(t('js.poolEmpty')) + '</span>';
        taskAccountSummary.textContent = t('js.noAvailableAccounts');
        selCount.textContent = '0';
        return;
      }
      let pruned = false;
      for (const id of Array.from(selectedAccountIds)) if (!accountById.has(id)) { selectedAccountIds.delete(id); pruned = true; }
      if (pruned) persistTaskSelection();

      taskAcctList.innerHTML = currentAccounts.map((acc) => {
        const checked = selectedAccountIds.has(acc.id);
        const name = privacyMode ? maskName(getAccountRawName(acc)) : getAccountRawName(acc);
        return '<label class="acct-chip ' + (checked ? 'is-selected' : '') + '" title="' + escAttr(name) + '">'
          + '<div style="display:flex;align-items:center;gap:6px;"><input type="checkbox" data-acct="' + escAttr(acc.id) + '" ' + (checked ? 'checked' : '') + '><span>' + escHtml(name + (acc.isActive ? t('js.currentSuffixShort') : '')) + '</span></div>'
          + '<span style="font-size:11px;color:var(--muted);">' + escHtml(t('js.creditsShort', fmtNum(acc.totalCredits || 0))) + '</span></label>';
      }).join('');

      const n = selectedAccountIds.size;
      selCount.textContent = t('js.selectedN', n);
      taskSelAll.checked = n === currentAccounts.length;
      if (n === 0) { taskAccountSummary.textContent = t('js.selectNoneHint'); footerHint.textContent = t('js.selectFirstHint'); }
      else if (n === currentAccounts.length) { taskAccountSummary.textContent = t('js.allAccountsN', n); footerHint.textContent = t('js.willRunAll', n); }
      else if (n === 1) {
        const acc = accountById.get(Array.from(selectedAccountIds)[0]);
        const masked = privacyMode ? maskName(acc ? getAccountRawName(acc) : t('js.oneAccount')) : (acc ? getAccountRawName(acc) : t('js.oneAccount'));
        taskAccountSummary.textContent = masked + (acc?.isActive ? t('js.currentSuffixShort') : '');
        footerHint.textContent = t('js.willRunOne', masked);
      } else { taskAccountSummary.textContent = t('js.selectedOf', n, currentAccounts.length); footerHint.textContent = t('js.willRunN', n); }
    });
  }

  function renderTasks() {
    safeRender('taskList', taskListEl, () => {
      btnTaskRefresh.querySelector('.refresh-icon')?.classList.remove('is-spinning');
      $('taskCount').textContent = String(currentTasks.length);
      $('taskHeaderBadge').textContent = t('ui.taskBadgeN', currentTasks.length);
      let done = 0, claimable = 0;
      for (const task of currentTasks) { if (task.claimed || task.acceptStatus === 'claimed') done++; else if (isTaskClaimable(task)) claimable++; }
      $('taskDoneStat').textContent = done + ' / ' + claimable;

      const taskEmpty = $('taskEmpty');
      if (!currentTasks.length) { taskListEl.innerHTML = ''; taskEmpty.hidden = false; return; }
      taskEmpty.hidden = true;

      taskListEl.innerHTML = currentTasks.map((task) => {
        const isClaim = isTaskClaimable(task);
        const claimed = task.claimed || task.acceptStatus === 'claimed';
        const safeCode = escAttr(task.taskCode || '');
        const isAcc = acceptingTaskCodes.has(task.taskCode);
        let statusLabel = t('js.taskStatusProgress'), statusClass = 'task-badge is-warn', action = '';
        if (claimed) { statusLabel = t('js.taskStatusClaimed'); statusClass = 'task-badge is-ok'; }
        else if (task.locked) { statusLabel = t('js.taskStatusLocked'); statusClass = 'task-badge is-muted'; }
        else if (task.manualOnly) { statusLabel = t('js.taskStatusManual'); }
        else if (isClaim) {
          statusLabel = t('js.taskStatusClaimable'); statusClass = 'task-badge is-ok';
          action = '<button type="button" class="task-item-btn" data-action="taskClaim" data-code="' + safeCode + '">' + escHtml(t('js.claimBtn')) + '</button>';
        } else if (task.acceptStatus === 'not_accepted') {
          statusLabel = t('js.taskStatusNotAccepted'); statusClass = 'task-badge is-muted';
          action = '<button type="button" class="task-item-btn is-accept' + (isAcc ? ' is-loading' : '') + '" data-action="taskAccept" data-code="' + safeCode + '"' + (isAcc ? ' disabled' : '') + '>' + (isAcc ? '<span class="btn-mini-spinner is-dark"></span>' : '') + escHtml(t('js.acceptBtn')) + '</button>';
        }
        const safeTitle = (task.title || '').replace(/\uFFFD/g, '');
        const pct = task.target > 0 ? Math.min(100, Math.round((task.current / task.target) * 100)) : (claimed ? 100 : 0);
        const nums = task.target > 0 ? task.current + ' / ' + task.target : (task.locked ? '' : String(task.current));
        return '<div class="task-item' + (claimed ? ' is-claimed' : '') + '" data-code="' + safeCode + '">'
          + '<div class="task-item-main"><span class="task-item-title" title="' + escAttr(safeTitle + (task.lockedHint ? ' ' + task.lockedHint : '')) + '">' + escHtml(safeTitle) + '</span><span class="' + statusClass + '">' + escHtml(statusLabel) + '</span></div>'
          + '<div class="task-item-foot"><div class="task-item-bar' + (!claimed && pct < 100 ? ' is-warn' : '') + '"><i style="width:' + pct + '%"></i></div><span class="task-item-num">' + escHtml(nums) + '</span>' + action + '</div></div>';
      }).join('');
    });
  }

  function clearAcceptingTaskWatchdogs(code) {
    if (code) { const tm = acceptingTaskCodes.get(code); if (tm) clearTimeout(tm); acceptingTaskCodes.delete(code); }
    else { acceptingTaskCodes.forEach((tm) => clearTimeout(tm)); acceptingTaskCodes.clear(); }
  }

  window.onTaskClaim = function (code) { vscode.postMessage({ command: 'taskClaim', taskCode: code, accountId: viewingAccountId || undefined }); };
  window.onTaskAccept = function (code) {
    if (!code || acceptingTaskCodes.has(code)) return;
    acceptingTaskCodes.set(code, setTimeout(() => { if (acceptingTaskCodes.delete(code)) renderTasks(); }, 30000));
    renderTasks();
    vscode.postMessage({ command: 'taskAcceptSingle', accountId: viewingAccountId || undefined, taskCode: code });
  };

  taskListEl.addEventListener('click', (e) => {
    const btn = e.target.closest?.('button[data-action]');
    if (!btn) return;
    const code = btn.dataset.code || '';
    if (btn.dataset.action === 'taskClaim') window.onTaskClaim(code);
    else if (btn.dataset.action === 'taskAccept') window.onTaskAccept(code);
  });

  $('taskAccountTrigger').addEventListener('click', () => { taskAccountDrawer.hidden = !taskAccountBar.classList.toggle('is-expanded'); });
  taskAcctList.addEventListener('change', (e) => {
    const id = e.target?.dataset?.acct;
    if (!id) return;
    if (e.target.checked) selectedAccountIds.add(id); else selectedAccountIds.delete(id);
    persistTaskSelection(); renderAcctChips(); syncViewingAccountIfSingle();
  });
  taskSelAll.addEventListener('change', () => {
    if (taskSelAll.checked) currentAccounts.forEach((a) => selectedAccountIds.add(a.id)); else selectedAccountIds.clear();
    persistTaskSelection(); renderAcctChips();
  });
  $('taskSelActiveOnly').addEventListener('click', () => {
    selectedAccountIds.clear();
    const active = currentAccounts.find((a) => a.isActive);
    if (active) { selectedAccountIds.add(active.id); viewingAccountId = active.id; requestTaskListFor(active.id); }
    persistTaskSelection(); renderAcctChips();
  });
  $('taskSelInvert').addEventListener('click', () => {
    currentAccounts.forEach((a) => selectedAccountIds.has(a.id) ? selectedAccountIds.delete(a.id) : selectedAccountIds.add(a.id));
    persistTaskSelection(); renderAcctChips(); syncViewingAccountIfSingle();
  });

  function openProgressModal(title) {
    taskProgressStage.hidden = false; taskResultStage.hidden = true;
    $('taskBatchTitle').textContent = title;
    $('taskBatchProgressFill').style.width = '0%';
    $('taskBatchProgressText').textContent = t('js.initializing');
    $('taskProgressLines').innerHTML = '';
    const stopBtn = $('btnTaskStop');
    stopBtn.disabled = false; stopBtn.textContent = t('ui.stopBtn');
    openModal(taskProgressOverlay, stopBtn);
  }
  function appendProgressLine(text, level) {
    const box = $('taskProgressLines');
    const line = document.createElement('div');
    line.className = 'task-progress-line is-' + (level || 'doing');
    line.textContent = text;
    box.appendChild(line);
    box.scrollTop = box.scrollHeight;
  }

  function closeTaskModal() {
    closeModal(taskModalOverlay);
    taskAccountBar.classList.remove('is-expanded');
    taskAccountDrawer.hidden = true;
  }
  btnGrowthTasks.addEventListener('click', () => {
    taskAccountBar.classList.remove('is-expanded');
    taskAccountDrawer.hidden = true;
    const active = currentAccounts.find((a) => a.isActive);
    if (active && selectedAccountIds.size === 0) { selectedAccountIds.add(active.id); persistTaskSelection(); }
    if (selectedAccountIds.size === 1) viewingAccountId = Array.from(selectedAccountIds)[0];
    renderAcctChips();
    openModal(taskModalOverlay, $('taskModalClose'));
    if (currentTasks.length === 0) requestTaskListFor(viewingAccountId || undefined, false);
  });
  $('taskModalClose').addEventListener('click', closeTaskModal);
  btnTaskRefresh.addEventListener('click', () => requestTaskListFor(viewingAccountId || (selectedAccountIds.size === 1 ? Array.from(selectedAccountIds)[0] : undefined)));

  const startBatchTask = (cmd, titleKey, startKey) => () => {
    if (selectedAccountIds.size === 0) { showToast(t('js.selectFirstToast'), 'error', 2200); return; }
    openProgressModal(t(titleKey));
    appendProgressLine(t(startKey, selectedAccountIds.size), 'doing');
    vscode.postMessage({ command: cmd, accountIds: Array.from(selectedAccountIds) });
  };
  $('btnTaskRunAuto').addEventListener('click', startBatchTask('taskRunAuto', 'js.runAutoTitle', 'js.batchStartLine'));
  $('btnTaskAcceptAll').addEventListener('click', startBatchTask('taskAcceptAll', 'js.acceptAutoTitle', 'js.batchAcceptStartLine'));
  $('btnTaskStop').addEventListener('click', () => {
    const b = $('btnTaskStop'); b.disabled = true; b.textContent = t('js.stopping');
    vscode.postMessage({ command: 'taskStop' });
  });
  function closeTaskResult() { closeModal(taskProgressOverlay); requestTaskListFor(viewingAccountId || undefined, false); }
  $('btnTaskResultClose').addEventListener('click', closeTaskResult);
  $('taskResultCloseX').addEventListener('click', closeTaskResult);

  // ── [10] Usage Records, Model Analytics & Token Ledger Modal ──────────────
  function usageAccountLabel(accountId) {
    const acc = accountById.get(accountId);
    if (!acc) return t('ui.usageUnknownAccount');
    const raw = getAccountRawName(acc) || accountId;
    return privacyMode ? maskName(raw) : raw;
  }

  function renderKpiCards(box, cards) {
    if (!box) return;
    box.innerHTML = cards.map((c) =>
      '<div class="model-kpi-card"><span class="model-kpi-label">' + escHtml(c.label) + '</span>'
      + '<div class="model-kpi-val-row"><span class="model-kpi-val' + (c.primary ? ' is-primary' : '') + '">' + escHtml(c.val) + '</span>'
      + (c.unit ? '<span class="model-kpi-unit">' + escHtml(c.unit) + '</span>' : '') + '</div>'
      + (c.sub ? '<span class="token-kpi-sub">' + escHtml(c.sub) + '</span>' : '') + '</div>'
    ).join('');
  }

  function renderRankColumn(countText, rows) {
    return '<div class="model-col-wrap"><div class="model-col-header"><span>' + escHtml(t('ui.modelRankSection')) + '</span><span class="model-col-header-count">' + escHtml(countText) + '</span></div><div class="model-card-list">'
      + rows.map((r, idx) => {
        const color = PALETTE[idx % PALETTE.length];
        return '<div class="model-card-item"><div class="model-card-main"><div class="model-card-title-col"><span class="model-card-dot" style="background:' + color + '"></span><span class="model-card-name" title="' + escAttr(r.title) + '">' + escHtml(r.name) + '</span></div><span class="model-card-sum">' + escHtml(r.sum) + '</span></div>'
          + '<div class="model-card-bar-track"><div class="model-card-bar-fill" style="width:' + r.pct + '%;background:' + color + '"></div></div>'
          + '<div class="model-card-subline"><span class="model-card-count">' + escHtml(r.sub) + '</span><span class="model-card-pct">' + r.pct + '%</span></div></div>';
      }).join('') + '</div></div>';
  }

  function renderDailyColumn(title, countText, days) {
    return '<div class="model-col-wrap"><div class="model-col-header"><span>' + escHtml(title) + '</span><span class="model-col-header-count">' + escHtml(countText) + '</span></div><div class="model-daily-list">'
      + days.map((day) =>
        '<div class="model-day-card' + (day.isToday ? ' is-today' : '') + '"><div class="model-day-card-head"><div class="model-day-badge-wrap"><span class="model-day-date-text">' + escHtml(day.date.slice(5)) + '</span>'
        + (day.isToday ? '<span class="model-day-today-tag">' + escHtml(t('ui.modelDailyToday')) + '</span>' : '')
        + '</div><span class="model-day-total-text">' + escHtml(day.totalText) + '</span></div><div class="model-day-models">'
        + day.models.map((m) => '<div class="model-day-model-row"><span class="model-day-model-name" title="' + escAttr(m.title) + '">' + escHtml(m.name) + '</span><span class="model-day-model-count">' + escHtml(m.countText) + '</span><span class="model-day-model-stat">' + escHtml(m.statText) + '</span></div>').join('')
        + '</div></div>'
      ).join('') + '</div></div>';
  }

  function renderUsageRecords(records, summary) {
    const container = $('usageRecordsList');
    const countEl = $('usageRecordsCount');
    lastUsageRecords = Array.isArray(records) ? records : [];
    lastUsageSummary = summary || null;
    if (summary) {
      if ($('usageAwardedBadge')) $('usageAwardedBadge').textContent = t('js.gainedBadge', fmtNum(summary.totalAwarded || 0));
      if ($('usageConsumedBadge')) $('usageConsumedBadge').textContent = t('js.consumedBadge', summary.totalConsumed ? '-' + fmtNum(summary.totalConsumed) : '0');
    }
    if (!container) return;

    safeRender('usageRecords', container, () => {
      const fingerprint = (privacyMode ? 'p1' : 'p0') + '#' + currentAccounts.map((a) => a.id + ':' + getAccountRawName(a)).join(',')
        + '#' + lastUsageRecords.map((r) => r.requestId + '|' + r.accountId + '|' + r.credit).join(',')
        + '#' + (summary ? (summary.totalAwarded || 0) + '/' + (summary.totalConsumed || 0) : '');
      if (fingerprint === lastUsageFingerprint && container.children.length) return;
      lastUsageFingerprint = fingerprint;
      const prevScrollTop = container.scrollTop;

      if (!lastUsageRecords.length) {
        if (countEl) countEl.textContent = '';
        container.innerHTML = '<div class="empty-state usage-list-empty">' + escHtml(t('ui.usageEmpty')) + '</div>';
        return;
      }
      if (countEl) countEl.textContent = t('ui.usageRecordsCount', lastUsageRecords.length);

      const groups = [], groupIndex = new Map();
      for (const r of lastUsageRecords) {
        const key = String(r.accountId || '');
        let g = groupIndex.get(key);
        if (!g) {
          const acc = key ? accountById.get(key) : null;
          g = { id: key, name: usageAccountLabel(key), isActive: Boolean(acc?.isActive), total: 0, items: [] };
          groupIndex.set(key, g);
          groups.push(g);
        }
        g.total += Number(r.credit || 0);
        g.items.push(r);
      }

      container.innerHTML = groups.map((g) => {
        const open = usageOpenState.has(g.id) ? usageOpenState.get(g.id) : g.isActive;
        const rows = g.items.map((r) => {
          const rawTime = String(r.requestTime || '');
          const model = r.model || '';
          return '<div class="usage-item" title="' + escAttr([model, r.client].filter(Boolean).join(' / ')) + '">'
            + '<span class="usage-item-time">' + escHtml(rawTime.length >= 19 ? rawTime.slice(11, 19) : rawTime) + '</span>'
            + '<span class="usage-item-name" title="' + escAttr(model) + '">' + escHtml(model) + '</span>'
            + '<span class="usage-item-delta is-minus">-' + fmtNum(Number(r.credit || 0)) + '</span></div>';
        }).join('');
        return '<div class="usage-group' + (open ? ' is-open' : '') + (g.isActive ? ' is-active' : '') + '" data-account="' + escAttr(g.id) + '">'
          + '<button type="button" class="usage-group-head" aria-expanded="' + (open ? 'true' : 'false') + '"><span class="usage-group-dot"></span>'
          + '<span class="usage-group-name">' + escHtml(g.name) + '</span><span class="usage-group-meta">' + escHtml(t('ui.usageGroupRequests', g.items.length)) + '</span>'
          + '<span class="usage-group-sum">-' + fmtNum(Math.round(g.total * 100) / 100) + '</span>' + ICONS.caret + '</button>'
          + '<div class="usage-group-body">' + rows + '</div></div>';
      }).join('');
      container.scrollTop = prevScrollTop;
    });
  }

  $('usageRecordsList')?.addEventListener('click', (e) => {
    const head = e.target.closest?.('.usage-group-head');
    const group = head?.closest('.usage-group');
    if (!group) return;
    const open = !group.classList.contains('is-open');
    usageOpenState.set(group.getAttribute('data-account') || '', open);
    group.classList.toggle('is-open', open);
    head.setAttribute('aria-expanded', open ? 'true' : 'false');
  });

  function shiftUtc8Date(baseDateStr, deltaDays) {
    const parts = String(baseDateStr || '').split('-').map(Number);
    const ms = parts.length === 3 && parts[0] > 2000 ? Date.UTC(parts[0], parts[1] - 1, parts[2]) : Date.now() + 8 * 3600000;
    const d = new Date(ms + deltaDays * 86400000);
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
  }
  const modelStatsRangeDates = () => Array.from({ length: modelStatsDays }, (_, i) => shiftUtc8Date('', -i));

  function modelStatsCollect() {
    const data = lastModelStats?.days || {};
    const dates = modelStatsRangeDates();
    const totals = new Map(), dayRows = [];
    let missingDays = 0;
    for (const date of dates) {
      const accs = data[date];
      if (!accs) { if (date !== dates[0]) missingDays++; continue; }
      const models = new Map();
      let dayTotal = 0;
      for (const [accId, mmap] of Object.entries(accs)) {
        if (modelStatsAccount !== 'all' && accId !== modelStatsAccount) continue;
        for (const [model, st] of Object.entries(mmap || {})) {
          if (modelStatsModel !== 'all' && model !== modelStatsModel) continue;
          const c = Number(st.credits || 0), n = Number(st.count || 0);
          for (const map of [models, totals]) {
            const cur = map.get(model) || { credits: 0, count: 0 };
            cur.credits += c; cur.count += n;
            map.set(model, cur);
          }
          dayTotal += c;
        }
      }
      if (models.size) dayRows.push({ date, total: dayTotal, models });
    }
    return { totals, dayRows, missingDays, hasAny: dayRows.length > 0 };
  }

  function fillModelStatsOptions() {
    const accSel = $('modelStatsAccount'), modelSel = $('modelStatsModel');
    if (!accSel || !modelSel) return;
    const seen = new Set(currentAccounts.map((a) => a.id));
    const accIds = [...seen];
    const days = lastModelStats?.days || {};
    for (const date of modelStatsRangeDates()) if (days[date]) Object.keys(days[date]).forEach((id) => { if (!seen.has(id)) { seen.add(id); accIds.push(id); } });
    const prevAcc = accSel.value || 'all';
    accSel.innerHTML = '<option value="all">' + escHtml(t('ui.modelStatsAllAccounts')) + '</option>' + accIds.map((id) => '<option value="' + escAttr(id) + '">' + escHtml(usageAccountLabel(id)) + '</option>').join('');
    modelStatsAccount = accSel.value = (seen.has(prevAcc) || prevAcc === 'all') ? prevAcc : 'all';

    const modelsSorted = [...modelStatsCollect().totals.entries()].sort((a, b) => b[1].credits - a[1].credits);
    const prevModel = modelSel.value || 'all';
    modelSel.innerHTML = '<option value="all">' + escHtml(t('ui.modelStatsAllModels')) + '</option>' + modelsSorted.map(([m]) => '<option value="' + escAttr(m) + '">' + escHtml(m) + '</option>').join('');
    modelStatsModel = modelSel.value = (modelsSorted.some(([m]) => m === prevModel) || prevModel === 'all') ? prevModel : 'all';
  }

  function renderModelStats() {
    const box = $('modelStatsBody'), kpiBox = $('modelStatsKpiBar'), grandBadge = $('modelStatsGrandTotal');
    if (!box) return;
    safeRender('modelStats', box, () => {
      fillModelStatsOptions();
      const collected = modelStatsCollect();
      const fp = (privacyMode ? 'p1' : 'p0') + '#' + modelStatsDays + '#' + modelStatsAccount + '#' + modelStatsModel + '#' + JSON.stringify(lastModelStats ? lastModelStats.days : {});
      if (fp === modelStatsFingerprint && box.children.length) return;
      modelStatsFingerprint = fp;

      if (!collected.hasAny) {
        if (grandBadge) grandBadge.hidden = true;
        if (kpiBox) kpiBox.innerHTML = '';
        box.innerHTML = '<div class="empty-state usage-list-empty" style="grid-column:1/-1;padding:48px 14px;">' + escHtml(t('ui.modelStatsEmpty')) + '</div>';
        return;
      }

      const totalsSorted = [...collected.totals.entries()].sort((a, b) => b[1].credits - a[1].credits);
      const totalCredits = totalsSorted.reduce((s, [, v]) => s + v.credits, 0);
      const totalRequests = totalsSorted.reduce((s, [, v]) => s + (v.count || 0), 0);
      const unitPts = t('ui.modelUnitPoints');
      if (grandBadge) { grandBadge.textContent = t('ui.modelStatsTotal') + ' ' + fmtNum(Math.round(totalCredits * 100) / 100) + ' ' + unitPts; grandBadge.hidden = false; }

      renderKpiCards(kpiBox, [
        { label: t('ui.kpiTotalCredits'), val: fmtNum(Math.round(totalCredits * 100) / 100), unit: unitPts, primary: true },
        { label: t('ui.kpiTotalRequests'), val: fmtNum(totalRequests), unit: t('ui.modelStatsReqCount', '').trim() },
        { label: t('ui.kpiDailyAvg'), val: fmtNum(Math.round((totalCredits / Math.max(1, collected.dayRows.length)) * 100) / 100), unit: unitPts },
        { label: t('ui.kpiActiveModels'), val: totalsSorted.length }
      ]);

      const leftHtml = renderRankColumn(t('ui.modelStatsModelCount', totalsSorted.length), totalsSorted.map(([model, st]) => ({
        title: model, name: model,
        sum: fmtNum(Math.round(st.credits * 100) / 100) + ' ' + unitPts,
        pct: totalCredits > 0 ? Math.round(st.credits / totalCredits * 1000) / 10 : 0,
        sub: t('ui.modelStatsReqCount', st.count)
      })));
      const todayDate = modelStatsRangeDates()[0];
      const rightHtml = renderDailyColumn(t('ui.modelDailySection'), t('ui.modelStatsDayCount', collected.dayRows.length), collected.dayRows.map((day) => ({
        date: day.date, isToday: day.date === todayDate,
        totalText: t('ui.modelStatsTotal') + ' ' + fmtNum(Math.round(day.total * 100) / 100) + ' ' + unitPts,
        models: [...day.models.entries()].sort((a, b) => b[1].credits - a[1].credits).map(([m, st]) => ({
          title: m, name: m, countText: t('ui.modelStatsReqCount', st.count), statText: fmtNum(Math.round(st.credits * 100) / 100) + ' ' + unitPts
        }))
      })));
      const syncingHtml = collected.missingDays > 0 ? '<div class="model-stats-syncing" style="grid-column:1/-1;">' + escHtml(t('ui.modelStatsSyncing')) + '</div>' : '';
      box.innerHTML = syncingHtml + leftHtml + rightHtml;
    });
  }

  function requestModelStatsSync() {
    if (modelStatsSyncRequested) return;
    modelStatsSyncRequested = true;
    vscode.postMessage({ command: 'refreshModelStats', days: modelStatsDays });
  }

  function tokenAllowedDateSet() {
    const today = lastTokenLedger?.todayKey || shiftUtc8Date('', 0);
    if (tokenRange === 'today') return new Set([today]);
    if (tokenRange === '7d' || tokenRange === '30d') return new Set(Array.from({ length: tokenRange === '7d' ? 7 : 30 }, (_, i) => shiftUtc8Date(today, -i)));
    return null;
  }

  function syncTokenFilterControls() {
    tokenStatsRange?.querySelectorAll('.model-seg-btn').forEach((el) => el.classList.toggle('is-active', el.getAttribute('data-range') === tokenRange));
    tokenStatsMode?.querySelectorAll('.model-seg-btn').forEach((el) => el.classList.toggle('is-active', el.getAttribute('data-mode') === tokenMode));
    if (tokenStatsAccount) tokenStatsAccount.value = tokenAccountFilter || 'all';
    if (tokenStatsSource) tokenStatsSource.value = tokenSourceFilter || 'all';
  }

  function fillTokenAccountOptions() {
    if (!tokenStatsAccount) return;
    const seen = new Set();
    const opts = [{ val: 'all', label: t('ui.modelStatsAllAccounts') }];
    for (const acc of currentAccounts) {
      if (!acc.uid || seen.has(acc.uid)) continue;
      seen.add(acc.uid);
      const raw = getAccountRawName(acc) || acc.uid;
      opts.push({ val: acc.uid, label: privacyMode ? maskName(raw) : raw });
    }
    let hasUnattributed = false;
    for (const sl of (lastTokenLedger?.slices || [])) {
      if (!sl.uid) continue;
      if (sl.uid === 'unattributed') { hasUnattributed = true; continue; }
      if (!seen.has(sl.uid)) { seen.add(sl.uid); opts.push({ val: sl.uid, label: maskUid(sl.uid) }); }
    }
    if (hasUnattributed) opts.push({ val: 'unattributed', label: t('ui.tokenUnattributed') });
    tokenStatsAccount.innerHTML = opts.map((o) => '<option value="' + escAttr(o.val) + '">' + escHtml(o.label) + '</option>').join('');
    tokenAccountFilter = opts.some((o) => o.val === tokenAccountFilter) ? tokenAccountFilter : 'all';
    tokenStatsAccount.value = tokenAccountFilter;
  }

  const formatTokenMetric = (item) => tokenMode === 'usd' ? fmtUsd(item.costUsd) : fmtCompactTok(tokenMode === 'weighted' ? item.weighted : item.total);
  const pickTokenMetricNum = (item) => Number((tokenMode === 'usd' ? item.costUsd : tokenMode === 'weighted' ? item.weighted : item.total) || 0);
  const sourceDisplayName = (src) => ({ ide: t('ui.tokenSourceIde'), cli: t('ui.tokenSourceCli'), workbuddy: t('ui.tokenSourceWorkbuddy') }[src] || String(src || ''));

  function renderTokenStats() {
    if (!tokenStatsBody) return;
    safeRender('tokenStats', tokenStatsBody, () => {
      fillTokenAccountOptions();
      const grandBadge = $('modelStatsGrandTotal');
      const slices = Array.isArray(lastTokenLedger?.slices) ? lastTokenLedger.slices : [];
      const fp = [privacyMode ? '1' : '0', tokenRange, tokenMode, tokenAccountFilter, tokenSourceFilter, lastTokenLedger?.scannedAt || 0, currentAccounts.map((a) => a.uid + ':' + getAccountRawName(a)).join(',')].join('#');
      if (fp === tokenStatsFingerprint && tokenStatsBody.children.length) return;
      tokenStatsFingerprint = fp;

      const allowedDates = tokenAllowedDateSet();
      const filtered = slices.filter((sl) => (!allowedDates || allowedDates.has(sl.date)) && (tokenAccountFilter === 'all' || sl.uid === tokenAccountFilter) && (tokenSourceFilter === 'all' || sl.source === tokenSourceFilter));
      if (!filtered.length) {
        if (grandBadge && activeUsageTab === 'tokens') grandBadge.hidden = true;
        if ($('tokenStatsKpiBar')) $('tokenStatsKpiBar').innerHTML = '';
        tokenStatsBody.innerHTML = '<div class="empty-state usage-list-empty" style="grid-column:1/-1;padding:48px 14px;">' + escHtml(t('ui.tokenEmpty')) + '</div>';
        return;
      }

      const agg = { total: 0, weighted: 0, costUsd: 0, savedByCacheUsd: 0, input: 0, cacheRead: 0, output: 0, calls: 0 };
      const sourcesSeen = new Set(), byModel = new Map(), byDay = new Map();
      const addTok = (dst, s) => { dst.total += s.total; dst.weighted += s.weighted; dst.costUsd += s.costUsd; dst.calls += s.calls; };

      for (const sl of filtered) {
        addTok(agg, sl); agg.savedByCacheUsd += sl.savedByCacheUsd; agg.input += sl.input; agg.cacheRead += sl.cacheRead; agg.output += sl.output;
        sourcesSeen.add(sl.source);
        let me = byModel.get(sl.model);
        if (!me) { me = { model: sl.model, displayName: sl.displayName || sl.model, total: 0, weighted: 0, costUsd: 0, input: 0, cacheRead: 0, output: 0, calls: 0 }; byModel.set(sl.model, me); }
        addTok(me, sl); me.input += sl.input; me.cacheRead += sl.cacheRead; me.output += sl.output;
        let de = byDay.get(sl.date);
        if (!de) { de = { date: sl.date, total: 0, weighted: 0, costUsd: 0, calls: 0, models: new Map() }; byDay.set(sl.date, de); }
        addTok(de, sl);
        let dm = de.models.get(sl.model);
        if (!dm) { dm = { model: sl.model, displayName: sl.displayName || sl.model, total: 0, weighted: 0, costUsd: 0, calls: 0 }; de.models.set(sl.model, dm); }
        addTok(dm, sl);
      }

      const cacheHitPct = (agg.input + agg.cacheRead) > 0 ? Math.round((agg.cacheRead / (agg.input + agg.cacheRead)) * 1000) / 10 : 0;
      if (grandBadge && activeUsageTab === 'tokens') { grandBadge.textContent = t('ui.modelStatsTotal') + ' ' + formatTokenMetric(agg); grandBadge.hidden = false; }

      const primary = tokenMode === 'usd'
        ? { label: t('ui.kpiTokenCost'), val: fmtUsd(agg.costUsd), sub: fmtCompactTok(agg.total), primary: true }
        : tokenMode === 'weighted'
          ? { label: t('ui.kpiTokenWeighted'), val: fmtCompactTok(agg.weighted), sub: fmtCompactTok(agg.total) + ' · ' + fmtUsd(agg.costUsd), primary: true }
          : { label: t('ui.kpiTokenMain'), val: fmtCompactTok(agg.total), sub: fmtUsd(agg.costUsd) + ' · ' + t('ui.tokenModeWeighted') + ' ' + fmtCompactTok(agg.weighted), primary: true };
      renderKpiCards($('tokenStatsKpiBar'), [
        primary,
        { label: t('ui.kpiCacheHit'), val: cacheHitPct + '%', sub: t('ui.tokenSavedFmt', fmtUsd(agg.savedByCacheUsd)) },
        { label: t('ui.kpiInOut'), val: fmtCompactTok(agg.input), sub: t('ui.tokenInOutSub', fmtCompactTok(agg.cacheRead), fmtCompactTok(agg.output)) },
        { label: t('ui.kpiActiveCalls'), val: fmtNum(agg.calls), sub: Array.from(sourcesSeen).map(sourceDisplayName).join(' · ') }
      ]);

      const totalMetric = pickTokenMetricNum(agg);
      const modelsSorted = Array.from(byModel.values()).sort((a, b) => pickTokenMetricNum(b) - pickTokenMetricNum(a));
      const leftHtml = renderRankColumn(t('ui.modelStatsModelCount', modelsSorted.length), modelsSorted.map((st) => {
        const pct = totalMetric > 0 ? Math.round((pickTokenMetricNum(st) / totalMetric) * 1000) / 10 : 0;
        const mHit = (st.input + st.cacheRead) > 0 ? Math.round((st.cacheRead / (st.input + st.cacheRead)) * 1000) / 10 : 0;
        return {
          title: st.model, name: st.displayName, sum: formatTokenMetric(st), pct,
          sub: t('ui.tokenCallsFmt', fmtNum(st.calls)) + ' · ' + mHit + '% · ' + (tokenMode === 'usd' ? fmtCompactTok(st.total) : fmtUsd(st.costUsd))
        };
      }));
      const todayKey = lastTokenLedger?.todayKey || shiftUtc8Date('', 0);
      const daysSorted = Array.from(byDay.values()).sort((a, b) => b.date.localeCompare(a.date));
      const rightHtml = renderDailyColumn(t('ui.tokenDailySection'), t('ui.modelStatsDayCount', daysSorted.length), daysSorted.map((day) => ({
        date: day.date, isToday: day.date === todayKey,
        totalText: formatTokenMetric(day) + (tokenMode === 'usd' ? '' : ' (' + fmtUsd(day.costUsd) + ')'),
        models: Array.from(day.models.values()).sort((a, b) => pickTokenMetricNum(b) - pickTokenMetricNum(a)).slice(0, 5).map((dm) => ({
          title: dm.model, name: dm.displayName, countText: t('ui.modelStatsReqCount', dm.calls), statText: formatTokenMetric(dm)
        }))
      })));
      tokenStatsBody.innerHTML = leftHtml + rightHtml;
    });
  }

  function openTokenModalForAccount(uid) {
    tokenAccountFilter = uid || 'all'; tokenSourceFilter = 'all';
    const ts = uid && lastTokenLedger?.perAccount ? lastTokenLedger.perAccount[uid] : null;
    tokenRange = (uid && ts && ts.todayTokens <= 0 && ts.totalTokens > 0) ? 'all' : 'today';
    syncTokenFilterControls();
    openUsageModal('tokens');
  }

  function switchUsageTab(tabName) {
    if (!usageModalTabs) return;
    activeUsageTab = tabName || 'model';
    usageModalTabs.querySelectorAll('.usage-modal-tab').forEach((tab) => tab.classList.toggle('is-active', tab.getAttribute('data-tab') === activeUsageTab));
    [['model', 'tabContentModel'], ['logs', 'tabContentLogs'], ['tokens', 'tabContentTokens']].forEach(([k, id]) => { const el = $(id); if (el) el.hidden = activeUsageTab !== k; });
    if ($('usageModalHint')) $('usageModalHint').textContent = activeUsageTab === 'tokens' ? t('ui.tokenHint') : t('ui.modelDailyHint');
    const bodyEl = usageModalOverlay?.querySelector('.modal-body');
    if (bodyEl) bodyEl.scrollTop = 0;
    if (activeUsageTab === 'tokens') { tokenStatsFingerprint = ''; renderTokenStats(); if (!lastTokenLedger) vscode.postMessage({ command: 'refreshTokenLedger' }); }
    else if (activeUsageTab === 'model') { modelStatsFingerprint = ''; renderModelStats(); requestModelStatsSync(); }
    else if ($('modelStatsGrandTotal')) $('modelStatsGrandTotal').hidden = true;
  }

  function openUsageModal(initialTab) {
    if (!usageModalOverlay) return;
    setSheetBodyClass('usage-modal-open', true);
    modelStatsSyncRequested = false;
    switchUsageTab(initialTab || activeUsageTab || 'model');
    openModal(usageModalOverlay, $('usageModalClose'));
  }
  function closeUsageModal() { setSheetBodyClass('usage-modal-open', false); closeModal(usageModalOverlay); }

  const bindBarOpen = (barId, btnId, fn) => {
    $(btnId)?.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
    const bar = $(barId);
    bar?.addEventListener('click', fn);
    bar?.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn(); } });
  };
  bindBarOpen('usageDetails', 'btnOpenUsageDetail', () => openUsageModal('model'));
  bindBarOpen('tokenStatsBar', 'btnOpenTokenDetail', () => { tokenAccountFilter = 'all'; tokenSourceFilter = 'all'; tokenRange = 'today'; syncTokenFilterControls(); openUsageModal('tokens'); });

  tokenStatsRange?.addEventListener('click', (e) => {
    const r = e.target.closest?.('.model-seg-btn')?.getAttribute('data-range');
    if (r && r !== tokenRange) { tokenRange = r; syncTokenFilterControls(); tokenStatsFingerprint = ''; renderTokenStats(); }
  });
  tokenStatsMode?.addEventListener('click', (e) => {
    const m = e.target.closest?.('.model-seg-btn')?.getAttribute('data-mode');
    if (m && m !== tokenMode) { tokenMode = m; syncTokenFilterControls(); tokenStatsFingerprint = ''; renderTokenStats(); }
  });
  tokenStatsAccount?.addEventListener('change', () => { tokenAccountFilter = tokenStatsAccount.value || 'all'; tokenStatsFingerprint = ''; renderTokenStats(); });
  tokenStatsSource?.addEventListener('change', () => { tokenSourceFilter = tokenStatsSource.value || 'all'; tokenStatsFingerprint = ''; renderTokenStats(); });
  usageModalTabs?.addEventListener('click', (e) => { const tab = e.target.closest?.('.usage-modal-tab'); if (tab) switchUsageTab(tab.getAttribute('data-tab') || 'model'); });
  $('usageModalClose')?.addEventListener('click', closeUsageModal);
  $('usageModalCancel')?.addEventListener('click', closeUsageModal);

  $('modelStatsRange')?.addEventListener('click', (e) => {
    const days = Number(e.target.closest?.('.model-seg-btn')?.getAttribute('data-days')) || 0;
    if (!days || days === modelStatsDays) return;
    modelStatsDays = days;
    $('modelStatsRange').querySelectorAll('.model-seg-btn').forEach((el) => el.classList.toggle('is-active', Number(el.getAttribute('data-days')) === days));
    modelStatsSyncRequested = false; modelStatsFingerprint = ''; renderModelStats(); requestModelStatsSync();
  });
  $('modelStatsAccount')?.addEventListener('change', () => { modelStatsAccount = $('modelStatsAccount').value || 'all'; modelStatsFingerprint = ''; renderModelStats(); });
  $('modelStatsModel')?.addEventListener('change', () => { modelStatsModel = $('modelStatsModel').value || 'all'; modelStatsFingerprint = ''; renderModelStats(); });

  let usageSpinTimer = 0;
  function stopUsageRefreshSpin() {
    $('btnRefreshUsage')?.classList.remove('is-spinning');
    if (usageSpinTimer) { clearTimeout(usageSpinTimer); usageSpinTimer = 0; }
  }
  $('btnRefreshUsage')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const now = Date.now();
    if (now - usageRefreshLockTs < 10000) { showToast(t('js.refreshTooSoon'), 'warn', 3000); return; }
    usageRefreshLockTs = now;
    $('btnRefreshUsage').classList.add('is-spinning');
    if (usageSpinTimer) clearTimeout(usageSpinTimer);
    usageSpinTimer = setTimeout(() => { stopUsageRefreshSpin(); showToast(t('js.refreshTimeout'), 'warn', 8000); }, 30000);
    vscode.postMessage({ command: 'refreshStatus' });
    vscode.postMessage({ command: 'refreshTokenLedger' });
  });

  // ── [11] Global Escape Handler (Covers All 8 Modals in One Block) ─────────
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const confirmOverlay = $('confirmOverlay');
    if (confirmOverlay && !confirmOverlay.hidden) { confirmOverlay._cancelConfirm?.(); return; }
    if (taskProgressOverlay && !taskProgressOverlay.hidden) { if (!taskResultStage.hidden) closeTaskResult(); return; }
    if (restartModalOverlay && !restartModalOverlay.hidden) { closeModal(restartModalOverlay); return; }
    if (editMetaModalOverlay && !editMetaModalOverlay.hidden) { closeModal(editMetaModalOverlay); return; }
    if (exportModalOverlay && !exportModalOverlay.hidden) { closeModal(exportModalOverlay); return; }
    if (addAccountOverlay && !addAccountOverlay.hidden) { closeAddModal(); return; }
    if (usageModalOverlay && !usageModalOverlay.hidden) { closeUsageModal(); return; }
    if (settingsModalOverlay && !settingsModalOverlay.hidden) { closeSettingsModal(); return; }
    if (taskModalOverlay && !taskModalOverlay.hidden) { closeTaskModal(); }
  });

  // ── [12] Message Router & Bootstrap ───────────────────────────────────────
  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (!msg || !msg.command) return;

    if (msg.command === 'showRestartModal') {
      if (restartNowBtn) { restartNowBtn.disabled = false; restartNowBtn.textContent = t('ui.restartNow'); }
      openModal(restartModalOverlay, $('restartLaterBtn'));
      return;
    }

    if (msg.command === 'closeAddAccountModal') {
      resetOAuthUi();
      if (addAccountOverlay && !addAccountOverlay.hidden) closeModal(addAccountOverlay);
      return;
    }

    if (msg.command === 'oauthSession') {
      applyOAuthSession(msg.data || {});
      return;
    }

    if (msg.command === 'oauthSessionFailed') {
      failOAuthFlow();
      return;
    }

    if (msg.command === 'updateState') {
      const d = msg.data || {};
      currentAccounts = d.accounts || [];
      accountById = new Map(currentAccounts.map((a) => [a.id, a]));
      currentLockedUids = Array.isArray(d.lockedUids) ? d.lockedUids : [];
      if (d.cooldownEvents !== undefined) {
        lastCooldownEvents = d.cooldownEvents;
        lastCooldownSig = d.cooldownEvents ? (String(d.cooldownEvents.updatedAt || '') + '|' + JSON.stringify(d.cooldownEvents.byUid || {})) : '';
      }
      lastCooldownEventsError = d.cooldownEventsError || '';
      if (d.tokenLedger !== undefined) lastTokenLedger = d.tokenLedger;
      if (d.cooldownEventsError) showToast(t('cooldown.readError') + ': ' + d.cooldownEventsError, 'error');
      stopUsageRefreshSpin();
      if (d.settings) currentSettings = d.settings;
      if (typeof d.privacyMode === 'boolean') { privacyMode = d.privacyMode; updatePrivacyUi(); }
      if (d.version && $('currentVersionTag')) $('currentVersionTag').textContent = 'v' + d.version;

      const isCnHost = d.hostEdition !== 'intl';
      if (btnBatchCheckin) btnBatchCheckin.hidden = !isCnHost;
      if (btnGrowthTasks) btnGrowthTasks.hidden = !isCnHost;
      if ($('cnOnlyHint')) $('cnOnlyHint').style.display = isCnHost ? 'none' : 'block';

      if (d.isOperating) {
        showToast(d.operationMessage || t('js.operatingFallback'), 'loading', 0, 'op');
      } else {
        removeToastByKey('op'); stopRefreshAllSpin(); checkingId = ''; refreshingIds.clear();
        if (switchingId) clearSwitchPending();
      }

      renderSummary(); renderTokenSummaryBar(); renderCards(); renderAcctChips();
      renderUsageRecords(d.recentRecords, d.usageSummary);
      if (d.modelStats !== undefined) { lastModelStats = d.modelStats; modelStatsSyncRequested = false; renderModelStats(); }
      if (d.tokenLedger !== undefined && usageModalOverlay && !usageModalOverlay.hidden && activeUsageTab === 'tokens') { tokenStatsFingerprint = ''; renderTokenStats(); }
    } else if (msg.command === 'notify') {
      stopRefreshAllSpin(); clearAcceptingTaskWatchdogs();
      if (checkingId || refreshingIds.size > 0 || switchingId) { checkingId = ''; refreshingIds.clear(); clearSwitchPending(); renderCards(); }
      if (taskModalOverlay && !taskModalOverlay.hidden) renderTasks();
      const ttl = msg.detail ? 0 : ((msg.level === 'error' || msg.level === 'warn') ? 10000 : 3200);
      showToast(msg.message, msg.level === 'success' ? 'success' : (msg.level === 'warn' ? 'warn' : 'error'), ttl, '', msg.detail || '');
    } else if (msg.command === 'taskProgress') {
      if (typeof msg.percent === 'number') $('taskBatchProgressFill').style.width = msg.percent + '%';
      if (msg.text) { $('taskBatchProgressText').textContent = msg.text; appendProgressLine(msg.text, msg.level); }
    } else if (msg.command === 'taskBatchSummary') {
      const s = msg.data || {};
      taskProgressStage.hidden = true; taskResultStage.hidden = false;
      const icon = $('taskResultIcon');
      const banner = s.stopped
        ? [t('js.stoppedTitle'), t('js.stoppedSub', s.durationSec || 1), 'var(--gh-red, #ef4444)', 'rgba(239, 68, 68, 0.12)']
        : s.totalFailures > 0
          ? [t('js.failTitle'), t('js.failSub', s.durationSec || 1, s.totalFailures), 'var(--gh-red, #ef4444)', 'rgba(239, 68, 68, 0.12)']
          : ((s.totalCredits || 0) === 0 && (s.totalClaimed || 0) === 0 && (s.totalAccepted || 0) === 0)
            ? [t('js.noGainTitle'), t('js.noGainSub', s.durationSec || 1), 'var(--ac-blue, #3b82f6)', 'rgba(59, 130, 246, 0.1)']
            : [t('js.doneTitle'), t('js.doneSub', s.durationSec || 1, s.processedAccounts || 0, s.totalAccounts || 0), 'var(--ac-emerald, #10b981)', 'rgba(16, 185, 129, 0.12)'];
      $('taskResultMainTitle').textContent = banner[0];
      $('taskResultSubTitle').textContent = banner[1];
      icon.style.color = banner[2]; icon.style.background = banner[3];
      $('resClaimedCredits').textContent = '+' + fmtNum(s.totalCredits || 0);
      $('resClaimedTasks').textContent = String(s.totalClaimed || 0);
      $('resAcceptedTasks').textContent = String(s.totalAccepted || 0);
      $('resSkippedTasks').textContent = String((s.totalSkipped || 0) + (s.totalFailures || 0));

      const details = s.details || [];
      $('taskResultDetails').innerHTML = details.length ? details.map((d) => {
        const name = privacyMode ? maskName(d.accountName || t('common.account')) : (d.accountName || t('common.account'));
        const color = d.status === 'ok' ? 'var(--ac-emerald, #10b981)' : d.status === 'stopped' ? 'var(--muted)' : 'var(--gh-red, #ef4444)';
        return '<div style="display:flex;justify-content:space-between;gap:8px;"><span style="font-weight:500;">' + escHtml(name) + '</span><span style="color:' + color + ';">' + escHtml(d.message || '') + '</span></div>';
      }).join('') : '<div style="color:var(--muted);text-align:center;">' + escHtml(t('js.noDetails')) + '</div>';
    } else if (msg.command === 'updateTasks') {
      clearAcceptingTaskWatchdogs();
      currentTasks = msg.data?.tasks || [];
      if (msg.data && msg.data.accountId) viewingAccountId = msg.data.accountId;
      const accName = msg.data?.accountName || '';
      if (accName) taskAccountSummary.textContent = (privacyMode ? maskName(accName) : accName) + t('js.viewingSuffix');

      if (msg.data?.assetSummary) {
        const a = msg.data.assetSummary;
        const travelText = $('assetTravelText'), travelBadge = $('assetTravelBadge');
        if (travelText && travelBadge) {
          const [txt, badge, cls] = a.travelState === 'traveling'
            ? [t('js.travelWorking', a.travelLocationName || t('js.defaultLocation'), a.travelExpectedCredits ? t('js.estimateCredits', a.travelExpectedCredits) : t('js.canEarnCredits'), a.travelEtaHours ? t('js.etaHours', a.travelEtaHours) : ''), t('js.workingBadge'), 'task-badge is-warn']
            : a.travelState === 'arrived' ? [t('js.arrivedText'), t('js.arrivedBadge'), 'task-badge is-ok']
            : a.travelDailyLimit ? [t('js.travelLimitText'), t('js.restBadge'), 'task-badge is-muted']
            : [t('js.idleText'), t('js.idleBadge'), 'task-badge is-ok'];
          travelText.textContent = txt; travelBadge.textContent = badge; travelBadge.className = cls;
        }
        if ($('assetStreakText')) $('assetStreakText').textContent = t('js.streakText', a.streakDays, a.nextTier, a.nextTierRemaining, a.makeupCards > 0 ? t('js.makeupCardsSuffix', a.makeupCards) : '');
        if ($('assetEnergyText')) $('assetEnergyText').textContent = t('js.energyText', a.energyBalance, a.energyAffordableBoxes > 0 ? t('js.energyBoxesSuffix', a.energyAffordableBoxes) : '');
      }
      $('taskSkeleton').style.display = 'none';
      renderTasks();
    }
  });

  vscode.postMessage({ command: 'webviewReady' });
})();
