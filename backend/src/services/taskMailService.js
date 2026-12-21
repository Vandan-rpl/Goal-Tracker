const { poolPromise } = require("../config/db");
const taskModel = require("../models/taskModel");
const { sendEmail } = require("./notifyService");
const logger = require("../utils/logger");
const { formatDate } = require("../utils/ideaFormat");
const { TaskMailEvent } = require("../constants/taskConstants");

/**
 * ============================================================
 * Task Mail Service
 * Task Tracker emails to the employee: a task assigned by the Business
 * Head or their Reporting Manager, a new or changed Manager / CFO Remark,
 * and due date reminders (jobs/taskDueReminderJob).
 *
 * sendTaskMail is called only after the change has committed and never
 * throws. Unlike idea emails it is awaited and reports { sent, reason }, so
 * the Business Head can be warned when the email did not go out; the DB
 * change stands either way.
 *
 * Config (backend .env):
 *   FRONTEND_URL           base URL for the My Tasks link
 *   TASK_MAIL_REDIRECT_TO  test mode: every task email goes to this address
 *                          instead of the real recipient, who is named in
 *                          the subject and body. Empty = real recipients.
 * ============================================================
 */

const redirectAddress = () => String(process.env.TASK_MAIL_REDIRECT_TO || "").trim();

/**
 * Called once at startup (server.js).
 */
const logTaskMailMode = () => {
    const redirectTo = redirectAddress();

    if (redirectTo) {
        logger.warn(`[TASK MAIL] Redirect is ON: every task assigned and CFO remark email goes to ${redirectTo} (TASK_MAIL_REDIRECT_TO).`);
    } else {
        logger.info("[TASK MAIL] Redirect is OFF: task assigned and CFO remark emails go to the real recipients.");
    }
};

// 1 -> "1 day", 3 -> "3 days".
const dayText = (days) => `${days} day${Number(days) === 1 ? "" : "s"}`;

// " - Project: X" on project task subjects, "" on personal tasks.
const projectSuffix = (task) => (task.ProjectName ? ` - Project: ${task.ProjectName}` : "");

// Who acted: "CFO" (Business Head), or anyone else by name - a Reporting
// Manager or a project creator, whatever their Users.Role.
const isCfoRole = (role) => String(role || "").toUpperCase() === "BUSINESSHEAD";

const actorLabel = (role, name) =>
    isCfoRole(role) ? "CFO" : name || "your Manager";

// The same at the start of a sentence: "The CFO" / "Name".
const actorSentence = (role, name) =>
    isCfoRole(role) ? "The CFO" : actorLabel(role, name);

/**
 * Event -> subject, opening line and detail rows ([label, value]; empty
 * values are left out). Project tasks also name the project, and the
 * assigner / remarker may be a Manager.
 */
const TASK_MAIL_EVENTS = Object.freeze({
    [TaskMailEvent.ASSIGNED]: {
        subject: (task) => `New task assigned to you by ${actorLabel(task.AssignedByRole, task.AssignedByName)}${projectSuffix(task)}`,
        message: (task) => (task.ProjectName
            ? `${actorSentence(task.AssignedByRole, task.AssignedByName)} has assigned a new task to you in the project "${task.ProjectName}".`
            : `${actorSentence(task.AssignedByRole, task.AssignedByName)} has assigned a new task to you.`),
        details: (task) => [
            ["Project", task.ProjectName],
            ["Task Name", task.TaskName],
            ["Priority", task.Priority],
            ["Due Date", formatDate(task.DueDate)],
            // Individual (non-project) task mails leave out the Responsible Person
            ["Responsible Person", task.ProjectName ? task.ResponsiblePersonName : null],
            // Remarks are left out of the assigned mail; the remark mail still carries them.
        ],
    },
    // CFO's My Tasks with Team Members: each member gets their own copy of
    // the CFO's task. No Responsible Person row (the task is shared by
    // several members) and the other members are not named.
    [TaskMailEvent.TEAM_ASSIGNED]: {
        subject: (task) => `New team task assigned to you by ${actorLabel(task.AssignedByRole, task.AssignedByName)}${projectSuffix(task)}`,
        // "the CFO" mid-sentence (actorSentence starts with a capital "The").
        message: (task) => {
            const by = isCfoRole(task.AssignedByRole) ? "the CFO" : actorLabel(task.AssignedByRole, task.AssignedByName);
            return task.ProjectName
                ? `You have been added as a team member to a new task by ${by} in the project "${task.ProjectName}".`
                : `You have been added as a team member to a new task by ${by}.`;
        },
        details: (task) => [
            ["Project", task.ProjectName],
            ["Task Name", task.TaskName],
            ["Priority", task.Priority],
            ["Due Date", formatDate(task.DueDate)],
        ],
    },
    [TaskMailEvent.CFO_REMARK]: {
        subject: (task) => `${actorLabel(task.CFORemarksByRole, task.CFORemarksByName)} added a remark on your task${projectSuffix(task)}`,
        message: (task) => `${actorSentence(task.CFORemarksByRole, task.CFORemarksByName)} has added a remark on your task.`,
        details: (task) => [
            ["Project", task.ProjectName],
            ["Task Name", task.TaskName],
            ["Remark", task.CFORemarks],
        ],
    },
    [TaskMailEvent.MANAGER_REMARK]: {
        subject: (task) => `${actorLabel(task.ManagerRemarksByRole, task.ManagerRemarksByName)} added a remark on your task${projectSuffix(task)}`,
        message: (task) => `${actorSentence(task.ManagerRemarksByRole, task.ManagerRemarksByName)} has added a remark on your task.`,
        details: (task) => [
            ["Project", task.ProjectName],
            ["Task Name", task.TaskName],
            ["Remark", task.ManagerRemarks],
        ],
    },
    // jobs/taskDueReminderJob: context = { daysLeft }.
    [TaskMailEvent.DUE_REMINDER]: {
        subject: (task, context) => `Reminder: your task is due in ${dayText(context.daysLeft)}${projectSuffix(task)}`,
        message: (task, context) =>
            `This is a reminder that your task is due in ${dayText(context.daysLeft)}. ` +
            "Please complete it and update its Status in My Tasks on or before the due date.",
        details: (task) => [
            ["Project", task.ProjectName],
            ["Task Name", task.TaskName],
            ["Priority", task.Priority],
            ["Due Date", formatDate(task.DueDate)],
            ["Status", task.Status],
            ["Assigned By", task.AssignedBy ? actorLabel(task.AssignedByRole, task.AssignedByName) : null],
        ],
    },
});

