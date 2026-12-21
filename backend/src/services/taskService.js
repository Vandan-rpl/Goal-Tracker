const { poolPromise } = require("../config/db");
const taskModel = require("../models/taskModel");
const projectModel = require("../models/projectModel");
const AppError = require("../utils/AppError");
const StatusCodes = require("../constants/statusCodes");
const withTransaction = require("../utils/withTransaction");
const { getIO } = require("../sockets/io");
const { sendTaskMail } = require("./taskMailService");
const { parseReportQuery, getBusinessHeadTeam, buildReport } = require("../utils/moduleReport");
const {
    TASK_IMPORT_STATUSES,
    TaskImportError,
    buildTaskImportTemplate,
    parseTaskImportFile,
    employeeLabel,
    matchKey: importMatchKey,
} = require("../utils/taskImportParser");
const {
    TASK_PRIORITIES,
    TaskStatus,
    TASK_STATUSES,
    TaskAction,
    TaskMailEvent,
    TASK_BUSINESS_HEAD_ROLE,
    TASK_VIEW_ALL_ROLES,
    TASK_NAME_MAX_LENGTH,
    TASK_REMARKS_MAX_LENGTH,
} = require("../constants/taskConstants");

/**
 * ============================================================
 * Task Service
 * Task Tracker - access rules, validation and transactions.
 *
 * Who may do what (taskPermissions is the single rule; the frontend only
 * hides controls):
 *   Owner, self-added task (AssignedBy NULL): edit Task Name / Priority /
 *     Due Date / Status / User's Remarks, delete.
 *   Owner, assigned task: Status and User's Remarks only.
 *   Business Head: assigns to any active user; view all;
 *     CFO's Remarks on any task; delete on tasks they assigned (no edit:
 *     an assigned task's Name / Priority / Due Date are fixed).
 *   Reporting Manager (Users.ReportingManagerID, not HODID): assigns to
 *     their direct reports; on tasks they assigned: view,
 *     delete and Manager's Remarks (default "Assigned by Reporting
 *     Manager"), no edit.
 *   Admin: view all (read-only), like All Ideas.
 *   Reporting Manager / HOD: view direct reports' tasks (read-only, apart
 *     from tasks they assigned).
 * Project tasks (ProjectID set) follow the same rules, plus:
 *   Non-CFO who created the project: view every task in it and add
 *     Manager's Remarks on them; on tasks they assigned,
 *     the same rights as the Business Head on tasks it assigned.
 *   Responsible Person (a project member): set automatically and not
 *     changed - the member on a task they added, the assignee on a task
 *     assigned to one member, none on "All members" tasks.
 *   "All members" copies (AssignmentGroupID set): Task Name / Priority /
 *     Due Date are changed for the whole group at once
 *     (projectService.updateGroup), not per copy; each member still has their
 *     own Status, User's Remarks and CFO's Remarks.
 * Anything else is 403. Every change writes TaskActivityLog rows in the
 * same transaction.
 * ============================================================
 */

const roleOf = (user) => String(user.role || "").toUpperCase();

const isBusinessHead = (user) => roleOf(user) === TASK_BUSINESS_HEAD_ROLE;

const canViewAll = (user) => TASK_VIEW_ALL_ROLES.includes(roleOf(user));

// The Business Head always; anyone else only when Admin put them on
// dbo.ProjectCreators (user.isProjectCreator, set per request by
// middleware/projectCreatorMiddleware on every task route).
const canCreateProjects = (user) => isBusinessHead(user) || user.isProjectCreator === true;

// Assign Task: the Business Head (to anyone), or a Reporting Manager (to
// their direct reports by ReportingManagerID). Admin stays read-only.
const canAssignTasks = async (user, db = null) => {
    if (isBusinessHead(user)) return true;
    if (roleOf(user) === "ADMIN") return false;
    return await taskModel.hasAssignableReportees(db || (await poolPromise), user.userId);
};

const ASSIGN_DENIED_MESSAGE = "Only the CFO or a Reporting Manager with direct reports can assign tasks.";

/**
 * Parse a positive integer id, or throw 400
 */
const parseId = (value, label) => {
    const id = Number(value);

    if (!Number.isInteger(id) || id <= 0) {
        throw new AppError(`Invalid ${label}.`, StatusCodes.BAD_REQUEST);
    }

    return id;
};

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const isValidDateKey = (value) => {
    if (!DATE_PATTERN.test(value)) return false;
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
};

const pad2 = (value) => String(value).padStart(2, "0");

// Server's local date as YYYY-MM-DD (same basis as SYSDATETIME()).
const todayKey = () => {
    const now = new Date();
    return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
};

// SQL DATE value (a JS Date at UTC midnight) as YYYY-MM-DD.
const toDateKey = (value) => (value ? new Date(value).toISOString().slice(0, 10) : null);

const text = (value) => (typeof value === "string" ? value.trim() : "");

const has = (body, key) => Object.prototype.hasOwnProperty.call(body, key);

/**
 * ------------------------------------------------------------
 * Permissions
 * ------------------------------------------------------------
 */

/**
 * What `user` may do with `task` (a taskModel row).
 */
const taskPermissions = (task, user) => {
    const userId = Number(user.userId);
    const isOwner = task.UserID === userId;
    const isSelfAdded = task.AssignedBy === null || task.AssignedBy === undefined;
    const businessHead = isBusinessHead(user);
    // Whoever assigned it: the Business Head, or a Manager in their project.
    const isAssigner = !isSelfAdded && task.AssignedBy === userId;
    const isManager =
        (task.OwnerReportingManagerID === userId || task.OwnerHODID === userId) &&
        task.OwnerIsActive !== false && task.OwnerIsActive !== 0;

    const isGroupCopy = Boolean(task.AssignmentGroupID);
    const isProjectTask = task.ProjectID !== null && task.ProjectID !== undefined;
    // A project creator on any task of a project they created.
    const isProjectOwner = isProjectTask && task.ProjectCreatedBy === userId && canCreateProjects(user);

    const canChangeTask = (isOwner && isSelfAdded) || isAssigner;
    // Task Name / Priority / Due Date are fixed once a task is submitted,
    // self-added or assigned (2026-12-14, user's call: no moving the Due
    // Date of an overdue task). The owner still updates Status and User's
    // Remarks; the assigner adds remarks and can delete it.
    const canEditDetails = false;
    // Completed is final: once a task is submitted as Completed its Status
    // cannot be changed back (2026-12-19, user's call).
    const isCompleted = task.Status === TaskStatus.COMPLETED;

    return {
        // The assigner keeps access even if the employee later moves to
        // another Reporting Manager.
        canView: isOwner || canViewAll(user) || isManager || isProjectOwner || isAssigner,
        canEditDetails: canEditDetails && !isGroupCopy,
        canEditStatus: isOwner && !isCompleted,
        canEditUserRemarks: isOwner,
        canDelete: canChangeTask,
        // CFO's Remarks: the CFO, on any task.
        canEditCFORemarks: businessHead,
        // Manager's Remarks: anyone else on tasks they assigned (a Reporting
        // Manager), and project creators on their projects' tasks.
        canEditManagerRemarks: !businessHead && (isAssigner || isProjectOwner),
        // Nobody: it is the member who added the task, or the assignee of an
        // assigned one (none on All-members tasks).
        canEditResponsiblePerson: false,
    };
};

// Flags the grid uses to show or hide controls.
const withPermissions = (task, user) => {
    const permissions = taskPermissions(task, user);
    const {
        OwnerReportingManagerID, OwnerHODID, OwnerIsActive, ...row
    } = task;

    return {
        ...row,
        DueDate: toDateKey(task.DueDate),
        IsAssignedByBusinessHead: task.AssignedBy !== null && task.AssignedBy !== undefined,
        CanEditDetails: permissions.canEditDetails,
        CanEditStatus: permissions.canEditStatus,
        CanEditUserRemarks: permissions.canEditUserRemarks,
        CanDelete: permissions.canDelete,
        CanEditCFORemarks: permissions.canEditCFORemarks,
        CanEditManagerRemarks: permissions.canEditManagerRemarks,
        CanEditResponsiblePerson: permissions.canEditResponsiblePerson,
    };
};

