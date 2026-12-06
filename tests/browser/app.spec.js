import { test, expect } from '@playwright/test';
import { readFile, mkdir } from 'node:fs/promises';

const origin = 'https://www.bilibili.com';
const url = `${origin}/video/BV1xx411c7mD/`;
const fixture = await readFile(new URL('../fixtures/player.html', import.meta.url), 'utf8');
const script = await readFile(new URL('../../bilibili-caption-blur-mask.user.js', import.meta.url), 'utf8');
const globalKey = 'bili_caption_mask_v240_global';
const syncKey = 'bili_caption_study_scene_sync';
const errorsByPage = new WeakMap();
test.beforeEach(({ page }) => {
  const errors = [];
  errorsByPage.set(page, errors);
  page.on('pageerror', error => errors.push(error.message));
});
test.afterEach(({ page }) => { expect(errorsByPage.get(page)).toEqual([]); });

async function boot(page) {
  await page.route(`${origin}/**`, route => route.fulfill({
    status: 200, contentType: route.request().url().includes('/__bcm__/bundle.js') ? 'text/javascript' : 'text/html',
    body: route.request().url().includes('/__bcm__/bundle.js') ? script : fixture,
  }));
  await page.goto(url);
  await expect(page.locator('#bcm-app')).toHaveAttribute('data-version', '3.3.1');
  await expect(page.locator('.bcm-dock')).toBeVisible();
  await page.waitForFunction(() => document.querySelector('video').readyState >= 2);
}
async function expandExtensions(page) {
  const extensions = page.locator('.bcm-extensions');
  if (!(await extensions.evaluate(element => element.open))) await extensions.locator('summary').click();
}
async function saveSettings(page) {
  await page.getByRole('button', { name: '保存设置', exact: true }).click();
  await expect(page.locator('.bcm-panel')).toBeHidden();
}
async function bootStudy(page) {
  await boot(page);
  await dockClick(page, 'version');
  await expandExtensions(page);
  await page.getByLabel('启用场景记录库').check();
  await saveSettings(page);
}
async function showPairing(page) {
  const connect = page.locator('.bcm-dock [data-action="connect"]');
  if (await connect.isVisible()) await dockClick(page, 'connect');
  else {
    await dockClick(page, 'version');
    await expandExtensions(page);
    await page.getByLabel('启用本机 Fluent 同步').check();
  }
}
async function dockClick(page, action) {
  await page.locator('.bpx-player-video-wrap').hover({ position: { x: 8, y: 8 } });
  await page.locator(`.bcm-dock [data-action="${action}"]`).click();
}
async function captureAndOpen(page) { await dockClick(page,'capture');await expect(page.locator('.bcm-notification')).toContainText('已记录');await dockClick(page,'notebook');await expect(page.locator('.bcm-note')).toHaveCount(1); }

async function downloadFile(page, format) {
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: `导出 ${format}`, exact: true }).click();
  const download = await pending;
  return { path: await download.path(), filename: download.suggestedFilename() };
}

test('fresh installs leave capture keys, storage and playback alone and allow reusing a hidden binding', async ({ page }) => {
  await page.addInitScript(() => {
    window.backgroundWork = { opens: 0, scheduledSamples: 0, samples: 0, keys: [] };
    const open = indexedDB.open.bind(indexedDB);
    indexedDB.open = (...args) => { if (args[0] === 'BiliCaptionStudyDB') backgroundWork.opens++; return open(...args); };
    const schedule = window.setTimeout.bind(window);
    window.setTimeout = (callback, delay, ...args) => {
      if (delay === 1500) backgroundWork.scheduledSamples++;
      return schedule(callback, delay, ...args);
    };
    const toBlob = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
      if (quality === 0.72) backgroundWork.samples++;
      return toBlob.call(this, callback, type, quality);
    };
    document.addEventListener('keydown', event => {
      if (['KeyC', 'KeyB'].includes(event.code)) backgroundWork.keys.push([event.code, event.defaultPrevented]);
    });
    window.GM_getValue = (key, fallback) => fallback;
  });
  await boot(page);
  const dock = page.getByRole('toolbar', { name: '中文字幕遮罩 v3.3.1' });
  await expect(dock.getByRole('button')).toHaveText(['设置', '遮罩 开', '调节', '帮助']);
  await page.locator('.bpx-player-video-wrap').focus();
  await page.keyboard.press('c');
  await page.keyboard.press('Alt+b');
  expect(await page.evaluate(() => backgroundWork.keys)).toEqual([['KeyC', false], ['KeyB', false]]);
  await expect(page.locator('.bcm-notification')).toBeHidden();
  await expect(page.locator('.bcm-notebook')).toBeHidden();

  const panel = page.locator('.bcm-panel');
  await mkdir('artifacts', { recursive: true });
  for (const [width, height] of [[1280, 850], [390, 780]]) {
    await page.setViewportSize({ width, height });
    await dockClick(page, 'help');
    await expect(panel.locator('dt')).toHaveCount(4);
    await expect(panel).not.toContainText(/Fluent|一键记录|开关记录库/);
    expect(await panel.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await panel.screenshot({ path: `artifacts/v3.3.1-mask-help-${width}.png` });
    await page.keyboard.press('Escape');
    await dockClick(page, 'version');
    await expect(panel.locator('.bcm-panel-version')).toHaveText('v3.3.1');
    await expect(panel.locator('details')).toHaveJSProperty('open', false);
    await expect(panel.locator('[data-shortcut-action]:visible')).toHaveCount(3);
    await expect(panel.locator('.bcm-pairing-body')).toBeHidden();
    expect(await panel.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await panel.screenshot({ path: `artifacts/v3.3.1-mask-settings-${width}.png` });
    await page.keyboard.press('Escape');
  }
  expect(await page.evaluate(async () => ({ ...backgroundWork, databases: await indexedDB.databases() })))
    .toEqual({ opens: 0, scheduledSamples: 0, samples: 0, keys: [['KeyC', false], ['KeyB', false]], databases: [] });
  expect(await page.evaluate(key => localStorage.getItem(key), globalKey)).toBeNull();

  await dockClick(page, 'version');
  await page.getByLabel('开关遮罩快捷键', { exact: true }).click();
  await page.keyboard.press('c');
  await saveSettings(page);
  expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).shortcuts.capture, globalKey)).toBe('');
  await page.reload();
  await expect(dock.getByRole('button')).toHaveCount(4);
  await page.keyboard.press('c');
  await expect(page.locator('.bcm-mask')).toBeHidden();
  await dockClick(page, 'version');
  await page.getByRole('button', { name: '恢复默认快捷键' }).click();
  await saveSettings(page);
  expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).shortcuts.capture, globalKey)).toBe('');
});

