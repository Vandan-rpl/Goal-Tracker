import api from './api';

// Task Tracker API (backend: /api/v1/tasks). Like ideaService these let
// errors propagate, so pages can show the backend's message; use
// getTaskApiError() to read it.

// { isBusinessHead, canViewAll, hasDirectReports, hasProjects, unseenCount }
export const getTaskAccess = async () => {
    const response = await api.get('/tasks/access');
    return response.data.data;
};

export const getTaskUnseenCount = async () => {
    const response = await api.get('/tasks/unseen-count');
    return response.data.data.count;
};

// The logged-in user's dashboard for one month ("YYYY-MM"; omitted = the
// current month): { summary, statusBreakdown, priorityBreakdown,
// completionSnapshot, tasks }, all counted by the backend.
export const getTaskDashboard = async (month) => {
    const response = await api.get('/tasks/dashboard', { params: month ? { month } : {} });
    return response.data.data;
};

// CFO Reports & Analytics. params: scope (team | organisation), fiscalYear,
// departmentId, employeeId (team only); blank ones are ignored.
export const getTaskReport = async (params) => {
    const response = await api.get('/tasks/reports', { params });
    return response.data.data;
};

// List params (blank ones are ignored by the backend): status, priority,
// dueFrom, dueTo (YYYY-MM-DD), source (self | assigned), employeeId (team,
// all), department (all). With no status, Done tasks older than 30 days are
// left out.
export const getMyTasks = async (params) => {
    const response = await api.get('/tasks/my', { params });
    return response.data.data;
};

// Returns { updated, unseenCount }.
export const markTasksSeen = async (taskIds) => {
    const response = await api.post('/tasks/my/mark-seen', { taskIds });
    return response.data.data;
};

export const getTeamTasks = async (params) => {
    const response = await api.get('/tasks/team', { params });
    return response.data.data;
};

// { employees }
export const getTeamTaskFilterOptions = async () => {
    const response = await api.get('/tasks/team/filter-options');
    return response.data.data;
};

export const getAllTasks = async (params) => {
    const response = await api.get('/tasks/all', { params });
    return response.data.data;
};

// { employees, departments }
export const getAllTaskFilterOptions = async () => {
    const response = await api.get('/tasks/all/filter-options');
    return response.data.data;
};

// All Tasks Employees view: every active user, with or without tasks
// (UserID, EmployeeCode, FullName, Designation, DepartmentName, OpenCount,
// OverdueCount, DoneRecentCount, AssignedOpenCount).
export const getEmployeeTaskSummary = async () => {
    const response = await api.get('/tasks/all/employees');
    return response.data.data;
};

// Active users for Assign Task (UserID, EmployeeCode, FullName, Designation,
// DepartmentName).
export const getAssignableEmployees = async () => {
    const response = await api.get('/tasks/employees');
    return response.data.data;
};

// My Tasks: active projects the logged-in user is a member of
export const getMyProjects = async () => {
    const response = await api.get('/tasks/my-projects');
    return response.data.data;
};

// CFO's My Tasks, Team Members column: active members of one of the CFO's
// projects (the CFO left out)
export const getProjectTeamMembers = async (projectId) => {
    const response = await api.get(`/tasks/my-projects/${projectId}/team-members`);
    return response.data.data;
};

// Business Head, Assign Task: active projects the employee is a member of
export const getEmployeeProjects = async (userId) => {
    const response = await api.get(`/tasks/employees/${userId}/projects`);
    return response.data.data;
};

// { taskName, priority, dueDate, status, userRemarks }
export const createTask = async (task) => {
    const response = await api.post('/tasks', task);
    return response.data.data;
};

// Only send the fields that changed; the backend refuses (403) any field
// the user may not change.
export const updateTask = async (taskId, changes) => {
    const response = await api.put(`/tasks/${taskId}`, changes);
    return response.data.data;
};

