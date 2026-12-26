import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import { App } from "@capacitor/app";
import {
  flushPlaces,
  loadPlace,
  savePlace,
  rememberPending,
} from "../lib/places";
import {
  opening,
  readThrough,
  unreadRows,
  resolvePlace,
  type Anchor,
  type Row,
} from "../lib/position";
import { isNearChatBottom } from "../lib/chat";

const MAX_PAGES = 5;
type Props = {
  scope: string;
  rows: Row[];
  children: (divider?: number) => ReactNode;
  latest?: Ref<() => void>;
  active?: boolean;
  preview?: boolean;
  searching?: boolean;
  explicit?: number;
  hasOlder?: boolean;
  loadOlder?: () => Promise<void>;
  autoLoad?: boolean;
  seen?: number;
  markSeen?: (through: number) => void;
  request?: boolean;
};

const german = () => /^de\b/i.test(navigator.language);
export function NewMessages() {
  return (
    <div className="new-messages" role="separator">
      {german() ? "Neue Nachrichten" : "New messages"}
    </div>
  );
}

function rowElement(node: HTMLElement, id: number) {
  return node.querySelector<HTMLElement>(`[data-reading="${id}"]`);
}

/** First visible row, with the amount already above the viewport. A negative
 * offset also works when there is a card or tool before the next bubble. */
function capture(node: HTMLElement, rows: Row[]): Anchor | undefined {
  const top = node.getBoundingClientRect().top;
  const elements = node.querySelectorAll<HTMLElement>("[data-reading]");
  let lo = 0,
    hi = elements.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (elements[mid]!.getBoundingClientRect().bottom <= top) lo = mid + 1;
    else hi = mid;
  }
  const element = elements[lo] ?? elements[lo - 1];
  if (!element) return;
  const id = Number(element.dataset.reading);
  return {
    id,
    offset: top - element.getBoundingClientRect().top,
    digest: rows.find((row) => row.id === id)?.digest,
  };
}

function position(node: HTMLElement, anchor?: Anchor) {
  const el = anchor && rowElement(node, anchor.id);
  if (!anchor || !el) node.scrollTop = node.scrollHeight;
  else
    node.scrollTop +=
      el.getBoundingClientRect().top -
      node.getBoundingClientRect().top +
      anchor.offset;
}

/** Key this component by conversation/store. Opening, following and reading
 * are separate: a cached render may position but never acknowledge a page. */
