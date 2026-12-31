const { poolPromise, sql } = require("../config/db");
const xlsx = require("xlsx");
const ExcelJS = require("exceljs");
const fs = require("fs");
const {
  registerUser,
  issueTemporaryPassword,
} = require("../services/authService");
const welcomeMailQueue = require("../services/welcomeMailQueue");
const userActivationService = require("../services/userActivationService");
const passwordHistoryModel = require("../models/passwordHistoryModel");
const withTransaction = require("../utils/withTransaction");
const sessionService = require("../services/sessionService");
const logger = require("../utils/logger");
const path = require("path");
const {
  importEmployees: importEmployeeFile,
  ImportValidationError,
} = require("../services/employeeImportService");

const REPORTING_HIERARCHY_FIELDS = [
  "ReportingManagerID",
  "HODID",
  "BusinessHeadID",
];
const ROLE_RANKS = {
  Employee: 1,
  Manager: 2,
  HOD: 3,
  BusinessHead: 4,
};

const ALLOWED_ROLE_NAMES = Object.keys(ROLE_RANKS).join(", ");

const hasHierarchyValue = (value) =>
  value !== null && value !== undefined && String(value).trim() !== "";

const getRoleRank = (role) => {
  if (!role) return null;
  const normalizedRole = String(role).trim();
  return ROLE_RANKS[normalizedRole] ?? null;
};

const validateReportingHierarchyFixed = ({
  Role,
  ReportingManagerID,
  HODID,
  BusinessHeadID,
}) => {
  const role = String(Role ?? "").trim();
  const rank = getRoleRank(role);
  const errors = [];

  if (rank === null) {
    errors.push(
      `Role: invalid value '${Role}'. Allowed values are ${ALLOWED_ROLE_NAMES}.`,
    );
    return { isValid: false, errors };
  }

  if (role === "BusinessHead") {
    return { isValid: true, errors: [] };
  }

  const suppliedFields = REPORTING_HIERARCHY_FIELDS.filter((field) => {
    const value = { ReportingManagerID, HODID, BusinessHeadID }[field];
    return hasHierarchyValue(value);
  });

  if (suppliedFields.length === 0) {
    errors.push(
      `At least one of ReportingManagerID, HODID, BusinessHeadID is required for role '${role}'.`,
    );
    return { isValid: false, errors };
  }

  return { isValid: true, errors: [] };
};

const validateReportingHierarchyWithDb = async ({
  Role,
  ReportingManagerID,
  HODID,
  BusinessHeadID,
}) => {
  const role = String(Role ?? "").trim();
  const roleRank = getRoleRank(role);
  const errors = [];

  if (roleRank === null) {
    return {
      isValid: false,
      errors: [
        `Role: invalid value '${Role}'. Allowed values are ${ALLOWED_ROLE_NAMES}.`,
      ],
    };
  }

  const pool = await poolPromise;

  for (const field of REPORTING_HIERARCHY_FIELDS) {
    const rawValue = { ReportingManagerID, HODID, BusinessHeadID }[field];

    if (!hasHierarchyValue(rawValue)) {
      continue;
    }

    const userId = Number(rawValue);
    if (Number.isNaN(userId)) {
      errors.push(
        `${field}: selected value '${rawValue}' is not a valid UserID.`,
      );
      continue;
    }

    const request = pool.request();
    request.input("UserID", sql.Int, userId);

    const userResult = await request.query(`
            SELECT TOP 1 UserID, Role, IsActive
            FROM dbo.Users
            WHERE UserID = @UserID
        `);

    const selectedUser = userResult.recordset[0];

    if (!selectedUser) {
      errors.push(`${field}: selected user does not exist.`);
      continue;
    }

    const isActive =
      selectedUser.IsActive === 1 ||
      selectedUser.IsActive === true ||
      selectedUser.IsActive === "1";
    if (!isActive) {
      errors.push(`${field}: selected user is inactive.`);
      continue;
    }

    const selectedUserRole = String(selectedUser.Role ?? "").trim();
    const selectedUserRoleRank = getRoleRank(selectedUserRole);

    if (selectedUserRoleRank === null) {
      errors.push(
        `${field}: selected user's Role '${selectedUserRole}' is invalid.`,
      );
      continue;
    }

    if (selectedUserRoleRank <= roleRank) {
      errors.push(
        `${field}: selected user's Role '${selectedUserRole}' does not outrank '${role}'.`,
      );
    }
  }

  return {
    isValid: errors.length === 0,
    errors,
  };
};

