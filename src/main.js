import { classifyFilePair, formatConflictName, normalizeRelativePath, sha256 } from "./sync-core.js";

const APP_FOLDER = "saves";
const DRIVE_API = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.appdata";
const DRIVE_FOLDER_MIME = "application/vnd.google-apps.folder";
const DB_NAME = "syncmysaves";
const DB_STORE = "settings";
const DIRECTORY_KEY = "retroarch-folder";
const HASH_CACHE_KEY = "remote-file-hashes";

const elements = {
  clientId: document.querySelector("#client-id"),
  chooseFolder: document.querySelector("#choose-folder"),
  folderLabel: document.querySelector("#folder-label"),
  fileInput: document.querySelector("#file-input"),
  deviceName: document.querySelector("#device-name"),
  signIn: document.querySelector("#sign-in"),
  sync: document.querySelector("#sync"),
  signOut: document.querySelector("#sign-out"),
  connection: document.querySelector("#connection-state"),
  status: document.querySelector("#status"),
  conflicts: document.querySelector("#conflicts"),
  syncStateLabel: document.querySelector("#sync-state-label"),
  deviceVisualName: document.querySelector("#device-visual-name"),
};

let directoryHandle;
let selectedFiles = [];
let account;
let busy = false;
let accessToken;
let accessTokenExpiresAt = 0;
let identityScriptPromise;

function setStatus(message, kind = "") {
  elements.status.textContent = message;
  elements.status.dataset.kind = kind;
  if (kind === "success") elements.syncStateLabel.textContent = "Aggiornato";
  else if (kind === "error") elements.syncStateLabel.textContent = "Serve attenzione";
  else if (kind === "warning") elements.syncStateLabel.textContent = "Conflitti da risolvere";
  else if (message.includes("in corso")) elements.syncStateLabel.textContent = "Sincronizzazione…";
  else if (!elements.clientId.value.trim()) elements.syncStateLabel.textContent = "Da configurare";
  else if (!account) elements.syncStateLabel.textContent = "Da collegare";
  else elements.syncStateLabel.textContent = "In attesa";
}

function showView(view) {
  for (const section of document.querySelectorAll("[data-page]")) {
    section.hidden = section.dataset.page !== view;
  }
  for (const button of document.querySelectorAll("[data-view]")) {
    const active = button.dataset.view === view;
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
}

function setBusy(value) {
  busy = value;
  elements.signIn.disabled = value;
  elements.sync.disabled = value || !account;
  elements.signOut.disabled = value || !account;
  elements.chooseFolder.disabled = value;
}

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(DB_STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function storeValue(key, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(DB_STORE, "readwrite");
    transaction.objectStore(DB_STORE).put(value, key);
    transaction.oncomplete = () => { db.close(); resolve(); };
    transaction.onerror = () => { db.close(); reject(transaction.error); };
  });
}

async function readValue(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const request = db.transaction(DB_STORE).objectStore(DB_STORE).get(key);
    request.onsuccess = () => { db.close(); resolve(request.result); };
    request.onerror = () => { db.close(); reject(request.error); };
  });
}

function loadGoogleIdentity() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  if (identityScriptPromise) return identityScriptPromise;

  identityScriptPromise = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://accounts.google.com/gsi/client";
    script.async = true;
    script.onload = () => {
      if (window.google?.accounts?.oauth2) resolve();
      else reject(new Error("Libreria di accesso Google non disponibile."));
    };
    script.onerror = () => reject(new Error("Impossibile caricare l’accesso Google."));
    document.head.append(script);
  }).catch((error) => {
    identityScriptPromise = undefined;
    throw error;
  });

  return identityScriptPromise;
}

async function acquireToken() {
  if (accessToken && accessTokenExpiresAt > Date.now() + 60_000) return accessToken;
  const clientId = elements.clientId.value.trim();
  if (!clientId) throw new Error("Inserisci l’OAuth Client ID di Google.");
  await loadGoogleIdentity();

  const response = await new Promise((resolve, reject) => {
    const tokenClient = window.google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: DRIVE_SCOPE,
      callback: resolve,
      error_callback: (error) => reject(new Error(error.message || "Accesso Google annullato.")),
    });
    tokenClient.requestAccessToken({ prompt: "" });
  });
  if (response.error) {
    throw new Error(response.error_description || `Accesso Google non riuscito: ${response.error}`);
  }
  accessToken = response.access_token;
  accessTokenExpiresAt = Date.now() + Number(response.expires_in) * 1000;
  account = true;
  updateConnectionUi();
  return accessToken;
}