test('extensions opt into capture and Fluent separately and preserve data when switched off', async ({ page }) => {
  await page.addInitScript(() => {
    window.GM_getValue = (key, fallback) => sessionStorage.getItem(key) ?? fallback;
    window.GM_setValue = (key, value) => sessionStorage.setItem(key, value);
    window.syncRequests = [];
    window.GM_xmlhttpRequest = options => {
      syncRequests.push(options.method);
      options.onload({ status: 200, finalUrl: options.url,
        responseText: options.method === 'GET' ? '{"ok":true}' : '{"imported":1,"duplicates":0}' });
    };
    window.sampleCanvases = [];
    const encode = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
      if (quality === 0.72) sampleCanvases.push(this);
      return encode.call(this, callback, type, quality);
    };
  });
  await bootStudy(page);
  const dock = page.locator('.bcm-dock');
  const notebook = page.locator('.bcm-notebook');
  const panel = page.locator('.bcm-panel');
  const study = page.getByLabel('启用场景记录库');
  const fluent = page.getByLabel('启用本机 Fluent 同步');
  const send = page.getByRole('button', { name: '发送到本机学习器', includeHidden: true });
  await captureAndOpen(page);
  await expect(dock.locator('[data-action="connect"]')).toBeHidden();
  await expect(send).toBeHidden();
  await expect(notebook.locator('.bcm-sync-controls')).toBeHidden();
  expect(await page.evaluate(() => syncRequests)).toEqual([]);
  await page.waitForFunction(() => sampleCanvases.length > 0);

  await notebook.getByRole('button', { name: '设置' }).click();
  await expandExtensions(page);
  await study.uncheck();
  await expect(panel.locator('[data-shortcut-action]:visible')).toHaveCount(3);
  await fluent.check();
  await expect(study).toBeChecked();
  await expect(panel.locator('[data-shortcut-action]:visible')).toHaveCount(5);
  await mkdir('artifacts', { recursive: true });
  for (const [width, height] of [[1280, 850], [390, 780]]) {
    await page.setViewportSize({ width, height });
    for (const checkbox of [study, fluent, page.getByLabel('记录后自动发送')]) {
      expect(await checkbox.boundingBox()).toMatchObject({ width: 18, height: 18 });
    }
    for (const area of [panel, notebook]) {
      expect(await area.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    }
    await panel.screenshot({ path: `artifacts/v3.3.1-extensions-${width}.png` });
  }
  await page.getByLabel('配对口令').fill('transition-code');
  await page.getByRole('button', { name: '一键连接并开启自动同步' }).click();
  await expect(panel.getByText('已连接本机 Fluent，新记录将自动同步。')).toBeVisible();
  await expect(dock.getByRole('link', { name: '打开 Fluent ↗' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => syncRequests)).toEqual(['GET', 'GET', 'POST']);
  await saveSettings(page);
  await expect(send).toBeVisible();

  await notebook.getByRole('button', { name: '设置' }).click();
  await expandExtensions(page);
  await study.uncheck();
  await expect(fluent).not.toBeChecked();
  await expect(panel.locator('.bcm-pairing-body')).toBeHidden();
  await saveSettings(page);
  await expect(dock.getByRole('button')).toHaveCount(4);
  await expect(dock.locator('[data-action="version"]')).toBeFocused();
  await expect(notebook).toBeHidden();
  expect(await page.evaluate(() => sampleCanvases.every(canvas => canvas.width === 0 && canvas.height === 0))).toBe(true);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  expect(await page.evaluate(() => syncRequests)).toEqual(['GET', 'GET', 'POST']);
  await page.reload();
  await expect(dock.getByRole('button')).toHaveCount(4);
  await showPairing(page);
  await expect(page.getByLabel('记录后自动发送')).toBeChecked();
  await expect(panel.getByText('已保存配对口令。')).toBeVisible();
  await saveSettings(page);
  await dockClick(page, 'notebook');
  await expect(page.locator('.bcm-note')).toHaveCount(1);
  await expect(send).toBeVisible();
});

test('old local notes enable the library while old mask settings and an empty database stay in pure mode', async ({ page }) => {
  await bootStudy(page);
  const notebookButton = page.locator('[data-action="notebook"]');
  const dock = page.locator('.bcm-dock');
  await expect(notebookButton).toHaveText('记录库 0');
  await page.evaluate(key => localStorage.setItem(key, '{"mode":"solid","blur":20}'), globalKey);
  await page.reload();
  await expect(page.locator('.bcm-mask')).toHaveClass(/bcm-solid/);
  await expect(dock.getByRole('button')).toHaveCount(4);
  await dockClick(page, 'version');
  await expandExtensions(page);
  await page.getByLabel('启用场景记录库').check();
  await saveSettings(page);
  await captureAndOpen(page);
  await page.evaluate(key => localStorage.setItem(key, '{"mode":"solid","blur":20}'), globalKey);
  await page.reload();
  await expect(notebookButton).toHaveText('记录库 1');
  await expect(dock.locator('[data-action="connect"]')).toBeHidden();
  expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).studyTools, globalKey)).toBe(true);
  await dockClick(page, 'notebook');
  await expect(page.locator('.bcm-note')).toHaveCount(1);
});

