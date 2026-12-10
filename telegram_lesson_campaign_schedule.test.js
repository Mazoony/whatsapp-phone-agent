import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getNextTelegramLessonCampaignRunAt,
  TELEGRAM_LESSON_CAMPAIGN_TIME_ZONE,
  validateTelegramLessonCampaignRecurrence
} from './telegram_lesson_campaign_schedule.js';

test('daily campaign recurrence uses Sudan local time and chooses today only when still ahead', () => {
  const beforeSend = Date.parse('2026-12-10T10:00:00.000Z');
  const afterSend = Date.parse('2026-12-10T17:00:00.000Z');

  assert.equal(getNextTelegramLessonCampaignRunAt({
    after: beforeSend,
    frequency: 'daily',
    time: '18:00',
    timeZone: TELEGRAM_LESSON_CAMPAIGN_TIME_ZONE
  }), '2026-12-10T16:00:00.000Z');
  assert.equal(getNextTelegramLessonCampaignRunAt({
    after: afterSend,
    frequency: 'daily',
    time: '18:00',
    timeZone: TELEGRAM_LESSON_CAMPAIGN_TIME_ZONE
  }), '2026-12-11T16:00:00.000Z');
});

test('weekly campaign recurrence selects the next requested local weekday', () => {
  const nextFriday = getNextTelegramLessonCampaignRunAt({
    after: Date.parse('2026-12-10T10:00:00.000Z'),
    frequency: 'weekly',
    weekday: 5,
    time: '09:30',
    timeZone: TELEGRAM_LESSON_CAMPAIGN_TIME_ZONE
  });

  assert.equal(nextFriday, '2026-12-11T07:30:00.000Z');
});

test('weekly recurrence handles a month and year boundary', () => {
  const nextFriday = getNextTelegramLessonCampaignRunAt({
    after: Date.parse('2026-12-31T10:00:00.000Z'),
    frequency: 'weekly',
    weekday: 5,
    time: '09:30',
    timeZone: TELEGRAM_LESSON_CAMPAIGN_TIME_ZONE
  });

  assert.equal(nextFriday, '2027-01-01T07:30:00.000Z');
});

test('recurring campaign settings reject invalid frequencies, times, and weekdays', () => {
  assert.throws(() => validateTelegramLessonCampaignRecurrence({
    frequency: 'monthly',
    time: '18:00'
  }), /daily or weekly/);
  assert.throws(() => validateTelegramLessonCampaignRecurrence({
    frequency: 'daily',
    time: '25:00'
  }), /valid send time/);
  assert.throws(() => validateTelegramLessonCampaignRecurrence({
    frequency: 'weekly',
    time: '18:00',
    weekday: 7
  }), /day of the week/);
});
