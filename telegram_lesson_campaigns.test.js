import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_TELEGRAM_LESSON_CAMPAIGN_LESSONS,
  resolveTelegramLessonCampaignPlans
} from './telegram_lesson_campaigns.js';

const gradeKey = 'grade_3_secondary';
const lessonsByGrade = {
  [gradeKey]: Array.from({ length: 6 }, (_, index) => ({
    id: `lesson_${index + 1}`,
    title: `Lesson ${index + 1}`,
    ready: true
  }))
};

function student(jid, progress = {}, options = {}) {
  return {
    jid,
    name: jid,
    gradeKey,
    privateChatId: options.privateChatId ?? '100',
    botBlocked: options.botBlocked || false,
    progress: { grade: gradeKey, ...progress }
  };
}

test('plans next lessons separately from each Telegram student’s progress', () => {
  const result = resolveTelegramLessonCampaignPlans({
    students: [
      student('telegram:-100:1'),
      student('telegram:-100:2', {
        currentLessonId: 'lesson_2',
        status: 'awaiting_content'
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

test('excludes active exercises, unavailable private chats, and blocked recipients', () => {
  const result = resolveTelegramLessonCampaignPlans({
    students: [
      student('telegram:-100:1', { status: 'awaiting_task' }),
      student('telegram:-100:2', {}, { privateChatId: '' }),
      student('telegram:-100:3', {}, { botBlocked: true }),
      student('telegram:-100:4')
    ],
    gradeKey,
    lessonsByGrade,
    mode: 'next',
    lessonCount: 1
  });

  assert.deepEqual(result.plans.map(plan => plan.jid), ['telegram:-100:4']);
  assert.match(result.excluded[0].reason, /exercise is already underway/);
  assert.match(result.excluded[1].reason, /private chat/);
  assert.match(result.excluded[2].reason, /blocked the bot/);
});

test('requires a selected lesson sequence to start at each student’s next lesson', () => {
  const result = resolveTelegramLessonCampaignPlans({
    students: [
      student('telegram:-100:1', {
        currentLessonId: 'lesson_2',
        status: 'awaiting_content'
      })
    ],
    gradeKey,
    lessonsByGrade,
    mode: 'selected',
    lessonIds: ['lesson_1', 'lesson_2']
  });

  assert.equal(result.plans.length, 0);
  assert.match(result.excluded[0].reason, /already reached/);
  assert.throws(() => resolveTelegramLessonCampaignPlans({
    students: [],
    gradeKey,
    lessonsByGrade,
    mode: 'next',
    lessonCount: MAX_TELEGRAM_LESSON_CAMPAIGN_LESSONS + 1
  }), /Choose between/);
});
