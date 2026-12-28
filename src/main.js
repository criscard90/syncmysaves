import { PublicClientApplication } from "@azure/msal-browser";
import { classifyFilePair, formatConflictName, normalizeRelativePath, sha256 } from "./sync-core.js";

const APP_FOLDER = "saves";
const GRAPH = "https://graph.microsoft.com/v1.0";
const SCOPES = ["Files.ReadWrite.AppFolder"];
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
};

let msalApp;
let directoryHandle;
let selectedFiles = [];
let account;
let busy = false;

function setStatus(message, kind = "") {
  elements.status.textContent = message;
  elements.status.dataset.kind = kind;
}

function setBusy(value) {
  busy = value;
  elements.signIn.disabled = value || !elements.clientId.value.trim();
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

function getMsal() {
  const clientId = elements.clientId.value.trim();
  if (!clientId) throw new Error("Inserisci l’ID applicazione Microsoft.");
  if (!msalApp) {
    const redirectUri = new URL(window.location.href);
    redirectUri.search = "";
    redirectUri.hash = "";
    msalApp = new PublicClientApplication({
      auth: {
        clientId,
        authority: "https://login.microsoftonline.com/consumers",
        redirectUri: redirectUri.toString(),
      },
      cache: { cacheLocation: "sessionStorage" },
    });
  }
  return msalApp;
}

async function acquireToken() {
  const app = getMsal();
  await app.initialize();
  const accounts = app.getAllAccounts();
  account ??= accounts[0];
  if (!account) {
    const result = await app.loginPopup({ scopes: SCOPES });
    account = result.account;
  }
  try {
    const result = await app.acquireTokenSilent({ account, scopes: SCOPES });
    account = result.account;
    return result.accessToken;
  } catch (error) {
    if (error.name !== "InteractionRequiredAuthError") throw error;
    const result = await app.acquireTokenPopup({ account, scopes: SCOPES });
    account = result.account;
    return result.accessToken;
  }
}

async function graphRequest(path, options = {}) {
  const token = await acquireToken();
  const url = new URL(path.startsWith("https://") ? path : `${GRAPH}${path}`);
  if (url.origin !== new URL(GRAPH).origin) {
    throw new Error("OneDrive ha restituito un endpoint non valido.");
  }
  const response = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.body instanceof Blob ? { "Content-Type": "application/octet-stream" } : {}),
      ...options.headers,
    },
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`OneDrive (${response.status}): ${detail.slice(0, 300)}`);
  }
  return response.status === 204 ? null : response.json().catch(() => null);
}

async function getAppFolder() {
  return graphRequest("/me/drive/special/approot");
}

async function listChildren(folderId) {
  const items = [];
  let url = `${GRAPH}/me/drive/items/${encodeURIComponent(folderId)}/children?$top=200`;
  while (url) {
    const page = await graphRequest(url);
    items.push(...(page.value ?? []));
    url = page["@odata.nextLink"] ?? null;
  }
  return items;
}

