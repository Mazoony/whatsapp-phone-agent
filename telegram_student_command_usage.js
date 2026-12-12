export const TELEGRAM_STUDENT_COMMANDS = Object.freeze([
  { command: '/start', description: 'Open course and track options' },
  { command: '/help', description: 'Show student help' },
  { command: '/lesson', description: 'Request the current Grammar lesson' },
  { command: '/grammar', description: 'Choose Grammar lessons' },
  { command: '/spine', description: 'Choose SPINE lessons' },
  { command: '/literature', description: 'Choose Literature lessons' },
  { command: '/repeat', description: 'Resend the active lesson' },
  { command: '/previous', description: 'Open the previous lesson' },
  { command: '/next', description: 'Open the next lesson' },
  { command: '/payment', description: 'Check payment status' },
  { command: '/paystatus', description: 'Check payment status (alias)' },
  { command: '/paid', description: 'Report a payment' },
  { command: '/goal', description: 'Set or check a weekly lesson goal' },
  { command: '/goal_off', description: 'Turn off the weekly goal summary' },
  { command: '/reminder', description: 'Set or check a daily reminder' },
  { command: '/reminder_off', description: 'Turn off the daily reminder' },
  { command: '/announcements_on', description: 'Opt in to private announcements' },
  { command: '/announcements_off', description: 'Opt out of private announcements' },
  { command: '/broadcasts_on', description: 'Opt in to private announcements (alias)' },
  { command: '/broadcasts_off', description: 'Opt out of private announcements (alias)' },
  { command: '/celebrations_on', description: 'Legacy celebration preference command' },
  { command: '/celebrations_off', description: 'Legacy celebration preference command' },
  { command: '/<number>', description: 'Request a numbered Grammar lesson' }
]);

const commandNames = new Set(TELEGRAM_STUDENT_COMMANDS.map(({ command }) =>
  command === '/<number>' ? 'numbered_lesson' : command.slice(1)));

export function getTelegramStudentCommandName(text) {
  if (typeof text !== 'string') return null;
  const match = /^\/([a-z0-9_]+)(?:@[a-z0-9_]+)?(?:\s|$)/i.exec(text.trim());
  if (!match) return null;
  const commandName = /^\d+$/.test(match[1])
    ? 'numbered_lesson'
    : match[1].toLowerCase();
  return commandNames.has(commandName) ? commandName : null;
}

export function recordTelegramStudentCommandUsage(state, commandName) {
  if (!commandNames.has(commandName)) return;
  if (!state.telegramCommandUsage ||
      typeof state.telegramCommandUsage !== 'object' ||
      Array.isArray(state.telegramCommandUsage)) {
    state.telegramCommandUsage = {};
  }
  const previousCount = state.telegramCommandUsage[commandName];
  state.telegramCommandUsage[commandName] =
    Number.isSafeInteger(previousCount) && previousCount >= 0
      ? previousCount + 1
      : 1;
}

export function summarizeTelegramStudentCommandUsage(progress) {
  const counts = new Map(TELEGRAM_STUDENT_COMMANDS.map(({ command }) => [
    command === '/<number>' ? 'numbered_lesson' : command.slice(1),
    { uses: 0, students: new Set() }
  ]));
  for (const [studentKey, state] of Object.entries(progress || {})) {
    if (!state || typeof state !== 'object' || Array.isArray(state)) continue;
    const studentIdentity = state.telegramUserId === undefined ||
        state.telegramUserId === null
      ? studentKey
      : String(state.telegramUserId);
    for (const [commandName, count] of Object.entries(state.telegramCommandUsage || {})) {
      const summary = counts.get(commandName);
      if (!summary || !Number.isSafeInteger(count) || count < 0) continue;
      summary.uses += count;
      if (count > 0) summary.students.add(studentIdentity);
    }
  }
  const commands = TELEGRAM_STUDENT_COMMANDS.map(({ command, description }) => {
    const commandName = command === '/<number>' ? 'numbered_lesson' : command.slice(1);
    const summary = counts.get(commandName);
    return {
      command,
      description,
      uses: summary.uses,
      students: summary.students.size
    };
  });
  return {
    totalUses: commands.reduce((total, item) => total + item.uses, 0),
    commands
  };
}
