const { sql } = require("../config/db");
const { TaskStatus, TASK_DONE_RECENT_DAYS } = require("../constants/taskConstants");
const { sqlFiscalYear } = require("../utils/moduleReport");
const { goalAccessSql } = require("../utils/goalAccess");

/**
 * ============================================================
 * Task Model
 * SQL for dbo.Tasks and dbo.TaskActivityLog (dbo.Users is only read).
 *
 * Every function takes `db`: either a resolved pool or an open
 * sql.Transaction (both expose .request()).
 *
 * Dates are written with SYSDATETIME() (server-local), the same basis as
 * the Ideas and Goals tables, so the SYSUTCDATETIME() column defaults on
 * CreatedDate are never relied on.
 * ============================================================
 */

const fullName = (alias) =>
    `LTRIM(RTRIM(CONCAT(${alias}.FirstName, ' ', ${alias}.LastName)))`;

const TODAY = "CAST(SYSDATETIME() AS DATE)";

// Overdue: DueDate before today and not Done (dates only). Not stored.
const IS_OVERDUE = `
    CAST(CASE
        WHEN t.Status <> N'${TaskStatus.COMPLETED}'
         AND t.DueDate < ${TODAY}
        THEN 1 ELSE 0
    END AS BIT)
`;

// The same direct-report rule as the Ideas module (ideaModel
// DIRECT_REPORT_CONDITION): active users whose Reporting Manager or HOD is
// the viewer, one level only.
const DIRECT_REPORT_CONDITION = (alias) => `
    ${alias}.IsActive = 1
    AND ${alias}.UserID <> @ViewerID
    AND (${alias}.ReportingManagerID = @ViewerID OR ${alias}.HODID = @ViewerID)
`;

const TASK_SELECT = `
    t.TaskID,
    t.UserID,
    ${fullName("owner")} AS EmployeeName,
    owner.EmployeeCode,
    ownerDept.DepartmentName,
    t.TaskName,
    t.Priority,
    t.DueDate,
    t.Status,
    t.CFORemarks,
    t.CFORemarksBy,
    ${fullName("cfo")} AS CFORemarksByName,
    t.CFORemarksDate,
    t.ManagerRemarks,
    t.ManagerRemarksBy,
    ${fullName("mgr")} AS ManagerRemarksByName,
    t.ManagerRemarksDate,
    t.UserRemarks,
    t.AssignedBy,
    ${fullName("assigner")} AS AssignedByName,
    assigner.Role AS AssignedByRole,
    t.AssignedDate,
    t.CompletedDate,
    t.IsSeenByUser,
    ${IS_OVERDUE} AS IsOverdue,
    t.CreatedBy,
    t.CreatedDate,
    t.ModifiedDate,
    t.ProjectID,
    p.ProjectName,
    p.CreatedBy AS ProjectCreatedBy,
    t.ResponsiblePersonID,
    ${fullName("rp")} AS ResponsiblePersonName,
    t.AssignmentGroupID
`;

// Joins after "FROM dbo.Tasks t" for TASK_SELECT (p = project, rp =
// Responsible Person; both NULL on personal tasks).
const TASK_JOINS = `
    INNER JOIN dbo.Users owner
        ON owner.UserID = t.UserID
    LEFT JOIN dbo.Departments ownerDept
        ON ownerDept.DepartmentID = owner.DepartmentID
    LEFT JOIN dbo.Users assigner
        ON assigner.UserID = t.AssignedBy
    LEFT JOIN dbo.Users cfo
        ON cfo.UserID = t.CFORemarksBy
    LEFT JOIN dbo.Users mgr
        ON mgr.UserID = t.ManagerRemarksBy
    LEFT JOIN dbo.Projects p
        ON p.ProjectID = t.ProjectID
    LEFT JOIN dbo.Users rp
        ON rp.UserID = t.ResponsiblePersonID
`;

const TASK_FROM = `
    FROM dbo.Tasks t
    ${TASK_JOINS}
`;

/**
 * One task (not deleted) with names, or null. Pass `lock = true` inside a
 * transaction to hold an update lock on the row until commit, so two edits
 * of the same task run one after the other.
 */
const getTask = async (db, taskId, lock = false) => {

    const result = await db.request()
        .input("TaskID", sql.Int, taskId)
        .query(`
            SELECT
                ${TASK_SELECT},
                owner.ReportingManagerID AS OwnerReportingManagerID,
                owner.HODID AS OwnerHODID,
                owner.IsActive AS OwnerIsActive
            FROM dbo.Tasks t ${lock ? "WITH (UPDLOCK, ROWLOCK)" : ""}
            ${TASK_JOINS}
            WHERE t.TaskID = @TaskID
              AND t.IsDeleted = 0;
        `);

    return result.recordset[0] || null;
};

