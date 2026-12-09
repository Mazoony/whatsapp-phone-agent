export const MAX_TELEGRAM_LESSON_CAMPAIGN_LESSONS = 5;
export const MAX_TELEGRAM_LESSON_CAMPAIGN_RECIPIENTS = 500;

function getStartingLessonIndex(progress, lessons) {
  if (progress.currentLessonId) {
    const currentIndex = lessons.findIndex(lesson => lesson.id === progress.currentLessonId);
    return currentIndex < 0 ? null : currentIndex + 1;
  }
  if (Number.isInteger(progress.currentLessonIndex) && progress.currentLessonIndex >= 0) {
    return progress.currentLessonIndex + 1;
  }
  const completedIndexes = (Array.isArray(progress.completedLessonIds)
    ? progress.completedLessonIds
    : [])
    .map(lessonId => lessons.findIndex(lesson => lesson.id === lessonId))
    .filter(index => index >= 0);
  return completedIndexes.length ? Math.max(...completedIndexes) + 1 : 0;
}

function validateLessonIds(lessonIds, lessons) {
  if (!Array.isArray(lessonIds) ||
      lessonIds.length < 1 ||
      lessonIds.length > MAX_TELEGRAM_LESSON_CAMPAIGN_LESSONS ||
      lessonIds.some(id => typeof id !== 'string') ||
      new Set(lessonIds).size !== lessonIds.length) {
    throw new Error(
      `Select between 1 and ${MAX_TELEGRAM_LESSON_CAMPAIGN_LESSONS} unique lessons.`
    );
  }

  const indexes = lessonIds.map(id => lessons.findIndex(lesson => lesson.id === id));
  if (indexes.some(index => index < 0) ||
      indexes.some((index, position) => position > 0 && index !== indexes[position - 1] + 1)) {
    throw new Error('Selected lessons must be consecutive and in curriculum order.');
  }
  return indexes;
}

function hasActiveTelegramTask(progress) {
  const activeStatuses = new Set(['awaiting_task', 'awaiting_reattempt']);
  return activeStatuses.has(progress.status) ||
    Object.values(progress.telegramLessonTracks || {}).some(track =>
      activeStatuses.has(track?.status));
}

export function resolveTelegramLessonCampaignPlans({
  students,
  gradeKey,
  lessonsByGrade,
  mode,
  lessonIds,
  lessonCount
}) {
  if (typeof gradeKey !== 'string' || !gradeKey.trim()) {
    throw new Error('Choose a student grade.');
  }
  const lessons = lessonsByGrade?.[gradeKey];
  if (!Array.isArray(lessons) || lessons.length === 0) {
    throw new Error('The selected grade has no sequential lessons.');
  }

  let fixedIndexes = null;
  if (mode === 'selected') {
    fixedIndexes = validateLessonIds(lessonIds, lessons);
  } else if (mode !== 'next') {
    throw new Error('Choose specific lessons or the next lessons.');
  }
  if (mode === 'next' &&
      (!Number.isInteger(lessonCount) ||
       lessonCount < 1 ||
       lessonCount > MAX_TELEGRAM_LESSON_CAMPAIGN_LESSONS)) {
    throw new Error(
      `Choose between 1 and ${MAX_TELEGRAM_LESSON_CAMPAIGN_LESSONS} next lessons.`
    );
  }

  const plans = [];
  const excluded = [];
  for (const student of students) {
    const progress = student.progress || {};
    const exclude = reason => excluded.push({
      jid: student.jid,
      name: student.name,
      reason
    });

    if (student.gradeKey !== gradeKey || (progress.grade && progress.grade !== gradeKey)) {
      exclude('Different grade.');
      continue;
    }
    if (!student.privateChatId) {
      exclude('Student has not started a private chat with the bot.');
      continue;
    }
    if (student.botBlocked) {
      exclude('Student blocked the bot.');
      continue;
    }
    if (progress.telegramLessonCampaign?.pendingLessonIds?.length) {
      exclude('A lesson campaign is already in progress.');
      continue;
    }
    if (hasActiveTelegramTask(progress)) {
      exclude('A lesson exercise is already underway.');
      continue;
    }

    const startIndex = getStartingLessonIndex(progress, lessons);
    if (startIndex === null || startIndex >= lessons.length) {
      exclude('No next lesson is available.');
      continue;
    }

    const indexes = mode === 'selected'
      ? fixedIndexes
      : Array.from({ length: lessonCount }, (_, index) => startIndex + index);
    if (indexes[0] !== startIndex) {
      exclude(indexes[0] < startIndex
        ? 'Selected lessons are already reached in this student’s progress.'
        : `The student must receive ${lessons[startIndex]?.title || 'the next lesson'} first.`);
      continue;
    }
    if (indexes.some(index => !lessons[index])) {
      exclude('Not enough lessons remain in the curriculum.');
      continue;
    }
    const selectedLessons = indexes.map(index => lessons[index]);
    if (selectedLessons.some(lesson => lesson.ready !== true)) {
      exclude('A selected lesson is missing a video or exercise answer key.');
      continue;
    }

    plans.push({
      jid: student.jid,
      name: student.name,
      gradeKey,
      privateChatId: String(student.privateChatId),
      lessonIds: selectedLessons.map(lesson => lesson.id),
      expectedCurrentLessonId: progress.currentLessonId || null,
      expectedCurrentLessonIndex: Number.isInteger(progress.currentLessonIndex)
        ? progress.currentLessonIndex
        : null,
      expectedCompletedLessonIds: Array.isArray(progress.completedLessonIds)
        ? [...progress.completedLessonIds]
        : [],
      expectedProgressStatus: progress.status || null,
      expectedActiveTelegramTrack: progress.activeTelegramTrack || null
    });
  }

  return { plans, excluded };
}