const forbidden = (message = "You do not have permission to perform this action on this task.") =>
    new AppError(message, StatusCodes.FORBIDDEN);

/**
 * Load a task inside the transaction (locked), or throw 404 / 403 when the
 * user may not even see it.
 */
const getVisibleTask = async (db, taskId, user, lock = false) => {
    const task = await taskModel.getTask(db, taskId, lock);

    if (!task) {
        throw new AppError("Task not found.", StatusCodes.NOT_FOUND);
    }

    if (!taskPermissions(task, user).canView) {
        throw forbidden("You do not have access to this task.");
    }

    return task;
};

/**
 * ------------------------------------------------------------
 * Validation
 * ------------------------------------------------------------
 */

const validationError = (errors) => new AppError("Validation failed.", StatusCodes.BAD_REQUEST, errors);

const checkTaskName = (value, errors) => {
    const name = text(value);
    if (!name) errors.push("Task Name is required.");
    else if (name.length > TASK_NAME_MAX_LENGTH) errors.push(`Task Name cannot exceed ${TASK_NAME_MAX_LENGTH} characters.`);
    return name;
};

const checkPriority = (value, errors) => {
    const priority = text(value);
    if (!TASK_PRIORITIES.includes(priority)) errors.push(`Priority must be one of: ${TASK_PRIORITIES.join(", ")}.`);
    return priority;
};

const checkStatus = (value, errors) => {
    const status = text(value);
    if (!TASK_STATUSES.includes(status)) errors.push(`Status must be one of: ${TASK_STATUSES.join(", ")}.`);
    return status;
};

const checkDueDate = (value, errors, { notPast = false } = {}) => {
    const dueDate = text(value);
    if (!dueDate) {
        errors.push("Due Date is required.");
    } else if (!isValidDateKey(dueDate)) {
        errors.push("Due Date must be a date in YYYY-MM-DD format.");
    } else if (notPast && dueDate < todayKey()) {
        errors.push("Due Date must be today or later.");
    }
    return dueDate;
};

// Remarks: trimmed, '' -> null.
const checkRemarks = (value, label, errors) => {
    if (value !== undefined && value !== null && typeof value !== "string") {
        errors.push(`${label} must be text.`);
        return null;
    }
    const remarks = text(value);
    if (remarks.length > TASK_REMARKS_MAX_LENGTH) errors.push(`${label} cannot exceed ${TASK_REMARKS_MAX_LENGTH} characters.`);
    return remarks || null;
};

// Responsible Person (a project member's UserID): required when sent.
const checkResponsiblePerson = (value, errors) => {
    const id = Number(value);
    if (value === null || value === undefined || value === "" || !Number.isInteger(id) || id <= 0) {
        errors.push("Responsible Person is required.");
        return null;
    }
    return id;
};

/**
 * ------------------------------------------------------------
 * Badge (unseen tasks) and access
 * ------------------------------------------------------------
 */

const getUnseenCount = async (user) => {
    const pool = await poolPromise;
    return await taskModel.countUnseenTasks(pool, user.userId);
};

/**
 * Push the user's current unseen count to their open tabs
 * ('task:unseen-count'). Never throws: the badge also refreshes on
 * navigation.
 */
const emitUnseenCount = async (userId) => {
    try {
        const io = getIO();
        if (!io) return;
        const pool = await poolPromise;
        const count = await taskModel.countUnseenTasks(pool, userId);
        io.to(`user:${userId}`).emit("task:unseen-count", { count });
    } catch (error) {
        console.error(`[SOCKET EMIT FAILED] task:unseen-count userId=${userId}:`, error);
    }
};

/**
 * What the Tasks menu shows: Team Tasks needs direct reports, All Tasks
 * Business Head / Admin, Assign Task the Business Head or a Reporting
 * Manager (canAssignTasks), Projects Business Head / Admin / Manager, or
 * anyone who is a member of an active project.
 */
const getAccess = async (user) => {
    const pool = await poolPromise;
    const [hasDirectReports, unseenCount, hasProjects, canAssign] = await Promise.all([
        taskModel.hasDirectReports(pool, user.userId),
        taskModel.countUnseenTasks(pool, user.userId),
        projectModel.hasActiveProjects(pool, user.userId),
        canAssignTasks(user, pool),
    ]);

    return {
        isBusinessHead: isBusinessHead(user),
        canViewAll: canViewAll(user),
        hasDirectReports,
        hasProjects,
        canCreateProjects: canCreateProjects(user),
        canAssignTasks: canAssign,
        unseenCount,
    };
};

/**
 * ------------------------------------------------------------
 * Lists
 * ------------------------------------------------------------
 */

/**
 * Validate the list query string. Blank values are ignored; invalid ones
 * throw 400 with every problem listed.
 *   status, priority, dueFrom, dueTo (YYYY-MM-DD), source (self | assigned),
 *   employeeId (team, all), department (all)
 */
/**
 * fromMonth..toMonth (YYYY-MM, inclusive); `month` alone = that one month.
 * Returns { from, to } as 'YYYY-MM-DD' keys: the first day of fromMonth and
 * the first day of the month after toMonth (exclusive). With nothing given:
 * the current month when defaultToCurrent, otherwise null (no month filter).
 */
const parseMonthRange = (query = {}, { defaultToCurrent = false } = {}) => {
    const now = new Date();
    const thisMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
    const fromMonth = text(query.fromMonth) || text(query.month) || (defaultToCurrent ? thisMonth : "");
    const toMonth = text(query.toMonth) || text(query.month) || fromMonth;
    if (!fromMonth) return null;

    const parseMonth = (value, label) => {
        const match = value.match(/^(\d{4})-(\d{2})$/);
        const monthNumber = match ? Number(match[2]) : 0;
        if (!match || monthNumber < 1 || monthNumber > 12) {
            throw new AppError("Invalid filters.", StatusCodes.BAD_REQUEST, [`${label} must be in YYYY-MM format.`]);
        }
        return { year: Number(match[1]), monthNumber };
    };

    parseMonth(fromMonth, "From month");
    const to = parseMonth(toMonth, "To month");
    if (fromMonth > toMonth) {
        throw new AppError("Invalid filters.", StatusCodes.BAD_REQUEST, ["From month cannot be after To month."]);
    }

    const next = to.monthNumber === 12
        ? `${to.year + 1}-01`
        : `${to.year}-${String(to.monthNumber + 1).padStart(2, "0")}`;

    return { from: `${fromMonth}-01`, to: `${next}-01` };
};

