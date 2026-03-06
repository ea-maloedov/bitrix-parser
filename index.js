require('dotenv').config();

const { Builder, By, until } = require('selenium-webdriver');
const chrome = require('selenium-webdriver/chrome');
const fs = require('fs');
const path = require('path');

const BITRIX_URL = (process.env.BITRIX_URL || '').replace(/\/$/, '');
const LOGIN_EMAIL = process.env.LOGIN_EMAIL || '';
const LOGIN_PASSWORD = process.env.LOGIN_PASSWORD || '';
const OUTPUT_DIR = process.env.OUTPUT_DIR || './output';
const HEADLESS = process.env.HEADLESS !== 'false';

if (!BITRIX_URL || !LOGIN_EMAIL || !LOGIN_PASSWORD) {
  console.error('Error: BITRIX_URL, LOGIN_EMAIL, LOGIN_PASSWORD are required in .env');
  process.exit(1);
}

const GRID_ID = 'CRM_DEAL_LIST_V12';

async function buildDriver() {
  const options = new chrome.Options();
  if (HEADLESS) options.addArguments('--headless=new');
  options.addArguments(
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--ignore-certificate-errors',
  );
  return new Builder().forBrowser('chrome').setChromeOptions(options).build();
}

async function login(driver) {
  const portalHost = new URL(BITRIX_URL).hostname;

  await driver.get(`${BITRIX_URL}/`);
  await driver.wait(async () => (await driver.getCurrentUrl()).length > 0, 15000);

  const startUrl = await driver.getCurrentUrl();
  if (startUrl.includes(portalHost) && !startUrl.includes('auth2')) return;

  await driver.wait(until.elementLocated(By.css('#application input')), 20000);
  await driver.findElement(By.css('#application input')).sendKeys(LOGIN_EMAIL);
  await driver.findElement(By.xpath('//*[@id="application"]//button[contains(., "Продолжить")]')).click();

  await driver.wait(until.elementLocated(By.css('#application input[type="password"]')), 20000);
  await driver.findElement(By.css('#application input[type="password"]')).sendKeys(LOGIN_PASSWORD);
  await driver.findElement(
      By.xpath('//*[@id="application"]//button[contains(., "Продолжить") or contains(., "Войти")]'),
  ).click();

  await driver.wait(async () => {
    const url = await driver.getCurrentUrl();
    return url.includes(portalHost) && !url.includes('auth2');
  }, 30000);
}

async function waitDealsListLoaded(driver) {
  await driver.wait(
      until.elementLocated(By.css(`#${GRID_ID}_table, tr.main-grid-row, .main-grid-empty-info`)),
      25000,
  );
}

async function openFilterSidebar(driver) {
  await driver.wait(until.elementLocated(By.css(`#${GRID_ID}_search_container`)), 20000);
  await driver.findElement(By.css(`#${GRID_ID}_search_container`)).click();
  await driver.wait(until.elementLocated(By.css('.main-ui-filter-sidebar')), 15000);
}

async function getAllPresetIds(driver) {
  await openFilterSidebar(driver);
  const ids = await driver.executeScript(`
    const items = Array.from(document.querySelectorAll('.main-ui-filter-sidebar-item[data-id]'));
    const raw = items.map(i => (i.getAttribute('data-id') || '').trim()).filter(Boolean);
    const banned = new Set(['default_filter', 'default', 'my_filter', 'tmp_filter', '']);
    return raw.filter(id => !banned.has(id));
  `);
  return [...new Set(ids)];
}

async function applyPresetAndSearch(driver, presetId) {
  await openFilterSidebar(driver);
  await driver.executeScript(`
    const id = ${JSON.stringify(presetId)};
    const item = document.querySelector('.main-ui-filter-sidebar-item[data-id="' + id + '"]');
    if (item) item.click();
    const btn = document.querySelector('.main-ui-filter-find');
    if (btn) btn.click();
  `);
  await driver.sleep(600);
  await waitDealsListLoaded(driver);
}

async function getListStateKey(driver) {
  return driver.executeScript(`
    return Array.from(document.querySelectorAll('tr.main-grid-row-body[data-id]'))
      .slice(0, 30)
      .map(r => r.getAttribute('data-id'))
      .filter(Boolean)
      .join(',');
  `);
}