async function driveRequest(path, options = {}) {
  const token = await acquireToken();
  const url = new URL(path.startsWith("https://") ? path : `${DRIVE_API}${path}`);
  if (url.origin !== new URL(DRIVE_API).origin) {
    throw new Error("Google Drive ha restituito un endpoint non valido.");
  }
  const response = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      ...options.headers,
    },
  });
  if (!response.ok) {
    const detail = await response.text();
    let message = detail.slice(0, 300);
    try {
      message = JSON.parse(detail).error?.message || message;
    } catch {}
    throw new Error(`Google Drive (${response.status}): ${message}`);
  }
  return response.status === 204 ? null : response.json().catch(() => null);
}

async function listChildren(folderId) {
  const items = [];
  let pageToken;
  do {
    const query = new URLSearchParams({
      q: `'${folderId}' in parents and trashed = false`,
      spaces: "appDataFolder",
      fields: "nextPageToken,files(id,name,mimeType,size,modifiedTime,version)",
      pageSize: "1000",
    });
    if (pageToken) query.set("pageToken", pageToken);
    const page = await driveRequest(`/files?${query}`);
    items.push(...(page.files ?? []));
    pageToken = page.nextPageToken;
  } while (pageToken);
  return items;
}

async function getOrCreateFolder(parentId, name) {
  const children = await listChildren(parentId);
  const existing = children.find((item) => item.name === name && item.mimeType === DRIVE_FOLDER_MIME);
  if (existing) return existing;
  return driveRequest("/files", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name,
      mimeType: DRIVE_FOLDER_MIME,
      parents: [parentId],
    }),
  });
}

async function ensureRemoteFolder(rootId, relativeDirectory) {
  let current = rootId;
  for (const segment of relativeDirectory.split("/").filter(Boolean)) {
    current = (await getOrCreateFolder(current, segment)).id;
  }
  return current;
}

async function listRemoteFiles(folderId, prefix = "") {
  const output = [];
  for (const item of await listChildren(folderId)) {
    const path = prefix ? `${prefix}/${item.name}` : item.name;
    if (item.mimeType === DRIVE_FOLDER_MIME) {
      output.push(...await listRemoteFiles(item.id, path));
    } else {
      output.push({
        id: item.id,
        path,
        size: Number(item.size ?? 0),
        version: String(item.version ?? item.modifiedTime ?? ""),
      });
    }
  }
  return output;
}

async function readLocalDirectory(handle, prefix = "") {
  const files = [];
  for await (const [name, entry] of handle.entries()) {
    const path = prefix ? `${prefix}/${name}` : name;
    if (entry.kind === "directory") {
      files.push(...await readLocalDirectory(entry, path));
    } else {
      files.push({ path: normalizeRelativePath(path), file: await entry.getFile() });
    }
  }
  return files;
}

async function getLocalFiles() {
  if (directoryHandle) {
    const permission = await directoryHandle.queryPermission({ mode: "readwrite" });
    if (permission !== "granted" &&
        await directoryHandle.requestPermission({ mode: "readwrite" }) !== "granted") {
      throw new Error("Permesso negato per la cartella locale.");
    }
    return readLocalDirectory(directoryHandle);
  }
  return selectedFiles.map(({ file, path }) => ({ file, path: normalizeRelativePath(path) }));
}

