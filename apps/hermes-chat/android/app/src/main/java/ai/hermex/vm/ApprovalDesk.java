package ai.hermex.vm;

import java.util.ArrayList;
import java.util.Collection;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Which approvals can be answered from a notification, and that each is answered
 * at most once. It knows nothing of Android; everything runs on one thread.
 */
final class ApprovalDesk {
    enum Phase { READY, REVIEW, SENDING, UNSENT, UNCONFIRMED }
    enum End { ACCEPTED, CLOSED, CHANGED, EXPIRED, LATER }

    /** Kept over a restart, so that a tap can never be sent a second time. */
    interface Claims {
        boolean claimed(String key);
        /** False if somebody has it, or it could not be stored. */
        boolean claim(String key);
        void release(String key);
    }

    interface Screen {
        void show(Approval approval, Phase phase, String choice, boolean alert);
        void dismiss(String id);
        /** The last word on a request; no buttons any more. */
        void end(Approval approval, End end, String choice);
    }

    /** Longer than the page needs for its own time limits. */
    static final long SENDING_MILLIS = 110_000L;

    private static final class Entry {
        final Approval approval;
        Phase phase;
        String choice;
        long since;
        Entry(Approval approval, Phase phase) {
            this.approval = approval;
            this.phase = phase;
        }
    }

    private final Claims claims;
    private final Screen screen;
    private final Map<String, Entry> entries = new LinkedHashMap<>();
    private String bridge;
    private String client;

    ApprovalDesk(Claims claims, Screen screen) {
        this.claims = claims;
        this.screen = screen;
    }

    /** Take down everything that belongs to another account. */
    void account(String bridge, String client) {
        this.bridge = bridge;
        this.client = client;
        for (Entry entry : new ArrayList<>(entries.values())) {
            if (!entry.approval.belongsTo(bridge, client)) drop(entry.approval.id);
        }
    }

    boolean add(Approval approval, long now, boolean alert) {
        if (!approval.belongsTo(bridge, client) || now >= approval.deadline) return false;
        Entry known = entries.get(approval.id);
        if (known != null) {
            if (known.phase == Phase.SENDING || known.approval.shows(approval)) return true;
            // A request never changes. If it seems to, only the app can tell.
            entries.remove(approval.id);
            screen.end(approval, End.CHANGED, null);
            return false;
        }
        Entry entry = put(approval);
        screen.show(approval, entry.phase, null, alert);
        return true;
    }

    private Entry put(Approval approval) {
        Entry entry = new Entry(approval, claims.claimed(approval.claim()) ? Phase.UNCONFIRMED
                : approval.review != null ? Phase.REVIEW : Phase.READY);
        entries.put(approval.id, entry);
        return entry;
    }

    /** Everything open in the channels of this account; what is missing has ended. */
    void channels(Collection<Approval> open, long now) {
        Set<String> ids = new HashSet<>();
        for (Approval approval : open) ids.add(approval.id);
        for (Entry entry : new ArrayList<>(entries.values())) {
            Approval approval = entry.approval;
            if (approval.channel != null && !ids.contains(approval.id) && now < approval.deadline) settle(approval.id);
        }
        for (Approval approval : open) add(approval, now, false);
    }

    /** It ended somewhere else. An answer on its way brings its own result. */
    void settle(String id) {
        Entry entry = entries.get(id);
        if (entry == null || entry.phase != Phase.SENDING) drop(id);
    }

    private void drop(String id) {
        entries.remove(id);
        screen.dismiss(id);
    }

    /** Whether this tap is to be sent now. The choice comes from one button of one notification. */
    boolean tap(Approval tapped, String choice, boolean locked, long now) {
        if (!tapped.belongsTo(bridge, client)) {
            screen.dismiss(tapped.id);
            return false;
        }
        if (!Approval.ONCE.equals(choice) && !Approval.DENY.equals(choice)) return false;
        Entry entry = entries.get(tapped.id);
        if (entry == null) entry = put(tapped); // The process was restarted by this tap.
        if (entry.phase == Phase.SENDING) return false;
        if (now >= entry.approval.deadline || now >= tapped.deadline) {
            finish(entry);
            return false;
        }
        boolean ready = entry.phase == Phase.READY || entry.phase == Phase.UNSENT;
        if (locked || !ready || !entry.approval.shows(tapped)) {
            screen.show(entry.approval, entry.phase, null, false);
            return false;
        }
        if (!claims.claim(tapped.claim())) {
            entry.phase = Phase.UNCONFIRMED;
            screen.show(entry.approval, entry.phase, null, false);
            return false;
        }
        entry.phase = Phase.SENDING;
        entry.choice = choice;
        entry.since = now;
        screen.show(entry.approval, entry.phase, choice, false);
        return true;
    }

    void result(String id, String result, long now) {
        Entry entry = entries.get(id);
        if (entry == null || entry.phase != Phase.SENDING) return;
        switch (result) {
            case "accepted": end(entry, End.ACCEPTED); break;
            case "closed": end(entry, End.CLOSED); break;
            case "changed": end(entry, End.CHANGED); break;
            case "expired": end(entry, End.EXPIRED); break;
            case "unsent":
                // Certainly nothing left the phone, so another tap is safe.
                claims.release(entry.approval.claim());
                entry.phase = Phase.UNSENT;
                if (now >= entry.approval.deadline) finish(entry);
                else screen.show(entry.approval, entry.phase, null, false);
                break;
            default: unconfirmed(entry);
        }
    }

    private void unconfirmed(Entry entry) {
        entry.phase = Phase.UNCONFIRMED;
        screen.show(entry.approval, entry.phase, null, false);
    }

    /** The page that was sending is gone; nobody knows how far it came. */
    void interrupted() {
        for (Entry entry : entries.values()) if (entry.phase == Phase.SENDING) unconfirmed(entry);
    }

    void expire(long now) {
        for (Entry entry : new ArrayList<>(entries.values())) {
            if (entry.phase == Phase.SENDING) {
                if (now - entry.since >= SENDING_MILLIS) unconfirmed(entry);
            } else if (now >= entry.approval.deadline) {
                finish(entry);
            }
        }
    }

    private void finish(Entry entry) {
        // An answer that may have arrived stays "not known"; it did not run out.
        if (entry.phase == Phase.UNCONFIRMED) entries.remove(entry.approval.id);
        else end(entry, entry.approval.later ? End.LATER : End.EXPIRED);
    }

    private void end(Entry entry, End end) {
        entries.remove(entry.approval.id);
        screen.end(entry.approval, end, entry.choice);
    }

    /** Draw again, because the phone was locked or unlocked. */
    void redraw() {
        for (Entry entry : entries.values()) screen.show(entry.approval, entry.phase, entry.choice, false);
    }

    boolean isEmpty() { return entries.isEmpty(); }
    boolean hasChannels() {
        for (Entry entry : entries.values()) if (entry.approval.channel != null) return true;
        return false;
    }
    boolean isSending() {
        for (Entry entry : entries.values()) if (entry.phase == Phase.SENDING) return true;
        return false;
    }

    List<String> ids() { return new ArrayList<>(entries.keySet()); }

    /** When expire() has something to do next. */
    long nextDeadline() {
        long next = Long.MAX_VALUE;
        for (Entry entry : entries.values()) {
            next = Math.min(next, entry.phase == Phase.SENDING ? entry.since + SENDING_MILLIS : entry.approval.deadline);
        }
        return next;
    }
}
