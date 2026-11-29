/** Deterministic archives for Polygon Amoy project sealing. */

export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_ARCHIVE_BYTES = 500 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 20 * 1024 * 1024;

export const FILE_SOURCES: Record<string, [bucket: string, pathKey: string, nameKey: string]> = {
  task_files: ["task-attachments", "file_path", "file_name"],
  comment_files: ["task-comment-attachments", "storage_path", "file_name"],
  subtask_files: ["task-attachments", "file_path", "file_name"],
  library_files: ["project-library", "object_path", "file_name"],
  receipts: ["budget-receipts", "file_path", "file_name"],
  request_files: ["budget-receipts", "file_path", "file_name"],
  task_updates: ["task-comment-attachments", "attachment_path", "attachment_name"],
  subtask_updates: ["task-attachments", "attachment_path", "attachment_name"],
};

export interface ArchiveStorage {
  download(bucket: string, path: string, limit: number): Promise<Uint8Array>;
  putImmutable(bucket: string, path: string, data: Uint8Array): Promise<void>;
}

export interface FileReference {
  section: string;
  record_id: string;
  bucket: string;
  source_path: string;
  name: string;
  mime_type: string;
  expected_sha256: string | null;
  expected_size: number | null;
}

export interface ManifestFileEntry {
  section: string;
  record_id: string;
  name: string;
  mime_type: string;
  sha256: string;
  size: number;
  path: string;
  publication_copy_of?: string;
  publication_copy_note?: string;
}

