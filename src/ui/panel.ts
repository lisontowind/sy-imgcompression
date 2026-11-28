import { KernelError } from "../api";
import type { App } from "siyuan";
import { scanDocument } from "../core/assets";
import { assignRenamePaths, DEFAULT_RENAME, JobManager } from "../core/jobs";
import { imageRename, utf8Length } from "../core/naming";
import { assetURL, basename, isImageAttachment, isImageExtension } from "../core/paths";
import { Translator } from "../i18n";
import { AssetIdentity, CompressionOptions, CompressionProfile, DocumentAssets, JobItem, JobKind, Kernel, PluginSettings, RenameOptions, UserError } from "../types";
import { cloneOptions, cloneProfile, defaultProfile } from "../core/settings";
import { outputDimensions, validateCompression } from "../compression/image-info";
import { profileEditor, optionsText } from "./profile";
import { ChildPanel, originalImage, referenceViewer } from "./viewers";
import { quickSettingsDialog } from "./quick-settings";
import { element, formatSize, statsText } from "./common";
import { findReferences } from "../core/references";
import { estimateHistoryBackups } from "../core/delete-history";
export { formatSize } from "./common";

function totalBackupSize(usage?: ReadonlyMap<string, number | undefined>): number | undefined {
  if (!usage) return;
  let total = 0;
  for (const bytes of usage.values()) {
    if (bytes === undefined) return;
    total += bytes;
  }
  return Number.isSafeInteger(total) ? total : undefined;
}