const parseTaskListQuery = (query = {}, scope) => {
    const errors = [];

    const dateKey = (value, label) => {
        const key = text(value);
        if (!key) return null;
        if (!isValidDateKey(key)) {
            errors.push(`${label} must be a date in YYYY-MM-DD format.`);
            return null;
        }
        return key;
    };

    const filters = {
        status: text(query.status),
        priority: text(query.priority),
        dueFrom: dateKey(query.dueFrom, "Due date from"),
        dueTo: dateKey(query.dueTo, "Due date to"),
        source: text(query.source),
    };

    if (filters.status && !TASK_STATUSES.includes(filters.status)) {
        errors.push(`Status must be one of: ${TASK_STATUSES.join(", ")}.`);
    }

    if (filters.priority && !TASK_PRIORITIES.includes(filters.priority)) {
        errors.push(`Priority must be one of: ${TASK_PRIORITIES.join(", ")}.`);
    }

    if (filters.dueFrom && filters.dueTo && filters.dueFrom > filters.dueTo) {
        errors.push("Due date from cannot be after Due date to.");
    }

    if (filters.source && !["self", "assigned"].includes(filters.source)) {
        errors.push("Source must be self or assigned.");
    }

    // project: "none" = tasks outside any project, or a ProjectID.
    const project = text(String(query.project ?? ""));
    if (project === "none") {
        filters.projectId = "none";
    } else if (project) {
        const id = Number(project);
        if (!Number.isInteger(id) || id <= 0) errors.push("Project must be a project id or none.");
        else filters.projectId = id;
    }

    if (scope !== "my") {
        const employeeId = text(String(query.employeeId ?? ""));
        if (employeeId) {
            const id = Number(employeeId);
            if (!Number.isInteger(id) || id <= 0) errors.push("Employee must be a positive whole number.");
            else filters.employeeId = id;
        }
    }

    if (scope === "all") {
        filters.department = text(query.department).slice(0, 150);
    }

    // My Tasks month sheet: tasks created (or assigned) in fromMonth..toMonth.
    if (scope === "my") {
        try {
            filters.createdRange = parseMonthRange(query);
        } catch (err) {
            errors.push(...(err.errors?.length ? err.errors : [err.message]));
        }
    }

    if (errors.length > 0) {
        throw new AppError("Invalid filters.", StatusCodes.BAD_REQUEST, errors);
    }

    return filters;
};

const listTasks = async (scope, user, query) => {
    const filters = parseTaskListQuery(query, scope);
    const pool = await poolPromise;
    const rows = await taskModel.listTasks(pool, { scope, viewerId: Number(user.userId), filters });

    // Visibility is the scope itself (own / direct reports / view-all role,
    // checked by the callers); the flags only say what may be changed.
    return rows.map((row) => withPermissions(row, user));
};

const assertCanViewTeamTasks = async (user) => {
    const pool = await poolPromise;
    if (!(await taskModel.hasDirectReports(pool, user.userId))) {
        throw forbidden("Team Tasks is only available to users who have team members.");
    }
};

const assertCanViewAllTasks = (user) => {
    if (!canViewAll(user)) {
        throw forbidden("All Tasks is only available to the Business Head and Admin users.");
    }
};

const assertBusinessHead = (user, message = "Only the Business Head can do this.") => {
    if (!isBusinessHead(user)) throw forbidden(message);
};

const assertCanAssign = async (user) => {
    if (!(await canAssignTasks(user))) throw forbidden(ASSIGN_DENIED_MESSAGE);
};

// Assign Task employee scope: everyone for the Business Head, otherwise only
// the user's direct reports (ReportingManagerID).
const assigneeScope = (user) => ({ reportingManagerId: isBusinessHead(user) ? null : Number(user.userId) });

const getMyTasks = (user, query) => listTasks("my", user, query);

const DASHBOARD_STATUSES = ["Completed", "Overdue", "In Progress", "Not Started"];

/**
 * Dashboard of the logged-in user's own tasks (every role). The cards,
 * breakdown tables and charts are all counted here from the same rows as
 * the task list, so they always agree:
 * Completed + Overdue + In Progress + Not Started = Total.
 * query.month = "YYYY-MM" (or fromMonth / toMonth); default the current
 * month, like the My Tasks month sheet.
 */
const getDashboard = async (user, query = {}) => {
    const range = parseMonthRange(query, { defaultToCurrent: true });
    const pool = await poolPromise;
    const tasks = await taskModel.listDashboardTasks(pool, user.userId, range);

    const countBy = (field, values) =>
        values.map((value) => ({ label: value, count: tasks.filter((task) => task[field] === value).length }));

    const statusBreakdown = countBy("DashboardStatus", DASHBOARD_STATUSES);
    const priorityBreakdown = countBy("Priority", ["High", "Medium", "Low"]);

    const total = tasks.length;
    const statusCount = (label) => statusBreakdown.find((row) => row.label === label).count;
    const completed = statusCount("Completed");

    return {
        summary: {
            total,
            completed,
            overdue: statusCount("Overdue"),
            inProgress: statusCount("In Progress"),
            notStarted: statusCount("Not Started"),
            highPriority: priorityBreakdown.find((row) => row.label === "High").count,
            completionPercent: total === 0 ? 0 : Math.round((completed / total) * 100),
        },
        statusBreakdown,
        priorityBreakdown,
        completionSnapshot: [
            { label: "Completed", count: completed },
            { label: "Remaining", count: total - completed },
        ],
        tasks,
    };
};

// Reports & Analytics: the CFO (Business Head) only, like the Goal
// Tracker's Business Head report.
const TASK_REPORT_STATUSES = ["Not Started", "In Progress", "Overdue", "Completed"];

/**
 * CFO Reports & Analytics for tasks (see utils/moduleReport for the team /
 * organisation views and filters). Every task counts, personal and
 * project, in the fiscal year it was assigned (or added).
 * Completion % = Completed / all tasks. Total Projects = active projects,
 * limited to the selected department (creator or an active member in it).
 */
const getReport = async (user, query) => {
    assertBusinessHead(user, "Task reports are available to the CFO only.");

    const reportQuery = parseReportQuery(query);
    const pool = await poolPromise;
    const [rows, team, totalProjects] = await Promise.all([
        taskModel.listReportTasks(pool),
        reportQuery.scope === "team" ? getBusinessHeadTeam(pool, user.userId) : [],
        projectModel.countActiveProjects(pool, reportQuery.departmentId),
    ]);

    const { rows: tasks, ...report } = buildReport({
        query: reportQuery,
        rows,
        team,
        statuses: TASK_REPORT_STATUSES,
        categoryField: "Priority",
        categories: ["High", "Medium", "Low"],
        completedStatus: "Completed",
        completionBase: (counts, total) => total,
    });

    const counts = Object.fromEntries(report.StatusBreakdown.map((row) => [row.label, row.count]));
    const countSource = (source) => tasks.filter((task) => task.Source === source).length;

    return {
        ...report,
        Summary: {
            total: tasks.length,
            notStarted: counts["Not Started"],
            inProgress: counts["In Progress"],
            overdue: counts.Overdue,
            completed: counts.Completed,
            highPriority: tasks.filter((task) => task.Priority === "High").length,
            // Active projects, narrowed to the selected department if any.
            projects: totalProjects,
            assigned: countSource("Assigned"),
            project: countSource("Project"),
            selfAdded: countSource("Self-added"),
            completionPercent: report.CompletionPercent,
        },
    };
};

const getTeamTasks = async (user, query) => {
    await assertCanViewTeamTasks(user);
    return await listTasks("team", user, query);
};

const getAllTasks = async (user, query) => {
    assertCanViewAllTasks(user);
    return await listTasks("all", user, query);
};

/**
 * Assign Task page: tasks this user (Business Head or Reporting Manager)
 * assigned in one month (query.month = "YYYY-MM", default the current month).
 */
const getAssignedByMonth = async (user, query = {}) => {
    await assertCanAssign(user);

    const { from, to } = parseMonthRange(query, { defaultToCurrent: true });

    const pool = await poolPromise;
    const rows = await taskModel.listAssignedByMonth(pool, {
        assignerId: Number(user.userId),
        from,
        to,
    });
    return rows.map((row) => withPermissions(row, user));
};

const getTeamFilterOptions = async (user) => {
    await assertCanViewTeamTasks(user);
    const pool = await poolPromise;
    return await taskModel.getTaskFilterOptions(pool, { scope: "team", viewerId: Number(user.userId) });
};

const getAllFilterOptions = async (user) => {
    assertCanViewAllTasks(user);
    const pool = await poolPromise;
    return await taskModel.getTaskFilterOptions(pool, { scope: "all", viewerId: Number(user.userId) });
};

/**
 * All Tasks Employees view: every active user with task counts, including
 * users with no tasks (Business Head / Admin)
 */
const getEmployeeTaskSummary = async (user) => {
    assertCanViewAllTasks(user);
    const pool = await poolPromise;
    return await taskModel.getEmployeeTaskSummary(pool);
};

