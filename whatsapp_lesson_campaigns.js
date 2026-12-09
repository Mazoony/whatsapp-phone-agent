export const MAX_LESSON_CAMPAIGN_LESSONS = 5;
export const MAX_LESSON_CAMPAIGN_RECIPIENTS = 500;

function getStartingLessonIndex(student, lessons) {
  const progress = student.progress || {};
  if (progress.status === 'completed' &&
      !progress.currentLessonId &&
      !progress.completedLessonIds?.length) {
    return null;
  }

  if (progress.currentLessonId) {
    const currentIndex = lessons.findIndex(lesson => lesson.id === progress.currentLessonId);
    return currentIndex < 0 ? null : currentIndex + 1;
  }

  const completedIndexes = (progress.completedLessonIds || [])
    .map(lessonId => lessons.findIndex(lesson => lesson.id === lessonId))
    .filter(index => index >= 0);
  return completedIndexes.length ? Math.max(...completedIndexes) + 1 : 0;
}

function validateLessonIds(lessonIds, lessons) {
  if (!Array.isArray(lessonIds) ||
      lessonIds.length < 1 ||
      lessonIds.length > MAX_LESSON_CAMPAIGN_LESSONS ||
      lessonIds.some(id => typeof id !== 'string') ||
      new Set(lessonIds).size !== lessonIds.length) {
    throw new Error(`Select between 1 and ${MAX_LESSON_CAMPAIGN_LESSONS} unique lessons.`);
  }

  const indexes = lessonIds.map(id => lessons.findIndex(lesson => lesson.id === id));
  if (indexes.some(index => index < 0) ||
      indexes.some((index, position) => position > 0 && index !== indexes[position - 1] + 1)) {
    throw new Error('Selected lessons must be consecutive and in curriculum order.');
  }
  return indexes;
}

export function resolveLessonCampaignPlans({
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
       lessonCount > MAX_LESSON_CAMPAIGN_LESSONS)) {
    throw new Error(`Choose between 1 and ${MAX_LESSON_CAMPAIGN_LESSONS} next lessons.`);
  }

  const plans = [];
  const excluded = [];
  for (const student of students) {
    const progress = student.progress || {};
    if (student.gradeKey !== gradeKey || (progress.grade && progress.grade !== gradeKey)) {
      excluded.push({ jid: student.jid, name: student.name, reason: 'Different grade.' });
      continue;
    }
    if (progress.lessonCampaign?.pendingLessonIds?.length) {
      excluded.push({ jid: student.jid, name: student.name, reason: 'A lesson campaign is already in progress.' });
      continue;
    }

    const startIndex = getStartingLessonIndex(student, lessons);
    if (startIndex === null || startIndex >= lessons.length) {
      excluded.push({ jid: student.jid, name: student.name, reason: 'No next lesson is available.' });
      continue;
    }

    const indexes = mode === 'selected'
      ? fixedIndexes
      : Array.from({ length: lessonCount }, (_, index) => startIndex + index);
    const expectedFirstIndex = startIndex;
    if (indexes[0] !== expectedFirstIndex) {
      excluded.push({
        jid: student.jid,
        name: student.name,
        reason: indexes[0] < expectedFirstIndex
          ? 'Selected lessons are already reached in this student’s progress.'
          : `The student must receive ${lessons[expectedFirstIndex]?.title || 'the next lesson'} first.`
      });
      continue;
    }
    if (indexes.some(index => !lessons[index])) {
      excluded.push({ jid: student.jid, name: student.name, reason: 'Not enough lessons remain in the curriculum.' });
      continue;
    }
    const selectedLessons = indexes.map(index => lessons[index]);
    if (selectedLessons.some(lesson => lesson.ready !== true)) {
      excluded.push({ jid: student.jid, name: student.name, reason: 'A selected lesson is missing a video or exercise answer key.' });
      continue;
    }

    plans.push({
      jid: student.jid,
      phoneNumber: student.phoneNumber,
      name: student.name,
      gradeKey,
      lessonIds: selectedLessons.map(lesson => lesson.id),
      expectedCurrentLessonId: progress.currentLessonId || null,
      expectedProgressStatus: progress.status || null
    });
  }

  return { plans, excluded };
}