/**
 * Insert a task, returns the new TaskID. `assignedBy` set = assigned by the
 * Business Head or a manager (AssignedDate = now, IsSeenByUser = 0); null =
 * self-added. cfoRemarks / managerRemarks (the assigner's remark, in the
 * CFO's or the manager's column) are stamped with AssignedBy and now.
 * Project tasks also pass projectId, responsiblePersonId and, for an
 * "All members" assignment, assignmentGroupId (all NULL on personal tasks).
 */
const insertTask = async (db, task) => {
    const isAssigned = Boolean(task.assignedBy);

    const result = await db.request()
        .input("UserID", sql.Int, task.userId)
        .input("TaskName", sql.NVarChar(500), task.taskName)
        .input("Priority", sql.NVarChar(10), task.priority)
        .input("DueDate", sql.Date, task.dueDate)
        .input("Status", sql.NVarChar(20), task.status)
        .input("UserRemarks", sql.NVarChar(2000), task.userRemarks || null)
        .input("CFORemarks", sql.NVarChar(2000), task.cfoRemarks || null)
        .input("ManagerRemarks", sql.NVarChar(2000), task.managerRemarks || null)
        .input("AssignedBy", sql.Int, task.assignedBy || null)
        .input("IsAssigned", sql.Bit, isAssigned ? 1 : 0)
        .input("CreatedBy", sql.Int, task.createdBy)
        .input("ProjectID", sql.Int, task.projectId || null)
        .input("ResponsiblePersonID", sql.Int, task.responsiblePersonId || null)
        .input("AssignmentGroupID", sql.UniqueIdentifier, task.assignmentGroupId || null)
        .query(`
            INSERT INTO dbo.Tasks
                (UserID, TaskName, Priority, DueDate, Status,
                 CFORemarks, CFORemarksBy, CFORemarksDate,
                 ManagerRemarks, ManagerRemarksBy, ManagerRemarksDate,
                 UserRemarks, AssignedBy, AssignedDate, CompletedDate,
                 IsSeenByUser, IsDeleted, CreatedBy, CreatedDate,
                 ProjectID, ResponsiblePersonID, AssignmentGroupID)
            OUTPUT INSERTED.TaskID
            VALUES
                (@UserID, @TaskName, @Priority, @DueDate, @Status,
                 @CFORemarks,
                 CASE WHEN @CFORemarks IS NULL THEN NULL ELSE @AssignedBy END,
                 CASE WHEN @CFORemarks IS NULL THEN NULL ELSE SYSDATETIME() END,
                 @ManagerRemarks,
                 CASE WHEN @ManagerRemarks IS NULL THEN NULL ELSE @AssignedBy END,
                 CASE WHEN @ManagerRemarks IS NULL THEN NULL ELSE SYSDATETIME() END,
                 @UserRemarks,
                 @AssignedBy,
                 CASE WHEN @IsAssigned = 1 THEN SYSDATETIME() END,
                 CASE WHEN @Status = N'${TaskStatus.COMPLETED}' THEN SYSDATETIME() END,
                 CASE WHEN @IsAssigned = 1 THEN 0 ELSE 1 END,
                 0, @CreatedBy, SYSDATETIME(),
                 @ProjectID, @ResponsiblePersonID, @AssignmentGroupID);
        `);

    return result.recordset[0].TaskID;
};

// Columns the service may change through updateTask, with their SQL types.
const UPDATABLE_COLUMNS = {
    TaskName: sql.NVarChar(500),
    Priority: sql.NVarChar(10),
    DueDate: sql.Date,
    Status: sql.NVarChar(20),
    UserRemarks: sql.NVarChar(2000),
    CFORemarks: sql.NVarChar(2000),
    CFORemarksBy: sql.Int,
    ManagerRemarks: sql.NVarChar(2000),
    ManagerRemarksBy: sql.Int,
    IsSeenByUser: sql.Bit,
    ResponsiblePersonID: sql.Int,
};

/**
 * Update a task (not deleted). `values` = { Column: value } for columns in
 * UPDATABLE_COLUMNS. Options:
 *   completedDate  "now" sets CompletedDate = SYSDATETIME(), "clear" sets NULL
 *   cfoRemarksDate true sets CFORemarksDate = SYSDATETIME()
 *   managerRemarksDate true sets ManagerRemarksDate = SYSDATETIME()
 *   softDelete     true sets IsDeleted = 1
 * ModifiedDate is always set. Returns true if a row was updated.
 */