// Helper function to slugify names for username/email generation
const slugify = (str) =>
  String(str || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]/g, "");

/**
 * Get Dropdown Data (Active Employees & Departments) for Add Employee Form
 */
const getDropdownData = async (req, res) => {
  try {
    const pool = await poolPromise;

    const usersResult = await pool.request().query(`
            SELECT UserID, FirstName, LastName, Role, Designation
            FROM dbo.Users
            WHERE IsActive = 1
            ORDER BY FirstName, LastName
        `);

    const deptResult = await pool.request().query(`
            SELECT DepartmentID, DepartmentName
            FROM dbo.Departments
            ORDER BY DepartmentName
        `);

    return res.status(200).json({
      success: true,
      data: {
        employees: usersResult.recordset,
        departments: deptResult.recordset,
      },
    });
  } catch (error) {
    console.error("Get Dropdown Data Error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error while fetching dropdown data.",
      errors: error.message,
    });
  }
};

/**
 * Get All Employees List for List Employees Page
 */
const getAllEmployees = async (req, res) => {
  try {
    const pool = await poolPromise;

    const result = await pool.request().query(`
            SELECT 
                u.UserID, 
                u.EmployeeCode, 
                u.Username, 
                u.Email, 
                u.FirstName, 
                u.LastName, 
                u.Role, 
                u.IsActive, 
                u.DefaultPasswordFlag,
                u.MobileNo,
                u.DepartmentID,
                u.Designation,
                u.Grade,
                u.Post,
                u.ReportingManagerID,
                u.HODID,
                u.BusinessHeadID,
                d.DepartmentName
            FROM dbo.Users u
            LEFT JOIN dbo.Departments d ON u.DepartmentID = d.DepartmentID
            ORDER BY u.CreatedDate DESC
        `);

    return res.status(200).json({
      success: true,
      data: result.recordset,
    });
  } catch (error) {
    console.error("Get All Employees Error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error while fetching employees list.",
      errors: error.message,
    });
  }
};

/**
 * Generate and Download Excel Template with Working Excel Range Dropdowns using ExcelJS
 */
const downloadTemplate = async (req, res) => {
  try {
    const pool = await poolPromise;

    // Fetch active departments, employee names, and roles
    const deptsResult = await pool
      .request()
      .query(
        "SELECT DepartmentName FROM dbo.Departments ORDER BY DepartmentName",
      );
    const usersResult = await pool
      .request()
      .query(
        "SELECT (FirstName + ' ' + LastName) AS FullName FROM dbo.Users WHERE IsActive = 1 ORDER BY FirstName",
      );

    const departments = deptsResult.recordset.map((d) => d.DepartmentName);
    const employees = usersResult.recordset.map((e) => e.FullName);
    const roles = ["Employee", "Manager", "HOD", "BusinessHead"];

    const workbook = new ExcelJS.Workbook();

    // 1. Create a hidden lookup worksheet to store dropdown master lists safely
    const lookupSheet = workbook.addWorksheet("Dropdowns");
    lookupSheet.state = "hidden";

    departments.forEach((dept, index) => {
      lookupSheet.getCell(`A${index + 1}`).value = dept;
    });
    roles.forEach((role, index) => {
      lookupSheet.getCell(`B${index + 1}`).value = role;
    });
    employees.forEach((emp, index) => {
      lookupSheet.getCell(`C${index + 1}`).value = emp;
    });

    // 2. Create the main Employee Template worksheet
    const worksheet = workbook.addWorksheet("EmployeeTemplate");

    worksheet.columns = [
      { header: "EmployeeCode", key: "EmployeeCode", width: 15 },
      { header: "FirstName", key: "FirstName", width: 15 },
      { header: "LastName", key: "LastName", width: 15 },
      { header: "Email", key: "Email", width: 25 },
      { header: "MobileNo", key: "MobileNo", width: 15 },
      { header: "Department", key: "Department", width: 20 },
      { header: "Designation", key: "Designation", width: 20 },
      { header: "Grade", key: "Grade", width: 10 },
      { header: "Post", key: "Post", width: 15 },
      { header: "Role", key: "Role", width: 15 },
      { header: "ReportingManager", key: "ReportingManager", width: 25 },
      { header: "HOD", key: "HOD", width: 25 },
      { header: "BusinessHead", key: "BusinessHead", width: 25 },
    ];

    // Add sample row
    worksheet.addRow({
      EmployeeCode: "EMP001",
      FirstName: "John",
      LastName: "Doe",
      Email: "",
      MobileNo: "9876543210",
      Department: departments[0] || "",
      Designation: "Developer",
      Grade: "L3",
      Post: "Software Eng",
      Role: "Employee",
      ReportingManager: "",
      HOD: "",
      BusinessHead: "",
    });

    const maxRow = 200;
    const deptCount = Math.max(departments.length, 1);
    const roleCount = Math.max(roles.length, 1);
    const empCount = Math.max(employees.length, 1);

    for (let i = 2; i <= maxRow; i++) {
      worksheet.getCell(`F${i}`).dataValidation = {
        type: "list",
        allowBlank: true,
        formulae: [`Dropdowns!$A$1:$A$${deptCount}`],
      };

      worksheet.getCell(`J${i}`).dataValidation = {
        type: "list",
        allowBlank: true,
        formulae: [`Dropdowns!$B$1:$B$${roleCount}`],
      };

      worksheet.getCell(`K${i}`).dataValidation = {
        type: "list",
        allowBlank: true,
        formulae: [`Dropdowns!$C$1:$C$${empCount}`],
      };

      worksheet.getCell(`L${i}`).dataValidation = {
        type: "list",
        allowBlank: true,
        formulae: [`Dropdowns!$C$1:$C$${empCount}`],
      };

      worksheet.getCell(`M${i}`).dataValidation = {
        type: "list",
        allowBlank: true,
        formulae: [`Dropdowns!$C$1:$C$${empCount}`],
      };
    }

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    res.setHeader(
      "Content-Disposition",
      "attachment; filename=Employee_Upload_Template.xlsx",
    );

    await workbook.xlsx.write(res);
    res.end();
  } catch (error) {
    console.error("Download Template Error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to generate template." });
  }
};

