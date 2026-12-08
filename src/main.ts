import './style.css';
import { del, get, set } from 'idb-keyval';
import {
  api, getDevice, hasRoot, hash, inspect, isHex, login, random, remember, rootApi, rootPublicKey, rootSecret,
  sign, storeRoot, usesLegacyPairing, type Device, type Pair, type PairRecord, type Slot,
} from './identity';
import { Link } from './connection';
import { loadProtocol } from './protocol';
import { accept, keepReceiptHistory, pending, prepare, receiptDetails, receiptHistory, saveBatch, transmit, type Batch } from './transfer';

const app = document.querySelector<HTMLElement>('#app')!;
const params = new URLSearchParams(location.search);
const pairingToken = new URLSearchParams(location.hash.slice(1));
const incoming = { id: pairingToken.get('pair'), mac: pairingToken.get('mac'), capability: pairingToken.get('key') };
if (location.hash) history.replaceState(null, '', location.pathname + location.search);
const role = params.get('view') === 'receive' ? 'receive' : incoming.id || params.get('view') === 'send' ? 'send' : 'home';
const select = <E extends HTMLElement>(id: string) => document.querySelector<E>('#' + id)!;
const button = (id: string) => select<HTMLButtonElement>(id);
const input = (id: string) => select<HTMLInputElement>(id);
const status = (message: string) => { select('status').textContent = message; };
const reason = (error: unknown) => error instanceof Error ? error.message : 'The action could not be completed.';

function bind(id: string, action: () => Promise<void>) {
  button(id).onclick = async () => {
    const control = button(id);
    control.disabled = true;
    try { await action(); }
    catch (error) { status(reason(error)); }
    finally { control.disabled = false; updateControls(); }
  };
}

let device: Device;
let link: Link;
let pairs: Pair[] = [];
let pairChoice = '';
let directory: FileSystemDirectoryHandle | undefined;
let releaseLock: (() => void) | undefined;
let slot: Slot | undefined;
let slotTimer: number | undefined;
let activeBatch: Batch | undefined;
let preparedFiles = new Map<string, File>();
let sending = false;

