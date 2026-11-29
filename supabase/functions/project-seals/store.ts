/** Server-only Supabase transport for project sealing; user JWTs preserve database Head/Admin checks. */
import { MAX_FILE_BYTES, objectPath, sha256Hex, type ArchiveStorage } from "./archive.ts";

export class StoreHttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = "StoreHttpError";
  }
}

export class PublicationStore implements ArchiveStorage {
  private readonly baseUrl: string;
  private readonly serviceKey: string;
  private readonly ipfsApi: string;
  private readonly fetchImpl: typeof fetch;

  constructor(
    url: string,
    serviceKey: string,
    ipfsApi = "",
    fetchImpl: typeof fetch = fetch,
  ) {
    this.baseUrl = url.replace(/\/+$/, "");
    this.serviceKey = serviceKey.trim();
    this.ipfsApi = ipfsApi.trim().replace(/\/+$/, "");
    this.fetchImpl = fetchImpl;
    if (!this.baseUrl || !this.serviceKey) {
      throw new Error("Project publication needs the server Supabase connection.");
    }
  }

  private headers(token?: string): Record<string, string> {
    return {
      apikey: this.serviceKey,
      Authorization: `Bearer ${token || this.serviceKey}`,
    };
  }

  private encodeStoragePath(path: string): string {
    return objectPath(path)
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
  }

