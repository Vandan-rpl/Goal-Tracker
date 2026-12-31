import { useEffect, useState } from "react";
import { getMyCfoRemark } from "../../services/cfoRemarkService";
import { formatFiscalQuarterLabel } from "../../utils/fiscalQuarter";
import { formatServerDateTime } from "../../utils/dateTime";

/**
 * The CFO's remark on the logged-in user, read-only, on Goal Management:
 * for the selected quarter, or the latest quarter that has one when
 * `quarter` is empty. Shows nothing when there is none.
 */
const MyCfoRemark = ({ quarter }) => {
  // Kept with the quarter it was loaded for, so another quarter's remark is
  // never shown while the new one loads.
  const [loaded, setLoaded] = useState(null);

  useEffect(() => {
    let ignore = false;
    getMyCfoRemark(quarter)
      .then((remark) => {
        if (!ignore) setLoaded({ quarter, remark });
      })
      .catch((err) => {
        console.error("Error loading CFO remark", err);
      });
    return () => {
      ignore = true;
    };
  }, [quarter]);

  const remark = loaded?.quarter === quarter ? loaded.remark : null;
  if (!remark) return null;

  return (
    <div className="bg-white p-6 rounded-2xl shadow-sm border border-gray-100">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <h2 className="text-sm font-bold text-gray-900">
          CFO Remarks{" "}
          <span className="font-semibold text-gray-500">
            · {formatFiscalQuarterLabel(remark.quarter)}
          </span>
        </h2>
        <span className="text-xs text-gray-500">
          Last updated: {formatServerDateTime(remark.updatedDate)}
        </span>
      </div>
      <p className="text-sm text-gray-700 whitespace-pre-wrap wrap-break-word">
        {remark.remark}
      </p>
    </div>
  );
};

export default MyCfoRemark;