const updateTask = async (db, taskId, values = {}, { completedDate, cfoRemarksDate = false, managerRemarksDate = false, softDelete = false } = {}) => {

    const request = db.request().input("TaskID", sql.Int, taskId);
    const setClauses = [];

    Object.entries(values).forEach(([column, value]) => {
        const type = UPDATABLE_COLUMNS[column];
        if (!type) throw new Error(`Task column ${column} cannot be updated.`);
        request.input(column, type, value);
        setClauses.push(`${column} = @${column}`);
    });

    if (completedDate === "now") setClauses.push("CompletedDate = SYSDATETIME()");
    if (completedDate === "clear") setClauses.push("CompletedDate = NULL");
    if (cfoRemarksDate) setClauses.push("CFORemarksDate = SYSDATETIME()");
    if (managerRemarksDate) setClauses.push("ManagerRemarksDate = SYSDATETIME()");
    if (softDelete) setClauses.push("IsDeleted = 1");
    setClauses.push("ModifiedDate = SYSDATETIME()");

    const result = await request.query(`
        UPDATE dbo.Tasks
        SET
            ${setClauses.join(",\n            ")}
        WHERE TaskID = @TaskID
          AND IsDeleted = 0;
    `);

    return result.rowsAffected[0] > 0;
};

/**
 * Add a TaskActivityLog row. Old/new values are stored as given (strings;
 * the service serializes field changes as JSON).
 */
const insertActivity = async (db, activity) => {

    await db.request()
        .input("TaskID", sql.Int, activity.taskId)
        .input("ActionBy", sql.Int, activity.actionBy)
        .input("Action", sql.NVarChar(50), activity.action)
        .input("OldValue", sql.NVarChar(sql.MAX), activity.oldValue ?? null)
        .input("NewValue", sql.NVarChar(sql.MAX), activity.newValue ?? null)
        .query(`
            INSERT INTO dbo.TaskActivityLog
                (TaskID, ActionBy, Action, OldValue, NewValue, CreatedDate)
            VALUES
                (@TaskID, @ActionBy, @Action, @OldValue, @NewValue, SYSDATETIME());
        `);
};

/**
 * ------------------------------------------------------------
 * Lists (My Tasks / Team Tasks / All Tasks)
 * ------------------------------------------------------------
 */

/**
 * WHERE conditions for a list scope + filters. Returns { where, bind }.
 *   scope "my"   - the viewer's own tasks
 *   scope "team" - tasks of the viewer's direct reports
 *   scope "all"  - every user's tasks
 * filters: status, priority, dueFrom, dueTo (YYYY-MM-DD), source
 * ("self" | "assigned"), employeeId, department. With no status filter only
 * tasks not Done plus Done in the last TASK_DONE_RECENT_DAYS days are listed.
 */
const buildTaskListWhere = ({ scope, viewerId, filters }) => {
    const conditions = ["t.IsDeleted = 0"];
    const params = [["ViewerID", sql.Int, viewerId]];

    if (scope === "my") {
        // Every task of the user, project tasks included (they are also
        // listed on their project's page).
        conditions.push("t.UserID = @ViewerID");
    } else if (scope === "team") {
        conditions.push(DIRECT_REPORT_CONDITION("owner"));
    }

    // Month sheet (My Tasks): tasks created or assigned in [from, to). Every
    // task of those months is listed, completed ones included.
    if (filters.createdRange) {
        conditions.push(`
            COALESCE(t.AssignedDate, t.CreatedDate) >= CAST(@CreatedFrom AS DATETIME2)
            AND COALESCE(t.AssignedDate, t.CreatedDate) < CAST(@CreatedTo AS DATETIME2)
        `);
        params.push(["CreatedFrom", sql.Date, filters.createdRange.from]);
        params.push(["CreatedTo", sql.Date, filters.createdRange.to]);
    }

    if (filters.status) {
        conditions.push("t.Status = @Status");
        params.push(["Status", sql.NVarChar(20), filters.status]);
    } else if (!filters.createdRange) {
        conditions.push(`
            t.Status <> N'${TaskStatus.COMPLETED}'
            OR t.CompletedDate >= CAST(DATEADD(DAY, -${TASK_DONE_RECENT_DAYS}, ${TODAY}) AS DATETIME2)
        `);
    }

    if (filters.priority) {
        conditions.push("t.Priority = @Priority");
        params.push(["Priority", sql.NVarChar(10), filters.priority]);
    }

    if (filters.dueFrom) {
        conditions.push("t.DueDate >= @DueFrom");
        params.push(["DueFrom", sql.Date, filters.dueFrom]);
    }

    if (filters.dueTo) {
        conditions.push("t.DueDate <= @DueTo");
        params.push(["DueTo", sql.Date, filters.dueTo]);
    }

    if (filters.source === "self") {
        conditions.push("t.AssignedBy IS NULL");
    } else if (filters.source === "assigned") {
        conditions.push("t.AssignedBy IS NOT NULL");
    }

    if (filters.projectId === "none") {
        conditions.push("t.ProjectID IS NULL");
    } else if (filters.projectId) {
        conditions.push("t.ProjectID = @ProjectID");
        params.push(["ProjectID", sql.Int, filters.projectId]);
    }

    if (filters.employeeId) {
        conditions.push("t.UserID = @EmployeeID");
        params.push(["EmployeeID", sql.Int, filters.employeeId]);
    }

    if (filters.department) {
        conditions.push("ownerDept.DepartmentName = @Department");
        params.push(["Department", sql.NVarChar(150), filters.department]);
    }

    return {
        where: conditions.map((condition) => `(${condition})`).join("\n AND "),
        bind: (request) => {
            params.forEach(([name, type, value]) => request.input(name, type, value));
            return request;
        },
    };
};