/**
 * Active users for the Assign Task dropdown: everyone for the Business
 * Head, a Reporting Manager's direct reports for them.
 */
const getAssignableEmployees = async (user) => {
    await assertCanAssign(user);
    const pool = await poolPromise;
    return await taskModel.getAssignableEmployees(pool, user.userId, assigneeScope(user));
};

/**
 * My Tasks' Project column: active projects the user is an active member
 * of (a self-added task can go into one of them).
 */
const getMyProjects = async (user) => {
    const pool = await poolPromise;
    return await projectModel.listUserProjects(pool, Number(user.userId));
};

/**
 * CFO's My Tasks, Team Members column: the project's active members with an
 * active account, the CFO left out. CFO (Business Head) only, and only for a
 * project the CFO could pick in the Project column (an active member).
 */
const getProjectTeamMembers = async (projectIdParam, user) => {
    assertBusinessHead(user, "Only the CFO can add team members to a task.");
    const projectId = parseId(projectIdParam, "project id");
    const userId = Number(user.userId);
    const pool = await poolPromise;
    if (!(await projectModel.isActiveMember(pool, projectId, userId))) {
        throw forbidden("You are not a member of this project.");
    }
    const members = await projectModel.listMembers(pool, projectId);
    return members
        .filter((m) => m.UserIsActive && m.UserID !== userId)
        .map(({ UserID, FullName, EmployeeCode, Designation, DepartmentName }) => ({ UserID, FullName, EmployeeCode, Designation, DepartmentName }));
};

/**
 * Assign Task's Project column: active projects the employee is an active
 * member of (same list for the Business Head and a Reporting
 * Manager; a Reporting Manager may only ask about their direct reports).
 */
const getEmployeeProjects = async (userIdParam, user) => {
    await assertCanAssign(user);
    const userId = parseId(userIdParam, "user id");
    const pool = await poolPromise;
    if (!(await taskModel.getActiveUser(pool, userId, assigneeScope(user)))) {
        throw validationError([assigneeError(user)]);
    }
    return await projectModel.listAssignableProjects(pool, userId);
};

/**
 * One task the user may see
 */
const getTaskById = async (taskIdParam, user) => {
    const taskId = parseId(taskIdParam, "task id");
    const pool = await poolPromise;
    return withPermissions(await getVisibleTask(pool, taskId, user), user);
};

/**
 * Mark the given tasks of the user as seen (My Tasks on load). Only the
 * user's own tasks change. Not an edit of the task, so no activity log row
 * and ModifiedDate is left alone.
 */
const markTasksSeen = async (user, body = {}) => {
    const rawIds = Array.isArray(body.taskIds) ? body.taskIds : [];
    const taskIds = [...new Set(rawIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))].slice(0, 1000);

    const pool = await poolPromise;
    const updated = await taskModel.markTasksSeen(pool, user.userId, taskIds);

    if (updated > 0) emitUnseenCount(user.userId);

    return { updated, unseenCount: await taskModel.countUnseenTasks(pool, user.userId) };
};

/**
 * ------------------------------------------------------------
 * Changes
 * ------------------------------------------------------------
 */

// Values stored in the log for Created / Assigned / Deleted.
const snapshot = (task) => JSON.stringify({
    UserID: task.UserID,
    TaskName: task.TaskName,
    Priority: task.Priority,
    DueDate: toDateKey(task.DueDate) || task.DueDate,
    Status: task.Status,
    CFORemarks: task.CFORemarks ?? null,
    ManagerRemarks: task.ManagerRemarks ?? null,
    UserRemarks: task.UserRemarks ?? null,
    AssignedBy: task.AssignedBy ?? null,
    ...(task.ProjectID ? {
        ProjectID: task.ProjectID,
        ResponsiblePersonID: task.ResponsiblePersonID ?? null,
        AssignmentGroupID: task.AssignmentGroupID ?? null,
    } : {}),
});

const reloadTask = async (taskId, user) => {
    const pool = await poolPromise;
    const task = await taskModel.getTask(pool, taskId);
    return task ? withPermissions(task, user) : null;
};

/**
 * Add Task (self-added; the logged-in user is the owner). `projectId` set =
 * a task in that project (projectService.createProjectTask); the user must
 * be an active member and is the Responsible Person (body
 * responsiblePersonId is ignored). projectId never comes from the request
 * body.
 */
// Task Name / Priority / Due Date / Status / User's Remarks of a self-added
// task (Add Task and My Tasks' Submit). Pushes to `errors`.
const checkOwnTaskInput = (body, errors) => ({
    taskName: checkTaskName(body.taskName, errors),
    priority: checkPriority(body.priority, errors),
    // A new task's Due Date is today or later (like Assign Task).
    dueDate: checkDueDate(body.dueDate, errors, { notPast: true }),
    status: has(body, "status") && text(body.status) ? checkStatus(body.status, errors) : TaskStatus.NOT_STARTED,
    userRemarks: checkRemarks(body.userRemarks, "User's Remarks", errors),
});

/**
 * Insert one self-added task and its Created log row, inside the caller's
 * transaction. projectId set = a project task with the user as Responsible
 * Person (membership is checked by the caller). Returns the new TaskID.
 */
const insertOwnTask = async (transaction, { userId, input, projectId = null }) => {
    // Project task: the member adding it is its Responsible Person.
    const responsiblePersonId = projectId ? userId : null;

    const newTaskId = await taskModel.insertTask(transaction, {
        ...input,
        userId,
        assignedBy: null,
        cfoRemarks: null,
        createdBy: userId,
        projectId,
        responsiblePersonId,
    });

    await taskModel.insertActivity(transaction, {
        taskId: newTaskId,
        actionBy: userId,
        action: TaskAction.CREATED,
        newValue: snapshot({
            UserID: userId,
            TaskName: input.taskName,
            Priority: input.priority,
            DueDate: input.dueDate,
            Status: input.status,
            UserRemarks: input.userRemarks,
            ProjectID: projectId,
            ResponsiblePersonID: responsiblePersonId,
        }),
    });

    return newTaskId;
};

const createTask = async (body = {}, user, { projectId = null } = {}) => {
    const userId = Number(user.userId);
    const errors = [];

    const input = checkOwnTaskInput(body, errors);

    if (errors.length > 0) throw validationError(errors);

    const taskId = await withTransaction(async (transaction) => {
        if (projectId && !(await projectModel.isActiveMember(transaction, projectId, userId))) {
            throw forbidden("Only members of this project can add tasks to it.");
        }

        return await insertOwnTask(transaction, { userId, input, projectId });
    });

    return await reloadTask(taskId, user);
};

/**
 * The CFO's Team Members of one My Tasks row (row.teamMemberIds): distinct
 * positive UserIDs, [] when none. Only the CFO may send any, and only with
 * a project; the CFO cannot pick themselves. Pushes to `errors`.
 */
const checkTeamMemberIds = (row, { businessHead, userId, projectId }, errors) => {
    const raw = row.teamMemberIds;
    if (raw === undefined || raw === null || (Array.isArray(raw) && raw.length === 0)) return [];

    if (!businessHead) {
        errors.push("Only the CFO can add team members to a task.");
        return [];
    }
    if (!Array.isArray(raw)) {
        errors.push("Team Members must be a list.");
        return [];
    }

    const ids = raw.map(Number);
    if (ids.some((id) => !Number.isInteger(id) || id <= 0)) {
        errors.push("Invalid team member.");
        return [];
    }
    if (!projectId) errors.push("Select a project before picking team members.");
    if (ids.includes(userId)) errors.push("You cannot pick yourself as a team member.");

    return [...new Set(ids)];
};

