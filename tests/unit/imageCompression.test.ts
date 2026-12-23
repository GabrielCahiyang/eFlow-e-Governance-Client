// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  compressImageFile,
  compressImageWithInfo,
  formatCompressionSummary,
} from "../../src/app/shared/imageCompression";

function makeFile(name: string, type: string, sizeBytes: number): File {
  const bytes = new Uint8Array(sizeBytes);
  return new File([bytes], name, { type, lastModified: 1700000000000 });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("imageCompression", () => {
  it("passes non-image documents and animated GIFs through untouched", async () => {
    const pdf = makeFile("official-receipt.pdf", "application/pdf", 2 * 1024 * 1024);
    const gif = makeFile("demo.gif", "image/gif", 1.5 * 1024 * 1024);

    const pdfResult = await compressImageWithInfo(pdf, "receipt");
    const gifResult = await compressImageWithInfo(gif, "evidence");

    expect(pdfResult.file).toBe(pdf);
    expect(pdfResult.compressed).toBe(false);
    expect(gifResult.file).toBe(gif);
    expect(gifResult.compressed).toBe(false);
  });

  it("skips images already below the preset skip threshold", async () => {
    const smallReceipt = makeFile("small.jpg", "image/jpeg", 180 * 1024);
    const result = await compressImageWithInfo(smallReceipt, "receipt");

    expect(result.file).toBe(smallReceipt);
    expect(result.compressed).toBe(false);
    expect(formatCompressionSummary(result)).toBe("");
  });

  it("downscales large receipt photos to 1600px JPEG, renames .png to .jpg, and never double-compresses", async () => {
    const closeSpy = vi.fn();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn().mockResolvedValue({ width: 4000, height: 3000, close: closeSpy }),
    );

    const fillRect = vi.fn();
    const drawImage = vi.fn();
    const toBlob = vi.fn((cb: BlobCallback, mime?: string, quality?: number) => {
      // First pass at 0.82 is 420 KB (> 350 KB target), second pass at 0.76 is 240 KB.
      const size = (quality ?? 0.82) > 0.78 ? 420 * 1024 : 240 * 1024;
      cb(new Blob([new Uint8Array(size)], { type: mime || "image/jpeg" }));
    });
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: vi.fn().mockReturnValue({ fillStyle: "", fillRect, drawImage }),
      toBlob,
    } as unknown as HTMLCanvasElement;

    const realCreate = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation((tag: string) =>
      tag === "canvas" ? fakeCanvas : realCreate(tag),
    );

    const rawReceipt = makeFile("IMG_0421.png", "image/png", 4 * 1024 * 1024);
    const first = await compressImageWithInfo(rawReceipt, "receipt");

    expect(first.compressed).toBe(true);
    expect(fakeCanvas.width).toBe(1600);
    expect(fakeCanvas.height).toBe(1200);
    expect(fillRect).toHaveBeenCalledWith(0, 0, 1600, 1200);
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(first.file.type).toBe("image/jpeg");
    expect(first.file.name).toBe("IMG_0421.jpg");
    expect(first.file.size).toBe(240 * 1024);
    expect(formatCompressionSummary(first)).toContain("4.0 MB");
    expect(formatCompressionSummary(first)).toContain("240 KB");

    // Retrying with the already-compressed File must be a deterministic no-op.
    const retry = await compressImageWithInfo(first.file, "receipt");
    expect(retry.file).toBe(first.file);
    expect(retry.compressed).toBe(false);
    expect(drawImage).toHaveBeenCalledTimes(1);
  });

  it("caps avatars at 512px and keeps the original if savings are under 10%", async () => {
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn().mockResolvedValue({ width: 1024, height: 1024, close: vi.fn() }),
    );
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: vi.fn().mockReturnValue({ fillStyle: "", fillRect: vi.fn(), drawImage: vi.fn() }),
      toBlob: vi.fn((cb: BlobCallback) => cb(new Blob([new Uint8Array(195 * 1024)], { type: "image/jpeg" }))),
    } as unknown as HTMLCanvasElement;
    const realCreate = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation((tag: string) =>
      tag === "canvas" ? fakeCanvas : realCreate(tag),
    );

    const alreadyOptimized = makeFile("avatar.jpg", "image/jpeg", 200 * 1024);
    const result = await compressImageFile(alreadyOptimized, "avatar");
    expect(fakeCanvas.width).toBe(512);
    expect(fakeCanvas.height).toBe(512);
    // 195 KB is > 90% of 200 KB, so original is preserved.
    expect(result).toBe(alreadyOptimized);
  });

  it("falls back safely to the original file when canvas encoding throws or is unavailable", async () => {
    vi.stubGlobal("createImageBitmap", vi.fn().mockRejectedValue(new Error("decode error")));
    const raw = makeFile("photo.jpg", "image/jpeg", 3 * 1024 * 1024);
    const out = await compressImageFile(raw, "evidence");
    expect(out).toBe(raw);
  });
});