/**
 * Tasks for a list scope: open tasks first by due date, then Done tasks
 * (most recently completed first).
 */
const listTasks = async (db, { scope, viewerId, filters }) => {

    const { where, bind } = buildTaskListWhere({ scope, viewerId, filters });

    // A month sheet lists tasks in the order they were added (like Assign
    // Task); other lists put open tasks first by due date.
    const orderBy = filters.createdRange
        ? "COALESCE(t.AssignedDate, t.CreatedDate), t.TaskID"
        : `CASE WHEN t.Status = N'${TaskStatus.COMPLETED}' THEN 1 ELSE 0 END,
            CASE WHEN t.Status = N'${TaskStatus.COMPLETED}' THEN NULL ELSE t.DueDate END,
            t.CompletedDate DESC,
            t.TaskID DESC`;

    const result = await bind(db.request()).query(`
        SELECT
            ${TASK_SELECT}
        ${TASK_FROM}
        WHERE ${where}
        ORDER BY ${orderBy};
    `);

    return result.recordset;
};

/**
 * Number of the user's tasks not yet seen (badge)
 */
const countUnseenTasks = async (db, userId) => {

    const result = await db.request()
        .input("UserID", sql.Int, userId)
        .query(`
            SELECT COUNT(*) AS UnseenCount
            FROM dbo.Tasks
            WHERE UserID = @UserID
              AND IsSeenByUser = 0
              AND IsDeleted = 0;
        `);

    return result.recordset[0].UnseenCount;
};

/**
 * Mark the given tasks of the user as seen. Ids that aren't the user's,
 * are deleted or already seen are ignored. Returns the number updated.
 */
const markTasksSeen = async (db, userId, taskIds) => {
    if (taskIds.length === 0) return 0;

    const request = db.request().input("UserID", sql.Int, userId);
    const idParams = taskIds.map((id, index) => {
        request.input(`TaskID${index}`, sql.Int, id);
        return `@TaskID${index}`;
    });

    const result = await request.query(`
        UPDATE dbo.Tasks
        SET IsSeenByUser = 1
        WHERE UserID = @UserID
          AND IsSeenByUser = 0
          AND IsDeleted = 0
          AND TaskID IN (${idParams.join(", ")});
    `);

    return result.rowsAffected[0];
};

/**
 * Task Names of the users' open (not Completed, not deleted) tasks, as
 * [{ UserID, TaskName }]. Used by the Excel upload to skip duplicates.
 * Ids are sent in chunks to stay under SQL Server's parameter limit.
 */
const listOpenTaskNames = async (db, userIds) => {
    const ids = [...new Set(userIds.filter((id) => Number.isInteger(id) && id > 0))];
    const out = [];

    for (let start = 0; start < ids.length; start += 1000) {
        const chunk = ids.slice(start, start + 1000);
        const request = db.request().input("Completed", sql.NVarChar(20), TaskStatus.COMPLETED);
        const idParams = chunk.map((id, index) => {
            request.input(`UserID${index}`, sql.Int, id);
            return `@UserID${index}`;
        });

        const result = await request.query(`
            SELECT UserID, TaskName
            FROM dbo.Tasks
            WHERE IsDeleted = 0
              AND Status <> @Completed
              AND UserID IN (${idParams.join(", ")});
        `);
        out.push(...result.recordset);
    }

    return out;
};

