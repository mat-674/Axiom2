// Pi RPC dispatches registered commands before prompt preparation. No command
// text is appended to the session. Only use documented extension APIs here.
const trigger = 'axiom-retry-v1';
const failed = (m) => m.role === 'assistant' && m.stopReason === 'error';
const internal = (m) => m.role === 'custom' && m.customType === trigger;

export default function axiomChat(pi) {
  // Only an edit rejected before Pi accepts the new prompt can be undone.
  // Never take a branch ID from the WebView or a remote client.
  let pendingEdit;
  pi.on('agent_start', () => {
    pendingEdit = undefined;
  });

  // display:false alone would still convert a custom message into a user
  // message. Drop the entire failed completion (including partial content)
  // and the empty wake-up event *before* Pi converts messages for providers.
  pi.on('context', ({ messages }) => {
    if (messages.some((m) => failed(m) || internal(m)))
      return { messages: messages.filter((m) => !failed(m) && !internal(m)) };
  });

  // Make the same omission durable on replay, retaining just the latest
  // failure for the UI until the next attempt. Pi owns automatic retry edits.
  pi.on('agent_before_settle', (event, ctx) => {
    const branch = ctx.sessionManager.getBranch();
    const last = branch.findLast(
      (e) => e.type === 'message' && ['user', 'assistant'].includes(e.message.role),
    );
    const edited = new Set(branch.filter((e) => e.type === 'context_edit').map((e) => e.targetId));
    const omit = branch.filter(
      (e) =>
        !edited.has(e.id) &&
        ((e.type === 'custom_message' && e.customType === trigger) ||
          (e.type === 'message' && e !== last && failed(e.message))),
    );
    if (omit.length)
      return {
        entries: [
          ...event.entries,
          ...omit.map(({ id }) => ({ type: 'context_edit', targetId: id, replacement: null })),
        ],
      };
  });

  pi.registerCommand('axiom-history-v1', {
    description: 'Axiom2 session control',
    async handler(args, ctx) {
      if (!ctx.isIdle() || ctx.hasPendingMessages()) throw Error('Дождитесь завершения ответа.');
      const [action, timestamp] = args.split(' ');
      const branch = ctx.sessionManager.getBranch();
      if (action === 'retry') {
        const last = branch.findLast(
          (e) => e.type === 'message' && ['user', 'assistant'].includes(e.message.role),
        );
        if (!last || !failed(last.message) || last.message.timestamp !== Number(timestamp))
          throw Error('Этот запрос больше не ожидает повтора.');
        // Unlike resubmitting the user prompt this preserves completed tool
        // calls and their results, even after reopening a session.
        pi.sendMessage({ customType: trigger, display: false, content: [] }, { triggerTurn: true });
      } else if (action === 'edit') {
        const matches = branch.filter(
          (e) =>
            e.type === 'message' && e.message.role === 'user' && e.message.timestamp === Number(timestamp),
        );
        if (matches.length !== 1) throw Error('Сообщение изменилось. Откройте чат заново.');
        // Selecting a user entry moves Pi to its parent, not the user entry.
        const target = matches[0];
        const previous = ctx.sessionManager.getLeafId();
        const result = await ctx.navigateTree(target.id, { summarize: false });
        if (result.cancelled || ctx.sessionManager.getLeafId() !== target.parentId)
          throw Error('Переключение ветки отменено.');
        pendingEdit = { timestamp, previous, parent: target.parentId };
      } else if (action === 'restore') {
        const edit = pendingEdit;
        if (!edit || edit.timestamp !== timestamp || ctx.sessionManager.getLeafId() !== edit.parent)
          throw Error('История уже изменилась.');
        pendingEdit = undefined;
        const result = await ctx.navigateTree(edit.previous, { summarize: false });
        if (result.cancelled || ctx.sessionManager.getLeafId() !== edit.previous)
          throw Error('Не удалось восстановить историю. Откройте чат заново.');
      } else throw Error('Неизвестное действие с историей.');
      // A handled RPC command can also mean an extension threw or vetoed it.
      ctx.ui.setStatus('axiom-history-v1', args);
    },
  });
}