/**
 * Create a Single Employee Manually
 */
const createEmployee = async (req, res) => {
  try {
    const {
      EmployeeCode,
      Username,
      Email,
      FirstName,
      LastName,
      MobileNo,
      DepartmentID,
      Designation,
      Grade,
      Post,
      ReportingManagerID,
      HODID,
      BusinessHeadID,
      Role,
    } = req.body;

    const roleValue = Role || "Employee";
    const fixedValidation = validateReportingHierarchyFixed({
      Role: roleValue,
      ReportingManagerID,
      HODID,
      BusinessHeadID,
    });

    if (!fixedValidation.isValid) {
      return res.status(400).json({
        success: false,
        message: "Reporting hierarchy validation failed.",
        errors: fixedValidation.errors,
      });
    }

    const dbValidation = await validateReportingHierarchyWithDb({
      Role: roleValue,
      ReportingManagerID,
      HODID,
      BusinessHeadID,
    });

    if (!dbValidation.isValid) {
      return res.status(400).json({
        success: false,
        message: "Reporting hierarchy validation failed.",
        errors: dbValidation.errors,
      });
    }

    const firstSlug = slugify(FirstName);
    const lastSlug = slugify(LastName);
    const finalUsername =
      Username || (firstSlug && lastSlug ? `${firstSlug}.${lastSlug}` : "");

    // Email is mandatory (the welcome email carries the temporary password),
    // so it is no longer made up from the name; registerUser rejects it blank.
    const userData = {
      EmployeeCode: EmployeeCode || null,
      Username: finalUsername,
      Email: typeof Email === "string" ? Email.trim() : Email,
      FirstName: FirstName,
      LastName: LastName,
      MobileNo: MobileNo || null,
      DepartmentID: DepartmentID || null,
      Designation: Designation || null,
      Grade: Grade || null,
      Post: Post || null,
      ReportingManagerID: ReportingManagerID || null,
      HODID: HODID || null,
      BusinessHeadID: BusinessHeadID || null,
      Role: roleValue,
    };

    const result = await registerUser(userData);

    if (!result.success) {
      return res.status(400).json({
        success: false,
        message: result.message,
        errors: result.errors || [],
      });
    }

    // The user is committed at this point; a mail failure does not undo it.
    let welcomeMailSent = true;
    try {
      await welcomeMailQueue.sendNow({
        user: { ...userData, UserID: result.data.UserID },
        temporaryPassword: result.temporaryPassword,
        source: "single-add",
      });
    } catch (mailError) {
      // Already logged by the queue (without the password).
      welcomeMailSent = false;
    }

    return res.status(201).json({
      success: true,
      message: welcomeMailSent
        ? "Employee created successfully. A welcome email with a temporary password has been sent."
        : "User created, but the welcome email could not be sent. Use Resend Credentials.",
      warning: !welcomeMailSent,
      data: { ...result.data, welcomeMailSent },
    });
  } catch (error) {
    console.error("Create Employee Error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error while creating employee.",
      errors: error.message,
    });
  }
};