async function boot() {
  if (role === 'home') {
    app.innerHTML = `
      <h1>Bring your originals home.</h1>
      <p>Send the files you select straight to your Mac. Unspool checks the saved copy byte for byte.</p>
      <div class="grid">
        <section class="panel"><h2>On your iPhone</h2><p>Choose files and send them to a paired Mac.</p><a class="button" href="/?view=send">Send from iPhone</a></section>
        <section class="panel"><h2>On your Mac</h2><p>Choose where the archive goes and pair your iPhone.</p><a class="button secondary" href="/?view=receive">Receive on this Mac</a></section>
      </div>`;
    return;
  }
  app.inert = true;
  app.setAttribute('aria-busy', 'true');
  app.innerHTML = role === 'receive' ? receiverView() : senderView();
  if (!window.isSecureContext || !crypto.subtle || !window.RTCPeerConnection) {
    throw new Error('Open Unspool over HTTPS in Safari on iPhone or Chrome on Mac.');
  }
  const hasFolderPicker = typeof window.showDirectoryPicker === 'function';
  if (role === 'receive' && (!hasFolderPicker || !navigator.locks)) {
    button('folder').disabled = true;
    status(hasFolderPicker
      ? 'Open this page in desktop Chrome to receive files. This browser cannot reserve the archive folder for one tab at a time.'
      : 'The archive folder picker is unavailable. Open this page in desktop Chrome, or enable File System Access API at brave://flags/#file-system-access-api in Brave and relaunch.');
    return;
  }
  const config = await api<{ stun: string | null; google: boolean; signal_origin?: string | null }>('/config');
  device = await getDevice();
  await claimActiveTab();
  await login(device);
  link = new Link(
    device, () => pairs,
    async () => role === 'send' || await readyToWrite(),
    config.stun,
    (channel, pair, allowed) => directory ? accept(channel, device, pair, directory, allowed, status) : channel.close(),
    message => {
      if (message) status(message);
      if (message?.includes('revoked')) void loadPairs().catch(() => {});
      updateControls();
    },
    () => login(device),
    config.signal_origin,
  );
  await loadPairs();
  link.open();
  if (role === 'receive') {
    directory = await get('directory');
    if (directory && await readyToWrite(false)) {
      await startReceiver().catch(error => status(reason(error)));
    }
    bind('folder', async () => {
      const existing = directory;
      let chosen: FileSystemDirectoryHandle | undefined;
      try {
        chosen = existing && await existing.queryPermission({ mode: 'readwrite' }) === 'prompt'
          ? (await existing.requestPermission({ mode: 'readwrite' }) === 'granted' ? existing : undefined)
          : await window.showDirectoryPicker({ id: 'unspool-archive', mode: 'readwrite' });
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') {
          status('Choose an archive folder to continue pairing.');
          return;
        }
        throw error;
      }
      if (!chosen) throw new Error('Choose an archive folder and allow write access.');
      directory = chosen;
      await set('directory', directory);
      await startReceiver();
    });
    bind('qr-button', showQr);
    select('stop').onclick = stopReceiver;
  } else {
    bind('claim', async () => { await claim(input('pair-url').value); });
    const picker = select('mac');
    picker.onchange = async () => {
      pairChoice = (picker as HTMLSelectElement).value;
      await loadBatch();
    };
    bind('send', sendFiles);
    bind('forget', async () => {
      const pair = pairs.find(item => item.id === pairChoice);
      if (!pair || !confirm('Forget this Mac? Your archived files stay in Finder.')) return;
      await api(`/pairs/${pair.id}/revoke`, {});
      await loadPairs();
      status('Mac unpaired.');
    });
    bind('new-batch', async () => {
      if (activeBatch && Object.keys(activeBatch.receipts).length < activeBatch.entries.length &&
        !confirm('Start over? The Mac keeps verified files and unfinished checkpoints.')) return;
      if (activeBatch) await keepReceiptHistory(pairChoice, activeBatch);
      await saveBatch(pairChoice, undefined);
      await loadBatch();
    });
    await setupRecovery(config.google);
    if (incoming.id && incoming.mac && incoming.capability) {
      const url = new URL(location.href);
      url.hash = new URLSearchParams({ pair: incoming.id, mac: incoming.mac, key: incoming.capability }).toString();
      await claim(url.href);
    }
  }
  updateControls();
}

function senderView() {
  return `
    <h1>Send to your Mac.</h1>
    <p>To send camera originals, export unmodified originals from Photos into Files first. Browse to those exports when selecting files.</p>
    <details><summary>How to export originals</summary><p>In Photos, select your media, open Share, then choose Export Unmodified Originals. Save to Files. A Live Photo can include a separate still and video. Select both exports when available.</p></details>
    <p class="status" id="status" role="status" aria-live="polite"></p>
    <p id="pairing-upgrade" hidden>Unspool has updated its pairing protocol. Scan a new QR code to pair your devices again.</p>
    <section class="panel" id="pairing">
      <h2>Pair a Mac</h2><p>Open the receiver on your Mac. Scan its QR with Camera or paste the pairing link.</p>
      <label for="pair-url">Pairing link</label><input id="pair-url" type="text" autocomplete="off" spellcheck="false">
      <button id="claim">Connect</button><div id="pair-approval"></div>
    </section>
    <section class="panel" id="send-panel" hidden>
      <h2>Your transfer</h2>
      <label for="mac">Paired Mac</label><select id="mac"></select>
      <p id="availability" aria-live="polite"></p>
      <label for="source">Where are your files from?</label><select id="source"><option value="files">Files · exported originals</option><option value="picker">Photo Library · picker selection</option></select>
      <label for="files">Select files</label><input id="files" type="file" multiple>
      <p>Keep this page open while sending. If Safari closes, reselect the same files to continue.</p>
      <button id="send">Send and verify</button><button id="new-batch" class="secondary" hidden>Start another batch</button>
      <button id="forget" class="secondary">Forget this Mac</button>
      <div id="receipt"></div><div id="receipt-history"></div>
    </section>
    <details id="identity"><summary>Identity and recovery</summary><p id="npub"></p>
      <button id="create-backup" class="secondary">Create recovery backup</button>
      <button id="local-restore" class="secondary">Restore from backup file</button>
      <button id="google-restore" class="secondary" hidden>Recover with Google</button>
      <button id="google-unlink" class="secondary" hidden>Remove Google backup</button>
      <button id="revoke-old" class="secondary">Revoke a previous pairing</button>
      <button id="delete-account" class="secondary">Delete Unspool identity</button>
      <div id="recovery-form"></div>
    </details>`;
}

