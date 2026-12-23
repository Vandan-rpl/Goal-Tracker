import { useEffect, useState } from "react";
import { CalendarClock, Trash2 } from "lucide-react";
import ConfirmDialog from "../ConfirmDialog/ConfirmDialog";
import DateInput from "../DateInput/DateInput";
import {
  addGoalWindowOverride,
  closeGoalWindowNow,
  getGoalWindowApiError,
  getGoalWindowSettings,
  removeGoalWindowOverride,
} from "../../services/goalWindowService";

const WINDOW_LABELS = {
  addGoal: "Add Goal",
  managerHodApproval: "Manager/HOD approval",
  cfoApproval: "CFO approval",
};

const MAX_NOTE_LENGTH = 300;

const formatKey = (key) => {
  if (!key) return "";
  const [year, month, day] = key.split("-").map(Number);
  return new Date(year, month - 1, day).toLocaleDateString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
};

// endKey null = an Open with no end date.
const formatRange = (startKey, endKey) => {
  if (!endKey) return `from ${formatKey(startKey)} until closed`;
  return startKey === endKey ? formatKey(startKey) : `${formatKey(startKey)} – ${formatKey(endKey)}`;
};

/**
 * Admin-only settings card: open or close the Add Goal / Manager-HOD
 * approval / CFO approval window for a date range (stored on the backend server)
 * instead of changing the code. After the range the normal schedule returns.
 */
