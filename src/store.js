import { createProject } from "./project.js";

const clone = (value) => structuredClone(value);
const saveError = () =>
  new Error(
    "Ledger could not save this change. Your previous data is still in place. Try exporting a backup or freeing browser storage.",
  );

export function createStore(
  initialProjects,
  { save = () => true, blocked = false } = {},
) {
  let projects = clone(initialProjects);
  let undoState = null;
  let initialFallbackId = null;
  const ensureProject = () => {
    if (!projects.length) {
      const fallback = createProject("Default");
      projects.push(fallback);
      return fallback.id;
    }
    return null;
  };
  if (!projects.length) {
    initialFallbackId = ensureProject();
  }

  function persist(meta) {
    try {
      if (save(projects, meta) !== true) throw saveError();
    } catch (error) {
      if (error?.code === "conflict") throw error;
      throw saveError();
    }
  }

  return {
    get projects() {
      return projects;
    },
    get undoAvailable() {
      return undoState !== null;
    },
    get undoProjects() {
      return undoState ? undoState.projects : null;
    },
    get initialFallbackId() {
      return initialFallbackId;
    },
    mutate(label, callback) {
      if (blocked)
        throw new Error(
          "Saved data needs recovery before changes can be made. Export the original data or restore a validated backup in Settings.",
        );
      const before = clone(projects);
      try {
        const result = callback(projects);
        ensureProject();
        persist({ before, after: projects, origin: "local", label });
        undoState = { projects: before, label };
        return result;
      } catch (error) {
        projects = before;
        throw error;
      }
    },
    undo() {
      if (!undoState) return false;
      const current = projects;
      const before = clone(projects);
      const previous = undoState;
      projects = clone(previous.projects);
      try {
        persist({ before, after: projects, origin: "undo", label: previous.label });
        undoState = null;
        return previous.label;
      } catch (error) {
        projects = current;
        throw error;
      }
    },
    dismissUndo() {
      undoState = null;
    },
    // Caller validates the import and confirms replacement before invoking this.
    replace(replacement, label = "Backup restored", { origin = "import" } = {}) {
      const before = projects;
      const beforeClone = clone(before);
      projects = clone(replacement);
      try {
        ensureProject();
        persist({ before: beforeClone, after: projects, origin, label });
        undoState = blocked ? null : { projects: before, label };
        blocked = false;
      } catch (error) {
        projects = before;
        throw error;
      }
    },
    applyRemote(nextProjects, { dismissUndo = true, unblock = false } = {}) {
      if (blocked && !unblock)
        throw new Error(
          "Saved data needs recovery before changes can be made. Export the original data or restore a validated backup in Settings.",
        );
      const before = projects;
      const beforeClone = clone(before);
      projects = clone(nextProjects);
      try {
        ensureProject();
        persist({ before: beforeClone, after: projects, origin: "sync", label: "Sync update" });
        if (dismissUndo) undoState = null;
        if (unblock) blocked = false;
      } catch (error) {
        projects = before;
        throw error;
      }
    },
    refreshExternal(nextProjects, { dismissUndo = true, unblock = false } = {}) {
      projects = clone(nextProjects);
      ensureProject();
      if (dismissUndo) undoState = null;
      if (unblock) blocked = false;
    },
  };
}