/**
 * True if the viewer has at least one direct report (Team Tasks access)
 */
const hasDirectReports = async (db, viewerId) => {

    const result = await db.request()
        .input("ViewerID", sql.Int, viewerId)
        .query(`
            SELECT TOP 1 1 AS Found
            FROM dbo.Users u
            WHERE ${DIRECT_REPORT_CONDITION("u")};
        `);

    return result.recordset.length > 0;
};

/**
 * True if at least one active user with Task Tracker access (grade 303 and
 * above) has the viewer as Reporting Manager (ReportingManagerID only, not
 * HODID): the viewer may assign tasks to them.
 */
const hasAssignableReportees = async (db, managerId) => {

    const result = await db.request()
        .input("ManagerID", sql.Int, managerId)
        .query(`
            SELECT TOP 1 1 AS Found
            FROM dbo.Users u
            WHERE u.IsActive = 1
              AND u.UserID <> @ManagerID
              AND u.ReportingManagerID = @ManagerID
              AND ${goalAccessSql("u")};
        `);

    return result.recordset.length > 0;
};

/**
 * Active users with Task Tracker access (grade 303 and above), for the
 * Assign Task employee dropdown (the assigner themselves left out).
 * `reportingManagerId` set = only users whose Reporting Manager is that user.
 */
const getAssignableEmployees = async (db, excludeUserId, { reportingManagerId = null } = {}) => {

    const result = await db.request()
        .input("UserID", sql.Int, excludeUserId)
        .input("ReportingManagerID", sql.Int, reportingManagerId)
        .query(`
            SELECT
                u.UserID,
                u.EmployeeCode,
                ${fullName("u")} AS FullName,
                u.Designation,
                d.DepartmentName
            FROM dbo.Users u
            LEFT JOIN dbo.Departments d
                ON d.DepartmentID = u.DepartmentID
            WHERE u.IsActive = 1
              AND u.UserID <> @UserID
              AND (@ReportingManagerID IS NULL OR u.ReportingManagerID = @ReportingManagerID)
              AND ${goalAccessSql("u")}
            ORDER BY u.FirstName, u.LastName;
        `);

    return result.recordset;
};

/**
 * Active user with Task Tracker access (grade 303 and above) by id
 * ({ UserID, FullName }), or null. Used to check a task's assignee.
 * `reportingManagerId` set = null unless that user is their Reporting
 * Manager.
 */
const getActiveUser = async (db, userId, { reportingManagerId = null } = {}) => {

    const result = await db.request()
        .input("UserID", sql.Int, userId)
        .input("ReportingManagerID", sql.Int, reportingManagerId)
        .query(`
            SELECT u.UserID, ${fullName("u")} AS FullName
            FROM dbo.Users u
            WHERE u.UserID = @UserID
              AND u.IsActive = 1
              AND (@ReportingManagerID IS NULL OR u.ReportingManagerID = @ReportingManagerID)
              AND ${goalAccessSql("u")};
        `);

    return result.recordset[0] || null;
};

/**
 * Filter dropdown values:
 *   team - employees: the viewer's direct reports
 *   all  - employees: every active user, plus inactive users who still have
 *          tasks; departments: their departments; projects: active
 *          projects with their active members' UserIDs
 */
const getTaskFilterOptions = async (db, { scope, viewerId }) => {

    if (scope === "team") {
        const result = await db.request()
            .input("ViewerID", sql.Int, viewerId)
            .query(`
                SELECT u.UserID, ${fullName("u")} AS FullName, d.DepartmentName
                FROM dbo.Users u
                LEFT JOIN dbo.Departments d ON d.DepartmentID = u.DepartmentID
                WHERE ${DIRECT_REPORT_CONDITION("u")}
                ORDER BY u.FirstName, u.LastName;
            `);

        return { employees: result.recordset };
    }

    const result = await db.request().query(`
        SELECT u.UserID, ${fullName("u")} AS FullName, d.DepartmentName
        FROM dbo.Users u
        LEFT JOIN dbo.Departments d ON d.DepartmentID = u.DepartmentID
        WHERE u.IsActive = 1
           OR EXISTS (
            SELECT 1 FROM dbo.Tasks t
            WHERE t.UserID = u.UserID AND t.IsDeleted = 0
        )
        ORDER BY u.FirstName, u.LastName;
    `);

    const departments = [...new Set(result.recordset.map((row) => row.DepartmentName).filter(Boolean))].sort();

    // Project filter: active projects, each with its active members' UserIDs
    // (narrows the Employee dropdown to that project's members).
    const projectResult = await db.request().query(`
        SELECT p.ProjectID, p.ProjectName, pm.UserID
        FROM dbo.Projects p
        LEFT JOIN dbo.ProjectMembers pm
            ON pm.ProjectID = p.ProjectID
           AND pm.IsActive = 1
        WHERE p.IsActive = 1
        ORDER BY p.ProjectName, p.ProjectID;
    `);

    const projectMap = new Map();
    projectResult.recordset.forEach((row) => {
        if (!projectMap.has(row.ProjectID)) {
            projectMap.set(row.ProjectID, { ProjectID: row.ProjectID, ProjectName: row.ProjectName, MemberIDs: [] });
        }
        if (row.UserID != null) projectMap.get(row.ProjectID).MemberIDs.push(row.UserID);
    });

    return { employees: result.recordset, departments, projects: [...projectMap.values()] };
};

