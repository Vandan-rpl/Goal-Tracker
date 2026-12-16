import React from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider } from './context/AuthContext'; 
import Login from './pages/Auth/Login';
import ForgotPassword from './pages/Auth/ForgotPassword';
import ResetPassword from './pages/Auth/ResetPassword';
import ForceResetPassword from './pages/Auth/ForceResetPassword';
import ProtectedRoute from './components/ProtectedRoute'; 
import DashboardLayout from "./layouts/DashboardLayout";
import DashboardRoute from './components/DashboardRoute';
import ListGoal from './pages/Goals/ListGoal';
import JointGoals from './pages/Goals/JointGoals';
import AddGoal from './pages/Goals/AddGoal';
import RejectedGoals from './pages/Goals/RejectedGoals';
import EditGoal from './pages/Goals/EditGoal';
import ViewGoal from './pages/Goals/ViewGoal';
import FinalEvaluation from './pages/Goals/FinalEvaluation';
import AddEmployees from './pages/Admin/AddEmployees';
import Setting from './pages/Settings/Settings';
import Profile from './pages/Profile/Profile';
import ChangePassword from './pages/Auth/ChangePassword';
import EmployeeExcelUpload from './pages/Admin/EmployeeExcelUpload';
import ImportEmployees from './pages/Admin/ImportEmployees';
import ListEmployees from './pages/Admin/ListEmployees';
import Reports from './pages/Admin/Reports';
import ReviewEmployeeGoal from './pages/manager/ReviewEmployeeGoal';
import TeamManagement from './pages/manager/TeamManagement'; 
import Notifications from './pages/Notifications/Notifications';
import IdeasRoute from './components/IdeasRoute';
import ShareIdea from './pages/Ideas/ShareIdea';
import MyIdeas from './pages/Ideas/MyIdeas';
import IdeaDashboard from './pages/Ideas/IdeaDashboard';
import IdeaDetails from './pages/Ideas/IdeaDetails';
import AssignedIdeas from './pages/Ideas/AssignedIdeas';
import TeamIdeas from './pages/Ideas/TeamIdeas';
import AllIdeas from './pages/Ideas/AllIdeas';
import IdeaReports from './pages/Ideas/IdeaReports';
import TaskReports from './pages/Tasks/TaskReports';
import { IDEAS_DASHBOARD_PATH, IDEAS_HOME_PATH } from './utils/ideasMenu';
import TasksRoute from './components/TasksRoute';
import GoalsRoute from './components/GoalsRoute';
import TaskTrackerRoute from './components/TaskTrackerRoute';
import MyTasks from './pages/Tasks/MyTasks';
import TaskDashboard from './pages/Tasks/TaskDashboard';
import TeamTasks from './pages/Tasks/TeamTasks';
import AllTasks from './pages/Tasks/AllTasks';
import AssignTask from './pages/Tasks/AssignTask';
import TaskNotes from './pages/Tasks/TaskNotes';
import { TASKS_DASHBOARD_PATH, TASKS_HOME_PATH } from './utils/tasksMenu';
import {ToastContainer} from 'react-toastify';


// Role sets for guarded routes; these match what Sidebar.jsx shows each role.
const ADMIN_ROLES = ['Admin'];
const MANAGEMENT_ROLES = ['Admin', 'HOD', 'Manager', 'BusinessHead'];
const BUSINESS_HEAD_ROLES = ['BusinessHead'];