function receiverView() {
  return `
    <h1>Receive on this Mac.</h1>
    <p>Choose a dedicated local folder outside Photos and cloud-synced folders. Unspool saves files you can open in Finder.</p>
    <p class="status" id="status" role="status" aria-live="polite"></p>
    <p id="pairing-upgrade" hidden>Unspool has updated its pairing protocol. Scan a new QR code to pair your devices again.</p>
    <section class="panel">
      <h2 id="destination">Archive folder</h2>
      <p>Leave this page open and keep the Mac awake. The receiver can remain available while the screen is locked.</p>
      <button id="folder">Choose archive folder</button><button id="stop" class="secondary" hidden>Pause receiving</button>
    </section>
    <section class="panel">
      <h2>Pair an iPhone</h2><p>Scan the QR with your iPhone Camera and compare the code on both screens.</p>
      <p id="qr-folder-help">Choose a writable archive folder to enable the pairing QR.</p>
      ${['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) ? '<p>This Mac-only preview makes a localhost QR. For an iPhone, open Unspool at the same HTTPS address on both devices.</p>' : ''}
      <button id="qr-button" disabled aria-describedby="qr-folder-help">Show pairing QR</button><div id="qr"></div><div id="pair-approval"></div>
      <p id="paired-count"></p>
    </section>`;
}

async function claimActiveTab() {
  if (!navigator.locks) return;
  await new Promise<void>((resolve, reject) => {
    void navigator.locks.request('unspool-active-tab', { ifAvailable: true }, async lock => {
      if (!lock) { reject(new Error('Unspool is already open in this browser. Use the active tab.')); return; }
      await new Promise<void>(() => resolve());
    }).catch(reject);
  });
}

async function readyToWrite(requireLock = true) {
  return Boolean((!requireLock || releaseLock) && directory && await directory.queryPermission({ mode: 'readwrite' }) === 'granted');
}

async function startReceiver() {
  if (!directory || !navigator.locks) throw new Error('Use Chrome to receive');
  if (!releaseLock) await new Promise<void>((resolve, reject) => {
    void navigator.locks.request('unspool-receiver', { ifAvailable: true }, async lock => {
      if (!lock) { reject(new Error('Unspool is already receiving in another tab.')); return; }
      await new Promise<void>(release => { releaseLock = release; resolve(); });
    }).catch(reject);
  });
  try {
    let probe: string;
    do { probe = '.unspool-check-' + random(); }
    while (await directory.getFileHandle(probe).then(() => true, () => false));
    try {
      const handle = await directory.getFileHandle(probe, { create: true });
      const writer = await handle.createWritable();
      await writer.write(probe);
      await writer.close();
      if (await (await handle.getFile()).text() !== probe) throw new Error('Could not verify this folder.');
    } finally { await directory.removeEntry(probe).catch(() => {}); }
    select('destination').textContent = directory.name;
    status('Ready to receive');
    await link.refresh();
  } catch (error) { stopReceiver(); throw error; }
  updateControls();
}

function stopReceiver() {
  releaseLock?.();
  releaseLock = undefined;
  for (const pair of pairs) link.finish(pair);
  void link.refresh();
  status('Receiving paused');
  updateControls();
}