/**
 * Update a single employee's details and reporting hierarchy.
 */
const updateEmployee = async (req, res) => {
  try {
    const userId = Number(req.params.userId);
    if (!Number.isInteger(userId) || userId <= 0)
      return res
        .status(400)
        .json({ success: false, message: "Invalid employee ID." });
    const {
      EmployeeCode,
      Username,
      Email,
      FirstName,
      LastName,
      MobileNo,
      DepartmentID,
      Designation,
      Grade,
      Post,
      ReportingManagerID,
      HODID,
      BusinessHeadID,
      Role,
      IsActive,
    } = req.body;
    if (!FirstName || !Username || !Email || !Role)
      return res.status(400).json({
        success: false,
        message: "First name, username, email, and role are required.",
      });

    const fixedValidation = validateReportingHierarchyFixed({
      Role,
      ReportingManagerID,
      HODID,
      BusinessHeadID,
    });
    if (!fixedValidation.isValid)
      return res.status(400).json({
        success: false,
        message: "Reporting hierarchy validation failed.",
        errors: fixedValidation.errors,
      });
    const dbValidation = await validateReportingHierarchyWithDb({
      Role,
      ReportingManagerID,
      HODID,
      BusinessHeadID,
    });
    if (!dbValidation.isValid)
      return res.status(400).json({
        success: false,
        message: "Reporting hierarchy validation failed.",
        errors: dbValidation.errors,
      });

    const request = (await poolPromise).request();
    request.input("UserID", sql.Int, userId);
    request.input("EmployeeCode", sql.VarChar, EmployeeCode || null);
    request.input("Username", sql.VarChar, Username.trim());
    request.input("Email", sql.NVarChar, Email.trim());
    request.input("FirstName", sql.NVarChar, FirstName.trim());
    request.input("LastName", sql.NVarChar, LastName?.trim() || null);
    request.input("MobileNo", sql.VarChar, MobileNo || null);
    request.input("DepartmentID", sql.Int, DepartmentID || null);
    request.input("Designation", sql.NVarChar, Designation || null);
    request.input("Grade", sql.NVarChar, Grade || null);
    request.input("Post", sql.VarChar, Post || null);
    request.input("ReportingManagerID", sql.Int, ReportingManagerID || null);
    request.input("HODID", sql.Int, HODID || null);
    request.input("BusinessHeadID", sql.Int, BusinessHeadID || null);
    request.input("Role", sql.VarChar, Role);
    request.input("IsActive", sql.Bit, IsActive !== false);
    const result = await request.query(
      `UPDATE dbo.Users SET EmployeeCode=@EmployeeCode, Username=@Username, Email=@Email, FirstName=@FirstName, LastName=@LastName, MobileNo=@MobileNo, DepartmentID=@DepartmentID, Designation=@Designation, Grade=@Grade, Post=@Post, ReportingManagerID=@ReportingManagerID, HODID=@HODID, BusinessHeadID=@BusinessHeadID, Role=@Role, IsActive=@IsActive, ModifiedDate=GETDATE() WHERE UserID=@UserID`,
    );
    if (result.rowsAffected[0] === 0)
      return res
        .status(404)
        .json({ success: false, message: "Employee not found." });
    // Set inactive: logged out on every device.
    if (IsActive === false) {
      await sessionService.revokeAllUserSessions(
        await poolPromise,
        userId,
        sessionService.RevokedReason.DEACTIVATED,
      );
    }
    return res.json({
      success: true,
      message: "Employee updated successfully.",
    });
  } catch (error) {
    console.error("Update Employee Error:", error);
    const duplicate = error.number === 2627 || error.number === 2601;
    return res.status(duplicate ? 400 : 500).json({
      success: false,
      message: duplicate
        ? "Employee code, username, or email is already in use."
        : "Failed to update employee.",
    });
  }
};

