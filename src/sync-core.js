export function normalizeRelativePath(path) {
  const parts = path.replaceAll("\\", "/").split("/").filter(Boolean);
  if (parts.some((part) => part === "." || part === ".." || part.includes(":"))) {
    throw new Error("Percorso file non valido.");
  }
  return parts.join("/");
}

export function syncCacheKey(dataset, path) {
  return `${dataset}:${normalizeRelativePath(path).toLowerCase()}`;
}

export async function sha256(file) {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function classifyFilePair(localFile, remoteFile) {
  if (!localFile) return "download";
  if (!remoteFile) return "upload";
  return (await sha256(localFile)) === remoteFile.hash ? "same" : "conflict";
}

export function formatConflictName(path, deviceName) {
  const normalized = normalizeRelativePath(path);
  const parts = normalized.split("/");
  const filename = parts.pop();
  const dot = filename.lastIndexOf(".");
  const stem = dot > 0 ? filename.slice(0, dot) : filename;
  const extension = dot > 0 ? filename.slice(dot) : "";
  const safeDevice = deviceName.replace(/[\\/:*?"<>|]/g, "-").trim() || "dispositivo";
  parts.push(`${stem} (conflitto ${safeDevice})${extension}`);
  return parts.join("/");
}
