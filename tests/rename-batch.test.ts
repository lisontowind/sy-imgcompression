import { describe, expect, it, vi } from "vitest";
import { KernelError } from "../src/api";
import { Compressor, DEFAULT_COMPRESSION, DEFAULT_RENAME, JobManager } from "../src/core/jobs";
import { expectedAfter } from "../src/core/references";
import { requestPath } from "../src/core/paths";
import { AssetIdentity, AssetReference, CompressionResult, DocumentAssets, Journal, Kernel, UserError } from "../src/types";
import { png, webp, ref, report } from "./fixtures";

class BatchKernel implements Kernel {
  files = new Map<string, ArrayBuffer>();
  refs = new Map<string, AssetReference[]>();
  ocrTexts = new Map<string, string>();
  ocrConflictSources = new Set<string>();
  requests: { endpoint: string; body: any }[] = [];
  partialFailure = false;
  unsupported = false;
  incomplete = false;
  writeCount = 0;
  async fileExists(path: string): Promise<boolean> { return this.files.has(path); }
  async readFile(path: string): Promise<ArrayBuffer> {
    const bytes = this.files.get(path); if (!bytes) throw new Error("missing " + path); return bytes.slice(0);
  }
  async putFile(path: string, bytes: ArrayBuffer): Promise<void> { this.writeCount++; this.files.set(path, bytes.slice(0)); }
  ocrReference(path: string): AssetReference {
    return { ...ref("", path), type: "ocr", path: "assets/ocr-texts.json", oldPath: path };
  }
  async post<T>(endpoint: string, body: any): Promise<T> {
    this.requests.push({ endpoint, body: structuredClone(body) });
    if (endpoint.endsWith("readDir")) return [...this.files.keys()].filter(path => path.startsWith(body.path + "/")).map(path => ({ name: path.split("/").pop(), isDir: false })) as T;
    if (endpoint.endsWith("findAssetReferences")) {
      if (body.paths && this.unsupported) throw new KernelError(endpoint, undefined, "[path] is required");
      const paths: string[] = body.paths || [body.path];
      const items = paths.map(path => {
        const decoded = decodeURIComponent(path);
        const references = structuredClone(this.refs.get(decoded) || []);
        if (this.ocrTexts.has(decoded)) references.push(this.ocrReference(decoded));
        return { oldPath: path, newPath: "", ok: true, reason: "", updated: 0, references };
      });
      return { ...report(items.flatMap(item => item.references)), ...(body.paths ? { items } : {}), skippedNotebooks: this.incomplete ? ["encrypted"] : [] } as T;
    }
    if (endpoint.endsWith("relinkAsset")) {
      const mappings: { oldPath: string; newPath: string }[] = body.mappings || [body];
      const items = mappings.map(mapping => {
        const oldPath = decodeURIComponent(mapping.oldPath), newPath = decodeURIComponent(mapping.newPath);
        const refs = structuredClone(this.refs.get(oldPath) || []);
        const before = refs.map(reference => ({ ...reference, replacement: requestPath(newPath) }));
        const sourceOCR = this.ocrTexts.get(oldPath), targetOCR = this.ocrTexts.get(newPath);
        const conflict = sourceOCR !== undefined && (this.ocrConflictSources.has(oldPath) || (targetOCR !== undefined && targetOCR !== sourceOCR));
        const reason = conflict ? "ocr_target_conflict" : "";
        if (sourceOCR !== undefined) before.push({ ...this.ocrReference(oldPath), replacement: newPath, relinkable: !conflict, reason });
        if (conflict) return { ...mapping, ok: false, reason, updated: 0, references: before };
        if (!body.dryRun) {
          const count = this.partialFailure ? 1 : refs.length;
          this.refs.set(oldPath, refs.slice(count));
          this.refs.set(newPath, [...(this.refs.get(newPath) || []), ...expectedAfter(before.slice(0, count), oldPath, newPath)]);
          if (sourceOCR !== undefined) this.ocrTexts.set(newPath, sourceOCR);
          if (this.partialFailure) { this.partialFailure = false; throw new Error("connection lost after partial write"); }
        }
        return { oldPath: mapping.oldPath, newPath: mapping.newPath, ok: true, reason: "", updated: body.dryRun ? 0 : refs.length, references: before };
      });
      const response = { ...report(items.flatMap(item => item.references)), ...(body.mappings ? { items } : {}), dryRun: body.dryRun };
      if (body.mappings && items.every(item => !item.ok)) throw new KernelError(endpoint, response, "all asset mappings failed", false, -1);
      return response as T;
    }
    throw new Error(endpoint);
  }
}