/**
 * Every active user with Task Tracker access (grade 303 and above) with
 * their task counts (deleted tasks left out), for the All Tasks Employees view. Users with no tasks are included.
 *   OpenCount     - not Done
 *   OverdueCount  - not Done and DueDate before today
 *   DoneRecentCount - Done in the last TASK_DONE_RECENT_DAYS days
 *   AssignedOpenCount - open tasks assigned by the Business Head
 */
const getEmployeeTaskSummary = async (db) => {

    const result = await db.request().query(`
        SELECT
            u.UserID,
            u.EmployeeCode,
            ${fullName("u")} AS FullName,
            u.Designation,
            d.DepartmentName,
            ISNULL(c.OpenCount, 0) AS OpenCount,
            ISNULL(c.OverdueCount, 0) AS OverdueCount,
            ISNULL(c.DoneRecentCount, 0) AS DoneRecentCount,
            ISNULL(c.AssignedOpenCount, 0) AS AssignedOpenCount
        FROM dbo.Users u
        LEFT JOIN dbo.Departments d
            ON d.DepartmentID = u.DepartmentID
        OUTER APPLY (
            SELECT
                SUM(CASE WHEN t.Status <> N'${TaskStatus.COMPLETED}' THEN 1 ELSE 0 END) AS OpenCount,
                SUM(CASE WHEN ${IS_OVERDUE} = 1 THEN 1 ELSE 0 END) AS OverdueCount,
                SUM(CASE
                    WHEN t.Status = N'${TaskStatus.COMPLETED}'
                     AND t.CompletedDate >= CAST(DATEADD(DAY, -${TASK_DONE_RECENT_DAYS}, ${TODAY}) AS DATETIME2)
                    THEN 1 ELSE 0
                END) AS DoneRecentCount,
                SUM(CASE WHEN t.Status <> N'${TaskStatus.COMPLETED}' AND t.AssignedBy IS NOT NULL THEN 1 ELSE 0 END) AS AssignedOpenCount
            FROM dbo.Tasks t
            WHERE t.UserID = u.UserID
              AND t.IsDeleted = 0
        ) c
        WHERE u.IsActive = 1
          AND ${goalAccessSql("u")}
        ORDER BY u.FirstName, u.LastName;
    `);

    return result.recordset;
};

/**
 * Task plus the employee's name, email and active flag, for task emails
 */
const getTaskMailData = async (db, taskId) => {

    const result = await db.request()
        .input("TaskID", sql.Int, taskId)
        .query(`
            SELECT
                t.TaskID,
                t.TaskName,
                t.Priority,
                t.DueDate,
                t.Status,
                t.AssignedBy,
                t.CFORemarks,
                t.ManagerRemarks,
                t.UserID AS EmployeeID,
                ${fullName("owner")} AS EmployeeName,
                owner.Email AS EmployeeEmail,
                owner.IsActive AS EmployeeIsActive,
                p.ProjectName,
                ${fullName("rp")} AS ResponsiblePersonName,
                ${fullName("assigner")} AS AssignedByName,
                assigner.Role AS AssignedByRole,
                ${fullName("cfo")} AS CFORemarksByName,
                cfo.Role AS CFORemarksByRole,
                ${fullName("mgr")} AS ManagerRemarksByName,
                mgr.Role AS ManagerRemarksByRole
            FROM dbo.Tasks t
            INNER JOIN dbo.Users owner
                ON owner.UserID = t.UserID
            LEFT JOIN dbo.Users assigner
                ON assigner.UserID = t.AssignedBy
            LEFT JOIN dbo.Users cfo
                ON cfo.UserID = t.CFORemarksBy
            LEFT JOIN dbo.Users mgr
                ON mgr.UserID = t.ManagerRemarksBy
            LEFT JOIN dbo.Projects p
                ON p.ProjectID = t.ProjectID
            LEFT JOIN dbo.Users rp
                ON rp.UserID = t.ResponsiblePersonID
            WHERE t.TaskID = @TaskID
              AND t.IsDeleted = 0;
        `);

    return result.recordset[0] || null;
};