test('GM4 upgrades a saved Fluent pairing and honors an explicit opt-out after reload', async ({ page }) => {
  await page.addInitScript(({ syncKey }) => {
    window.GM = {
      async getValue(key, fallback) {
        return sessionStorage.getItem(key) ?? (key === syncKey ? '{"base":"http://localhost:8082","token":"old-code"}' : fallback);
      },
      async setValue(key, value) { sessionStorage.setItem(key, value); },
      async xmlHttpRequest() { throw new Error('Unexpected sync request'); },
    };
  }, { syncKey });
  await boot(page);
  const dock = page.locator('.bcm-dock');
  await expect(dock.getByRole('link', { name: '打开 Fluent ↗' })).toBeVisible();
  expect(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), globalKey))
    .toMatchObject({ studyTools: true, fluentSync: true });
  await dockClick(page, 'version');
  await expandExtensions(page);
  await page.getByLabel('启用场景记录库').uncheck();
  await saveSettings(page);
  await page.reload();
  await expect(dock.getByRole('button')).toHaveCount(4);
  await dockClick(page, 'version');
  await expandExtensions(page);
  await expect(page.getByLabel('启用场景记录库')).not.toBeChecked();
  await expect(page.getByLabel('启用本机 Fluent 同步')).not.toBeChecked();
  await page.evaluate(key => {
    sessionStorage.setItem(key, '{"studyTools":true,"fluentSync":true}');
    document.dispatchEvent(new Event('visibilitychange'));
  }, globalKey);
  await expect(page.getByLabel('启用本机 Fluent 同步')).toBeChecked();
  await expect(dock.getByRole('link', { name: '打开 Fluent ↗' })).toBeVisible();
});

test('capture, safely edit, reload, search, delete and undo retain a committed image note', async ({ page }) => {
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  await bootStudy(page);await captureAndOpen(page);
  const input=page.locator('.bcm-note-input');
  await input.fill('<b>literal markup</b> tomorrow');
  await page.getByRole('button',{name:'关闭记录库',exact:true}).click();
  // The notebook hides only after its drafts commit; reloading sooner abandons the write.
  await expect(page.locator('.bcm-notebook')).toBeHidden();
  await page.reload();await dockClick(page,'notebook');
  await expect(input).toHaveValue('<b>literal markup</b> tomorrow');
  await expect(page.locator('.bcm-note b')).toHaveCount(0);
  await page.getByRole('searchbox',{name:'搜索记录'}).fill('tomorrow');
  await expect(page.locator('.bcm-note')).toHaveCount(1);
  await expect(page.locator('.bcm-note img')).toBeVisible();
  await page.getByRole('button',{name:/删除 .* 的记录/}).click();
  await expect(page.locator('.bcm-note')).toHaveCount(0);
  await page.getByRole('button',{name:'撤销删除',exact:true}).click();
  await expect(page.locator('.bcm-note')).toHaveCount(1);
  expect(errors).toEqual([]);
});

test('real IndexedDB backup downloads and imports into a fresh browser context', async ({ page, browser }) => {
  await bootStudy(page);await captureAndOpen(page);
  const { path } = await downloadFile(page, 'JSON');
  const data=JSON.parse(await readFile(path,'utf8'));expect(data.notes).toHaveLength(1);expect(data.notes[0].imageUrl).toMatch(/^data:image\/jpeg/);
  const context=await browser.newContext();const target=await context.newPage();await bootStudy(target);await dockClick(target,'notebook');
  await target.locator('.bcm-notebook input[type=file]').setInputFiles(path);
  await expect(target.getByRole('region',{name:'备份导入预览'})).toBeVisible();
  await expect(target.locator('.bcm-note')).toHaveCount(0);
  await target.getByRole('button',{name:'确认导入',exact:true}).click();
  await expect(target.locator('.bcm-note')).toHaveCount(1);
  await context.close();
});