function setup(count = 2, compressor?: Compressor) {
  const kernel = new BatchKernel();
  const assets: AssetIdentity[] = Array.from({ length: count }, (_, index) => {
    const name = `${index === 0 ? "原图 %" : "source"}-${index}-20261016000100-${String(index).padStart(7, "0")}.png`;
    const path = "assets/" + name, diskPath = "/data/" + path;
    const refs = [ref(`block-${index}`, requestPath(path)), ref(`shared-${index}`, requestPath(path))];
    kernel.files.set(diskPath, png()); kernel.refs.set(path, refs);
    return { path, diskPath, name, extension: ".png", size: 45, references: [], referencesLoaded: false, blockers: [], selected: true, order: index };
  });
  const document: DocumentAssets = { id: "doc", title: "Batch", notebooks: [], assets };
  let saved: Journal | undefined;
  const snapshots: Journal[] = [];
  const manager = new JobManager(kernel, { load: async () => saved, save: async journal => { saved = structuredClone(journal); snapshots.push(saved); } }, compressor);
  return { kernel, manager, document, snapshots, saved: () => saved };
}

describe("compression copies and mixed tasks", () => {
  const output = (): CompressionResult => ({ bytes: webp(), mime: "image/webp", extension: ".webp", width: 16, height: 12, originalWidth: 16, originalHeight: 12 });
  it("converts 118 PNG images and restores all references with four requests per batch", async () => {
    const compressor = { compress: vi.fn(async () => output()), cancel: vi.fn() };
    const { kernel, manager, document } = setup(118, compressor);
    const job = await manager.run(document, "compress", { ...DEFAULT_COMPRESSION, format: "webp" });
    expect(job.items.every(item => !item.operation && item.state === "completed" && item.newPath.endsWith(".webp"))).toBe(true);
    expect(compressor.compress).toHaveBeenCalledTimes(118);
    expect(kernel.requests.filter(request => /findAssetReferences|relinkAsset/.test(request.endpoint))).toHaveLength(4);
    for (const item of job.items) { expect(await kernel.readFile(item.oldDiskPath)).toEqual(png()); expect(kernel.refs.get(item.newPath)).toHaveLength(2); }
    const start = kernel.requests.length; await manager.restore(job);
    expect(kernel.requests.slice(start).filter(request => /findAssetReferences|relinkAsset/.test(request.endpoint))).toHaveLength(4);
    for (const item of job.items) expect(kernel.refs.get(item.oldPath)).toHaveLength(2);
  });
  it("reuses encoded bytes on old-kernel fallback", async () => {
    const compressor = { compress: vi.fn(async () => output()), cancel: vi.fn() };
    const { kernel, manager, document } = setup(2, compressor); kernel.unsupported = true;
    const job = await manager.run(document, "compress", { ...DEFAULT_COMPRESSION, format: "webp" });
    expect(job.items.every(item => item.state === "completed")).toBe(true); expect(compressor.compress).toHaveBeenCalledTimes(2);
    expect(kernel.requests.filter(request => request.body.mappings)).toHaveLength(0);
    await manager.restore(job); expect(job.state).toBe("restored");
  });
  it.each(["preflight", "apply", "single apply", "legacy"])("retries a WebP OCR target conflict during %s without re-encoding", async mode => {
    const compressor = { compress: vi.fn(async () => output()), cancel: vi.fn() };
    const { kernel, manager, document } = setup(mode === "single apply" ? 1 : 2, compressor);
    const [first] = document.assets;
    kernel.ocrTexts.set(first.path, "source OCR");
    kernel.unsupported = mode === "legacy";
    const post = kernel.post.bind(kernel);
    let abandoned = "";
    kernel.post = async (endpoint, body: any) => {
      if (endpoint.endsWith("relinkAsset") && !abandoned && body.dryRun === (mode === "preflight" || mode === "legacy")) {
        const mapping = (body.mappings || [body]).find((entry: { oldPath: string }) => entry.oldPath === requestPath(first.path));
        if (mapping) {
          abandoned = decodeURIComponent(mapping.newPath);
          kernel.ocrTexts.set(abandoned, "different WebP OCR");
        }
      }
      return post(endpoint, body);
    };
    const job = await manager.run(document, "compress", { ...DEFAULT_COMPRESSION, format: "webp" });
    expect(job.items.every(item => item.state === "completed" && item.newPath.endsWith(".webp"))).toBe(true);
    expect(compressor.compress).toHaveBeenCalledTimes(document.assets.length);
    expect(abandoned).toMatch(/\.webp$/);
    expect(kernel.ocrTexts.get(abandoned)).toBe("different WebP OCR");
    expect(kernel.ocrTexts.get(job.items[0].newPath)).toBe("source OCR");
    expect(kernel.refs.get(abandoned)).toBeUndefined();
    expect(kernel.writeCount).toBe(document.assets.length + 1);
    await manager.restore(job);
    expect(job.state).toBe("restored");
    expect(kernel.refs.get(first.path)).toHaveLength(2);
  });
  it("copies only WebP conversions whose sources and workspace references still match", async () => {
    const { kernel, manager, document } = setup(4, { compress: async () => output(), cancel: () => {} });
    const [, unreferenced, changed] = document.assets;
    kernel.refs.delete(unreferenced.path);
    const post = kernel.post.bind(kernel);
    kernel.post = async <T>(endpoint: string, body: unknown): Promise<T> => {
      const report = await post<T>(endpoint, body);
      if (endpoint.endsWith("findAssetReferences")) kernel.files.set(changed.diskPath, png(8, 8));
      return report;
    };
    const job = await manager.run(document, "compress", { ...DEFAULT_COMPRESSION, format: "webp" });
    expect(job.state).toBe("completed");
    expect(job.items.map(item => item.state)).toEqual(["completed", "skipped", "skipped", "completed"]);
    expect(job.items.slice(1, 3).map(item => item.error)).toEqual(["noReferences", "sourceChanged"]);
    expect(job.items.slice(1, 3).every(item => !kernel.files.has(item.newDiskPath))).toBe(true);
    expect(kernel.writeCount).toBe(2);
    expect(kernel.requests.filter(request => request.endpoint.endsWith("relinkAsset")).map(request => request.body.mappings.length)).toEqual([2, 2]);
  });
  it("mixes original-format overwrites with WebP copies and recovers both", async () => {
    const compressor = { compress: vi.fn(async (_bytes: ArrayBuffer, options: any) => options.format === "webp" ? output()
      : { ...output(), bytes: png(), mime: "image/png", extension: ".png" }), cancel: vi.fn() };
    const { kernel, manager, document } = setup(2, compressor);
    const source = new Uint8Array(200); source.set(new Uint8Array(png()));
    for (const asset of document.assets) { asset.size = 200; kernel.files.set(asset.diskPath, source.buffer.slice(0)); }
    const job = await manager.run(document, "compress", DEFAULT_COMPRESSION, new Map([[document.assets[1].path, { ...DEFAULT_COMPRESSION, format: "webp" }]]));
    expect(job.items.map(item => item.operation)).toEqual(["replace-file", undefined]);
    expect(kernel.requests.find(request => request.body.paths)?.body.paths).toEqual([requestPath(document.assets[1].path)]);
    await manager.restore(job); expect(job.items.every(item => item.state === "restored")).toBe(true);
    for (const item of job.items) expect(await kernel.readFile(item.oldDiskPath)).toEqual(source.buffer);
  });
  it("keeps WebP inputs in place unless a save-a-copy mode is explicitly selected", async () => {
    for (const mode of [undefined, "workspace"] as const) {
      const { kernel, manager, document } = setup(1, { compress: async () => output(), cancel: () => {} });
      const asset = document.assets[0], source = new Uint8Array(200); source.set(new Uint8Array(webp()));
      const old = asset.path; asset.path = "assets/original.webp"; asset.diskPath = "/data/" + asset.path; asset.extension = ".webp"; asset.size = 200;
      kernel.files.set(asset.diskPath, source.buffer); kernel.refs.set(asset.path, kernel.refs.get(old)!);
      const job = await manager.run(document, "compress", { ...DEFAULT_COMPRESSION, format: "webp" }, undefined, mode);
      expect(job.items[0].operation).toBe(mode ? undefined : "replace-file");
      expect(job.items[0].newPath === asset.path).toBe(!mode);
    }
  });
  it("skips no-savings conversions before any reference requests", async () => {
    const { kernel, manager, document } = setup(2, { compress: async () => ({ ...output(), bytes: new ArrayBuffer(200) }), cancel: () => {} });
    const job = await manager.run(document, "compress", { ...DEFAULT_COMPRESSION, format: "webp" });
    expect(job.items.every(item => item.error === "noSavings")).toBe(true); expect(kernel.requests).toHaveLength(0); expect(kernel.writeCount).toBe(0);
  });
  it("blocks copies on incomplete scans and recovers unknown partial conversion results", async () => {
    for (const incomplete of [true, false]) {
      const { kernel, manager, document } = setup(2, { compress: async () => output(), cancel: () => {} });
      kernel.incomplete = incomplete; kernel.partialFailure = !incomplete;
      await expect(manager.run(document, "compress", { ...DEFAULT_COMPRESSION, format: "webp" })).rejects.toThrow(incomplete ? "incompleteScan" : "connection lost");
      if (incomplete) expect(kernel.writeCount).toBe(0);
      else expect(manager.journal.jobs[0].items.every(item => item.state === "restored")).toBe(true);
    }
  });
  it("writes existing OCR images last in each bounded WebP batch without extra scans", async () => {
    const { kernel, manager, document } = setup(130, { compress: async () => output(), cancel: () => {} });
    for (const index of [0, 2, 128]) kernel.ocrTexts.set(document.assets[index].path, `OCR ${index}`);
    const putFile = vi.spyOn(kernel, "putFile");
    const job = await manager.run(document, "compress", { ...DEFAULT_COMPRESSION, format: "webp" });
    const items = job.items;
    expect(items.every(item => item.state === "completed")).toBe(true);
    expect(putFile.mock.calls.map(([path]) => path)).toEqual([
      items[1], ...items.slice(3, 128), items[0], items[2], items[129], items[128],
    ].map(item => item.newDiskPath));
    expect(kernel.requests.filter(request => request.body.mappings && request.body.dryRun).map(request => request.body.mappings.length)).toEqual([128, 2]);
    expect(kernel.requests.filter(request => /findAssetReferences|relinkAsset/.test(request.endpoint))).toHaveLength(8);
  });
});