async function loadPairs() {
  const rows = await api<PairRecord[]>('/pairs');
  const trusted = await Promise.allSettled(rows.map(row => remember(row, device)));
  pairs = trusted.flatMap(row => row.status === 'fulfilled' ? [row.value] : [])
    .filter(pair => role === 'receive' ? pair.mac === device.id : pair.phone === device.id);
  const needsRepair = rows.some(row => (role === 'receive' ? row.mac === device.id : row.phone === device.id)
    && usesLegacyPairing(row) && !pairs.some(pair => pair.mac === row.mac && pair.phone === row.phone));
  select('pairing-upgrade').hidden = !needsRepair;
  if (role === 'receive') select('paired-count').textContent = pairs.length ? `${pairs.length} paired iPhone${pairs.length === 1 ? '' : 's'}` : '';
  else {
    const mac = select<HTMLSelectElement>('mac');
    if (!pairs.some(pair => pair.id === pairChoice)) pairChoice = pairs[0]?.id ?? '';
    mac.replaceChildren(...pairs.map(pair => new Option('Mac · ' + pair.mac.slice(0, 6), pair.id)));
    mac.value = pairChoice;
    select('send-panel').hidden = !pairs.length;
    await loadBatch();
  }
  await link?.refresh();
}

async function showQr() {
  if (!await readyToWrite()) throw new Error('Choose a writable archive folder first.');
  slot = await api<Slot>('/pairs', {});
  const url = new URL('/?view=send', location.origin);
  url.hash = new URLSearchParams({ pair: slot.id, mac: slot.mac, key: slot.capability }).toString();
  const { default: QR } = await import('qrcode');
  const image = document.createElement('img');
  image.alt = 'Scan to pair this Mac';
  image.className = 'qr';
  image.src = await QR.toDataURL(url.href, { margin: 2, width: 256, errorCorrectionLevel: 'M' });
  const copy = document.createElement('button');
  copy.className = 'secondary';
  copy.id = 'copy-link';
  copy.textContent = 'Copy pairing link';
  copy.onclick = async () => {
    try { await navigator.clipboard.writeText(url.href); status('Pairing link copied.'); }
    catch { status('Could not copy the link. Scan the QR with Camera.'); }
  };
  select('qr').replaceChildren(image, copy);
  watchPair(slot);
}

async function claim(link: string) {
  let url: URL;
  try { url = new URL(link.trim()); }
  catch { throw new Error('Paste the pairing link from your Mac.'); }
  const fragment = new URLSearchParams(url.hash.slice(1));
  const id = fragment.get('pair'), capability = fragment.get('key'), mac = fragment.get('mac');
  if (url.origin !== location.origin || !isHex(id, 16) || !isHex(capability, 32) || !isHex(mac, 32)) throw new Error('Invalid pairing link');
  const secret = await rootSecret();
  try {
    const record = await rootApi<PairRecord>('/pairs/claim', { id, mac, capability, phone: device.id }, secret);
    const details = await inspect(record, device);
    if (details.root !== await rootPublicKey(secret)) throw new Error('Pairing identity mismatch');
    input('pair-url').value = '';
    watchPair({ id, mac, capability, expires: record.expires });
  } finally { secret.fill(0); }
}

function watchPair(expected: Slot) {
  clearTimeout(slotTimer);
  const view = select('pair-approval');
  view.replaceChildren();
  const check = async () => {
    try {
      const record = await api<PairRecord>(`/pairs/${expected.id}`);
      if (record.active) {
        await remember(record, device);
        view.replaceChildren();
        if (role === 'receive') select('qr').replaceChildren();
        await loadPairs();
        if (role === 'send') select('pairing').hidden = true;
        status(role === 'receive' ? 'iPhone paired. Ready to receive.' : 'Mac paired. Choose files to send.');
        return;
      }
      if (record.transcript && !view.childElementCount) {
        const details = await inspect(record, device);
        if (details.mac !== expected.mac || details.capability_hash !== hash(expected.capability) ||
          details.expires !== expected.expires) throw new Error('Pairing details did not match the QR.');
        const proof = (await loadProtocol()).pairMessage(record.transcript);
        const code = document.createElement('p');
        code.className = 'pair-code';
        code.textContent = String(parseInt(hash(proof).slice(0, 8), 16) % 1_000_000).padStart(6, '0');
        const approve = document.createElement('button');
        approve.id = 'approve';
        approve.textContent = 'Codes match · approve';
        approve.onclick = async () => {
          approve.disabled = true;
          try {
            await set(`approved:${expected.id}`, hash(proof));
            await api(`/pairs/${expected.id}/approve`, { signature: await sign(device, proof) });
            status('Waiting for approval on the other device…');
          } catch (error) {
            approve.disabled = false;
            status(reason(error));
          }
        };
        view.append(code, approve);
        status('Compare the code on both screens before approving.');
      }
      slotTimer = window.setTimeout(check, 850);
    } catch (error) {
      view.replaceChildren();
      if (role === 'receive') select('qr').replaceChildren();
      status(reason(error) + '. Generate a new QR on the Mac if needed.');
    }
  };
  void check();
}