export function ReadingPane({
  scope,
  rows,
  children,
  latest,
  active = true,
  preview,
  searching,
  explicit,
  hasOlder = false,
  loadOlder,
  autoLoad,
  seen,
  markSeen,
  request,
}: Props) {
  const scroll = useRef<HTMLDivElement>(null);
  const [foreground, setForeground] = useState(true);
  const [divider, setDivider] = useState<number>();
  const [count, setCount] = useState(0);
  const [away, setAway] = useState(false);
  const [more, setMore] = useState(false);
  const [pages, setPages] = useState(0);
  const visit = useRef({
    opened: false,
    follow: true,
    top: 0,
    anchor: undefined as Anchor | undefined,
    through: undefined as number | undefined,
    baseline: false,
    fetching: false,
    suspended: false,
  });
  const frame = useRef(0);
  const measure = useRef(() => {});
  const layout = useRef(() => {});
  const visible = active && foreground;
  const saved = resolvePlace(rows, loadPlace(scope));
  const place = markSeen ? { ...saved, through: seen } : saved;
  const plan = opening(rows, place, hasOlder, explicit);

  function schedule() {
    if (frame.current || !window.requestAnimationFrame) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = requestAnimationFrame(() => {
        frame.current = 0;
        measure.current();
      });
    });
  }
  function jump() {
    const v = visit.current;
    v.follow = true;
    v.anchor = undefined;
    v.opened = true;
    setMore(false);
    layout.current();
  }
  /** Tapping the button gives up the skipped messages: without this their
   * count would stay and every later visit would lead back to them. */
  function catchUp() {
    visit.current.baseline = true;
    jump();
  }
  useImperativeHandle(latest, () => jump);

  useLayoutEffect(() => {
    const node = scroll.current!;
    const v = visit.current;
    measure.current = () => {
      if (
        !visible ||
        document.hidden ||
        v.suspended ||
        !v.opened ||
        preview ||
        searching ||
        !node.clientHeight ||
        !node.isConnected
      )
        return;
      const top = node.getBoundingClientRect().top;
      const last = rows.at(-1);
      if (!last) return;
      const previous = v.through ?? place?.through ?? -1;
      // An explicit deep link (or jumping while paging) may skip unloaded
      // unread rows. It is not evidence that the whole gap was read.
      const gap = hasOlder && previous < rows[0]!.id;
      if (
        !v.follow &&
        divider === undefined &&
        !v.baseline &&
        explicit === undefined
      ) {
        const first = unreadRows(rows, previous)[0];
        if (first) setDivider(first.id);
      }
      const through =
        v.baseline && v.follow
          ? last.id
          : readThrough(rows, previous, node.clientHeight, !gap, (id) => {
              const box = rowElement(node, id)?.getBoundingClientRect();
              if (box) return { top: box.top - top, bottom: box.bottom - top };
            });
      v.baseline = false;
      v.through = through;
      const anchor = v.follow ? undefined : capture(node, rows);
      v.anchor = anchor;
      if (markSeen) {
        if (through > (seen ?? 0)) markSeen(through);
        savePlace(scope, { anchor });
      } else {
        const read = rows.find((row) => row.id === through);
        const stable = read?.pending
          ? [...rows].reverse().find((row) => row.id <= through && !row.pending)
          : read;
        if (stable || !saved || read?.pending) {
          savePlace(scope, {
            anchor,
            through: stable?.id ?? -1,
            digest: stable?.digest,
          });
          if (read?.provisionalDigest)
            rememberPending(scope, read.provisionalDigest);
        } else savePlace(scope, { ...saved, anchor });
      }
      setCount(unreadRows(rows, through).length);
    };
    layout.current = () => {
      if (!visible || document.hidden || searching || !rows.length) return;
      if (preview && v.follow) v.opened = false;
      if (!v.opened) {
        if (plan.older && !preview) return;
        v.anchor = plan.target;
        v.follow = !plan.target;
        v.baseline = Boolean(plan.reset);
        v.through = place?.through;
        if (!preview && plan.divider !== undefined && divider === undefined)
          setDivider(plan.divider);
        v.opened = !preview;
      }
      position(node, v.follow ? undefined : v.anchor);
      v.top = node.scrollTop;
      v.follow = isNearChatBottom(node, 2);
      setAway(!v.follow);
      schedule();
    };
    if (!visible || document.hidden) {
      v.suspended = true;
      flushPlaces();
      return;
    }
    if (v.suspended) {
      v.suspended = false;
      if (v.follow && explicit === undefined) v.opened = false;
    }
    layout.current();
  });

  useLayoutEffect(() => {
    const node = scroll.current!;
    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => layout.current())
        : null;
    observer?.observe(node);
    if (node.firstElementChild) observer?.observe(node.firstElementChild);
    return () => observer?.disconnect();
  }, [rows.length]);

  useEffect(() => {
    function change(active: boolean) {
      if (!active) {
        visit.current.suspended = true;
        flushPlaces();
      }
      setForeground(active);
    }
    const visibility = () => change(!document.hidden);
    const listener = App.addListener("appStateChange", ({ isActive }) =>
      change(isActive),
    );
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", flushPlaces);
    return () => {
      void listener.then((l) => l.remove());
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", flushPlaces);
      if (frame.current) cancelAnimationFrame(frame.current);
      frame.current = 0;
      flushPlaces();
    };
  }, []);

  useEffect(() => {
    const v = visit.current;
    if (
      !visible ||
      preview ||
      searching ||
      v.opened ||
      v.fetching ||
      !plan.older
    )
      return;
    if (pages >= MAX_PAGES || !loadOlder) {
      setMore(true);
      return;
    }
    v.fetching = true;
    void loadOlder()
      .catch(() => {})
      .finally(() => {
        v.fetching = false;
        setPages((n) => n + 1);
      });
  }, [loadOlder, pages, plan.older, preview, searching, visible]);

  const de = german();
  const label = de ? "Zur neuesten Nachricht" : "Jump to latest";
  const pending = more && plan.older;
  return (
    <div className="reading-pane">
      <div
        className="chat-scroll"
        ref={scroll}
        onScroll={(event) => {
          const node = event.currentTarget,
            v = visit.current;
          if (
            !visible ||
            document.hidden ||
            searching ||
            node.scrollTop === v.top
          )
            return;
          v.top = node.scrollTop;
          v.follow = isNearChatBottom(node, 2);
          if (preview && !v.follow) v.opened = true;
          v.anchor = v.follow ? undefined : capture(node, rows);
          // Capture immediately for a back gesture before the next paint. This
          // does not move the read cursor or write through to storage per event.
          const stored = loadPlace(scope);
          if (v.opened && stored)
            savePlace(scope, { ...stored, anchor: v.anchor });
          setAway(!v.follow);
          schedule();
          if (autoLoad && v.opened && node.scrollTop <= 40) void loadOlder?.();
        }}
      >
        {children(divider)}
      </div>
      {pending && (
        <div className="reading-more" role="status">
          {de
            ? "Die Stelle liegt weiter zurück."
            : "Your place is further back."}
          {loadOlder && (
            <button
              className="button secondary compact"
              onClick={() => {
                setPages(0);
                setMore(false);
              }}
            >
              {de ? "Weiter suchen" : "Keep looking"}
            </button>
          )}
        </div>
      )}
      {(away || pending) && (
        <div className="reading-actions">
          {request && (
            <button
              className="button secondary compact"
              onClick={() =>
                scroll.current
                  ?.querySelector("[data-open-request]")
                  ?.scrollIntoView({ block: "center" })
              }
            >
              {de ? "Anfrage" : "Request"}
            </button>
          )}
          <button
            type="button"
            className="jump-latest"
            onClick={catchUp}
            aria-label={`${label} (${count})`}
          >
            <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
              <path
                d="M5 10l7 7 7-7"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.3"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            {count > 0 && <span>{count}</span>}
          </button>
        </div>
      )}
    </div>
  );
}