test('scopes update across parts and all three formats download the requested records', async ({ page }) => {
  await bootStudy(page);
  await captureAndOpen(page);
  await expect(page.locator('.bcm-tag-series')).toHaveText('英语练习片段');
  await expect(page.locator('.bcm-tag-episode')).toHaveText('第一段');
  await page.locator('.bcm-note-input').fill('thumb through');
  await page.getByRole('button', { name: '关闭记录库' }).click();
  await expect(page.locator('.bcm-notebook')).toBeHidden();
  await page.goto(`${origin}/video/BV1Q541167Qg/`);
  await page.waitForFunction(() => document.querySelector('video').readyState >= 2);
  await dockClick(page, 'capture');
  await expect(page.locator('.bcm-notification')).toContainText('已记录');
  await page.goto(url);
  await dockClick(page, 'notebook');
  const summary = page.locator('.bcm-result-summary');
  await expect(summary).toHaveText('本集共 1 条记录');
  await page.getByRole('button', { name: '下一 P', exact: true }).evaluate(button => button.click());
  await expect(summary).toHaveText('本集共 0 条记录');
  await page.getByRole('button', { name: '关闭记录库' }).click();
  await dockClick(page, 'capture');
  await dockClick(page, 'notebook');
  await expect(page.locator('.bcm-tag-episode')).toHaveText('第二段');

  const scope = page.getByRole('combobox', { name: '记录范围' });
  const json = await downloadFile(page, 'JSON');
  expect(json.filename).toMatch(/当前本集.*\.json$/);
  const backup = JSON.parse(await readFile(json.path, 'utf8'));
  expect(backup.notes).toHaveLength(1);
  expect(backup.notes[0].imageUrl).toMatch(/^data:image\/jpeg;base64,/);
  expect(backup.notes[0].timestampUrl).toBe(`${url}?p=2&t=42`);

  await scope.selectOption('series');
  await expect(summary).toHaveText('本剧共 2 条记录');
  const markdown = await downloadFile(page, 'Markdown');
  expect(markdown.filename).toMatch(/当前整部剧.*\.md$/);
  const memo = await readFile(markdown.path, 'utf8');
  expect(memo).toContain('## 英语练习片段');
  expect(memo).toContain('### 第一段');
  expect(memo).toContain('### 第二段');
  expect(memo).toContain('thumb through');
  expect(memo).toContain(`${url}?t=42`);
  expect(memo).not.toContain('base64');

  await scope.selectOption('all');
  await expect(summary).toHaveText('全部共 3 条记录');
  const html = await downloadFile(page, 'HTML');
  expect(html.filename).toMatch(/全部记录.*\.html$/);
  const offline = await page.context().newPage();
  await offline.setContent(await readFile(html.path, 'utf8'));
  await expect(offline.locator('body')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expect(offline.locator('article')).toHaveCount(3);
  await expect(offline.locator('img')).toHaveCount(3);
  await expect(offline.getByText('thumb through')).toBeVisible();
  await offline.close();

  await scope.selectOption('series');
  await page.getByRole('searchbox', { name: '搜索记录' }).fill('第一段');
  await expect(summary).toHaveText('本剧共 2 条记录 · 匹配 1 条');
  await page.getByRole('button', { name: '00:42 · 回听此句' }).click();
  await expect(page).toHaveURL(url);
  await expect.poll(()=>page.evaluate(()=>window.fixture.time)).toBe(40);
});

test('native fullscreen retains shortcut access while its button is focused', async ({page}) => {
  await bootStudy(page);
  const fullscreenButton = page.getByRole('button', { name: '进入播放器全屏' });
  await fullscreenButton.click();
  await expect(fullscreenButton).toBeFocused();
  await page.keyboard.press('c');
  await expect(page.locator('.bcm-notification')).toHaveText('已记录 00:42');
  await page.keyboard.press('Alt+b');await expect(page.locator('.bcm-notebook')).toBeVisible();
  expect(await page.evaluate(()=>document.fullscreenElement.contains(document.querySelector('#bcm-app')))).toBe(true);
  await page.keyboard.press('Escape');await expect(page.locator('.bcm-notebook')).toBeHidden();
  expect(await page.locator('.bcm-notebook').evaluate(node=>node.inert)).toBe(true);
  await expect(fullscreenButton).toBeFocused();
});

test('defaults keep working on the progress slider and after focus returns to the toolbar', async ({ page }) => {
  await bootStudy(page);
  const slider = page.getByRole('slider', { name: '播放进度' });
  await slider.focus();
  await expect(slider).toBeFocused();
  const mask = page.locator('.bcm-mask');
  await page.keyboard.down('Alt');
  await expect(mask).toHaveClass(/bcm-peek/);
  await page.keyboard.up('Alt');
  await expect(mask).not.toHaveClass(/bcm-peek/);
  await page.keyboard.press('Alt+a');
  await expect(mask).toBeHidden();
  await page.keyboard.press('Alt+a');
  await expect(mask).toBeVisible();
  await page.keyboard.press('Alt+z');
  await expect(mask).toHaveClass(/bcm-edit/);
  await page.keyboard.press('Alt+z');
  await expect(mask).not.toHaveClass(/bcm-edit/);

  const playback = () => page.evaluate(() => [document.querySelector('video').paused, window.fixture.pauses, window.fixture.plays]);
  const before = await playback();
  await page.keyboard.press('c');
  const toast = page.locator('.bcm-notification');
  await expect(toast).toHaveText('已记录 00:42');
  await expect(toast).toHaveCSS('pointer-events', 'none');
  const player = page.locator('.bpx-player-video-wrap');
  const playerBounds = await player.boundingBox();
  const toastBounds = await toast.boundingBox();
  expect(toastBounds.y - playerBounds.y).toBeCloseTo(56, 0);
  expect(toastBounds.x + toastBounds.width / 2).toBeCloseTo(playerBounds.x + playerBounds.width / 2, 0);
  expect(toastBounds.y + toastBounds.height).toBeLessThan(playerBounds.y + playerBounds.height);
  await expect(page.locator('[data-action=notebook]')).toHaveText('记录库 1');
  await expect(page.locator('.bcm-notebook')).toBeHidden();
  await expect(page.locator('.bcm-panel')).toBeHidden();
  expect(await playback()).toEqual(before);
  await expect(toast).toBeHidden({ timeout: 2500 });
  await page.keyboard.press('Alt+b');
  await expect(page.locator('.bcm-notebook')).toBeVisible();
  await page.keyboard.press('Alt+b');
  await expect(page.locator('.bcm-notebook')).toBeHidden();
  await expect(slider).toBeFocused();
  await dockClick(page, 'notebook');
  await page.getByRole('button', { name: '关闭记录库' }).click();
  await expect(page.locator('[data-action="notebook"]')).toBeFocused();
  await page.keyboard.press('c');
  await expect(page.locator('[data-action="notebook"]')).toHaveText('记录库 2');
  await page.keyboard.press('Alt+b');
  await expect(page.locator('.bcm-note')).toHaveCount(2);
});

test('custom Space and arrow shortcuts yield to focused controls and work on the player container', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('bili_caption_mask_v240_global',
    JSON.stringify({ shortcuts: { capture: 'Space', toggleMask: 'ArrowRight' } })));
  await boot(page);
  await expect(page.locator('[data-action="notebook"]')).toBeVisible();
  const play = page.getByRole('button', { name: '播放 / 暂停' });
  const mask = page.locator('.bcm-mask');
  await play.focus();
  await page.keyboard.press('Space');
  await expect.poll(() => page.evaluate(() => window.fixture.pauses)).toBe(1);
  await expect(page.locator('[data-action="notebook"]')).toHaveText('记录库 0');
  const slider = page.getByRole('slider', { name: '播放进度' });
  await slider.focus();
  await page.keyboard.press('ArrowRight');
  await expect(slider).toHaveValue('43');
  await expect(mask).toBeVisible();

  await page.locator('.bpx-player-video-wrap').focus();
  await page.keyboard.press('ArrowRight');
  await expect(mask).toBeHidden();
  await page.keyboard.press('Space');
  await expect(page.locator('[data-action="notebook"]')).toHaveText('记录库 1');
});

