const ExcelJS = require("exceljs");
const { TASK_PRIORITIES, TaskStatus } = require("../constants/taskConstants");

/**
 * Task Tracker Excel upload (My Tasks and Assign Task): template builder and
 * file parser. Nothing here touches the database. Parsed rows only fill the
 * task rows on the page; the page's own validation and Submit do the rest.
 *
 * mode "my"     - Project, Task Name, Priority, Due Date, Status
 * mode "assign" - Employee first, then the same columns
 */

// A new task can start in any status except Completed (same as a new row
// on the page).
const TASK_IMPORT_STATUSES = Object.freeze([TaskStatus.NOT_STARTED, TaskStatus.STARTED, TaskStatus.IN_PROGRESS]);

// `key` is the field in a parsed row; `listKey` names the hidden-sheet list
// used as the cell's dropdown.
const COLUMN_DEFS = {
  employee: { header: "Employee", key: "employee", width: 38, required: true, listKey: "employees" },
  project: { header: "Project", key: "project", width: 30, required: false, listKey: "projects" },
  taskName: { header: "Task Name", key: "taskName", width: 60, required: true },
  priority: { header: "Priority", key: "priority", width: 14, required: true, listKey: "priorities" },
  dueDate: { header: "Due Date", key: "dueDate", width: 16, required: true },
  status: { header: "Status", key: "status", width: 16, required: false, listKey: "statuses" },
};

const columnsFor = (mode) => [
  ...(mode === "assign" ? [COLUMN_DEFS.employee] : []),
  COLUMN_DEFS.project,
  COLUMN_DEFS.taskName,
  COLUMN_DEFS.priority,
  COLUMN_DEFS.dueDate,
  COLUMN_DEFS.status,
];

const TEMPLATE_DATA_ROWS = 50;
const LIST_SHEET = "Lists";
const DATE_FORMAT = "dd-mm-yyyy";

const NBSP = new RegExp(String.fromCharCode(160), "g");

// Trim and collapse whitespace (incl. non-breaking spaces).
const cleanText = (value) =>
  String(value ?? "")
    .replace(NBSP, " ")
    .replace(/\s+/g, " ")
    .trim();

// Value and duplicate match key: trimmed, repeated spaces collapsed, case ignored.
const matchKey = (value) => cleanText(value).toLowerCase();

// Header match key: like matchKey, but symbols are ignored too.
const headerKey = (value) =>
  cleanText(String(value ?? "").replace(/[^A-Za-z0-9\s]/g, " ")).toLowerCase();

// "Name (Employee Code)", as in the template's Employee dropdown.
const employeeLabel = (employee) =>
  employee.EmployeeCode ? `${cleanText(employee.FullName)} (${cleanText(employee.EmployeeCode)})` : cleanText(employee.FullName);

class TaskImportError extends Error {}

// ---------- Template ----------

const columnLetter = (number) => {
  let letters = "";
  let n = number;
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
};

/**
 * Template for one user. lists = { employees: [label], projects: [name] }
 * (employees only in assign mode). Dropdown values live on a hidden sheet,
 * so long lists work and the visible sheet stays clean.
 */
