import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_LESSON_CAMPAIGN_LESSONS,
  resolveLessonCampaignPlans
} from './whatsapp_lesson_campaigns.js';

const gradeKey = 'grade_3_secondary';
const lessonsByGrade = {
  [gradeKey]: Array.from({ length: 6 }, (_, index) => ({
    id: `lesson_${index + 1}`,
    title: `Lesson ${index + 1}`,
    ready: true
  }))
};

function student(jid, progress = {}) {
  return {
    jid,
    name: jid,
    phoneNumber: jid.split('@')[0],
    gradeKey,
    progress: { grade: gradeKey, ...progress }
  };
}

test('plans specific consecutive lessons for students at the matching point', () => {
  const result = resolveLessonCampaignPlans({
    students: [student('new@s.whatsapp.net'), student('current@s.whatsapp.net', {
      currentLessonId: 'lesson_2',
      status: 'awaiting_task'
    })],
    gradeKey,
    lessonsByGrade,
    mode: 'selected',
    lessonIds: ['lesson_1', 'lesson_2']
  });

  assert.deepEqual(result.plans.map(plan => plan.jid), ['new@s.whatsapp.net']);
  assert.deepEqual(result.plans[0].lessonIds, ['lesson_1', 'lesson_2']);
  assert.equal(result.excluded[0].reason, 'Selected lessons are already reached in this student’s progress.');
});

test('plans each student’s next N lessons after their current assignment', () => {
  const result = resolveLessonCampaignPlans({
    students: [
      student('new@s.whatsapp.net'),
      student('active@s.whatsapp.net', {
        currentLessonId: 'lesson_2',
        status: 'awaiting_task'
      })
    ],
    gradeKey,
    lessonsByGrade,
    mode: 'next',
    lessonCount: 2
  });

  assert.deepEqual(result.plans.map(plan => plan.lessonIds), [
    ['lesson_1', 'lesson_2'],
    ['lesson_3', 'lesson_4']
  ]);
});

test('continues past completed lessons but excludes students at the end of the curriculum', () => {
  const result = resolveLessonCampaignPlans({
    students: [
      student('video-only@s.whatsapp.net', {
        currentLessonId: 'lesson_1',
        completedLessonIds: ['lesson_1'],
        status: 'completed'
      }),
      student('finished@s.whatsapp.net', {
        currentLessonId: 'lesson_6',
        completedLessonIds: ['lesson_1', 'lesson_2', 'lesson_3', 'lesson_4', 'lesson_5', 'lesson_6'],
        status: 'completed'
      })
    ],
    gradeKey,
    lessonsByGrade,
    mode: 'next',
    lessonCount: 1
  });

  assert.deepEqual(result.plans.map(plan => plan.lessonIds), [['lesson_2']]);
  assert.equal(result.excluded[0].reason, 'No next lesson is available.');
});

test('excludes a student with a pending campaign or an unavailable lesson', () => {
  const notReadyLessons = {
    [gradeKey]: lessonsByGrade[gradeKey].map((lesson, index) =>
      index === 1 ? { ...lesson, ready: false } : lesson)
  };
  const result = resolveLessonCampaignPlans({
    students: [
      student('queued@s.whatsapp.net', {
        lessonCampaign: { pendingLessonIds: ['lesson_2'] }
      }),
      student('missing-content@s.whatsapp.net')
    ],
    gradeKey,
    lessonsByGrade: notReadyLessons,
    mode: 'next',
    lessonCount: 2
  });

  assert.equal(result.plans.length, 0);
  assert.match(result.excluded[0].reason, /campaign is already in progress/);
  assert.match(result.excluded[1].reason, /missing a video or exercise answer key/);
});

test('rejects non-consecutive lessons and oversized lesson batches', () => {
  assert.throws(() => resolveLessonCampaignPlans({
    students: [],
    gradeKey,
    lessonsByGrade,
    mode: 'selected',
    lessonIds: ['lesson_1', 'lesson_3']
  }), /consecutive/);

  assert.throws(() => resolveLessonCampaignPlans({
    students: [],
    gradeKey,
    lessonsByGrade,
    mode: 'next',
    lessonCount: MAX_LESSON_CAMPAIGN_LESSONS + 1
  }), /Choose between/);
});
