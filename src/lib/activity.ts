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
export function timeline(rows: Row[], streaming: Row[]): Item[] {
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
      items.push({ kind: 'message', key: `message:${i}`, row, live });
      continue;
    }
    if (!work) {
      work = { kind: 'activity', key: `activity:${i}`, steps: [], failures: 0 };
      items.push(work);
    }
    if (row.tool) {
      const batch: Batch = { kind: 'batch', calls: [row], key: `batch:${i}` };
      previousBatch = { work, batch };
      work.lastBatch = batch;
      work.steps.push(batch);
      if (row.tool.state === 'failed') work.failures++;
    } else {
      work.latest = { kind: 'thought', key: `thought:${i}`, row, live };
      work.steps.push(work.latest);
    }
  }
  return items;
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