async function loadBatch() {
  activeBatch = pairChoice ? await pending(pairChoice) : undefined;
  preparedFiles = new Map();
  input('files').value = '';
  renderReceipt();
  await renderHistory(pairChoice);
  updateControls();
}

async function sendFiles() {
  const pair = pairs.find(item => item.id === pairChoice);
  if (!pair) throw new Error('Pair with a Mac first.');
  if (!link.ready.get(pair.id)) throw new Error('Waiting for Mac. Keep its receiver page open.');
  sending = true;
  updateControls();
  try {
    const selected = Array.from(input('files').files ?? []);
    if (selected.length) {
      const state = await prepare(selected, select<HTMLSelectElement>('source').value === 'picker' ? 'picker' : 'files', activeBatch, status);
      activeBatch = state.batch;
      preparedFiles = state.matches;
      await saveBatch(pair.id, activeBatch);
      renderReceipt();
      input('files').value = '';
    }
    if (!activeBatch || !preparedFiles.size) throw new Error('Select files to send or reselect your unfinished files.');
    const batch = activeBatch;
    status('Opening a direct connection…');
    const channel = await link.connect(pair);
    await transmit(channel, pair, batch, preparedFiles, () => link.check(pair),
      (entry, bytes) => status(`${entry.name} · ${entry.size ? Math.round(bytes / entry.size * 100) : 0}%`),
      async () => { await saveBatch(pair.id, batch); renderReceipt(); },
    );
    status(Object.keys(batch.receipts).length === batch.entries.length ? 'All selected files verified on your Mac.' :
      'Verified selected files. Reselect the remaining files to finish this batch.');
  } finally {
    link.finish(pair);
    sending = false;
    updateControls();
  }
}

function updateControls() {
  if (!link) return;
  if (role === 'receive') {
    button('qr-button').disabled = !releaseLock;
    select('qr-folder-help').hidden = Boolean(releaseLock);
    button('stop').hidden = !releaseLock;
    button('folder').disabled = Boolean(releaseLock);
    button('folder').textContent = directory ? 'Allow archive folder access' : 'Choose archive folder';
    return;
  }
  if (role !== 'send') return;
  const ready = link.ready.get(pairChoice);
  select('availability').textContent = ready ? 'Mac is ready to receive.' : 'Waiting for Mac. Open the receiver page and grant folder access.';
  const done = activeBatch && Object.keys(activeBatch.receipts).length === activeBatch.entries.length;
  button('send').disabled = sending || !ready || !!done;
  button('send').textContent = activeBatch && !done ? 'Resume transfer' : 'Send and verify';
  button('new-batch').hidden = !activeBatch;
  button('new-batch').disabled = sending;
  button('forget').disabled = sending;
  select<HTMLSelectElement>('mac').disabled = sending;
  select<HTMLSelectElement>('source').disabled = sending || !!activeBatch;
  input('files').disabled = sending || !!done;
}