const buildTaskImportTemplate = async (mode, lists = {}) => {
  const columns = columnsFor(mode);
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(mode === "assign" ? "Assign Tasks" : "My Tasks", {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  const listSheet = workbook.addWorksheet(LIST_SHEET, { state: "veryHidden" });

  // Hidden sheet: one list per column, header in row 1.
  const listValues = {
    employees: lists.employees || [],
    projects: lists.projects || [],
    priorities: [...TASK_PRIORITIES],
    statuses: [...TASK_IMPORT_STATUSES],
  };
  const listRanges = {};
  Object.entries(listValues).forEach(([listKey, values], index) => {
    const column = index + 1;
    const letter = columnLetter(column);
    listSheet.getCell(1, column).value = listKey;
    values.forEach((value, i) => {
      listSheet.getCell(i + 2, column).value = value;
    });
    if (values.length > 0) {
      listRanges[listKey] = `${LIST_SHEET}!$${letter}$2:$${letter}$${values.length + 1}`;
    }
  });

  sheet.columns = columns.map(({ header, width }) => ({ header, width }));

  const headerRow = sheet.getRow(1);
  headerRow.font = { bold: true, color: { argb: "FFFFFFFF" } };
  headerRow.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF2C3E82" } };
  headerRow.alignment = { vertical: "middle" };

  for (let rowNumber = 2; rowNumber <= TEMPLATE_DATA_ROWS + 1; rowNumber += 1) {
    const row = sheet.getRow(rowNumber);
    columns.forEach((column, index) => {
      const cell = row.getCell(index + 1);
      if (column.key === "taskName") {
        cell.alignment = { wrapText: true, vertical: "top" };
      } else if (column.key === "dueDate") {
        cell.numFmt = DATE_FORMAT;
        cell.dataValidation = {
          type: "date",
          operator: "greaterThan",
          allowBlank: true,
          formulae: [new Date(Date.UTC(2000, 0, 1))],
          showErrorMessage: true,
          errorTitle: "Due Date",
          error: "Enter a date as DD-MM-YYYY, e.g. 31-01-2027.",
        };
      } else if (column.listKey && listRanges[column.listKey]) {
        cell.dataValidation = {
          type: "list",
          allowBlank: !column.required,
          formulae: [listRanges[column.listKey]],
          showErrorMessage: true,
          errorTitle: column.header,
          error: `${column.header}: pick a value from the list.`,
        };
      }
    });
  }

  columns.forEach((column, index) => {
    const cell = sheet.getRow(1).getCell(index + 1);
    if (column.key === "dueDate") cell.note = "Date as DD-MM-YYYY, e.g. 31-01-2027.";
    if (column.key === "employee") cell.note = "Pick from the list: Name (Employee Code).";
    if (column.key === "project") cell.note = "Optional. Leave blank for a task outside any project.";
    if (column.key === "status") cell.note = `Optional. ${TASK_IMPORT_STATUSES.join(", ")}. Blank = Not Started.`;
  });

  return workbook.xlsx.writeBuffer();
};

// ---------- Parsing ----------

// A cell's own value: formula results and rich text / hyperlinks unwrapped.
const rawCellValue = (cell) => {
  const value = cell.value;
  if (value === null || value === undefined) return null;
  if (value instanceof Date || typeof value !== "object") return value;
  if (Array.isArray(value.richText)) return value.richText.map((part) => part.text).join("");
  if (value.result !== undefined) {
    const { result } = value;
    return result instanceof Date || typeof result !== "object" ? result : null;
  }
  if (value.text !== undefined) return String(value.text);
  if (value.error) return null;
  return cell.text ?? null;
};

const isBlank = (value) => value === null || value === undefined || cleanText(value) === "";

const pad2 = (number) => String(number).padStart(2, "0");

const dateKeyOf = (year, month, day) => {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    Number.isNaN(date.getTime()) ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return `${year}-${pad2(month)}-${pad2(day)}`;
};

// Excel stores dates as days since 1899-12-30 (exceljs reads date cells as
// UTC Dates). A plain number in the date column is read the same way.
const excelSerialToDate = (serial) => new Date(Math.round((serial - 25569) * 86400 * 1000));

const utcDateKey = (date) => dateKeyOf(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());

/**
 * Due Date cell -> { value: 'YYYY-MM-DD' or '', raw: text when unreadable }.
 * Accepts date cells, Excel serial numbers and text in DD-MM-YYYY (also
 * DD/MM/YYYY, DD.MM.YYYY) or YYYY-MM-DD.
 */
const parseDateValue = (value) => {
  if (isBlank(value)) return { value: "", raw: "" };
  if (value instanceof Date) {
    const key = Number.isNaN(value.getTime()) ? null : utcDateKey(value);
    return key ? { value: key, raw: "" } : { value: "", raw: cleanText(value) };
  }
  if (typeof value === "number") {
    const key = value > 0 && value < 2958466 ? utcDateKey(excelSerialToDate(value)) : null;
    return key ? { value: key, raw: "" } : { value: "", raw: String(value) };
  }
  const text = cleanText(value);
  let match = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(text);
  if (match) {
    const key = dateKeyOf(Number(match[3]), Number(match[2]), Number(match[1]));
    if (key) return { value: key, raw: "" };
  }
  match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  if (match) {
    const key = dateKeyOf(Number(match[1]), Number(match[2]), Number(match[3]));
    if (key) return { value: key, raw: "" };
  }
  return { value: "", raw: text };
};

// Plain text of a cell (a date typed into a text column is shown as DD-MM-YYYY).
const textValue = (value) => {
  if (isBlank(value)) return "";
  if (value instanceof Date) {
    const key = utcDateKey(value);
    return key ? key.split("-").reverse().join("-") : "";
  }
  return cleanText(value);
};

/**
 * Read the first sheet of an uploaded .xlsx buffer. Headers are in row 1 and
 * matched by name; other columns are ignored; fully empty rows are skipped.
 * Throws TaskImportError when the whole file has to be rejected.
 * Returns [{ rowNumber, employee, project, taskName, priority, status,
 * dueDate, dueDateRaw }] with cell text (dueDate as YYYY-MM-DD or '').
 */
const parseTaskImportFile = async (buffer, mode) => {
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer);
  } catch {
    throw new TaskImportError("The file could not be read. Upload a valid .xlsx file.");
  }

  const sheet = workbook.worksheets[0];
  if (!sheet) throw new TaskImportError("The file has no sheets.");

  // Header name -> column number (first match wins).
  const headerColumns = {};
  sheet.getRow(1).eachCell({ includeEmpty: false }, (cell, columnNumber) => {
    const key = headerKey(rawCellValue(cell));
    if (key && headerColumns[key] === undefined) headerColumns[key] = columnNumber;
  });

  const columns = {};
  columnsFor(mode).forEach(({ header, key, required }) => {
    const columnNumber = headerColumns[headerKey(header)];
    if (columnNumber === undefined) {
      if (required) {
        throw new TaskImportError(`Column '${header}' not found. The first row must hold the column headers.`);
      }
      return;
    }
    columns[key] = columnNumber;
  });

  const rows = [];
  for (let rowNumber = 2; rowNumber <= sheet.rowCount; rowNumber += 1) {
    const row = sheet.getRow(rowNumber);
    const values = {};
    Object.entries(columns).forEach(([key, columnNumber]) => {
      values[key] = rawCellValue(row.getCell(columnNumber));
    });
    if (Object.values(values).every(isBlank)) continue;

    const due = parseDateValue(values.dueDate);
    rows.push({
      rowNumber,
      employee: textValue(values.employee),
      project: textValue(values.project),
      taskName: textValue(values.taskName),
      priority: textValue(values.priority),
      status: textValue(values.status),
      dueDate: due.value,
      dueDateRaw: due.raw,
    });
  }

  if (rows.length === 0) {
    throw new TaskImportError("The file has no task rows below the header row.");
  }

  return rows;
};

module.exports = {
  TASK_IMPORT_STATUSES,
  TaskImportError,
  buildTaskImportTemplate,
  parseTaskImportFile,
  employeeLabel,
  matchKey,
};