async function writeLocalFile(path, blob) {
  const parts = normalizeRelativePath(path).split("/");
  const fileName = parts.pop();
  let folder = directoryHandle;
  for (const part of parts) {
    folder = await folder.getDirectoryHandle(part, { create: true });
  }
  const fileHandle = await folder.getFileHandle(fileName, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(blob);
  await writable.close();
}

async function uploadFile(rootId, local, existingRemote) {
  if (local.file.size === 0) throw new Error(`Il file vuoto "${local.path}" non è stato caricato.`);
  const parts = local.path.split("/");
  const fileName = parts.pop();
  const parentId = await ensureRemoteFolder(rootId, parts.join("/"));
  if (existingRemote) {
    const current = await driveRequest(`/files/${encodeURIComponent(existingRemote.id)}?fields=id,version`);
    if (String(current.version) !== existingRemote.version) {
      throw new Error(`"${local.path}" è cambiato su Google Drive durante la sincronizzazione. Ripeti la scansione.`);
    }
  }

  const token = await acquireToken();
  const url = new URL(`${DRIVE_UPLOAD_API}/files${existingRemote
    ? `/${encodeURIComponent(existingRemote.id)}`
    : ""}`);
  url.searchParams.set("uploadType", "resumable");
  url.searchParams.set("fields", "id,name,mimeType,size,modifiedTime,version");
  const metadata = existingRemote ? {} : {
    name: fileName,
    parents: [parentId],
  };
  const start = await fetch(url, {
    method: existingRemote ? "PATCH" : "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "X-Upload-Content-Type": local.file.type || "application/octet-stream",
      "X-Upload-Content-Length": String(local.file.size),
    },
    body: JSON.stringify(metadata),
  });
  if (!start.ok) {
    const detail = await start.text();
    throw new Error(`Avvio upload Google Drive (${start.status}): ${detail.slice(0, 300)}`);
  }
  const sessionLocation = start.headers.get("Location");
  if (!sessionLocation) throw new Error("Google Drive non ha restituito la sessione di upload.");
  const sessionUrl = new URL(sessionLocation);
  if (sessionUrl.protocol !== "https:" || sessionUrl.hostname !== "www.googleapis.com") {
    throw new Error("Google Drive ha restituito una sessione di upload non valida.");
  }

  const chunkSize = 8 * 1024 * 1024;
  let offset = 0;
  while (offset < local.file.size) {
    const end = Math.min(offset + chunkSize, local.file.size);
    const upload = await fetch(sessionUrl, {
      method: "PUT",
      headers: {
        "Content-Type": local.file.type || "application/octet-stream",
        "Content-Range": `bytes ${offset}-${end - 1}/${local.file.size}`,
      },
      body: local.file.slice(offset, end),
    });
    if (upload.status === 308) {
      const received = upload.headers.get("Range")?.match(/bytes=0-(\d+)/);
      const nextOffset = received ? Number(received[1]) + 1 : end;
      if (nextOffset <= offset) throw new Error("Upload Google Drive senza avanzamento.");
      offset = nextOffset;
      continue;
    }
    if (!upload.ok) {
      const detail = await upload.text();
      throw new Error(`Upload Google Drive (${upload.status}): ${detail.slice(0, 300)}`);
    }
    if (end !== local.file.size) throw new Error("Google Drive ha chiuso l’upload prima del termine.");
    offset = end;
  }
}

async function downloadFile(remote) {
  const token = await acquireToken();
  const response = await fetch(
    `${DRIVE_API}/files/${encodeURIComponent(remote.id)}?alt=media`,
    {
    headers: { Authorization: `Bearer ${token}` },
    },
  );
  if (!response.ok) throw new Error(`Download Google Drive non riuscito (${response.status}).`);
  return response.blob();
}

function downloadInBrowser(path, blob) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = path.split("/").pop();
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
}

async function chooseFolder() {
  if ("showDirectoryPicker" in window) {
    directoryHandle = await window.showDirectoryPicker({ mode: "readwrite" });
    await storeValue(DIRECTORY_KEY, directoryHandle);
    selectedFiles = [];
    elements.folderLabel.textContent = directoryHandle.name;
    setStatus("Cartella locale selezionata.");
  } else {
    elements.fileInput.click();
  }
}

