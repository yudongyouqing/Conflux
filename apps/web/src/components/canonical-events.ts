import type { CanonicalSessionEvent, ThreadEvent, TranscriptItem } from "@conflux/shared";

/** Convert managed `ThreadEvent`s into the shared `CanonicalSessionEvent` shape. */
export function threadEventsToCanonical(events: ThreadEvent[]): CanonicalSessionEvent[] {
  const out: CanonicalSessionEvent[] = [];
  for (const ev of events) {
    const chunk =
      typeof ev.payload.text === "string"
        ? ev.payload.text
        : typeof ev.payload.delta === "string"
          ? ev.payload.delta
          : typeof ev.payload.message === "string"
            ? ev.payload.message
            : "";

    if (ev.type === "text" || ev.type === "thinking") {
      if (!chunk) continue;
      const prev = out[out.length - 1];
      if (prev && prev.kind === ev.type && prev.run_id === ev.run_id) {
        prev.text += chunk;
      } else {
        out.push({
          id: `ev-${ev.seq}`,
          source: "managed",
          role: "assistant",
          kind: ev.type,
          text: chunk,
          timestamp: ev.created_at,
          seq: ev.seq,
          run_id: ev.run_id,
        });
      }
      continue;
    }

    if (ev.type === "user") {
      out.push({
        id: `ev-${ev.seq}`,
        source: "managed",
        role: "user",
        kind: "user",
        text: chunk,
        timestamp: ev.created_at,
        seq: ev.seq,
        run_id: ev.run_id,
      });
      continue;
    }

    if (ev.type === "tool") {
      const toolName =
        (typeof ev.payload.tool === "string" && ev.payload.tool) ||
        (typeof ev.payload.name === "string" && ev.payload.name) ||
        "tool";
      const toolInput =
        typeof ev.payload.command === "string"
          ? ev.payload.command
          : ev.payload.input !== undefined
            ? typeof ev.payload.input === "string"
              ? ev.payload.input
              : JSON.stringify(ev.payload.input)
            : null;
      out.push({
        id: `ev-${ev.seq}`,
        source: "managed",
        role: "assistant",
        kind: "tool_use",
        text: chunk,
        tool_name: toolName,
        tool_input: toolInput,
        timestamp: ev.created_at,
        seq: ev.seq,
        run_id: ev.run_id,
      });
      continue;
    }

    if (ev.type === "error") {
      out.push({
        id: `ev-${ev.seq}`,
        source: "managed",
        role: "system",
        kind: "error",
        text: chunk || JSON.stringify(ev.payload),
        is_error: true,
        timestamp: ev.created_at,
        seq: ev.seq,
        run_id: ev.run_id,
      });
    }
  }
  return out;
}

/** Convert external `TranscriptItem`s into the shared `CanonicalSessionEvent` shape. */
export function transcriptItemsToCanonical(items: TranscriptItem[]): CanonicalSessionEvent[] {
  return items.map((it) => ({
    id: it.id,
    source: "transcript",
    role: it.role,
    kind: it.role === "user" && it.kind === "text" ? "user" : it.kind,
    text: it.text,
    ...(it.tool_name !== undefined ? { tool_name: it.tool_name } : {}),
    ...(it.tool_input !== undefined ? { tool_input: it.tool_input } : {}),
    ...(it.is_error !== undefined ? { is_error: it.is_error } : {}),
    timestamp: it.timestamp,
    raw_offset: it.raw_offset,
  }));
}
