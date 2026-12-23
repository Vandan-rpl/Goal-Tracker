const AppError = require("../utils/AppError");
const StatusCodes = require("../constants/statusCodes");
const logger = require("../utils/logger");
const { GoalWindow } = require("../constants/goalConstants");
const goalWindowOverrideModel = require("../models/goalWindowOverrideModel");
const {
  WINDOW_OVERRIDE_MODES,
  setGoalWindowOverrides,
  getGoalWindowOverrides,
  getGoalCreationWindow,
  getManagerHodApprovalWindow,
  getCfoApprovalWindow,
  getDefaultGoalCreationWindow,
  getDefaultManagerHodApprovalWindow,
  getDefaultCfoApprovalWindow,
  formatLocalDateKey,
  toDateKey,
} = require("../utils/fiscalQuarter");

/**
 * ============================================================
 * Goal window overrides (Admin settings)
 * Admin opens or closes the Add Goal / Manager-HOD approval / CFO approval
 * window for a date range without a code change. The rows are cached in
 * utils/fiscalQuarter.js (the window functions are synchronous); this file
 * keeps that cache in step with the overrides file
 * (models/goalWindowOverrideModel.js; no database table).
 * ============================================================
 */

const REFRESH_INTERVAL_MS = 60 * 1000;
const MAX_RANGE_DAYS = 92;
const MAX_NOTE_LENGTH = 300;

const WINDOWS = [
  { key: GoalWindow.ADD_GOAL, label: "Add Goal", getCurrent: getGoalCreationWindow, getNormal: getDefaultGoalCreationWindow },
  { key: GoalWindow.MANAGER_HOD_APPROVAL, label: "Manager/HOD approval", getCurrent: getManagerHodApprovalWindow, getNormal: getDefaultManagerHodApprovalWindow },
  { key: GoalWindow.CFO_APPROVAL, label: "CFO approval", getCurrent: getCfoApprovalWindow, getNormal: getDefaultCfoApprovalWindow },
];

const todayKey = () => formatLocalDateKey(new Date());

let refreshTimer = null;
let lastLoadFailed = false;

/**
 * Reload the cache from the overrides file. Never throws: on failure the last
 * loaded overrides stay in force.
 */
const refreshGoalWindowOverrides = async () => {
  try {
    const rows = await goalWindowOverrideModel.listActiveOverrides(todayKey());
    setGoalWindowOverrides(rows);
    if (lastLoadFailed) logger.info("[GOAL WINDOW OVERRIDE] Overrides loaded again.");
    lastLoadFailed = false;
    return true;
  } catch (error) {
    // Log once per outage, not every minute.
    if (!lastLoadFailed) {
      logger.error(`[GOAL WINDOW OVERRIDE] Could not load overrides (${goalWindowOverrideModel.FILE_PATH}): ${error?.message || error}`);
    }
    lastLoadFailed = true;
    return false;
  }
};

/**
 * Load once, then every minute (so every server instance sees an Admin
 * change within a minute). Call once from server.js before the jobs start.
 */
const startGoalWindowOverrideRefresh = async () => {
  await refreshGoalWindowOverrides();
  if (!refreshTimer) {
    refreshTimer = setInterval(refreshGoalWindowOverrides, REFRESH_INTERVAL_MS);
    refreshTimer.unref?.();
  }
};

const describeWindow = (window) => ({
  startKey: formatLocalDateKey(window.startDate),
  endKey: formatLocalDateKey(window.endDate),
  isOpen: Boolean(window.isOpen),
  note: window.note || null,
  overrideId: window.overrideId || null,
  overrideMode: window.overrideMode || null,
});

/**
 * Overrides still in force or upcoming, for every logged-in user (the
 * frontend applies them to its own copy of the window functions).
 */
const getActiveOverrides = async () => {
  // From the cache (refreshed every minute and after each Admin change).
  return getGoalWindowOverrides().map(({ id, window, mode, startKey, endKey, note }) => ({
    id, window, mode, startKey, endKey, note,
  }));
};

/**
 * Admin settings: each window's state today (normal schedule and with
 * overrides) plus the overrides still in force or upcoming.
 */