/**
 * Add several self-added tasks at once (My Tasks' single Submit). body.tasks
 * = [{ projectId?, taskName, priority, dueDate, status, userRemarks }]. Same
 * checks as Add Task (and, with a projectId, as adding a task on the
 * project page); all rows are saved in one transaction, none if any row is
 * invalid. Row numbers in errors count the rows sent.
 * CFO only: a row may also carry teamMemberIds (members of its project);
 * each gets a separate copy of the task, assigned by the CFO, and the
 * "New team task assigned" email (TEAM_ASSIGNED) after commit.
 */
const createTasks = async (body = {}, user) => {
    const userId = Number(user.userId);
    const businessHead = isBusinessHead(user);
    const rows = Array.isArray(body.tasks) ? body.tasks : [];
    const errors = [];

    if (rows.length === 0) throw validationError(["Add at least one task."]);

    const inputs = rows.map((row, index) => {
        const safeRow = row || {};
        const rowErrors = [];

        let projectId = null;
        if (safeRow.projectId !== undefined && safeRow.projectId !== null && safeRow.projectId !== "") {
            const rawProjectId = Number(safeRow.projectId);
            if (Number.isInteger(rawProjectId) && rawProjectId > 0) projectId = rawProjectId;
            else rowErrors.push("Invalid project.");
        }

        const input = checkOwnTaskInput(safeRow, rowErrors);
        // CFO only: a separate copy of the task for each team member.
        const teamMemberIds = checkTeamMemberIds(safeRow, { businessHead, userId, projectId }, rowErrors);
        rowErrors.forEach((message) => errors.push(`Row ${index + 1}: ${message}`));
        return { projectId, input, teamMemberIds };
    });

    if (errors.length > 0) throw validationError(errors);

    const { createdIds, copies } = await withTransaction(async (transaction) => {
        const checkedProjects = new Set();
        for (const [index, { projectId }] of inputs.entries()) {
            if (!projectId || checkedProjects.has(projectId)) continue;
            if (!(await projectModel.getProject(transaction, projectId))) {
                throw validationError([`Row ${index + 1}: The selected project no longer exists.`]);
            }
            if (!(await projectModel.isActiveMember(transaction, projectId, userId))) {
                throw validationError([`Row ${index + 1}: Only members of this project can add tasks to it.`]);
            }
            checkedProjects.add(projectId);
        }

        // Team members: active users and active members of the row's project
        // (the same checks as assigning a project task on Assign Task).
        const names = new Map();
        for (const [index, { projectId, teamMemberIds }] of inputs.entries()) {
            for (const memberId of teamMemberIds) {
                const member = await taskModel.getActiveUser(transaction, memberId);
                if (!member) {
                    throw validationError([`Row ${index + 1}: Every team member must be an active user.`]);
                }
                if (!(await projectModel.isActiveMember(transaction, projectId, memberId))) {
                    throw validationError([`Row ${index + 1}: ${member.FullName} is not a member of the selected project.`]);
                }
                names.set(memberId, member.FullName);
            }
        }

        const out = [];
        const copyRows = [];
        for (const { projectId, input, teamMemberIds } of inputs) {
            // The CFO's own task, saved as before.
            out.push(await insertOwnTask(transaction, { userId, input, projectId }));

            // One copy per team member: a normal CFO-assigned project task
            // (like an Assign Task row with a project). It starts Not
            // Started with the default CFO's Remarks; the CFO's own User's
            // Remarks are not copied.
            for (const memberId of teamMemberIds) {
                const copyInput = {
                    taskName: input.taskName,
                    priority: input.priority,
                    dueDate: input.dueDate,
                    status: TaskStatus.NOT_STARTED,
                    cfoRemarks: DEFAULT_CFO_ASSIGN_REMARKS,
                    managerRemarks: null,
                };
                const taskId = await insertAssignedTask(transaction, {
                    employeeId: memberId,
                    input: copyInput,
                    businessHeadId: userId,
                    project: { projectId, responsiblePersonId: memberId, assignmentGroupId: null },
                });
                copyRows.push({ taskId, userId: memberId, name: names.get(memberId) });
            }
        }
        return { createdIds: out, copies: copyRows };
    });

    if (copies.length === 0) {
        return { createdCount: createdIds.length, taskIds: createdIds };
    }

    // Committed. One "New team task assigned" email per copy; the DB change
    // stands whatever the emails do.
    const failed = [];
    for (const copy of copies) {
        const mail = await sendTaskMail(TaskMailEvent.TEAM_ASSIGNED, copy.taskId);
        if (!mail.sent) failed.push(`${copy.name} (${mail.reason})`);
    }
    new Set(copies.map((copy) => copy.userId)).forEach((memberId) => emitUnseenCount(memberId));

    return {
        createdCount: createdIds.length,
        taskIds: createdIds,
        assignedCount: copies.length,
        mailSent: failed.length === 0,
        mailWarning: failed.length === 0
            ? null
            : `The tasks were saved, but ${failed.length} of ${copies.length} emails could not be sent: ${failed.join(", ")}.`,
    };
};

// { sent } from sendTaskMail -> what the Business Head sees.
const mailResult = (result) => ({
    mailSent: result.sent,
    mailWarning: result.sent
        ? null
        : `The change was saved, but the email to the employee could not be sent (${result.reason}).`,
});

// Remarks of a task assigned with none typed: CFO's Remarks when the CFO
// (Business Head) assigns, Manager's Remarks when a Reporting Manager does.
const DEFAULT_CFO_ASSIGN_REMARKS = "Assigned by CFO";
const DEFAULT_MANAGER_ASSIGN_REMARKS = "Assigned by Reporting Manager";

// Task Name / Priority / Due Date and the assigner's remark of an
// assignment (Assign Task and project assignments). Pushes to `errors`.
// The Business Head's remark goes to CFO's Remarks (blank = "Assigned by
// CFO"); anyone else's to Manager's Remarks (blank = defaultManagerRemarks,
// "Assigned by Reporting Manager" on Assign Task, none on project pages).
// Status (optional, blank = Not Started) is the task's starting status; an
// assigned task cannot start as Completed.
const checkAssignInput = (body, errors, { byBusinessHead = false, defaultManagerRemarks = null } = {}) => {
    let status = TaskStatus.NOT_STARTED;
    if (has(body, "status") && text(body.status)) {
        status = checkStatus(body.status, errors);
        if (status === TaskStatus.COMPLETED) {
            errors.push("An assigned task cannot start as Completed.");
        }
    }

    const input = {
        taskName: checkTaskName(body.taskName, errors),
        priority: checkPriority(body.priority, errors),
        dueDate: checkDueDate(body.dueDate, errors, { notPast: true }),
        status,
        cfoRemarks: null,
        managerRemarks: null,
    };

    if (byBusinessHead) {
        input.cfoRemarks = checkRemarks(body.cfoRemarks, "CFO's Remarks", errors) ?? DEFAULT_CFO_ASSIGN_REMARKS;
    } else {
        // Older clients send the remark as cfoRemarks.
        const raw = body.managerRemarks ?? body.cfoRemarks;
        input.managerRemarks = checkRemarks(raw, "Manager's Remarks", errors) ?? defaultManagerRemarks;
    }

    return input;
};

/**
 * Insert one Business Head assignment and its Assigned log row, inside the
 * caller's transaction. `project` = { projectId, responsiblePersonId,
 * assignmentGroupId } for project tasks. Returns the new TaskID.
 */
const insertAssignedTask = async (transaction, { employeeId, input, businessHeadId, project = {} }) => {
    const newTaskId = await taskModel.insertTask(transaction, {
        ...input,
        ...project,
        userId: employeeId,
        status: input.status || TaskStatus.NOT_STARTED,
        userRemarks: null,
        assignedBy: businessHeadId,
        createdBy: businessHeadId,
    });

    await taskModel.insertActivity(transaction, {
        taskId: newTaskId,
        actionBy: businessHeadId,
        action: TaskAction.ASSIGNED,
        newValue: snapshot({
            UserID: employeeId,
            TaskName: input.taskName,
            Priority: input.priority,
            DueDate: input.dueDate,
            Status: input.status || TaskStatus.NOT_STARTED,
            CFORemarks: input.cfoRemarks,
            ManagerRemarks: input.managerRemarks,
            AssignedBy: businessHeadId,
            ProjectID: project.projectId,
            ResponsiblePersonID: project.responsiblePersonId,
            AssignmentGroupID: project.assignmentGroupId,
        }),
    });

    return newTaskId;
};

