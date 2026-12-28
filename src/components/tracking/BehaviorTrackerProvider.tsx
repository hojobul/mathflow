"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef } from "react";
import type { ContentSession, TelemetryEvent } from "@/lib/telemetry/schema";
import { BATCH_FLUSH_INTERVAL_MS, BATCH_MAX_EVENTS, BATCH_MAX_SESSIONS } from "@/lib/telemetry/schema";
import { isSessionFinalized } from "@/lib/telemetry/aggregate";

interface BehaviorTrackerContextValue {
  /** Records one raw event for a content session. Never blocks the caller —
   *  events go into an in-memory buffer and are flushed off the render path. */
  recordEvent: (contentId: string, sessionId: string, event: TelemetryEvent) => void;
}

const BehaviorTrackerContext = createContext<BehaviorTrackerContextValue | null>(null);

export function useBehaviorTrackerContext(): BehaviorTrackerContextValue {
  const ctx = useContext(BehaviorTrackerContext);
  if (!ctx) throw new Error("useBehaviorTrackerContext must be used within BehaviorTrackerProvider");
  return ctx;
}

interface BehaviorTrackerProviderProps {
  userId: string;
  endpoint?: string;
  children: React.ReactNode;
}

/**
 * Owns the client-side event buffer for the whole feed and flushes it in
 * batches (3단계 §1) — component tree never awaits a network call, so
 * tracking cannot janks scrolling or interaction.
 */
export function BehaviorTrackerProvider({
  userId,
  endpoint = "/api/behavior",
  children,
}: BehaviorTrackerProviderProps) {
  const feedSessionId = useMemo(() => crypto.randomUUID(), []);
  // contentId+sessionId -> events, flattened to ContentSession[] at flush time.
  const bufferRef = useRef<Map<string, ContentSession>>(new Map());
  const eventCountRef = useRef(0);

  /**
   * Flushes the buffer. 열린 세션(view_end 미도착)은 buffer 에 남겨 두고
   * 누적 스냅샷(세션의 전체 이벤트)을 통째로 다시 보낸다 — 서버는 sessionId 별로
   * 스트림을 병합해 전체를 다시 집계하므로 배치가 잘려도 값이 지워지지 않는다.
   * `closeOpenSessions` 는 페이지를 떠나는 마지막 플러시(pagehide·unmount)에서만 쓴다.
   */
  const flush = useCallback(
    (useBeacon = false, closeOpenSessions = false) => {
      const buffer = bufferRef.current;
      if (buffer.size === 0) return;

      // 페이지를 떠날 때 열린 세션을 view_end 로 닫아 서버가 세션을 확정하게 한다.
      if (closeOpenSessions) {
        for (const s of buffer.values()) {
          if (!isSessionFinalized(s.events)) {
            const lastAtMs = s.events.reduce((max, e) => Math.max(max, e.atMs), 0);
            s.events.push({ type: "view_end", atMs: lastAtMs });
          }
        }
      }

      const sessions = [...buffer.values()].map((s) => ({
        contentId: s.contentId,
        sessionId: s.sessionId,
        events: [...s.events],
      }));
      // 닫힌 세션만 버퍼에서 제거한다. 열린 세션은 다음 배치에 누적 스냅샷으로 다시 실린다.
      for (const s of sessions) {
        if (isSessionFinalized(s.events)) buffer.delete(s.sessionId);
      }
      // eventCountRef 는 "이번 플러시 이후 새로 쌓인 이벤트 수" — 버퍼에 남은 열린 세션의 이전 이벤트는 이미 보냈다.
      eventCountRef.current = 0;

      // BehaviorBatchPayload.sessions 상한(BATCH_MAX_SESSIONS)을 넘으면 요청을 나눠 보낸다.
      for (let i = 0; i < sessions.length; i += BATCH_MAX_SESSIONS) {
        const payload = JSON.stringify({
          userId,
          feedSessionId,
          clientSentAt: new Date().toISOString(),
          sessions: sessions.slice(i, i + BATCH_MAX_SESSIONS),
        });

        if (useBeacon && "sendBeacon" in navigator) {
          navigator.sendBeacon(endpoint, payload);
          continue;
        }
        fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: payload,
          keepalive: true, // survives navigation, like sendBeacon, when available
        }).catch(() => {
          // Best-effort telemetry: a dropped batch degrades ranking freshness,
          // never blocks or surfaces an error to the user.
        });
      }
    },
    [endpoint, feedSessionId, userId],
  );

  const recordEvent = useCallback(
    (contentId: string, sessionId: string, event: TelemetryEvent) => {
      const buffer = bufferRef.current;
      const existing = buffer.get(sessionId);
      if (existing) {
        existing.events.push(event);
      } else {
        buffer.set(sessionId, { contentId, sessionId, events: [event] });
      }
      eventCountRef.current += 1;
      if (eventCountRef.current >= BATCH_MAX_EVENTS) flush();
    },
    [flush],
  );

  useEffect(() => {
    const interval = setInterval(() => flush(), BATCH_FLUSH_INTERVAL_MS);
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") flush(true);
    };
    // pagehide 는 페이지를 떠나는 마지막 순간이라 열린 세션까지 닫아 보낸다.
    const onPageHide = () => flush(true, true);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", onPageHide);
      flush(true, true);
    };
  }, [flush]);

  const value = useMemo(() => ({ recordEvent }), [recordEvent]);

  return <BehaviorTrackerContext.Provider value={value}>{children}</BehaviorTrackerContext.Provider>;
}