  async rpc<T = unknown>(
    name: string,
    payload: Record<string, unknown>,
    token?: string,
  ): Promise<T> {
    const response = await this.fetchImpl(`${this.baseUrl}/rest/v1/rpc/${name}`, {
      method: "POST",
      headers: {
        ...this.headers(token),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(60_000),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const message =
        data && typeof data === "object" && typeof (data as Record<string, unknown>).message === "string"
          ? String((data as Record<string, unknown>).message)
          : "Could not save project publication.";
      throw new StoreHttpError(
        response.status === 401 || response.status === 403 ? response.status : 409,
        message,
      );
    }
    return data as T;
  }

  async authUser(token: string): Promise<{ id: string }> {
    const response = await this.fetchImpl(`${this.baseUrl}/auth/v1/user`, {
      method: "GET",
      headers: this.headers(token),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new StoreHttpError(401, "Sign in again to review this project.");
    }
    const data = (await response.json()) as { id?: string };
    if (!data?.id) {
      throw new StoreHttpError(401, "Sign in again to review this project.");
    }
    return { id: String(data.id) };
  }

  async isActiveAdmin(userId: string): Promise<boolean> {
    const response = await this.fetchImpl(
      `${this.baseUrl}/rest/v1/profiles?select=id,role,is_active&id=eq.${encodeURIComponent(userId)}&limit=1`,
      {
        method: "GET",
        headers: this.headers(),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok) return false;
    const rows = (await response.json().catch(() => [])) as Array<{
      role?: string;
      is_active?: boolean;
    }>;
    const row = rows[0];
    return Boolean(
      row &&
        row.is_active === true &&
        (row.role === "admin" || row.role === "super_admin"),
    );
  }

  async download(bucket: string, path: string, limit: number): Promise<Uint8Array> {
    const url = `${this.baseUrl}/storage/v1/object/authenticated/${encodeURIComponent(bucket)}/${this.encodeStoragePath(path)}`;
    const response = await this.fetchImpl(url, {
      method: "GET",
      headers: this.headers(),
      signal: AbortSignal.timeout(90_000),
    });
    if (!response.ok) {
      throw new Error(
        "A project attachment could not be read. Restore the missing file before publishing.",
      );
    }
    if (!response.body) {
      return new Uint8Array(0);
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > limit) {
          await reader.cancel();
          throw new Error("A project attachment is too large to publish.");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }

  async putImmutable(bucket: string, path: string, data: Uint8Array): Promise<void> {
    const url = `${this.baseUrl}/storage/v1/object/${encodeURIComponent(bucket)}/${this.encodeStoragePath(path)}`;
    const response = await this.fetchImpl(url, {
      method: "POST",
      headers: {
        ...this.headers(),
        "Content-Type": "application/octet-stream",
        "x-upsert": "false",
      },
      body: data as BodyInit,
      signal: AbortSignal.timeout(90_000),
    });
    if (response.status === 200 || response.status === 201) {
      return;
    }
    const bodyText = (await response.text().catch(() => "")).toLowerCase();
    if (
      (response.status === 400 || response.status === 409) &&
      (bodyText.includes("already exist") || bodyText.includes("duplicate"))
    ) {
      const existing = await this.download(bucket, path, data.byteLength + 1);
      if ((await sha256Hex(existing)) === (await sha256Hex(data))) {
        return;
      }
    }
    throw new Error(
      "The immutable archive could not be saved. Retry the same publication.",
    );
  }

  async publishArchive(snapshot: Record<string, unknown>): Promise<{
    archive_uri: string;
    storage_kind: string;
  }> {
    if (!snapshot.approved_at) {
      throw new Error("The Head must review this record first.");
    }
    const manifestText = String(snapshot.manifest || "");
    const manifestBytes = new TextEncoder().encode(manifestText);
    const expectedHash = String(snapshot.manifest_hash || "");
    if ((await sha256Hex(manifestBytes)) !== expectedHash) {
      throw new Error("The reviewed archive fingerprint does not match.");
    }

    const directory = expectedHash;
    const parsed = JSON.parse(manifestText) as {
      files?: Array<{ path: string; sha256: string }>;
    };
    const ipfsForm = this.ipfsApi ? new FormData() : null;
    if (ipfsForm) {
      ipfsForm.append(
        "file",
        new Blob([manifestBytes as BlobPart], { type: "application/json" }),
        "archive/manifest.json",
      );
    }

    for (const file of parsed.files || []) {
      const data = await this.download(
        "project-seal-private",
        `${String(snapshot.id)}/${objectPath(file.path)}`,
        MAX_FILE_BYTES,
      );
      if ((await sha256Hex(data)) !== file.sha256) {
        throw new Error(
          "An archive file failed verification. Publication stopped.",
        );
      }
      await this.putImmutable(
        "project-seal-public",
        `${directory}/${objectPath(file.path)}`,
        data,
      );
      if (ipfsForm) {
        ipfsForm.append(
          "file",
          new Blob([data as BlobPart], { type: "application/octet-stream" }),
          `archive/${objectPath(file.path)}`,
        );
      }
    }

    await this.putImmutable(
      "project-seal-public",
      `${directory}/manifest.json`,
      manifestBytes,
    );

    if (ipfsForm) {
      const response = await this.fetchImpl(
        `${this.ipfsApi}/api/v0/add?recursive=true&wrap-with-directory=false&pin=true&cid-version=1`,
        {
          method: "POST",
          body: ipfsForm,
          signal: AbortSignal.timeout(180_000),
        },
      );
      if (!response.ok) {
        throw new Error(
          "The public archive could not be pinned. Retry the same publication.",
        );
      }
      const lines = (await response.text())
        .split(/\r?\n/)
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as { Hash?: string; Name?: string });
      const roots = lines
        .filter((row) => row.Name === "archive" && typeof row.Hash === "string")
        .map((row) => row.Hash as string);
      if (roots.length !== 1 || !/^[a-zA-Z0-9]+$/.test(roots[0])) {
        throw new Error(
          "The pinning service did not return a valid archive directory.",
        );
      }
      return {
        archive_uri: `ipfs://${roots[0]}/manifest.json`,
        storage_kind: "ipfs-pinned",
      };
    }

    return {
      archive_uri: `${this.baseUrl}/storage/v1/object/public/project-seal-public/${directory}/manifest.json`,
      storage_kind: "supabase-content-addressed",
    };
  }
}