/**
 * Assign Task (Business Head, or a Reporting Manager to a direct report).
 * Email to the employee after commit.
 */
const assignTask = async (body = {}, user) => {
    await assertCanAssign(user);

    const businessHeadId = Number(user.userId);
    const errors = [];

    const rawEmployeeId = Number(body.employeeId);
    const employeeId = Number.isInteger(rawEmployeeId) && rawEmployeeId > 0 ? rawEmployeeId : null;
    if (!employeeId) errors.push("Employee is required.");
    else if (employeeId === businessHeadId) errors.push("You cannot assign a task to yourself.");

    const input = checkAssignInput(body, errors, {
        byBusinessHead: isBusinessHead(user),
        defaultManagerRemarks: DEFAULT_MANAGER_ASSIGN_REMARKS,
    });

    if (errors.length > 0) throw validationError(errors);

    const taskId = await withTransaction(async (transaction) => {
        if (!(await taskModel.getActiveUser(transaction, employeeId, assigneeScope(user)))) {
            throw validationError([assigneeError(user)]);
        }

        return await insertAssignedTask(transaction, { employeeId, input, businessHeadId });
    });

    // Committed. The DB change stands whatever the email does.
    const mail = await sendTaskMail(TaskMailEvent.ASSIGNED, taskId);
    emitUnseenCount(employeeId);

    return { task: await reloadTask(taskId, user), ...mailResult(mail) };
};

const assigneeError = (user) => (isBusinessHead(user)
    ? "Selected employee must be an active user."
    : "Selected employee must be an active direct report of yours.");

/**
 * Assign several tasks at once (Business Head, Assign Task page).
 * body.tasks = [{ employeeId, projectId, taskName, priority, dueDate, status,
 * cfoRemarks }], one employee per row; status (optional) = starting status, blank = Not Started. projectId (optional) = a project the
 * employee is an active member of or created; the task is then a project task with
 * them as Responsible Person, like an assignment from the project page. All rows are saved in one transaction (none if any
 * row is invalid); then one "New task assigned" email per task.
 */
const assignTasks = async (body = {}, user) => {
    await assertCanAssign(user);

    const businessHead = isBusinessHead(user);
    const businessHeadId = Number(user.userId);
    const rows = Array.isArray(body.tasks) ? body.tasks : [];
    const errors = [];

    if (rows.length === 0) throw validationError(["Add at least one task."]);

    const inputs = rows.map((row, index) => {
        const safeRow = row || {};
        const rowErrors = [];
        const rawEmployeeId = Number(safeRow.employeeId);
        const employeeId = Number.isInteger(rawEmployeeId) && rawEmployeeId > 0 ? rawEmployeeId : null;
        if (!employeeId) rowErrors.push("Employee is required.");
        else if (employeeId === businessHeadId) rowErrors.push("You cannot assign a task to yourself.");

        let projectId = null;
        if (safeRow.projectId !== undefined && safeRow.projectId !== null && safeRow.projectId !== "") {
            const rawProjectId = Number(safeRow.projectId);
            if (Number.isInteger(rawProjectId) && rawProjectId > 0) projectId = rawProjectId;
            else rowErrors.push("Invalid project.");
        }

        const input = checkAssignInput(safeRow, rowErrors, {
            byBusinessHead: businessHead,
            defaultManagerRemarks: DEFAULT_MANAGER_ASSIGN_REMARKS,
        });
        rowErrors.forEach((message) => errors.push(`Row ${index + 1}: ${message}`));
        return { employeeId, projectId, input };
    });

    if (errors.length > 0) throw validationError(errors);

    const created = await withTransaction(async (transaction) => {
        const names = new Map();
        for (const [index, { employeeId }] of inputs.entries()) {
            if (names.has(employeeId)) continue;
            const employee = await taskModel.getActiveUser(transaction, employeeId, assigneeScope(user));
            if (!employee) throw validationError([`Row ${index + 1}: ${assigneeError(user)}`]);
            names.set(employeeId, employee.FullName);
        }

        for (const [index, { employeeId, projectId }] of inputs.entries()) {
            if (!projectId) continue;
            const selectedProject = await projectModel.getProject(transaction, projectId);
            if (!selectedProject) {
                throw validationError([`Row ${index + 1}: The selected project no longer exists.`]);
            }
            if (!(await projectModel.isActiveMember(transaction, projectId, employeeId))) {
                throw validationError([`Row ${index + 1}: The employee is not a member of the selected project.`]);
            }
        }

        const out = [];
        for (const { employeeId, projectId, input } of inputs) {
            const project = projectId
                ? { projectId, responsiblePersonId: employeeId, assignmentGroupId: null }
                : {};
            const taskId = await insertAssignedTask(transaction, { employeeId, input, businessHeadId, project });
            out.push({ taskId, userId: employeeId, name: names.get(employeeId) });
        }
        return out;
    });

    // Committed. The DB change stands whatever the emails do.
    const failed = [];
    for (const row of created) {
        const mail = await sendTaskMail(TaskMailEvent.ASSIGNED, row.taskId);
        if (!mail.sent) failed.push(`${row.name} (${mail.reason})`);
    }
    new Set(created.map((row) => row.userId)).forEach((userId) => emitUnseenCount(userId));

    return {
        assignedCount: created.length,
        mailSent: failed.length === 0,
        mailWarning: failed.length === 0
            ? null
            : `The tasks were saved, but ${failed.length} of ${created.length} emails could not be sent: ${failed.join(", ")}.`,
    };
};

/**
 * Edit a task. Only the fields present in the body are considered, and
 * only the ones that actually change are checked against the user's
 * permissions (403 if any is not allowed):
 *   taskName, priority, dueDate  - canEditDetails
 *   status                       - canEditStatus
 *   userRemarks                  - canEditUserRemarks
 * CFO's / Manager's Remarks have their own endpoints (submitCFORemarks,
 * submitManagerRemarks).
 */