async function waitListChange(driver, prevKey, timeoutMs = 25000) {
  await driver.wait(async () => (await getListStateKey(driver)) !== prevKey, timeoutMs);
}

async function hasMore(driver) {
  return driver.executeScript(`
    const btn = document.querySelector('a.main-grid-more-btn');
    if (!btn) return false;
    const s = getComputedStyle(btn);
    if (s.display === 'none' || s.visibility === 'hidden') return false;
    if (btn.classList.contains('main-grid-more-btn-disabled')) return false;
    return true;
  `);
}

async function hasNext(driver) {
  return driver.executeScript(`
    const btn = document.querySelector('.main-ui-pagination-next');
    if (!btn) return false;
    if (btn.disabled) return false;
    if (btn.classList.contains('ui-btn-disabled')) return false;
    if (btn.classList.contains('main-ui-pagination-next-disabled')) return false;
    return true;
  `);
}

async function extractDealIdsFromList(driver) {
  return driver.executeScript(`
    return Array.from(document.querySelectorAll('tr.main-grid-row-body[data-id]'))
      .map(r => r.getAttribute('data-id'))
      .filter(id => id && /^\\d+$/.test(id));
  `);
}

async function collectDealIdsForCurrentPreset(driver) {
  const ids = [];
  const seen = new Set();

  while (true) {
    const pageIds = await extractDealIdsFromList(driver);
    for (const id of pageIds) {
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }

    const prevKey = await getListStateKey(driver);

    if (await hasMore(driver)) {
      await driver.executeScript(`document.querySelector('a.main-grid-more-btn')?.click();`);
      try {
        await waitListChange(driver, prevKey);
      } catch {
        break;
      }
      continue;
    }

    if (await hasNext(driver)) {
      await driver.executeScript(`document.querySelector('.main-ui-pagination-next')?.click();`);
      try {
        await waitListChange(driver, prevKey);
      } catch {
        break;
      }
      continue;
    }

    break;
  }

  return ids;
}

async function waitForIframeAndSwitch(driver) {
  try {
    await driver.wait(until.elementLocated(By.css('.side-panel-iframe')), 20000);
    const iframe = await driver.findElement(By.css('.side-panel-iframe'));
    await driver.switchTo().frame(iframe);
    await driver.wait(
        () => driver.executeScript('return document.readyState === "complete"'),
        15000,
    );
    return true;
  } catch {
    return false;
  }
}

