const ExcelJS = require("exceljs");
const { GOAL_PRIORITIES } = require("../constants/goalConstants");

/**
 * Add Goal Excel upload: template builder and file parser.
 * Nothing here touches the database. Parsed rows only fill the Add Goal grid
 * on the page; the grid's own validation and Save Draft / Submit do the rest.
 */

// Template / upload columns, in template order. `key` is the grid field.
const GOAL_IMPORT_COLUMNS = [
  { header: "Goal Description", key: "GoalTitle", width: 60 },
  { header: "Priority", key: "Priority", width: 14 },
  { header: "Weightage (%)", key: "Weightage", width: 16 },
  { header: "Start Date", key: "StartDate", width: 16 },
  { header: "End Date", key: "Timeline", width: 16 },
];

const TEMPLATE_DATA_ROWS = 20;
const TEXT_FORMAT = "@";

// Trim and collapse whitespace (incl. non-breaking spaces).
const cleanText = (value) =>
  String(value ?? "")
    .replace(/ /g, " ")
    .replace(/\s+/g, " ")
    .trim();

// Header and duplicate match key: trimmed, repeated spaces collapsed, case ignored.
const matchKey = (value) => cleanText(value).toLowerCase();

// Header match key: like matchKey, but symbols are ignored too, so
// "Weightage", "Weightage (%)" and "Weightage %" all match.
const headerKey = (value) =>
  cleanText(String(value ?? "").replace(/[^A-Za-z0-9\s]/g, " ")).toLowerCase();

class GoalImportError extends Error {}

// ---------- Template ----------

const buildGoalImportTemplate = async () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Goals", {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  sheet.columns = GOAL_IMPORT_COLUMNS.map(({ header, width }) => ({ header, width }));

  const headerRow = sheet.getRow(1);
  headerRow.font = { bold: true, color: { argb: "FFFFFFFF" } };
  headerRow.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF2C3E82" } };
  headerRow.alignment = { vertical: "middle" };

  for (let rowNumber = 2; rowNumber <= TEMPLATE_DATA_ROWS + 1; rowNumber += 1) {
    const row = sheet.getRow(rowNumber);
    row.getCell(1).alignment = { wrapText: true, vertical: "top" };
    row.getCell(2).dataValidation = {
      type: "list",
      allowBlank: true,
      formulae: [`"${GOAL_PRIORITIES.join(",")}"`],
      showErrorMessage: true,
      errorTitle: "Priority",
      error: `Choose ${GOAL_PRIORITIES.join(", ")}.`,
    };
    row.getCell(3).numFmt = "0.##";
    // Text cells, not date cells: Excel reads a typed date with the PC's
    // regional order (often month first), so 1-3-2027 would become 3 January.
    // As text it stays exactly as typed and the upload reads it as DD-MM-YYYY.
    row.getCell(4).numFmt = TEXT_FORMAT;
    row.getCell(5).numFmt = TEXT_FORMAT;
  }
  sheet.getCell("D1").note = "Type as DD-MM-YYYY, e.g. 01-03-2027 for 1 March 2027.";
  sheet.getCell("E1").note = "Type as DD-MM-YYYY, e.g. 31-05-2027 for 31 May 2027.";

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

const isBlank = (value) => value === null || cleanText(value) === "";

const pad2 = (number) => String(number).padStart(2, "0");

// Excel stores dates as days since 1899-12-30 (exceljs reads date cells as
// UTC Dates). A plain number in a date column is read the same way.
const excelSerialToDate = (serial) =>
  new Date(Math.round((serial - 25569) * 86400 * 1000));

const formatGridDate = (date) =>
  `${pad2(date.getUTCDate())}/${pad2(date.getUTCMonth() + 1)}/${date.getUTCFullYear()}`;

/**
 * Date cell -> the grid's 'DD/MM/YYYY'. Text in DD-MM-YYYY or DD/MM/YYYY is
 * passed on as DD/MM/YYYY; the grid checks it is a real date in range.
 * Anything unreadable is passed on as typed, so the grid flags the cell.
 */