async function getOrCreateFolder(parentId, name) {
  const children = await listChildren(parentId);
  const existing = children.find((item) => item.name === name && item.folder);
  if (existing) return existing;
  return graphRequest(`/me/drive/items/${encodeURIComponent(parentId)}/children`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name,
      folder: {},
      "@microsoft.graph.conflictBehavior": "fail",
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
    if (item.folder) {
      output.push(...await listRemoteFiles(item.id, path));
    } else if (item.file) {
      output.push({ id: item.id, path, size: item.size, eTag: item.eTag });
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
  const parts = local.path.split("/");
  const fileName = parts.pop();
  const parentId = await ensureRemoteFolder(rootId, parts.join("/"));
  const url = `${GRAPH}/me/drive/items/${encodeURIComponent(parentId)}:/${encodeURIComponent(fileName)}:/content`;
  await graphRequest(url, {
    method: "PUT",
    body: local.file,
    headers: existingRemote ? { "If-Match": existingRemote.eTag } : {},
  });
}

async function downloadFile(remote) {
  const token = await acquireToken();
  const response = await fetch(`${GRAPH}/me/drive/items/${encodeURIComponent(remote.id)}/content`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw new Error(`Download OneDrive non riuscito (${response.status}).`);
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
  if (!account) throw new Error("Connetti prima OneDrive.");
  if (!directoryHandle && selectedFiles.length === 0) throw new Error("Scegli la cartella o i file locali.");

  elements.conflicts.replaceChildren();
  const localFiles = await getLocalFiles();
  const localByPath = new Map(localFiles.map((item) => [item.path.toLowerCase(), item]));
  const appRoot = await getAppFolder();
  const savesFolder = await getOrCreateFolder(appRoot.id, APP_FOLDER);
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
      if (remote.eTag && cached?.eTag === remote.eTag && typeof cached.hash === "string") {
        remoteHash = cached.hash;
      } else {
        remoteBlob = await downloadFile(remote);
        remoteHash = await sha256(remoteBlob);
      }
      nextHashes[key] = { eTag: remote.eTag, hash: remoteHash };
      if (await classifyFilePair(local.file, { hash: remoteHash }) === "conflict") {
        conflictPairs.push({ local, remote, remoteBlob });
      }
    }
  }

  for (const remote of remoteFiles) {
    const key = remote.path.toLowerCase();
    if (localByPath.has(key)) continue;
    const blob = await downloadFile(remote);
    nextHashes[key] = { eTag: remote.eTag, hash: await sha256(blob) };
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
  useLocal.className = "secondary conflict-action";
  useLocal.textContent = "Sostituisci la copia OneDrive";
  useLocal.addEventListener("click", async () => {
    if (!window.confirm(`Sostituire su OneDrive il file "${local.path}" con la versione locale?`)) return;
    useLocal.disabled = true;
    try {
      await uploadFile(savesFolderId, local, remote);
      message.textContent = `${local.path}: versione locale salvata su OneDrive.`;
      keepRemote.disabled = true;
    } catch (error) {
      setStatus(error.message, "error");
      useLocal.disabled = false;
    }
  });

  const keepRemote = document.createElement("button");
  keepRemote.type = "button";
  keepRemote.className = "secondary conflict-action";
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
      message.textContent = `Versione OneDrive scaricata come "${conflictPath}"; la versione locale è rimasta intatta.`;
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
  elements.connection.textContent = connected ? account.username : "Non connesso";
  elements.signIn.hidden = connected;
  elements.sync.disabled = !connected || busy;
  elements.signOut.disabled = !connected || busy;
  elements.signIn.disabled = busy || !elements.clientId.value.trim();
}

elements.clientId.value = localStorage.getItem("client-id") ?? "";
elements.clientId.addEventListener("input", () => {
  localStorage.setItem("client-id", elements.clientId.value.trim());
  msalApp = undefined;
  account = undefined;
  updateConnectionUi();
});
elements.deviceName.value = localStorage.getItem("device-name") ??
  (navigator.userAgent.includes("Windows") ? "Windows" : "Android");
elements.deviceName.addEventListener("input", () => localStorage.setItem("device-name", elements.deviceName.value));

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
  setBusy(true);
  try {
    await acquireToken();
    updateConnectionUi();
    setStatus("OneDrive connesso.");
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
    await getMsal().logoutPopup({ account });
    account = undefined;
    setStatus("Disconnesso da OneDrive.");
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
  if ("serviceWorker" in navigator && import.meta.env.PROD) {
    navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`)
      .catch((error) => console.error("Service worker:", error));
  }
  if (elements.clientId.value.trim()) {
    try {
      const app = getMsal();
      await app.initialize();
      account = app.getAllAccounts()[0];
    } catch (error) {
      setStatus(`Accesso Microsoft non inizializzato: ${error.message}`, "error");
    }
  }
  updateConnectionUi();
}

initialize();