export const deleteTask = async (taskId) => {
    const response = await api.delete(`/tasks/${taskId}`);
    return response.data.data;
};

// Business Head. Both return { task, mailSent, mailWarning }; mailWarning
// is set when the change was saved but the email could not be sent.
export const assignTask = async ({ employeeId, taskName, priority, dueDate, cfoRemarks }) => {
    const response = await api.post('/tasks/assign', { employeeId, taskName, priority, dueDate, cfoRemarks });
    return response.data.data;
};

// Business Head, Assign Task page. tasks = [{ employeeId, projectId, taskName, priority, status,
// dueDate }]; all saved or none. Returns { assignedCount, mailSent, mailWarning }.
export const assignTasks = async (tasks) => {
    const response = await api.post('/tasks/assign/bulk', { tasks });
    return response.data.data;
};

// My Tasks' single Submit. tasks = [{ projectId, taskName, priority,
// dueDate, status, userRemarks }]; all saved or none.
// Returns { createdCount, taskIds }.
export const createTasks = async (tasks) => {
    const response = await api.post('/tasks/bulk', { tasks });
    return response.data.data;
};

// Excel upload (mode "my" = My Tasks, "assign" = Assign Task).
// Template: built for the logged-in user; saved as a download.
export const downloadTaskTemplate = async (mode) => {
    const response = await api.get('/tasks/sheet/template', { params: { mode }, responseType: 'blob' });
    const url = window.URL.createObjectURL(
        new Blob([response.data], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
    );
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', mode === 'assign' ? 'Assign_Task_Upload_Template.xlsx' : 'My_Tasks_Upload_Template.xlsx');
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.URL.revokeObjectURL(url);
};

// Reads the file; saves nothing. Returns { rows: [{ rowNumber, employeeId,
// project, taskName, priority, status, dueDate, issues }], skipped:
// [{ rowNumber, reason }] }.
export const importTaskSheet = async (mode, file) => {
    const formData = new FormData();
    formData.append('file', file);
    const response = await api.post('/tasks/sheet/import', formData, {
        params: { mode },
        headers: { 'Content-Type': 'multipart/form-data' },
    });
    return response.data.data;
};

// Business Head, Assign Task page: tasks they assigned from fromMonth to toMonth ("YYYY-MM", inclusive)
// (any status, project tasks included), oldest first.
export const getAssignedByMonth = async (fromMonth, toMonth = fromMonth) => {
    const response = await api.get('/tasks/assign/month', { params: { fromMonth, toMonth } });
    return response.data.data;
};

export const submitCFORemarks = async (taskId, cfoRemarks) => {
    const response = await api.post(`/tasks/${taskId}/cfo-remarks`, { cfoRemarks });
    return response.data.data;
};

// Manager's Remarks: whoever assigned the task (a Reporting Manager), or a
// project's creator. Returns { task, mailSent, mailWarning }.
export const submitManagerRemarks = async (taskId, managerRemarks) => {
    const response = await api.post(`/tasks/${taskId}/manager-remarks`, { managerRemarks });
    return response.data.data;
};

// Projects. Business Head / Admin get every project, members their own:
// { canManage, projects: [{ ProjectID, ProjectName, Description,
// MemberCount, TaskCount, OpenCount, OverdueCount, ... }] }.
export const getProjects = async () => {
    const response = await api.get('/tasks/projects');
    return response.data.data;
};

// Active users the Business Head can add as members.
export const getProjectMemberOptions = async () => {
    const response = await api.get('/tasks/projects/member-options');
    return response.data.data;
};

// The project calls below return the project page data:
// { project, members, tasks, canManage, canAddOwnTasks } (addMembers also
// { added, reactivated, already }).
export const createProject = async ({ projectName, description, memberIds }) => {
    const response = await api.post('/tasks/projects', { projectName, description, memberIds });
    return response.data.data;
};

export const getProject = async (projectId) => {
    const response = await api.get(`/tasks/projects/${projectId}`);
    return response.data.data;
};

export const updateProject = async (projectId, { projectName, description }) => {
    const response = await api.put(`/tasks/projects/${projectId}`, { projectName, description });
    return response.data.data;
};

export const addProjectMembers = async (projectId, userIds) => {
    const response = await api.post(`/tasks/projects/${projectId}/members`, { userIds });
    return response.data.data;
};

export const removeProjectMember = async (projectId, userId) => {
    const response = await api.delete(`/tasks/projects/${projectId}/members/${userId}`);
    return response.data.data;
};

// Member: own task in the project, same fields as createTask.
export const createProjectTask = async (projectId, task) => {
    const response = await api.post(`/tasks/projects/${projectId}/tasks`, task);
    return response.data.data;
};

// Business Head. assignTo = a member's UserID. Returns
// { assignedCount, mailSent, mailWarning }.
export const assignProjectTask = async (projectId, { assignTo, taskName, priority, dueDate, cfoRemarks }) => {
    const response = await api.post(`/tasks/projects/${projectId}/assign`, {
        assignTo, taskName, priority, dueDate, cfoRemarks,
    });
    return response.data.data;
};

// Business Head: an "All members" task, every copy at once. Send only the
// changed fields (taskName, priority, dueDate).
export const updateProjectGroup = async (projectId, groupId, changes) => {
    const response = await api.put(`/tasks/projects/${projectId}/groups/${groupId}`, changes);
    return response.data.data;
};

export const deleteProjectGroup = async (projectId, groupId) => {
    const response = await api.delete(`/tasks/projects/${projectId}/groups/${groupId}`);
    return response.data.data;
};

// { status, message, details } from a failed request. `details` holds the
// backend's per-field validation messages, if any.
// Admin settings: who besides the CFO can create projects.
// { creators, candidates }; add / remove return the same shape, refreshed.
export const getProjectCreatorSettings = async () => {
    const response = await api.get('/tasks/projects/creators');
    return response.data.data;
};

export const addProjectCreator = async (userId) => {
    const response = await api.post('/tasks/projects/creators', { userId });
    return response.data.data;
};

export const removeProjectCreator = async (userId) => {
    const response = await api.delete(`/tasks/projects/creators/${userId}`);
    return response.data.data;
};

// My Notes (CFO only): rows { ItemID, ItemName, CreatedDate, ModifiedDate },
// oldest first. archived = true: the Archive, most recently archived first
// (ModifiedDate = when it was archived).
export const getTaskNotes = async (archived = false) => {
    const response = await api.get('/tasks/notes', { params: archived ? { archived: 1 } : {} });
    return response.data.data;
};

export const archiveTaskNote = async (itemId) => {
    const response = await api.post(`/tasks/notes/${itemId}/archive`);
    return response.data.data;
};

export const restoreTaskNote = async (itemId) => {
    const response = await api.post(`/tasks/notes/${itemId}/restore`);
    return response.data.data;
};

// Clear all: archives every task in the list. Returns { archivedCount }.
export const archiveAllTaskNotes = async () => {
    const response = await api.post('/tasks/notes/archive-all');
    return response.data.data;
};

export const createTaskNote = async (itemName) => {
    const response = await api.post('/tasks/notes', { itemName });
    return response.data.data;
};

export const updateTaskNote = async (itemId, itemName) => {
    const response = await api.put(`/tasks/notes/${itemId}`, { itemName });
    return response.data.data;
};

export const deleteTaskNote = async (itemId) => {
    const response = await api.delete(`/tasks/notes/${itemId}`);
    return response.data.data;
};

export const getTaskApiError =(error, fallback = 'Something went wrong. Please try again.') => {
    const body = error?.response?.data;
    const details = Array.isArray(body?.errors) ? body.errors.filter(Boolean) : [];

    return {
        status: error?.response?.status,
        message: body?.message || (error?.response ? fallback : 'Unable to reach the server. Please check your connection.'),
        details,
    };
};