test('empty episode and search results do not download files', async ({ page }) => {
  await bootStudy(page);
  const downloads = [];
  page.on('download', download => downloads.push(download.suggestedFilename()));
  await dockClick(page, 'notebook');
  await expect(page.locator('.bcm-result-summary')).toHaveText('本集共 0 条记录');
  const notice = page.locator('.bcm-notices');
  for (const format of ['JSON', 'Markdown', 'HTML']) {
    const exportButton = page.getByRole('button', { name: `导出 ${format}` });
    await exportButton.click();
    await expect(exportButton).toBeEnabled();
    await expect(notice.getByText('当前范围没有可导出的记录。', { exact: true })).toBeVisible();
  }
  await page.getByRole('button', { name: '关闭记录库' }).click();
  await page.keyboard.press('c');
  await expect(page.locator('[data-action="notebook"]')).toHaveText('记录库 1');
  await page.keyboard.press('Alt+b');
  await page.getByRole('searchbox', { name: '搜索记录' }).fill('未出现的词');
  await expect(page.locator('.bcm-result-summary')).toHaveText('本集共 1 条记录 · 匹配 0 条');
  await page.getByRole('button', { name: '导出 Markdown' }).click();
  await expect(notice.getByText('当前范围没有可导出的记录。', { exact: true })).toBeVisible();
  expect(downloads).toEqual([]);
});

test('input focus and repeated keydown do not create duplicate captures; outside wheel is preserved', async ({page}) => {
  await bootStudy(page);await page.getByRole('textbox',{name:'评论',exact:true}).fill('ccccc');
  await page.keyboard.press('c');
  const outside=await page.evaluate(()=>{const e=new WheelEvent('wheel',{bubbles:true,cancelable:true,altKey:true,deltaY:10});document.querySelector('.outside').dispatchEvent(e);return e.defaultPrevented;});
  expect(outside).toBe(false);
  await page.getByRole('button', { name: '播放 / 暂停' }).focus();
  await page.evaluate(()=>{window.dispatchEvent(new KeyboardEvent('keydown',{key:'c',code:'KeyC',repeat:true,bubbles:true,cancelable:true}));});
  await dockClick(page,'notebook');await expect(page.locator('.bcm-note')).toHaveCount(0);
  await page.getByRole('button',{name:'关闭记录库',exact:true}).click();
  await expect(page.locator('[data-action="notebook"]')).toBeFocused();
  await page.keyboard.press('c');
  await expect(page.locator('.bcm-notification')).toContainText('已记录');await dockClick(page,'notebook');await expect(page.locator('.bcm-note')).toHaveCount(1);
});

test('same-container navigation applies each video mask position immediately',async({page})=>{
  await boot(page);
  await page.evaluate(()=>{
    localStorage.setItem('bili_caption_mask_v200_cfg',JSON.stringify({global:{enabled:true,left:15,top:84,width:70,height:7.2},series:{bv_BV1xx411c7mD:{left:15,top:60,width:70,height:7.2},bv_BV1Q541167Qg:{left:15,top:30,width:70,height:7.2}}}));
  });
  await page.reload();const before=await page.locator('.bcm-mask').evaluate(el=>parseFloat(el.style.top));
  await page.evaluate(()=>{history.pushState({},'','/video/BV1Q541167Qg/');document.querySelector('video').dispatchEvent(new Event('loadedmetadata'));});
  await expect.poll(()=>page.locator('.bcm-mask').evaluate(el=>parseFloat(el.style.top))).toBeLessThan(before-80);
});

