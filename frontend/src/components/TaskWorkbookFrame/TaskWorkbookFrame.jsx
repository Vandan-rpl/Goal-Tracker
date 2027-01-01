import { useState } from "react";

// Page frame for the Task Tracker sheets, in the Add Goal workbook style:
// grey-blue page, navy title bar, white sheet panel with square corners.

// Filter inputs / selects inside the frame.
export const taskFilterControlClass =
  "w-full border border-[#c6cedc] bg-white px-3 py-2 text-sm text-[#202522] focus:border-[#2c3e82] focus:outline-none focus:ring-1 focus:ring-[#2c3e82]";

export const taskFilterLabelClass =
  "mb-1 block text-[11px] font-bold uppercase tracking-wider text-[#30415f]";

// Secondary button (outlined navy), as on Add Goal.
export const taskSecondaryButtonClass =
  "inline-flex cursor-pointer items-center gap-1.5 border border-blue-200 bg-white px-3.5 py-2 text-sm font-semibold text-[#2c3e82] transition hover:bg-blue-50 disabled:cursor-not-allowed disabled:opacity-50";

// Primary button (filled navy), e.g. Share Idea / Add Task on the dashboards.
export const taskPrimaryButtonClass =
  "inline-flex cursor-pointer items-center gap-2 rounded-xl bg-[#2c3e82] px-4 py-2 text-sm font-semibold text-white shadow-sm transition hover:bg-[#1f2c61]";

// Box around a task table. In a fillHeight frame it takes the height left on
// the page (at least its basis) and scrolls both ways itself, so the
// horizontal scrollbar stays in view and the sticky headings stay on top.
export const taskSheetScrollClass =
  "max-w-full shrink-0 grow basis-80 overflow-auto border border-[#aeb9cc] bg-white [scrollbar-color:#aeb9cc_#edf1f7] scrollbar-thin lg:basis-52";

// Notes / filters toggles in the navy bar.
const barButtonClass =
  "cursor-pointer bg-white/10 px-3 py-1 text-xs font-semibold tracking-normal text-white transition hover:bg-white/20";