function renderReceipt() {
  const panel = select('receipt');
  panel.replaceChildren();
  if (!activeBatch) return;
  const batch = activeBatch;
  const verified = batch.entries.filter(entry => batch.receipts[entry.id]);
  const summary = document.createElement('h2');
  summary.textContent = `${verified.length} of ${batch.entries.length} selected files verified`;
  const list = document.createElement('ul');
  for (const entry of batch.entries) {
    const item = document.createElement('li');
    const receipt = batch.receipts[entry.id];
    item.textContent = receipt ? `${entry.name} · ${receiptDetails(receipt).path}` : `${entry.name} · Awaiting verification`;
    list.append(item);
  }
  const total = document.createElement('p');
  const bytes = verified.reduce((count, entry) => count + entry.size, 0);
  total.textContent = `${bytes.toLocaleString()} verified bytes · ${batch.source === 'files' ? 'Files selection' : 'Photo Library picker'}`;
  panel.append(summary, total, list);
  if (verified.length) {
    const detail = document.createElement('details');
    detail.innerHTML = '<summary>Review cleanup</summary><p>Open the archive in Finder and verify the items you want to keep. Delete the matching items manually in Photos when ready. If you use iCloud Photos, deletion affects your other synced devices. Recently Deleted usually holds items for 30 days.</p>';
    panel.append(detail);
  }
}

async function renderHistory(pair: string) {
  const entries = pair ? await receiptHistory(pair) : [];
  if (pair !== pairChoice) return;
  const view = select('receipt-history');
  view.replaceChildren();
  if (!entries.length) return;
  const log = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = 'Past receipts';
  log.append(summary);
  for (const batch of entries) {
    const list = document.createElement('ul');
    for (const entry of batch.entries) {
      const receipt = batch.receipts[entry.id];
      if (!receipt) continue;
      const row = document.createElement('li');
      const data = receiptDetails(receipt);
      row.textContent = `${entry.name} · ${data.path} · ${new Date(data.time).toLocaleString()}`;
      list.append(row);
    }
    log.append(list);
  }
  view.append(log);
}