const updateTask = async (taskIdParam, body = {}, user) => {
    const taskId = parseId(taskIdParam, "task id");
    const actorId = Number(user.userId);

    if (has(body, "cfoRemarks") || has(body, "managerRemarks")) {
        throw forbidden("CFO's Remarks and Manager's Remarks can only be changed with their own Submit.");
    }

    await withTransaction(async (transaction) => {
        const task = await getVisibleTask(transaction, taskId, user, true);
        const permissions = taskPermissions(task, user);
        const errors = [];

        const current = {
            TaskName: task.TaskName,
            Priority: task.Priority,
            DueDate: toDateKey(task.DueDate),
            Status: task.Status,
            UserRemarks: task.UserRemarks ?? null,
            ResponsiblePersonID: task.ResponsiblePersonID ?? null,
        };

        const next = { ...current };
        if (has(body, "taskName")) next.TaskName = checkTaskName(body.taskName, errors);
        if (has(body, "priority")) next.Priority = checkPriority(body.priority, errors);
        if (has(body, "dueDate")) {
            // The Business Head moving an assigned task's date: today or later,
            // like Assign Task.
            const notPast = task.AssignedBy !== null && permissions.canEditDetails && text(body.dueDate) !== current.DueDate;
            next.DueDate = checkDueDate(body.dueDate, errors, { notPast });
        }
        if (has(body, "status")) next.Status = checkStatus(body.status, errors);
        if (has(body, "userRemarks")) next.UserRemarks = checkRemarks(body.userRemarks, "User's Remarks", errors);
        if (has(body, "responsiblePersonId")) {
            next.ResponsiblePersonID = checkResponsiblePerson(body.responsiblePersonId, errors);
        }

        if (errors.length > 0) throw validationError(errors);

        const changed = Object.keys(next).filter((column) => next[column] !== current[column]);
        if (changed.length === 0) return;

        const detailColumns = changed.filter((column) => ["TaskName", "Priority", "DueDate"].includes(column));

        if (detailColumns.length > 0 && !permissions.canEditDetails) {
            throw forbidden(task.AssignedBy !== null && permissions.canDelete && !permissions.canEditStatus
                ? "An assigned task cannot be edited. Add a remark instead, or delete it and assign a new one."
                : "Task Name, Priority and Due Date cannot be changed once a task is submitted.");
        }
        if (changed.includes("ResponsiblePersonID")) {
            if (!permissions.canEditResponsiblePerson) {
                throw forbidden("Only the person who created this project task can change its Responsible Person.");
            }
            if (!(await projectModel.isActiveMember(transaction, task.ProjectID, next.ResponsiblePersonID))) {
                throw validationError(["Responsible Person must be a member of the project."]);
            }
            detailColumns.push("ResponsiblePersonID");
        }
        if (changed.includes("Status") && !permissions.canEditStatus) {
            throw forbidden(current.Status === TaskStatus.COMPLETED
                ? "A Completed task's Status cannot be changed."
                : "Only the task's owner can change its Status.");
        }
        if (changed.includes("UserRemarks") && !permissions.canEditUserRemarks) {
            throw forbidden("Only the task's owner can change User's Remarks.");
        }

        const values = Object.fromEntries(changed.map((column) => [column, next[column]]));
        let completedDate;
        if (changed.includes("Status")) {
            if (next.Status === TaskStatus.COMPLETED) completedDate = "now";
            else if (current.Status === TaskStatus.COMPLETED) completedDate = "clear";
        }

        const updated = await taskModel.updateTask(transaction, taskId, values, { completedDate });
        if (!updated) throw new AppError("Task not found.", StatusCodes.NOT_FOUND);

        if (detailColumns.length > 0) {
            await taskModel.insertActivity(transaction, {
                taskId,
                actionBy: actorId,
                action: TaskAction.UPDATED,
                oldValue: JSON.stringify(Object.fromEntries(detailColumns.map((column) => [column, current[column]]))),
                newValue: JSON.stringify(Object.fromEntries(detailColumns.map((column) => [column, next[column]]))),
            });
        }

        if (changed.includes("Status")) {
            await taskModel.insertActivity(transaction, {
                taskId,
                actionBy: actorId,
                action: TaskAction.STATUS_CHANGED,
                oldValue: current.Status,
                newValue: next.Status,
            });
        }

        if (changed.includes("UserRemarks")) {
            await taskModel.insertActivity(transaction, {
                taskId,
                actionBy: actorId,
                action: TaskAction.USER_REMARK_UPDATED,
                oldValue: current.UserRemarks,
                newValue: next.UserRemarks,
            });
        }
    });

    return await reloadTask(taskId, user);
};

// The two remarks columns: CFO's Remarks (the Business Head only) and
// Manager's Remarks (whoever assigned the task, and project creators on
// their projects' tasks). Each has its own permission, columns, log actions
// and email.
const REMARK_KINDS = Object.freeze({
    cfo: {
        bodyField: "cfoRemarks",
        label: "CFO's Remarks",
        permission: "canEditCFORemarks",
        denied: "Only the CFO can add CFO's Remarks.",
        column: "CFORemarks",
        byColumn: "CFORemarksBy",
        dateOption: "cfoRemarksDate",
        addedAction: TaskAction.CFO_REMARK_ADDED,
        updatedAction: TaskAction.CFO_REMARK_UPDATED,
        mailEvent: TaskMailEvent.CFO_REMARK,
    },
    manager: {
        bodyField: "managerRemarks",
        label: "Manager's Remarks",
        permission: "canEditManagerRemarks",
        denied: "You can add Manager's Remarks only on tasks you assigned or tasks of projects you created.",
        column: "ManagerRemarks",
        byColumn: "ManagerRemarksBy",
        dateOption: "managerRemarksDate",
        addedAction: TaskAction.MANAGER_REMARK_ADDED,
        updatedAction: TaskAction.MANAGER_REMARK_UPDATED,
        mailEvent: TaskMailEvent.MANAGER_REMARK,
    },
});

/**
 * Add or change one remarks column (REMARK_KINDS). The task shows as New
 * to its owner again; email to the employee after commit.
 */
const submitRemarks = async (kindKey, taskIdParam, body = {}, user) => {
    const kind = REMARK_KINDS[kindKey];
    const taskId = parseId(taskIdParam, "task id");

    const actorId = Number(user.userId);
    const errors = [];
    const remarks = checkRemarks(body[kind.bodyField], kind.label, errors);
    if (!remarks) errors.push(`${kind.label} are required.`);
    if (errors.length > 0) throw validationError(errors);

    const ownerId = await withTransaction(async (transaction) => {
        const task = await getVisibleTask(transaction, taskId, user, true);
        const previous = task[kind.column] ?? null;

        if (!taskPermissions(task, user)[kind.permission]) {
            throw forbidden(kind.denied);
        }

        if (previous === remarks) {
            throw new AppError(`${kind.label} are unchanged.`, StatusCodes.BAD_REQUEST);
        }

        const updated = await taskModel.updateTask(
            transaction,
            taskId,
            { [kind.column]: remarks, [kind.byColumn]: actorId, IsSeenByUser: false },
            { [kind.dateOption]: true }
        );
        if (!updated) throw new AppError("Task not found.", StatusCodes.NOT_FOUND);

        await taskModel.insertActivity(transaction, {
            taskId,
            actionBy: actorId,
            action: previous ? kind.updatedAction : kind.addedAction,
            oldValue: previous,
            newValue: remarks,
        });

        return task.UserID;
    });

    // Committed. The DB change stands whatever the email does.
    const mail = await sendTaskMail(kind.mailEvent, taskId);
    emitUnseenCount(ownerId);

    return { task: await reloadTask(taskId, user), ...mailResult(mail) };
};

// CFO's Remarks (Business Head, any task).
const submitCFORemarks = (taskIdParam, body, user) => submitRemarks("cfo", taskIdParam, body, user);

// Manager's Remarks (the assigner, or a project's creator).
const submitManagerRemarks = (taskIdParam, body, user) => submitRemarks("manager", taskIdParam, body, user);

/**
 * Delete (soft: IsDeleted = 1). Owner of a self-added task, or the
 * Business Head who assigned it.
 */
const deleteTask = async (taskIdParam, user) => {
    const taskId = parseId(taskIdParam, "task id");
    const actorId = Number(user.userId);

    const ownerId = await withTransaction(async (transaction) => {
        const task = await getVisibleTask(transaction, taskId, user, true);

        if (!taskPermissions(task, user).canDelete) {
            throw forbidden(task.AssignedBy !== null && task.UserID === actorId
                ? "A task assigned to you cannot be deleted."
                : "You cannot delete this task.");
        }

        const deleted = await taskModel.updateTask(transaction, taskId, {}, { softDelete: true });
        if (!deleted) throw new AppError("Task not found.", StatusCodes.NOT_FOUND);

        await taskModel.insertActivity(transaction, {
            taskId,
            actionBy: actorId,
            action: TaskAction.DELETED,
            oldValue: snapshot(task),
        });

        return task.UserID;
    });

    if (ownerId !== actorId) emitUnseenCount(ownerId);

    return { TaskID: taskId };
};

/**
 * ------------------------------------------------------------
 * Excel upload (My Tasks and Assign Task)
 * ------------------------------------------------------------
 * The template and the upload only help fill the task rows on the page.
 * Nothing is saved here: the page's Submit saves the rows (createTasks /
 * assignTasks) with the usual checks.
 */