// Soft deletion preserves goal and audit history while immediately blocking login.
const deleteEmployee = async (req, res) => {
  try {
    const userId = Number(req.params.userId);
    if (!Number.isInteger(userId) || userId <= 0)
      return res
        .status(400)
        .json({ success: false, message: "Invalid employee ID." });
    const pool = await poolPromise;
    const transaction = new sql.Transaction(pool);
    await transaction.begin();
    try {
      const result = await new sql.Request(transaction)
        .input("UserID", sql.Int, userId)
        .query(
          "UPDATE dbo.Users SET IsActive=0, ModifiedDate=GETDATE() WHERE UserID=@UserID",
        );
      if (result.rowsAffected[0] === 0) {
        await transaction.rollback();
        return res
          .status(404)
          .json({ success: false, message: "Employee not found." });
      }
      // Deactivated: logged out on every device.
      await sessionService.revokeAllUserSessions(
        transaction,
        userId,
        sessionService.RevokedReason.DEACTIVATED,
      );
      await new sql.Request(transaction)
        .input("UserID", sql.Int, userId)
        .query(
          `UPDATE dbo.Users SET ReportingManagerID=CASE WHEN ReportingManagerID=@UserID THEN NULL ELSE ReportingManagerID END, HODID=CASE WHEN HODID=@UserID THEN NULL ELSE HODID END, BusinessHeadID=CASE WHEN BusinessHeadID=@UserID THEN NULL ELSE BusinessHeadID END, ModifiedDate=GETDATE() WHERE ReportingManagerID=@UserID OR HODID=@UserID OR BusinessHeadID=@UserID`,
        );
      await transaction.commit();
      return res.json({
        success: true,
        message: "Employee deleted successfully.",
      });
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  } catch (error) {
    console.error("Delete Employee Error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to delete employee." });
  }
};

/**
 * Bulk Create Employees via Excel Spreadsheet Upload with Name-to-ID Mapping & Auto Email
 */
// Safely convert any Excel/DB value to trimmed text (null/undefined/numbers safe)
const clean = (v) => (v === null || v === undefined ? "" : String(v).trim());

/**
 * Queue one welcome email per created user. Returns the summary the admin
 * sees; mailsFailed counts mails that could not be queued; failures while
 * sending show up later in GET /admin/welcome-mail-batches/:batchId.
 */
const queueWelcomeMails = (items, source) => {
  try {
    const batchId = welcomeMailQueue.enqueueBatch(items, { source });
    return { batchId, mailsQueued: items.length, mailsFailed: 0 };
  } catch (error) {
    logger.error(
      `[WELCOME MAIL] Could not queue ${items.length} mail(s) for ${source}: ${error.message}`,
    );
    return { batchId: null, mailsQueued: 0, mailsFailed: items.length };
  }
};

