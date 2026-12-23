import type { Row } from './messages.ts';

export type Thought = { kind: 'thought'; row: Row; live: boolean; key: string };
export type Batch = { kind: 'batch'; calls: Row[]; key: string };
export type Step = Thought | Batch;
export type Activity = {
  kind: 'activity';
  key: string;
  steps: Step[];
  latest?: Thought;
  lastBatch?: Batch;
  failures: number;
};
export type Item = Activity | { kind: 'message'; key: string; row: Row; live: boolean };

// Group before pagination. A turn with hundreds of tools is still one timeline
// item, and the same key survives replacing streaming deltas with message_end.
export function timeline(rows: Row[], streaming: Row[], offset = 0): Item[] {
  const items: Item[] = [];
  let work: Activity | undefined;
  let previousBatch: { work: Activity; batch: Batch } | undefined;
  for (let i = 0; i < rows.length + streaming.length; i++) {
    const live = i >= rows.length;
    const row = live ? streaming[i - rows.length] : rows[i];
    // A provider can interleave ordinary text between calls in the same
    // message. Leave that text visible, but keep the calls in one group.
    if (row.tool && previousBatch && previousBatch.batch.calls[0].tool?.batch === row.tool.batch) {
      previousBatch.batch.calls.push(row);
      if (row.tool.state === 'failed') previousBatch.work.failures++;
      continue;
    }
    if (row.kind !== 'thinking' && !row.tool) {
      work = undefined;
      items.push({ kind: 'message', key: `message:${offset + i}`, row, live });
      continue;
    }
    if (!work) {
      work = { kind: 'activity', key: `activity:${offset + i}`, steps: [], failures: 0 };
      items.push(work);
    }
    if (row.tool) {
      const batch: Batch = { kind: 'batch', calls: [row], key: `batch:${offset + i}` };
      previousBatch = { work, batch };
      work.lastBatch = batch;
      work.steps.push(batch);
      if (row.tool.state === 'failed') work.failures++;
    } else {
      work.latest = { kind: 'thought', key: `thought:${offset + i}`, row, live };
      work.steps.push(work.latest);
    }
  }
  return items;
}

// Compile the settled history once per commit. A streaming delta can extend
// the final activity, but it doesn't need new objects for every earlier row.
export function prepareTimeline(rows: Row[], offset = 0) {
  const history = timeline(rows, [], offset);
  const last = history.at(-1);
  return (streaming: Row[]) => {
    if (!streaming.length) return history;
    // Tool calls can straddle plain text. Keep the full grouping rule for
    // those packets rather than splitting an interleaved batch at the cut.
    if (streaming.some((r) => r.tool)) return timeline(rows, streaming, offset);
    const live = timeline([], streaming, offset + rows.length);
    const first = live[0];
    let prefix = history.length;
    if (last?.kind === 'activity' && first?.kind === 'activity') {
      live[0] = { ...last, steps: last.steps.concat(first.steps), latest: first.latest };
      prefix--;
    }
    return {
      length: prefix + live.length,
      slice: (first: number) => first >= prefix
        ? live.slice(first - prefix)
        : history.slice(first, prefix).concat(live),
    };
  };
}

export function batchLabel(calls: Row[]) {
  const names = new Map<string, number>();
  for (const { tool } of calls) {
    if (!tool) continue;
    const name = tool.name === 'mcp__codegraph__codegraph_explore' ? 'Поиск по коду' : tool.name;
    names.set(name, (names.get(name) ?? 0) + 1);
  }
  return [...names].map(([name, count]) => (count === 1 ? name : `${name} ×${count}`)).join(' · ');
}