async function setupRecovery(google: boolean) {
  const showIdentity = async () => {
    if (!await hasRoot()) return;
    const secret = await rootSecret(false);
    try {
      const [{ npubEncode }, key] = await Promise.all([import('nostr-tools/nip19'), rootPublicKey(secret)]);
      select('npub').textContent = npubEncode(key);
    } finally { secret.fill(0); }
  };
  const form = select('recovery-form');
  const mode = params.get('recovery');
  if (mode) {
    history.replaceState(null, '', '/?view=send');
    select<HTMLDetailsElement>('identity').open = true;
    if (mode === 'linked') status('Encrypted recovery backup linked to Google.');
    if (mode === 'failed') status('Google recovery was cancelled or no backup was available.');
    if (mode === 'unlock') {
      const backup = await api<{ root: string; ciphertext: string }>('/recovery/backup', {});
      form.innerHTML = '<label for="phrase">Recovery code</label><input id="phrase" type="password" autocomplete="off"><button id="unlock">Unlock identity</button>';
      bind('unlock', () => restore(backup.ciphertext, input('phrase').value, backup.root));
    }
  }
  await showIdentity();
  async function restore(ciphertext: string, phrase: string, expected?: string) {
    if (!/^ncryptsec1[a-z0-9]{152}$/.test(ciphertext)) throw new Error('Select a valid Unspool backup.');
    const [{ bech32 }, { decrypt }] = await Promise.all([
      import('@scure/base'), import('nostr-tools/nip49'),
    ]);
    const decoded = bech32.decode(ciphertext as `ncryptsec1${string}`, 162);
    const bytes = bech32.fromWords(decoded.words);
    if (bytes.length !== 91 || bytes[0] !== 2 || bytes[1] !== 16) throw new Error('Unsupported recovery backup.');
    let secret: Uint8Array;
    try { secret = decrypt(ciphertext, phrase.trim()); }
    catch { throw new Error('The recovery code did not unlock this backup.'); }
    try {
      const recovered = await rootPublicKey(secret);
      if (expected && recovered !== expected) throw new Error('Recovery identity mismatch.');
      if (await hasRoot()) {
        const current = await rootSecret(false);
        try {
          if (await rootPublicKey(current) !== recovered) throw new Error('Use a separate browser profile to recover a different Unspool identity.');
        } finally { current.fill(0); }
      }
      await rootApi('/auth/account', {}, secret);
      await storeRoot(secret);
      form.replaceChildren();
      await showIdentity();
      status('Identity restored. Pair with your Mac again.');
    } finally { secret.fill(0); }
  }
  bind('local-restore', async () => {
    form.innerHTML = '<label for="backup-file">Encrypted backup file</label><input id="backup-file" type="file"><label for="backup-code">Recovery code</label><input id="backup-code" type="password" autocomplete="off"><button id="local-unlock">Unlock backup</button>';
    bind('local-unlock', async () => {
      const file = input('backup-file').files?.[0];
      if (!file || file.size > 180) throw new Error('Select the Unspool encrypted backup file.');
      await restore((await file.text()).trim(), input('backup-code').value);
    });
  });
  bind('create-backup', async () => {
    const code = random(24).match(/.{1,8}/g)!.join('-');
    form.innerHTML = '<p>Save this recovery code separately from your encrypted backup. You need it to unlock your identity.</p><p><code id="recovery-code"></code></p><label for="confirm-code">Re-enter recovery code</label><input id="confirm-code" type="password" autocomplete="off"><div><button id="download-backup">Download encrypted backup</button><button id="google-link" class="secondary">Link Google for recovery</button></div>';
    select('recovery-code').textContent = code;
    button('google-link').hidden = !google;
    const create = async (useGoogle: boolean) => {
      if (input('confirm-code').value.trim() !== code) throw new Error('Enter the recovery code shown above.');
      const [{ encrypt }, secret] = await Promise.all([import('nostr-tools/nip49'), rootSecret()]);
      try {
        const ciphertext = encrypt(secret, code, 16, 0x02);
        if (useGoogle) {
          const { url } = await rootApi<{ url: string }>('/recovery/link', { ciphertext }, secret);
          location.assign(url);
        } else {
          const download = document.createElement('a');
          download.href = URL.createObjectURL(new Blob([ciphertext], { type: 'text/plain' }));
          download.download = 'unspool-recovery.ncryptsec';
          download.click();
          setTimeout(() => URL.revokeObjectURL(download.href), 1000);
          await showIdentity();
        }
      } finally { secret.fill(0); }
    };
    bind('google-link', () => create(true));
    bind('download-backup', () => create(false));
  });
  button('google-restore').hidden = !google;
  button('google-unlink').hidden = !google;
  bind('google-restore', async () => { location.assign((await api<{ url: string }>('/recovery/start', {})).url); });
  bind('google-unlink', async () => {
    const secret = await rootSecret(false);
    try { await rootApi('/recovery/unlink', {}, secret); status('Google recovery backup removed.'); }
    finally { secret.fill(0); }
  });
  bind('delete-account', async () => {
    if (!confirm('Delete this identity, its pairings, and its encrypted Google backup? Archived files stay in Finder.')) return;
    const secret = await rootSecret(false);
    try {
      await rootApi('/auth/delete-account', {}, secret);
      await del('root');
      select('npub').textContent = '';
      await loadPairs();
      status('Unspool identity deleted.');
    } finally { secret.fill(0); }
  });
  bind('revoke-old', async () => {
    const secret = await rootSecret(false);
    try {
      const records = await rootApi<PairRecord[]>('/pairs/account', {}, secret);
      form.replaceChildren();
      if (!records.length) { status('This identity has no active pairings.'); return; }
      for (const record of records) {
        const control = document.createElement('button');
        control.className = 'secondary';
        control.textContent = 'Revoke Mac · ' + record.mac.slice(0, 6);
        control.onclick = async () => {
          if (!confirm('Revoke this pairing? The Mac keeps its archived files.')) return;
          const current = await rootSecret(false);
          try {
            await rootApi('/pairs/revoke-account', { id: record.id }, current);
            control.remove();
            await loadPairs();
            status('Previous pairing revoked.');
          } catch (error) { status(reason(error)); }
          finally { current.fill(0); }
        };
        form.append(control);
      }
    } finally { secret.fill(0); }
  });
}

void boot().catch(error => status(reason(error))).finally(() => {
  app.inert = false;
  app.removeAttribute('aria-busy');
});