export default function TaskWorkbookFrame({
  barLabel = "TASK WORKBOOK",
  barSubtitle,
  badge,
  title,
  description,
  actions = null,
  filters = null,
  footer = null,
  fillHeight = false,
  showDescription = false,
  children,
}) {
  const [showFilters, setShowFilters] = useState(true);
  const [showNotes, setShowNotes] = useState(false);
  // The description sits at the top with actions or showDescription;
  // otherwise in the notes.
  const descriptionOnTop = Boolean(actions) || showDescription;
  const notes = [!descriptionOnTop && description, footer].filter(Boolean);

  return (
    <div
      className={`bg-[#edf1f7] text-[#202522] font-[Segoe_UI,Arial,sans-serif] overflow-y-auto ${
        // -m-6 / +3rem: cover the layout's p-6, so only this box can scroll.
        fillHeight
          ? "-m-6 flex h-[calc(100%+3rem)] flex-col p-3"
          : "flex-1 min-h-screen p-4 sm:p-8"
      }`}
    >
      <div
        className={`max-w-[1600px] mx-auto ${fillHeight ? "flex w-full shrink-0 grow flex-col" : ""}`}
      >
        <div
          className={`border border-[#c6cedc] bg-white shadow-[0_4px_18px_rgba(37,55,80,0.1)] ${
            fillHeight ? "flex shrink-0 grow flex-col" : "overflow-hidden"
          }`}
        >
          <div
            className={`flex items-center gap-3 bg-[#2c3e82] px-3 text-xs font-bold tracking-[0.08em] text-white sm:px-5.5 ${fillHeight ? "flex-wrap py-1.5" : "min-h-12 py-2"}`}
          >
            <div
              className="grid size-7 place-items-center border border-white/45"
              aria-hidden="true"
            >
              <svg
                className="size-4.5 stroke-current stroke-[1.5]"
                viewBox="0 0 24 24"
                fill="none"
              >
                <path d="M4 3.5h16v17H4z" />
                <path d="M4 8.5h16M4 14h16M10 3.5v17M15 3.5v17" />
              </svg>
            </div>
            {!fillHeight && <span>{barLabel}</span>}
            {fillHeight && (
              <h1 className="text-base font-semibold tracking-normal">
                {title}
              </h1>
            )}
            {!fillHeight && barSubtitle && (
              <>
                <span className="h-5 w-px bg-white/40" aria-hidden="true" />
                <span className="text-[13px] font-normal tracking-normal">
                  {barSubtitle}
                </span>
              </>
            )}
            {fillHeight && (
              <div className="ml-auto flex items-center gap-2">
                {notes.length > 0 && (
                  <button
                    type="button"
                    aria-expanded={showNotes}
                    onClick={() => setShowNotes((v) => !v)}
                    className={barButtonClass}
                  >
                    {showNotes ? "Hide notes" : "Notes"}
                  </button>
                )}
                {filters && (
                  <button
                    type="button"
                    aria-expanded={showFilters}
                    onClick={() => setShowFilters((v) => !v)}
                    className={barButtonClass}
                  >
                    {showFilters ? "Hide filters" : "Show filters"}
                  </button>
                )}
              </div>
            )}
          </div>

          <div
            className={
              fillHeight
                ? "flex shrink-0 grow flex-col px-3 py-3 sm:px-5"
                : "px-3 pt-5 pb-6 sm:px-8 sm:pt-7"
            }
          >
            {fillHeight ? (
              <>
                {showNotes && notes.length > 0 && (
                  <div className="mb-3 space-y-1 bg-blue-50 px-3 py-2 text-xs leading-relaxed text-[#2c3e82]">
                    {notes.map((note) => (
                      <p key={note}>{note}</p>
                    ))}
                  </div>
                )}
                {descriptionOnTop && (
                  <div className="mb-3 flex flex-col justify-between gap-2 sm:flex-row sm:items-center">
                    <p className="text-xs text-slate-500">{description}</p>
                    {actions && (
                      <div className="flex flex-wrap items-center gap-3 sm:shrink-0">
                        {actions}
                      </div>
                    )}
                  </div>
                )}
              </>
            ) : (
              <div className="mb-6 flex flex-col justify-between gap-4 border-b border-slate-200 pb-6 sm:flex-row sm:items-center">
                <div>
                  {badge && (
                    <span className="mb-2 inline-flex items-center gap-1.5 border border-blue-200 bg-blue-50 px-2.5 py-1 text-xs font-semibold tracking-wide text-[#2c3e82]">
                      {badge}
                    </span>
                  )}
                  <h1 className="text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">
                    {title}
                  </h1>
                  {description && (
                    <p className="text-sm text-slate-500 mt-1">{description}</p>
                  )}
                </div>
                {actions && (
                  <div className="flex flex-wrap items-center gap-3">
                    {actions}
                  </div>
                )}
              </div>
            )}

            {filters && (!fillHeight || showFilters) && (
              <div
                className={
                  fillHeight
                    ? "mb-3 grid grid-cols-[repeat(auto-fill,minmax(140px,1fr))] gap-x-3 gap-y-2 border-b border-slate-200 pb-3 [&_label]:text-xs [&_label]:font-medium [&_label]:normal-case [&_label]:tracking-normal [&_label]:text-slate-500"
                    : "mb-5 grid grid-cols-1 gap-4 border border-[#cbd4e2] bg-[#f4f6fa] p-4 sm:grid-cols-2 lg:grid-cols-5"
                }
              >
                {filters}
              </div>
            )}

            {children}

            {footer && !fillHeight && (
              <p className="mt-3 border border-[#cbd4e2] bg-blue-50/50 px-3 py-2.5 text-xs leading-relaxed text-[#2c3e82]">
                {footer}
              </p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
