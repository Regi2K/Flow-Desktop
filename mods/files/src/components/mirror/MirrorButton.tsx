import { useState } from "react";
import { Cast } from "lucide-react";

import { mt } from "../../lib/mirror/text";
import { alignToEnd } from "../../lib/direction";
import { useMirrorStatus } from "../../lib/mirror/api";
import { AnchoredPortalMenu, type MenuAnchor } from "../ui/AnchoredPortalMenu";
import { MirrorPopover } from "./MirrorPopover";

/** The mirror button of the player bar: on/off, who is watching, and the stream's settings. */
export function MirrorButton({ className, iconSize = 19 }: { className: string; iconSize?: number }) {
  const status = useMirrorStatus();
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);

  if (!status) return null;
  const title = status.running ? mt("mirror_button_on", status.viewers) : mt("mirror_button");
  return (
    <>
      <button
        type="button"
        data-sheet-drag-ignore
        title={title}
        aria-label={title}
        aria-expanded={anchor !== null}
        onClick={(event) => {
          // Opens above the bar, like the other popovers of the dock.
          const rect = event.currentTarget.getBoundingClientRect();
          setAnchor(anchor ? null : { top: rect.bottom + 12, ...alignToEnd(rect), flipBottom: rect.top - 12 });
        }}
        className={`${className} relative ${status.running || anchor ? "text-[var(--color-primary)]" : ""}`}
      >
        <Cast style={{ width: iconSize, height: iconSize }} />
        {status.running && status.viewers > 0 && (
          <span className="absolute -right-0.5 -top-0.5 min-w-[14px] rounded-full bg-[var(--color-primary)] px-1 text-[10px] font-semibold leading-[14px] text-black">
            {status.viewers}
          </span>
        )}
      </button>
      {anchor && (
        <AnchoredPortalMenu anchor={anchor} onClose={() => setAnchor(null)} closeOnScroll={false} className="z-[70]">
          <MirrorPopover status={status} />
        </AnchoredPortalMenu>
      )}
    </>
  );
}