test('desktop and narrow layouts keep controls inside the viewport',async({page})=>{
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await bootStudy(page);
  const dock = page.locator('.bcm-dock');
  await expect(dock).toHaveCSS('right', '176px');
  await expect(dock).toHaveCSS('z-index', '100');
  const dockBounds = await dock.boundingBox();
  const nativeBounds = await page.locator('.native-actions').boundingBox();
  expect(dockBounds.x + dockBounds.width).toBeLessThan(nativeBounds.x);
  await mkdir('artifacts',{recursive:true});
  await dockClick(page, 'help');
  await expect(page.locator('.bcm-panel')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expect(page.locator('.bcm-panel')).toContainText('Alt + 滚轮');
  await page.keyboard.press('Escape');
  await dockClick(page, 'capture');
  await expect(page.locator('.bcm-notification')).toHaveText('已记录 00:42');
  await page.screenshot({path:'artifacts/v3.3.1-desktop-player.png'});
  await dockClick(page, 'notebook');
  await expect(page.locator('.bcm-note-image')).toBeVisible();
  await expect(page.locator('.bcm-notification')).toBeHidden();
  await page.screenshot({path:'artifacts/v3.3.1-desktop.png'});
  await page.setViewportSize({width:390,height:780});
  const notebook = page.locator('.bcm-notebook');
  await expect(notebook).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expect(dock).toHaveCSS('top', '48px');
  expect(await notebook.evaluate(el => el.scrollWidth > el.clientWidth + 1)).toBe(false);
  expect(await notebook.locator('.bcm-notebook-scroll').evaluate(el => el.scrollWidth > el.clientWidth + 1)).toBe(false);
  await page.screenshot({path:'artifacts/v3.3.1-narrow.png'});
  await notebook.getByRole('button', { name: '设置' }).click();
  const panel = page.locator('.bcm-panel');
  await expect(panel).toHaveCSS('color-scheme', 'light');
  expect(await panel.evaluate(el => el.scrollWidth > el.clientWidth + 1)).toBe(false);
  await page.screenshot({path:'artifacts/v3.3.1-narrow-settings.png'});
  expect(errors).toEqual([]);
});

test('a rejected IndexedDB write never announces success or leaves a phantom card',async({page})=>{
  await bootStudy(page);
  await page.evaluate(()=>{
    const original=IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put=function(...args){if(this.name==='notes')throw new DOMException('Test quota failure','QuotaExceededError');return original.apply(this,args);};
  });
  await dockClick(page,'capture');
  await expect(page.locator('.bcm-notification')).toHaveAttribute('data-kind','error');
  await expect(page.locator('.bcm-notification')).not.toContainText('已记录');
  await dockClick(page,'notebook');await expect(page.locator('.bcm-note')).toHaveCount(0);
});

test('plain and plaintext-only contenteditable fields keep single-letter typing',async({page})=>{
  await bootStudy(page);
  await page.evaluate(()=>{for(const value of ['', 'plaintext-only']){const input=document.createElement('div');input.setAttribute('contenteditable',value);input.setAttribute('aria-label',value||'plain');input.textContent='edit here';document.querySelector('.outside').append(input);}});
  for(const selector of ['[aria-label="plain"]','[contenteditable="plaintext-only"]']){await page.locator(selector).click();await page.keyboard.type('ccc');}
  await dockClick(page,'notebook');await expect(page.locator('.bcm-note')).toHaveCount(0);
});

test('typing inside shadow DOM comment box and reply box does not trigger shortcuts', async ({ page }) => {
  await bootStudy(page);
  await page.evaluate(() => {
    class MockComments extends HTMLElement {
      constructor() {
        super();
        const root = this.attachShadow({ mode: 'open' });
        const box = document.createElement('bili-comment-box');
        const boxRoot = box.attachShadow({ mode: 'open' });
        const editor = document.createElement('div');
        editor.className = 'ProseMirror';
        editor.setAttribute('contenteditable', 'true');
        editor.setAttribute('role', 'textbox');
        editor.textContent = '发一条友善的评论';
        boxRoot.append(editor);
        root.append(box);

        const reply = document.createElement('bili-comment-reply-box');
        const replyRoot = reply.attachShadow({ mode: 'open' });
        const replyEditor = document.createElement('div');
        replyEditor.className = 'reply-box-textarea';
        replyEditor.setAttribute('contenteditable', 'plaintext-only');
        replyEditor.textContent = '回复评论';
        replyRoot.append(replyEditor);
        root.append(reply);
      }
    }
    customElements.define('bili-comments', MockComments);
    document.querySelector('.outside').append(document.createElement('bili-comments'));
  });

  const mainEditor = page.locator('bili-comments').locator('bili-comment-box').locator('.ProseMirror');
  await mainEditor.click();
  await page.keyboard.type('cccc');

  const replyEditor = page.locator('bili-comments').locator('bili-comment-reply-box').locator('.reply-box-textarea');
  await replyEditor.click();
  await page.keyboard.type('cccc');

  await expect(page.locator('.bcm-notification')).not.toContainText('已记录');
  await expect(page.locator('.bcm-notebook')).toBeHidden();
  await dockClick(page, 'notebook');
  await expect(page.locator('.bcm-note')).toHaveCount(0);
});

test('custom shortcuts can be recorded, conflict-checked, disabled, persisted and used', async ({ page }) => {
  await bootStudy(page);
  await dockClick(page, 'version');
  await expect(page.locator('.bcm-panel')).toBeVisible();

  const captureKey = page.getByLabel('一键记录此句快捷键', { exact: true });
  await captureKey.click();
  await expect(captureKey).toHaveValue('请按下快捷键…');
  await page.keyboard.press('Control+Shift+KeyK');
  await expect(captureKey).toHaveValue('Ctrl + Shift + K');

  // Recording the same shortcut on another global action must be blocked on save.
  const notebookKey = page.getByLabel('开关记录库快捷键', { exact: true });
  await notebookKey.click();
  await page.keyboard.press('Control+Shift+KeyK');
  await page.getByRole('button', { name: '保存设置', exact: true }).click();
  await expect(page.locator('.bcm-notification')).toContainText('快捷键冲突');
  await expect(page.locator('.bcm-panel')).toBeVisible();

  // Fix the conflict, disable edit and customize peek.
  await notebookKey.click();
  await page.keyboard.press('Alt+KeyJ');
  await expect(notebookKey).toHaveValue('Alt + J');
  await page.getByRole('button', { name: '禁用遮罩位置调节快捷键', exact: true }).click();
  await expect(page.getByLabel('遮罩位置调节快捷键', { exact: true })).toHaveValue('已禁用');

  const peekKey = page.getByLabel('按住临时查看中文快捷键', { exact: true });
  await peekKey.click();
  await page.keyboard.press('KeyV');
  await expect(peekKey).toHaveValue('V');

  // Verify narrow viewport has no horizontal overflow in Settings panel with shortcut section.
  await page.setViewportSize({ width: 390, height: 780 });
  const panelOverflow = await page.locator('.bcm-panel').evaluate(el => el.scrollWidth > el.clientWidth + 1);
  expect(panelOverflow).toBe(false);
  await page.setViewportSize({ width: 1280, height: 850 });

  await page.getByRole('button', { name: '保存设置', exact: true }).click();
  await expect(page.locator('.bcm-panel')).toBeHidden();

  // Reload and verify custom shortcuts persist and replace old bindings.
  await page.reload();
  await expect(page.locator('.bcm-dock')).toBeVisible();
  await page.waitForFunction(() => document.querySelector('video').readyState >= 2);

  // The overridden capture key and the disabled edit shortcut must do nothing.
  await page.keyboard.press('c');
  await page.keyboard.press('Alt+KeyZ');
  await expect(page.locator('.bcm-mask')).not.toHaveClass(/bcm-edit/);
  await expect(page.locator('.bcm-notification')).not.toContainText('已记录');

  // Custom peek key 'V' reveals while held and restores on release.
  await page.keyboard.down('KeyV');
  await expect(page.locator('.bcm-mask')).toHaveClass(/bcm-peek/);
  await page.keyboard.up('KeyV');
  await expect(page.locator('.bcm-mask')).not.toHaveClass(/bcm-peek/);

  // Custom capture & notebook shortcuts work.
  await page.keyboard.press('Control+Shift+KeyK');
  await expect(page.locator('.bcm-notification')).toContainText('已记录');
  await page.keyboard.press('Alt+KeyJ');
  await expect(page.locator('.bcm-notebook')).toBeVisible();

});

test('pairs locally, retries an offline send and skips acknowledged notes after reload', async ({ page }) => {
  await page.addInitScript(() => {
    const values = new Map();
    window.GM_getValue = (key, fallback) => values.get(key) ?? fallback;
    window.GM_setValue = (key, value) => values.set(key, value);
    window.GM = {
      getValue() { throw new Error('legacy getter must take precedence'); },
      setValue() { throw new Error('legacy setter must take precedence'); },
      xmlHttpRequest() { throw new Error('legacy request must take precedence'); }
    };
    window.GM_xmlhttpRequest = options => {
      const url = new URL(options.url);
      if (url.origin !== 'http://localhost:8082' || options.redirect !== 'error' ||
          options.headers['X-Scene-Sync-Token'] !== 'synthetic-pair-code') {
        options.onload({ status: 403, finalUrl: options.url });
        return;
      }
      if (options.method === 'GET') {
        options.onload({ status: 200, finalUrl: options.url, responseText: '{"ok":true}' });
        return;
      }
      const note = JSON.parse(options.data).notes[0];
      if (!note.imageUrl.startsWith('data:image/jpeg') || !note.source.url.includes('bilibili.com')) {
        options.onload({ status: 400, finalUrl: options.url });
        return;
      }
      const count = Number(sessionStorage.getItem('test-push-count') || 0) + 1;
      sessionStorage.setItem('test-push-count', count);
      if (count === 1) options.onerror();
      else options.onload({ status: 200, finalUrl: options.url,
        responseText: note.userNote === '看完后补记' ? '{"imported":0,"updated":1,"duplicates":0}'
          : '{"imported":1,"duplicates":0}' });
    };
  });
  async function pairForManualSend() {
    await showPairing(page);
    const code = page.getByLabel('配对口令');
    await code.fill('synthetic-pair-code');
    await page.getByRole('button', { name: '一键连接并开启自动同步' }).click();
    await expect(page.getByText('已连接本机 Fluent，新记录将自动同步。')).toBeVisible();
    await page.getByLabel('记录后自动发送').uncheck();
    await page.getByRole('button', { name: '保存设置' }).click();
    await expect(page.locator('.bcm-panel')).toBeHidden();
  }
  await boot(page);
  await pairForManualSend();
  await captureAndOpen(page);
  const send = page.getByRole('button', { name: '发送到本机学习器' });
  await send.click();
  await expect(page.getByText(/部分或全部场景待发送/)).toBeVisible();
  await send.click();
  await expect(page.getByText('已发送 1 条，跳过 0 条已发送记录。')).toBeVisible();
  await page.reload();
  await pairForManualSend();
  await dockClick(page, 'notebook');
  await send.click();
  await expect(page.getByText('已发送 0 条，跳过 1 条已发送记录。')).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('test-push-count'))).toBe('2');
  await page.locator('.bcm-note-input').fill('看完后补记');
  await send.click();
  await expect(page.getByText(/更新 1 条备注/)).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('test-push-count'))).toBe('3');
});