export default function GoalWindowSettings() {
  const [settings, setSettings] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState({ text: "", error: false });
  // { window, mode, startDate, endDate, note } while the Open/Close form is up.
  const [form, setForm] = useState(null);
  const [removeTarget, setRemoveTarget] = useState(null);
  // Window being closed while an Admin Open keeps it open.
  const [closeTarget, setCloseTarget] = useState(null);

  useEffect(() => {
    let ignore = false;
    getGoalWindowSettings()
      .then((data) => !ignore && setSettings(data))
      .catch((err) => {
        if (!ignore) setMessage({ text: getGoalWindowApiError(err, "Unable to load goal windows."), error: true });
      })
      .finally(() => !ignore && setLoading(false));
    return () => {
      ignore = true;
    };
  }, []);

  const today = settings?.today || "";

  const startForm = (window, mode) => {
    setMessage({ text: "", error: false });
    // Opened by Admin: Close just ends that opening (normal schedule again).
    if (mode === "CLOSE" && window.current.overrideMode === "OPEN") {
      setCloseTarget(window);
      return;
    }
    // Open: no To date by default (open until closed here). Closing an open
    // window: default to the rest of its normal dates.
    const endDate =
      mode === "OPEN" ? "" : window.current.isOpen && window.current.endKey >= today ? window.current.endKey : today;
    setForm({ window: window.key, mode, startDate: today, endDate, note: "" });
  };

  const handleCloseNow = async () => {
    if (!closeTarget) return;
    setSaving(true);
    try {
      const result = await closeGoalWindowNow(closeTarget.key);
      setSettings(result);
      setMessage({
        text: result.stillOpen
          ? `${closeTarget.label} is back on its normal schedule, which is open today. Use Close again to close it for chosen dates.`
          : `${closeTarget.label} window is closed. It opens again on its normal schedule.`,
        error: false,
      });
    } catch (err) {
      setMessage({ text: getGoalWindowApiError(err, "Unable to close the goal window."), error: true });
    } finally {
      setCloseTarget(null);
      setSaving(false);
    }
  };

  const formError = (() => {
    if (!form) return "";
    if (!form.startDate) return "Enter the From date.";
    if (!form.endDate) return form.mode === "OPEN" ? "" : "Enter the To date.";
    if (form.endDate < form.startDate) return "The To date must be on or after the From date.";
    if (form.endDate < today) return "The To date cannot be in the past.";
    return "";
  })();

  const handleSave = async () => {
    if (!form || formError) return;
    setSaving(true);
    try {
      setSettings(await addGoalWindowOverride({ ...form, note: form.note.trim() }));
      setMessage({
        text: !form.endDate
          ? `${WINDOW_LABELS[form.window]} window is open ${formatRange(form.startDate, null)}. Click Close when you are done.`
          : `${WINDOW_LABELS[form.window]} window will be ${form.mode === "OPEN" ? "open" : "closed"} ${
              form.startDate === form.endDate ? "on" : "from"
            } ${formatRange(form.startDate, form.endDate)}.`,
        error: false,
      });
      setForm(null);
    } catch (err) {
      setMessage({ text: getGoalWindowApiError(err, "Unable to update the goal window."), error: true });
      setForm(null);
    } finally {
      setSaving(false);
    }
  };

  const handleRemove = async () => {
    if (!removeTarget) return;
    setSaving(true);
    try {
      setSettings(await removeGoalWindowOverride(removeTarget.id));
      setMessage({ text: "Override removed. The normal schedule applies for those dates.", error: false });
    } catch (err) {
      setMessage({ text: getGoalWindowApiError(err, "Unable to remove the override."), error: true });
    } finally {
      setRemoveTarget(null);
      setSaving(false);
    }
  };

  const windows = settings?.windows || [];
  const overrides = settings?.overrides || [];

  return (
    <section className="bg-white rounded-2xl border border-slate-200/80 shadow-xs lg:col-span-2">
      <div className="p-6 border-b border-slate-100 flex items-center gap-3">
        <div className="p-2.5 rounded-xl bg-[#2c3e82]/10 text-[#2c3e82]">
          <CalendarClock className="w-5 h-5" />
        </div>
        <div>
          <h2 className="text-lg font-semibold text-slate-900">Goal Windows</h2>
          <p className="text-xs text-slate-500">
            Open or close a goal window for chosen dates. After the To date the normal schedule applies again.
          </p>
        </div>
      </div>

      <div className="p-6 space-y-5">
        {message.text && (
          <p role="status" className={`text-sm ${message.error ? "text-red-600" : "text-slate-600"}`}>
            {message.text}
          </p>
        )}

        {loading ? (
          <p className="text-sm text-slate-500">Loading goal windows…</p>
        ) : (
          <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200">
            {windows.map((window) => (
              <li key={window.key} className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-semibold text-slate-900">{window.label}</span>
                    <span
                      className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                        window.current.isOpen ? "bg-emerald-50 text-emerald-700" : "bg-slate-100 text-slate-600"
                      }`}
                    >
                      {window.current.isOpen ? "Open today" : "Closed today"}
                    </span>
                    {window.current.overrideMode && (
                      <span className="rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-700">
                        Set by Admin
                      </span>
                    )}
                  </div>
                  <div className="mt-1 text-xs text-slate-500">
                    {window.current.overrideMode === "OPEN"
                      ? (() => {
                          const opening = overrides.find((item) => item.id === window.current.overrideId);
                          return `Opened by Admin ${formatRange(window.current.startKey, opening ? opening.endKey : window.current.endKey)}.`;
                        })()
                      : ""}
                    {" "}Normal schedule this quarter: {formatRange(window.normal.startKey, window.normal.endKey)}.
                  </div>
                </div>
                <div className="flex shrink-0 gap-2">
                  <button
                    type="button"
                    onClick={() => startForm(window, "OPEN")}
                    disabled={saving}
                    className="rounded-lg bg-[#2c3e82] px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                  >
                    Open
                  </button>
                  <button
                    type="button"
                    onClick={() => startForm(window, "CLOSE")}
                    disabled={saving}
                    className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                  >
                    Close
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}

        {!loading && (
          <div>
            <h3 className="text-sm font-semibold text-slate-900 mb-2">Current and upcoming overrides</h3>
            {overrides.length === 0 ? (
              <p className="rounded-xl border border-dashed border-slate-200 p-4 text-sm text-slate-500">
                None. Every window follows its normal schedule.
              </p>
            ) : (
              <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200">
                {overrides.map((item) => (
                  <li key={item.id} className="flex items-center justify-between gap-3 p-4">
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-slate-900">
                        {item.mode === "OPEN" ? "Open" : "Close"} {WINDOW_LABELS[item.window] || item.window}:{" "}
                        {formatRange(item.startKey, item.endKey)}
                      </div>
                      <div className="text-xs text-slate-500 truncate">
                        {[item.note, item.createdByName && `Set by ${item.createdByName}`].filter(Boolean).join(" · ")}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setRemoveTarget(item)}
                      disabled={saving}
                      className="shrink-0 inline-flex items-center gap-1.5 rounded-lg border border-red-200 px-3 py-1.5 text-sm font-medium text-red-600 hover:bg-red-50 disabled:opacity-50"
                    >
                      <Trash2 className="w-4 h-4" />
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      {form && (
        <ConfirmDialog
          title={`${form.mode === "OPEN" ? "Open" : "Close"} ${WINDOW_LABELS[form.window]} window`}
          message={
            form.mode === "OPEN"
              ? "The window will be open on these dates, whatever the normal schedule says. Leave To empty to keep it open until you click Close."
              : "The window will be closed on these dates (inclusive), whatever the normal schedule says."
          }
          confirmLabel={form.mode === "OPEN" ? "Open window" : "Close window"}
          busyLabel="Saving..."
          tone={form.mode === "OPEN" ? "success" : "danger"}
          busy={saving}
          confirmDisabled={Boolean(formError)}
          autoFocusConfirm={false}
          onConfirm={handleSave}
          onCancel={() => setForm(null)}
        >
          <div className="space-y-3 text-left">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block text-sm text-slate-700">
                From
                <DateInput
                  name="startDate"
                  value={form.startDate}
                  onChange={(e) => setForm((current) => ({ ...current, startDate: e.target.value }))}
                  className="mt-1 w-full"
                />
              </label>
              <label className="block text-sm text-slate-700">
                To{form.mode === "OPEN" ? " (optional)" : ""}
                <DateInput
                  name="endDate"
                  value={form.endDate}
                  min={today}
                  onChange={(e) => setForm((current) => ({ ...current, endDate: e.target.value }))}
                  className="mt-1 w-full"
                />
              </label>
            </div>
            <label className="block text-sm text-slate-700">
              Note shown to users (optional)
              <textarea
                value={form.note}
                maxLength={MAX_NOTE_LENGTH}
                rows={2}
                onChange={(e) => setForm((current) => ({ ...current, note: e.target.value }))}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                placeholder="e.g. Approval window reopened for one day."
              />
            </label>
            {formError && <p className="text-sm text-red-600">{formError}</p>}
          </div>
        </ConfirmDialog>
      )}

      {closeTarget && (
        <ConfirmDialog
          title={`Close ${closeTarget.label} window?`}
          message={
            closeTarget.normal.isOpen
              ? `The Admin opening ends now. Its normal schedule is open today, so it stays open until ${formatKey(closeTarget.normal.endKey)}.`
              : `The Admin opening ends now and the window closes. It opens again on its normal schedule.`
          }
          confirmLabel="Close window"
          busyLabel="Closing..."
          tone="danger"
          busy={saving}
          onConfirm={handleCloseNow}
          onCancel={() => setCloseTarget(null)}
        />
      )}

      {removeTarget && (
        <ConfirmDialog
          title="Remove override?"
          message={`${removeTarget.mode === "OPEN" ? "Open" : "Close"} ${
            WINDOW_LABELS[removeTarget.window] || removeTarget.window
          } (${formatRange(removeTarget.startKey, removeTarget.endKey)}) will be removed and the normal schedule will apply for those dates.`}
          confirmLabel="Remove"
          busyLabel="Removing..."
          tone="danger"
          busy={saving}
          onConfirm={handleRemove}
          onCancel={() => setRemoveTarget(null)}
        />
      )}
    </section>
  );
}