const parseDateValue = (value) => {
  if (isBlank(value)) return "";
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "" : formatGridDate(value);
  }
  if (typeof value === "number") {
    return value > 0 && value < 2958466 ? formatGridDate(excelSerialToDate(value)) : String(value);
  }
  const text = cleanText(value);
  const match = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(text);
  return match ? `${pad2(match[1])}/${pad2(match[2])}/${match[3]}` : text;
};

// 20, "20", "20%" and a percent-formatted cell (stored as 0.2) all give 20.
// Not a number -> "" (the grid then reports the weightage as missing).
const parseWeightageValue = (value, numFmt) => {
  if (isBlank(value)) return "";
  let number;
  if (typeof value === "number") {
    number = String(numFmt || "").includes("%") ? value * 100 : value;
  } else {
    const text = cleanText(value).replace(/\s*%$/, "");
    number = text === "" ? NaN : Number(text);
  }
  if (!Number.isFinite(number)) return "";
  return String(Math.round(number * 1e6) / 1e6);
};

// Case-insensitive match against the form's values; unknown -> "" (the grid
// then asks for a Priority).
const parsePriorityValue = (value) =>
  GOAL_PRIORITIES.find((priority) => priority.toLowerCase() === matchKey(value)) || "";

/**
 * Read the first sheet of an uploaded .xlsx buffer. Headers are in row 1 and
 * matched by name; other columns are ignored; fully empty rows are skipped.
 * Throws GoalImportError when the whole file has to be rejected.
 * Returns [{ rowNumber, GoalTitle, Priority, Weightage, StartDate, Timeline }].
 */
const parseGoalImportFile = async (buffer) => {
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer);
  } catch {
    throw new GoalImportError("The file could not be read. Upload a valid .xlsx file.");
  }

  const sheet = workbook.worksheets[0];
  if (!sheet) {
    throw new GoalImportError("The file has no sheets.");
  }

  // Header name -> column number (first match wins).
  const headerColumns = {};
  sheet.getRow(1).eachCell({ includeEmpty: false }, (cell, columnNumber) => {
    const key = headerKey(rawCellValue(cell));
    if (key && headerColumns[key] === undefined) headerColumns[key] = columnNumber;
  });

  const columns = {};
  GOAL_IMPORT_COLUMNS.forEach(({ header, key }) => {
    const columnNumber = headerColumns[headerKey(header)];
    if (columnNumber === undefined) {
      throw new GoalImportError(`Column '${header}' not found. The first row must hold the column headers.`);
    }
    columns[key] = columnNumber;
  });

  const rows = [];
  for (let rowNumber = 2; rowNumber <= sheet.rowCount; rowNumber += 1) {
    const row = sheet.getRow(rowNumber);
    const cells = {};
    const values = {};
    Object.entries(columns).forEach(([key, columnNumber]) => {
      cells[key] = row.getCell(columnNumber);
      values[key] = rawCellValue(cells[key]);
    });
    if (Object.values(values).every(isBlank)) continue;

    rows.push({
      rowNumber,
      GoalTitle: isBlank(values.GoalTitle)
        ? ""
        : values.GoalTitle instanceof Date
          ? formatGridDate(values.GoalTitle)
          : cleanText(values.GoalTitle),
      Priority: parsePriorityValue(values.Priority),
      Weightage: parseWeightageValue(values.Weightage, cells.Weightage.numFmt),
      StartDate: parseDateValue(values.StartDate),
      Timeline: parseDateValue(values.Timeline),
    });
  }

  if (rows.length === 0) {
    throw new GoalImportError("The file has no goal rows below the header row.");
  }

  return rows;
};

module.exports = {
  GOAL_IMPORT_COLUMNS,
  GoalImportError,
  buildGoalImportTemplate,
  parseGoalImportFile,
  matchKey,
};