export class AttachmentPanel {
  private document?: DocumentAssets;
  private mode: JobKind;
  private working = false;
  private deletingHistory = false;
  private scanController?: AbortController;
  private pendingScan?: Promise<DocumentAssets>;
  private disposed = false;
  private profile = defaultProfile();
  private perImage = new Map<string, CompressionProfile>();
  private child?: ChildPanel;
  private previewChanged?: () => void;
  private previewRunning = false;
  private get options(): CompressionOptions { return this.profile.options; }
  private renameOptions: RenameOptions = { ...DEFAULT_RENAME };
  private filter = "all";
  private minBytes = 0;
  private historyLimit = 20;
  private historyEntries = new Map<string, { details: HTMLDetailsElement; key: string }>();
  private backupUsage?: Map<string, number | undefined>;
  private backupUsageController?: AbortController;
  private backupTotal = element("span", "syic-note syic-backup-total");
  private listDisabled = new Map<HTMLInputElement | HTMLButtonElement, boolean>();
  private tabs = element("div", "syic-tabs");
  private controls = element("div", "syic-controls");
  private summary = element("div", "syic-summary");
  private list = element("div", "syic-list");
  private status = element("div", "syic-status");
  private history = element("div", "syic-history");
  private scanButton: HTMLButtonElement;
  private applyButton: HTMLButtonElement;
  private cancelButton: HTMLButtonElement;
  constructor(private root: HTMLElement, private kernel: Kernel, private manager: JobManager, private t: Translator,
    private documentId: string, mode: JobKind = "compress", private onlyPath?: string,
    private services?: { app?: App; settings: PluginSettings; save: (key: "global" | "quick", profile: CompressionProfile) => Promise<void> }) {
    this.profile = cloneProfile(services?.settings.global || defaultProfile());
    this.mode = mode; root.classList.add("syic");
    this.status.setAttribute("role", "status"); this.status.setAttribute("aria-live", "polite");
    this.scanButton = this.button(t("scan"), () => this.scan());
    this.applyButton = this.button(t("apply"), () => this.apply());
    this.cancelButton = this.button(t("cancel"), () => { this.scanController?.abort(); manager.cancel(); this.message(t("cancelHint")); });
    const actions = element("div", "syic-actions"); actions.append(this.scanButton, this.applyButton, this.cancelButton);
    this.applyButton.classList.add("syic-primary");
    root.append(this.tabs, this.controls, actions, this.status, this.summary, this.list,
      element("p", "syic-note", t("retained")), this.history);
    manager.onProgress = progress => this.message(`${t(progress.stage)} ${progress.done}/${progress.total} ${progress.path}`);
    manager.onChange = () => {
      if (this.disposed) return;
      if (!manager.busy) this.refreshBackupUsage();
      this.renderHistory(); this.updateButtons();
    };
    this.refreshBackupUsage();
    this.renderTabs(); this.renderControls(); this.renderHistory(); this.updateButtons();
    if (manager.journal.jobs.some(job => job.state === "interrupted")) this.message(t("interruptedHint"));
  }
  async start(): Promise<void> { if (this.documentId) await this.scan(); else this.message(this.t("openDocument")); }
  async refreshExternal(documentId: string, item: JobItem): Promise<void> {
    await this.pendingScan?.catch(() => {});
    if (this.disposed || !this.document) return;
    const affected = item.operation === "document-references" ? this.documentId === documentId
      : this.document.assets.some(asset => asset.path === item.oldPath && (!asset.diskPath || asset.diskPath === item.oldDiskPath));
    if (affected) await this.scan(item);
  }
  dispose(): void {
    this.disposed = true; this.scanController?.abort(); this.backupUsageController?.abort();
    this.releasePreview(); this.manager.clearPreviewCache(); this.manager.onProgress = undefined; this.manager.onChange = undefined;
  }
  private releasePreview(): void { this.child?.destroy(); this.child = undefined; this.previewChanged = undefined; }
  private childPanel(title: string, size?: { width: string; height: string }): ChildPanel {
    this.releasePreview();
    const panel = new ChildPanel(title, () => {
      if (this.child === panel) { this.child = undefined; this.previewChanged = undefined; }
      if (this.previewRunning) this.manager.cancel();
    }, size);
    this.child = panel; return panel;
  }
  private button(label: string, action: () => void | Promise<void>): HTMLButtonElement {
    const button = element("button", "b3-button b3-button--outline", label); button.type = "button";
    button.addEventListener("click", () => { void Promise.resolve().then(action).catch(error => this.error(error)); }); return button;
  }
  private message(text: string, error = false): void { if (this.disposed) return; this.status.textContent = text; this.status.classList.toggle("syic-error", error); }
  private error(error: unknown): void {
    const key = error instanceof UserError ? error.code : "error";
    this.message(this.t(key) + (error instanceof UserError && error.detail ? `\n${error.detail}` : error instanceof KernelError ? `\n${error.message}` : key === "error" ? `\n${String(error)}` : ""), true);
  }
  private renderTabs(): void {
    this.tabs.replaceChildren();
    for (const [mode, label] of [["compress", "compress"], ["rename", "rename"]] as const) {
      const tab = this.button(this.t(label), () => {
        if (this.working || this.manager.busy) return;
        this.mode = mode; this.filter = "all"; this.minBytes = 0; this.releasePreview();
        if (this.onlyPath && mode === "rename") this.onlyPath = undefined;
        if (this.document) {
          assignRenamePaths(this.document.assets, this.document.title, this.renameOptions);
          for (const asset of this.document.assets) asset.selected = this.available(asset);
        }
        this.renderTabs(); this.renderControls(); this.renderList();
      });
      tab.setAttribute("role", "tab"); tab.setAttribute("aria-selected", String(mode === this.mode));
      tab.classList.toggle("syic-tab-active", mode === this.mode); tab.disabled = this.working || this.manager.busy; this.tabs.append(tab);
    }
    this.tabs.setAttribute("role", "tablist");
  }
  private field(label: string, input: HTMLElement, target = this.controls): void {
    input.setAttribute("aria-label", this.t(label));
    const wrapper = element("label", "syic-field"); wrapper.append(element("span", "", this.t(label)), input); target.append(wrapper);
  }
  private number(value: number, min: number, max: number, change: (value: number) => void): HTMLInputElement {
    const input = element("input", "b3-text-field"); input.type = "number"; input.min = String(min); input.max = String(max); input.step = "1"; input.value = String(value);
    input.addEventListener("change", () => { change(input.valueAsNumber); this.releasePreview(); this.renderList(); }); return input;
  }
  private select(values: [string, string][], value: string, change: (value: string) => void): HTMLSelectElement {
    const input = element("select", "b3-select");
    values.forEach(([id, label]) => { const option = element("option", "", label); option.value = id; input.append(option); }); input.value = value;
    input.addEventListener("change", () => { change(input.value); this.releasePreview(); this.renderList(); }); return input;
  }
  private renderControls(): void {
    this.controls.replaceChildren();
    const tools = element("div", "syic-control-tools"), filters = element("div", "syic-filters");
    if (this.mode === "compress") {
      const selected = this.document?.assets.filter(asset => asset.selected) || [];
      const editor = element("div", "syic-profile syic-global-profile"); this.controls.append(editor);
      profileEditor(editor, this.profile, this.t, () => {
        this.previewChanged?.(); this.refreshCompressionSettings();
        void this.services?.save("global", cloneProfile(this.profile)).catch(error => this.error(error));
      }, selected.length > 0 && selected.every(asset => asset.extension.toLowerCase() === ".png"));
      const quick = this.button(this.t("quickSettings"), () => this.editQuick());
      const reset = this.button(this.t("resetAllOverrides"), () => { this.perImage.clear(); this.previewChanged?.(); this.refreshCompressionSettings(); });
      reset.classList.add("syic-quiet-button"); tools.append(quick, reset);
    } else {
      const prefix = this.renameInput(this.renameOptions.prefix || "image", value => {
        const unchanged = new Set(this.document?.assets.filter(asset => asset.newPath === asset.path) || []);
        this.renameOptions.prefix = value || "image";
        if (this.document) {
          assignRenamePaths(this.document.assets, this.document.title, this.renameOptions);
          const visible = new Set(this.visible());
          for (const asset of this.document.assets) {
            if (!this.available(asset)) asset.selected = false;
            else if (unchanged.has(asset) && visible.has(asset)) asset.selected = true;
          }
        }
      });
      prefix.placeholder = "image"; this.field("renamePrefix", prefix);
      this.controls.append(element("p", "syic-note", this.t("renameHint")), element("p", "syic-note", this.t("copiedOriginals")));
    }
    const deselectHidden = () => { const shown = new Set(this.visible()); this.document?.assets.forEach(asset => { if (!shown.has(asset)) asset.selected = false; }); };
    this.field("filterType", this.select([["all", this.t("allTypes")], ["images", this.t("images")], ["pdf", this.t("pdf")], ["other", this.t("other")]], this.filter, value => { this.filter = value; deselectHidden(); }), filters);
    this.field("minBytes", this.number(this.minBytes, 0, 100000, value => { this.minBytes = Number.isFinite(value) ? value : 0; deselectHidden(); }), filters);
    tools.append(filters); this.controls.append(tools);
  }
  private visible(): AssetIdentity[] {
    return this.document?.assets.filter(asset => {
      const image = isImageAttachment(asset.extension);
      return (!this.onlyPath || asset.path === this.onlyPath) && (this.mode !== "compress" || image) && utf8Length(asset.name) >= this.minBytes
        && (this.filter === "all" || (this.filter === "images" && image) || (this.filter === "pdf" && asset.extension.toLowerCase() === ".pdf") || (this.filter === "other" && !image && asset.extension.toLowerCase() !== ".pdf"));
    }) || [];
  }
  private renderList(): void {
    const scroll = this.list.scrollTop;
    this.list.replaceChildren(); this.summary.replaceChildren();
    if (!this.document) { this.updateButtons(); return; }
    try { if (this.mode === "rename") assignRenamePaths(this.document.assets, this.document.title, this.renameOptions); }
    catch (error) { this.error(error); this.applyButton.disabled = true; return; }
    const visible = this.visible();
    if (!visible.length) this.list.append(element("p", "syic-note", this.t(this.document.stats?.count === 0 ? "noAttachments" : "empty")));
    const table = element("table", "syic-table"), head = element("thead"), header = element("tr");
    const selectHeader = element("th"), selectAll = element("input"); selectAll.type = "checkbox"; selectAll.setAttribute("aria-label", this.t("selectAll"));
    const available = (asset: AssetIdentity) => this.available(asset);
    selectAll.checked = visible.some(available) && visible.filter(available).every(x => x.selected);
    selectAll.addEventListener("change", () => { visible.forEach(asset => { if (available(asset)) asset.selected = selectAll.checked; }); this.renderControls(); this.updateSelection(); });
    selectHeader.append(selectAll); header.append(selectHeader);
    ["thumbnail", "name", ...(this.mode === "rename" ? ["newName"] : ["imageSettings"]), "size", "references", "status"].forEach(key => header.append(element("th", "", this.t(key))));
    head.append(header); table.append(head); const body = element("tbody");
    for (const asset of visible) {
      const row = element("tr"), selectCell = element("td"), checkbox = element("input"); checkbox.type = "checkbox"; checkbox.checked = asset.selected;
      row.dataset.assetPath = asset.path;
      const unsupportedImage = this.mode === "compress" && !isImageExtension(asset.extension);
      checkbox.disabled = !available(asset) || this.working || this.manager.busy; checkbox.setAttribute("aria-label", asset.name);
      checkbox.addEventListener("change", () => { asset.selected = checkbox.checked; this.renderControls(); this.updateSelection(); }); selectCell.append(checkbox);
      const thumb = element("td");
      if (isImageAttachment(asset.extension) && asset.diskPath) {
        const view = this.button(this.t("viewImage"), () => { originalImage(this.childPanel(asset.name).root, asset, this.t); });
        view.classList.add("syic-thumbnail-button"); view.setAttribute("aria-label", `${this.t("viewImage")}: ${asset.name}`);
        const img = element("img", "syic-thumbnail"); img.loading = "lazy"; img.alt = asset.name; img.src = assetURL(asset.path);
        img.addEventListener("error", () => { img.remove(); view.textContent = this.t("imageUnavailable"); }); view.replaceChildren(img); thumb.append(view);
      } else thumb.textContent = "—";
      const original = element("td", "syic-filename", asset.name); original.title = asset.path; row.append(selectCell, thumb, original);
      if (this.mode === "rename") {
        const cell = element("td", "syic-filename syic-rename-cell"); this.renderRenameCell(cell, asset);
        row.append(cell);
      }
      else {
        const config = element("td", "syic-item-config");
        this.renderImageSettings(config, asset);
        row.append(config);
      }
      row.append(element("td", "syic-nowrap", asset.sizeKnown === false ? this.t("unknownSize") : formatSize(asset.size)));
      const refs = element("td", "syic-references"); refs.append(this.button(asset.referencesLoaded === false ? this.t("details") : `${this.t("details")} (${asset.references.length})`, () => this.showReferences(asset))); row.append(refs);
      const status = element("td", "syic-item-status");
      if (asset.blockers.length || unsupportedImage) status.textContent = asset.blockers.length ? asset.blockers.map(reason => this.t(reason)).join("; ") : this.t(/^\.(gif|apng)$/i.test(asset.extension) ? "animatedImage" : "unsupportedImage");
      else if (this.mode === "compress") { const button = this.button(this.t("preview"), () => this.preview(asset)); button.disabled = this.working || this.manager.busy; status.append(button); }
      else status.textContent = this.t(!isImageAttachment(asset.extension) ? "imagesOnly" : asset.newPath === asset.path ? "noChanges" : "ready");
      row.append(status); body.append(row);
    }
    table.append(body); this.list.append(table);
    this.updateSelection();
    this.list.scrollTop = scroll;
  }
  private renderImageSettings(config: HTMLElement, asset: AssetIdentity): void {
    const key = JSON.stringify([this.perImage.has(asset.path), this.effective(asset)]);
    if (config.dataset.profileKey === key) return;
    config.dataset.profileKey = key;
    config.replaceChildren();
    if (!isImageExtension(asset.extension)) { config.textContent = "—"; return; }
    config.append(element("div", "syic-note", this.t(this.perImage.has(asset.path) ? "individual" : "inherited")), element("div", "", optionsText(this.effective(asset), this.t)));
    const edit = this.button(this.t("individualSettings"), () => this.editImage(asset)); edit.disabled = this.working || this.manager.busy; config.append(edit);
    if (this.perImage.has(asset.path)) {
      const reset = this.button(this.t("inheritGlobal"), () => { this.perImage.delete(asset.path); this.previewChanged?.(); this.refreshCompressionSettings(); });
      reset.disabled = this.working || this.manager.busy; config.append(reset);
    }
  }
  private renderRenameCell(cell: HTMLElement, asset: AssetIdentity): void {
    cell.replaceChildren();
    if (!isImageAttachment(asset.extension) || asset.blockers.length) { cell.textContent = "—"; return; }
    const input = this.renameInput(asset.renameStem || "", value => {
      asset.renameStem = value || undefined;
      assignRenamePaths([asset], this.document!.title, this.renameOptions); asset.selected = this.available(asset);
    }, asset);
    input.setAttribute("aria-label", `${this.t("individualName")}: ${asset.name}`);
    input.placeholder = this.renameOptions.prefix || "image"; input.disabled = this.working || this.manager.busy;
    cell.append(input, element("div", "syic-rename-target", asset.newPath ? basename(asset.newPath) : "—"));
    if (asset.renameStem) {
      const reset = this.button(this.t("inheritPrefix"), () => {
        asset.renameStem = undefined; assignRenamePaths([asset], this.document!.title, this.renameOptions);
        asset.selected = this.available(asset); this.refreshRenameNames(asset);
      }); reset.disabled = this.working || this.manager.busy; cell.append(reset);
    }
  }
  private refreshRenameNames(changed?: AssetIdentity): void {
    if (!this.document) return;
    const assets = new Map(this.document.assets.map(asset => [asset.path, asset]));
    for (const row of this.list.querySelectorAll<HTMLTableRowElement>("tbody tr")) {
      const asset = assets.get(row.dataset.assetPath!), cell = row.querySelector<HTMLElement>(".syic-rename-cell");
      if (asset && cell && (!changed || asset === changed)) {
        this.renderRenameCell(cell, asset);
        const status = row.querySelector<HTMLElement>(".syic-item-status");
        if (status && !asset.blockers.length) status.textContent = this.t(!isImageAttachment(asset.extension) ? "imagesOnly" : asset.newPath === asset.path ? "noChanges" : "ready");
      }
    }
    this.updateSelection();
  }
  private refreshCompressionSettings(): void {
    const assets = new Map(this.document?.assets.map(asset => [asset.path, asset]));
    for (const row of this.list.querySelectorAll<HTMLTableRowElement>("tbody tr")) {
      const asset = assets.get(row.dataset.assetPath!), config = row.querySelector<HTMLElement>(".syic-item-config");
      if (asset && config) this.renderImageSettings(config, asset);
    }
    this.updateButtons();
  }
  private updateSelection(): void {
    if (!this.document) return;
    const visible = this.visible(), selectable = visible.filter(asset => this.available(asset));
    const assets = new Map(visible.map(asset => [asset.path, asset]));
    for (const row of this.list.querySelectorAll<HTMLTableRowElement>("tbody tr")) {
      const checkbox = row.querySelector<HTMLInputElement>('input[type="checkbox"]'), asset = assets.get(row.dataset.assetPath!);
      if (checkbox && asset) { checkbox.checked = asset.selected; checkbox.disabled = this.working || this.manager.busy || !this.available(asset); }
    }
    const selectAll = this.list.querySelector<HTMLInputElement>("thead input");
    if (selectAll) {
      const selectedCount = selectable.filter(asset => asset.selected).length;
      selectAll.checked = selectable.length > 0 && selectedCount === selectable.length;
      selectAll.indeterminate = selectedCount > 0 && selectedCount < selectable.length;
    }
    this.summary.replaceChildren(element("strong", "syic-doc-title", `${this.t("document")}: ${this.document.title}`));
    if (this.document.stats) this.summary.append(element("div", "syic-total", statsText(this.document.stats, this.t)));
    const selected = this.document.assets.filter(asset => asset.selected && this.available(asset));
    const refs = selected.flatMap(asset => asset.references), books = new Set(refs.map(ref => ref.notebook).filter(Boolean));
    const docs = new Set(refs.map(ref => ref.rootID).filter(Boolean));
    this.summary.append(element("div", "syic-selected", this.t("selected", { count: selected.length })), element("div", "syic-impact", this.mode === "compress" ? this.t("compressionModesHint") : selected.some(asset => asset.referencesLoaded === false) ? this.t("referencesDeferred") : this.t("impact", {
      refs: refs.length, docs: docs.size, books: books.size, closed: this.document.notebooks.filter(book => book.closed && books.has(book.id)).length,
    })));
    this.updateButtons();
  }
  private available(asset: AssetIdentity): boolean {
    return !asset.blockers.length && (this.mode === "compress" ? isImageExtension(asset.extension) : isImageAttachment(asset.extension) && asset.newPath !== asset.path);
  }
  private async showReferences(asset: AssetIdentity): Promise<void> {
    if (!this.document || this.working || this.manager.busy) return;
    const panel = this.childPanel(this.t("details"));
    if (asset.referencesLoaded === false) {
      const controller = new AbortController(); this.scanController = controller;
      panel.own(() => controller.abort());
      panel.root.append(element("p", "syic-note", this.t("scanningReferences")));
      this.working = true; this.updateButtons();
      try {
        const report = await findReferences(this.kernel, asset.path, controller.signal);
        if (panel.closed || this.disposed) return;
        asset.references = report.references; asset.referencesLoaded = true;
        panel.root.replaceChildren();
      } catch (error) {
        if (!panel.closed) { panel.root.replaceChildren(); panel.root.append(element("p", "syic-error", this.t(error instanceof UserError ? error.code : "error"))); }
        return;
      } finally {
        this.scanController = undefined; this.working = false;
        if (!this.disposed) {
          for (const row of this.list.querySelectorAll<HTMLTableRowElement>("tbody tr")) if (row.dataset.assetPath === asset.path) {
            const button = row.querySelector<HTMLButtonElement>(".syic-references button");
            if (button) button.textContent = asset.referencesLoaded === false ? this.t("details") : `${this.t("details")} (${asset.references.length})`;
          }
          this.updateSelection();
        }
      }
    }
    referenceViewer(panel, asset, this.document, this.services?.app, this.t, this.kernel);
  }
  private renameInput(value: string, change: (value: string) => void, asset?: AssetIdentity): HTMLInputElement {
    const input = element("input", "b3-text-field syic-rename-input"); input.type = "text"; input.value = value;
    input.title = this.t("renameNameHint");
    const validate = () => {
      input.setCustomValidity(""); const name = input.value.normalize("NFC").trim();
      try {
        const targets = asset ? [asset] : this.document?.assets.filter(item => isImageAttachment(item.extension) && !item.renameStem) || [];
        const extensions = new Set((targets.length ? targets : [{ extension: ".png" }]).map(item => item.extension));
        for (const extension of extensions) imageRename("image" + extension, extension, "20261016000000-abcdefg", name || (asset ? this.renameOptions.prefix : undefined) || "image");
        input.removeAttribute("aria-invalid"); return name;
      } catch {
        input.setCustomValidity(this.t("invalidFilename")); input.setAttribute("aria-invalid", "true"); return undefined;
      }
    };
    input.addEventListener("input", () => { validate(); this.updateButtons(); });
    input.addEventListener("change", () => {
      const name = validate(); if (name === undefined) { input.reportValidity(); this.updateButtons(); return; }
      change(name); input.value = asset ? name : name || "image"; this.refreshRenameNames(asset);
    }); return input;
  }
  private updateButtons(): void {
    if (this.disposed) return;
    const busy = this.working || this.manager.busy;
    this.scanButton.disabled = busy; this.cancelButton.disabled = !busy || this.deletingHistory;
    this.applyButton.disabled = busy || !!this.root.querySelector("input:invalid") || !this.document?.assets.some(asset => asset.selected && this.available(asset));
    this.controls.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>("input, select, button").forEach(input => { input.disabled = busy || input.dataset.locked === "true"; });
    this.tabs.querySelectorAll<HTMLButtonElement>("button").forEach(button => { button.disabled = busy; });
    if (busy) this.list.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input, button").forEach(node => {
      if (!this.listDisabled.has(node)) this.listDisabled.set(node, node.disabled);
      node.disabled = true;
    });
    else {
      for (const [node, disabled] of this.listDisabled) if (node.isConnected) node.disabled = disabled;
      this.listDisabled.clear();
    }
    this.history.querySelectorAll<HTMLButtonElement>("button").forEach(node => { node.disabled = busy || (node.classList.contains("syic-clear-history") && !this.manager.journal.jobs.length); });
  }
  private async scan(change?: JobItem): Promise<void> {
    if (this.working || this.manager.busy) return;
    const controller = new AbortController(); this.scanController = controller;
    const previous = change ? this.document : undefined;
    this.working = true;
    if (!previous) { this.document = undefined; this.perImage.clear(); this.renderList(); }
    this.releasePreview(); this.updateButtons(); this.message(this.t("scanning"));
    try {
      this.pendingScan = scanDocument(this.kernel, this.documentId, undefined, path => {
        this.message(`${this.t("scanning")} ${path}`);
      }, controller.signal);
      const scanned = await this.pendingScan;
      if (this.disposed) return;
      if (controller.signal.aborted) throw new UserError("cancelled");
      if (previous && change) this.keepScanSettings(previous, scanned, change);
      this.document = scanned;
      assignRenamePaths(scanned.assets, scanned.title, this.renameOptions);
      this.document.assets.forEach(asset => { if (!this.available(asset)) asset.selected = false; });
      const shown = new Set(this.visible()); this.document.assets.forEach(asset => { if (!shown.has(asset)) asset.selected = false; });
      this.message(this.t(scanned.stats?.count === 0 ? "noAttachments" : "ready"));
    } catch (error) { this.error(error); }
    finally {
      this.scanController = undefined; this.pendingScan = undefined; this.working = false;
      if (!this.disposed) { this.renderControls(); this.renderList(); this.updateButtons(); }
    }
  }
  private keepScanSettings(previous: DocumentAssets, scanned: DocumentAssets, change: JobItem): void {
    const oldAssets = new Map(previous.assets.map(asset => [asset.path, asset]));
    const paths = new Set(scanned.assets.map(asset => asset.path));
    const replaced = change.oldPath !== change.newPath && !paths.has(change.oldPath) && paths.has(change.newPath);
    if (replaced) {
      if (this.onlyPath === change.oldPath) this.onlyPath = change.newPath;
      const profile = this.perImage.get(change.oldPath);
      if (profile) this.perImage.set(change.newPath, profile);
    }
    for (const path of this.perImage.keys()) if (!paths.has(path)) this.perImage.delete(path);
    for (const asset of scanned.assets) {
      const before = oldAssets.get(replaced && asset.path === change.newPath ? change.oldPath : asset.path);
      asset.selected = before?.selected ?? false;
      asset.renameStem = before?.renameStem;
      asset.newPath = before?.newPath;
      if (asset.path !== change.oldPath && before?.diskPath === asset.diskPath) asset.previewDigest = before.previewDigest;
    }
  }
  private effective(asset: AssetIdentity): CompressionOptions { return cloneOptions(this.perImage.get(asset.path)?.options || this.options); }
  private editQuick(): void {
    this.releasePreview();
    const panel = quickSettingsDialog(this.services?.settings.quick || { ...defaultProfile(), mode: "in-place" }, this.t, async profile => {
      await this.services?.save("quick", profile); this.message(this.t("settingsSaved"));
    }, () => { if (this.child === panel) this.child = undefined; });
    this.child = panel;
  }
  private editImage(asset: AssetIdentity): void {
    const panel = this.childPanel(`${this.t("individualSettings")} · ${asset.name}`);
    const profile = cloneProfile(this.perImage.get(asset.path) || this.profile);
    const controls = element("div", "syic-profile"), expected = element("p", "syic-expected");
    panel.root.append(controls, expected); const image = originalImage(panel.root, asset, this.t);
    const update = () => {
      if (!image.naturalWidth) return;
      const size = outputDimensions(image.naturalWidth, image.naturalHeight, profile.options);
      expected.textContent = `${image.naturalWidth} × ${image.naturalHeight} → ${size[0]} × ${size[1]}`;
    };
    image.addEventListener("load", update); profileEditor(controls, profile, this.t, update, asset.extension.toLowerCase() === ".png");
    panel.root.append(this.button(this.t("saveSettings"), () => {
      validateCompression(profile.options); this.perImage.set(asset.path, cloneProfile(profile)); panel.destroy(); this.refreshCompressionSettings();
    }));
  }
  private preview(asset: AssetIdentity): void {
    if (this.working || this.manager.busy) return;
    const panel = this.childPanel(`${this.t("preview")} · ${asset.name}`), controls = element("div", "syic-profile");
    const expected = element("p", "syic-expected"), state = element("p", "syic-preview-state"), resultArea = element("div", "syic-preview");
    panel.root.append(controls, expected); const image = originalImage(panel.root, asset, this.t);
    let profile = cloneProfile(this.perImage.get(asset.path) || this.profile), version = 0;
    let resultUrls: string[] = [];
    const clear = () => { resultUrls.forEach(url => URL.revokeObjectURL(url)); resultUrls = []; resultArea.replaceChildren(); };
    panel.own(clear);
    const updateDimensions = () => {
      if (image.naturalWidth) {
        const size = outputDimensions(image.naturalWidth, image.naturalHeight, profile.options);
        expected.textContent = `${image.naturalWidth} × ${image.naturalHeight} → ${size[0]} × ${size[1]}`;
      }
    };
    const update = () => {
      if (panel.closed) return;
      version++; clear(); state.textContent = this.t("previewStale"); updateDimensions();
    };
    this.previewChanged = () => {
      profile = cloneProfile(this.perImage.get(asset.path) || this.profile);
      profileEditor(controls, profile, this.t, change, asset.extension.toLowerCase() === ".png"); update();
    };
    const change = () => { this.perImage.set(asset.path, cloneProfile(profile)); update(); this.refreshCompressionSettings(); };
    image.addEventListener("load", updateDimensions);
    profileEditor(controls, profile, this.t, change, asset.extension.toLowerCase() === ".png");
    const generate = this.button(this.t("generatePreview"), async () => {
      if (this.working || this.manager.busy || panel.closed) return;
      validateCompression(profile.options); const token = ++version; clear();
      this.previewRunning = this.working = true; this.updateButtons(); generate.disabled = true;
      controls.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input,select").forEach(node => { node.disabled = true; });
      state.textContent = this.t("preparing");
      try {
        const { source, result } = await this.manager.preview(asset, cloneOptions(profile.options));
        if (this.disposed || panel.closed || token !== version) return;
        for (const [title, bytes] of [[this.t("before"), source], [this.t("after"), result.bytes]] as const) {
          const figure = element("figure"), img = element("img"); img.alt = title;
          const url = URL.createObjectURL(new Blob([bytes])); resultUrls.push(url); img.src = url;
          figure.append(img, element("figcaption", "", `${title} · ${formatSize(bytes.byteLength)}`)); resultArea.append(figure);
        }
        const reduction = Math.max(0, source.byteLength - result.bytes.byteLength);
        state.textContent = `${result.originalWidth} × ${result.originalHeight} → ${result.width} × ${result.height}\n${this.t("savings", { size: formatSize(reduction), percent: (reduction / source.byteLength * 100).toFixed(1) })}${reduction === 0 ? ` · ${this.t("noSavings")}` : ""}`;
        this.message(state.textContent);
      } catch (error) { if (!panel.closed) state.textContent = this.t(error instanceof UserError ? error.code : "error") + `\n${String(error)}`; }
      finally {
        this.previewRunning = this.working = false;
        if (!panel.closed) { generate.disabled = false; controls.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input,select").forEach(node => { node.disabled = node.dataset.locked === "true"; }); }
        if (!this.disposed) { this.renderList(); this.updateButtons(); }
      }
    });
    panel.root.append(generate, state, resultArea); state.textContent = this.t("previewClickHint");
  }
  private async apply(): Promise<void> {
    if (!this.document || this.working || this.manager.busy) return;
    const invalid = this.root.querySelector<HTMLInputElement>("input:invalid"); if (invalid) { invalid.reportValidity(); return; }
    this.working = true; this.updateButtons(); this.releasePreview();
    try {
      // Compression must never rename non-images selected on the auxiliary tab.
      if (this.mode === "compress") this.document.assets.forEach(asset => { if (!isImageExtension(asset.extension)) asset.selected = false; });
      const job = await this.manager.run(this.document, this.mode, this.mode === "compress" ? cloneOptions(this.options) : { ...this.renameOptions }, new Map([...this.perImage].map(([path, profile]) => [path, cloneOptions(profile.options)])));
      const saved = job.items.filter(item => item.state === "completed").reduce((sum, item) => sum + Math.max(0, item.originalSize - (item.resultSize ?? item.originalSize)), 0);
      this.message(`${this.t(job.state)}${this.mode === "compress" ? ` · ${this.t("savings", { size: formatSize(saved), percent: (saved / Math.max(1, job.items.reduce((s, i) => s + i.originalSize, 0)) * 100).toFixed(1) })}` : ""}`);
    } catch (error) { this.error(error); }
    finally { await this.refreshAfterJob(); }
  }
  private async refreshAfterJob(): Promise<void> {
    this.perImage.clear();
    const controller = new AbortController(); this.scanController = controller;
    if (this.disposed) controller.abort();
    try {
      this.pendingScan = scanDocument(this.kernel, this.documentId, undefined, undefined, controller.signal);
      const scanned = await this.pendingScan;
      if (!this.disposed) { this.document = scanned; assignRenamePaths(scanned.assets, scanned.title, this.renameOptions); scanned.assets.forEach(asset => { asset.selected = false; }); }
    } catch { this.document = undefined; this.message(this.t("refreshNeeded")); }
    finally { this.scanController = undefined; this.pendingScan = undefined; this.working = false; if (!this.disposed) { this.renderList(); this.renderHistory(); this.updateButtons(); } }
  }
  private confirmDeleteHistory(ids: string[]): void {
    if (this.working || this.manager.busy) return;
    const selected = new Set(ids), jobs = this.manager.journal.jobs.filter(job => selected.has(job.id));
    if (!jobs.length) return;
    const panel = this.childPanel(this.t("deleteHistoryTitle"), { width: "680px", height: "auto" });
    panel.root.classList.add("syic-delete-history");
    panel.root.append(element("p", "", this.t("deleteHistoryConfirm", { count: jobs.length })));
    const list = element("ul", "syic-delete-list");
    for (const job of jobs.slice(0, 5)) list.append(element("li", "", `${job.documentTitle} · ${new Date(job.created).toLocaleString()}`));
    if (jobs.length > 5) list.append(element("li", "", this.t("moreDeleteJobs", { count: jobs.length - 5 })));
    panel.root.append(list, element("p", "syic-note", this.t("deleteHistoryScope")));
    const estimate = element("p", "syic-delete-estimate", this.t("backupUsageReading"));
    estimate.setAttribute("role", "status"); panel.root.append(estimate);
    const controller = new AbortController(); panel.own(() => controller.abort());
    if (jobs.some(job => job.state === "interrupted" || job.items.some(item => ["applying", "recovery-required"].includes(item.state)))) {
      panel.root.append(element("p", "syic-note", this.t("deleteRecoveryWarning")));
    }
    const actions = element("div", "syic-actions");
    const cancel = this.button(this.t("cancel"), () => panel.destroy());
    const remove = this.button(this.t("confirmDeleteHistory"), async () => {
      if (panel.closed || this.working || this.manager.busy) return;
      panel.destroy(); this.working = this.deletingHistory = true; this.updateButtons(); this.message(this.t("deletingBackups"));
      try { await this.manager.deleteHistory(jobs.map(job => job.id)); this.message(this.t("historyDeleted")); }
      catch (error) { this.error(error); }
      finally { this.working = this.deletingHistory = false; if (!this.disposed) { this.renderHistory(); this.updateButtons(); } }
    });
    remove.disabled = true;
    remove.classList.add("syic-danger"); actions.append(cancel, remove); panel.root.append(actions);
    const showEstimate = (usage?: Map<string, number | undefined>) => {
      if (panel.closed) return;
      estimate.textContent = this.t("deleteSpaceEstimate", { size: this.backupSizeText(totalBackupSize(usage)) });
      remove.disabled = false;
    };
    void estimateHistoryBackups(this.kernel, jobs, controller.signal).then(showEstimate, () => showEstimate());
  }
  private refreshBackupUsage(): void {
    this.backupUsageController?.abort();
    const jobs = this.manager.journal.jobs;
    if (!jobs.length) { this.backupUsageController = undefined; this.backupUsage = undefined; return; }
    const controller = new AbortController(); this.backupUsageController = controller;
    const showUsage = (usage?: Map<string, number | undefined>) => {
      if (controller.signal.aborted) return;
      this.backupUsageController = undefined; this.backupUsage = usage; this.renderHistory();
    };
    void estimateHistoryBackups(this.kernel, jobs, controller.signal).then(showUsage, () => showUsage());
  }
  private backupSizeText(bytes?: number): string {
    return bytes === undefined ? this.t("unknownSize") : formatSize(bytes);
  }
  private renderHistory(): void {
    if (!this.history.querySelector("h3")) {
      const heading = element("div", "syic-history-heading");
      const clear = this.button(this.t("clearHistory"), () => this.confirmDeleteHistory(this.manager.journal.jobs.map(job => job.id)));
      clear.classList.add("syic-clear-history", "syic-danger");
      heading.append(element("h3", "", this.t("history")), this.backupTotal, clear); this.history.append(heading);
    }
    const totalSize = totalBackupSize(this.backupUsage);
    this.backupTotal.hidden = !this.manager.journal.jobs.length;
    this.backupTotal.textContent = totalSize === undefined && this.backupUsageController ? this.t("backupUsageReading")
      : this.t("backupUsageTotal", { size: this.backupSizeText(totalSize) });
    this.history.querySelector<HTMLButtonElement>(".syic-clear-history")!.disabled = this.working || this.manager.busy || !this.manager.journal.jobs.length;
    const visible = new Set(this.manager.journal.jobs.slice(0, this.historyLimit).map(job => job.id));
    for (const [id, entry] of this.historyEntries) if (!visible.has(id)) { entry.details.remove(); this.historyEntries.delete(id); }
    this.history.querySelector(".syic-more-history")?.remove();
    let position = 1;
    for (const job of this.manager.journal.jobs.slice(0, this.historyLimit)) {
      let entry = this.historyEntries.get(job.id);
      if (!entry) {
        const details = element("details"); details.dataset.jobId = job.id;
        details.addEventListener("toggle", () => { if (!this.disposed) this.renderHistory(); });
        entry = { details, key: "" }; this.historyEntries.set(job.id, entry);
      }
      const { details } = entry;
      const key = JSON.stringify([job.created, job.documentTitle, job.kind, job.state, job.deleting, details.open,
        details.open ? job.items.map(item => [item.state, item.oldPath, item.newPath, item.error]) : undefined]);
      if (entry.key !== key) {
        entry.key = key;
        details.replaceChildren(element("summary", "", `${new Date(job.created).toLocaleString()} · ${job.documentTitle} · ${this.t(job.kind === "compress" ? "compress" : "rename")} · ${this.t(job.state)}`));
        if (job.deleting) details.querySelector("summary")!.textContent += ` · ${this.t("deletionPending")}`;
        details.querySelector("summary")!.append(element("span", "syic-history-job-backup"));
        if (details.open) {
        for (const item of job.items) {
          const text = element("div", "syic-job-item", `${this.t(item.state)} · ${item.oldPath}\n${item.operation === "replace-file" ? this.t("inPlaceCompression") : `${job.kind === "compress" ? this.t(item.operation === "document-references" ? "mode-document" : "mode-workspace") + "\n" : ""}→ ${item.newPath || "—"}`}${item.backupDiskPath ? `\n${this.t("backup")}: ${item.backupDiskPath}` : ""}${item.error ? `\n${this.t(item.error)}` : ""}`); details.append(text);
        }
        if (!job.deleting && job.items.some(item => ["completed", "applying", "recovery-required"].includes(item.state))) {
          const restore = this.button(this.t(job.items.some(item => item.operation === "document-references") || (job.items.some(item => item.operation === "replace-file") && job.items.some(item => !item.operation)) ? "restoreTask" : job.items.some(item => item.operation === "replace-file") ? "restoreImage" : "restore"), async () => {
            if (this.working || this.manager.busy) return;
            this.working = true; this.updateButtons();
            try { await this.manager.restore(job); this.message(this.t("restored")); }
            catch (error) { this.error(error); }
            finally { await this.refreshAfterJob(); }
          }); restore.disabled = this.working || this.manager.busy; details.append(restore);
        }
        const remove = this.button(this.t(job.deleting ? "retryDeleteHistory" : "deleteHistory"), () => this.confirmDeleteHistory([job.id]));
        remove.classList.add("syic-danger"); remove.disabled = this.working || this.manager.busy; details.append(remove);
        }
      }
      const backupSize = this.backupUsage?.get(job.id);
      const backup = details.querySelector<HTMLElement>(".syic-history-job-backup")!;
      backup.textContent = backupSize === undefined && this.backupUsageController ? ""
        : ` · ${this.t("backupUsage", { size: this.backupSizeText(backupSize) })}`;
      const anchor = this.history.children[position++];
      if (anchor !== details) this.history.insertBefore(details, anchor || null);
    }
    if (this.manager.journal.jobs.length > this.historyLimit) {
      const more = this.button(this.t("moreHistory"), () => { this.historyLimit += 20; this.renderHistory(); });
      more.classList.add("syic-more-history"); this.history.append(more);
    }
  }
}
