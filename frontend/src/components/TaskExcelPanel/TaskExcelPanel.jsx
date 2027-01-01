import { useRef, useState } from "react";
import {
  downloadTaskTemplate,
  getTaskApiError,
  importTaskSheet,
} from "../../services/taskService";
import { TASK_PRIORITIES } from "../../utils/taskStatus";
import { NEW_TASK_STATUSES } from "../../utils/taskImport";

const COLUMNS = {
  my: [
    { name: "Project", required: false },
    { name: "Task Name", required: true },
    { name: "Priority", required: true },
    { name: "Due Date", required: true },
    { name: "Status", required: false },
  ],
  assign: [
    { name: "Employee", required: true },
    { name: "Project", required: false },
    { name: "Task Name", required: true },
    { name: "Priority", required: true },
    { name: "Due Date", required: true },
    { name: "Status", required: false },
  ],
};

/**
 * Excel upload box for My Tasks (mode "my") and Assign Task (mode
 * "assign"): Download Template, Upload Excel, the Excel format note and the
 * upload summary. Uploading saves nothing: the backend reads the file and
 * skips duplicates of open tasks / earlier file rows, then
 * onRows(rows) adds the rows to the page and returns (or resolves to)
 * { loaded, skipped: [{ rowNumber, reason }], problems } for the summary.
 */
export default function TaskExcelPanel({
  mode,
  onRows,
  submitLabel = "Submit",
  note = null,
}) {
  const fileInputRef = useRef(null);
  const [downloading, setDownloading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState("");
  const [report, setReport] = useState(null);

  const download = async () => {
    setError("");
    setDownloading(true);
    try {
      await downloadTaskTemplate(mode);
    } catch (err) {
      console.error("Task template download failed", err);
      setError("Unable to download the template. Try again.");
    } finally {
      setDownloading(false);
    }
  };

  const upload = async (file) => {
    setError("");
    setReport(null);
    if (!file.name.toLowerCase().endsWith(".xlsx")) {
      setError("Only .xlsx files can be uploaded.");
      return;
    }

    setImporting(true);
    try {
      let data;
      try {
        data = await importTaskSheet(mode, file);
      } catch (err) {
        setError(
          `${getTaskApiError(err, "Unable to read the Excel file.").message} No tasks were loaded.`,
        );
        return;
      }
      const result = await onRows(data.rows || []);
      const skipped = [...(data.skipped || []), ...(result.skipped || [])].sort(
        (a, b) => a.rowNumber - b.rowNumber,
      );
      setReport({ loaded: result.loaded, problems: result.problems, skipped });
    } finally {
      setImporting(false);
    }
  };

  const columns = COLUMNS[mode];

  return (
    <div className="mb-3">
      <div className="flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <p className="text-sm font-semibold text-slate-800">
            Listed your tasks in Excel?
            {note && (
              <span className="ml-3 text-xs text-[#b3403f]">{note}</span>
            )}
          </p>
          <p className="text-xs text-slate-500">
            Upload the file to fill the task rows below. Nothing is saved until
            you click {submitLabel}.
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap gap-2 sm:flex-nowrap">
          <button
            type="button"
            onClick={download}
            disabled={downloading}
            className="inline-flex cursor-pointer items-center gap-1.5 whitespace-nowrap border border-[#2c3e82] bg-white px-3.5 py-1.5 text-xs font-semibold text-[#2c3e82] shadow-sm transition hover:bg-blue-50 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {downloading ? "Downloading..." : "Download Excel Template"}
          </button>
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={importing}
            className="inline-flex cursor-pointer items-center gap-1.5 whitespace-nowrap border border-[#2c3e82] bg-[#2c3e82] px-3.5 py-1.5 text-xs font-semibold text-white shadow-sm transition hover:bg-[#1f2c61] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {importing ? "Reading file..." : "Upload Excel Template"}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) upload(file);
            }}
          />
        </div>
      </div>

      {error && (
        <div
          className="mt-3 border border-red-200 bg-red-50 p-3 text-sm font-medium text-red-700"
          role="alert"
        >
          {error}
        </div>
      )}

      {report && (
        <div
          className={`mt-3 border p-3 text-sm ${
            report.loaded > 0
              ? "border-green-200 bg-green-50 text-green-800"
              : "border-amber-200 bg-amber-50 text-amber-900"
          }`}
          role="status"
        >
          <p className="font-semibold">
            {report.loaded} {report.loaded === 1 ? "row" : "rows"} loaded ·{" "}
            {report.skipped.length} skipped as duplicates · {report.problems}{" "}
            with problems to fix
          </p>
          <p className="mt-1 text-xs">
            {report.loaded > 0
              ? `Review the new rows${report.problems > 0 ? " and fix the highlighted cells" : ""}, then click ${submitLabel}.`
              : "No rows were added."}
          </p>
          {report.skipped.length > 0 && (
            <ul className="mt-2 list-disc pl-5 text-xs">
              {report.skipped.map((skip) => (
                <li key={`skip-${skip.rowNumber}`}>
                  Row {skip.rowNumber} skipped: {skip.reason}.
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