const getSettings = async () => {
  await refreshGoalWindowOverrides();
  const now = new Date();
  return {
    today: todayKey(),
    windows: WINDOWS.map((window) => ({
      key: window.key,
      label: window.label,
      normal: describeWindow(window.getNormal(now)),
      current: describeWindow(window.getCurrent(now)),
    })),
    overrides: getGoalWindowOverrides(),
  };
};

const badRequest = (message) => new AppError(message, StatusCodes.BAD_REQUEST);

const addOverride = async (body = {}, user) => {
  const window = String(body.window || "").trim();
  if (!WINDOWS.some((entry) => entry.key === window)) {
    throw badRequest("Choose a goal window.");
  }

  const mode = String(body.mode || "").trim().toUpperCase();
  if (!Object.values(WINDOW_OVERRIDE_MODES).includes(mode)) {
    throw badRequest("Mode must be OPEN or CLOSE.");
  }

  const startKey = toDateKey(body.startDate);
  if (!startKey) throw badRequest("Enter a valid From date.");

  // Open may leave the To date empty: open until Admin closes it.
  const hasEndDate = String(body.endDate || "").trim() !== "";
  const endKey = hasEndDate ? toDateKey(body.endDate) : null;
  if (hasEndDate && !endKey) throw badRequest("Enter a valid To date.");
  if (!endKey && mode === WINDOW_OVERRIDE_MODES.CLOSE) throw badRequest("Enter the To date for closing the window.");

  if (endKey) {
    if (endKey < startKey) throw badRequest("The To date must be on or after the From date.");
    if (endKey < todayKey()) throw badRequest("The To date cannot be in the past.");
    const days = Math.round((new Date(`${endKey}T00:00:00`) - new Date(`${startKey}T00:00:00`)) / 86400000) + 1;
    if (days > MAX_RANGE_DAYS) throw badRequest(`An override can cover at most ${MAX_RANGE_DAYS} days.`);
  }

  const note = String(body.note || "").trim();
  if (note.length > MAX_NOTE_LENGTH) throw badRequest(`The note can be at most ${MAX_NOTE_LENGTH} characters.`);

  await goalWindowOverrideModel.insertOverride({
    window,
    mode,
    startKey,
    endKey,
    note: note || null,
    createdBy: Number(user.userId),
    createdByName: user.username || null,
  });

  logger.info(`[GOAL WINDOW OVERRIDE] ${mode} ${window} ${startKey} to ${endKey || "until closed"} by user=${user.userId}.`);
  return await getSettings();
};

const removeOverride = async (idParam, user) => {
  const id = Number(idParam);
  if (!Number.isInteger(id) || id <= 0) throw badRequest("Invalid override id.");

  if (!(await goalWindowOverrideModel.deleteOverride(id))) {
    throw new AppError("This override was not found or was already removed.", StatusCodes.NOT_FOUND);
  }

  logger.info(`[GOAL WINDOW OVERRIDE] Removed override ${id} by user=${user.userId}.`);
  return await getSettings();
};

/**
 * Close a window that an Admin Open is keeping open: ends those Opens so the
 * normal schedule applies again. `stillOpen` in the result says the normal
 * schedule itself is open today (closing that needs a Close with dates).
 */
const closeNow = async (body = {}, user) => {
  const window = String(body.window || "").trim();
  const entry = WINDOWS.find((item) => item.key === window);
  if (!entry) throw badRequest("Choose a goal window.");

  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const ended = await goalWindowOverrideModel.endOpenOverrides(window, todayKey(), formatLocalDateKey(yesterday));
  if (ended === 0) {
    throw badRequest(`${entry.label} is not opened by Admin, so there is nothing to close here.`);
  }

  logger.info(`[GOAL WINDOW OVERRIDE] Closed ${window} now (${ended} Admin open(s) ended) by user=${user.userId}.`);
  const settings = await getSettings();
  const current = settings.windows.find((item) => item.key === window).current;
  return { ...settings, stillOpen: current.isOpen };
};

module.exports = {
  closeNow,
  refreshGoalWindowOverrides,
  startGoalWindowOverrideRefresh,
  getActiveOverrides,
  getSettings,
  addOverride,
  removeOverride,
};