/**
 * ------------------------------------------------------------
 * Project tasks
 * ------------------------------------------------------------
 */

/**
 * Every task of a project (deleted ones left out), with no Done cut-off so
 * group progress counts every copy. `ownerId` set = only that user's tasks.
 * AssigneeIsMember = the owner is still an active member of the project
 * (0 once removed; their tasks stay listed).
 */
const listProjectTasks = async (db, projectId, { ownerId = null } = {}) => {

    const result = await db.request()
        .input("ProjectID", sql.Int, projectId)
        .input("OwnerID", sql.Int, ownerId)
        .query(`
            SELECT
                ${TASK_SELECT},
                CAST(CASE WHEN pm.ProjectMemberID IS NULL THEN 0 ELSE 1 END AS BIT) AS AssigneeIsMember
            ${TASK_FROM}
            LEFT JOIN dbo.ProjectMembers pm
                ON pm.ProjectID = t.ProjectID
               AND pm.UserID = t.UserID
               AND pm.IsActive = 1
            WHERE t.ProjectID = @ProjectID
              AND t.IsDeleted = 0
              AND (@OwnerID IS NULL OR t.UserID = @OwnerID)
            ORDER BY
                CASE WHEN t.Status = N'${TaskStatus.COMPLETED}' THEN 1 ELSE 0 END,
                t.DueDate,
                t.TaskID;
        `);

    return result.recordset;
};

/**
 * The copies (not deleted) of an "All members" assignment, locked for update
 * when `lock` is true. Empty array if none.
 */
const getGroupTasks = async (db, assignmentGroupId, lock = false) => {

    const result = await db.request()
        .input("AssignmentGroupID", sql.UniqueIdentifier, assignmentGroupId)
        .query(`
            SELECT ${TASK_SELECT}
            FROM dbo.Tasks t ${lock ? "WITH (UPDLOCK, ROWLOCK)" : ""}
            ${TASK_JOINS}
            WHERE t.AssignmentGroupID = @AssignmentGroupID
              AND t.IsDeleted = 0
            ORDER BY t.TaskID;
        `);

    return result.recordset;
};

/**
 * Assign Task page: tasks the Business Head assigned between
 * @From (inclusive) and @To (exclusive), whatever their status, in the
 * order they were assigned.
 */
const listAssignedByMonth = async (db, { assignerId, from, to }) => {

    const result = await db.request()
        .input("AssignerID", sql.Int, assignerId)
        .input("From", sql.Date, from)
        .input("To", sql.Date, to)
        .query(`
            SELECT
                ${TASK_SELECT}
            ${TASK_FROM}
            WHERE t.IsDeleted = 0
              AND t.AssignedBy = @AssignerID
              AND COALESCE(t.AssignedDate, t.CreatedDate) >= CAST(@From AS DATETIME2)
              AND COALESCE(t.AssignedDate, t.CreatedDate) <  CAST(@To AS DATETIME2)
            ORDER BY COALESCE(t.AssignedDate, t.CreatedDate), t.TaskID;
        `);

    return result.recordset;
};

/**
 * Dashboard (every user, own tasks only): every task of the user added or
 * assigned in the selected month(s) [from, to) (like the My Tasks month
 * sheet; the current month by default), self-added
 * or assigned (by the CFO, a Reporting Manager or a project Manager), project tasks included,
 * whatever their status. Each gets one DashboardStatus so the groups never
 * overlap: Completed, else Overdue (IS_OVERDUE, any open status past its
 * due date), else Not Started, else In Progress (Started / In Progress).
 * No 30-day limit on Completed tasks.
 */