async function syncSaves() {
  if (!account) throw new Error("Connetti prima Google Drive.");
  if (!directoryHandle && selectedFiles.length === 0) throw new Error("Scegli la cartella o i file locali.");

  elements.conflicts.replaceChildren();
  const localFiles = await getLocalFiles();
  const localByPath = new Map(localFiles.map((item) => [item.path.toLowerCase(), item]));
  const savesFolder = await getOrCreateFolder("appDataFolder", APP_FOLDER);
  const remoteFiles = await listRemoteFiles(savesFolder.id);
  const remoteByPath = new Map(remoteFiles.map((item) => [item.path.toLowerCase(), item]));
  const cachedHashes = readRemoteHashCache();
  const nextHashes = {};
  let uploaded = 0;
  let downloaded = 0;
  const conflictPairs = [];

  for (const local of localFiles) {
    const key = local.path.toLowerCase();
    const remote = remoteByPath.get(key);
    if (!remote) {
      await uploadFile(savesFolder.id, local);
      uploaded++;
    } else {
      const cached = cachedHashes[key];
      let remoteBlob;
      let remoteHash;
      if (remote.version && cached?.version === remote.version && typeof cached.hash === "string") {
        remoteHash = cached.hash;
      } else {
        remoteBlob = await downloadFile(remote);
        remoteHash = await sha256(remoteBlob);
      }
      nextHashes[key] = { version: remote.version, hash: remoteHash };
      if (await classifyFilePair(local.file, { hash: remoteHash }) === "conflict") {
        conflictPairs.push({ local, remote, remoteBlob });
      }
    }
  }

  for (const remote of remoteFiles) {
    const key = remote.path.toLowerCase();
    if (localByPath.has(key)) continue;
    const blob = await downloadFile(remote);
    nextHashes[key] = { version: remote.version, hash: await sha256(blob) };
    if (directoryHandle) {
      await writeLocalFile(remote.path, blob);
    } else {
      downloadInBrowser(remote.path, blob);
    }
    downloaded++;
  }

  localStorage.setItem(HASH_CACHE_KEY, JSON.stringify(nextHashes));
  for (const pair of conflictPairs) {
    renderConflict(savesFolder.id, pair);
  }
  const conflicts = conflictPairs.length;
  const suffix = conflicts ? ` ${conflicts} conflitti lasciati intatti.` : "";
  setStatus(`Completato: ${uploaded} caricati, ${downloaded} scaricati.${suffix}`, conflicts ? "warning" : "success");
}

function readRemoteHashCache() {
  try {
    const raw = localStorage.getItem(HASH_CACHE_KEY);
    const value = raw ? JSON.parse(raw) : {};
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("Formato non riconosciuto.");
    }
    return value;
  } catch (error) {
    throw new Error(`Cache dei salvataggi non leggibile: ${error.message}`);
  }
}

function renderConflict(savesFolderId, { local, remote, remoteBlob }) {
  const row = document.createElement("li");
  const message = document.createElement("p");
  message.textContent = `${local.path}: contenuti diversi. Scegli quale versione mantenere.`;
  row.append(message);

  const useLocal = document.createElement("button");
  useLocal.type = "button";
  useLocal.className = "button button-light conflict-action";
  useLocal.textContent = "Sostituisci la copia Google Drive";
  useLocal.addEventListener("click", async () => {
    if (!window.confirm(`Sostituire su Google Drive il file "${local.path}" con la versione locale?`)) return;
    useLocal.disabled = true;
    try {
      await uploadFile(savesFolderId, local, remote);
      message.textContent = `${local.path}: versione locale salvata su Google Drive.`;
      keepRemote.disabled = true;
    } catch (error) {
      setStatus(error.message, "error");
      useLocal.disabled = false;
    }
  });

  const keepRemote = document.createElement("button");
  keepRemote.type = "button";
  keepRemote.className = "button button-light conflict-action";
  keepRemote.textContent = "Conserva entrambe le versioni";
  keepRemote.addEventListener("click", async () => {
    keepRemote.disabled = true;
    try {
      const conflictPath = formatConflictName(local.path, elements.deviceName.value);
      const cloudCopy = remoteBlob ?? await downloadFile(remote);
      if (directoryHandle) {
        await writeLocalFile(conflictPath, cloudCopy);
      } else {
        downloadInBrowser(conflictPath, cloudCopy);
      }
      message.textContent = `Versione Google Drive scaricata come "${conflictPath}"; la versione locale è rimasta intatta.`;
      useLocal.disabled = true;
    } catch (error) {
      setStatus(error.message, "error");
      keepRemote.disabled = false;
    }
  });

  row.append(useLocal, keepRemote);
  elements.conflicts.append(row);
}