const IMPORT_MODES = Object.freeze(["my", "assign"]);

const parseImportMode = (value) => {
    const mode = text(value).toLowerCase();
    if (!IMPORT_MODES.includes(mode)) throw validationError(["mode must be 'my' or 'assign'."]);
    return mode;
};

/**
 * Template for the logged-in user: dropdown lists of the employees they may
 * assign to (assign mode, as "Name (Employee Code)") and the projects they
 * may pick (My Tasks: their own; Assign Task: any project of one of their
 * assignable employees). Returns { buffer, fileName }.
 */
const getImportTemplate = async (user, modeParam) => {
    const mode = parseImportMode(modeParam);
    const pool = await poolPromise;

    let employees = [];
    let projects;
    if (mode === "assign") {
        await assertCanAssign(user);
        const list = await taskModel.getAssignableEmployees(pool, user.userId, assigneeScope(user));
        employees = list.map(employeeLabel);
        projects = await projectModel.listProjectsOfUsers(pool, list.map((employee) => employee.UserID));
    } else {
        projects = await projectModel.listUserProjects(pool, Number(user.userId));
    }

    const projectNames = [...new Set(projects.map((project) => project.ProjectName))];
    const buffer = await buildTaskImportTemplate(mode, { employees, projects: projectNames });
    return {
        buffer,
        fileName: mode === "assign" ? "Assign_Task_Upload_Template.xlsx" : "My_Tasks_Upload_Template.xlsx",
    };
};

// Employee cell -> assignable employee: "Name (Employee Code)" or the
// Employee Code alone (case and extra spaces ignored).
const buildEmployeeMatcher = (employees) => {
    const byLabel = new Map();
    const byCode = new Map();
    employees.forEach((employee) => {
        byLabel.set(importMatchKey(employeeLabel(employee)), employee);
        if (employee.EmployeeCode) byCode.set(importMatchKey(employee.EmployeeCode), employee);
    });

    return (value) => {
        const key = importMatchKey(value);
        if (!key) return null;
        if (byLabel.has(key)) return byLabel.get(key);
        if (byCode.has(key)) return byCode.get(key);
        // "Name (Code)" with the name spelled differently: go by the code.
        const code = /\(([^()]+)\)\s*$/.exec(key);
        return code && byCode.has(importMatchKey(code[1])) ? byCode.get(importMatchKey(code[1])) : null;
    };
};

/**
 * Read an uploaded .xlsx (mode "my" or "assign") into rows for the page.
 * Values are matched case-insensitively: Employee (assign) against the
 * employees this user may assign to; Priority and Status against the
 * allowed values (blank Status = Not Started); Due Date from a date cell or
 * DD-MM-YYYY text. Project is returned as text and matched on the page,
 * against the same project lists its dropdowns use.
 * Rows whose Task Name repeats an open task of the same user, or an earlier
 * row of the file for the same user, are skipped (the page also skips rows
 * that repeat one already on it). A value that could not be matched is
 * left blank, with the reason in `issues`, so the page can highlight it.
 * Returns { rows: [{ rowNumber, employeeId, project, taskName, priority,
 * status, dueDate, issues }], skipped: [{ rowNumber, reason }] }.
 */
const importTaskSheet = async (user, modeParam, file) => {
    const mode = parseImportMode(modeParam);
    if (!file?.buffer) throw validationError(["Choose an .xlsx file to upload."]);

    const pool = await poolPromise;
    let matchEmployee = null;
    if (mode === "assign") {
        await assertCanAssign(user);
        const employees = await taskModel.getAssignableEmployees(pool, user.userId, assigneeScope(user));
        matchEmployee = buildEmployeeMatcher(employees);
    }

    let parsed;
    try {
        parsed = await parseTaskImportFile(file.buffer, mode);
    } catch (error) {
        if (error instanceof TaskImportError) throw new AppError(error.message, StatusCodes.BAD_REQUEST);
        throw new AppError("The file could not be read. Upload a valid .xlsx file.", StatusCodes.BAD_REQUEST);
    }

    const rows = parsed.map((row) => {
        const issues = {};
        let employeeId = "";
        let ownerId = Number(user.userId);

        if (mode === "assign") {
            ownerId = null;
            if (row.employee) {
                const employee = matchEmployee(row.employee);
                if (employee) {
                    employeeId = String(employee.UserID);
                    ownerId = employee.UserID;
                } else {
                    issues.employee = `"${row.employee}" is not an employee you can assign tasks to. Write it as Name (Employee Code) or the Employee Code.`;
                }
            }
        }

        let priority = "";
        if (row.priority) {
            priority = TASK_PRIORITIES.find((value) => value.toLowerCase() === importMatchKey(row.priority)) || "";
            if (!priority) issues.priority = `"${row.priority}" is not a Priority (${TASK_PRIORITIES.join(", ")}).`;
        }

        let status = TaskStatus.NOT_STARTED;
        if (row.status) {
            status = TASK_IMPORT_STATUSES.find((value) => value.toLowerCase() === importMatchKey(row.status)) || "";
            if (!status) issues.status = `"${row.status}" is not a Status for a new task (${TASK_IMPORT_STATUSES.join(", ")}).`;
        }

        if (row.dueDateRaw) {
            issues.dueDate = `"${row.dueDateRaw}" is not a date. Use DD-MM-YYYY.`;
        }

        return {
            rowNumber: row.rowNumber,
            ownerId,
            employeeId,
            project: row.project,
            taskName: row.taskName,
            priority,
            status,
            dueDate: row.dueDate,
            issues,
        };
    });

    // Duplicates: open tasks of the same user, then earlier rows of the file.
    const ownerIds = [...new Set(rows.map((row) => row.ownerId).filter(Boolean))];
    const openNames = new Set(
        (await taskModel.listOpenTaskNames(pool, ownerIds))
            .map((task) => `${task.UserID}|${importMatchKey(task.TaskName)}`),
    );

    const seen = new Map(); // owner|name -> first Excel row number
    const kept = [];
    const skipped = [];
    rows.forEach(({ ownerId, ...row }) => {
        const nameKey = importMatchKey(row.taskName);
        if (ownerId && nameKey) {
            const key = `${ownerId}|${nameKey}`;
            if (openNames.has(key)) {
                skipped.push({ rowNumber: row.rowNumber, reason: "task already exists for this user" });
                return;
            }
            if (seen.has(key)) {
                skipped.push({ rowNumber: row.rowNumber, reason: `same task as row ${seen.get(key)} of the file for this user` });
                return;
            }
            seen.set(key, row.rowNumber);
        }
        kept.push(row);
    });

    return { rows: kept, skipped };
};

module.exports = {
    // Shared with projectService: project tasks follow the same rules.
    helpers: {
        isBusinessHead,
        canViewAll,
        canCreateProjects,
        parseId,
        text,
        has,
        toDateKey,
        forbidden,
        validationError,
        assertBusinessHead,
        withPermissions,
        checkTaskName,
        checkPriority,
        checkDueDate,
        checkResponsiblePerson,
        checkAssignInput,
        insertAssignedTask,
        snapshot,
        mailResult,
        emitUnseenCount,
    },
    getAccess,
    getUnseenCount,
    getDashboard,
    getReport,
    getMyTasks,
    getTeamTasks,
    getAllTasks,
    getTeamFilterOptions,
    getAllFilterOptions,
    getEmployeeTaskSummary,
    getAssignableEmployees,
    getEmployeeProjects,
    getMyProjects,
    getProjectTeamMembers,
    getTaskById,
    markTasksSeen,
    createTask,
    createTasks,
    assignTask,
    assignTasks,
    getAssignedByMonth,
    getImportTemplate,
    importTaskSheet,
    updateTask,
    submitCFORemarks,
    submitManagerRemarks,
    deleteTask,
};
