import { fileExists, KernelError } from "../api";
import { AssetIdentity, AssetJob, JobItem, Kernel, Progress, UserError } from "../types";
import { newNodeId, validateFilename } from "./naming";
import { basename } from "./paths";
import { digest, expectedAfter, findReferencesBatch, referenceFingerprint, relinkCopyBatch } from "./references";

export interface BatchContext {
  save(): Promise<void>;
  checkCancelled(): void;
  restore(items: JobItem[]): Promise<void>;
  progress(progress: Progress): void;
  readSource(asset: AssetIdentity): Promise<ArrayBuffer>;
  signal?: AbortSignal;
}
export const visibleReferences = (refs: JobItem["before"]) => refs.filter(ref => !["annotation-file", "ocr"].includes(ref.type));
export const batchUnsupported = (error: unknown): boolean => error instanceof KernelError
  && /(?:\[?path\]? (?:is )?required|unknown (?:field|parameter).*paths|unexpected.*paths)/i.test(error.message);
export const MAX_OCR_RETRIES = 3;

export async function retryOCRTarget(kernel: Kernel, job: AssetJob, item: JobItem, checkCancelled: () => void): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_OCR_RETRIES; attempt++) {
    checkCancelled();
    const path = item.newPath.replace(/-\d{14}-[a-z0-9]{7}(?=\.[^/.]+$)/, "-" + newNodeId());
    const diskPath = "/data/" + path;
    const key = path.toLowerCase();
    if (job.items.some(other => other.oldPath.toLowerCase() === key || other.newPath.toLowerCase() === key)
        || await fileExists(kernel, diskPath)) continue;
    // Keep the earlier copy under SiYuan's management in case it acquired references during preparation.
    item.newPath = path;
    item.newDiskPath = diskPath;
    item.state = "pending";
    return true;
  }
  return false;
}

function skipCopy(item: JobItem, reason: UserError): void {
  item.error = reason.code;
  item.state = "skipped";
}

