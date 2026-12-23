import api from "./api";
import { setGoalWindowOverrides } from "../utils/fiscalQuarter";

// Admin overrides of the goal windows (Add Goal / Manager-HOD approval / CFO
// approval). See utils/fiscalQuarter.js and the backend's
// routes/goalWindowRoutes.js.

const RELOAD_AFTER_MS = 60 * 1000;
let loadedAt = 0;
let pending = null;

export const hasLoadedGoalWindowOverrides = () => loadedAt > 0;

/**
 * Fetch the overrides into utils/fiscalQuarter.js. Reuses a load from the
 * last minute unless `force`. Never rejects: on failure the last loaded
 * overrides stay (the backend enforces the windows anyway).
 */
export const loadGoalWindowOverrides = ({ force = false } = {}) => {
  if (!force && loadedAt && Date.now() - loadedAt < RELOAD_AFTER_MS) return Promise.resolve();
  if (pending) return pending;

  pending = api
    .get("/goal-windows/overrides")
    .then((response) => setGoalWindowOverrides(response.data?.data || []))
    .catch(() => {})
    .finally(() => {
      loadedAt = Date.now();
      pending = null;
    });
  return pending;
};

const unwrap = (response) => response.data?.data;

export const getGoalWindowSettings = async () => unwrap(await api.get("/goal-windows/settings"));

export const addGoalWindowOverride = async (payload) => {
  const settings = unwrap(await api.post("/goal-windows/overrides", payload));
  await loadGoalWindowOverrides({ force: true });
  return settings;
};

// Ends the Admin Open keeping `window` open; the normal schedule applies.
export const closeGoalWindowNow = async (window) => {
  const settings = unwrap(await api.post("/goal-windows/close-now", { window }));
  await loadGoalWindowOverrides({ force: true });
  return settings;
};

export const removeGoalWindowOverride = async (id) => {
  const settings = unwrap(await api.delete(`/goal-windows/overrides/${id}`));
  await loadGoalWindowOverrides({ force: true });
  return settings;
};

export const getGoalWindowApiError = (error, fallback) =>
  error?.response?.data?.message || fallback;
