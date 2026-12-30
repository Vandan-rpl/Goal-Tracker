import api from './api';

// Get goals based on logged-in user role. The token argument is no longer
// needed (the api instance adds the in-memory access token).
// eslint-disable-next-line no-unused-vars
export const getGoals = async (token) => {
    const response = await api.get('');
    return response.data;
};

export const getGoalHistory = async (goalId) => {
  const response = await api.get(`/goals/${goalId}/history`);
  return response.data;
};