function App() {
  return ( 
    <AuthProvider>
    <ToastContainer />
      <Router>
        <Routes>
          {/* Public Authentication Routes */}
          <Route path="/login" element={<Login />} />
          <Route path="/forgot-password" element={<ForgotPassword />} />
          <Route path="/reset-password" element={<ResetPassword />} />
          <Route path="/force-reset-password" element={<ForceResetPassword />} />

          {/* Public Goal Review Route (Accessible from Email Links with token)[cite: 1] */}
          
          {/* Protected Layout Routes Wrapped with ProtectedRoute Guard */}
          <Route element={<ProtectedRoute />}>
            <Route element={<DashboardLayout />}>
              {/* Goal Tracker: grade 303 and above only (GoalsRoute sends others away). */}
              <Route element={<GoalsRoute />}>
              <Route path="/dashboard" element={<DashboardRoute />} />
              <Route path="/goals" element={<ListGoal />} />
              <Route path="/goals/add" element={<AddGoal />} />
              <Route path="/goals/rejected" element={<RejectedGoals />} />
              <Route path="/goals/edit/:id" element={<EditGoal />} />
              <Route path="/goals/final-evaluation" element={<FinalEvaluation />} />
              <Route path="/goals/final-evaluation/:userId" element={<FinalEvaluation />} />
              </Route>
              {/* Joint Goals: also open to users below the grade who are joint
                  users on someone's goal (the backend shows them only goals
                  they are joint on). */}
              <Route element={<GoalsRoute allowJointOnly />}>
              <Route path="/goals/joint" element={<JointGoals />} />
              <Route path="/goals/view/:id" element={<ViewGoal />} />
              </Route>
              {/* Admin-only pages: anyone else who types the URL is sent to the dashboard */}
              <Route element={<ProtectedRoute allowedRoles={ADMIN_ROLES} />}>
                <Route path="/admin/add-employees" element={<AddEmployees />} />
                <Route path="/admin/import-employees" element={<ImportEmployees />} />
                <Route path="/admin/upload-excel" element={<EmployeeExcelUpload />} />
                <Route path="/admin/employees-list" element={<ListEmployees />} />
              </Route>
              <Route element={<GoalsRoute />}>
              <Route element={<ProtectedRoute allowedRoles={MANAGEMENT_ROLES} />}>
                <Route path="/admin/reports" element={<Reports />} />
              </Route>
              
              {/* Manager, HOD, and BusinessHead Team Goal Review & Approval Routes[cite: 1] */}
              
              {/* Team Management & Employee Goals Table View Routes */}
              <Route element={<ProtectedRoute allowedRoles={MANAGEMENT_ROLES} />}>
                <Route path="/manager/team-management" element={<TeamManagement />} />
                <Route path="/manager/review-employee-goal" element={<ReviewEmployeeGoal />} />
              </Route>

              {/* CFO Route */}
              <Route element={<ProtectedRoute allowedRoles={BUSINESS_HEAD_ROLES} />}>
                {/* All Goals was merged into Goal Review & Approval. */}
                <Route path="/cfo/all-goals" element={<Navigate to="/manager/team-management" replace />} />
              </Route>
              </Route>

              <Route path="/setting" element={<Setting />} />
              <Route path="/profile" element={<Profile />} />
              <Route path="/change-password" element={<ChangePassword />} /> {/* <-- ૨. આ રાઉટ અહી એડ કરો */}
              {/* NOTE: this page/component already existed but had no route
                  registered anywhere, so it was unreachable. Added so the
                  notification bell's "View All" link has somewhere to go. */}
              <Route path="/notifications" element={<Notifications />} />

              {/* Innovation Ideas module. Every /ideas URL highlights the
                  Ideas switch in the header and shows the Ideas sidebar. */}
              <Route path="/ideas" element={<Navigate to={IDEAS_DASHBOARD_PATH} replace />} />
              <Route path="/ideas/dashboard" element={<IdeaDashboard />} />
              <Route path="/ideas/share" element={<ShareIdea />} />
              <Route path="/ideas/edit/:ideaId" element={<ShareIdea />} />
              <Route path="/ideas/my-ideas" element={<MyIdeas />} />
              <Route path="/ideas/view/:ideaId" element={<IdeaDetails />} />
              <Route element={<IdeasRoute menuKey="assigned" />}>
                <Route path="/ideas/assigned" element={<AssignedIdeas />} />
              </Route>
              {/* Track Idea was merged into Ideas Review & Approval. */}
              <Route path="/ideas/track" element={<Navigate to="/ideas/assigned" replace />} />
              <Route element={<IdeasRoute menuKey="team" />}>
                <Route path="/ideas/team" element={<TeamIdeas />} />
              </Route>
              <Route element={<IdeasRoute menuKey="all" />}>
                <Route path="/ideas/all" element={<AllIdeas />} />
              </Route>
              <Route element={<IdeasRoute menuKey="reports" />}>
                <Route path="/ideas/reports" element={<IdeaReports />} />
              </Route>
              {/* Any other /ideas URL goes to My Ideas */}
              <Route path="/ideas/*" element={<Navigate to={IDEAS_HOME_PATH} replace />} />

              {/* Task Tracker module: grade 303 and above only (TaskTrackerRoute
                  sends others away). Every /tasks URL highlights the Tasks
                  switch in the header and shows the Tasks sidebar. */}
              <Route element={<TaskTrackerRoute />}>
              <Route path="/tasks" element={<Navigate to={TASKS_DASHBOARD_PATH} replace />} />
              <Route path="/tasks/dashboard" element={<TaskDashboard />} />
              <Route path="/tasks/my-tasks" element={<MyTasks />} />
              {/* The Projects pages are removed from the Task Tracker for everyone;
                  old links go to My Tasks. */}
              <Route path="/tasks/projects/*" element={<Navigate to="/tasks/my-tasks" replace />} />
              <Route element={<TasksRoute menuKey="team" />}>
                <Route path="/tasks/team" element={<TeamTasks />} />
              </Route>
              <Route element={<TasksRoute menuKey="all" />}>
                <Route path="/tasks/all" element={<AllTasks />} />
              </Route>
              <Route element={<TasksRoute menuKey="reports" />}>
                <Route path="/tasks/reports" element={<TaskReports />} />
              </Route>
              <Route element={<TasksRoute menuKey="notes" />}>
                <Route path="/tasks/notes" element={<TaskNotes />} />
              </Route>
              <Route element={<TasksRoute menuKey="assign" />}>
                <Route path="/tasks/assign" element={<AssignTask />} />
              </Route>
              {/* Any other /tasks URL goes to My Tasks */}
              <Route path="/tasks/*" element={<Navigate to={TASKS_HOME_PATH} replace />} />
              </Route>

            </Route>
          </Route>

          {/* Catch-all redirect */}
          <Route path="*" element={<Navigate to="/login" replace />} />
        </Routes>
      </Router>
    </AuthProvider>
  );
}

export default App;