/** Four fresh workspace requests on the normal path. */
export async function applyBatch(kernel: Kernel, job: AssetJob, assets: Map<string, AssetIdentity>, items: JobItem[], context: BatchContext, outputs?: Map<string, ArrayBuffer>): Promise<boolean> {
  if (!items.length) { await context.save(); return true; }
  context.checkCancelled();
  const progress = (stage: string) => context.progress({
    done: job.items.filter(item => ["completed", "skipped"].includes(item.state)).length,
    total: job.items.length, path: items.length === 1 ? items[0].oldPath : "", stage,
  });
  progress("scanningReferences");
  let baseline: Awaited<ReturnType<typeof findReferencesBatch>>;
  try { baseline = await findReferencesBatch(kernel, items.map(item => item.oldPath), context.signal); }
  catch (error) { if (batchUnsupported(error)) return false; throw error; }
  try {
    const withOCR = new Set<JobItem>();
    for (const item of items) {
      context.checkCancelled();
      const asset = assets.get(item.oldPath)!, refs = baseline.get(item.oldPath)!;
      const reason = !refs.length ? "noReferences"
        : asset.referencesLoaded !== false && referenceFingerprint(refs) !== referenceFingerprint(asset.references) ? "sourceChanged" : undefined;
      if (reason) {
        const error = new UserError(reason, item.oldPath);
        if (!outputs) throw error;
        skipCopy(item, error); continue;
      }
      item.before = refs;
      if (refs.some(ref => ref.type === "ocr")) withOCR.add(item);
    }
    const prepare = async (pending: JobItem[]) => {
      let copied = job.items.filter(item => ["completed", "skipped"].includes(item.state)).length;
      // Give automatic OCR less time to recognize these targets before relinking.
      const writeOrder = [...pending.filter(item => !withOCR.has(item)), ...pending.filter(item => withOCR.has(item))];
      for (const item of writeOrder) {
        if (item.state === "skipped") continue;
        context.checkCancelled();
        context.progress({ done: copied, total: job.items.length, path: item.oldPath, stage: "preparing" });
        validateFilename(basename(item.newPath)); item.newDiskPath = "/data/" + item.newPath;
        const asset = assets.get(item.oldPath)!;
        const output = outputs?.get(item.oldPath);
        const bytes = output || await context.readSource(asset);
        if (!output) {
          const sourceDigest = await digest(bytes);
          const expectedDigest = item.sourceDigest || asset.previewDigest;
          if (expectedDigest && sourceDigest !== expectedDigest) throw new UserError("sourceChanged", item.oldPath);
          item.sourceDigest = sourceDigest;
        }
        item.targetDigest = output ? await digest(output) : item.sourceDigest;
        item.resultSize = bytes.byteLength;
        context.checkCancelled();
        if (output) {
          try {
            if (await digest(await kernel.readFile(item.oldDiskPath, context.signal)) !== item.sourceDigest) throw new UserError("sourceChanged", item.oldPath);
          } catch (error) {
            if (!(error instanceof UserError) || !["sourceChanged", "readFailed"].includes(error.code)) throw error;
            skipCopy(item, error); copied++; continue;
          }
        }
        if (item.oldPath === item.newPath || await fileExists(kernel, item.newDiskPath)) {
          const error = new UserError("filenameConflict", item.newPath);
          if (!output) throw error;
          skipCopy(item, error); copied++; continue;
        }
        context.checkCancelled();
        await kernel.putFile(item.newDiskPath, bytes); item.state = "prepared"; copied++;
      }
    };
    for (let attempt = 0; items.length; attempt++) {
      await prepare(items);
      items = items.filter(item => item.state !== "skipped");
      await context.save();
      if (!items.length) return true;
      for (const item of items) {
        context.checkCancelled();
        if (await digest(await kernel.readFile(item.oldDiskPath, context.signal)) !== item.sourceDigest) throw new UserError("sourceChanged", item.oldPath);
        if (await digest(await kernel.readFile(item.newDiskPath, context.signal)) !== item.targetDigest) throw new UserError("writeVerificationFailed", item.newPath);
      }
      progress("checkingMigration");
      const dry = await relinkCopyBatch(kernel, items, true, context.signal);
      const ready: JobItem[] = [];
      for (const item of items) {
        const refs = dry.references.get(item.oldPath)!;
        if (referenceFingerprint(refs) !== referenceFingerprint(item.before)) throw new UserError("sourceChanged", item.oldPath);
        if (!dry.ocrConflicts.has(item.oldPath)) {
          item.plannedAfter = expectedAfter(refs, item.oldPath, item.newPath);
          ready.push(item);
        }
      }
      context.checkCancelled();
      const ocrConflicts = dry.ocrConflicts;
      if (ready.length) {
        for (const item of ready) item.state = "applying";
        await context.save();
        progress("updatingReferences");
        // Finish verifying mutations even if cancellation arrives. A late OCR
        // conflict can be retried only if the kernel reports zero changes for it.
        const applied = await relinkCopyBatch(kernel, ready, false);
        progress("verifyingReferences");
        const verified = await findReferencesBatch(kernel, ready.flatMap(item => [item.oldPath, item.newPath]));
        for (const item of ready) {
          const remaining = visibleReferences(verified.get(item.oldPath)!);
          if (applied.ocrConflicts.has(item.oldPath)) {
            if (referenceFingerprint(remaining) !== referenceFingerprint(visibleReferences(item.before))) throw new UserError("writeVerificationFailed", item.oldPath);
            ocrConflicts.add(item.oldPath);
            continue;
          }
          item.historyPath = applied.report.historyPath;
          const after = verified.get(item.newPath)!;
          if (remaining.length || referenceFingerprint(visibleReferences(after)) !== referenceFingerprint(visibleReferences(item.plannedAfter))) throw new UserError("writeVerificationFailed", item.oldPath);
          item.after = after;
        }
        context.checkCancelled();
        for (const item of ready) item.state = ocrConflicts.has(item.oldPath) ? "prepared" : "completed";
      }
      const pending: JobItem[] = [];
      for (const item of items) {
        if (!ocrConflicts.has(item.oldPath)) continue;
        item.plannedAfter = [];
        if (attempt < MAX_OCR_RETRIES && await retryOCRTarget(kernel, job, item, context.checkCancelled)) {
          pending.push(item);
        } else {
          item.state = "skipped";
          item.error = "ocrTargetConflict";
        }
      }
      await context.save();
      items = pending;
    }
    return true;
  } catch (error) {
    const message = error instanceof UserError ? error.code : String(error);
    const applying = items.filter(item => ["applying", "completed"].includes(item.state));
    for (const item of items) if (item.state !== "skipped") { item.error = message; item.state = applying.includes(item) ? "recovery-required" : "failed"; }
    await context.save();
    if (applying.length) {
      try { await context.restore(applying.reverse()); }
      catch (recoveryError) {
        for (const item of applying) if (item.state !== "restored") { item.state = "recovery-required"; item.error += "; " + String(recoveryError); }
      }
      await context.save();
    }
    throw error;
  }
}
