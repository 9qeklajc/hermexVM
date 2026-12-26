import { useChannel } from "../lib/channel-context";
import type { Section } from "../lib/navigation";
import { useNav } from "../lib/store";

export function UnreadBadge({ count }: { count: number }) {
  return count ? (
    <span className="chip channel-unread" aria-label={`${count} unread`}>
      {count > 99 ? "99+" : count}
    </span>
  ) : null;
}

const SECTIONS: { kind: Section; label: string; icon: string }[] = [
  {
    kind: "channels",
    label: "Channels",
    icon: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2zM8 8h8M8 12h5",
  },
  {
    kind: "agents",
    label: "Agents",
    icon: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75",
  },
  {
    kind: "artifacts",
    label: "Artifacts",
    icon: "M15 2H8a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7zM15 2v5h5M2 8v12a2 2 0 0 0 2 2h11",
  },
];

/** Switches between the top-level sections. */
export function TabBar({ current }: { current: Section }) {
  const nav = useNav();
  const { state } = useChannel();
  return (
    <nav className="tab-bar" aria-label="Sections">
      {SECTIONS.map(({ kind, label, icon }) => (
        <button
          type="button"
          key={kind}
          aria-current={kind === current ? "page" : undefined}
          onClick={() => nav.reset({ kind })}
        >
          <svg
            width="22"
            height="22"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden
          >
            <path d={icon} />
          </svg>
          <span>{label}</span>
          {kind === "channels" ? <UnreadBadge count={state.unread} /> : null}
        </button>
      ))}
    </nav>
  );
}