const uploadEmployeesExcel = async (req, res) => {
  if (!req.file) {
    return res.status(400).json({
      success: false,
      message: "Please upload an Excel file.",
    });
  }

  const filePath = req.file.path;

  try {
    const workbook = xlsx.readFile(filePath);

    // Read the employee sheet by name; CSV files only have one sheet
    const isCsv = path.extname(filePath).toLowerCase() === ".csv";
    const sheetName = isCsv ? workbook.SheetNames[0] : "EmployeeTemplate";
    const sheet = workbook.Sheets[sheetName];

    if (!sheet) {
      fs.unlinkSync(filePath);
      return res.status(400).json({
        success: false,
        message:
          "Sheet 'EmployeeTemplate' not found. Please use the latest employee upload template.",
      });
    }

    // raw:false keeps EmployeeCode/MobileNo as text; defval avoids undefined fields
    const sheetData = xlsx.utils
      .sheet_to_json(sheet, { defval: "", raw: false })
      .filter((r) => Object.values(r).some((v) => clean(v) !== "")); // skip fully empty rows

    if (sheetData.length === 0) {
      fs.unlinkSync(filePath);
      return res.status(400).json({
        success: false,
        message: "The uploaded Excel sheet is empty.",
      });
    }

    // Check the template headers before processing
    const requiredHeaders = [
      "EmployeeCode",
      "Username",
      "Email",
      "FirstName",
      "LastName",
      "MobileNo",
      "Department",
      "Role",
    ];
    const headers = Object.keys(sheetData[0]);
    const missingHeaders = requiredHeaders.filter((h) => !headers.includes(h));
    if (missingHeaders.length > 0) {
      fs.unlinkSync(filePath);
      return res.status(400).json({
        success: false,
        message: `Missing columns: ${missingHeaders.join(", ")}. Please use the latest employee upload template.`,
      });
    }

    const pool = await poolPromise;

    // Department name -> DepartmentID
    const deptMapRes = await pool
      .request()
      .query("SELECT DepartmentID, DepartmentName FROM dbo.Departments");
    const deptMap = {};
    deptMapRes.recordset.forEach((d) => {
      const key = clean(d.DepartmentName).toLowerCase();
      if (key) deptMap[key] = d.DepartmentID;
    });

    // Full name -> UserID (CONCAT treats NULL as '', unlike +)
    const userMapRes = await pool
      .request()
      .query(
        "SELECT UserID, LTRIM(RTRIM(CONCAT(FirstName, ' ', LastName))) AS FullName FROM dbo.Users WHERE IsActive = 1",
      );
    const userMap = {};
    userMapRes.recordset.forEach((u) => {
      const key = clean(u.FullName).toLowerCase();
      if (key) userMap[key] = u.UserID;
    });

    // Resolve a name (or numeric ID) to an ID; returns { id, error }
    const resolve = (value, map, label) => {
      const v = clean(value);
      if (!v) return { id: null };
      const id = map[v.toLowerCase()] || (Number(v) ? Number(v) : null);
      return id ? { id } : { id: null, error: `${label} '${v}' not found.` };
    };

    let successCount = 0;
    let errorCount = 0;
    const errors = [];
    // Created users and their temporary passwords, mailed after the loop.
    const createdUsers = [];
    let inactiveNoMail = 0;

    for (let i = 0; i < sheetData.length; i++) {
      const row = sheetData[i];
      const rowNo = (row.__rowNum__ ?? i + 1) + 1; // actual Excel row number

      const FirstName = clean(row.FirstName);
      const LastName = clean(row.LastName);

      if (!FirstName) {
        errorCount++;
        errors.push(`Row ${rowNo}: Missing mandatory FirstName.`);
        continue;
      }

      const dept = resolve(row.Department, deptMap, "Department");
      const mgr = resolve(row.ReportingManager, userMap, "ReportingManager");
      const hod = resolve(row.HOD, userMap, "HOD");
      const bh = resolve(row.BusinessHead, userMap, "BusinessHead");

      const lookupErrors = [dept, mgr, hod, bh]
        .filter((r) => r.error)
        .map((r) => r.error);
      if (lookupErrors.length > 0) {
        errorCount++;
        errors.push(`Row ${rowNo}: ${lookupErrors.join(" ")}`);
        continue;
      }

      const firstSlug = slugify(FirstName);
      const lastSlug = slugify(LastName);

      const finalUsername =
        clean(row.Username) ||
        (firstSlug && lastSlug ? `${firstSlug}.${lastSlug}` : "");
      // Email is mandatory (no address made up from the name): registerUser
      // skips the row as "Email is required." / "Invalid email format."
      const finalEmail = clean(row.Email);

      // IsActive: Yes/No/1/0/True/False; blank = active
      const activeText = clean(row.IsActive).toLowerCase();
      const isActive = ["no", "n", "0", "false", "inactive"].includes(
        activeText,
      )
        ? 0
        : 1;

      const userData = {
        EmployeeCode: clean(row.EmployeeCode) || null,
        Username: finalUsername,
        Email: finalEmail,
        FirstName: FirstName,
        LastName: LastName,
        MobileNo: clean(row.MobileNo) || null,
        DepartmentID: dept.id,
        Designation: clean(row.Designation) || null,
        Grade: clean(row.Grade) || null,
        Post: clean(row.Post) || null,
        ReportingManagerID: mgr.id,
        HODID: hod.id,
        BusinessHeadID: bh.id,
        Role: clean(row.Role) || "Employee",
        IsActive: isActive,
      };

      if (getRoleRank(userData.Role) === null) {
        errorCount++;
        errors.push(
          `Row ${rowNo}: Role '${userData.Role}' is invalid. Allowed values are ${ALLOWED_ROLE_NAMES}.`,
        );
        continue;
      }

      const result = await registerUser(userData);

      if (result.success) {
        successCount++;
        // Inactive users cannot log in, so they get no credentials now;
        // Resend Credentials once they are activated.
        if (isActive) {
          createdUsers.push({
            user: { ...userData, UserID: result.data.UserID },
            temporaryPassword: result.temporaryPassword,
          });
        } else {
          inactiveNoMail++;
        }
      } else {
        errorCount++;
        const reasons =
          result.errors && result.errors.length
            ? result.errors.join(" ")
            : result.message;
        errors.push(`Row ${rowNo}: ${reasons}`);
      }
    }

    fs.unlinkSync(filePath);

    // Each user is committed by registerUser, so mails can go now. The queue
    // sends them in the background (30 per minute); this request does not wait.
    const mail = queueWelcomeMails(createdUsers, "upload-excel");

    return res.status(200).json({
      success: true,
      message: `Employee Excel processing completed. Created: ${successCount}, Skipped: ${errorCount}, Welcome emails queued: ${mail.mailsQueued}.`,
      data: {
        successCount,
        errorCount,
        errors,
        mail: { ...mail, inactiveNoMail },
      },
    });
  } catch (error) {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    console.error("Excel Import Error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to process employee upload spreadsheet.",
      errors: error.message,
    });
  }
};

