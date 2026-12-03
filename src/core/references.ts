import { KernelError } from "../api";
import { AssetReference, Kernel, ReferenceReport, UserError } from "../types";
import { normalizeAssetURL, requestPath, rewriteReference } from "./paths";
import { checkCancelled } from "./cancellation";

const ocrTargetConflict = "ocr_target_conflict";
const isOCRTargetConflict = (ref: AssetReference) => !ref.relinkable && ref.type === "ocr" && ref.reason === ocrTargetConflict;

function assertScanComplete(report: ReferenceReport): void {
  if (!report || !Array.isArray(report.references) || !Array.isArray(report.skippedNotebooks)) throw new UserError("unsupportedKernel");
  if (report.skippedNotebooks.length) throw new UserError("incompleteScan", report.skippedNotebooks.join(", "));
  if (report.unavailableAttributeViews?.length) throw new UserError("unavailableDatabase", report.unavailableAttributeViews.map(x => `${x.avID}: ${x.reason}`).join(", "));
}

function assertRelinkable(references: AssetReference[]): void {
  const blocked = references.filter(ref => !ref.relinkable);
  if (blocked.length) throw new UserError("unsupportedReference", blocked.map(ref => `${ref.type}: ${ref.reason}`).join(", "));
}

export function assertComplete(report: ReferenceReport): void {
  assertScanComplete(report);
  assertRelinkable(report.references);
  if (report.items?.some(item => !item.ok)) throw new UserError("incompleteScan", report.items.filter(x => !x.ok).map(x => x.reason).join(", "));
}

export async function findReferences(kernel: Kernel, path: string, signal?: AbortSignal): Promise<ReferenceReport> {
  checkCancelled(signal);
  let report: ReferenceReport;
  try { report = await kernel.post<ReferenceReport>("/api/asset/findAssetReferences", { path: requestPath(path) }, signal); }
  catch (error) {
    if (error instanceof KernelError && /404|not found|not supported|unknown.*api/i.test(error.message)) throw new UserError("unsupportedKernel");
    throw error;
  }
  checkCancelled(signal); assertComplete(report); return report;
}

export async function relink(kernel: Kernel, oldPath: string, newPath: string, dryRun: boolean, signal?: AbortSignal): Promise<ReferenceReport> {
  const report = await kernel.post<ReferenceReport>("/api/asset/relinkAsset", { oldPath: requestPath(oldPath), newPath: requestPath(newPath), dryRun }, dryRun ? signal : undefined);
  assertComplete(report); return report;
}

export interface AssetMapping { oldPath: string; newPath: string }

export async function relinkCopy(kernel: Kernel, mapping: AssetMapping, dryRun: boolean, signal?: AbortSignal): Promise<{ report: ReferenceReport; ocrConflict: boolean }> {
  let report: ReferenceReport;
  let rejection: KernelError | undefined;
  try {
    report = await kernel.post<ReferenceReport>("/api/asset/relinkAsset", { oldPath: requestPath(mapping.oldPath), newPath: requestPath(mapping.newPath), dryRun }, dryRun ? signal : undefined);
  } catch (error) {
    if (!(error instanceof KernelError) || error.outcomeUnknown || error.message !== ocrTargetConflict) throw error;
    rejection = error;
    report = error.data as ReferenceReport;
  }
  assertScanComplete(report);
  const ocrConflict = report.references.some(isOCRTargetConflict);
  assertComplete({ ...report, references: report.references.filter(ref => !isOCRTargetConflict(ref)) });
  if (rejection && !ocrConflict) throw rejection;
  if (ocrConflict && (report.dryRun !== dryRun || report.updated !== 0)) throw new UserError("unsupportedKernel");
  return { report, ocrConflict };
}

