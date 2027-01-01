import { useLayoutEffect } from "react";

// Frozen columns of the task sheets: Sr.No. and Task Name stay in
// view while the other columns scroll sideways under them. Only from lg up;
// on smaller screens they would cover most of the sheet.

// Column heading -> frozen column name (the heading's data-freeze).
export const FROZEN_COLUMNS = { "Sr.No.": "sr", "Task Name": "task" };

const LEFT_CLASSES = {
  sr: "lg:sticky lg:left-(--freeze-sr)",
  task: "lg:sticky lg:left-(--freeze-task) border-r-[#aeb9cc]",
};

// Body cell; needs an opaque background (bg-inherit = the row's).
export const frozenCellClass = (name) => `${LEFT_CLASSES[name]} z-3`;

// Heading cell (other headings are z-4); "" for a column that isn't frozen.
export const frozenHeadClass = (heading) =>
  FROZEN_COLUMNS[heading] ? `${LEFT_CLASSES[FROZEN_COLUMNS[heading]]} z-5` : "";

// Total width of the columns before this heading (its unscrolled position).
const widthBefore = (head) => {
  let width = 0;
  for (
    let el = head.previousElementSibling;
    el;
    el = el.previousElementSibling
  ) {
    width += el.getBoundingClientRect().width;
  }
  return width;
};

/**
 * Keeps each frozen column's left offset (--freeze-* on the scroll box) equal
 * to the width of the frozen columns before it, as column widths change.
 * A sheet that scrolls sideways is also made wide enough for its last frozen
 * column to reach that offset; otherwise the scroll would end before it froze.
 * columnsKey: changes when the sheet's columns do.
 */
export default function useFrozenColumns(boxRef, columnsKey) {
  useLayoutEffect(() => {
    const box = boxRef.current;
    const table = box?.querySelector("table");
    if (!table) return undefined;
    const heads = [...table.querySelectorAll("th[data-freeze]")];

    const place = () => {
      const { scrollLeft } = box;
      table.style.minWidth = "";

      const lastHead = heads[heads.length - 1];
      if (
        lastHead &&
        window.matchMedia("(min-width: 1024px)").matches &&
        box.scrollWidth > box.clientWidth
      ) {
        // Widening the table also widens the columns before the frozen one,
        // so repeat until the scroll covers them.
        for (let i = 0; i < 12; i += 1) {
          const frozenBefore = heads
            .slice(0, -1)
            .reduce((sum, head) => sum + head.getBoundingClientRect().width, 0);
          const needed = Math.ceil(widthBefore(lastHead) - frozenBefore) + 1;
          if (box.scrollWidth - box.clientWidth >= needed) break;
          table.style.minWidth = `${box.clientWidth + needed}px`;
        }
      }

      let left = 0;
      heads.forEach((head) => {
        box.style.setProperty(`--freeze-${head.dataset.freeze}`, `${left}px`);
        left += head.getBoundingClientRect().width;
      });
      if (box.scrollLeft !== scrollLeft) box.scrollLeft = scrollLeft;
    };

    place();
    const observer = new ResizeObserver(place);
    [box, table, ...heads].forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [boxRef, columnsKey]);
}