async function scrapeDealPageOnly(driver, dealId) {
  await driver.get(`${BITRIX_URL}/crm/deal/details/${dealId}/`);

  const inFrame = await waitForIframeAndSwitch(driver);

  try {
    const extractScript = `
      return (function () {
        const text = (el) => (el ? (el.textContent || '').replace(/\\s+/g, ' ').trim() : '');
        const qs = (sel, root) => (root || document).querySelector(sel);

        const out = {
          dealName: '',
          status: '',
          sum: '',
          clientName: '',
          clientPhone: '',
          companyCell: ''
        };

        out.dealName = text(qs('[data-cid="TITLE"] .ui-entity-editor-content-block-text')) || '';
        out.status   = text(qs('[data-cid="STAGE_ID"] .ui-entity-editor-content-block-text')) || '';

        const sumBlock = qs('[data-cid="OPPORTUNITY_WITH_CURRENCY"]');
        out.sum = sumBlock ? text(sumBlock).replace(/[^\\d.,\\s₽$€]/g, '').trim() : '';

        const clientBlock = qs('[data-cid="CLIENT"]');
        if (!clientBlock) return out;

        const contactA = clientBlock.querySelector('a.crm-entity-widget-client-box-name[href*="/crm/contact/details/"]');
        const contactBox = contactA ? contactA.closest('.crm-entity-widget-client-box') : null;

        if (contactA) out.clientName = text(contactA);

        if (contactBox) {
          const posEls = Array.from(contactBox.querySelectorAll('.crm-entity-widget-client-box-position'));
          const pos = posEls.length ? text(posEls[posEls.length - 1]) : '';
          if (pos && out.clientName) out.clientName = out.clientName + ' (' + pos + ')';
          const phoneEl = contactBox.querySelector('.crm-entity-widget-client-contact-phone');
          out.clientPhone = text(phoneEl);
        }

        const companyA = clientBlock.querySelector('a.crm-entity-widget-client-box-name[href*="/crm/company/details/"]');
        const companyBox = companyA ? companyA.closest('.crm-entity-widget-client-box') : null;
        const companyName = companyA ? text(companyA) : '';
        let companyTypeIndustry = '';
        let companyPhone = '';

        if (companyBox) {
          const posEl = companyBox.querySelector('.crm-entity-widget-client-box-position');
          companyTypeIndustry = text(posEl);
          const phoneEl = companyBox.querySelector('.crm-entity-widget-client-contact-phone');
          companyPhone = text(phoneEl);
        }

        out.companyCell = [companyName, companyTypeIndustry, companyPhone]
          .map(s => (s || '').trim()).filter(Boolean).join('; ');

        return out;
      })();
    `;

    await driver.wait(
        () => driver.executeScript(
            `return !!(document.querySelector('[data-cid="TITLE"] .ui-entity-editor-content-block-text, [data-cid="STAGE_ID"] .ui-entity-editor-content-block-text') || {textContent: ''}).textContent.trim();`
        ),
        30000,
    ).catch(() => {});

    const data = await driver.executeScript(extractScript);
    if (!data?.dealName && !data?.status) {
      console.warn(`\n[WARN] deal #${dealId} returned empty data`);
    }

    return {
      'Сделка': data?.dealName || '',
      'Имя клиента': data?.clientName || '',
      'Телефон клиента': data?.clientPhone || '',
      'Компания': data?.companyCell || '',
      'Сумма': data?.sum || '',
      'Статус': data?.status || '',
    };
  } finally {
    if (inFrame) await driver.switchTo().defaultContent();
  }
}

function buildCsv(rows) {
  const cols = ['Сделка', 'Имя клиента', 'Телефон клиента', 'Компания', 'Сумма', 'Статус'];
  const esc = (v) => {
    const s = String(v ?? '').replace(/\r?\n/g, ' ').trim();
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.join(','), ...rows.map(r => cols.map(c => esc(r[c])).join(','))].join('\n');
}

async function main() {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const driver = await buildDriver();

  try {
    console.log('Login...');
    await login(driver);

    await driver.get(`${BITRIX_URL}/crm/deal/list/`);
    await waitDealsListLoaded(driver);

    const presets = await getAllPresetIds(driver);
    console.log(`Presets: ${presets.length}`);

    const allDealIds = [];
    const seen = new Set();

    for (let i = 0; i < presets.length; i++) {
      const presetId = presets[i];
      console.log(`\n[${i + 1}/${presets.length}] preset=${presetId}`);

      await driver.get(`${BITRIX_URL}/crm/deal/list/`);
      await waitDealsListLoaded(driver);
      await applyPresetAndSearch(driver, presetId);

      const ids = await collectDealIdsForCurrentPreset(driver);
      console.log(`Deals: ${ids.length}`);

      for (const id of ids) {
        if (!seen.has(id)) {
          seen.add(id);
          allDealIds.push(id);
        }
      }
    }

    console.log(`\nUnique deals: ${allDealIds.length}`);

    const out = [];
    for (let i = 0; i < allDealIds.length; i++) {
      const id = allDealIds[i];
      process.stdout.write(`\r${i + 1}/${allDealIds.length} deal #${id}   `);

      const row = await scrapeDealPageOnly(driver, id);
      out.push(row);
    }
    process.stdout.write('\n');

    const outPath = path.join(OUTPUT_DIR, 'deals.csv');
    fs.writeFileSync(outPath, '\uFEFF' + buildCsv(out), 'utf8');
    console.log(`Saved -> ${outPath}`);
  } catch (e) {
    console.error('Error:', e?.message || e);
    try {
      const png = await driver.takeScreenshot();
      fs.writeFileSync(path.join(OUTPUT_DIR, 'error.png'), png, 'base64');
      console.error('Screenshot -> output/error.png');
    } catch {}
    process.exit(1);
  } finally {
    await driver.quit();
  }
}

main();
