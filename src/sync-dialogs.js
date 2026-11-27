import { OUTBOX_KEY } from "./sync.js";

function readOutboxEntryCount(storage) {
  try {
    const raw = storage?.getItem?.(OUTBOX_KEY);
    if (!raw) return 0;
    const parsed = JSON.parse(raw);
    return parsed?.version === 1 && Array.isArray(parsed.entries)
      ? parsed.entries.length
      : 0;
  } catch {
    return 0;
  }
}

function plural(count, singular, pluralWord = `${singular}s`) {
  return `${count} ${count === 1 ? singular : pluralWord}`;
}

function maskEmail(email) {
  const trimmed = typeof email === "string" ? email.trim() : "";
  const atIndex = trimmed.indexOf("@");
  if (atIndex > 0 && atIndex < trimmed.length - 1) {
    return `${trimmed[0]}…${trimmed.slice(atIndex)}`;
  }
  return "your account";
}

function formatLastSynced(iso, nowDate) {
  const timestamp = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(timestamp)) return "Not synced yet";
  const minutes = Math.floor(Math.max(0, nowDate.getTime() - timestamp) / 60_000);
  if (minutes < 1) return "Last synced just now";
  if (minutes < 60) return `Last synced ${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Last synced ${hours} hr ago`;
  return `Last synced ${Math.floor(hours / 24)} d ago`;
}