// Batch responses must account for every requested path exactly once. Never
// mistake an old kernel ignoring the batch fields for an empty reference set.
function batchReferences(report: ReferenceReport, mappings: AssetMapping[], ocrConflicts?: Set<string>): Map<string, AssetReference[]> {
  if (ocrConflicts) assertScanComplete(report);
  else assertComplete(report);
  if (!Array.isArray(report.items) || report.items.length !== mappings.length) throw new UserError("unsupportedKernel");
  const expected = new Map(mappings.map(item => [item.oldPath, item.newPath]));
  const result = new Map<string, AssetReference[]>();
  for (const item of report.items) {
    const oldPath = normalizeAssetURL(item.oldPath), newPath = item.newPath ? normalizeAssetURL(item.newPath) : "";
    if (!oldPath || !expected.has(oldPath) || result.has(oldPath) || newPath !== expected.get(oldPath)
        || typeof item.ok !== "boolean" || !Array.isArray(item.references)) throw new UserError("unsupportedKernel");
    const blocked = item.references.filter(ref => !ref.relinkable);
    if (ocrConflicts && item.ok === false && item.updated === 0 && item.reason === ocrTargetConflict && blocked.length && blocked.every(isOCRTargetConflict)) {
      ocrConflicts.add(oldPath);
    } else {
      assertRelinkable(item.references);
      if (item.ok !== true) throw new UserError("incompleteScan", item.reason);
    }
    result.set(oldPath, item.references);
  }
  if (ocrConflicts) assertRelinkable(report.references.filter(ref => !isOCRTargetConflict(ref) || !ref.oldPath || !ocrConflicts.has(ref.oldPath)));
  return result;
}

export async function findReferencesBatch(kernel: Kernel, paths: string[], signal?: AbortSignal): Promise<Map<string, AssetReference[]>> {
  const report = await kernel.post<ReferenceReport>("/api/asset/findAssetReferences", { paths: paths.map(requestPath) }, signal);
  return batchReferences(report, paths.map(oldPath => ({ oldPath, newPath: "" })));
}

function requestRelinkBatch(kernel: Kernel, mappings: AssetMapping[], dryRun: boolean, signal?: AbortSignal): Promise<ReferenceReport> {
  return kernel.post<ReferenceReport>("/api/asset/relinkAsset", {
    mappings: mappings.map(item => ({ oldPath: requestPath(item.oldPath), newPath: requestPath(item.newPath) })), dryRun,
  }, dryRun ? signal : undefined);
}

export async function relinkBatch(kernel: Kernel, mappings: AssetMapping[], dryRun: boolean, signal?: AbortSignal): Promise<{ report: ReferenceReport; references: Map<string, AssetReference[]> }> {
  const report = await requestRelinkBatch(kernel, mappings, dryRun, signal);
  return { report, references: batchReferences(report, mappings) };
}

export async function relinkCopyBatch(kernel: Kernel, mappings: AssetMapping[], dryRun: boolean, signal?: AbortSignal): Promise<{ report: ReferenceReport; references: Map<string, AssetReference[]>; ocrConflicts: Set<string> }> {
  let report: ReferenceReport;
  let rejection: KernelError | undefined;
  try { report = await requestRelinkBatch(kernel, mappings, dryRun, signal); }
  catch (error) {
    // A definitive rejection of every mapping can contain per-file conflicts.
    if (!(error instanceof KernelError) || error.outcomeUnknown || error.message !== "all asset mappings failed") throw error;
    rejection = error;
    report = error.data as ReferenceReport;
  }
  if (report?.dryRun !== dryRun || ((dryRun || rejection) && report.updated !== 0)) throw new UserError("unsupportedKernel");
  const ocrConflicts = new Set<string>();
  const references = batchReferences(report, mappings, ocrConflicts);
  if (rejection && ocrConflicts.size !== mappings.length) throw rejection;
  return { report, references, ocrConflicts };
}

export function referenceKey(ref: AssetReference): string {
  return JSON.stringify([ref.type, ref.notebook || "", ref.rootID || "", ref.blockID || "", ref.avID || "", ref.valueID || "", ref.path || "", ref.reference]);
}
export function referenceFingerprint(refs: AssetReference[]): string {
  // Preserve multiplicity: another identical link in the same block is still a new reference.
  return JSON.stringify(refs.map(referenceKey).sort());
}
export function expectedAfter(refs: AssetReference[], oldPath: string, newPath: string): AssetReference[] {
  return refs.map(ref => ({ ...ref, oldPath: newPath,
    path: ref.type === "annotation-file" ? newPath + ".sya" : ref.path,
    reference: ref.replacement || rewriteReference(ref.reference, newPath, ref.type), replacement: "",
  }));
}
export function assertNoUnexpectedReferences(current: AssetReference[], expected: AssetReference[]): void {
  const allow = new Map<string, number>();
  for (const ref of expected) { const key = referenceKey(ref); allow.set(key, (allow.get(key) || 0) + 1); }
  for (const ref of current) {
    const key = referenceKey(ref), remaining = allow.get(key) || 0;
    if (!remaining) throw new UserError("restoreConflict");
    allow.set(key, remaining - 1);
  }
}

export async function digest(bytes: ArrayBuffer): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
}