function updateConnectionUi() {
  const connected = Boolean(account);
  elements.connection.textContent = connected ? "Google Drive" : "Non connesso";
  elements.signIn.textContent = connected ? "Google Drive collegato ✓" :
    elements.clientId.value.trim() ? "Collega Google Drive ↗" : "Configura Google Drive →";
  elements.signIn.disabled = busy;
  elements.sync.disabled = !connected || busy;
  elements.signOut.disabled = !connected || busy;
}

for (const button of document.querySelectorAll("[data-view]")) {
  button.addEventListener("click", () => showView(button.dataset.view));
}

elements.clientId.value = localStorage.getItem("client-id") ?? "";
elements.clientId.addEventListener("input", () => {
  localStorage.setItem("client-id", elements.clientId.value.trim());
  accessToken = undefined;
  accessTokenExpiresAt = 0;
  account = undefined;
  updateConnectionUi();
  setStatus(elements.clientId.value.trim()
    ? "Client ID salvato. Ora puoi collegare Google Drive."
    : "Aggiungi il Client ID Google per collegare il cloud.");
});
elements.deviceName.value = localStorage.getItem("device-name") ??
  (navigator.userAgent.includes("Windows") ? "Windows" : "Android");
elements.deviceName.addEventListener("input", () => {
  localStorage.setItem("device-name", elements.deviceName.value);
  elements.deviceVisualName.textContent = elements.deviceName.value.trim() || "Questo dispositivo";
});

elements.chooseFolder.addEventListener("click", async () => {
  try {
    await chooseFolder();
  } catch (error) {
    if (error.name !== "AbortError") setStatus(error.message, "error");
  }
});

elements.fileInput.addEventListener("change", (event) => {
  selectedFiles = [...event.target.files].map((file) => ({
    file,
    path: file.webkitRelativePath || file.name,
  }));
  elements.folderLabel.textContent = `${selectedFiles.length} file selezionati`;
  setStatus("File locali selezionati. Premi Sincronizza ora.");
});

elements.signIn.addEventListener("click", async () => {
  if (!elements.clientId.value.trim()) {
    showView("settings");
    setStatus("Inserisci l’OAuth Client ID Google per continuare.");
    elements.clientId.focus();
    return;
  }
  setBusy(true);
  try {
    await acquireToken();
    updateConnectionUi();
    setStatus("Google Drive connesso.");
  } catch (error) {
    setStatus(error.message, "error");
  } finally {
    setBusy(false);
    updateConnectionUi();
  }
});

elements.sync.addEventListener("click", async () => {
  setBusy(true);
  setStatus("Sincronizzazione in corso…");
  try {
    await syncSaves();
  } catch (error) {
    setStatus(error.message, "error");
  } finally {
    setBusy(false);
    updateConnectionUi();
  }
});

elements.signOut.addEventListener("click", async () => {
  setBusy(true);
  try {
    accessToken = undefined;
    accessTokenExpiresAt = 0;
    account = undefined;
    setStatus("Accesso Google disconnesso da questa sessione.");
  } catch (error) {
    setStatus(error.message, "error");
  } finally {
    setBusy(false);
    updateConnectionUi();
  }
});

async function initialize() {
  try {
    directoryHandle = await readValue(DIRECTORY_KEY);
    if (directoryHandle) elements.folderLabel.textContent = directoryHandle.name;
  } catch (error) {
    setStatus(`Impossibile leggere le impostazioni locali: ${error.message}`, "error");
  }
  elements.deviceVisualName.textContent = elements.deviceName.value.trim() || "Questo dispositivo";
  if (!elements.clientId.value.trim()) {
    setStatus("Per iniziare, aggiungi il Client ID Google nelle impostazioni.");
  } else if (!directoryHandle) {
    setStatus("Collega Google Drive e scegli la cartella dei salvataggi.");
  } else {
    setStatus("Collega Google Drive per sincronizzare i salvataggi.");
  }
  if ("serviceWorker" in navigator && import.meta.env.PROD) {
    navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`)
      .catch((error) => console.error("Service worker:", error));
  }
  updateConnectionUi();
}

initialize();
