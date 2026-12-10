import { useState } from "react";

// A complete "YYYY-MM" month from 1900 on.
const COMPLETE_MONTH = /^(19|20)\d{2}-(0[1-9]|1[0-2])$/;

// <input type="month"> that reports only complete months. While a year is
// being typed the browser reports each partial year (0002, 0020, 0202, ...);
// those stay in the field without being passed to onChange, so a filter
// does not jump to year 2 halfway through typing 2026. Leaving the field
// puts back the last month that was reported.
//
// onChange(month) receives the "YYYY-MM" string, not the event.
const MonthInput = ({ value, onChange, onBlur, ...props }) => {
  const [draft, setDraft] = useState(value);
  // Follow value when the parent changes it (e.g. the other end of a range).
  const [syncedValue, setSyncedValue] = useState(value);
  if (value !== syncedValue) {
    setSyncedValue(value);
    setDraft(value);
  }

  return (
    <input
      {...props}
      type="month"
      value={draft}
      onChange={(e) => {
        const next = e.target.value;
        setDraft(next);
        if (COMPLETE_MONTH.test(next) && next !== value) onChange(next);
      }}
      onBlur={(e) => {
        setDraft(value);
        onBlur?.(e);
      }}
    />
  );
};

export default MonthInput;
