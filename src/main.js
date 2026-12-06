import { createRepository } from './storage.js';
import { createPlayerAdapter, formatTime } from './player.js';
import { createConfigStore, DEFAULT_SYNC_BASE } from './config.js';
import { createNotebook } from './notebook.js';
import { createSync, normalizeSyncBase, parseSyncCode } from './sync.js';
import { getDeepActiveElement, isEditableEvent as editable } from './editable.js';
import { CORE_SHORTCUT_IDS, DEFAULT_SHORTCUTS, SHORTCUT_ACTIONS, STUDY_SHORTCUT_IDS,
  eventToShortcut, findShortcutConflict, formatShortcut, matchesPeekRelease } from './shortcuts.js';
import appStyles from './app.css';
import notebookStyles from './notebook.css';

const VERSION = __APP_VERSION__;
const clamp = (n, low, high) => Math.max(low, Math.min(high, n));
const BUTTON_LIKE = 'button, a[href], summary, [role="button"], [role="link"]';
const SLIDER_LIKE = 'input[type="range"], [role="slider"]';
const SLIDER_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']);
function yieldsToFocusedControl(event, spec) {
  const selector = spec === 'Space' || spec === 'Enter' ? BUTTON_LIKE : SLIDER_KEYS.has(spec) ? SLIDER_LIKE : null;
  return selector && (getDeepActiveElement()?.closest?.(selector) ||
    event.composedPath().some(node => node.matches?.(selector)));
}
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function button(text, action, className = '') {
  const node = el('button', className, text); node.type = 'button';
  node.addEventListener('click', event => { event.stopPropagation(); action(event); });
  return node;
}

