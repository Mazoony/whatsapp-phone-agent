export const TELEGRAM_LESSON_CAMPAIGN_TIME_ZONE = 'Africa/Khartoum';

function getZonedParts(timestamp, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date(timestamp));
  return Object.fromEntries(parts
    .filter(part => part.type !== 'literal')
    .map(part => [part.type, part.value]));
}

function localDateTimeToTimestamp(year, month, day, hour, minute, timeZone) {
  const desiredUtc = Date.UTC(year, month - 1, day, hour, minute);
  let timestamp = desiredUtc;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const parts = getZonedParts(timestamp, timeZone);
    const representedUtc = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute)
    );
    timestamp += desiredUtc - representedUtc;
  }
  const actual = getZonedParts(timestamp, timeZone);
  if (Number(actual.year) !== year ||
      Number(actual.month) !== month ||
      Number(actual.day) !== day ||
      Number(actual.hour) !== hour ||
      Number(actual.minute) !== minute) {
    throw new Error('The selected local schedule time does not exist.');
  }
  return timestamp;
}

export function validateTelegramLessonCampaignRecurrence({
  frequency,
  time,
  weekday
}) {
  if (frequency !== 'daily' && frequency !== 'weekly') {
    throw new Error('Choose a daily or weekly recurrence.');
  }
  if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    throw new Error('Choose a valid send time in 24-hour HH:MM format.');
  }
  if (frequency === 'weekly' &&
      (!Number.isInteger(weekday) || weekday < 0 || weekday > 6)) {
    throw new Error('Choose a day of the week for weekly recurrence.');
  }
  return { frequency, time, weekday: frequency === 'weekly' ? weekday : null };
}

export function getNextTelegramLessonCampaignRunAt({
  after = Date.now(),
  frequency,
  time,
  weekday,
  timeZone = TELEGRAM_LESSON_CAMPAIGN_TIME_ZONE
}) {
  const recurrence = validateTelegramLessonCampaignRecurrence({
    frequency,
    time,
    weekday
  });
  const timestamp = after instanceof Date ? after.getTime() : Number(after);
  if (!Number.isFinite(timestamp)) throw new Error('Schedule reference time is invalid.');
  const current = getZonedParts(timestamp, timeZone);
  const [hour, minute] = recurrence.time.split(':').map(Number);
  const localToday = Date.UTC(
    Number(current.year),
    Number(current.month) - 1,
    Number(current.day)
  );
  const currentWeekday = new Date(localToday).getUTCDay();
  let daysToAdd = recurrence.frequency === 'daily'
    ? 0
    : (recurrence.weekday - currentWeekday + 7) % 7;
  const candidateDate = new Date(localToday + daysToAdd * 24 * 60 * 60 * 1000);
  let candidate = localDateTimeToTimestamp(
    candidateDate.getUTCFullYear(),
    candidateDate.getUTCMonth() + 1,
    candidateDate.getUTCDate(),
    hour,
    minute,
    timeZone
  );
  if (candidate <= timestamp) {
    daysToAdd += recurrence.frequency === 'daily' ? 1 : 7;
    const nextDate = new Date(localToday + daysToAdd * 24 * 60 * 60 * 1000);
    candidate = localDateTimeToTimestamp(
      nextDate.getUTCFullYear(),
      nextDate.getUTCMonth() + 1,
      nextDate.getUTCDate(),
      hour,
      minute,
      timeZone
    );
  }
  return new Date(candidate).toISOString();
}