function encodeCanonical(item: unknown): string {
  if (item === null || typeof item === "boolean" || typeof item === "string") {
    return JSON.stringify(item);
  }
  if (typeof item === "number") {
    if (!Number.isFinite(item)) {
      throw new Error("Invalid numeric value in project archive.");
    }
    return JSON.stringify(item);
  }
  if (Array.isArray(item)) {
    return `[${item.map((child) => encodeCanonical(child)).join(",")}]`;
  }
  if (typeof item === "object") {
    const obj = item as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return `{${keys
      .filter((key) => obj[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${encodeCanonical(obj[key])}`)
      .join(",")}}`;
  }
  throw new Error("Unsupported value in project archive.");
}

export function canonicalBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(encodeCanonical(value));
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const hashBuffer = await crypto.subtle.digest("SHA-256", data as BufferSource);
  return Array.from(new Uint8Array(hashBuffer), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

export function objectPath(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value ||
    value.includes("\\") ||
    value.includes("://") ||
    value.startsWith("/")
  ) {
    throw new Error("A project file has an invalid storage path.");
  }
  const rawParts = value.split("/");
  if (rawParts.some((part) => part === ".." || part === ".")) {
    throw new Error("A project file has an invalid storage path.");
  }
  const normalized = rawParts.filter((part) => part.length > 0).join("/");
  if (!normalized) {
    throw new Error("A project file has an invalid storage path.");
  }
  return normalized;
}

export function fileReferences(dossier: Record<string, unknown>): FileReference[] {
  const result: FileReference[] = [];
  for (const [section, [bucket, pathKey, nameKey]] of Object.entries(FILE_SOURCES)) {
    const rows = Array.isArray(dossier[section])
      ? (dossier[section] as Array<Record<string, unknown>>)
      : [];
    for (const row of rows) {
      const rawPath = row?.[pathKey];
      if (!rawPath) continue;
      result.push({
        section,
        record_id: String(row.id ?? ""),
        bucket,
        source_path: objectPath(rawPath),
        name: String(row[nameKey] || "Evidence"),
        mime_type: String(row.mime_type || "application/octet-stream"),
        expected_sha256: typeof row.sha256 === "string" ? row.sha256 : null,
        expected_size: typeof row.file_size === "number" ? row.file_size : null,
      });
    }
  }
  return result.sort(
    (a, b) =>
      a.section.localeCompare(b.section) ||
      a.record_id.localeCompare(b.record_id) ||
      a.source_path.localeCompare(b.source_path),
  );
}

export async function prepareArchive(
  snapshot: Record<string, unknown>,
  storage: ArchiveStorage,
): Promise<{
  state: "review_ready";
  manifest: string;
  manifest_hash: string;
  error: null;
}> {
  const files: ManifestFileEntry[] = [];
  let total = 0;

  let previousFiles: ManifestFileEntry[] = [];
  if (typeof snapshot.previous_manifest === "string" && snapshot.previous_manifest) {
    try {
      const parsed = JSON.parse(snapshot.previous_manifest) as {
        files?: ManifestFileEntry[];
      };
      if (Array.isArray(parsed.files)) {
        previousFiles = parsed.files;
      }
    } catch {
      previousFiles = [];
    }
  }

  const snapshotId = String(snapshot.id);
  const previousId =
    typeof snapshot.previous_id === "string" ? snapshot.previous_id : null;
  const dossier = (snapshot.dossier ?? {}) as Record<string, unknown>;

  for (const reference of fileReferences(dossier)) {
    const data = await storage.download(
      reference.bucket,
      reference.source_path,
      MAX_FILE_BYTES,
    );
    total += data.byteLength;
    if (total > MAX_ARCHIVE_BYTES) {
      throw new Error(
        "Project files exceed the 500 MB archive limit. Contact the system maintainer.",
      );
    }
    const sha = await sha256Hex(data);
    if (reference.expected_sha256 && sha !== reference.expected_sha256) {
      throw new Error(
        "A project file no longer matches its recorded fingerprint. Check the original file.",
      );
    }
    if (
      reference.expected_size !== null &&
      data.byteLength !== reference.expected_size
    ) {
      throw new Error(
        "A project file is incomplete. Check the original file before publishing.",
      );
    }

    await storage.putImmutable(
      "project-seal-private",
      `${snapshotId}/files/${sha}`,
      data,
    );

    const file: ManifestFileEntry = {
      section: reference.section,
      record_id: reference.record_id,
      name: reference.name,
      mime_type: reference.mime_type,
      sha256: sha,
      size: data.byteLength,
      path: `files/${sha}`,
    };

    const prior = previousFiles.find((f) => f.publication_copy_of === sha);
    if (prior && previousId) {
      const reviewed = await storage.download(
        "project-seal-private",
        `${previousId}/${objectPath(prior.path)}`,
        MAX_FILE_BYTES,
      );
      if ((await sha256Hex(reviewed)) !== prior.sha256) {
        throw new Error("A previous publication copy failed verification.");
      }
      await storage.putImmutable(
        "project-seal-private",
        `${snapshotId}/${objectPath(prior.path)}`,
        reviewed,
      );
      file.sha256 = prior.sha256;
      file.size = prior.size;
      file.path = prior.path;
      file.name = prior.name;
      file.mime_type = prior.mime_type;
      file.publication_copy_of = prior.publication_copy_of;
      file.publication_copy_note = prior.publication_copy_note;
    }

    files.push(file);
  }

  const manifest = {
    schema_version: 1,
    format: "eflow-project-archive/1",
    snapshot_id: snapshotId,
    project_id: String(snapshot.project_id),
    version: snapshot.version,
    prepared_at: snapshot.created_at,
    source_hash: snapshot.source_hash,
    previous_certificate: previousId,
    correction_note: snapshot.correction_note ?? null,
    records: dossier,
    files,
  };

  const encoded = canonicalBytes(manifest);
  if (encoded.byteLength > MAX_MANIFEST_BYTES) {
    throw new Error(
      "Project records exceed the 20 MB manifest limit. Contact the system maintainer.",
    );
  }
  const manifestHash = await sha256Hex(encoded);
  await storage.putImmutable(
    "project-seal-private",
    `${snapshotId}/manifest.json`,
    encoded,
  );

  return {
    state: "review_ready",
    manifest: new TextDecoder("utf-8").decode(encoded),
    manifest_hash: manifestHash,
    error: null,
  };
}