export function createSyncDialogs({
  $,
  el,
  error,
  download,
  notify,
  now,
  returnFocus,
  storage,
  buildLocalBackupFile,
  getAuth,
  getSyncEngine,
  getActiveMerge,
  setActiveMerge,
  updateSyncUi,
  isDestroyed,
}) {
  let mode = null; // null | "first-signin-merge" | "account-switch" | "signout-remove"
  let useAccountStep = false;
  let busy = false;

  function createButton(id, action, variantClass, text, disabled = false) {
    const button = el("button", `button ${variantClass}`, text);
    button.type = "button";
    if (id) button.id = id;
    if (action) button.dataset.action = action;
    button.disabled = Boolean(disabled);
    return button;
  }

  function setFeedback(statusMsg = "", errorMsg = "") {
    const statusEl = $("#sync-dialog-status");
    if (statusEl) {
      statusEl.textContent = statusMsg;
      statusEl.hidden = !statusMsg;
    }
    error("#sync-dialog-error", errorMsg);
  }

  function getUnsyncedCount() {
    const statusWaiting = Math.max(
      0,
      Number(getSyncEngine()?.getStatus?.()?.waiting) || 0,
    );
    return Math.max(statusWaiting, readOutboxEntryCount(storage));
  }

  function render({ statusMsg = "", errorMsg = "" } = {}) {
    const titleEl = $("#sync-dialog-title");
    const bodyEl = $("#sync-dialog-body");
    const actionsEl = $("#sync-dialog-actions");
    if (!titleEl || !bodyEl || !actionsEl) return;

    bodyEl.replaceChildren();
    actionsEl.replaceChildren();
    setFeedback(statusMsg, errorMsg);

    const rightActions = el("div");
    if (mode === "signout-remove") {
      const waiting = getUnsyncedCount();
      titleEl.textContent = "Sign out and remove data?";
      if (waiting > 0) {
        bodyEl.append(
          el(
            "p",
            "",
            "This signs you out and removes your projects, tasks, and images from this device.",
          ),
          el(
            "p",
            "form-error",
            `${plural(waiting, "change")} ${waiting === 1 ? "hasn't" : "haven't"} synced yet and will be lost. Download a backup first.`,
          ),
        );
      } else {
        bodyEl.append(
          el(
            "p",
            "",
            "This signs you out and removes your projects, tasks, and images from this device. Your account copy stays online.",
          ),
        );
      }
      const cancelButton = createButton(
        "sync-signout-cancel",
        "",
        "quiet",
        "Cancel",
        busy,
      );
      cancelButton.setAttribute("data-close", "");
      rightActions.append(
        cancelButton,
        createButton(
          "sync-signout-confirm",
          "sync-signout-confirm",
          "secondary danger",
          waiting > 0 ? "Remove anyway" : "Remove data and sign out",
          busy,
        ),
      );
      actionsEl.append(
        createButton(
          "sync-signout-backup",
          "sync-signout-backup",
          "secondary",
          "Download backup",
          busy,
        ),
        rightActions,
      );
      return;
    }

    const mergeRequest = getActiveMerge();
    if (!mergeRequest) {
      if (errorMsg) {
        const closeButton = createButton(
          "sync-dialog-close-fallback",
          "",
          "quiet",
          "Close",
        );
        closeButton.setAttribute("data-close", "");
        actionsEl.append(closeButton);
      }
      return;
    }

    if (mode === "account-switch") {
      titleEl.textContent = "Switch accounts?";
      bodyEl.append(
        el(
          "p",
          "",
          mergeRequest.message || "This device has data from another account.",
        ),
      );
      if (mergeRequest.deviceCounts) {
        const counts = el("div", "sync-counts");
        counts.append(
          el(
            "p",
            "",
            `On this device: ${plural(mergeRequest.deviceCounts.projects, "project")}, ${plural(mergeRequest.deviceCounts.tasks, "task")}.`,
          ),
        );
        bodyEl.append(counts);
      }
      rightActions.append(
        createButton(
          "sync-switch-cancel",
          "sync-switch-cancel",
          "quiet",
          "Cancel",
          busy,
        ),
        createButton(
          "sync-switch-confirm",
          "sync-switch-confirm",
          "primary",
          mergeRequest.confirmLabel || "Use the new account",
          busy,
        ),
      );
      actionsEl.append(
        createButton(
          "sync-switch-backup",
          "sync-switch-backup",
          "secondary",
          "Download backup",
          busy,
        ),
        rightActions,
      );
      return;
    }

    if (mode === "first-signin-merge") {
      if (useAccountStep) {
        titleEl.textContent = "Use account data on this device?";
        bodyEl.append(
          el(
            "p",
            "",
            "This replaces the tasks on this device with your account's data. Download a backup of this device first if you want a copy.",
          ),
        );
        rightActions.append(
          createButton("sync-merge-back", "sync-merge-back", "quiet", "Back", busy),
          createButton(
            "sync-merge-confirm-account",
            "sync-merge-confirm-account",
            "secondary danger",
            "Replace this device's data",
            busy,
          ),
        );
        actionsEl.append(
          createButton(
            "sync-merge-backup",
            "sync-merge-backup",
            "secondary",
            "Download a backup of this device",
            busy,
          ),
          rightActions,
        );
        return;
      }

      titleEl.textContent = "Combine your tasks?";
      bodyEl.append(
        el("p", "", "This device and your account both have tasks."),
      );
      const counts = el("div", "sync-counts");
      counts.append(
        el(
          "p",
          "",
          `On this device: ${plural(mergeRequest.deviceCounts?.projects ?? 0, "project")}, ${plural(mergeRequest.deviceCounts?.tasks ?? 0, "task")}.`,
        ),
        el(
          "p",
          "",
          `In your account: ${plural(mergeRequest.accountCounts?.projects ?? 0, "project")}, ${plural(mergeRequest.accountCounts?.tasks ?? 0, "task")}.`,
        ),
      );
      bodyEl.append(counts);

      if (mergeRequest.collisions?.length) {
        bodyEl.append(
          el(
            "p",
            "",
            `${plural(mergeRequest.collisions.length, "item")} changed in both places. Both versions will be kept as copies:`,
          ),
        );
        const list = el("ul", "sync-collisions");
        for (const collision of mergeRequest.collisions) {
          const prefix =
            collision.kind === "project"
              ? "Project: "
              : collision.kind === "task"
                ? "Task: "
                : "";
          const deviceName =
            collision.device?.name || collision.device?.title || "Item";
          const accountName =
            collision.account?.name || collision.account?.title || "Item";
          list.append(
            el(
              "li",
              "",
              `${prefix}${deviceName} (this device) / ${accountName} (account)`,
            ),
          );
        }
        bodyEl.append(list);
      }

      rightActions.append(
        createButton(
          "sync-merge-use-account",
          "sync-merge-use-account",
          "secondary",
          "Use account data on this device",
          busy,
        ),
        createButton(
          "sync-merge-combine",
          "sync-merge-combine",
          "primary",
          "Combine both",
          busy,
        ),
      );
      actionsEl.append(
        createButton(
          "sync-merge-cancel",
          "sync-merge-cancel",
          "quiet",
          "Not now",
          busy,
        ),
        rightActions,
      );
    }
  }

  function runBackup(prepareFn) {
    if (!prepareFn || busy) return;
    busy = true;
    render({ statusMsg: "Preparing backup…" });
    Promise.resolve(prepareFn())
      .then((backup) => {
        if (isDestroyed()) return;
        download(backup.json, backup.filename);
        busy = false;
        const note =
          backup.missingImagesCount > 0
            ? `Backup downloaded (${plural(backup.missingImagesCount, "image")} not on this device).`
            : "Backup downloaded.";
        render({ statusMsg: note });
      })
      .catch((err) => {
        if (isDestroyed()) return;
        busy = false;
        render({ errorMsg: err?.message || "Could not prepare backup." });
      });
  }

  function open(nextMode) {
    mode = nextMode;
    useAccountStep = false;
    busy = false;
    render();
    const dialog = $("#sync-dialog");
    if (!dialog) return;
    if (!dialog.open) {
      if ($("#settings-dialog")?.open) $("#settings-dialog").close();
      returnFocus.set(dialog, document.activeElement);
      dialog.showModal();
    }
  }

  function handleAction(action) {
    const auth = getAuth();
    const syncEngine = getSyncEngine();
    if (action === "sync-now" || action === "sync-retry") {
      syncEngine?.syncNow?.();
      return true;
    }
    if (action === "sync-open-choice") {
      const mergeRequest = syncEngine?.getPendingMerge?.() ?? getActiveMerge();
      if (mergeRequest) {
        setActiveMerge(mergeRequest);
        open(mergeRequest.kind);
      }
      return true;
    }
    if (action === "sync-signout") {
      Promise.resolve(auth?.signOut?.()).then(() => {
        if (!isDestroyed()) updateSyncUi();
      });
      return true;
    }
    if (action === "sync-signout-remove") {
      open("signout-remove");
      return true;
    }
    if (action === "sync-signout-backup") {
      runBackup(buildLocalBackupFile);
      return true;
    }
    if (action === "sync-signout-confirm") {
      if (busy) return true;
      busy = true;
      render({ statusMsg: "Removing device data…" });
      Promise.resolve(auth?.signOutAndRemoveData?.())
        .then((result) => {
          if (isDestroyed()) return;
          busy = false;
          if (result?.deferred) {
            render({ errorMsg: result.error || "Close the open editor first." });
            return;
          }
          if (!result?.cleared) {
            render({
              errorMsg: result?.error || "Could not remove device data.",
            });
            return;
          }
          mode = null;
          $("#sync-dialog")?.close();
          updateSyncUi();
          notify("Signed out and removed device data.");
        })
        .catch((err) => {
          if (isDestroyed()) return;
          busy = false;
          render({ errorMsg: err?.message || "Could not remove device data." });
        });
      return true;
    }
    if (action === "sync-merge-use-account" || action === "sync-merge-back") {
      useAccountStep = action === "sync-merge-use-account";
      render();
      return true;
    }
    if (action === "sync-merge-cancel") {
      mode = null;
      useAccountStep = false;
      $("#sync-dialog")?.close();
      updateSyncUi();
      return true;
    }
    if (action === "sync-merge-backup" || action === "sync-switch-backup") {
      runBackup(getActiveMerge()?.prepareBackup);
      return true;
    }
    if (
      action === "sync-merge-combine" ||
      action === "sync-merge-confirm-account" ||
      action === "sync-switch-confirm"
    ) {
      const mergeRequest = getActiveMerge();
      if (!mergeRequest || !syncEngine || busy) return true;
      const choice =
        action === "sync-merge-combine"
          ? "combine"
          : action === "sync-merge-confirm-account"
            ? "use-account"
            : "use-new-account";
      busy = true;
      render({ statusMsg: "Applying your choice…" });
      Promise.resolve(syncEngine.resolveMerge(choice, mergeRequest.revision))
        .then((result) => {
          if (isDestroyed()) return;
          busy = false;
          if (result?.stale && result.mergeRequest) {
            setActiveMerge(result.mergeRequest);
            mode = result.mergeRequest.kind;
            useAccountStep = false;
            render({
              statusMsg:
                "Data changed while you were deciding. Review the updated summary.",
            });
            return;
          }
          if (result?.dirtyDeferred || result?.deferred) {
            render({ errorMsg: "Close the open editor first." });
            return;
          }
          if (result?.applied) {
            const nextMergeRequest = syncEngine.getPendingMerge?.() ?? null;
            if (nextMergeRequest) {
              setActiveMerge(nextMergeRequest);
              mode = nextMergeRequest.kind;
              useAccountStep = false;
              render();
            } else {
              mode = null;
              useAccountStep = false;
              if ($("#sync-dialog")?.open) $("#sync-dialog").close();
            }
            updateSyncUi();
            return;
          }
          render({
            errorMsg: result?.cancelled
              ? "Your session changed while applying this choice. Try again."
              : "Could not apply your choice. Try again.",
          });
          updateSyncUi();
        })
        .catch((err) => {
          if (isDestroyed()) return;
          busy = false;
          render({ errorMsg: err?.message || "Could not apply your choice." });
        });
      return true;
    }
    if (action === "sync-switch-cancel") {
      if (busy) return true;
      const mergeRequest = getActiveMerge();
      busy = true;
      const finish = () => {
        if (isDestroyed()) return;
        busy = false;
        mode = null;
        setActiveMerge(null);
        if ($("#sync-dialog")?.open) $("#sync-dialog").close();
        updateSyncUi();
      };
      if (auth?.signOut) {
        Promise.resolve(auth.signOut()).then(finish, finish);
      } else if (syncEngine && mergeRequest) {
        Promise.resolve(
          syncEngine.resolveMerge("cancel", mergeRequest.revision),
        ).then(finish, finish);
      } else {
        finish();
      }
      return true;
    }
    return false;
  }

  function renderSignedInSection(statusEl, controls, user) {
    const syncEngine = getSyncEngine();
    const status = syncEngine?.getStatus?.() ?? {};
    const pendingMerge = syncEngine?.getPendingMerge?.() ?? getActiveMerge();
    const sectionMode = pendingMerge
      ? "pending-merge"
      : status.phase === "error"
        ? "error"
        : "signed-in";

    statusEl.textContent = `Synced as ${maskEmail(user.email)}`;
    controls.hidden = false;

    const relativeSynced = status.lastSyncedAt
      ? formatLastSynced(status.lastSyncedAt, now())
      : "";
    let detailText;
    if (pendingMerge) {
      detailText = "Needs your choice before syncing.";
    } else if (status.phase === "offline") {
      detailText = `Offline · ${status.waiting ?? 0} waiting${relativeSynced ? ` · ${relativeSynced}` : ""}`;
    } else if (status.phase === "syncing") {
      detailText = `Syncing…${relativeSynced ? ` · ${relativeSynced}` : ""}`;
    } else {
      detailText = formatLastSynced(status.lastSyncedAt, now());
    }
    const errorText = status.reason || "Sync couldn't finish.";

    // R2-C-02: update detail text and button disabled state in place when the section mode
    // is unchanged, so keyboard focus stays on #sync-now across syncing -> synced.
    if (controls.dataset.syncSectionMode === sectionMode) {
      if (sectionMode === "error") {
        const errorEl = controls.querySelector("#sync-error-reason");
        if (errorEl && controls.querySelector("#sync-retry")) {
          errorEl.textContent = errorText;
          return sectionMode;
        }
      } else if (sectionMode === "pending-merge") {
        const detailEl = controls.querySelector("#sync-last-synced");
        if (detailEl && controls.querySelector("#sync-open-choice")) {
          detailEl.textContent = detailText;
          return sectionMode;
        }
      } else {
        const detailEl = controls.querySelector("#sync-last-synced");
        const syncNowButton = controls.querySelector("#sync-now");
        if (detailEl && syncNowButton) {
          detailEl.textContent = detailText;
          syncNowButton.disabled = status.phase === "syncing";
          return sectionMode;
        }
      }
    }

    controls.dataset.syncSectionMode = sectionMode;
    controls.replaceChildren();

    if (sectionMode === "error") {
      const errorEl = el("p", "form-error", errorText);
      errorEl.id = "sync-error-reason";
      errorEl.setAttribute("role", "alert");
      controls.append(errorEl);
    } else {
      const detailEl = el("p", "small muted", detailText);
      detailEl.id = "sync-last-synced";
      controls.append(detailEl);
    }

    const row = el("div", "button-row");
    if (sectionMode === "pending-merge") {
      row.append(
        createButton(
          "sync-open-choice",
          "sync-open-choice",
          "primary",
          "Choose how to sync",
        ),
      );
    } else if (sectionMode === "error") {
      row.append(createButton("sync-retry", "sync-retry", "primary", "Try again"));
    } else {
      row.append(
        createButton(
          "sync-now",
          "sync-now",
          "secondary",
          "Sync now",
          status.phase === "syncing",
        ),
      );
    }
    row.append(createButton("sync-signout", "sync-signout", "quiet", "Sign out"));

    const dangerRow = el("div", "sync-danger-row");
    dangerRow.append(
      createButton(
        "sync-signout-remove",
        "sync-signout-remove",
        "quiet danger",
        "Sign out and remove data from this device",
      ),
    );
    controls.append(row, dangerRow);
    return sectionMode;
  }

  return {
    open,
    renderSignedInSection,
    renderIfOpen(expectedMode) {
      if ($("#sync-dialog")?.open && mode === expectedMode) {
        render();
        return true;
      }
      return false;
    },
    closeIfMerge() {
      const dialog = $("#sync-dialog");
      if (
        dialog?.open &&
        (mode === "first-signin-merge" || mode === "account-switch")
      ) {
        mode = null;
        useAccountStep = false;
        dialog.close();
      }
    },
    closeIfOpen() {
      const dialog = $("#sync-dialog");
      if (dialog?.open && mode !== null) {
        mode = null;
        dialog.close();
      }
    },
    onClose() {
      mode = null;
      useAccountStep = false;
      busy = false;
    },
    handleAction,
  };
}
