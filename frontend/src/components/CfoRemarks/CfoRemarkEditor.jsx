import { useEffect, useState } from "react";
import {
  CFO_REMARK_MAX_LENGTH,
  getUserCfoRemark,
  saveUserCfoRemark,
} from "../../services/cfoRemarkService";
import { formatFiscalQuarterLabel } from "../../utils/fiscalQuarter";
import { formatServerDateTime } from "../../utils/dateTime";

/**
 * CFO only: the overall remark on a user for a quarter, on the user's goals
 * in Goal Review & Approval. The server says whether it applies (the user
 * has submitted goals) and whether the CFO approval window allows editing;
 * otherwise a saved remark is shown read-only.
 * Give it a `key` of user + quarter so each pair starts fresh.
 */
const CfoRemarkEditor = ({ userId, quarter }) => {
  const [info, setInfo] = useState(null);
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  useEffect(() => {
    let ignore = false;
    getUserCfoRemark(userId, quarter)
      .then((data) => {
        if (ignore) return;
        setInfo(data);
        setText(data?.remark?.remark || "");
      })
      .catch((err) => {
        if (!ignore) setError(err.response?.data?.message || "Failed to load the CFO remark.");
      });
    return () => {
      ignore = true;
    };
  }, [userId, quarter]);

  const saved = info?.remark;
  const canEdit = info?.canEdit === true;
  const trimmed = text.trim();
  const unchanged = trimmed === (saved?.remark || "");

  const handleSave = async () => {
    setError("");
    setSuccess("");
    setSaving(true);
    try {
      const result = await saveUserCfoRemark(userId, quarter, trimmed);
      setInfo((previous) => ({ ...previous, remark: result.data }));
      setText(result.data.remark);
      setSuccess(result.message);
    } catch (err) {
      setError(err.response?.data?.message || "Failed to save the CFO remark.");
    } finally {
      setSaving(false);
    }
  };

  // Nothing to show: still loading, no submitted goals in the quarter, or
  // the window is closed and no remark was saved.
  if (!error && (!info?.hasSubmittedGoals || (!canEdit && !saved))) return null;

  return (
    <div className="bg-white shadow rounded-lg p-4 mb-4">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <label htmlFor="cfo-remark" className="text-sm font-semibold text-gray-700">
          CFO Remarks{" "}
          <span className="text-xs font-normal text-gray-500">
            {formatFiscalQuarterLabel(quarter)}
            {canEdit && " · Optional"}
          </span>
        </label>
        {/* {saved && (
          <span className="text-xs text-gray-500">
            Last updated: {formatServerDateTime(saved.updatedDate)}
          </span>
        )} */}
      </div>

      {info && canEdit && (
        <>
          <textarea
            id="cfo-remark"
            rows={3}
            value={text}
            maxLength={CFO_REMARK_MAX_LENGTH}
            disabled={saving}
            onChange={(e) => {
              setText(e.target.value);
              setError("");
              setSuccess("");
            }}
            placeholder="Add one overall remark for this employee for the quarter."
            className="w-full border border-gray-200 rounded-lg bg-white px-3 py-2 text-sm text-gray-700 resize-y focus:outline-none focus:ring-2 focus:ring-indigo-500"
          />
          <div className="flex items-center justify-between gap-3 mt-1">
            <span className="text-xs text-gray-500">
              {text.length}/{CFO_REMARK_MAX_LENGTH}
            </span>
            <button
              type="button"
              onClick={handleSave}
              disabled={saving || !trimmed || unchanged}
              className="text-sm bg-indigo-600 hover:bg-indigo-700 text-white px-4 py-1.5 rounded-md font-semibold transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {saving ? "Saving..." : "Save"}
            </button>
          </div>
        </>
      )}

      {info && !canEdit && saved && (
        <p id="cfo-remark" className="text-sm text-gray-700 whitespace-pre-wrap wrap-break-word">
          {saved.remark}
        </p>
      )}

      {error && (
        <p role="alert" className="mt-2 text-sm text-red-600">
          {error}
        </p>
      )}
      {success && (
        <p role="status" className="mt-2 text-sm text-emerald-700">
          {success}
        </p>
      )}
    </div>
  );
};

export default CfoRemarkEditor;
