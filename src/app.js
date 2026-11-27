import { createTodo, updateTodo, toggleComplete } from "./todo.js";
import {
  createProject,
  assertUniqueProjectName,
  addTodoToProject,
  removeTodoFromProject,
  removeProject,
  renameProject,
  moveTodo,
} from "./project.js";
import {
  MAX_ATTACHMENTS_PER_TASK,
  MAX_BACKUP_V2_BYTES,
  encodeBase64,
  readProjects,
  saveProjects,
  exportBackup,
  parseBackupBundle,
} from "./storage.js";
import { createStore } from "./store.js";
import {
  collectReferencedAttachmentIds,
  createAttachmentStore,
  garbageCollectAttachments,
} from "./attachments.js";
import { prepareImage as defaultPrepareImage } from "./images.js";
import { syncConfig as defaultSyncConfig } from "./config.js";
import {
  createSyncEngine,
  domainProjectsEqual,
  prepareImportAttachments,
  readOutboxProtectedAttachmentIds,
} from "./sync.js";
import {
  allTasks,
  dateStatus,
  fullDate,
  localDate,
  monthGrid,
  monthLabel,
  prettyDate,
  selectTasks,
  shiftDay,
  shiftDayByMonth,
  shiftMonth,
  weekEdge,
} from "./views.js";
import {
  createThumbStrip,
  el,
  fillProjects,
  hydrateIcons,
  renderBrief,
  renderCalendar,
  renderEditorThumbs,
  renderNavigation,
  renderTasks,
  renderWeek,
} from "./ui.js";

const defaultLoadSyncDialogs = () =>
  import(/* webpackChunkName: "sync-ui" */ "./sync-dialogs.js");