const escapeHtml = (value) =>
    String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");

const toBool = (value) => value === true || value === 1 || value === "1";

const myTasksLink = () => {
    const baseUrl = (process.env.FRONTEND_URL || "http://localhost:5173").replace(/\/+$/, "");
    return `${baseUrl}/tasks/my-tasks`;
};

const buildHtml = (definition, task, testRecipient, context = {}) => {
    const rows = definition.details(task, context)
        .filter(([, value]) => value !== undefined && value !== null && String(value).trim() !== "");

    const rowHtml = rows
        .map(([label, value]) => `
                    <tr>
                        <td style="padding: 6px 12px 6px 0; color: #555; vertical-align: top; white-space: nowrap;">${escapeHtml(label)}</td>
                        <td style="padding: 6px 0; white-space: pre-wrap;"><strong>${escapeHtml(value)}</strong></td>
                    </tr>`)
        .join("");

    const testBanner = testRecipient
        ? `<p style="padding: 10px 12px; background-color: #fde8e8; border: 1px dashed #d33;">TEST MODE: this email would have been sent to ${escapeHtml(testRecipient.name)} &lt;${escapeHtml(testRecipient.email)}&gt;.</p>`
        : "";

    return `
            <div style="font-family: Arial, sans-serif; font-size: 14px; color: #222;">
                ${testBanner}
                <h3>Dear ${escapeHtml(task.EmployeeName || "there")},</h3>
                <p>${escapeHtml(definition.message(task, context))}</p>
                <table style="border-collapse: collapse; margin: 12px 0;">${rowHtml}
                </table>
                <a href="${escapeHtml(myTasksLink())}" style="background-color: #4CAF50; color: white; padding: 10px 20px; text-decoration: none; border-radius: 5px; display: inline-block;">Open My Tasks</a>
                <p style="margin-top: 20px;">Regards,<br/>Automation Team</p>
            </div>
        `;
};

/**
 * Send the email for `event` about a task to its employee. Call it only
 * after the change has committed. Never throws.
 *
 * @param {string} event    TaskMailEvent value
 * @param {number} taskId
 * @param {object} [context] extra values for the event (DUE_REMINDER: { daysLeft })
 * @returns {Promise<{ sent: boolean, reason?: string }>}
 */
const sendTaskMail = async (event, taskId, context = {}) => {
    const definition = TASK_MAIL_EVENTS[event];
    let logTag = `task=${taskId} event=${event}`;

    try {
        if (!definition) {
            logger.error(`[TASK MAIL FAILED] ${logTag}: unknown event.`);
            return { sent: false, reason: "unknown email event" };
        }

        const pool = await poolPromise;
        const task = await taskModel.getTaskMailData(pool, taskId);

        if (!task) {
            logger.error(`[TASK MAIL FAILED] ${logTag}: task not found.`);
            return { sent: false, reason: "task not found" };
        }

        const recipient = {
            name: task.EmployeeName,
            email: String(task.EmployeeEmail || "").trim(),
        };

        logTag = `${logTag} userId=${task.EmployeeID} email=${recipient.email || "none"}`;

        if (!toBool(task.EmployeeIsActive)) {
            logger.warn(`[TASK MAIL SKIPPED] ${logTag}: recipient is inactive.`);
            return { sent: false, reason: "the employee is inactive" };
        }

        if (!recipient.email) {
            logger.warn(`[TASK MAIL SKIPPED] ${logTag}: recipient has no email.`);
            return { sent: false, reason: "the employee has no email address" };
        }

        const redirectTo = redirectAddress();
        const subject = definition.subject(task, context);

        await sendEmail({
            to: redirectTo || recipient.email,
            subject: redirectTo ? `[TEST] ${subject} (for ${recipient.email})` : subject,
            html: buildHtml(definition, task, redirectTo ? recipient : null, context),
        });

        logger.info(`[TASK MAIL SENT] ${logTag}${redirectTo ? ` redirectedTo=${redirectTo}` : ""}`);
        return { sent: true };
    } catch (error) {
        logger.error(`[TASK MAIL FAILED] ${logTag}: ${error && error.message ? error.message : error}`);
        return { sent: false, reason: "the mail server returned an error" };
    }
};

module.exports = {
    TASK_MAIL_EVENTS,
    buildHtml,
    logTaskMailMode,
    sendTaskMail,
};