/**
 * Bulk import / update employees from HR's Excel export.
 * POST /admin/employees/import?dryRun=true&deactivateMissing=true
 */
const importEmployees = async (req, res) => {
  if (!req.file) {
    return res.status(400).json({
      success: false,
      message: "Please upload an .xlsx file in the 'file' field.",
      errors: [],
    });
  }

  const dryRun = String(req.query.dryRun).toLowerCase() === "true";
  const deactivateMissing =
    String(req.query.deactivateMissing).toLowerCase() === "true";

  try {
    // No emails here: uploaded users stay inactive until the Admin uses
    // Activate All Users (POST /admin/employees/activate-all).
    const { report } = await importEmployeeFile(req.file.buffer, {
      dryRun,
      deactivateMissing,
    });

    return res.status(200).json({
      success: true,
      message: dryRun
        ? "Preview generated. No changes were saved."
        : `Import completed. Created: ${report.inserted}, Updated: ${report.updated}, Not uploaded: ${report.notUploaded.length}, Manager not linked: ${report.managerNotLinked.length}, Skipped (not active): ${report.skippedInactive.length}, Deactivated: ${report.deactivated}. ${report.pendingActivation} uploaded user(s) are inactive until you use Activate All Users; no emails were sent.`,
      ...report,
    });
  } catch (error) {
    if (error instanceof ImportValidationError) {
      return res.status(400).json({
        success: false,
        message: error.message,
        errors: error.errors,
      });
    }
    console.error("Employee Import Error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to import employees. No changes were saved.",
      errors: error.message,
    });
  }
};

/**
 * Resend Credentials (Admin only).
 *
 * New temporary password (the old one stops working at once), forced change
 * on next login, then the welcome email. Only for active users with an email.
 */
const resendCredentials = async (req, res) => {
  const userId = Number(req.params.userId);
  if (!Number.isInteger(userId) || userId <= 0) {
    return res
      .status(400)
      .json({ success: false, message: "Invalid employee ID." });
  }

  const admin = `userId=${req.user.userId} (${req.user.username})`;

  try {
    const pool = await poolPromise;
    const found = await pool
      .request()
      .input("UserID", sql.Int, userId)
      .query(
        "SELECT UserID, EmployeeCode, Username, FirstName, LastName, Email, IsActive FROM dbo.Users WHERE UserID = @UserID",
      );

    const user = found.recordset[0];
    if (!user) {
      return res
        .status(404)
        .json({ success: false, message: "Employee not found." });
    }
    if (!user.IsActive) {
      return res.status(400).json({
        success: false,
        message: "Credentials can only be resent to active users.",
      });
    }
    if (!user.Email || !String(user.Email).trim()) {
      return res.status(400).json({
        success: false,
        message:
          "This user has no email address. Add one before resending credentials.",
      });
    }

    const { temporaryPassword, passwordHash } = await issueTemporaryPassword();

    // New temporary password, lockout cleared, and the replaced hash into
    // PasswordHistory, all in one transaction.
    const updated = await withTransaction(async (transaction) => {
      const current = await passwordHistoryModel.getUserForPasswordChange(
        transaction,
        userId,
        { forUpdate: true },
      );
      if (!current || !current.IsActive) return false;

      await transaction
        .request()
        .input("UserID", sql.Int, userId)
        .input("PasswordHash", sql.NVarChar, passwordHash).query(`
          UPDATE dbo.Users
          SET PasswordHash = @PasswordHash,
              DefaultPasswordFlag = 1,
              IsPasswordChanged = 0,
              FailedLoginCount = 0,
              IsLocked = 0,
              LockoutUntil = NULL,
              ModifiedDate = GETDATE()
          WHERE UserID = @UserID
        `);

      await passwordHistoryModel.archivePassword(
        transaction,
        userId,
        current.PasswordHash,
        current.DefaultPasswordFlag === true ||
          current.DefaultPasswordFlag === 1,
      );

      // New temporary password: logged out on every device.
      await sessionService.revokeAllUserSessions(
        transaction,
        userId,
        sessionService.RevokedReason.PASSWORD_RESET,
      );
      return true;
    });

    if (!updated) {
      return res.status(400).json({
        success: false,
        message: "Credentials can only be resent to active users.",
      });
    }

    logger.info(
      `[CREDENTIALS] Resend by admin ${admin} for userId=${userId} at ${new Date().toISOString()}: password reset`,
    );

    try {
      await welcomeMailQueue.sendNow({
        user,
        temporaryPassword,
        source: "resend-credentials",
      });
    } catch (mailError) {
      // Already logged by the queue (without the password).
      return res.status(502).json({
        success: false,
        message:
          "A new temporary password was set, but the email could not be sent. The old password no longer works. Please try Resend Credentials again.",
      });
    }

    logger.info(
      `[CREDENTIALS] Resend by admin ${admin} for userId=${userId}: welcome email sent`,
    );

    return res.json({
      success: true,
      message: `New credentials have been sent to ${user.Email}.`,
    });
  } catch (error) {
    console.error("Resend Credentials Error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to resend credentials.",
    });
  }
};

