import { describe, expect, it } from "vitest";
import {
  BACKUP_BUCKETS,
  formatManilaTimestamp,
  objectChanged,
  sanitizeStorageObjectPath,
} from "../../scripts/weekly-backup-storage.mjs";

describe("weekly-backup-storage helpers", () => {
  it("covers all operational receipt, evidence, library, chat, and avatar buckets", () => {
    expect(BACKUP_BUCKETS).toEqual(
      expect.arrayContaining([
        "budget-receipts",
        "office-petty-receipts",
        "task-attachments",
        "m7-work-evidence",
        "project-library",
        "conversation-images",
        "profile-avatars",
        "task-comment-attachments",
      ]),
    );
  });

  it("rejects path traversal and normalizes valid storage object paths", () => {
    expect(sanitizeStorageObjectPath("/org/req/receipt.jpg")).toBe("org/req/receipt.jpg");
    expect(() => sanitizeStorageObjectPath("../etc/passwd")).toThrow();
    expect(() => sanitizeStorageObjectPath("org/../../secret")).toThrow();
    expect(() => sanitizeStorageObjectPath("")).toThrow();
  });

  it("detects new or modified objects accurately for incremental sync", () => {
    expect(objectChanged(undefined, { etag: "a", size: 100, updatedAt: "2026-12-23" })).toBe(true);
    expect(
      objectChanged(
        { etag: "a", size: 100, updatedAt: "2026-12-23" },
        { etag: "a", size: 100, updatedAt: "2026-12-23" },
      ),
    ).toBe(false);
    expect(
      objectChanged(
        { etag: "a", size: 100, updatedAt: "2026-12-23" },
        { etag: "b", size: 100, updatedAt: "2026-12-23" },
      ),
    ).toBe(true);
  });

  it("formats Philippine time in standardized MM/DD/YYYY hh:mmAM/PM format", () => {
    const formatted = formatManilaTimestamp(new Date("2026-12-22T19:00:00Z"));
    expect(formatted).toBe("12/23/2026 03:00AM");
  });
});