function start() {
  if (document.getElementById('bcm-app')) return;
  const root = el('div', 'bcm-root'); root.id = 'bcm-app'; root.dataset.version = VERSION;
  const style = el('style'); style.id = 'bcm-styles'; style.textContent = appStyles + '\n' + notebookStyles;
  (document.head || document.documentElement).append(style);
  document.body.append(root);
  let local;
  try { local = window.localStorage; } catch { /* Database errors will explain unavailable storage. */ }
  const gmGet = typeof GM_getValue === 'function' ? GM_getValue : undefined;
  const gmSet = typeof GM_setValue === 'function' ? GM_setValue : undefined;
  const gm = typeof GM === 'undefined' ? null : GM;
  const gmGetAsync = typeof gm?.getValue === 'function' ? gm.getValue.bind(gm) : undefined;
  const gmSetAsync = typeof gm?.setValue === 'function' ? gm.setValue.bind(gm) : undefined;
  const request = typeof GM_xmlhttpRequest === 'function' ? GM_xmlhttpRequest :
    typeof gm?.xmlHttpRequest === 'function' ? gm.xmlHttpRequest.bind(gm) : undefined;
  const missingStorage = [
    !(gmGet || gmGetAsync) && 'GM_getValue / GM.getValue',
    !(gmSet || gmSetAsync) && 'GM_setValue / GM.setValue',
  ].filter(Boolean);
  const missingGrants = [...missingStorage, ...(!request ? ['GM_xmlhttpRequest / GM.xmlHttpRequest'] : [])];
  const repo = createRepository({ localStorage: local, gmGet: gmGet ?? gmGetAsync });
  const settings = createConfigStore({ localStorage: local, gmGet, gmSet, gmGetAsync, gmSetAsync });
  const sync = createSync({ repo, read: settings.getSync, request, enabled: isFluentEnabled });
  const player = createPlayerAdapter({ window, document, preCaptureEnabled: false });
  let snapshot = null, config, container, mask, dock, resizeObserver, mountAbort;
  let edit = false, peek = false, wheeling = false, captureBusy = false, initialized = false;
  let hideTimer, wheelTimer, saveTimer, toastTimer, frame, drag, configSeries;
  let countGeneration = 0, panelReturnFocus, refreshPanelFeatures;
  let syncGeneration = 0, syncView = null, dockSync = null, dockConnect = null;
  let inferredStudyTools = false, inferredFluentSync = false;
  let studyEnabled = false, fluentEnabled = false, featureRevision = 0;
  function isStudyEnabled() { return studyEnabled; }
  function isFluentEnabled() { return fluentEnabled; }
  let geometryDirty = false, enabledRevision = 0;
  const notification = el('div', 'bcm-notification'); notification.hidden = true;
  notification.setAttribute('role', 'status'); notification.setAttribute('aria-live', 'polite');
  root.append(notification);
  function positionNotification() {
    if (notification.hidden) return;
    const viewport = root.getBoundingClientRect();
    const playerBox = container?.getBoundingClientRect();
    const inset = 8;
    if (playerBox && container.isConnected && getComputedStyle(container).visibility === 'visible') {
      const left = Math.max(playerBox.left, viewport.left);
      const right = Math.min(playerBox.right, viewport.right);
      const top = Math.max(playerBox.top, viewport.top);
      const bottom = Math.min(playerBox.bottom, viewport.bottom);
      if (right - left > 32 && bottom - top > 32) {
        notification.style.setProperty('--bcm-toast-max-width', `${right - left - inset * 2}px`);
        const { width, height } = notification.getBoundingClientRect();
        const center = clamp(playerBox.left + playerBox.width / 2, left + width / 2 + inset, right - width / 2 - inset);
        const topLimit = Math.max(top, bottom - height - inset);
        notification.style.left = `${center - viewport.left}px`;
        notification.style.top = `${clamp(playerBox.top + 56, top, topLimit) - viewport.top}px`;
        return;
      }
    }
    notification.style.removeProperty('--bcm-toast-max-width');
    notification.style.removeProperty('left');
    notification.style.removeProperty('top');
  }
  function notify(message, { kind = 'info', duration = kind === 'error' ? 7000 : 3000 } = {}) {
    notification.textContent = message; notification.dataset.kind = kind; notification.hidden = false;
    positionNotification();
    notification.getAnimations().forEach(animation => animation.cancel());
    if (duration === 1600 && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      notification.animate([{ opacity: 1, offset: 0 }, { opacity: 1, offset: .88 }, { opacity: 0 }], duration);
    }
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { notification.hidden = true; }, duration);
  }
  const fail = error => notify(error?.message || '操作失败，请重试。', { kind: 'error' });

  function syncControls() {
    const group = el('span', 'bcm-sync-controls'); group.hidden = true;
    const badge = el('span', 'bcm-sync-badge'); badge.hidden = true;
    const link = el('a', 'bcm-sync-link', '打开 Fluent ↗');
    link.target = '_blank'; link.rel = 'noopener noreferrer';
    link.addEventListener('click', event => event.stopPropagation());
    group.append(badge, link);
    return group;
  }
  function renderSyncStatus(group) {
    if (!group) return;
    group.hidden = !isFluentEnabled() || !syncView;
    const [badge, link] = group.children;
    badge.hidden = !syncView?.pending;
    const label = syncView?.pending ? `待同步 ${syncView.pending}` : '';
    if (badge.textContent !== label) badge.textContent = label;
    if (syncView) link.href = syncView.href;
    else link.removeAttribute('href');
  }
  const notebookSync = syncControls();
  async function refreshSyncStatus() {
    if (!isFluentEnabled()) return;
    const generation = ++syncGeneration;
    const status = await sync.status().catch(() => null);
    if (generation !== syncGeneration) return;
    syncView = status;
    renderSyncStatus(notebookSync);
    renderDockFeatures();
  }
  async function catchUp() {
    if (!isFluentEnabled()) return;
    try {
      await settings.readySync();
      if (!isFluentEnabled()) return;
      void refreshSyncStatus();
      if (request && settings.getSync().auto && !document.hidden) await sync.syncPending().then(refreshSyncStatus);
    } catch { /* The background sync may finish after the page closes. */ }
  }
  const panel = el('section', 'bcm-panel'); panel.hidden = true; panel.inert = true;
  root.append(panel);
  function closePanel() {
    panel.hidden = true; panel.inert = true;
    panel.replaceChildren();
    refreshPanelFeatures = undefined;
    const target = panelReturnFocus?.isConnected && !panelReturnFocus.closest('[hidden], [inert]') ?
      panelReturnFocus : dock?.querySelector('[data-action="version"]');
    target?.focus();
    wakeDock();
  }
  function showPanel(title, versionTag = '') {
    refreshPanelFeatures = undefined;
    panelReturnFocus = getDeepActiveElement();
    const head = el('div', 'bcm-panel-head');
    head.append(el('h2', '', title));
    if (versionTag) head.append(el('span', 'bcm-panel-version', versionTag));
    panel.replaceChildren(head);
    panel.setAttribute('aria-label', title);
    panel.hidden = false; panel.inert = false; panel.scrollTop = 0; wakeDock();
  }
  function showHelp() {
    const shortcuts = settings.get(snapshot?.identity.seriesId).shortcuts;
    showPanel('操作帮助', `v${VERSION}`);
    panel.append(el('p', '', '用遮罩盖住内嵌双语字幕中的中文。悬停或按住查看键可临时看中文，双击遮罩可拖动或调整大小。遮罩位置按剧集保存（Mac 按 Option 对应 Alt）。'));
    const list = el('dl');
    for (const { id, label, feature } of SHORTCUT_ACTIONS) {
      if (feature === 'study' && !isStudyEnabled()) continue;
      const description = el('dd');
      description.append(el('kbd', '', formatShortcut(shortcuts[id])));
      if (id === 'peek') description.append(' 也可悬停在遮罩上');
      list.append(el('dt', '', label), description);
    }
    list.append(el('dt', '', '微调遮罩高度'), el('dd', '', '在播放器内按 Alt + 滚轮'));
    panel.append(list);
    if (isStudyEnabled()) {
      const hint = shortcuts.capture ? `按 ${formatShortcut(shortcuts.capture)}` : '点击「记录」';
      panel.append(el('p', '', `看剧时${hint}即可记录。打开记录库可回听、写备注和导出。JSON 可重新导入，HTML 可离线查看截图，Markdown 便于整理文字。`));
    } else {
      panel.append(el('p', '', '如需截图记录与导出，可点击工具栏「设置」，在底部「扩展功能」中开启。'));
    }
    const done = button('关闭', closePanel, 'bcm-primary'); panel.append(done); done.focus();
  }
  function pairingSettings(enableSync) {
    const section = el('fieldset', 'bcm-shortcut-section bcm-pairing bcm-pairing-body');
    section.setAttribute('aria-label', 'Fluent 配对');
    const intro = el('p', 'bcm-shortcut-hint', '从 Fluent 的「看剧采集」复制连接口令。');
    const diagnostic = el('p', 'bcm-pairing-diagnostic');
    if (missingGrants.length) {
      diagnostic.tabIndex = -1;
      diagnostic.textContent = `未检测到脚本管理器权限（缺少 ${missingGrants.join('、')}）。请用 Tampermonkey 或 ScriptCat 安装完整 .user.js，确认脚本有权在 B 站运行后刷新页面。`;
      section.append(diagnostic);
    }
    const codeInput = el('input');
    codeInput.type = 'password'; codeInput.autocomplete = 'off'; codeInput.spellcheck = false;
    codeInput.placeholder = '粘贴从 Fluent 复制的连接口令或配对码';
    const codeLabel = el('label', 'bcm-pairing-field');
    codeLabel.append(el('span', '', '配对口令'), codeInput);
    const baseInput = el('input');
    baseInput.type = 'text'; baseInput.autocomplete = 'off'; baseInput.spellcheck = false;
    baseInput.placeholder = DEFAULT_SYNC_BASE;
    const baseLabel = el('label', 'bcm-pairing-field');
    baseLabel.append(el('span', '', '本机地址'), baseInput);
    const autoInput = el('input'); autoInput.type = 'checkbox';
    const autoLabel = el('label', 'bcm-checkbox-row');
    autoLabel.append(el('span', '', '记录后自动发送'), autoInput);
    const status = el('p', 'bcm-pairing-status');
    status.setAttribute('role', 'status');
    let busy = false;

    function setStatus(message, state = '') {
      status.textContent = message;
      status.dataset.state = state;
    }
    function run(event, action) {
      if (!event.isTrusted || busy) return;
      busy = true; updateControls();
      Promise.resolve().then(action).catch(error => setStatus(error.message, 'error')).finally(() => {
        busy = false;
        if (section.isConnected) updateControls();
      });
    }
    function updateControls() {
      const paired = Boolean(settings.getSync().token);
      connect.disabled = codeInput.disabled = busy || missingGrants.length > 0;
      test.hidden = clear.hidden = !paired;
      test.disabled = busy || !paired || !request;
      clear.disabled = busy || !paired || missingStorage.length > 0;
      baseInput.disabled = autoInput.disabled = busy || missingStorage.length > 0;
    }
    function applySaved(pairing) {
      baseInput.value = pairing.base;
      autoInput.checked = pairing.auto;
      setStatus(pairing.token ? '已保存配对口令。' : '');
      updateControls();
    }
    async function connectFluent() {
      const draft = parseSyncCode(codeInput.value, baseInput.value);
      setStatus('正在保存配对口令…');
      await enableSync(draft);
      codeInput.value = '';
      const pairing = settings.getSync();
      applySaved(pairing);
      setStatus('已保存，正在测试连接…');
      try {
        await sync.ping(pairing);
        setStatus('已连接本机 Fluent，新记录将自动同步。', 'success');
        void catchUp();
      } catch (error) {
        setStatus(`配对已保存。${error.message}。`, 'error');
      }
    }
    const connect = button('一键连接并开启自动同步', event => run(event, connectFluent), 'bcm-primary');
    const test = button('测试连接', event => run(event, async () => {
      setStatus('正在测试连接…');
      await sync.ping();
      setStatus(settings.getSync().auto ? '已连接本机 Fluent，新记录将自动同步。' : '已连接本机 Fluent。', 'success');
      void catchUp();
    }));
    const clear = button('清除配对', event => run(event, async () => {
      const pairing = await settings.setSync({ base: settings.getSync().base, token: '', auto: false });
      codeInput.value = '';
      applySaved(pairing);
      setStatus('已清除配对。场景仍可通过 JSON 导出。');
      void refreshSyncStatus();
    }));
    codeInput.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      if (!connect.disabled) run(event, connectFluent);
    });
    const actions = el('div', 'bcm-panel-actions');
    actions.append(connect, test, clear);
    section.append(intro, codeLabel, actions, status, baseLabel, autoLabel);
    const initial = settings.getSync();
    applySaved(initial);
    let loaded = false;
    function load() {
      if (loaded) return;
      loaded = true;
      Promise.resolve(settings.readySync()).then(() => {
        if (!busy && baseInput.value === initial.base && autoInput.checked === initial.auto) applySaved(settings.getSync());
      }).catch(fail);
    }

    async function savePreferences() {
      await settings.readySync();
      if (busy) throw new Error('请等当前配对操作完成');
      const saved = settings.getSync();
      if (baseInput.value.trim() === saved.base && autoInput.checked === saved.auto) return saved;
      const base = normalizeSyncBase(baseInput.value);
      if (saved.token && base !== saved.base) {
        throw new Error('更换本机地址时，请粘贴对应的配对口令并连接。');
      }
      return settings.setSync({ base, token: saved.token, auto: autoInput.checked });
    }
    return { section, load, focus: () => (codeInput.disabled ? diagnostic : codeInput).focus(), savePreferences, setStatus };
  }

  function showSettings({ focusPairing = false } = {}) {
    if (!snapshot) return;
    const savedConfig = settings.get(snapshot.identity.seriesId);
    showPanel('设置', `v${VERSION}`);
    panel.append(el('p', '', '遮罩位置按剧集保存，其他设置全局生效。'));
    const form = el('form'); const inputs = new Map();
    const add = (key, label, type, min, max, step) => {
      const row = el('label'); row.append(el('span', '', label));
      const input = el(type === 'select' ? 'select' : 'input'); input.name = key;
      if (type === 'select') {
        for (const [value, text] of [['blur', '羽化模糊'], ['solid', '不透明遮挡']]) { const opt = el('option', '', text); opt.value = value; input.append(opt); }
        input.value = savedConfig[key];
      } else {
        input.type = type;
        input.value = savedConfig[key]; input.min = min; input.max = max; input.step = step ?? 1; input.required = true;
      }
      row.append(input); form.append(row); inputs.set(key, input);
    };
    add('mode', '遮挡方式', 'select'); add('blur', '模糊强度', 'number', 0, 40);
    const shortcutDrafts = { ...savedConfig.shortcuts };
    const shortcutInputs = new Map();
    const studyRows = [];
    const studyInput = el('input'); studyInput.type = 'checkbox'; studyInput.name = 'studyTools';
    const fluentInput = el('input'); fluentInput.type = 'checkbox'; fluentInput.name = 'fluentSync';
    studyInput.checked = isStudyEnabled();
    fluentInput.checked = isFluentEnabled();
    let featuresEdited = false;
    const shortcutSection = el('fieldset', 'bcm-shortcut-section');
    const shortcutHeader = el('div', 'bcm-shortcut-header');
    shortcutSection.append(el('legend', '', '快捷键'));
    shortcutHeader.append(el('p', 'bcm-shortcut-hint', '点击按键框录入，按 Esc 取消。'), button('恢复默认快捷键', () => {
      for (const id of studyInput.checked ? shortcutInputs.keys() : CORE_SHORTCUT_IDS) {
        shortcutDrafts[id] = DEFAULT_SHORTCUTS[id];
        shortcutInputs.get(id).value = formatShortcut(shortcutDrafts[id]);
      }
    }, 'bcm-shortcut-reset'));
    shortcutSection.append(shortcutHeader);
    for (const action of SHORTCUT_ACTIONS) {
      const row = el('div', 'bcm-shortcut-row');
      const id = `bcm-shortcut-${action.id}`;
      const label = el('label', 'bcm-shortcut-label', action.label);
      label.htmlFor = id;
      const control = el('div', 'bcm-shortcut-control');
      const input = el('input', 'bcm-shortcut-input');
      input.id = id;
      input.type = 'text';
      input.readOnly = true;
      input.dataset.shortcutAction = action.id;
      input.setAttribute('aria-label', `${action.label}快捷键`);
      input.value = formatShortcut(shortcutDrafts[action.id]);
      let pendingModifier = null;
      input.addEventListener('focus', () => {
        pendingModifier = null;
        input.dataset.recording = 'true';
        input.value = '请按下快捷键…';
      });
      input.addEventListener('blur', () => {
        delete input.dataset.recording;
        input.value = formatShortcut(shortcutDrafts[action.id]);
      });
      input.addEventListener('keydown', event => {
        if (event.key === 'Tab' && !event.ctrlKey && !event.altKey && !event.metaKey) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.key === 'Escape') { input.blur(); return; }
        if (event.isComposing || event.repeat) return;
        const spec = eventToShortcut(event, { allowModifierOnly: action.allowModifierOnly });
        if (!spec) return;
        if (action.allowModifierOnly && ['Alt', 'Shift', 'Ctrl'].includes(spec)) {
          pendingModifier = spec;
          input.value = formatShortcut(spec);
        } else {
          pendingModifier = null;
          shortcutDrafts[action.id] = spec;
          input.blur();
        }
      });
      input.addEventListener('keyup', event => {
        if (pendingModifier && matchesPeekRelease(event, pendingModifier) && input.dataset.recording === 'true') {
          event.preventDefault();
          event.stopPropagation();
          shortcutDrafts[action.id] = pendingModifier;
          pendingModifier = null;
          input.blur();
        }
      });
      const clearBtn = button('禁用', () => {
        shortcutDrafts[action.id] = '';
        input.value = formatShortcut('');
      }, 'bcm-shortcut-clear');
      clearBtn.setAttribute('aria-label', `禁用${action.label}快捷键`);
      control.append(input, clearBtn);
      row.append(label, control);
      shortcutSection.append(row);
      shortcutInputs.set(action.id, input);
      if (action.feature === 'study') studyRows.push(row);
    }
    form.append(shortcutSection);
    const actions = el('div', 'bcm-panel-actions');
    const submit = el('button', 'bcm-primary', '保存设置'); submit.type = 'submit';
    function validateShortcuts(study) {
      const conflict = findShortcutConflict(shortcutDrafts, study ? null : CORE_SHORTCUT_IDS);
      if (conflict) throw new Error(`快捷键冲突：「${conflict.first.label}」与「${conflict.second.label}」不能同为 ${formatShortcut(conflict.shortcut)}`);
      const shortcuts = { ...shortcutDrafts };
      if (!study) {
        const coreKeys = new Set(CORE_SHORTCUT_IDS.map(id => shortcuts[id]));
        for (const id of STUDY_SHORTCUT_IDS) if (coreKeys.has(shortcuts[id])) shortcuts[id] = '';
      }
      return shortcuts;
    }
    const extensions = el('details', 'bcm-extensions');
    const summary = el('summary');
    const extensionsBody = el('div', 'bcm-extensions-body');
    function extensionCard(input, title, description) {
      const card = el('div', 'bcm-extension-card');
      const label = el('label', 'bcm-checkbox-row');
      const hint = el('p', '', description); hint.id = `bcm-${input.name}-hint`;
      input.setAttribute('aria-describedby', hint.id);
      label.append(el('span', '', title), input);
      card.append(label, hint);
      return card;
    }
    const studyCard = extensionCard(studyInput, '启用场景记录库', '保存截图和时间点，回听、写备注或导出。关闭后仍保留记录。');
    const fluentCard = extensionCard(fluentInput, '启用本机 Fluent 同步', '仅限配套桌面学习器 Fluent 用户，普通看剧与记录库无需开启。');
    const pairing = pairingSettings(async draft => {
      const shortcuts = validateShortcuts(true);
      const seriesId = configSeries;
      const featurePatch = { studyTools: true, fluentSync: true, shortcuts };
      submit.disabled = studyInput.disabled = fluentInput.disabled = true;
      try {
        await settings.setSync({ ...draft, auto: true });
        await saveSettings(seriesId, featurePatch, { syncNow: false });
        void refreshSyncStatus();
      } finally {
        submit.disabled = studyInput.disabled = fluentInput.disabled = false;
      }
    });
    function renderExtensions() {
      const study = studyInput.checked, fluent = fluentInput.checked;
      summary.textContent = fluent ? '扩展功能（已开启记录库与 Fluent 同步）' :
        study ? '扩展功能（已开启记录库）' : '扩展功能（场景记录与外部联动）';
      for (const row of studyRows) row.hidden = !study;
      pairing.section.hidden = !fluent;
      if (fluent && extensions.open) pairing.load();
    }
    studyInput.addEventListener('change', () => {
      featuresEdited = true;
      if (!studyInput.checked) fluentInput.checked = false;
      renderExtensions();
    });
    fluentInput.addEventListener('change', () => {
      featuresEdited = true;
      if (fluentInput.checked) studyInput.checked = true;
      renderExtensions();
    });
    extensions.addEventListener('toggle', renderExtensions);
    fluentCard.append(pairing.section);
    extensionsBody.append(studyCard, fluentCard);
    extensions.append(summary, extensionsBody);
    extensions.open = focusPairing;
    renderExtensions();
    refreshPanelFeatures = () => {
      if (featuresEdited) return;
      studyInput.checked = isStudyEnabled();
      fluentInput.checked = isFluentEnabled();
      renderExtensions();
    };
    form.append(extensions);
    actions.append(submit, button('重置本剧位置', async () => {
      const seriesId = configSeries;
      try {
        const saved = await settings.reset(seriesId);
        if (seriesId === configSeries) {
          config = saved; paint(); notify('本剧遮罩已恢复默认位置');
        }
      } catch (error) { fail(error); }
    }), button('关闭', closePanel));
    form.append(actions); form.addEventListener('submit', async event => {
      event.preventDefault();
      if (!event.isTrusted || submit.disabled) return;
      const patch = {};
      for (const [key, input] of inputs) patch[key] = input.tagName === 'SELECT' ? input.value : Number(input.value);
      const study = featuresEdited ? studyInput.checked : isStudyEnabled();
      const fluent = featuresEdited ? fluentInput.checked : isFluentEnabled();
      if (featuresEdited) Object.assign(patch, { studyTools: study, fluentSync: fluent });
      const seriesId = configSeries;
      submit.disabled = true;
      try {
        patch.shortcuts = validateShortcuts(study);
        let savedPairing;
        if (fluent && fluentInput.checked) {
          try { savedPairing = await pairing.savePreferences(); }
          catch (error) { extensions.open = true; pairing.setStatus(error.message, 'error'); return; }
        }
        await saveSettings(seriesId, patch);
        if (form.isConnected) closePanel();
        notify(savedPairing?.auto && !savedPairing.token ? '设置已保存，配对后才会自动发送。' : '设置已保存');
      } catch (error) { fail(error); }
      finally { submit.disabled = false; }
    });
    panel.append(form);
    if (focusPairing) pairing.focus();
    else inputs.get('mode').focus();
  }
  const notebook = createNotebook({ repo, player, notify, version: VERSION, syncControls: notebookSync,
    onChange: () => Promise.all([updateCount(), refreshSyncStatus()]), onOpen: catchUp,
    onHelp: showHelp, onSettings: showSettings, onSync: ids => sync.push(ids).finally(refreshSyncStatus) });
  root.append(notebook.element);

  function renderDockFeatures() {
    if (!dock) return;
    for (const action of ['capture', 'notebook']) dock.querySelector(`[data-action="${action}"]`).hidden = !isStudyEnabled();
    dockConnect.hidden = !isFluentEnabled() || Boolean(syncView);
    renderSyncStatus(dockSync);
  }

  function applyFeatureState({ syncNow = true } = {}) {
    const saved = settings.get(configSeries);
    const wasStudyEnabled = isStudyEnabled();
    studyEnabled = settings.hasSavedFeature('studyTools') ? saved.studyTools : saved.studyTools || inferredStudyTools;
    fluentEnabled = studyEnabled && (settings.hasSavedFeature('fluentSync') ? saved.fluentSync : inferredFluentSync);
    if (!fluentEnabled) { syncGeneration++; syncView = null; }
    renderDockFeatures();
    renderSyncStatus(notebookSync);
    refreshPanelFeatures?.();
    notebook.setSyncEnabled(fluentEnabled);
    player.setPreCaptureEnabled(studyEnabled);
    if (studyEnabled) {
      if (!wasStudyEnabled) void repo.ready().then(updateCount).catch(error => { if (isStudyEnabled()) fail(error); });
      resumePendingSeek();
    } else {
      countGeneration++;
      if (notebook.isOpen()) void notebook.close({ immediate: true }).catch(fail);
    }
    if (fluentEnabled && syncNow) void catchUp();
  }

  async function inferLegacyFeatures() {
    const revision = featureRevision;
    await settings.ready(configSeries);
    if (settings.hasSavedFeature('studyTools') && !settings.get(configSeries).studyTools) return;
    if (!settings.hasSavedFeature('fluentSync')) await settings.readySync();
    const paired = Boolean(settings.getSync().token);
    const usedStudy = !settings.hasSavedFeature('studyTools') &&
      (paired || settings.hasCustomizedStudyShortcut() || await repo.hasStoredNotes().catch(() => false));
    if (revision !== featureRevision) return;
    const patch = {};
    if (usedStudy && !settings.hasSavedFeature('studyTools')) patch.studyTools = inferredStudyTools = true;
    if (paired && !settings.hasSavedFeature('fluentSync') && (usedStudy || settings.get(configSeries).studyTools)) {
      patch.fluentSync = inferredFluentSync = true;
    }
    if (Object.keys(patch).length) {
      try { await settings.patch(configSeries, patch); } catch { /* Inferred features are still available this session. */ }
    }
  }

  async function saveSettings(seriesId, patch, options) {
    if (Object.hasOwn(patch, 'studyTools')) featureRevision++;
    await settings.patch(seriesId, patch);
    refreshFeatureState(options);
  }

  function resumePendingSeek() {
    if (!snapshot || !isStudyEnabled() || initialized) return;
    initialized = true;
    player.resumePendingSeek().then(result => {
      if (!result.resumed || !isStudyEnabled()) return;
      notify('已定位记录片段');
      player.getCurrent()?.media.play?.().catch(() => notify('已定位记录片段，点击播放继续'));
    }).catch(fail);
  }

  function toggleNotebook() {
    if (isStudyEnabled()) void notebook.toggle().catch(fail);
  }

  async function updateCount() {
    const generation = ++countGeneration; const sid = snapshot?.identity.seriesId;
    if (!sid || !isStudyEnabled()) return;
    try {
      const total = await repo.count(sid);
      if (generation === countGeneration && dock) dock.querySelector('[data-action="notebook"]').textContent = `记录库 ${total}`;
    } catch { /* Initial load/capture shows the actual error; never replace it with a fake count. */ }
  }
  async function saveGeometry() {
    clearTimeout(saveTimer); saveTimer = null;
    if (!geometryDirty || !config || !configSeries) return;
    const seriesId = configSeries;
    const { left, top, width, height } = config;
    geometryDirty = false;
    try {
      await settings.patch(seriesId, { left, top, width, height });
    } catch (error) {
      if (seriesId === configSeries) geometryDirty = true;
      fail(error);
    }
  }
  function paint() {
    frame = null;
    positionNotification();
    if (!mask || !snapshot || !config) return;
    const rect = player.getVideoRect(); if (!rect) return;
    Object.assign(mask.style, {
      left: `${rect.left + rect.width * config.left / 100}px`,
      top: `${rect.top + rect.height * config.top / 100}px`,
      width: `${rect.width * config.width / 100}px`, height: `${rect.height * config.height / 100}px`,
    });
    mask.style.setProperty('--bcm-blur', `${config.blur}px`);
    mask.hidden = !config.enabled;
    for (const [name, active] of [['bcm-edit', edit], ['bcm-peek', peek], ['bcm-wheeling', wheeling], ['bcm-solid', config.mode === 'solid']]) mask.classList.toggle(name, active);
    if (dock) {
      dock.querySelector('[data-action="toggle"]').textContent = config.enabled ? '遮罩 开' : '遮罩 关';
      dock.querySelector('[data-action="edit"]').textContent = edit ? '完成调节' : '调节';
      dock.querySelector('[data-action="toggle"]').setAttribute('aria-pressed', String(config.enabled));
      dock.querySelector('[data-action="edit"]').setAttribute('aria-pressed', String(edit));
    }
  }
  function schedulePaint() { if (frame == null) frame = requestAnimationFrame(paint); }
  function wakeDock() {
    if (!dock) return;
    dock.classList.remove('bcm-idle'); clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (dock && !edit && !notebook.isOpen() && panel.hidden && !dock.matches(':hover,:focus-within')) dock.classList.add('bcm-idle');
    }, 2500);
  }
  function toggleEdit() {
    if (!snapshot) return; edit = !edit;
    if (edit && !config.enabled) void setMaskEnabled(true);
    paint(); wakeDock();
    notify(edit ? '拖动遮罩或边缘手柄调整，完成后点击「完成调节」' : '遮罩已锁定');
  }
  async function setMaskEnabled(enabled) {
    const seriesId = configSeries;
    const revision = ++enabledRevision;
    config.enabled = enabled;
    paint(); wakeDock();
    try {
      const saved = await settings.patch(seriesId, { enabled });
      if (seriesId === configSeries && enabledRevision === revision && config.enabled !== saved.enabled) {
        config.enabled = saved.enabled;
        paint();
      }
    }
    catch (error) {
      if (seriesId === configSeries && enabledRevision === revision) {
        config.enabled = settings.get(seriesId).enabled;
        paint();
      }
      fail(error);
    }
  }
  function toggleMask() { if (snapshot) void setMaskEnabled(!config.enabled); }
  async function capture(event) {
    if (captureBusy || !snapshot || !isStudyEnabled()) return;
    captureBusy = true;
    try {
      const current = player.getCurrent();
      const geometry = current?.identity.seriesId === configSeries ? config : settings.get(current?.identity.seriesId);
      const { left, top, width, height } = geometry;
      const shot = await player.capture();
      const note = {
        id: `note_${crypto.randomUUID()}`, ...shot.identity, time: shot.time, timeStr: formatTime(shot.time),
        userNote: '', createdAt: Date.now(), maskRect: { left, top, width, height },
      };
      if (shot.imageBlob) note.imageBlob = shot.imageBlob;
      if (shot.contextFrames) note.contextFrames = shot.contextFrames;
      if (shot.captionText) note.captionText = shot.captionText;
      await repo.save(note);
      notify(shot.imageBlob ? `已记录 ${note.timeStr}` : `已记录 ${note.timeStr}，截图不可用`, { kind: 'success', duration: 1600 });
      if (event?.isTrusted) catchUp();
      else void refreshSyncStatus();
      void updateCount();
      if (notebook.isOpen()) void notebook.refresh();
    } catch (error) { fail(error); }
    finally { captureBusy = false; }
  }
  function cancelDrag(save = true) {
    if (!drag) return; const pointer = drag.pointerId; drag = null;
    try { if (mask?.hasPointerCapture(pointer)) mask.releasePointerCapture(pointer); } catch { /* Pointer already canceled. */ }
    if (save) saveGeometry();
  }
  function mount(current) {
    cancelDrag();
    mountAbort?.abort(); resizeObserver?.disconnect(); clearTimeout(hideTimer);
    mask?.remove(); dock?.remove(); mask = dock = dockSync = dockConnect = null;
    if (container?.dataset.bcmPositionOwner === VERSION) {
      container.style.position = container.dataset.bcmPreviousPosition || ''; delete container.dataset.bcmPositionOwner; delete container.dataset.bcmPreviousPosition;
    }
    container = current?.container;
    if (!container) return;
    mountAbort = new AbortController(); const signal = mountAbort.signal;
    if (getComputedStyle(container).position === 'static') {
      container.dataset.bcmPreviousPosition = container.style.position; container.dataset.bcmPositionOwner = VERSION; container.style.position = 'relative';
    }
    mask = el('div', 'bcm-mask bcm-theme'); mask.setAttribute('aria-label', '中文字幕遮罩');
    const tools = el('div', 'bcm-mask-tools'); tools.append(el('span', '', '调整字幕区域'), button('完成', toggleEdit)); mask.append(tools);
    for (const pos of ['n','s','e','w','nw','ne','sw','se']) { const h = el('span', 'bcm-handle'); h.dataset.handle = pos; mask.append(h); }
    mask.addEventListener('dblclick', event => { event.stopPropagation(); toggleEdit(); }, { signal });
    mask.addEventListener('click', event => {
      event.stopPropagation();
      if (!edit && !event.target.closest('button')) {
        const media = player.getCurrent()?.media;
        if (media?.paused) media.play?.().catch(fail);
        else media?.pause?.();
      }
    }, { signal });
    mask.addEventListener('pointerdown', event => {
      if (!edit || event.button !== 0 || event.target.closest('button')) return;
      event.preventDefault(); event.stopPropagation();
      const rect = player.getVideoRect(); if (!rect?.width || !rect?.height) return;
      drag = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, rect, initial: { ...config }, handle: event.target.dataset.handle || '' };
      mask.setPointerCapture(event.pointerId);
    }, { signal });
    mask.addEventListener('pointermove', event => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      const dx = (event.clientX - drag.x) / drag.rect.width * 100, dy = (event.clientY - drag.y) / drag.rect.height * 100;
      let { left, top, width, height } = drag.initial;
      if (!drag.handle) { left = clamp(left + dx, 0, 100 - width); top = clamp(top + dy, 0, 100 - height); }
      else {
        if (drag.handle.includes('w')) { const next = clamp(left + dx, 0, left + width - 5); width += left - next; left = next; }
        if (drag.handle.includes('e')) width = clamp(width + dx, 5, 100 - left);
        if (drag.handle.includes('n')) { const next = clamp(top + dy, 0, top + height - 2); height += top - next; top = next; }
        if (drag.handle.includes('s')) height = clamp(height + dy, 2, 100 - top);
      }
      Object.assign(config, { left, top, width, height }); geometryDirty = true; schedulePaint();
    }, { signal });
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) mask.addEventListener(type, () => cancelDrag(), { signal });
    dock = el('div', 'bcm-dock bcm-theme'); dock.setAttribute('role', 'toolbar'); dock.setAttribute('aria-label', `中文字幕遮罩 v${VERSION}`);
    for (const [name, title, action] of [
      ['version', '设置', showSettings], ['toggle', '遮罩 开', toggleMask], ['edit', '调节', toggleEdit],
      ['capture', '记录', capture], ['notebook', '记录库', toggleNotebook], ['help', '帮助', showHelp],
    ]) {
      const b = button(title, event => { try { action(event); } catch (error) { fail(error); } }, name === 'version' ? 'bcm-version-button' : '');
      if (name === 'version') b.title = `打开设置（v${VERSION}）`;
      b.dataset.action = name; dock.append(b);
    }
    dockSync = syncControls();
    dockConnect = button('连接 Fluent', () => showSettings({ focusPairing: true }), 'bcm-connect-button');
    dockConnect.dataset.action = 'connect';
    dock.append(dockConnect, dockSync);
    renderDockFeatures();
    container.append(mask, dock);
    container.addEventListener('pointermove', wakeDock, { signal, passive: true });
    container.addEventListener('pointerenter', wakeDock, { signal, passive: true });
    dock.addEventListener('focusin', wakeDock, { signal });
    if (window.ResizeObserver) { resizeObserver = new ResizeObserver(schedulePaint); resizeObserver.observe(container); if (current.media) resizeObserver.observe(current.media); }
    paint(); wakeDock();
  }
  function fullscreen() {
    const full = document.fullscreenElement;
    const parent = full && !['VIDEO', 'CANVAS', 'BWP-VIDEO'].includes(full.tagName) ? full : document.body;
    if (root.parentElement !== parent) parent.append(root);
    schedulePaint();
  }
  const unsubscribe = player.subscribe(current => {
    const prev = snapshot;
    if (current?.identity.seriesId !== configSeries) {
      if (drag || saveTimer) { cancelDrag(); saveGeometry(); }
      configSeries = current?.identity.seriesId;
      if (configSeries) {
        const seriesId = configSeries;
        config = settings.get(seriesId);
        if (!gmGet && gmGetAsync) void settings.ready(seriesId).then(() => {
          if (seriesId === configSeries && !geometryDirty) {
            config = settings.get(seriesId);
            paint();
          }
        }).catch(fail);
      }
      edit = peek = wheeling = false;
    }
    snapshot = current;
    const remount = !current || current.container !== container || current.media !== prev?.media;
    if (remount) mount(current);
    else paint();
    if (remount || current?.identity.seriesId !== prev?.identity.seriesId) {
      dock?.querySelector('[data-action="notebook"]').replaceChildren('记录库');
      updateCount();
    }
    if (current?.identity.seriesId !== prev?.identity.seriesId ||
        current?.identity.source.sourceId !== prev?.identity.source.sourceId) notebook.refreshSource();
    resumePendingSeek();
    fullscreen();
  });
  const events = new AbortController();
  window.addEventListener('wheel', event => {
    if (!snapshot || !panel.hidden || !event.altKey || event.ctrlKey || event.metaKey || !config.enabled || edit || editable(event) || !container.contains(event.target) || !event.deltaY) return;
    event.preventDefault(); event.stopImmediatePropagation();
    config.top = clamp(config.top + (event.deltaY > 0 ? .5 : -.5), 0, 100 - config.height);
    geometryDirty = true;
    wheeling = true; paint(); wakeDock(); clearTimeout(wheelTimer); clearTimeout(saveTimer);
    saveTimer = setTimeout(saveGeometry, 180);
    wheelTimer = setTimeout(() => { wheeling = false; paint(); }, 600);
  }, { capture: true, passive: false, signal: events.signal });
  window.addEventListener('keydown', event => {
    if (event.target?.dataset?.shortcutAction) return;
    if (event.key === 'Escape') {
      if (!panel.hidden) { event.stopPropagation(); closePanel(); }
      else if (notebook.isOpen()) { event.stopPropagation(); notebook.close().catch(fail); }
      else if (edit) { edit = false; cancelDrag(); paint(); }
      return;
    }
    if (!snapshot || !panel.hidden || editable(event) || event.isComposing) return;
    const spec = eventToShortcut(event, { allowModifierOnly: true });
    if (!spec || yieldsToFocusedControl(event, spec)) return;
    const shortcuts = config.shortcuts || DEFAULT_SHORTCUTS;
    if (spec === shortcuts.peek) {
      if (!peek) { peek = true; paint(); }
      if (!['Alt', 'Shift', 'Ctrl'].includes(shortcuts.peek)) { event.preventDefault(); event.stopImmediatePropagation(); }
      return;
    }
    if (event.repeat) return;
    let action;
    if (spec === shortcuts.toggleMask) action = toggleMask;
    else if (spec === shortcuts.editMask) action = toggleEdit;
    else if (isStudyEnabled() && spec === shortcuts.capture) action = capture;
    else if (isStudyEnabled() && spec === shortcuts.notebook) action = toggleNotebook;
    if (action) {
      event.preventDefault(); event.stopImmediatePropagation();
      try { action(event); } catch (error) { fail(error); }
      if (action !== capture) wakeDock();
    }
  }, { capture: true, signal: events.signal });
  window.addEventListener('keyup', event => {
    if (peek && matchesPeekRelease(event, config?.shortcuts?.peek ?? DEFAULT_SHORTCUTS.peek)) { peek = false; paint(); }
  }, { signal: events.signal });
  window.addEventListener('blur', () => { peek = false; cancelDrag(); paint(); }, { signal: events.signal });
  document.addEventListener('fullscreenchange', fullscreen, { signal: events.signal });
  window.addEventListener('resize', schedulePaint, { passive: true, signal: events.signal });
  window.addEventListener('scroll', () => {
    if (!notification.hidden) schedulePaint();
  }, { capture: true, passive: true, signal: events.signal });
  function refreshFeatureState(options) {
    applyFeatureState(options);
    if (snapshot) {
      const saved = settings.get(configSeries);
      if (geometryDirty) {
        const { left, top, width, height } = config;
        Object.assign(saved, { left, top, width, height });
      }
      config = saved; peek = false; paint();
    }
  }
  async function resumeForeground() {
    if (document.hidden) return;
    if (!gmGet && gmGetAsync) await settings.ready(configSeries, { refresh: true });
    refreshFeatureState();
    void updateCount();
    if (isStudyEnabled() && notebook.isOpen()) void notebook.refresh();
  }
  document.addEventListener('visibilitychange', () => {
    void resumeForeground().catch(fail);
  }, { signal: events.signal });
  window.addEventListener('pageshow', event => { if (event.persisted) void resumeForeground().catch(fail); }, { signal: events.signal });
  window.addEventListener('pagehide', () => { saveGeometry(); }, { signal: events.signal });
  window.addEventListener('unload', () => {
    unsubscribe(); player.dispose(); notebook.dispose(); settings.dispose(); repo.close();
    events.abort(); mountAbort?.abort(); resizeObserver?.disconnect();
    for (const timer of [hideTimer, wheelTimer, saveTimer, toastTimer]) clearTimeout(timer);
    if (frame != null) cancelAnimationFrame(frame);
  }, { once: true });
  applyFeatureState({ syncNow: false });
  void inferLegacyFeatures().then(refreshFeatureState).catch(fail);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
else start();