/**
 * Activate All Users preview (Admin only): every inactive user and who would
 * get a login email.
 * GET /admin/employees/activation-summary
 */
const getActivationSummary = async (req, res) => {
  try {
    const summary = await userActivationService.getActivationSummary();
    return res.json({ success: true, data: summary });
  } catch (error) {
    console.error("Activation Summary Error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to load inactive users." });
  }
};

/**
 * Activate All Users (Admin only): every inactive user is activated; users
 * who have never logged in get a new temporary password by email.
 * POST /admin/employees/activate-all
 */
const activateAllUsers = async (req, res) => {
  try {
    const result = await userActivationService.activateAllUsers(req.user);
    return res.json({
      success: true,
      message: result.activated
        ? `Activated ${result.activated} user(s). Login emails queued: ${result.mailsQueued}.`
        : "There are no inactive users to activate.",
      data: result,
    });
  } catch (error) {
    console.error("Activate All Users Error:", error);
    return res
      .status(500)
      .json({
        success: false,
        message: "Failed to activate users. No changes were saved.",
      });
  }
};

/**
 * Activate one user (Admin only), from List Employees. A user who has never
 * logged in gets a new temporary password and the login email at once.
 * POST /admin/employees/:userId/activate
 */
const ACTIVATE_USER_MESSAGES = {
  sent: (email) => `User activated. Login details have been sent to ${email}.`,
  notNeeded: () =>
    "User activated. They have logged in before, so they keep their current password and no email was sent. Use Resend Credentials if they need a new one.",
  noEmail: () =>
    "User activated, but they have no email address, so no login details were sent. Add an email, then use Resend Credentials.",
  failed: () =>
    "User activated, but the login email could not be sent. Please use Resend Credentials.",
};

const activateUser = async (req, res) => {
  const userId = Number(req.params.userId);
  if (!Number.isInteger(userId) || userId <= 0) {
    return res
      .status(400)
      .json({ success: false, message: "Invalid employee ID." });
  }

  try {
    const result = await userActivationService.activateUser(req.user, userId);
    if (result.status === "notFound") {
      return res
        .status(404)
        .json({ success: false, message: "Employee not found." });
    }
    if (result.status === "alreadyActive") {
      return res
        .status(400)
        .json({ success: false, message: "This user is already active." });
    }
    return res.json({
      success: true,
      message: ACTIVATE_USER_MESSAGES[result.mail](result.email),
      warning: result.mail === "failed" || result.mail === "noEmail",
      data: { mail: result.mail },
    });
  } catch (error) {
    console.error("Activate User Error:", error);
    return res
      .status(500)
      .json({
        success: false,
        message: "Failed to activate the user. No changes were saved.",
      });
  }
};

/**
 * Progress of a bulk upload's welcome emails (Admin only).
 * GET /admin/welcome-mail-batches/:batchId
 */
const getWelcomeMailBatch = (req, res) => {
  const status = welcomeMailQueue.getBatchStatus(req.params.batchId);
  if (!status) {
    return res.status(404).json({
      success: false,
      message:
        "Mail batch not found. It may have expired or the server was restarted.",
    });
  }
  return res.json({ success: true, data: status });
};

module.exports = {
  getActivationSummary,
  activateAllUsers,
  activateUser,
  resendCredentials,
  getWelcomeMailBatch,
  importEmployees,
  getDropdownData,
  getAllEmployees,
  downloadTemplate,
  createEmployee,
  updateEmployee,
  deleteEmployee,
  uploadEmployeesExcel,
  validateReportingHierarchyFixed,
  validateReportingHierarchyWithDb,
};
