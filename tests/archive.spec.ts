import { createHash } from 'node:crypto';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { installChannelFixture } from './channel-fixture';

function sum(data: Buffer) { return createHash('sha256').update(data).digest('hex'); }

async function pair(mac: Page, phone: Page) {
  const macLogin = mac.waitForRequest(r => r.url().endsWith('/v1/auth/device'), { timeout: 10_000 });
  const phoneLogin = phone.waitForRequest(r => r.url().endsWith('/v1/auth/device'), { timeout: 10_000 });
  await mac.goto('/?view=receive');
  await expect(mac.locator('#app')).not.toHaveAttribute('aria-busy', 'true');
  await expect(mac.getByRole('button', { name: 'Show pairing QR' })).toBeDisabled();
  await expect(mac.getByText('Choose a writable archive folder to enable the pairing QR.')).toBeVisible();
  await mac.getByRole('button', { name: 'Choose archive folder' }).click();
  await expect(mac.getByRole('status')).toHaveText('Ready to receive');
  const response = mac.waitForResponse(r => r.url().endsWith('/v1/pairs') && r.request().method() === 'POST', { timeout: 10_000 });
  await mac.getByRole('button', { name: 'Show pairing QR' }).click();
  const { id, mac: fingerprint, capability } = await (await response).json();
  await expect(mac.getByAltText('Scan to pair this Mac')).toBeVisible();
  const claimed = phone.waitForRequest(r => r.url().endsWith('/v1/pairs/claim'), { timeout: 10_000 });
  const claimedPair = phone.waitForResponse(r => r.url().endsWith('/v1/pairs/claim'), { timeout: 10_000 });
  await phone.goto(`/?view=send#pair=${id}&mac=${fingerprint}&key=${capability}`);
  const record = await (await claimedPair).json();
  const transcript = JSON.parse(record.transcript);
  expect(transcript.version).toBe(2);
  expect(transcript.mac_agree).toBe((await macLogin).postDataJSON().agreement_key);
  expect(transcript.phone_agree).toBe((await phoneLogin).postDataJSON().agreement_key);
  expect(transcript.mac_agree).toMatch(/^[a-f0-9]{64}$/);
  expect(transcript.phone_agree).toMatch(/^[a-f0-9]{64}$/);
  const phoneCode = phone.locator('.pair-code');
  await expect(phoneCode).toBeVisible();
  const request = await claimed;
  const authorization = await request.headerValue('authorization');
  const replay = await phone.request.post('/v1/pairs/claim', {
    headers: { Origin: new URL(phone.url()).origin, Authorization: authorization! },
    data: request.postData()!,
  });
  expect(replay.status()).toBe(401);
  await expect(mac.locator('.pair-code')).toHaveText((await phoneCode.textContent())!);
  await phone.getByRole('button', { name: 'Codes match · approve' }).click();
  await mac.getByRole('button', { name: 'Codes match · approve' }).click();
  await expect(phone.getByText('Mac is ready to receive.')).toBeVisible();
  return transcript as { phone: string; phone_agree: string };
}

async function seedPreviousBrowserKey(phone: Page) {
  await phone.goto('/');
  return phone.evaluate(async () => {
    const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const raw = await crypto.subtle.exportKey('raw', keys.publicKey);
    const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes),
      byte => byte.toString(16).padStart(2, '0')).join('');
    const id = hex(await crypto.subtle.digest('SHA-256', raw));
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open('keyval-store');
      request.onupgradeneeded = () => request.result.createObjectStore('keyval');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const transaction = db.transaction('keyval', 'readwrite');
        transaction.objectStore('keyval').put({ id, publicKey: hex(raw), privateKey: keys.privateKey }, 'device');
        transaction.oncomplete = () => { db.close(); resolve(); };
        transaction.onerror = () => { db.close(); reject(transaction.error); };
      };
    });
    return id;
  });
}

async function useTestDirectory(context: BrowserContext) {
  await context.addInitScript(() => {
    window.showDirectoryPicker = async () => {
      const root = await navigator.storage.getDirectory();
      if (!root.queryPermission) {
        Object.defineProperty(Object.getPrototypeOf(root), 'queryPermission', { value: async () => 'granted' });
      }
      return root;
    };
  });
}

