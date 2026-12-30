"use client";

import { useEffect, useRef, useState } from "react";
import { ANA_STATION_ID } from "./anaContract";
import {
  ageMonitoringState,
  initialMonitoringState,
  measurementAgeMinutes,
  nextPollDelay,
  updateMonitoringState,
  type MonitoringState,
} from "./monitoringState";

export interface HydroMonitoringState extends MonitoringState {
  ageMinutes: number | null;
}

const endpoint = `/api/hydro/observations?provider=ana&station=${ANA_STATION_ID}`;

/** Shared by the map sidebar and Monitoramento. Never asks the server to refresh a source. */
export function useHydroMonitoring(enabled: boolean): HydroMonitoringState {
  const [state, setState] = useState(initialMonitoringState);
  const [now, setNow] = useState(0);
  const nextDue = useRef(0);
  const failures = useRef(0);

  useEffect(() => {
    if (!enabled) return;
    let request: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let tick: ReturnType<typeof setInterval> | undefined;

    function updateAge() {
      const nowMs = Date.now();
      setNow(nowMs);
      setState(previous => ageMonitoringState(previous, nowMs));
    }

    async function poll() {
      if (request || document.hidden) return;
      clearTimeout(timer);
      const remaining = nextDue.current - Date.now();
      if (remaining > 0) {
        timer = setTimeout(poll, remaining);
        return;
      }
      const current = new AbortController();
      request = current;
      let status = 0;
      let body: unknown;
      try {
        const response = await fetch(endpoint, {
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.any([current.signal, AbortSignal.timeout(10_000)]),
        });
        status = response.status;
        if (status === 200 || status === 503) body = await response.json();
      } catch {
        // HTTP errors and timeouts are reflected in the panel, never in a copied payload.
      }
      if (current.signal.aborted) return;
      request = undefined;
      const nowMs = Date.now();
      setNow(nowMs);
      setState(previous => updateMonitoringState(previous, status, body, nowMs));
      failures.current = status === 200 ? 0 : failures.current + 1;
      const delay = nextPollDelay(failures.current);
      nextDue.current = nowMs + delay;
      timer = setTimeout(poll, delay);
    }

    function pause() {
      clearTimeout(timer);
      clearInterval(tick);
      request?.abort();
      request = undefined;
    }
    function resume() {
      if (document.hidden) return pause();
      updateAge();
      clearInterval(tick);
      tick = setInterval(updateAge, 60_000);
      void poll();
    }

    resume();
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("focus", resume);
    return () => {
      pause();
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("focus", resume);
    };
  }, [enabled]);

  return { ...state, ageMinutes: measurementAgeMinutes(state.reading, now) };
}
