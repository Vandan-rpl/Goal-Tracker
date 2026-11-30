import React from "react";
import TaskListView from "../../components/TaskListView/TaskListView";
import { getTeamTaskFilterOptions, getTeamTasks } from "../../services/taskService";

// Direct reports' tasks: read-only, except tasks the viewer assigned
// (Reporting Manager): delete and Manager's Remarks on those (no edit),
// from each row's Can* flags.
const TeamTasks = () => (
  <TaskListView
    title="Team Tasks"
    badge="TEAM TASKS"
    barSubtitle="My team"
    description={'Tasks of the employees who report to you. On tasks you assigned you can add a Manager\'s Remark with Submit ("Assigned by Reporting Manager" by default) or delete them; assigned tasks cannot be edited. The rest are view only.'}
    loadTasks={getTeamTasks}
    loadFilterOptions={getTeamTaskFilterOptions}
    filterKeys={["employee", "status", "dueRange"]}
    showEmployee
    cfoEditable
    emptyTitle="Your team has no tasks yet."
  />
);

export default TeamTasks;