async function inspectArchive(mac: Page) {
  return mac.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const records = [];
    for await (const [name, directory] of root.entries()) {
      if (directory.kind !== 'directory' || !name.startsWith('Archive-')) continue;
      const archive = directory as FileSystemDirectoryHandle;
      const receipts = await archive.getDirectoryHandle('receipts');
      for await (const [, handle] of receipts.entries()) {
        const record = JSON.parse(await (await (handle as FileSystemFileHandle).getFile()).text());
        const data = JSON.parse(record.receipt.payload);
        const files = await archive.getDirectoryHandle('files');
        const file = await (await files.getFileHandle(data.path.split('/').at(-1))).getFile();
        const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer())),
          value => value.toString(16).padStart(2, '0')).join('');
        records.push({ name: record.selection.name, digest, size: file.size, path: file.name });
      }
    }
    return records;
  });
}

test('explains the QR requirement when the browser has no archive folder picker', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(window, 'showDirectoryPicker', { value: undefined }));
  await page.goto('/?view=receive');
  const status = page.getByRole('status');
  await expect(status).toContainText('Open this page in desktop Chrome');
  await expect(status).toContainText('brave://flags/#file-system-access-api');
  await expect(page.getByRole('button', { name: 'Choose archive folder' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Show pairing QR' })).toBeDisabled();
});

test('pairs once and saves exact bytes, including duplicates and multi-segment media', async ({ browser, baseURL }) => {
  const receiver = await browser.newContext({ baseURL });
  const sender = await browser.newContext({ baseURL });
  await useTestDirectory(receiver);
  const mac = await receiver.newPage();
  const phone = await sender.newPage();
  const errors: string[] = [];
  for (const page of [mac, phone]) page.on('pageerror', error => errors.push(error.message));
  await installChannelFixture(phone, mac);
  const priorDevice = await seedPreviousBrowserKey(phone);
  const paired = await pair(mac, phone);
  expect(paired.phone).toBe(priorDevice);
  const refreshed = phone.waitForRequest(r => r.url().endsWith('/v1/auth/device'), { timeout: 10_000 });
  await phone.reload();
  expect((await refreshed).postDataJSON().agreement_key).toBe(paired.phone_agree);
  await expect(phone.getByText('Mac is ready to receive.')).toBeVisible();
  const video = Buffer.alloc(19 * 1024 * 1024 + 13, 0xec);
  const still = Buffer.from([0, 255, 77, 0, 22, 211, 7]);
  await phone.getByLabel('Select files').setInputFiles([
    { name: 'IMG_0021.MOV', mimeType: 'video/quicktime', buffer: video },
    { name: 'IMG_0021.MOV', mimeType: 'video/quicktime', buffer: still },
    { name: 'sidecar.xmp', mimeType: 'application/octet-stream', buffer: Buffer.alloc(0) },
  ]);
  await phone.getByRole('button', { name: 'Send and verify' }).click();
  await expect(phone.getByText('All selected files verified on your Mac.')).toBeVisible({ timeout: 60_000 });
  await expect(phone.getByRole('heading', { name: '3 of 3 selected files verified' })).toBeVisible();
  const records = await inspectArchive(mac);
  expect(records).toHaveLength(3);
  expect(new Set(records.map(record => record.path)).size).toBe(3);
  expect(records.map(record => record.digest).sort()).toEqual([sum(video), sum(still), sum(Buffer.alloc(0))].sort());
  await phone.getByText('Review cleanup', { exact: true }).click();
  await expect(phone.getByText(/Delete the matching items manually/)).toBeVisible();
  phone.on('dialog', dialog => void dialog.accept());
  await phone.getByRole('button', { name: 'Forget this Mac' }).click();
  await expect(phone.getByRole('heading', { name: 'Your transfer' })).toBeHidden();
  expect(await inspectArchive(mac)).toHaveLength(3);
  expect(errors).toEqual([]);
});

test('resends only the unfinished segment after the sender reloads and reselects', async ({ browser, baseURL }) => {
  const receiver = await browser.newContext({ baseURL });
  const sender = await browser.newContext({ baseURL });
  await useTestDirectory(receiver);
  await sender.addInitScript(() => {
    function wrapSend() {
      const original = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function (data: string | ArrayBuffer | ArrayBufferView | Blob) {
        if (data instanceof Uint8Array && this.label === 'unspool-v1') {
          const offset = Number(new DataView(data.buffer, data.byteOffset).getBigUint64(0));
          if (sessionStorage.getItem('interrupt') === 'yes' && offset >= 16 * 1024 * 1024) {
            sessionStorage.setItem('interrupt', 'done');
            this.close();
            return;
          }
          if (sessionStorage.getItem('interrupt') === 'done') {
            const state = window as Window & { firstOffset?: number };
            state.firstOffset ??= offset;
          }
        }
        return Reflect.apply(original, this, [data]);
      };
    }
    const target = window as Window & { testInstallInterrupt?: () => void };
    target.testInstallInterrupt = wrapSend;
    wrapSend();
  });
  const mac = await receiver.newPage();
  const phone = await sender.newPage();
  await installChannelFixture(phone, mac);
  await pair(mac, phone);
  const buffer = Buffer.alloc(18 * 1024 * 1024 + 2, 65);
  await phone.evaluate(() => sessionStorage.setItem('interrupt', 'yes'));
  const file = { name: 'original.mov', mimeType: 'video/quicktime', buffer };
  await phone.getByLabel('Select files').setInputFiles(file);
  await phone.getByRole('button', { name: 'Send and verify' }).click();
  await expect(phone.getByRole('status')).toContainText('Transfer paused', { timeout: 55_000 });
  expect(await inspectArchive(mac)).toEqual([]);
  await phone.reload();
  await expect(phone.getByText('Mac is ready to receive.')).toBeVisible();
  await phone.getByLabel('Select files').setInputFiles({ ...file, buffer: Buffer.from('wrong bytes') });
  await phone.getByRole('button', { name: 'Resume transfer' }).click();
  await expect(phone.getByRole('status')).toContainText('None of these files match');
  await phone.getByLabel('Select files').setInputFiles(file);
  await phone.getByRole('button', { name: 'Resume transfer' }).click();
  await expect(phone.getByRole('heading', { name: '1 of 1 selected files verified' })).toBeVisible({ timeout: 60_000 });
  expect(await phone.evaluate(() => (window as Window & { firstOffset?: number }).firstOffset)).toBe(16 * 1024 * 1024);
  const records = await inspectArchive(mac);
  expect(records).toHaveLength(1);
  expect(records[0].digest).toBe(sum(buffer));
});

test('recovers the same Nostr identity from ciphertext and rejects a wrong code', async ({ browser, baseURL }) => {
  const source = await browser.newContext({ baseURL });
  const clean = await browser.newContext({ baseURL });
  const original = await source.newPage();
  await original.goto('/?view=send');
  await expect(original.locator('#app')).not.toHaveAttribute('aria-busy', 'true');
  await original.getByText('Identity and recovery', { exact: true }).click();
  await original.getByRole('button', { name: 'Create recovery backup' }).click();
  const code = (await original.locator('#recovery-code').textContent())!;
  await original.getByLabel('Re-enter recovery code').fill(code);
  const download = original.waitForEvent('download');
  await original.getByRole('button', { name: 'Download encrypted backup' }).click();
  const file = (await (await download).path())!;
  await expect(original.locator('#npub')).toHaveText(/^npub1/);
  const npub = (await original.locator('#npub').textContent())!;
  const recovered = await clean.newPage();
  await recovered.goto('/?view=send');
  await expect(recovered.locator('#app')).not.toHaveAttribute('aria-busy', 'true');
  await recovered.getByText('Identity and recovery', { exact: true }).click();
  await recovered.getByRole('button', { name: 'Restore from backup file' }).click();
  await recovered.getByLabel('Encrypted backup file').setInputFiles(file);
  await recovered.getByLabel('Recovery code', { exact: true }).fill('wrong');
  await recovered.getByRole('button', { name: 'Unlock backup' }).click();
  await expect(recovered.getByRole('status')).toContainText('did not unlock');
  let accountAttempts = 0;
  await recovered.route('**/v1/auth/account', async route => {
    accountAttempts++;
    if (accountAttempts === 1) {
      await route.fulfill({
        status: 429, headers: { 'Retry-After': '1' }, json: { error: 'Too many requests' },
      });
    } else {
      await route.continue();
    }
  });
  await recovered.getByLabel('Recovery code', { exact: true }).fill(code);
  await recovered.getByRole('button', { name: 'Unlock backup' }).click();
  await expect(recovered.locator('#npub')).toHaveText(npub);
  expect(accountAttempts).toBe(2);
  await expect(recovered.getByRole('heading', { name: 'Pair a Mac' })).toBeVisible();
});
