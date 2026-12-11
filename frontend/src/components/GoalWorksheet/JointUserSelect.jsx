import Autocomplete from "@mui/material/Autocomplete";
import TextField from "@mui/material/TextField";

const getEmployeeName = (employee) =>
  [employee.FirstName, employee.LastName].filter(Boolean).join(" ");

// One Joint Accountability cell of the goal worksheet: a multi-select of
// employees for the main goal or for one sub-goal.
//
// - users: GET /goals/joint-accountability-users (the owner is not in it).
// - selectedIds: UserIDs (strings) currently in this cell.
// - blockedIds: Set of UserIDs that cannot be picked here (users on the
//   main goal, in a sub-goal cell). Shown disabled with `blockedNote`.
// - getSavedName(userId): name from a saved joint row, for a selected user
//   who is not in `users` any more.
// - onChange(userIds): the cell's new selection.
const JointUserSelect = ({
  ariaLabel,
  users,
  selectedIds,
  blockedIds,
  blockedNote = "On entire goal",
  placeholder = "Select employees",
  loading = false,
  getSavedName,
  onChange,
}) => {
  const options = users.map((employee) => ({
    id: String(employee.UserID),
    name: getEmployeeName(employee),
    designation: employee.Designation || "",
  }));
  const optionById = new Map(options.map((option) => [option.id, option]));
  const value = selectedIds.map(
    (id) =>
      optionById.get(id) || {
        id,
        name: getSavedName?.(id) || `Employee ${id}`,
        designation: "",
      },
  );
  const isBlocked = (option) => Boolean(blockedIds?.has(option.id));

  return (
    <Autocomplete
      multiple
      size="small"
      fullWidth
      disableCloseOnSelect
      filterSelectedOptions
      options={options}
      value={value}
      loading={loading}
      loadingText="Loading..."
      noOptionsText="No employees"
      getOptionLabel={(option) => option.name}
      isOptionEqualToValue={(option, selected) => option.id === selected.id}
      getOptionDisabled={isBlocked}
      onChange={(_event, selected) =>
        onChange(selected.map((option) => option.id))
      }
      renderOption={(props, option) => {
        const { key, ...optionProps } = props;
        return (
          <li key={key} {...optionProps}>
            <span className="flex min-w-0 flex-1 flex-col text-xs">
              <span className="truncate">{option.name}</span>
              {option.designation && (
                <span className="truncate text-[10px] text-slate-500">
                  {option.designation}
                </span>
              )}
            </span>
            {isBlocked(option) && (
              <span className="ml-2 shrink-0 text-[10px] font-semibold text-slate-500">
                {blockedNote}
              </span>
            )}
          </li>
        );
      }}
      slotProps={{
        chip: {
          size: "small",
          sx: { height: 22, fontSize: 11, borderRadius: "4px" },
        },
        listbox: { sx: { fontSize: 12 } },
      }}
      renderInput={(params) => (
        <TextField
          {...params}
          variant="standard"
          placeholder={
            value.length > 0 ? "" : loading ? "Loading..." : placeholder
          }
          slotProps={{
            ...params.slotProps,
            input: { ...params.slotProps.input, disableUnderline: true },
            htmlInput: {
              ...params.slotProps.htmlInput,
              "aria-label": ariaLabel,
            },
          }}
          sx={{
            "& .MuiInputBase-root": {
              minHeight: 42,
              px: "8px",
              py: "6px",
              fontSize: 12,
              gap: "4px",
            },
            "& .MuiInputBase-input::placeholder": {
              color: "#9aa39b",
              opacity: 1,
            },
          }}
        />
      )}
    />
  );
};

export default JointUserSelect;