const listDashboardTasks = async (db, userId, { from, to }) => {

    const result = await db.request()
        .input("UserID", sql.Int, userId)
        .input("MonthFrom", sql.Date, from)
        .input("MonthTo", sql.Date, to)
        .query(`
            SELECT
                t.TaskID,
                t.TaskName,
                t.Priority,
                t.DueDate,
                t.Status,
                t.CFORemarks,
                t.ManagerRemarks,
                t.UserRemarks,
                t.CompletedDate,
                p.ProjectName,
                ${IS_OVERDUE} AS IsOverdue,
                CASE
                    WHEN t.Status = N'${TaskStatus.COMPLETED}' THEN N'Completed'
                    WHEN ${IS_OVERDUE} = 1 THEN N'Overdue'
                    WHEN t.Status = N'${TaskStatus.NOT_STARTED}' THEN N'Not Started'
                    ELSE N'In Progress'
                END AS DashboardStatus
            FROM dbo.Tasks t
            LEFT JOIN dbo.Projects p
                ON p.ProjectID = t.ProjectID
            WHERE t.UserID = @UserID
              AND t.IsDeleted = 0
              -- Selected month(s) only: added or assigned in [from, to) (same
              -- date as the My Tasks month sheet).
              AND COALESCE(t.AssignedDate, t.CreatedDate) >= CAST(@MonthFrom AS DATETIME2)
              AND COALESCE(t.AssignedDate, t.CreatedDate) <  CAST(@MonthTo AS DATETIME2)
            ORDER BY
                CASE WHEN t.Status = N'${TaskStatus.COMPLETED}' THEN 1 ELSE 0 END,
                CASE WHEN t.Status = N'${TaskStatus.COMPLETED}' THEN NULL ELSE t.DueDate END,
                t.CompletedDate DESC,
                t.TaskID DESC;
        `);

    return result.recordset;
};

/**
 * CFO Reports & Analytics: every task (personal and project), any owner,
 * any year; utils/moduleReport filters and counts them. FiscalYear is the
 * fiscal year the task was assigned (or added, for self-added tasks),
 * ReportMonth its calendar month (1-12).
 * ReportStatus groups (never overlapping): Completed, else Overdue
 * (IS_OVERDUE), else Not Started, else In Progress (Started / In Progress).
 * Source: Project (ProjectID set), Self-added (AssignedBy NULL), Assigned.
 */
const listReportTasks = async (db) => {

    const addedOn = "COALESCE(t.AssignedDate, t.CreatedDate)";

    const result = await db.request().query(`
        SELECT
            t.TaskID,
            t.TaskName,
            t.Priority,
            t.DueDate,
            t.Status,
            t.CompletedDate,
            t.CFORemarks,
            t.ManagerRemarks,
            t.UserRemarks,
            ${IS_OVERDUE} AS IsOverdue,
            t.UserID,
            ${fullName("owner")} AS EmployeeName,
            owner.DepartmentID,
            ownerDept.DepartmentName,
            p.ProjectName,
            ${fullName("assigner")} AS AssignedByName,
            ${addedOn} AS AddedDate,
            ${sqlFiscalYear(addedOn)} AS FiscalYear,
            MONTH(${addedOn}) AS ReportMonth,
            CASE
                WHEN t.ProjectID IS NOT NULL THEN N'Project'
                WHEN t.AssignedBy IS NULL THEN N'Self-added'
                ELSE N'Assigned'
            END AS Source,
            CASE
                WHEN t.Status = N'${TaskStatus.COMPLETED}' THEN N'Completed'
                WHEN ${IS_OVERDUE} = 1 THEN N'Overdue'
                WHEN t.Status = N'${TaskStatus.NOT_STARTED}' THEN N'Not Started'
                ELSE N'In Progress'
            END AS ReportStatus
        FROM dbo.Tasks t
        INNER JOIN dbo.Users owner
            ON owner.UserID = t.UserID
        LEFT JOIN dbo.Departments ownerDept
            ON ownerDept.DepartmentID = owner.DepartmentID
        LEFT JOIN dbo.Users assigner
            ON assigner.UserID = t.AssignedBy
        LEFT JOIN dbo.Projects p
            ON p.ProjectID = t.ProjectID
        WHERE t.IsDeleted = 0
        ORDER BY ${addedOn} DESC, t.TaskID DESC;
    `);

    return result.recordset;
};

module.exports = {
    listDashboardTasks,
    listReportTasks,
    getTask,
    listAssignedByMonth,
    insertTask,
    updateTask,
    insertActivity,
    listTasks,
    countUnseenTasks,
    markTasksSeen,
    listOpenTaskNames,
    hasDirectReports,
    hasAssignableReportees,
    getAssignableEmployees,
    getActiveUser,
    getTaskFilterOptions,
    getEmployeeTaskSummary,
    getTaskMailData,
    listProjectTasks,
    getGroupTasks,
};
