const fs = require("fs/promises");
const path = require("path");

/**
 * ============================================================
 * Goal window overrides (Admin settings), kept in a JSON file on the
 * backend server instead of the database:
 *   GOAL_WINDOW_OVERRIDES_FILE in .env, default backend/data/goal-window-overrides.json
 * The file is created on the first Admin change. Keep it when deploying
 * (it is not in git). Rows:
 *   { id, window, mode, startKey, endKey, note, createdBy, createdByName, createdDate }
 * Dates are 'YYYY-MM-DD'; endKey null = an Open with no end date. Removing
 * an override deletes its row.
 * ============================================================
 */

const FILE_PATH = path.resolve(
  process.env.GOAL_WINDOW_OVERRIDES_FILE ||
    path.join(__dirname, "..", "..", "data", "goal-window-overrides.json"),
);

const readAll = async () => {
  let text;
  try {
    text = await fs.readFile(FILE_PATH, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  // An empty file (e.g. cleared in an editor) = no overrides.
  if (!text.trim()) return [];
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    // Not overwritten, so a hand edit with a typo isn't lost.
    throw new Error(`${FILE_PATH} is not valid JSON (${error.message}). Fix or empty the file.`);
  }
};

// Write to a temp file and rename, so a crash never leaves half a file.
const writeAll = async (rows) => {
  await fs.mkdir(path.dirname(FILE_PATH), { recursive: true });
  const tempPath = `${FILE_PATH}.${process.pid}.tmp`;
  await fs.writeFile(tempPath, JSON.stringify(rows, null, 2), "utf8");
  await fs.rename(tempPath, FILE_PATH);
};

// One change at a time, so two Admin saves can't overwrite each other.
let queue = Promise.resolve();
const serialize = (task) => {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
};

/**
 * Overrides that end on or after `fromKey` (YYYY-MM-DD), newest first.
 */
const listActiveOverrides = async (fromKey) =>
  (await readAll())
    .filter((row) => row && (!row.endKey || row.endKey >= fromKey))
    .sort((a, b) => Number(b.id) - Number(a.id));

const insertOverride = (row) =>
  serialize(async () => {
    const rows = await readAll();
    const id = rows.reduce((max, item) => Math.max(max, Number(item.id) || 0), 0) + 1;
    rows.push({ id, ...row, createdDate: new Date().toISOString() });
    await writeAll(rows);
    return id;
  });

/**
 * Deletes one override. Returns false when there was none.
 */
const deleteOverride = (id) =>
  serialize(async () => {
    const rows = await readAll();
    const remaining = rows.filter((row) => Number(row.id) !== id);
    if (remaining.length === rows.length) return false;
    await writeAll(remaining);
    return true;
  });

/**
 * Ends every Open of `window` in force on `todayKey`: one that started today
 * is deleted, an older one now ends yesterday. Opens starting later are kept.
 * Returns how many were ended.
 */
const endOpenOverrides = (window, todayKey, yesterdayKey) =>
  serialize(async () => {
    const rows = await readAll();
    let ended = 0;
    const kept = [];
    for (const row of rows) {
      const inForce =
        row.window === window &&
        row.mode === "OPEN" &&
        row.startKey <= todayKey &&
        (!row.endKey || row.endKey >= todayKey);
      if (!inForce) {
        kept.push(row);
        continue;
      }
      ended += 1;
      if (row.startKey < todayKey) {
        kept.push({ ...row, endKey: yesterdayKey, closedDate: new Date().toISOString() });
      }
    }
    if (ended > 0) await writeAll(kept);
    return ended;
  });

module.exports = {
  FILE_PATH,
  listActiveOverrides,
  insertOverride,
  deleteOverride,
  endOpenOverrides,
};
