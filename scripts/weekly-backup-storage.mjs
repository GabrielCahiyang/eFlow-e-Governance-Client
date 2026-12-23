#!/usr/bin/env node
/**
 * Incrementally exports new or changed Supabase Storage files for eFlow's weekly backup.
 * Zero external npm dependencies (uses Node 22 built-in fetch, crypto, fs, path).
 *
 * Environment variables:
 *   SUPABASE_URL               - Project URL (defaults to LEDIPO project URL)
 *   SUPABASE_SERVICE_ROLE_KEY  - Service role key (required; never logged)
 *   BACKUP_STORAGE_MANIFEST_IN - Optional path to previous storage-manifest.json
 *   BACKUP_STORAGE_OUT_DIR     - Output directory for downloaded delta files + manifest
 *   BACKUP_STORAGE_DRY_RUN     - Set "1" to list and compute delta without downloading
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const BACKUP_BUCKETS = [
  "budget-receipts",
  "office-petty-receipts",
  "task-attachments",
  "m7-work-evidence",
  "project-library",
  "conversation-images",
  "profile-avatars",
  "task-comment-attachments",
];

const PAGE_LIMIT = 100;

export function formatManilaTimestamp(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Manila",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  }).formatToParts(date);
  const pick = (type) => parts.find((p) => p.type === type)?.value || "";
  return `${pick("month")}/${pick("day")}/${pick("year")} ${pick("hour")}:${pick("minute")}${pick("dayPeriod").toUpperCase()}`;
}

export function sanitizeStorageObjectPath(objectPath) {
  const normalized = String(objectPath || "")
    .replaceAll("\\", "/")
    .replace(/^\/+/, "");
  if (
    !normalized ||
    normalized.includes("\0") ||
    normalized.split("/").some((segment) => !segment || segment === "." || segment === "..")
  ) {
    throw new Error(`Unsafe storage object path: ${objectPath}`);
  }
  return normalized;
}

function encodeStoragePath(objectPath) {
  return sanitizeStorageObjectPath(objectPath)
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

async function listBucketPrefix(baseUrl, serviceKey, bucket, prefix = "") {
  const files = [];
  for (let offset = 0; ; offset += PAGE_LIMIT) {
    const response = await fetch(
      `${baseUrl}/storage/v1/object/list/${encodeURIComponent(bucket)}`,
      {
        method: "POST",
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          prefix,
          limit: PAGE_LIMIT,
          offset,
          sortBy: { column: "name", order: "asc" },
        }),
      },
    );
    if (response.status === 404) return files;
    if (!response.ok) {
      throw new Error(`Failed to list bucket "${bucket}" (${response.status}).`);
    }
    const entries = await response.json();
    if (!Array.isArray(entries) || entries.length === 0) break;

    for (const entry of entries) {
      if (!entry || typeof entry.name !== "string" || !entry.name) continue;
      const fullPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      // Supabase Storage represents virtual folders with id === null and metadata === null.
      if (entry.id === null && entry.metadata === null) {
        const nested = await listBucketPrefix(baseUrl, serviceKey, bucket, fullPath);
        files.push(...nested);
      } else {
        files.push({
          bucket,
          path: sanitizeStorageObjectPath(fullPath),
          id: entry.id || null,
          updatedAt: entry.updated_at || entry.created_at || null,
          etag: entry.metadata?.eTag || entry.metadata?.etag || null,
          size: Number(entry.metadata?.size || 0),
          mimeType: entry.metadata?.mimetype || "application/octet-stream",
        });
      }
    }
    if (entries.length < PAGE_LIMIT) break;
  }
  return files;
}

async function downloadObject(baseUrl, serviceKey, bucket, objectPath) {
  const response = await fetch(
    `${baseUrl}/storage/v1/object/${encodeURIComponent(bucket)}/${encodeStoragePath(objectPath)}`,
    {
      method: "GET",
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
      },
    },
  );
  if (!response.ok) {
    throw new Error(`Failed to download ${bucket}/${objectPath} (${response.status}).`);
  }
  return Buffer.from(await response.arrayBuffer());
}

export function objectChanged(prev, current) {
  if (!prev) return true;
  if (prev.etag && current.etag) return prev.etag !== current.etag;
  return prev.size !== current.size || prev.updatedAt !== current.updatedAt;
}

async function main() {
  const baseUrl = (
    process.env.SUPABASE_URL || "https://ixnfphgjyelhckjwjkdv.supabase.co"
  ).replace(/\/+$/, "");
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  const outDir = path.resolve(process.env.BACKUP_STORAGE_OUT_DIR || "./storage-backup");
  const prevManifestPath = (process.env.BACKUP_STORAGE_MANIFEST_IN || "").trim();
  const dryRun = process.env.BACKUP_STORAGE_DRY_RUN === "1";

  if (!serviceKey) {
    throw new Error("SUPABASE_SERVICE_ROLE_KEY is required for Storage backup.");
  }

  let previousObjects = {};
  if (prevManifestPath && fs.existsSync(prevManifestPath)) {
    const parsed = JSON.parse(fs.readFileSync(prevManifestPath, "utf8"));
    if (parsed && typeof parsed.objects === "object" && parsed.objects !== null) {
      previousObjects = parsed.objects;
    }
  }

  const filesOutDir = path.join(outDir, "files");
  fs.mkdirSync(filesOutDir, { recursive: true });

  const now = new Date();
  const nextObjects = {};
  const deltaEntries = [];
  let totalBytes = 0;
  let downloadedBytes = 0;

  for (const bucket of BACKUP_BUCKETS) {
    const items = await listBucketPrefix(baseUrl, serviceKey, bucket);
    for (const item of items) {
      const key = `${item.bucket}/${item.path}`;
      const prev = previousObjects[key];
      const changed = objectChanged(prev, item);

      let sha256 = prev?.sha256 || null;
      let actualSize = item.size;

      if (changed && !dryRun) {
        const buffer = await downloadObject(baseUrl, serviceKey, item.bucket, item.path);
        sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
        actualSize = buffer.byteLength;
        const target = path.join(filesOutDir, item.bucket, item.path);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, buffer);
        downloadedBytes += actualSize;
        deltaEntries.push({
          bucket: item.bucket,
          path: item.path,
          bytes: actualSize,
          sha256,
        });
      } else if (changed && dryRun) {
        deltaEntries.push({
          bucket: item.bucket,
          path: item.path,
          bytes: actualSize,
          sha256: null,
        });
      }

      totalBytes += actualSize;
      nextObjects[key] = {
        bucket: item.bucket,
        path: item.path,
        updatedAt: item.updatedAt,
        etag: item.etag,
        size: actualSize,
        mimeType: item.mimeType,
        sha256,
      };
    }
  }

  const removedKeys = Object.keys(previousObjects).filter((key) => !nextObjects[key]);
  const manifest = {
    version: 1,
    projectRef: new URL(baseUrl).hostname.split(".")[0],
    generatedAtUtc: now.toISOString(),
    generatedAtPht: formatManilaTimestamp(now),
    buckets: BACKUP_BUCKETS,
    totalObjects: Object.keys(nextObjects).length,
    totalBytes,
    deltaObjects: deltaEntries.length,
    downloadedBytes,
    removedCount: removedKeys.length,
    removedKeys,
    objects: nextObjects,
  };

  fs.writeFileSync(
    path.join(outDir, "storage-manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(outDir, "storage-summary.json"),
    JSON.stringify(
      {
        generatedAtUtc: manifest.generatedAtUtc,
        generatedAtPht: manifest.generatedAtPht,
        totalObjects: manifest.totalObjects,
        totalBytes: manifest.totalBytes,
        deltaObjects: manifest.deltaObjects,
        downloadedBytes: manifest.downloadedBytes,
        removedCount: manifest.removedCount,
        dryRun,
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );

  console.log(
    `Storage backup complete (${manifest.generatedAtPht} PHT): ${manifest.totalObjects} total objects (${manifest.deltaObjects} new/updated, ${downloadedBytes} bytes synced).`,
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
if (isMain) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