test('saves the loopback address and auto-send preference before pairing', async ({ page }) => {
  await page.addInitScript(() => {
    const values = new Map();
    window.GM_getValue = (key, fallback) => values.get(key) ?? fallback;
    window.GM_setValue = (key, value) => values.set(key, value);
  });
  await boot(page);
  await showPairing(page);
  await page.getByLabel('本机地址').fill('http://localhost:8768');
  await page.getByLabel('记录后自动发送').check();
  await page.getByRole('button', { name: '保存设置' }).click();
  await expect(page.locator('.bcm-notification')).toContainText('配对后才会自动发送');
  await dockClick(page, 'version');
  await expandExtensions(page);
  await expect(page.getByLabel('本机地址')).toHaveValue('http://localhost:8768');
  await expect(page.getByLabel('记录后自动发送')).toBeChecked();
});

test('GM4 pairs from one pasted code after saving and keeps compact controls on desktop and narrow screens', async ({ page }) => {
  const values = new Map();
  const writeStarted = Promise.withResolvers();
  const allowWrite = Promise.withResolvers();
  await page.exposeBinding('managerRead', (_, key, fallback) => values.get(key) ?? fallback);
  await page.exposeBinding('managerWrite', async (_, key, value) => {
    if (key === syncKey && !values.has(key)) {
      writeStarted.resolve();
      await allowWrite.promise;
    }
    values.set(key, value);
  });
  await page.addInitScript(() => {
    window.pairingPings = [];
    window.fluentReachable = true;
    window.GM = {
      getValue: (key, fallback) => window.managerRead(key, fallback),
      setValue: (key, value) => window.managerWrite(key, value),
      async xmlHttpRequest(options) {
        if (this !== window.GM) throw new Error('GM receiver was lost');
        window.pairingPings.push({ url: options.url, token: options.headers['X-Scene-Sync-Token'] });
        if (!window.fluentReachable) throw new Error('offline');
        return { status: 200, finalUrl: options.url, responseText: '{"ok":true,"protocol":2}' };
      }
    };
  });
  await boot(page);
  await showPairing(page);
  await saveSettings(page);
  await dockClick(page, 'connect');
  const panel = page.locator('.bcm-panel');
  const code = page.getByLabel('配对口令');
  const base = page.getByLabel('本机地址');
  const auto = page.getByLabel('记录后自动发送');
  await expect(code).toBeFocused();
  await expect(base).toHaveValue('http://localhost:8082');
  await expect(auto).not.toBeChecked();
  await mkdir('artifacts', { recursive: true });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 850 });
    const { width: checkboxWidth, height: checkboxHeight } = await auto.boundingBox();
    expect(checkboxWidth).toBe(18);
    expect(checkboxHeight).toBe(18);
    expect(await panel.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await panel.screenshot({ path: `artifacts/v3.3.1-pairing-${width}.png` });
  }
  await base.fill('http://localhost:8777');
  await code.fill('http://localhost:8082#gm4-pair-code');
  await page.getByRole('button', { name: '一键连接并开启自动同步' }).click();
  try {
    await writeStarted.promise;
    await expect(page.getByText('正在保存配对口令…')).toBeVisible();
    expect(await page.evaluate(() => window.pairingPings)).toEqual([]);
  } finally { allowWrite.resolve(); }
  await expect(page.getByText('已连接本机 Fluent，新记录将自动同步。')).toBeVisible();
  await expect(auto).toBeChecked();
  await expect(base).toHaveValue('http://localhost:8082');
  await expect(code).toHaveValue('');
  expect(await page.evaluate(() => window.pairingPings)).toEqual([
    { url: 'http://localhost:8082/api/captures/scenes/ping', token: 'gm4-pair-code' }
  ]);
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain('gm4-pair-code');
  const dock = page.locator('.bcm-dock');
  await expect(dock.getByRole('button', { name: '连接 Fluent', exact: true })).toBeHidden();
  await expect(dock.getByRole('link', { name: '打开 Fluent ↗' })).toHaveAttribute('href', 'http://localhost:8082/bridge?tab=scenes');
  await page.reload();
  await dockClick(page, 'version');
  await expandExtensions(page);
  await expect(page.getByLabel('启用本机 Fluent 同步')).toBeChecked();
  await expect(auto).toBeChecked();
  await expect(code).toHaveValue('');
  await page.getByRole('button', { name: '清除配对' }).click();
  await expect(auto).not.toBeChecked();
  await expect(dock.getByRole('button', { name: '连接 Fluent', exact: true })).toBeVisible();

  await page.evaluate(() => { window.fluentReachable = false; });
  await code.fill('http://127.0.0.1:8768#replacement-code');
  await code.press('Enter');
  await expect(page.getByText(/配对已保存.*请先启动 Fluent/)).toBeVisible();
  await expect(base).toHaveValue('http://127.0.0.1:8768');
  await expect(auto).toBeChecked();
  await page.evaluate(() => { window.fluentReachable = true; });
  await page.getByRole('button', { name: '测试连接', exact: true }).click();
  await expect(page.getByText('已连接本机 Fluent，新记录将自动同步。')).toBeVisible();
});

