import type { Directory } from './device-protocol.ts';

type Project = Directory[number];
type Entry = Project['chats'][number];

// A project can contain thousands of disk sessions before the next project's
// first live conversation. Don't flatten or sort the whole directory for six rows.
export function quickChats(projects: Directory, last: string, limit = 6) {
  const result: { project: Project; chat: Entry }[] = [];
  const seen = new Set<Entry>();
  function add(project: Project, chat: Entry) {
    if (seen.has(chat)) return;
    seen.add(chat);
    result.push({ project, chat });
  }
  // Both directory formats send live IDs before file-only sessions.
  const active = [];
  for (const project of projects) {
    for (const chat of project.chats) {
      if (!chat.id) break;
      if (chat.id === last) add(project, chat);
      if (chat.indicator && active.length < limit) active.push({ project, chat });
    }
  }
  for (const { project, chat } of active) {
    if (result.length >= limit) break;
    add(project, chat);
  }
  for (let i = 0; i < limit; i++) {
    let found = false;
    for (const project of projects) {
      if (result.length >= limit) return result;
      const chat = project.chats[i];
      if (!chat) continue;
      found = true;
      add(project, chat);
    }
    if (!found) break;
  }
  return result;
}