describe("batch image renaming", () => {
  it("renames 118 images with four workspace requests and durable phase checkpoints", async () => {
    const { kernel, manager, document, snapshots } = setup(118);
    const job = await manager.run(document, "rename", { ...DEFAULT_RENAME, prefix: "照片" });
    expect(job.state).toBe("completed"); expect(job.items.every(item => item.state === "completed")).toBe(true);
    const workspace = kernel.requests.filter(request => /findAssetReferences|relinkAsset/.test(request.endpoint));
    expect(workspace).toHaveLength(4);
    expect(workspace.map(request => request.body.paths?.length || request.body.mappings?.length)).toEqual([118, 118, 118, 236]);
    expect(snapshots).toHaveLength(5);
    expect(kernel.requests.filter(request => request.endpoint.endsWith("readDir"))).toHaveLength(1);
    expect(snapshots[2].jobs[0].items.every(item => item.state === "applying" && item.sourceDigest && item.plannedAfter.length === 2)).toBe(true);
    for (const item of job.items) {
      expect(kernel.refs.get(item.oldPath)).toEqual([]); expect(kernel.refs.get(item.newPath)).toHaveLength(2);
      expect(await kernel.readFile(item.newDiskPath)).toEqual(await kernel.readFile(item.oldDiskPath));
    }
    const restoreStart = kernel.requests.length;
    await manager.restore(job);
    expect(kernel.requests.slice(restoreStart).filter(request => /findAssetReferences|relinkAsset/.test(request.endpoint))).toHaveLength(4);
    expect(job.state).toBe("restored");
    for (const item of job.items) expect(kernel.refs.get(item.oldPath)).toHaveLength(2);
  });
  it("falls back only when an old kernel rejects the read-only batch request", async () => {
    const { kernel, manager, document } = setup(); kernel.unsupported = true;
    const job = await manager.run(document, "rename", DEFAULT_RENAME);
    expect(job.items.every(item => item.state === "completed")).toBe(true);
    expect(kernel.requests.filter(request => request.body.mappings)).toHaveLength(0);
  });
  it.each(["partial batch", "whole batch", "old kernel"])("retries OCR target conflicts in a %s and restores the renamed references", async mode => {
    const { kernel, manager, document } = setup();
    const [first, second] = document.assets;
    first.renameStem = "我的图 %";
    const targets = ["assets/我的图 %-20261016000100-0000000.png", "assets/image-20261016000100-0000001.png"];
    kernel.ocrTexts.set(first.path, "first source");
    kernel.ocrTexts.set(targets[0], "first target");
    if (mode === "whole batch") {
      kernel.ocrTexts.set(second.path, "second source");
      kernel.ocrTexts.set(targets[1], "second target");
    }
    kernel.unsupported = mode === "old kernel";
    const job = await manager.run(document, "rename", DEFAULT_RENAME);
    const [renamedFirst, renamedSecond] = job.items;
    expect(job.items.map(item => item.state)).toEqual(["completed", "completed"]);
    expect(renamedFirst.newPath).not.toBe(targets[0]);
    expect(renamedFirst.newPath).toMatch(/^assets\/我的图 %-\d{14}-[a-z0-9]{7}\.png$/);
    expect(renamedSecond.newPath === targets[1]).toBe(mode !== "whole batch");
    expect(kernel.ocrTexts.get(targets[0])).toBe("first target");
    expect(kernel.ocrTexts.get(renamedFirst.newPath)).toBe("first source");
    expect(kernel.refs.get(targets[0])).toBeUndefined();
    expect(kernel.refs.get(renamedFirst.newPath)).toHaveLength(2);
    expect(kernel.writeCount).toBe(mode === "whole batch" ? 4 : 3);
    expect(kernel.requests.filter(request => request.endpoint.endsWith("relinkAsset") && !request.body.dryRun)).toHaveLength(mode === "whole batch" ? 1 : 2);
    await manager.restore(job);
    expect(job.state).toBe("restored");
    expect(kernel.refs.get(first.path)).toHaveLength(2);
    expect(kernel.ocrTexts.get(first.path)).toBe("first source");
  });
  it("bounds OCR retries and migrates the rest of the batch", async () => {
    const { kernel, manager, document } = setup();
    const [blocked] = document.assets;
    kernel.ocrTexts.set(blocked.path, "source");
    kernel.ocrConflictSources.add(blocked.path);
    const job = await manager.run(document, "rename", DEFAULT_RENAME);
    expect(job.items.map(item => item.state)).toEqual(["skipped", "completed"]);
    expect(job.items[0].error).toBe("ocrTargetConflict");
    expect(kernel.refs.get(blocked.path)).toHaveLength(2);
    expect(kernel.requests.filter(request => request.body.mappings && request.body.dryRun)).toHaveLength(4);
    const applied = kernel.requests.find(request => request.body.mappings && !request.body.dryRun);
    expect(applied?.body.mappings).toHaveLength(1);
  });
  it("blocks a batch when a non-OCR migration error accompanies an OCR conflict", async () => {
    const { kernel, manager, document } = setup();
    const [blocked] = document.assets;
    kernel.ocrTexts.set(blocked.path, "source");
    kernel.ocrConflictSources.add(blocked.path);
    const post = kernel.post.bind(kernel);
    kernel.post = async (endpoint, body: any) => {
      const response: any = await post(endpoint, body);
      if (body.mappings && body.dryRun) {
        const unsupported = { ...ref(), relinkable: false, reason: "invalid_query" };
        response.items[0].references.push(unsupported);
        response.references.push(unsupported);
      }
      return response;
    };
    await expect(manager.run(document, "rename", DEFAULT_RENAME)).rejects.toThrow("unsupportedReference");
    expect(kernel.requests.some(request => request.body.mappings && !request.body.dryRun)).toBe(false);
    expect(kernel.writeCount).toBe(2);
  });
  it("blocks all copies when the workspace scan is incomplete", async () => {
    const { kernel, manager, document } = setup(); kernel.incomplete = true;
    await expect(manager.run(document, "rename", DEFAULT_RENAME)).rejects.toThrow("incompleteScan");
    expect(kernel.writeCount).toBe(0);
  });
  it("rejects missing batch results instead of assuming that there are no references", async () => {
    const { kernel, manager, document } = setup(); const post = kernel.post.bind(kernel);
    kernel.post = async (endpoint, body) => {
      const response: any = await post(endpoint, body);
      if ((body as any).paths) response.items.pop();
      return response;
    };
    await expect(manager.run(document, "rename", DEFAULT_RENAME)).rejects.toThrow("unsupportedKernel");
    expect(kernel.writeCount).toBe(0);
  });
  it("blocks copies if references viewed earlier have changed", async () => {
    const { kernel, manager, document } = setup(); document.assets[1].referencesLoaded = true;
    await expect(manager.run(document, "rename", DEFAULT_RENAME)).rejects.toThrow("sourceChanged");
    expect(kernel.writeCount).toBe(0);
  });
  it("skips filename conflicts and includes only eligible images in the batch", async () => {
    const { kernel, manager, document } = setup();
    const target = "assets/image-20261016000100-0000000.png"; kernel.files.set("/data/" + target, png(2, 2));
    const job = await manager.run(document, "rename", DEFAULT_RENAME);
    expect(job.items.map(item => item.state)).toEqual(["skipped", "completed"]);
    expect(await kernel.readFile("/data/" + target)).toEqual(png(2, 2));
    expect(kernel.requests.find(request => request.body.mappings)?.body.mappings).toHaveLength(1);
  });
  it("does not overwrite a target created after the initial directory scan", async () => {
    const { kernel, manager, document } = setup();
    let target = "";
    kernel.fileExists = async path => { target = path; kernel.files.set(path, png(2, 2)); return true; };
    await expect(manager.run(document, "rename", DEFAULT_RENAME)).rejects.toThrow("filenameConflict");
    expect(kernel.writeCount).toBe(0); expect(await kernel.readFile(target)).toEqual(png(2, 2));
    for (const asset of document.assets) expect(kernel.refs.get(asset.path)).toHaveLength(2);
  });
  it("cancels during copy preparation without changing references", async () => {
    const { kernel, manager, document } = setup(); const put = kernel.putFile.bind(kernel);
    kernel.putFile = async (path, bytes) => { await put(path, bytes); manager.cancel(); };
    const job = await manager.run(document, "rename", DEFAULT_RENAME);
    expect(job.state).toBe("interrupted");
    expect(kernel.requests.some(request => request.body.mappings)).toBe(false);
    for (const asset of document.assets) expect(kernel.refs.get(asset.path)).toHaveLength(2);
  });
  it("skips oversized images before workspace queries or file reads", async () => {
    const { kernel, manager, document } = setup();
    for (const asset of document.assets) asset.size = 256 * 1024 * 1024 + 1;
    kernel.readFile = async () => { throw new Error("must not read oversized files"); };
    const job = await manager.run(document, "rename", DEFAULT_RENAME);
    expect(job.items.every(item => item.state === "skipped" && item.error === "attachmentTooLarge")).toBe(true);
    expect(kernel.requests.some(request => /findAssetReferences|relinkAsset/.test(request.endpoint))).toBe(false);
    expect(kernel.writeCount).toBe(0);
  });
  it("checks earlier originals again after preparing the last copy", async () => {
    const { kernel, manager, document } = setup(); const put = kernel.putFile.bind(kernel);
    kernel.putFile = async (path, bytes) => {
      await put(path, bytes);
      if (kernel.writeCount === 2) kernel.files.set(document.assets[0].diskPath, png(4, 4));
    };
    await expect(manager.run(document, "rename", DEFAULT_RENAME)).rejects.toThrow("sourceChanged");
    expect(kernel.requests.some(request => request.body.mappings)).toBe(false);
  });
  it("checks earlier targets again after preparing the last copy", async () => {
    const { kernel, manager, document } = setup(); const put = kernel.putFile.bind(kernel);
    let firstTarget = "";
    kernel.putFile = async (path, bytes) => {
      await put(path, bytes);
      if (kernel.writeCount === 1) firstTarget = path;
      else kernel.files.set(firstTarget, png(4, 4));
    };
    await expect(manager.run(document, "rename", DEFAULT_RENAME)).rejects.toThrow("writeVerificationFailed");
    expect(kernel.requests.some(request => request.body.mappings)).toBe(false);
  });
  it("blocks migration if a reference changes while copies are being prepared", async () => {
    const { kernel, manager, document } = setup(); const put = kernel.putFile.bind(kernel);
    kernel.putFile = async (path, bytes) => {
      await put(path, bytes);
      if (kernel.writeCount === 2) kernel.refs.get(document.assets[0].path)!.push(ref("new-during-copy", requestPath(document.assets[0].path)));
    };
    await expect(manager.run(document, "rename", DEFAULT_RENAME)).rejects.toThrow("sourceChanged");
    expect(kernel.requests.some(request => request.body.mappings && !request.body.dryRun)).toBe(false);
  });
  it("rejects a corrupted prepared copy before changing any references", async () => {
    const { kernel, manager, document } = setup(); const put = kernel.putFile.bind(kernel);
    kernel.putFile = async (path, bytes) => { await put(path, bytes); kernel.files.set(path, png(4, 4)); };
    await expect(manager.run(document, "rename", DEFAULT_RENAME)).rejects.toThrow("writeVerificationFailed");
    expect(kernel.requests.some(request => request.body.mappings)).toBe(false);
  });
  it("recovers every affected image after an unknown partial batch mutation", async () => {
    const { kernel, manager, document, snapshots } = setup(); kernel.partialFailure = true;
    await expect(manager.run(document, "rename", DEFAULT_RENAME)).rejects.toThrow("connection lost");
    expect(snapshots.some(journal => journal.jobs[0].items.every(item => item.state === "recovery-required"))).toBe(true);
    expect(manager.journal.jobs[0].items.every(item => item.state === "restored")).toBe(true);
    const mutations = kernel.requests.filter(request => request.body.mappings && !request.body.dryRun);
    expect(mutations).toHaveLength(2);
    expect(mutations[1].body.mappings.every((mapping: { newPath: string }) => document.assets.some(asset => requestPath(asset.path) === mapping.newPath))).toBe(true);
    for (const asset of document.assets) expect(kernel.refs.get(asset.path)).toHaveLength(2);
  });
  it("waits for migration verification then restores the batch when cancelled", async () => {
    const { kernel, manager, document } = setup();
    manager.onProgress = progress => { if (progress.stage === "updatingReferences") manager.cancel(); };
    const job = await manager.run(document, "rename", DEFAULT_RENAME);
    expect(job.state).toBe("interrupted"); expect(job.items.every(item => item.state === "restored")).toBe(true);
    for (const asset of document.assets) expect(kernel.refs.get(asset.path)).toHaveLength(2);
  });
  it("keeps recovery available if a concurrent edit adds an unexpected new reference", async () => {
    const { kernel, manager, document } = setup(); const post = kernel.post.bind(kernel);
    kernel.post = async (endpoint, body: any) => {
      const response: any = await post(endpoint, body);
      if (body.mappings && !body.dryRun) {
        const target = decodeURIComponent(body.mappings[0].newPath);
        kernel.refs.get(target)!.push(ref("user-added", requestPath(target)));
      }
      return response;
    };
    await expect(manager.run(document, "rename", DEFAULT_RENAME)).rejects.toThrow("writeVerificationFailed");
    expect(manager.journal.jobs[0].items.map(item => item.state)).toEqual(["recovery-required", "restored"]);
  });
});