test('identifies missing GM permissions before attempting to pair', async ({ page }) => {
  await page.addInitScript(() => { window.GM_getValue = (_, fallback) => fallback; });
  await boot(page);
  await showPairing(page);
  await saveSettings(page);
  await dockClick(page, 'connect');
  const diagnostic = page.locator('.bcm-pairing-diagnostic');
  await expect(diagnostic).toContainText('GM_setValue / GM.setValue');
  await expect(diagnostic).toContainText('GM_xmlhttpRequest / GM.xmlHttpRequest');
  await expect(diagnostic).not.toContainText('GM_getValue');
  await expect(diagnostic).toContainText('Tampermonkey 或 ScriptCat 安装完整 .user.js');
  await expect(diagnostic).toBeFocused();
  await expect(page.getByRole('button', { name: '一键连接并开启自动同步' })).toBeDisabled();
});

test('captures context while playing, queues offline and silently catches up through Fluent v2', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const pairing = JSON.stringify({ base: 'http://localhost:8082', token: 'synthetic-pair-code', auto: true });
    window.GM_getValue = (key, fallback) => key === 'bili_caption_study_scene_sync' ? pairing : fallback;
    window.GM_setValue = () => {};
    window.sampleTimes = [];
    window.receivedNotes = [];
    window.pingTimeouts = [];
    const encode = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (done, type, quality) {
      const time = window.fixture?.time;
      return encode.call(this, blob => {
        done(blob);
        if (quality === 0.72 && blob) window.sampleTimes.push(time);
      }, type, quality);
    };
    window.GM_xmlhttpRequest = options => {
      const respond = response => options.onload({ status: 200, finalUrl: options.url, responseText: JSON.stringify(response) });
      if (options.method === 'GET') window.pingTimeouts.push(options.timeout);
      if (sessionStorage.getItem('fluent-online') !== 'true') return options.ontimeout();
      if (options.method === 'GET') return respond({ ok: true, app: 'fluent', protocol: 2 });
      window.receivedNotes.push(...JSON.parse(options.data).notes);
      respond({ imported: 1, updated: 0, duplicates: 0 });
    };
  });
  await boot(page);
  await page.evaluate(() => {
    fixture.time = 39;
    const subtitle = document.createElement('div');
    subtitle.className = 'bpx-player-subtitle-panel-text';
    subtitle.textContent = 'I will see you tomorrow.';
    document.querySelector('.bpx-player-video-wrap').append(subtitle);
  });
  await page.waitForFunction(() => sampleTimes.includes(39));
  await page.evaluate(() => { fixture.time = 40.5; });
  await page.waitForFunction(() => sampleTimes.includes(40.5));
  await page.evaluate(() => { fixture.time = 42; });
  await page.keyboard.press('c');
  await expect(page.locator('.bcm-notification')).toContainText('已记录 00:42');
  const dock = page.locator('.bcm-dock');
  await expect(dock.locator('.bcm-sync-badge')).toHaveText('待同步 1');
  await expect.poll(() => page.evaluate(() => pingTimeouts.slice())).toEqual([2000]);
  await expect(page.locator('.bcm-notification[data-kind="error"]')).toBeHidden();
  expect(await page.evaluate(() => receivedNotes)).toEqual([]);
  expect(await page.evaluate(() => document.querySelector('video').paused)).toBe(false);

  await page.setViewportSize({ width: 390, height: 780 });
  await dockClick(page, 'notebook');
  const notebook = page.locator('.bcm-notebook');
  await expect(notebook.locator('.bcm-sync-badge')).toHaveText('待同步 1');
  for (const area of [dock, notebook]) {
    await expect(area.getByRole('link', { name: '打开 Fluent ↗' })).toHaveAttribute('href', 'http://localhost:8082/bridge?tab=scenes');
    expect(await area.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  }
  await expect.poll(() => page.evaluate(() => pingTimeouts.length)).toBe(2);
  await page.evaluate(() => {
    sessionStorage.setItem('fluent-online', 'true');
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(notebook.locator('.bcm-sync-badge')).toBeHidden();
  const notes = await page.evaluate(() => receivedNotes.slice());
  expect(notes).toHaveLength(1);
  expect(notes[0]).toMatchObject({
    time: 42, timestampUrl: `${url}?t=42`, captionText: 'I will see you tomorrow.',
    maskRect: { left: 15, top: 84, width: 70, height: 7.2 },
    imageUrl: expect.stringMatching(/^data:image\/jpeg;base64,/),
    contextFrames: [
      { offsetSec: -3, imageUrl: expect.stringMatching(/^data:image\/jpeg;base64,/) },
      { offsetSec: -1.5, imageUrl: expect.stringMatching(/^data:image\/jpeg;base64,/) }
    ]
  });
  await page.reload();
  await dockClick(page, 'notebook');
  await expect(notebook.getByRole('link', { name: '打开 Fluent ↗' })).toBeVisible();
  await expect(notebook.locator('.bcm-sync-badge')).toBeHidden();
  expect(await page.evaluate(() => receivedNotes)).toEqual([]);
  expect(errors).toEqual([]);
});