export function mountApp({
  storage,
  now = () => new Date(),
  attachments,
  prepareImage = defaultPrepareImage,
  syncConfig = defaultSyncConfig(),
  sync = null,
  auth = null,
  loadSyncDialogsModule = defaultLoadSyncDialogs,
  setTimeout: scheduleTimeout = (fn, ms) => window.setTimeout(fn, ms),
  clearTimeout: cancelTimeout = (id) => window.clearTimeout(id),
} = {}) {
  const hasSyncConfig = Boolean(
    syncConfig &&
      typeof syncConfig.url === "string" &&
      syncConfig.url.trim() &&
      typeof syncConfig.anonKey === "string" &&
      syncConfig.anonKey.trim(),
  );
  const $ = (selector) => document.querySelector(selector);
  const effectiveStorage = storage ?? window.localStorage;
  const initial = readProjects(storage);
  let syncEngine = null;
  const store = createStore(initial.projects, {
    save: (projects, meta) => {
      if (syncEngine) {
        if (meta?.origin === "sync") {
          return syncEngine.persistSyncLedger(projects);
        }
        return syncEngine.persistLocalLedger(projects, meta);
      }
      return saveProjects(projects, storage);
    },
    blocked: initial.blocked,
  });
  const attachmentStore = attachments ?? createAttachmentStore();
  const objectUrls = new Map();
  const pendingUrlLoads = new Map();
  const pendingRemoteDownloads = new Map();
  const knownMissingAttachments = new Set();
  const urlApi = () =>
    typeof window.URL?.createObjectURL === "function"
      ? window.URL
      : globalThis.URL;
  const createBlobUrl = (blob) => urlApi().createObjectURL(blob);
  const revokeBlobUrl = (url) => {
    if (!url) return;
    try {
      urlApi().revokeObjectURL(url);
    } catch {}
  };
  const state = {
    view: "today",
    projectId: store.projects[0].id,
    query: "",
    priority: "",
    status: "",
    filterProject: "",
    due: "",
    sort: "due",
    day: "",
  };
  const expanded = new Set();
  const listeners = [];
  const on = (target, event, listener) => {
    target.addEventListener(event, listener);
    listeners.push(() => target.removeEventListener(event, listener));
  };
  let editingId = null,
    renamingId = null,
    focusingId = null,
    confirmCallback = null;
  let editorDraft = [];
  const editorPendingIds = new Set();
  let editorSessionToken = 0;
  let editorSaved = false;
  let editorBusyCount = 0;
  let viewerState = null;
  let exporting = false;
  let destroyed = false;
  let signInSending = false;
  let signInSentMessage = "";
  let signInFormError = "";
  let signInDraftEmail = "";
  let signInCooldownUntil = 0;
  let signInCooldownTimer = null;
  let lastSyncSectionMode = null;
  let lastIndicatorLabel = "";
  let lastNotifiedAuthError = null;
  let activeMergeRequest = null;
  let syncDialogs = null;
  let syncDialogsPromise = null;
  // R3-C-03: after a failed background preload, wait for a user action or `online` before retrying.
  let syncDialogsPreloadFailed = false;
  let syncStatusUnsub = null;
  let syncMergeUnsub = null;
  let authChangeUnsub = null;
  let lastAuthUserId = auth?.getUser?.()?.id ?? null;
  let lastSyncUserId = null;
  let lastSyncPhase = null;
  const recoveryRaw = initial.raw;
  let storageBlocked = initial.blocked;
  let externalConflict = false,
    storageError = initial.error;
  let pendingImport = 0;
  let importInFlight = false;
  let weekStart = null;
  let calendarMonth = null;
  let calendarActiveDay = null;
  let captureDateIsDefault = true;
  const activeCalendarMonth = () => calendarMonth ?? localDate(now()).slice(0, 7);
  const returnFocus = new WeakMap();
  const findTask = (id) =>
    allTasks(store.projects).find(({ todo }) => todo.id === id);
  const activeProject = () =>
    store.projects.find((project) => project.id === state.projectId) ||
    store.projects[0];
  const getActiveSyncUserId = () => syncEngine?.getActiveUserId?.() ?? null;
  const isSignedIn = () => Boolean(auth?.getUser?.() || getActiveSyncUserId());
  const canDownloadRemoteImages = () =>
    Boolean(getActiveSyncUserId() && !syncEngine?.getPendingMerge?.());

  const IMAGE_DOWNLOADING_MESSAGE = "Downloading image…";
  const IMAGE_OFFLINE_MESSAGE = "Image will download when you're online.";
  const IMAGE_MISSING_MESSAGE = "Image not on this device";
  const SYNC_CONTROLS_LOAD_ERROR =
    "Couldn't load sync controls. Reload the page.";
  const getCachedUrl = (id) => objectUrls.get(id) || null;
  function collectActiveAttachmentIds() {
    const active = new Set();
    document
      .querySelectorAll("#tasks [data-attachment-id]")
      .forEach((node) => active.add(node.dataset.attachmentId));
    if ($("#task-dialog")?.open) {
      for (const item of editorDraft) active.add(item.id);
    }
    if ($("#focus-dialog")?.open) {
      document
        .querySelectorAll("#focus-attachments [data-attachment-id]")
        .forEach((node) => active.add(node.dataset.attachmentId));
    }
    return active;
  }
  function pruneObjectUrls() {
    const active = collectActiveAttachmentIds();
    for (const [id, url] of objectUrls.entries()) {
      if (!active.has(id)) {
        revokeBlobUrl(url);
        objectUrls.delete(id);
      }
    }
  }
  function cacheBlobUrl(id, blob) {
    if (destroyed || !blob) return null;
    if (!objectUrls.has(id)) {
      objectUrls.set(id, createBlobUrl(blob));
    }
    return objectUrls.get(id);
  }
  function downloadAttachmentOnce(id) {
    if (knownMissingAttachments.has(id)) {
      return Promise.resolve({ blob: null, offline: false, retryable: false });
    }
    if (pendingRemoteDownloads.has(id)) {
      return pendingRemoteDownloads.get(id);
    }
    const userId = getActiveSyncUserId();
    const noteKnownMissing = () => {
      if (
        !destroyed &&
        userId &&
        getActiveSyncUserId() === userId &&
        !syncEngine?.getPendingMerge?.()
      ) {
        knownMissingAttachments.add(id);
      }
    };
    const request = syncEngine
      .ensureAttachment(id)
      .then((blob) => {
        if (!blob) {
          noteKnownMissing();
          return { blob: null, offline: false, retryable: false };
        }
        return { blob, offline: false, retryable: false };
      })
      .catch((err) => {
        const code = err?.code;
        if (code === "invalid_data") {
          noteKnownMissing();
          return { blob: null, offline: false, retryable: false };
        }
        const offline = code === "offline";
        const retryable =
          offline || code === "transient" || code === "access_denied";
        return { blob: null, offline, retryable };
      })
      .finally(() => {
        pendingRemoteDownloads.delete(id);
      });
    pendingRemoteDownloads.set(id, request);
    return request;
  }
  async function resolveThumbnailUrl(id, { onDownloading } = {}) {
    if (objectUrls.has(id)) {
      return { url: objectUrls.get(id), offline: false, retryable: false };
    }
    if (pendingRemoteDownloads.has(id)) {
      onDownloading?.();
      const result = await pendingRemoteDownloads.get(id);
      return {
        url: cacheBlobUrl(id, result?.blob),
        offline: Boolean(result?.offline),
        retryable: Boolean(result?.retryable),
      };
    }
    let load = pendingUrlLoads.get(id);
    if (!load) {
      load = attachmentStore
        .get(id)
        .catch(() => null)
        .finally(() => {
          pendingUrlLoads.delete(id);
        });
      pendingUrlLoads.set(id, load);
    }
    const localBlob = await load;
    if (destroyed) {
      return { url: null, offline: false, retryable: false };
    }
    if (localBlob) {
      knownMissingAttachments.delete(id);
      return {
        url: cacheBlobUrl(id, localBlob),
        offline: false,
        retryable: false,
      };
    }
    if (!canDownloadRemoteImages() || knownMissingAttachments.has(id)) {
      return { url: null, offline: false, retryable: false };
    }
    onDownloading?.();
    const result = await downloadAttachmentOnce(id);
    return {
      url: cacheBlobUrl(id, result?.blob),
      offline: Boolean(result?.offline),
      retryable: Boolean(result?.retryable),
    };
  }
  function hydrateThumbnails(container) {
    if (!container) return;
    const buttons = [
      ...container.querySelectorAll('.thumb-button[data-thumb-state="pending"]'),
    ];
    for (const button of buttons) {
      const id = button.dataset.attachmentId;
      const alt = button.dataset.alt || "";
      resolveThumbnailUrl(id, {
        onDownloading() {
          if (destroyed || !button.isConnected) return;
          button.classList.remove("is-missing");
          button.classList.add("is-downloading");
          delete button.dataset.thumbOffline;
          delete button.dataset.thumbRetry;
          button.dataset.thumbState = "downloading";
          button.replaceChildren(
            el("span", "thumb-status", IMAGE_DOWNLOADING_MESSAGE),
          );
        },
      }).then(({ url, offline, retryable }) => {
        if (destroyed || !button.isConnected) {
          pruneObjectUrls();
          return;
        }
        button.classList.remove("is-downloading");
        if (url) {
          const img = el("img", "thumb-img");
          img.src = url;
          img.alt = alt;
          img.loading = "lazy";
          img.decoding = "async";
          button.classList.remove("is-missing");
          delete button.dataset.thumbOffline;
          delete button.dataset.thumbRetry;
          button.dataset.thumbState = "loaded";
          button.replaceChildren(img);
        } else {
          button.classList.add("is-missing");
          button.dataset.thumbState = "missing";
          if (offline) {
            button.dataset.thumbOffline = "true";
          } else {
            delete button.dataset.thumbOffline;
          }
          if (retryable) {
            button.dataset.thumbRetry = "true";
          } else {
            delete button.dataset.thumbRetry;
          }
          button.replaceChildren(
            el(
              "span",
              "thumb-missing",
              offline ? IMAGE_OFFLINE_MESSAGE : IMAGE_MISSING_MESSAGE,
            ),
          );
        }
      });
    }
  }
  function retryPendingImages() {
    if (destroyed || !canDownloadRemoteImages()) return;
    for (const selector of [
      "#tasks",
      "#focus-attachments",
      "#edit-images-list",
    ]) {
      const container = $(selector);
      const buttons = container?.querySelectorAll(
        '.thumb-button[data-thumb-retry="true"]',
      );
      if (!buttons?.length) continue;
      for (const button of buttons) {
        delete button.dataset.thumbOffline;
        delete button.dataset.thumbRetry;
        button.dataset.thumbState = "pending";
      }
      hydrateThumbnails(container);
    }
    if ($("#image-dialog")?.open && viewerState?.retryableMissing) {
      renderViewerSlide();
    }
  }
  function editorUnavailableReason() {
    if (storageBlocked)
      return "Images can't be added until saved data is recovered.";
    if (externalConflict)
      return "This ledger changed in another tab. Reload before adding images.";
    if (!attachmentStore.available)
      return "Images can't be saved in this browser window.";
    return "";
  }
  function updateEditorAttachmentAvailability() {
    const reason = editorUnavailableReason();
    const unavailable = Boolean(reason);
    $("#edit-add-images").disabled = unavailable;
    $("#edit-images-input").disabled = unavailable;
    $("#edit-images-unavailable").textContent = reason;
    $("#edit-images-unavailable").hidden = !unavailable;
  }
  function setEditorImageErrors(messages) {
    const container = $("#edit-images-errors");
    container.replaceChildren();
    container.hidden = messages.length === 0;
    for (const message of messages) {
      container.append(el("p", "", message));
    }
  }
  function renderEditorAttachments() {
    const count = editorDraft.length;
    $("#editor-attachments-count").textContent = count
      ? `${count} of ${MAX_ATTACHMENTS_PER_TASK}`
      : "";
    renderEditorThumbs($("#edit-images-list"), editorDraft, {
      taskTitle: $("#edit-title").value || findTask(editingId)?.todo.title || "",
      getCachedUrl,
    });
    hydrateThumbnails($("#edit-images-list"));
    pruneObjectUrls();
  }
  async function addEditorFiles(rawFiles) {
    const files = [...(rawFiles || [])].filter(Boolean);
    if (!files.length || !$("#task-dialog").open) return;
    const unavailableReason = editorUnavailableReason();
    if (unavailableReason) {
      setEditorImageErrors([unavailableReason]);
      return;
    }
    const token = editorSessionToken;
    setEditorImageErrors([]);
    editorBusyCount += 1;
    $("#edit-images-status").textContent =
      files.length > 1 ? "Adding images…" : "Adding image…";
    $("#edit-images-status").hidden = false;
    const submitBtn = $('#task-form button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    const errors = [];
    let capWarned = false;
    try {
      for (const file of files) {
        if (destroyed || token !== editorSessionToken) break;
        if (editorDraft.length >= MAX_ATTACHMENTS_PER_TASK) {
          if (!capWarned) {
            errors.push(
              `You can attach up to ${MAX_ATTACHMENTS_PER_TASK} images per task.`,
            );
            capWarned = true;
          }
          break;
        }
        try {
          const prepared = await prepareImage(file);
          if (destroyed || token !== editorSessionToken) break;
          if (editorDraft.length >= MAX_ATTACHMENTS_PER_TASK) {
            if (!capWarned) {
              errors.push(
                `You can attach up to ${MAX_ATTACHMENTS_PER_TASK} images per task.`,
              );
              capWarned = true;
            }
            break;
          }
          const newId = crypto.randomUUID();
          await attachmentStore.put(newId, prepared.blob);
          if (destroyed || token !== editorSessionToken) {
            await attachmentStore.delete(newId).catch(() => {});
            break;
          }
          editorPendingIds.add(newId);
          const safeName =
            typeof prepared.name === "string"
              ? prepared.name.slice(0, 120)
              : "";
          editorDraft.push({
            id: newId,
            type: prepared.type,
            width: prepared.width,
            height: prepared.height,
            size: prepared.size,
            name: safeName,
            createdAt: now().toISOString(),
          });
          renderEditorAttachments();
        } catch (err) {
          if (
            err?.name === "QuotaExceededError" ||
            err?.code === 22 ||
            err?.code === 1014
          ) {
            errors.push(
              "Not enough browser storage for this image. Remove some images or export a backup.",
            );
          } else {
            const detail = err?.message || "This image could not be read.";
            errors.push(
              files.length > 1 && file?.name
                ? `${file.name}: ${detail}`
                : detail,
            );
          }
        }
      }
    } finally {
      editorBusyCount = Math.max(0, editorBusyCount - 1);
      if (!destroyed && token === editorSessionToken) {
        if (editorBusyCount === 0) {
          $("#edit-images-status").textContent = "";
          $("#edit-images-status").hidden = true;
          if (submitBtn) submitBtn.disabled = false;
        }
        setEditorImageErrors(errors);
        updateEditorAttachmentAvailability();
      }
    }
  }
  async function renderViewerSlide() {
    if (!viewerState) return;
    const { items, index, taskTitle } = viewerState;
    const item = items[index];
    if (!item) return;
    const loadToken = ++viewerState.loadToken;
    viewerState.retryableMissing = false;
    $("#image-dialog-title").textContent = taskTitle || "Image";
    $("#image-dialog-counter").textContent = `${index + 1} of ${items.length}`;
    $("#image-dialog-name").textContent = item.name || "";
    $("#image-dialog-prev").disabled = index <= 0;
    $("#image-dialog-next").disabled = index >= items.length - 1;
    const img = $("#image-dialog-img");
    const missing = $("#image-dialog-missing");
    if (viewerState.objectUrl) {
      revokeBlobUrl(viewerState.objectUrl);
      viewerState.objectUrl = null;
    }
    img.removeAttribute("src");
    img.hidden = true;
    missing.hidden = true;
    let blob = null;
    let offline = false;
    let retryable = false;
    try {
      blob = await attachmentStore.get(item.id);
    } catch {
      blob = null;
    }
    if (destroyed || !viewerState || viewerState.loadToken !== loadToken) return;
    if (blob) {
      knownMissingAttachments.delete(item.id);
    } else if (canDownloadRemoteImages() && !knownMissingAttachments.has(item.id)) {
      missing.textContent = IMAGE_DOWNLOADING_MESSAGE;
      missing.hidden = false;
      const result = await downloadAttachmentOnce(item.id);
      if (destroyed || !viewerState || viewerState.loadToken !== loadToken) return;
      blob = result.blob;
      offline = Boolean(result.offline);
      retryable = Boolean(result.retryable);
    }
    if (blob) {
      const url = createBlobUrl(blob);
      viewerState.objectUrl = url;
      viewerState.retryableMissing = false;
      img.alt = `Image ${index + 1} for ${taskTitle || "task"}`;
      img.src = url;
      img.hidden = false;
      missing.hidden = true;
    } else {
      viewerState.retryableMissing = Boolean(retryable);
      img.hidden = true;
      missing.textContent = offline
        ? IMAGE_OFFLINE_MESSAGE
        : IMAGE_MISSING_MESSAGE;
      missing.hidden = false;
    }
  }
  function openImageViewer(items, startIndex, taskTitle, trigger) {
    if (!Array.isArray(items) || !items.length) return;
    if (viewerState?.objectUrl) {
      revokeBlobUrl(viewerState.objectUrl);
    }
    viewerState = {
      items: structuredClone(items),
      index: Math.max(0, Math.min(startIndex, items.length - 1)),
      taskTitle: taskTitle || "",
      trigger: trigger || document.activeElement,
      objectUrl: null,
      loadToken: 0,
      retryableMissing: false,
    };
    const dialog = $("#image-dialog");
    if (!dialog.open) dialog.showModal();
    $("#image-dialog-close").focus();
    renderViewerSlide();
  }
  async function buildLocalBackupFile() {
    const files = {};
    let missingImagesCount = 0;
    const canRead = await attachmentStore.checkAvailable();
    const seen = new Set();
    for (const { todo } of allTasks(store.projects)) {
      for (const att of todo.attachments || []) {
        if (seen.has(att.id)) continue;
        seen.add(att.id);
        if (!canRead) {
          missingImagesCount += 1;
          continue;
        }
        const blob = await attachmentStore.get(att.id);
        if (!blob) {
          missingImagesCount += 1;
          continue;
        }
        const buffer = await blob.arrayBuffer();
        files[att.id] = {
          type: blob.type || att.type,
          data: encodeBase64(new Uint8Array(buffer)),
        };
      }
    }
    return {
      json: exportBackup(store.projects, files),
      filename: `ledger-${localDate(now())}.json`,
      missingImagesCount,
    };
  }
  async function handleExport() {
    if (exporting) return;
    exporting = true;
    const exportBtn = document.querySelector('[data-action="export"]');
    const status = $("#data-status");
    error("#data-error", "");
    if (exportBtn) exportBtn.disabled = true;
    status.textContent = "Preparing backup…";
    status.hidden = false;
    try {
      const backup = await buildLocalBackupFile();
      if (!destroyed) {
        download(backup.json, backup.filename);
      }
    } catch (err) {
      if (!destroyed) {
        error(
          "#data-error",
          err?.message || "Could not prepare backup.",
        );
      }
    } finally {
      exporting = false;
      if (!destroyed) {
        if (exportBtn) exportBtn.disabled = false;
        status.textContent = "";
        status.hidden = true;
      }
    }
  }

  function error(id, message) {
    const node = $(id);
    node.textContent = message || "";
    node.hidden = !message;
  }
  function restoreFocus(anchor) {
    if (document.querySelector("dialog[open]")) return;
    if (anchor?.isConnected) {
      anchor.focus();
      return;
    }
    if (anchor?.dataset?.taskId) {
      const replacement = [...document.querySelectorAll("[data-task-id]")].find(
        (node) =>
          node.tagName === "BUTTON" &&
          node.dataset.taskId === anchor.dataset.taskId &&
          node.dataset.action === anchor.dataset.action,
      );
      if (replacement) {
        replacement.focus();
        return;
      }
    }
    $("#capture-title").focus();
  }
  function openDialog(id, focus) {
    const trigger = document.activeElement;
    document
      .querySelectorAll("dialog[open]")
      .forEach((dialog) => dialog.close());
    const dialog = $(id);
    returnFocus.set(dialog, trigger);
    dialog.showModal();
    if (focus) $(focus).focus();
  }
  function notify(message) {
    $("#toast").hidden = false;
    $("#toast-message").textContent = message;
    $("#undo").hidden = !store.undoAvailable;
    $("#undo-lifetime").hidden = !store.undoAvailable;
    $("#announcement").textContent = message;
  }
  function warning() {
    const node = $("#storage-warning");
    node.hidden = !storageError;
    node.replaceChildren();
    if (storageError) {
      node.append(document.createTextNode(`${storageError} `));
      const button = el(
        "button",
        "",
        externalConflict ? "Reload latest ledger" : "Open backup & recovery",
      );
      button.dataset.action = externalConflict ? "reload" : "settings";
      node.append(button);
    }
    $("#export-recovery").hidden = recoveryRaw === null || !initial.blocked;
  }
  function mutate(label, callback) {
    if (externalConflict)
      throw new Error(
        "This ledger changed in another tab. Export a backup, then reload before making changes.",
      );
    try {
      const result = store.mutate(label, callback);
      storageError = null;
      draw();
      notify(label);
      return result;
    } catch (err) {
      if (/save|recover|another tab/i.test(err.message)) {
        storageError = err.message;
        warning();
      }
      throw err;
    }
  }
  function captureContext() {
    const date = $("#capture-date").value;
    const project = store.projects.find(
      (project) => project.id === $("#capture-project").value,
    );
    $("#capture-context").textContent =
      `${project?.name || "Choose a project"} · ${date ? (date === localDate(now()) ? "Due today" : `Due ${prettyDate(date)}`) : "No due date"} · Enter to add`;
  }
  function resetFilters() {
    Object.assign(state, {
      query: "",
      priority: "",
      status: "",
      filterProject: "",
      due: "",
      day: "",
    });
    $("#search").value = "";
    ["priority", "status", "project", "due"].forEach(
      (key) => ($(`#filter-${key}`).value = ""),
    );
  }
  function navigate(view, projectId) {
    state.view = view;
    weekStart = null;
    calendarMonth = null;
    calendarActiveDay = null;
    $("#week-days").scrollLeft = 0;
    if (projectId) state.projectId = projectId;
    resetFilters();
    expanded.clear();
    $("#capture-date").value =
      view === "today" || view === "calendar" ? localDate(now()) : "";
    captureDateIsDefault = true;
    fillProjects($("#capture-project"), store.projects, activeProject().id);
    const drawer = $("#navigation-dialog");
    if (drawer.open) drawer.close();
    draw();
    $("#view-title").setAttribute("tabindex", "-1");
    $("#view-title").focus();
  }
  function selectCalendarDay(iso) {
    state.day = iso;
    calendarActiveDay = iso;
    if (iso.slice(0, 7) !== activeCalendarMonth())
      calendarMonth = iso.slice(0, 7);
    $("#capture-date").value = iso;
    captureDateIsDefault = true;
    draw();
    const selected = $(`#calendar-grid [data-day="${iso}"]`);
    selected?.focus({ preventScroll: true });
  }
  function drawWeek() {
    const today = now();
    renderWeek($("#week-days"), $("#week-range"), store.projects, state.day, weekStart ?? today, today);
  }
  function draw() {
    if (!store.projects.some((project) => project.id === state.projectId))
      state.projectId = store.projects[0].id;
    renderNavigation($("#desktop-sidebar"), store.projects, state, now());
    renderNavigation($("#mobile-sidebar"), store.projects, state, now());
    const isCalendar = state.view === "calendar";
    const title = {
      today: "Today",
      upcoming: "Upcoming",
      calendar: "Calendar",
      all: "All Tasks",
      completed: "Completed",
      project: activeProject().name,
    }[state.view];
    $("#view-title").textContent =
      state.day && !isCalendar ? prettyDate(state.day) : title;
    const project = activeProject(),
      projectDone = project.todos.filter((todo) => todo.completed).length;
    const summary = {
      today: "A fresh page. A clear next step.",
      upcoming: "A little perspective on what lies ahead.",
      calendar: "A month at a glance.",
      all: "Everything you’ve set your mind to.",
      completed: "Finished, filed, and off your mind.",
      project: `${project.todos.length - projectDone} remaining · ${projectDone} completed${project.todos.length ? ` · ${Math.round((projectDone / project.todos.length) * 100)}% complete` : ""}`,
    };
    $("#view-summary").textContent =
      state.day && !isCalendar
        ? "Open tasks due on this day, across your projects."
        : summary[state.view];
    $("#project-actions").hidden = state.view !== "project";
    $("#daily-brief").hidden = state.view !== "today" || Boolean(state.day);
    if (!$("#daily-brief").hidden)
      renderBrief($("#daily-brief"), store.projects, now());
    $("#week").hidden =
      isCalendar || (!["today", "upcoming"].includes(state.view) && !state.day);
    if (!$("#week").hidden)
      drawWeek();
    $("#calendar").hidden = !isCalendar;
    $("#filter-due").disabled = isCalendar;
    $("#filter-due-label").textContent = isCalendar
      ? "Due date (unavailable — grid is the date axis)"
      : "Due date";
    $("#clear-day").textContent = isCalendar
      ? "Clear selection"
      : "Show full view";
    fillProjects(
      $("#capture-project"),
      store.projects,
      $("#capture-project").value || project.id,
    );
    fillProjects(
      $("#filter-project"),
      store.projects,
      state.filterProject,
      true,
    );
    captureContext();
    renderResults();
    const tasks = allTasks(store.projects),
      done = tasks.filter(({ todo }) => todo.completed).length;
    $("#footer-progress").textContent =
      `${done} of ${tasks.length} complete · ${tasks.length - done} remaining`;
    warning();
  }
  function renderResults() {
    const today = localDate(now());
    if (state.view === "calendar") {
      const filterOptions = {
        projectId: state.filterProject,
        query: state.query,
        priority: state.priority,
        status: state.status,
      };
      const grid = monthGrid(
        store.projects,
        activeCalendarMonth(),
        filterOptions,
        today,
      );
      const heading = monthLabel(grid.month);
      if ($("#calendar-month").textContent !== heading)
        $("#calendar-month").textContent = heading;
      renderCalendar($("#calendar-grid"), grid, state.day, {
        activeDay: calendarActiveDay || "",
      });
      const count = [
        state.priority,
        state.status,
        state.filterProject,
      ].filter(Boolean).length;
      $("#filter-count").textContent = count ? String(count) : "";
      $("#filter-toggle").setAttribute(
        "aria-label",
        `Filters${count ? `, ${count} active` : ""}`,
      );
      const hasFilters = Boolean(
        state.query || state.priority || state.status || state.filterProject,
      );
      if (state.day) {
        let cell = grid.weeks.flat().find((c) => c.date === state.day);
        if (!cell) {
          const dayGrid = monthGrid(
            store.projects,
            state.day.slice(0, 7),
            filterOptions,
            today,
          );
          cell = dayGrid.weeks.flat().find((c) => c.date === state.day);
        }
        const rows = cell ? [...cell.open, ...cell.done] : [];
        $("#calendar-day-heading").textContent = fullDate(state.day);
        $("#calendar-day-heading").hidden = false;
        renderTasks($("#tasks"), rows, state, expanded, today, {
          getCachedUrl,
        });
        hydrateThumbnails($("#tasks"));
        pruneObjectUrls();
        $("#clear-day").hidden = false;
        $("#result-count").textContent =
          `${rows.length} ${rows.length === 1 ? "task" : "tasks"}${state.query ? " matching your search" : " on this day"}`;
      } else {
        $("#calendar-day-heading").hidden = true;
        $("#clear-day").hidden = true;
        const monthTotal = grid.weeks
          .flat()
          .filter((c) => c.inMonth)
          .reduce((sum, c) => sum + c.open.length + c.done.length, 0);
        if (hasFilters && monthTotal === 0) {
          renderTasks($("#tasks"), [], state, expanded, today, {
            getCachedUrl,
          });
          pruneObjectUrls();
          $("#result-count").textContent =
            `0 tasks${state.query ? " matching your search" : " matching filters"}`;
        } else {
          $("#tasks").replaceChildren();
          pruneObjectUrls();
          $("#result-count").textContent =
            `${monthTotal} ${monthTotal === 1 ? "task" : "tasks"} in ${heading} · Select a day for details`;
        }
      }
      return;
    }
    $("#calendar-day-heading").hidden = true;
    const matching = selectTasks(
      store.projects,
      {
        ...state,
        projectId:
          state.view === "project" ? state.projectId : state.filterProject,
        status: state.status,
      },
      today,
    );
    const rows = matching.filter(
      ({ todo, project }) =>
        (!state.day || !todo.completed) &&
        (!state.filterProject || project.id === state.filterProject),
    );
    renderTasks($("#tasks"), rows, state, expanded, today, { getCachedUrl });
    hydrateThumbnails($("#tasks"));
    pruneObjectUrls();
    const count = [
      state.priority,
      state.status,
      state.filterProject,
      state.due,
    ].filter(Boolean).length;
    $("#filter-count").textContent = count ? String(count) : "";
    $("#filter-toggle").setAttribute(
      "aria-label",
      `Filters${count ? `, ${count} active` : ""}`,
    );
    $("#clear-day").hidden = !state.day;
    $("#result-count").textContent =
      `${rows.length} ${rows.length === 1 ? "task" : "tasks"}${state.query ? " matching your search" : state.day ? " on this day" : " in this view"}`;
  }
  function taskEditor(id) {
    const row = findTask(id);
    if (!row) return;
    editingId = id;
    editorSessionToken += 1;
    editorSaved = false;
    editorBusyCount = 0;
    editorDraft = structuredClone(row.todo.attachments || []);
    editorPendingIds.clear();
    const form = $("#task-form");
    form.reset();
    const submitBtn = $('#task-form button[type="submit"]');
    if (submitBtn) submitBtn.disabled = false;
    fillProjects($("#edit-project"), store.projects, row.project.id);
    const todo = row.todo;
    for (const key of ["title", "description", "dueDate", "priority"])
      form.elements[key].value = todo[key] || "";
    $("#task-dialog-title").textContent = "A closer look.";
    $("#delete-task").hidden = !id;
    error("#task-error", "");
    setEditorImageErrors([]);
    $("#edit-images-status").textContent = "";
    $("#edit-images-status").hidden = true;
    $("#edit-images-input").value = "";
    $("#edit-title").removeAttribute("aria-invalid");
    updateEditorAttachmentAvailability();
    openDialog("#task-dialog", "#edit-title");
    renderEditorAttachments();
  }
  function projectEditor(id) {
    renamingId = id || null;
    $("#project-dialog-title").textContent = id
      ? "Rename project"
      : "A new project.";
    $("#project-name").value = id ? activeProject().name : "";
    $("#project-name").removeAttribute("aria-invalid");
    error("#project-error", "");
    openDialog("#project-dialog", "#project-name");
  }
  function confirm(title, copy, label, callback) {
    $("#confirm-title").textContent = title;
    $("#confirm-copy").textContent = copy;
    $("#confirm-action").textContent = label;
    confirmCallback = callback;
    error("#confirm-error", "");
    openDialog("#confirm-dialog");
  }
  function undo() {
    if (externalConflict) {
      notify("Reload the latest ledger before undoing.");
      return;
    }
    try {
      const label = store.undo();
      if (label) {
        storageError = null;
        draw();
        notify(`Undone: ${label.charAt(0).toLowerCase() + label.slice(1)}`);
        $("#capture-title").focus();
      }
    } catch (err) {
      storageError = err.message;
      warning();
      notify(err.message);
    }
  }
  function download(text, name) {
    const api = urlApi();
    const url = api.createObjectURL(
      new Blob([text], { type: "application/json" }),
    );
    const anchor = el("a");
    anchor.href = url;
    anchor.download = name;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => {
      try {
        api.revokeObjectURL(url);
      } catch {}
    }, 1000);
  }
  const isInSignInCooldown = () => signInCooldownUntil > now().getTime();
  function updateSyncIndicator() {
    const indicator = $("#sync-indicator");
    if (!indicator) return;
    if (!isSignedIn()) {
      indicator.hidden = true;
      indicator.dataset.syncState = "idle";
      lastIndicatorLabel = "";
      return;
    }
    const status = syncEngine?.getStatus?.() ?? {};
    const waiting = status.waiting ?? 0;
    const pendingMerge =
      syncEngine?.getPendingMerge?.() ?? activeMergeRequest;

    let stateKey;
    let fullLabel;
    let shortLabel;
    if (pendingMerge) {
      stateKey = "choice";
      fullLabel = "Needs your choice";
      shortLabel = "Needs choice";
    } else if (status.phase === "error") {
      stateKey = "error";
      fullLabel = `Error · ${status.reason || "Sync couldn't finish"}`;
      shortLabel = "Error";
    } else if (status.phase === "offline") {
      stateKey = "offline";
      fullLabel = `Offline · ${waiting} waiting`;
      shortLabel = `Offline · ${waiting}`;
    } else if (status.phase === "syncing") {
      stateKey = "syncing";
      fullLabel = "Syncing…";
      shortLabel = "Syncing…";
    } else {
      stateKey = "synced";
      fullLabel = "Synced";
      shortLabel = "Synced";
    }

    indicator.hidden = false;
    indicator.dataset.syncState = stateKey;
    indicator.setAttribute("aria-label", fullLabel);
    indicator.title = fullLabel;

    const textEl = $("#sync-indicator-text");
    if (textEl) textEl.textContent = shortLabel;

    const liveLabel = $("#sync-indicator-label");
    if (liveLabel && fullLabel !== lastIndicatorLabel) {
      liveLabel.textContent = fullLabel;
      lastIndicatorLabel = fullLabel;
    }
  }
  function showSyncDialogsLoadError() {
    if (destroyed || !isSignedIn()) return;
    const statusEl = $("#sync-status");
    const controls = $("#sync-controls");
    if (statusEl) {
      statusEl.textContent = SYNC_CONTROLS_LOAD_ERROR;
    }
    if (controls) {
      delete controls.dataset.syncSectionMode;
      controls.hidden = true;
      controls.replaceChildren();
    }
    lastSyncSectionMode = "load-error";
  }
  function renderSyncSection() {
    const statusEl = $("#sync-status");
    const controls = $("#sync-controls");
    if (!statusEl) return;
    if (!auth) {
      statusEl.textContent = hasSyncConfig
        ? "Sign-in will be available in a future update."
        : "Sync isn't set up in this build.";
      if (controls) {
        delete controls.dataset.syncSectionMode;
        controls.hidden = true;
        controls.replaceChildren();
      }
      lastSyncSectionMode = hasSyncConfig ? "legacy" : "unconfigured";
      return;
    }
    if (!controls) return;
    const user = auth.getUser();
    if (!user) {
      statusEl.textContent =
        "Sign in with an email link to sync your tasks across devices.";
      controls.hidden = false;
      const errorText = signInFormError || auth.getError?.() || "";
      const disabled = signInSending || isInSignInCooldown();
      if (lastSyncSectionMode === "signed-out" && $("#sync-signin-form")) {
        const submitButton = $("#sync-signin-submit");
        if (submitButton) submitButton.disabled = disabled;
        const statusNote = $("#sync-form-status");
        if (statusNote) {
          statusNote.textContent = signInSentMessage;
          statusNote.hidden = !signInSentMessage;
        }
        error("#sync-form-error", errorText);
        return;
      }
      delete controls.dataset.syncSectionMode;
      lastSyncSectionMode = "signed-out";

      const form = el("form", "sync-signin-form");
      form.id = "sync-signin-form";
      form.noValidate = true;

      const label = el("label", "", "Email");
      label.htmlFor = "sync-email";

      const emailInput = el("input");
      emailInput.id = "sync-email";
      emailInput.name = "email";
      emailInput.type = "email";
      emailInput.autocomplete = "email";
      emailInput.placeholder = "you@example.com";
      emailInput.value = signInDraftEmail;
      emailInput.setAttribute("aria-describedby", "sync-form-error");
      label.append(emailInput);

      const submitButton = el(
        "button",
        "button primary",
        "Email me a sign-in link",
      );
      submitButton.type = "submit";
      submitButton.id = "sync-signin-submit";
      submitButton.disabled = disabled;

      const buttonRow = el("div", "button-row");
      buttonRow.append(submitButton);

      const statusNote = el("p", "small muted", signInSentMessage);
      statusNote.id = "sync-form-status";
      statusNote.hidden = !signInSentMessage;
      statusNote.setAttribute("role", "status");
      statusNote.setAttribute("aria-live", "polite");

      const errorNote = el("p", "form-error", errorText);
      errorNote.id = "sync-form-error";
      errorNote.hidden = !errorText;
      errorNote.setAttribute("role", "alert");

      form.append(label, buttonRow, statusNote, errorNote);
      controls.replaceChildren(form);
      return;
    }

    if (syncDialogs) {
      lastSyncSectionMode = syncDialogs.renderSignedInSection(
        statusEl,
        controls,
        user,
      );
    } else {
      preloadSyncDialogs();
    }
  }
  function clearSignInCooldown() {
    if (signInCooldownTimer !== null) {
      cancelTimeout(signInCooldownTimer);
      signInCooldownTimer = null;
    }
  }
  function updateSyncUi() {
    updateSyncIndicator();
    renderSyncSection();
  }
  function loadSyncDialogs() {
    if (syncDialogs) return Promise.resolve(syncDialogs);
    if (!syncDialogsPromise) {
      syncDialogsPromise = Promise.resolve()
        .then(() => loadSyncDialogsModule())
        .then(({ createSyncDialogs }) => {
          if (destroyed) {
            syncDialogsPromise = null;
            return null;
          }
          syncDialogs = createSyncDialogs({
            $,
            el,
            error,
            download,
            notify,
            now,
            returnFocus,
            storage: effectiveStorage,
            buildLocalBackupFile,
            getAuth: () => auth,
            getSyncEngine: () => syncEngine,
            getActiveMerge: () => activeMergeRequest,
            setActiveMerge: (mergeRequest) => {
              activeMergeRequest = mergeRequest;
            },
            updateSyncUi,
            isDestroyed: () => destroyed,
          });
          syncDialogsPreloadFailed = false;
          return syncDialogs;
        })
        .catch((err) => {
          syncDialogsPromise = null;
          syncDialogsPreloadFailed = true;
          throw err;
        });
    }
    return syncDialogsPromise;
  }
  function preloadSyncDialogs() {
    loadSyncDialogs()
      .then((dialogs) => {
        if (!destroyed && dialogs) {
          renderSyncSection();
        }
      })
      .catch(() => {
        showSyncDialogsLoadError();
      });
  }
  function openSyncDialog(mode) {
    if (syncDialogs) {
      syncDialogs.open(mode);
      return;
    }
    loadSyncDialogs()
      .then((dialogs) => {
        if (!destroyed && dialogs) {
          dialogs.open(mode);
        }
      })
      .catch(() => {
        showSyncDialogsLoadError();
      });
  }
  function handleMergeNeeded(mergeRequest) {
    activeMergeRequest = mergeRequest;
    updateSyncUi();
    if (!mergeRequest) {
      syncDialogs?.closeIfMerge();
      return;
    }
    if (
      syncDialogs?.renderIfOpen(mergeRequest.kind) ||
      document.querySelector(
        "#task-dialog[open],#project-dialog[open],#confirm-dialog[open],#image-dialog[open]",
      )
    ) {
      return;
    }
    openSyncDialog(mergeRequest.kind);
  }
  function handleAuthChange() {
    if (destroyed) return;
    const user = auth?.getUser?.() ?? null;
    const authError = auth?.getError?.() ?? null;
    const nextUserId = user?.id ?? null;
    if (!user || nextUserId !== lastAuthUserId) {
      knownMissingAttachments.clear();
    }
    lastAuthUserId = nextUserId;
    if (!user) {
      if (!syncEngine?.getPendingMerge?.()) activeMergeRequest = null;
      syncDialogs?.closeIfOpen();
    } else {
      signInSentMessage = "";
      signInFormError = "";
      signInCooldownUntil = 0;
      clearSignInCooldown();
    }
    updateSyncUi();
    if (authError && authError !== lastNotifiedAuthError) {
      lastNotifiedAuthError = authError;
      if (!$("#settings-dialog")?.open) notify(authError);
    } else if (!authError) {
      lastNotifiedAuthError = null;
    }
  }
  function settings() {
    error("#data-error", "");
    renderSyncSection();
    warning();
    openDialog("#settings-dialog");
  }
  function focusTask(id) {
    const row = findTask(id);
    if (!row) return;
    focusingId = id;
    $("#focus-title").textContent = row.todo.title;
    $("#focus-project").textContent = row.project.name;
    $("#focus-meta").textContent =
      `${prettyDate(row.todo.dueDate)} · ${row.todo.priority} priority`;
    $("#focus-notes").textContent =
      row.todo.description || "No notes. Just a little room to focus.";
    const focusImages = $("#focus-attachments");
    focusImages.replaceChildren();
    const list = row.todo.attachments || [];
    if (list.length > 0) {
      focusImages.hidden = false;
      focusImages.append(
        createThumbStrip(list, {
          taskId: row.todo.id,
          taskTitle: row.todo.title,
          getCachedUrl,
          className: "thumb-strip",
        }),
      );
    } else {
      focusImages.hidden = true;
    }
    error("#focus-error", "");
    openDialog("#focus-dialog");
    if (list.length > 0) hydrateThumbnails(focusImages);
  }
  hydrateIcons();
  $("#current-date").textContent = now().toLocaleDateString(undefined, {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  });
  $("#current-date").dateTime = localDate(now());
  $("#capture-date").value = localDate(now());
  $("#capture-title").setAttribute("aria-describedby", "capture-error");
  $("#edit-title").setAttribute("aria-describedby", "task-error");
  $("#project-name").setAttribute("aria-describedby", "project-error");

  on(document, "click", (event) => {
    const close = event.target.closest("[data-close]");
    if (close) {
      close.closest("dialog").close();
      return;
    }
    const button = event.target.closest("[data-action]");
    if (!button) return;
    const action = button.dataset.action,
      id = button.dataset.taskId;
    try {
      if (action === "view") navigate(button.dataset.view);
      else if (action === "previous-week" || action === "next-week") {
        const start = new Date(weekStart ?? now());
        start.setHours(12, 0, 0, 0);
        start.setDate(start.getDate() + (action === "next-week" ? 7 : -7));
        weekStart = start;
        $("#week-days").scrollLeft = 0;
        drawWeek();
      } else if (action === "project")
        navigate("project", button.dataset.projectId);
      else if (action === "new-task") {
        $("#capture-title").focus();
        $("#capture-title").scrollIntoView({ block: "center" });
      } else if (action === "edit") taskEditor(id);
      else if (action === "notes") {
        expanded.has(id) ? expanded.delete(id) : expanded.add(id);
        draw();
        restoreFocus(button);
      } else if (action === "toggle") {
        const row = findTask(id);
        if (row) {
          mutate(row.todo.completed ? "Task reopened" : "Task completed", () =>
            toggleComplete(row.todo),
          );
          restoreFocus(button);
        }
      } else if (action === "focus") focusTask(id);
      else if (action === "create-project") projectEditor();
      else if (action === "rename-project") projectEditor(activeProject().id);
      else if (action === "delete-project") {
        const project = activeProject();
        confirm(
          `Delete ${project.name}?`,
          `This removes the project and its ${project.todos.length} task${project.todos.length === 1 ? "" : "s"}. You can undo until your next change or reload.`,
          "Delete project",
          () => {
            mutate("Project deleted", (projects) =>
              removeProject(projects, project.id),
            );
          },
        );
      } else if (action === "previous-month" || action === "next-month") {
        calendarMonth = shiftMonth(
          activeCalendarMonth(),
          action === "next-month" ? 1 : -1,
        );
        calendarActiveDay = null;
        renderResults();
      } else if (action === "this-month") {
        calendarMonth = null;
        state.day = "";
        calendarActiveDay = null;
        if (captureDateIsDefault) $("#capture-date").value = localDate(now());
        captureContext();
        renderResults();
      } else if (action === "calendar-day") {
        selectCalendarDay(button.dataset.day);
      } else if (action === "clear-filters") {
        const keepDay = state.view === "calendar" ? state.day : "";
        resetFilters();
        state.day = keepDay;
        draw();
        $("#search").focus();
      } else if (action === "clear-day") {
        state.day = "";
        if (state.view === "calendar" && captureDateIsDefault)
          $("#capture-date").value = localDate(now());
        draw();
      } else if (action === "day") {
        state.day = button.dataset.day;
        state.view = "all";
        $("#capture-date").value = state.day;
        draw();
        const selected = $(`#week-days [data-day="${state.day}"]`);
        selected.focus({ preventScroll: true });
        selected.scrollIntoView({ block: "nearest", inline: "nearest" });
      } else if (action === "settings") settings();
      else if (action === "navigation") {
        renderNavigation($("#mobile-sidebar"), store.projects, state, now());
        openDialog("#navigation-dialog");
      } else if (action === "remove-editor-image") {
        const attachmentId = button.dataset.attachmentId;
        const idx = editorDraft.findIndex((item) => item.id === attachmentId);
        if (idx !== -1) {
          editorDraft.splice(idx, 1);
          renderEditorAttachments();
          const remaining = document.querySelectorAll(
            "#edit-images-list .editor-thumb-remove",
          );
          if (remaining.length > 0) {
            remaining[Math.min(idx, remaining.length - 1)].focus();
          } else {
            $("#edit-add-images").focus();
          }
        }
      } else if (action === "view-image") {
        const row = findTask(id);
        const index = Number(button.dataset.index) || 0;
        if (row?.todo.attachments?.length) {
          openImageViewer(row.todo.attachments, index, row.todo.title, button);
        }
      } else if (action === "view-draft-image") {
        const index = Number(button.dataset.index) || 0;
        if (editorDraft.length) {
          openImageViewer(
            editorDraft,
            index,
            $("#edit-title").value || findTask(editingId)?.todo.title || "",
            button,
          );
        }
      } else if (action === "export") {
        handleExport();
      } else if (action === "export-recovery" && recoveryRaw !== null)
        download(recoveryRaw, `ledger-recovery-${localDate(now())}.json`);
      else if (action === "reload") window.location.reload();
      else if (action.startsWith("sync-")) {
        syncDialogs?.handleAction(action);
      }
    } catch (err) {
      notify(err.message);
    }
  });
  on($("#settings-dialog"), "input", (event) => {
    if (event.target?.id === "sync-email") {
      signInDraftEmail = event.target.value;
      if (signInFormError) {
        signInFormError = "";
        error("#sync-form-error", auth?.getError?.() || "");
      }
    }
  });
  on($("#settings-dialog"), "submit", (event) => {
    if (event.target?.id !== "sync-signin-form") return;
    event.preventDefault();
    if (!auth || signInSending || isInSignInCooldown()) return;
    const emailInput = $("#sync-email");
    const emailValue = emailInput?.value ?? "";
    signInDraftEmail = emailValue;
    signInSending = true;
    signInFormError = "";
    auth.clearError?.();
    renderSyncSection();
    Promise.resolve(auth.signIn(emailValue))
      .catch(() => ({ ok: false }))
      .then((result) => {
        if (destroyed) return;
        signInSending = false;
        if (result?.ok) {
          signInSentMessage =
            result.message ||
            "Check your email on this device and open the link.";
          signInFormError = "";
          signInCooldownUntil = now().getTime() + 30_000;
          clearSignInCooldown();
          signInCooldownTimer = scheduleTimeout(() => {
            signInCooldownTimer = null;
            signInCooldownUntil = 0;
            if (!destroyed) renderSyncSection();
          }, 30_000);
        } else {
          signInSentMessage = "";
          signInFormError =
            result?.error || "Couldn't send sign-in link. Try again.";
        }
        renderSyncSection();
      });
  });
  on($("#capture-date"), "change", () => {
    captureDateIsDefault = false;
    captureContext();
  });
  on($("#capture-project"), "change", captureContext);
  on($("#capture-details"), "click", () => {
    const expanded = $("#capture-options").hidden;
    $("#capture-options").hidden = !expanded;
    $("#capture-details").setAttribute("aria-expanded", String(expanded));
  });
  on($("#capture-title"), "input", () => {
    error("#capture-error", "");
    $("#capture-title").removeAttribute("aria-invalid");
  });
  on($("#capture-form"), "submit", (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    try {
      const fields = Object.fromEntries(new FormData(form));
      const todo = createTodo(fields);
      const project = store.projects.find(
        (project) => project.id === fields.projectId,
      );
      if (!project) throw new Error("Choose a project for this task.");
      mutate("Task added", () => addTodoToProject(project, todo));
      form.elements.title.value = "";
      form.elements.description.value = "";
      error("#capture-error", "");
      $("#capture-title").removeAttribute("aria-invalid");
      $("#capture-title").focus();
      if (
        state.view === "completed" ||
        state.query ||
        state.priority ||
        state.status ||
        (state.view !== "calendar" && state.due) ||
        (state.view === "calendar" && !todo.dueDate) ||
        (state.view === "calendar" &&
          state.filterProject &&
          project.id !== state.filterProject) ||
        (state.view === "upcoming" &&
          dateStatus(todo.dueDate, false, localDate(now())) !== "upcoming") ||
        (state.view === "today" &&
          !["overdue", "today"].includes(
            dateStatus(todo.dueDate, false, localDate(now())),
          ))
      )
        notify("Task added. Find it in All Tasks or its project.");
    } catch (err) {
      error("#capture-error", err.message);
      $("#capture-title").setAttribute("aria-invalid", "true");
      $("#capture-title").focus();
    }
  });
  on($("#task-form"), "submit", (event) => {
    event.preventDefault();
    if (editorBusyCount > 0) return;
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    try {
      const nextAttachments = structuredClone(editorDraft);
      mutate("Task updated", (projects) => {
        const row = findTask(editingId);
        if (!row) throw new Error("This task is no longer available.");
        updateTodo(row.todo, fields);
        row.todo.attachments = nextAttachments;
        moveTodo(projects, editingId, fields.projectId);
      });
      const keptIds = new Set(nextAttachments.map((item) => item.id));
      for (const pendingId of editorPendingIds) {
        if (!keptIds.has(pendingId)) {
          attachmentStore.delete(pendingId).catch(() => {});
        }
      }
      editorPendingIds.clear();
      editorSaved = true;
      $("#task-dialog").close();
    } catch (err) {
      error("#task-error", err.message);
      $("#edit-title").setAttribute("aria-invalid", "true");
      $("#edit-title").focus();
    }
  });
  on($("#delete-task"), "click", () => {
    if (!editingId) return;
    try {
      const row = findTask(editingId);
      if (row) {
        mutate("Task deleted", () =>
          removeTodoFromProject(row.project, editingId),
        );
        $("#task-dialog").close();
      }
    } catch (err) {
      error("#task-error", err.message);
    }
  });
  on($("#project-form"), "submit", (event) => {
    event.preventDefault();
    const name = $("#project-name").value;
    try {
      let id = renamingId;
      mutate(renamingId ? "Project renamed" : "Project created", (projects) => {
        if (renamingId) renameProject(projects, renamingId, name);
        else {
          assertUniqueProjectName(projects, name);
          const project = createProject(name);
          projects.push(project);
          id = project.id;
        }
      });
      $("#project-dialog").close();
      navigate("project", id);
    } catch (err) {
      error("#project-error", err.message);
      $("#project-name").setAttribute("aria-invalid", "true");
      $("#project-name").focus();
    }
  });
  on($("#confirm-action"), "click", () => {
    if (!confirmCallback) return;
    const run = confirmCallback;
    try {
      const result = run();
      if (result && typeof result.then === "function") {
        $("#confirm-action").disabled = true;
        result
          .then(() => {
            confirmCallback = null;
            if (!destroyed) {
              $("#confirm-action").disabled = false;
              $("#confirm-dialog").close();
            }
          })
          .catch((err) => {
            if (!destroyed) {
              $("#confirm-action").disabled = false;
              error("#confirm-error", err.message);
            }
          });
      } else {
        confirmCallback = null;
        $("#confirm-dialog").close();
      }
    } catch (err) {
      error("#confirm-error", err.message);
    }
  });
  on($("#focus-complete"), "click", () => {
    try {
      const row = findTask(focusingId);
      if (row && !row.todo.completed)
        mutate("Task completed", () => toggleComplete(row.todo));
      $("#focus-dialog").close();
    } catch (err) {
      error("#focus-error", err.message);
    }
  });
  on($("#search"), "input", () => {
    state.query = $("#search").value;
    renderResults();
  });
  on($("#sort"), "change", () => {
    state.sort = $("#sort").value;
    renderResults();
  });
  on($("#filter-toggle"), "click", () => {
    const open = $("#filters").hidden;
    $("#filters").hidden = !open;
    $("#filter-toggle").setAttribute("aria-expanded", String(open));
  });
  on($("#filters"), "submit", (event) => event.preventDefault());
  for (const key of ["priority", "status", "project", "due"])
    on($(`#filter-${key}`), "change", () => {
      state[key === "project" ? "filterProject" : key] = $(
        `#filter-${key}`,
      ).value;
      renderResults();
    });
  on($("#undo"), "click", undo);
  on($("#dismiss-toast"), "click", () => {
    store.dismissUndo();
    $("#toast").hidden = true;
    $("#capture-title").focus();
  });
  on($("#edit-add-images"), "click", () => {
    if (!$("#edit-add-images").disabled) $("#edit-images-input").click();
  });
  on($("#edit-images-input"), "change", (event) => {
    const files = [...(event.target.files || [])];
    event.target.value = "";
    addEditorFiles(files);
  });
  on($("#task-dialog"), "paste", (event) => {
    if (!$("#task-dialog").open) return;
    const items = event.clipboardData?.items
      ? [...event.clipboardData.items]
      : [];
    const itemFiles = items
      .filter((item) => item.kind === "file")
      .map((item) => item.getAsFile())
      .filter(Boolean);
    const directFiles =
      !itemFiles.length && event.clipboardData?.files
        ? [...event.clipboardData.files]
        : [];
    const pastedFiles = itemFiles.length ? itemFiles : directFiles;
    if (!pastedFiles.length) return;
    event.preventDefault();
    addEditorFiles(pastedFiles);
  });
  const dropzone = $("#editor-dropzone");
  on(dropzone, "dragenter", (event) => {
    event.preventDefault();
    dropzone.classList.add("is-dragover");
  });
  on(dropzone, "dragover", (event) => {
    event.preventDefault();
    dropzone.classList.add("is-dragover");
  });
  on(dropzone, "dragleave", (event) => {
    if (!dropzone.contains(event.relatedTarget)) {
      dropzone.classList.remove("is-dragover");
    }
  });
  on(dropzone, "drop", (event) => {
    event.preventDefault();
    dropzone.classList.remove("is-dragover");
    const files = [...(event.dataTransfer?.files || [])];
    if (files.length) addEditorFiles(files);
  });
  on($("#image-dialog-prev"), "click", () => {
    if (viewerState && viewerState.index > 0) {
      viewerState.index -= 1;
      renderViewerSlide();
    }
  });
  on($("#image-dialog-next"), "click", () => {
    if (viewerState && viewerState.index < viewerState.items.length - 1) {
      viewerState.index += 1;
      renderViewerSlide();
    }
  });
  on($("#image-dialog"), "keydown", (event) => {
    if (!$("#image-dialog").open || !viewerState) return;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      if (viewerState.index > 0) {
        viewerState.index -= 1;
        renderViewerSlide();
      }
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      if (viewerState.index < viewerState.items.length - 1) {
        viewerState.index += 1;
        renderViewerSlide();
      }
    } else if (event.key === "Escape") {
      event.preventDefault();
      $("#image-dialog").close();
    }
  });
  document.querySelectorAll("dialog").forEach((dialog) => {
    on(dialog, "close", () => {
      if (dialog.id === "image-dialog") {
        const trigger = viewerState?.trigger;
        if (viewerState?.objectUrl) {
          revokeBlobUrl(viewerState.objectUrl);
        }
        viewerState = null;
        const img = $("#image-dialog-img");
        img.removeAttribute("src");
        img.hidden = true;
        $("#image-dialog-missing").hidden = true;
        if (trigger?.isConnected) {
          trigger.focus();
        } else if (
          trigger?.dataset?.taskId &&
          trigger?.dataset?.attachmentId
        ) {
          const replacement = [
            ...document.querySelectorAll('[data-action="view-image"]'),
          ].find(
            (node) =>
              node.dataset.taskId === trigger.dataset.taskId &&
              node.dataset.attachmentId === trigger.dataset.attachmentId,
          );
          if (replacement) replacement.focus();
          else if (!document.querySelector("dialog[open]"))
            $("#capture-title").focus();
        } else if (!document.querySelector("dialog[open]")) {
          $("#capture-title").focus();
        }
        pruneObjectUrls();
        return;
      }
      if (dialog.id === "task-dialog") {
        editorSessionToken += 1;
        if (!editorSaved && editorPendingIds.size > 0) {
          const toDelete = [...editorPendingIds];
          editorPendingIds.clear();
          for (const pendingId of toDelete) {
            attachmentStore.delete(pendingId).catch(() => {});
          }
        }
        editorDraft = [];
        editorSaved = false;
        editorBusyCount = 0;
        $("#edit-images-list").replaceChildren();
        $("#edit-images-list").hidden = true;
        $("#edit-images-status").textContent = "";
        $("#edit-images-status").hidden = true;
        const submitBtn = $('#task-form button[type="submit"]');
        if (submitBtn) submitBtn.disabled = false;
        pruneObjectUrls();
      }
      if (dialog.id === "focus-dialog") {
        $("#focus-attachments").replaceChildren();
        $("#focus-attachments").hidden = true;
        pruneObjectUrls();
      }
      if (dialog.id === "settings-dialog") {
        pendingImport++;
        importInFlight = false;
        $("#data-status").textContent = "";
        $("#data-status").hidden = true;
      }
      if (dialog.id === "sync-dialog") {
        syncDialogs?.onClose();
        updateSyncUi();
      }
      restoreFocus(returnFocus.get(dialog));
    });
    on(dialog, "click", (event) => {
      if (event.target === dialog) {
        const bounds = dialog.getBoundingClientRect();
        if (
          event.clientX < bounds.left ||
          event.clientX > bounds.right ||
          event.clientY < bounds.top ||
          event.clientY > bounds.bottom
        )
          dialog.close();
      }
    });
  });
  on($("#calendar-grid"), "keydown", (event) => {
    const dayButton = event.target.closest('[data-action="calendar-day"]');
    if (
      !dayButton ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    )
      return;
    const current = dayButton.dataset.day;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      selectCalendarDay(current);
      return;
    }
    const moves = {
      ArrowLeft: () => shiftDay(current, -1),
      ArrowRight: () => shiftDay(current, 1),
      ArrowUp: () => shiftDay(current, -7),
      ArrowDown: () => shiftDay(current, 7),
      Home: () => weekEdge(current, false),
      End: () => weekEdge(current, true),
      PageUp: () => shiftDayByMonth(current, -1),
      PageDown: () => shiftDayByMonth(current, 1),
    };
    const move = moves[event.key];
    if (!move) return;
    event.preventDefault();
    const target = move();
    calendarActiveDay = target;
    const targetMonth = target.slice(0, 7);
    if (targetMonth !== activeCalendarMonth()) {
      calendarMonth = targetMonth;
      renderResults();
    } else {
      $("#calendar-grid")
        .querySelectorAll('[data-action="calendar-day"][tabindex="0"]')
        .forEach((node) => {
          node.tabIndex = -1;
        });
      const next = $(`#calendar-grid [data-day="${target}"]`);
      if (next) next.tabIndex = 0;
    }
    $(`#calendar-grid [data-day="${target}"]`)?.focus();
  });
  on(document, "keydown", (event) => {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.altKey ||
      event.shiftKey
    )
      return;
    if (
      event.target.closest(
        'input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"]',
      ) ||
      document.querySelector("dialog[open]")
    )
      return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
      if (store.undoAvailable) {
        event.preventDefault();
        undo();
      }
      return;
    }
    if (event.ctrlKey || event.metaKey) return;
    if (event.key.toLowerCase() === "n") {
      event.preventDefault();
      $("#capture-title").focus();
    }
    if (event.key === "/") {
      event.preventDefault();
      $("#search").focus();
    }
  });
  const system = window.matchMedia("(prefers-color-scheme: dark)");
  let theme = "system";
  try {
    theme =
      (storage ?? window.localStorage).getItem("ledger-theme") || "system";
  } catch {}
  if (!["system", "light", "dark", "pink"].includes(theme)) theme = "system";
  const applyTheme = () => {
    document.documentElement.dataset.theme =
      theme === "system" ? (system.matches ? "dark" : "light") : theme;
  };
  $(`#theme input[value="${theme}"]`).checked = true;
  applyTheme();
  on(system, "change", applyTheme);
  on($("#theme"), "change", (event) => {
    theme = event.target.value;
    applyTheme();
    try {
      (storage ?? window.localStorage).setItem("ledger-theme", theme);
    } catch {
      error(
        "#data-error",
        "Theme changed for this visit. Browser storage is unavailable, so this preference could not be saved.",
      );
    }
  });
  on($("#import-file"), "change", async (event) => {
    const file = event.target.files?.[0],
      token = ++pendingImport;
    event.target.value = "";
    if (!file) return;
    error("#data-error", "");
    try {
      if (file.size > MAX_BACKUP_V2_BYTES)
        throw new Error("Backup must be 150 MB or smaller.");
      importInFlight = true;
      let text;
      try {
        text = await file.text();
      } finally {
        if (token === pendingImport) importInFlight = false;
      }
      if (token !== pendingImport || !$("#settings-dialog").open) return;
      const parsed = parseBackupBundle(text);
      const { projects, files, missingIds } = parsed;
      const count = allTasks(projects).length;
      const fileEntries = Object.entries(files);
      const imageCount = fileEntries.length + missingIds.length;
      const missingNote =
        missingIds.length > 0
          ? ` ${missingIds.length} ${missingIds.length === 1 ? "image" : "images"} missing from this backup.`
          : "";
      const imagePart =
        imageCount > 0
          ? `, ${count} task${count === 1 ? "" : "s"}, and ${imageCount} image${imageCount === 1 ? "" : "s"}`
          : ` and ${count} task${count === 1 ? "" : "s"}`;
      const applyReplacement = (replacementProjects = projects) => {
        store.replace(replacementProjects);
        storageBlocked = false;
        storageError = null;
        state.projectId = store.projects[0].id;
        calendarMonth = null;
        calendarActiveDay = null;
        resetFilters();
        state.view = "all";
        draw();
        notify(
          missingIds.length > 0
            ? `Backup restored (${missingIds.length} ${missingIds.length === 1 ? "image" : "images"} missing from this backup)`
            : "Backup restored",
        );
      };
      confirm(
        "Replace this ledger?",
        `This backup contains ${projects.length} project${projects.length === 1 ? "" : "s"}${imagePart}.${missingNote} It replaces your current projects and tasks.${initial.blocked ? " Download the original recovery data first if you need it." : " You can undo until your next change or reload."}`,
        "Replace ledger",
        () => {
          if (externalConflict)
            throw new Error(
              "Reload the latest ledger before restoring a backup.",
            );
          if (fileEntries.length === 0) {
            applyReplacement(projects);
            return;
          }
          return (async () => {
            importInFlight = true;
            const writtenIds = [];
            try {
              const ready = await attachmentStore.checkAvailable();
              if (!ready) {
                throw new Error(
                  "Images can't be saved in this browser window.",
                );
              }
              const prepared = await prepareImportAttachments({
                projects,
                files,
                attachmentStore,
                isAmbiguousAttachmentId: syncEngine
                  ? (id) => syncEngine.isAmbiguousAttachmentId(id)
                  : null,
              });
              for (const [id, entry] of Object.entries(prepared.files)) {
                if (prepared.reused.has(id)) continue;
                const blob = new Blob([entry.bytes], { type: entry.type });
                await attachmentStore.put(id, blob);
                writtenIds.push(id);
              }
              applyReplacement(prepared.projects);
            } catch (err) {
              for (const writtenId of writtenIds) {
                await attachmentStore.delete(writtenId).catch(() => {});
              }
              if (
                err?.name === "QuotaExceededError" ||
                err?.code === 22 ||
                err?.code === 1014
              ) {
                throw new Error(
                  "Not enough browser storage for these images. Remove some images or export a backup.",
                );
              }
              throw err;
            } finally {
              importInFlight = false;
            }
          })();
        },
      );
    } catch (err) {
      if (token === pendingImport && $("#settings-dialog").open)
        error("#data-error", err.message);
    }
  });
  function isDraftDirty() {
    if (storageBlocked || externalConflict) return true;
    if ($("#task-dialog")?.open) return true;
    if ($("#project-dialog")?.open) return true;
    if ($("#confirm-dialog")?.open) return true;
    if (editorPendingIds.size > 0 || editorBusyCount > 0) return true;
    if (importInFlight) return true;
    const captureTitle = $("#capture-title")?.value ?? "";
    const captureDesc =
      $('#capture-form textarea[name="description"]')?.value ?? "";
    const capturePriority = $("#capture-priority")?.value ?? "medium";
    if (
      captureTitle !== "" ||
      captureDesc !== "" ||
      capturePriority !== "medium" ||
      !captureDateIsDefault
    ) {
      return true;
    }
    return false;
  }
  function isTabDirty() {
    if (isDraftDirty()) return true;
    if ($("#sync-dialog")?.open) return true;
    if (syncEngine?.getPendingMerge?.()) return true;
    return false;
  }
  function collectLocalProtectedAttachmentIds() {
    const ids = new Set(editorPendingIds);
    if (store.undoProjects) {
      for (const id of collectReferencedAttachmentIds(store.undoProjects)) {
        ids.add(id);
      }
    }
    return ids;
  }
  function revokeAllObjectUrls() {
    if (viewerState?.objectUrl) {
      revokeBlobUrl(viewerState.objectUrl);
      viewerState.objectUrl = null;
    }
    if ($("#image-dialog")?.open) $("#image-dialog").close();
    if ($("#focus-dialog")?.open) $("#focus-dialog").close();
    for (const url of objectUrls.values()) revokeBlobUrl(url);
    objectUrls.clear();
    pendingUrlLoads.clear();
    pendingRemoteDownloads.clear();
    knownMissingAttachments.clear();
  }
  function handleSyncApplied() {
    knownMissingAttachments.clear();
    if (!store.projects.some((project) => project.id === state.projectId)) {
      state.projectId = store.projects[0].id;
    }
    if (
      state.filterProject &&
      !store.projects.some((project) => project.id === state.filterProject)
    ) {
      state.filterProject = "";
      $("#filter-project").value = "";
    }
    const liveTaskIds = new Set(
      allTasks(store.projects).map(({ todo }) => todo.id),
    );
    for (const id of [...expanded]) {
      if (!liveTaskIds.has(id)) expanded.delete(id);
    }
    if ($("#focus-dialog")?.open) {
      const row = findTask(focusingId);
      if (!row) {
        if ($("#image-dialog")?.open) $("#image-dialog").close();
        $("#focus-dialog").close();
      } else {
        $("#focus-title").textContent = row.todo.title;
        $("#focus-project").textContent = row.project.name;
        $("#focus-meta").textContent =
          `${prettyDate(row.todo.dueDate)} · ${row.todo.priority} priority`;
        $("#focus-notes").textContent =
          row.todo.description || "No notes. Just a little room to focus.";
      }
    }
    if ($("#image-dialog")?.open && viewerState) {
      const liveAttIds = collectReferencedAttachmentIds(store.projects);
      const currentItem = viewerState.items[viewerState.index];
      if (!currentItem || !liveAttIds.has(currentItem.id)) {
        $("#image-dialog").close();
      }
    }
    if (!store.undoAvailable) {
      $("#toast").hidden = true;
    }
    draw();
  }
  function enterExternalConflict() {
    externalConflict = true;
    store.dismissUndo();
    $("#toast").hidden = true;
    storageError =
      "Ledger changed in another tab. Export your current ledger if needed, then reload to use the latest data.";
    warning();
    if ($("#task-dialog").open) updateEditorAttachmentAvailability();
    syncEngine?.onExternalConflict();
  }
  if (sync || auth) {
    const syncHost = {
      storage: effectiveStorage,
      store,
      attachments: attachmentStore,
      now,
      isBlocked: () => storageBlocked,
      isConflicted: () => externalConflict,
      isDirty: isDraftDirty,
      getProtectedAttachmentIds: collectLocalProtectedAttachmentIds,
      onApplied: ({ changed }) => {
        if (changed && !destroyed) handleSyncApplied();
      },
      onAccountSwitch: () => {
        if (!destroyed) revokeAllObjectUrls();
      },
      onConflict: () => {
        if (!destroyed) enterExternalConflict();
      },
    };
    if (typeof sync === "function") {
      syncEngine = sync(syncHost);
    } else if (sync && typeof sync === "object") {
      syncEngine = createSyncEngine({ ...syncHost, ...sync });
    } else {
      syncEngine = createSyncEngine(syncHost);
    }
    if (syncEngine) {
      lastSyncUserId = getActiveSyncUserId();
      lastSyncPhase = syncEngine.getStatus?.()?.phase ?? null;
      syncStatusUnsub = syncEngine.onStatus?.((status) => {
        if (destroyed) return;
        const activeUserId = getActiveSyncUserId();
        if (!activeUserId || activeUserId !== lastSyncUserId) {
          knownMissingAttachments.clear();
        }
        lastSyncUserId = activeUserId;
        const phase = status?.phase ?? syncEngine.getStatus?.()?.phase ?? null;
        // R3-C-01: "syncing" is not recovery yet; keep the last settled phase through it.
        const settledPhase = phase === "syncing" ? lastSyncPhase : phase;
        const recovered =
          (lastSyncPhase === "offline" || lastSyncPhase === "error") &&
          settledPhase !== "offline" &&
          settledPhase !== "error";
        lastSyncPhase = settledPhase;
        if (isSignedIn() && !syncDialogs && !syncDialogsPreloadFailed) {
          preloadSyncDialogs();
        }
        updateSyncIndicator();
        if ($("#settings-dialog")?.open) {
          renderSyncSection();
        }
        if (recovered) {
          retryPendingImages();
        }
      });
      syncMergeUnsub = syncEngine.onMergeNeeded?.((mergeRequest) => {
        if (!destroyed) handleMergeNeeded(mergeRequest);
      });
    }
  }
  let authReady = Promise.resolve();
  if (auth) {
    authChangeUnsub = auth.onChange?.(() => handleAuthChange());
    authReady = Promise.resolve(auth.attachEngine?.(syncEngine)).catch(() => {});
  }
  on(window, "storage", (event) => {
    if (event.key === "todo-projects" || event.key === null) {
      if (
        syncEngine &&
        event.key === "todo-projects" &&
        typeof event.newValue === "string"
      ) {
        const verified = syncEngine.verifyExternalSyncWrite(event.newValue);
        if (verified.verified) {
          if (domainProjectsEqual(store.projects, verified.projects)) {
            syncEngine.noteObservedLedger?.(verified.raw);
            return;
          }
          if (!isTabDirty()) {
            store.refreshExternal(verified.projects, { dismissUndo: true });
            syncEngine.noteObservedLedger?.(verified.raw);
            handleSyncApplied();
            return;
          }
        }
      }
      enterExternalConflict();
    }
  });
  let currentDay = localDate(now());
  const refreshDay = () => {
    const nextDay = localDate(now());
    if (currentDay !== nextDay) {
      const monthChanged = currentDay.slice(0, 7) !== nextDay.slice(0, 7);
      currentDay = nextDay;
      if (calendarMonth === null && monthChanged) calendarActiveDay = null;
      if (
        captureDateIsDefault &&
        (state.view === "today" || state.view === "calendar") &&
        !state.day
      )
        $("#capture-date").value = currentDay;
      $("#current-date").textContent = now().toLocaleDateString(undefined, {
        weekday: "long",
        month: "long",
        day: "numeric",
        year: "numeric",
      });
      $("#current-date").dateTime = currentDay;
      draw();
    }
  };
  on(window, "focus", refreshDay);
  on(document, "visibilitychange", refreshDay);
  on(window, "online", () => {
    retryPendingImages();
    // R3-C-03: a reconnect is a good moment to retry a failed sync-controls load.
    if (syncDialogsPreloadFailed && isSignedIn() && !syncDialogs) {
      syncDialogsPreloadFailed = false;
      preloadSyncDialogs();
    }
  });
  draw();
  updateSyncIndicator();
  const startupReady = (async () => {
    try {
      const ready = await attachmentStore.checkAvailable();
      if (destroyed) return;
      if (!ready && $("#task-dialog").open)
        updateEditorAttachmentAvailability();
      if (ready && !storageBlocked && !externalConflict) {
        const getPreserveIds = () => {
          if (syncEngine) return syncEngine.getProtectedAttachmentIds();
          const outboxProtected = readOutboxProtectedAttachmentIds(effectiveStorage);
          if (outboxProtected === null) return null;
          const merged = collectLocalProtectedAttachmentIds();
          for (const id of outboxProtected) merged.add(id);
          return merged;
        };
        await garbageCollectAttachments(attachmentStore, store.projects, {
          blocked: storageBlocked || externalConflict,
          preserveIds: editorPendingIds,
          now,
          getProjects: () => store.projects,
          getPreserveIds,
          shouldSkip: () => destroyed || storageBlocked || externalConflict,
          serializeDelete: syncEngine
            ? (fn) => syncEngine.withWriteLock(fn)
            : null,
        });
      }
    } catch {}
  })();
  return {
    store,
    state,
    attachments: attachmentStore,
    sync: syncEngine,
    auth,
    authReady,
    startupReady,
    draw,
    destroy() {
      destroyed = true;
      clearSignInCooldown();
      syncStatusUnsub?.();
      syncMergeUnsub?.();
      authChangeUnsub?.();
      auth?.destroy?.();
      syncEngine?.destroy();
      listeners.forEach((remove) => remove());
      pendingImport++;
      editorSessionToken += 1;
      if (viewerState?.objectUrl) {
        revokeBlobUrl(viewerState.objectUrl);
        viewerState = null;
      }
      for (const url of objectUrls.values()) revokeBlobUrl(url);
      objectUrls.clear();
      pendingUrlLoads.clear();
      pendingRemoteDownloads.clear();
      knownMissingAttachments.clear();
    },
  };
}
