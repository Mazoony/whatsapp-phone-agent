import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  loadTelegramUpdateOffset,
  saveTelegramUpdateOffset,
  startTelegramPolling,
  TelegramBotApi,
  TelegramLessonAgent
} from './telegram_agent.js';
import { LessonSkipQueue } from './lesson_skip_queue.js';
import { createTelegramStudentGenderStore } from './telegram_student_gender_store.js';
import { createStudentPaymentLedger } from './student_payment_ledger.js';
import { isTelegramPrivateChatBlocked } from './telegram_blocked_recipients.js';
import { readAgentMediaActivities, writeAgentMediaActivity } from './agent_media_activity.js';
import { enqueueAgentMediaRetry } from './agent_media_retry.js';
import {
  readTelegramUpdateQueue,
  TelegramUpdateQueue,
  setTelegramUpdateQueuePaused
} from './telegram_update_queue.js';
import {
  readTelegramAgentStatus,
  writeTelegramAgentStatus
} from './telegram_agent_status.js';
import { personalizeTelegramMessage } from './telegram_student_gender.js';
import { getStudentLocalDate } from './student_motivation.js';
import { LESSON_ANSWER_REMINDER_MESSAGE } from './lesson_answer_reminders.js';
import { evaluateStudentTask } from './task_evaluator.js';
import {
  getBotMessageSendCounts,
  listBotMessages,
  saveBotMessages
} from './bot_messages.js';

function makeTemporaryDirectory() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-agent-test-'));
}

function createFixture(t, {
  scanReceipt,
  privateChatError,
  refreshLessonsConfig,
  motivationTimeZone,
  evaluateTask,
  classGroups,
  blockedRecipientsFile,
  botMessageSendCountsFile,
  privateChatStarted = true
} = {}) {
  const directory = makeTemporaryDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const lessons = [
    {
      id: 'lesson_1',
      title: 'Lesson 1',
      videoFile: 'lesson_1.mp4',
      caption: 'Watch lesson 1',
      taskMessage: 'Answer question 1.',
      answerKey: ['answer 1']
    },
    {
      id: 'lesson_2',
      title: 'Lesson 2',
      videoFile: 'lesson_2.mp4',
      caption: 'Watch lesson 2',
      taskMessage: 'Answer question 2.',
      answerKey: ['answer 2']
    }
  ];
  for (const lesson of lessons) {
    fs.writeFileSync(path.join(directory, lesson.videoFile), Buffer.from(lesson.id));
  }
  const lessonManager = {
    lessonsConfig: {
      grade_3_secondary: { lessons },
      ...(classGroups && Object.values(classGroups).includes('grade_2_secondary')
        ? { grade_2_secondary: { lessons } }
        : {})
    },
    refreshLessonsConfig: () => refreshLessonsConfig?.(lessonManager) ?? false,
    getWelcomeSampleLesson: () => lessons[0],
    getNextSequentialLesson: (_grade, currentLessonId) => {
      const currentIndex = lessons.findIndex(lesson => lesson.id === currentLessonId);
      return currentIndex + 1 < lessons.length
        ? { status: 'ready', lessonIndex: currentIndex + 1 }
        : { status: 'completed' };
    },
    getPreviousSequentialLesson: (_grade, currentLessonId) => {
      const currentIndex = lessons.findIndex(lesson => lesson.id === currentLessonId);
      return currentIndex > 0
        ? { status: 'ready', lessonIndex: currentIndex - 1 }
        : { status: 'completed' };
    }
  };
  const sent = [];
  const privateSendAttempts = [];
  const paymentLedger = createStudentPaymentLedger(path.join(directory, 'student_payment_ledger.json'));
  const paymentReceiptImageDirectory = path.join(directory, 'payment_receipts');
  const mediaActivityFile = path.join(directory, 'telegram_agent_media_activity.json');
  const mediaRetryRequestsFile = path.join(directory, 'telegram_agent_media_retry_requests.json');
  const resolvedBotMessageSendCountsFile = botMessageSendCountsFile ||
    path.join(directory, 'bot_message_send_counts.json');
  const resolvedBlockedRecipientsFile = blockedRecipientsFile ||
    path.join(directory, 'telegram_blocked_recipients.json');
  let currentPrivateChatError = privateChatError;
  const bot = {
    sendMessage: async (chatId, text, replyToMessageId, entities) => {
      if (String(chatId) === '44') privateSendAttempts.push('message');
      if (currentPrivateChatError && String(chatId) === '44') throw currentPrivateChatError;
      sent.push({
        type: 'text',
        chatId,
        text,
        replyToMessageId,
        ...(entities ? { entities } : {})
      });
    },
    sendVideo: async (chatId, video, caption, replyToMessageId) => {
      if (String(chatId) === '44') privateSendAttempts.push('video');
      if (currentPrivateChatError && String(chatId) === '44') throw currentPrivateChatError;
      sent.push({ type: 'video', chatId, video, caption, replyToMessageId });
    },
    getFile: async fileId => ({ file_path: `receipts/${fileId}.jpg` }),
    downloadFile: async () => Buffer.from('receipt-image')
  };
  const lessonSkipQueue = new LessonSkipQueue(path.join(directory, 'lesson_skip_requests.json'));
  const agent = new TelegramLessonAgent({
    bot,
    groupId: '-100123',
    classGroups,
    lessonManager,
    evaluateTask: evaluateTask || (async (_lesson, submission, _studentName, { pendingQuestionNumbers } = {}) => {
      const correct = submission.toLowerCase() === 'correct answer';
      const answeredQuestionNumbers = pendingQuestionNumbers?.slice(0, 1) || [1];
      return {
        isTaskSubmission: true,
        allCorrect: correct,
        answeredQuestionNumbers,
        correctQuestionNumbers: correct ? answeredQuestionNumbers : [],
        incorrectAnswers: correct
          ? []
          : answeredQuestionNumbers.map(questionNumber => ({
              questionNumber,
              studentAnswer: submission,
              explanation: 'بعد الفاعل المفرد بنضيف s للفعل في المضارع البسيط.'
            }))
      };
    }),
    videoPathResolver: videoFile => path.join(directory, videoFile),
    progressFile: path.join(directory, 'telegram_progress.json'),
    botMessageSendCountsFile: resolvedBotMessageSendCountsFile,
    lessonSkipQueue,
    mediaActivityFile,
    mediaRetryRequestsFile,
    blockedRecipientsFile: resolvedBlockedRecipientsFile,
    botMessageSendCountsFile: resolvedBotMessageSendCountsFile,
    paymentLedger,
    paymentReceiptImageDirectory,
    ...(motivationTimeZone ? { motivationTimeZone } : {}),
    ...(scanReceipt ? { scanReceipt } : {}),
    logger: { info() {}, error() {} }
  });
  if (privateChatStarted) {
    agent.progress['telegram:-100123:44'] = {
      grade: 'grade_3_secondary',
      status: 'awaiting_content',
      telegramChatId: '-100123',
      telegramUserId: 44,
      telegramPrivateChatId: '44'
    };
    agent.saveProgress();
  }
  return {
    agent,
    bot,
    directory,
    lessonManager,
    lessonSkipQueue,
    mediaActivityFile,
    mediaRetryRequestsFile,
    blockedRecipientsFile: resolvedBlockedRecipientsFile,
    paymentLedger,
    paymentReceiptImageDirectory,
    privateSendAttempts,
    sent,
    setPrivateChatError: error => {
      currentPrivateChatError = error;
    }
  };
}

test('Telegram skips future private sends after the bot is blocked by a student', async t => {
  const { agent, blockedRecipientsFile, privateSendAttempts, setPrivateChatError } = createFixture(t, {
    privateChatError: new Error('Telegram sendMessage failed: Forbidden: bot was blocked by the user')
  });

  await assert.rejects(
    agent.bot.sendMessage('44', 'first message'),
    /bot was blocked by the user/
  );
  assert.equal(isTelegramPrivateChatBlocked('44', blockedRecipientsFile), true);

  setPrivateChatError(null);
  await assert.rejects(agent.bot.sendMessage('44', 'later message'), /previously blocked/);
  await assert.rejects(
    agent.bot.sendVideo('44', Buffer.from('video'), 'lesson'),
    /previously blocked/
  );
  assert.deepEqual(privateSendAttempts, ['message']);

  await agent.handleUpdate(privateUpdate({ text: '/start' }));
  assert.equal(isTelegramPrivateChatBlocked('44', blockedRecipientsFile), false);
  assert.deepEqual(privateSendAttempts, ['message', 'message']);
});

test('Telegram does not block recipients for unrelated upload errors', async t => {
  const { agent, blockedRecipientsFile, privateSendAttempts, setPrivateChatError } = createFixture(t, {
    privateChatError: new Error(
      'Telegram sendVideo request failed before a response was received (EPERM).'
    )
  });

  await assert.rejects(agent.bot.sendVideo('44', Buffer.from('video'), 'lesson'), /EPERM/);
  assert.equal(isTelegramPrivateChatBlocked('44', blockedRecipientsFile), false);

  setPrivateChatError(null);
  await agent.bot.sendMessage('44', 'message after upload error');
  assert.deepEqual(privateSendAttempts, ['video', 'message']);
});

function markPrivateChatStarted(agent, userId, chatId = -100123, grade = 'grade_3_secondary') {
  const studentKey = `telegram:${chatId}:${userId}`;
  agent.progress[studentKey] = {
    ...agent.progress[studentKey],
    grade,
    telegramChatId: String(chatId),
    telegramUserId: userId,
    telegramPrivateChatId: String(userId)
  };
  agent.saveProgress();
}

function groupUpdate({
  updateId = 1,
  chatId = -100123,
  userId = 44,
  text,
  messageId = 7,
  chatType = 'supergroup',
  isBot = false
}) {
  return {
    update_id: updateId,
    message: {
      message_id: messageId,
      chat: { id: chatId, type: chatType },
      from: { id: userId, first_name: `Student ${userId}`, is_bot: isBot },
      text
    }
  };
}

let nextPrivateMessageId = 100;

function privateUpdate({
  userId = 44,
  text,
  messageId = nextPrivateMessageId++,
  chatId = userId,
  username
} = {}) {
  return {
    message: {
      message_id: messageId,
      chat: { id: chatId, type: 'private' },
      from: {
        id: userId,
        first_name: `Student ${userId}`,
        ...(username ? { username } : {})
      },
      text
    }
  };
}

function getSentMessagesTo(sent, chatId) {
  return sent.filter(message => String(message.chatId) === String(chatId));
}

test('Telegram group /lesson sends track options privately without changing lesson progress', async t => {
  const { agent, sent } = createFixture(t);
  const studentKey = 'telegram:-100123:44';
  const student = agent.progress[studentKey];
  student.status = 'awaiting_task';
  student.currentLessonId = 'lesson_1';
  student.activeTelegramTrack = 'literature';
  student.correctQuestionNumbers = [1];
  agent.saveProgress();

  await agent.handleUpdate(groupUpdate({ text: '/lesson@eSchoolsdBot', messageId: 17 }));
  assert.deepEqual(sent.map(message => message.type), ['text', 'text']);
  assert.equal(sent[0].chatId, '44');
  assert.match(sent[0].text, /\/spine/);
  assert.match(sent[0].text, /\/grammar/);
  assert.match(sent[0].text, /\/literature/);
  assert.equal(sent[1].chatId, '-100123');
  assert.match(sent[1].text, /خيارات المسارات في الخاص/);
  assert.equal(sent[1].replyToMessageId, 17);
  const updatedStudent = agent.progress[studentKey];
  assert.equal(updatedStudent.currentLessonId, 'lesson_1');
  assert.equal(updatedStudent.status, 'awaiting_task');
  assert.equal(updatedStudent.activeTelegramTrack, 'literature');
  assert.deepEqual(updatedStudent.correctQuestionNumbers, [1]);
  assert.equal(updatedStudent.telegramAnnouncementsOptIn, true);

  await agent.handleUpdate(groupUpdate({ text: '/lesson', messageId: 18 }));
  assert.equal(sent.filter(message => message.chatId === '44').length, 1);
  assert.match(sent.at(-1).text, /المحادثة هناك/);
});

test('Telegram starts the Grammar track with /grammar', async t => {
  const { agent, sent } = createFixture(t);
  const studentKey = 'telegram:-100123:44';

  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  assert.equal(sent.filter(message => message.type === 'video').length, 1);
  assert.equal(agent.progress[studentKey].currentLessonId, 'lesson_1');
});

test('Telegram routes each configured class group to its grade and keeps student progress separate', async t => {
  const { agent, sent } = createFixture(t, {
    classGroups: { '-100456': 'grade_2_secondary' }
  });

  await agent.handleUpdate(groupUpdate({
    chatId: -100123,
    userId: 55,
    text: '/grammar'
  }));
  await agent.handleUpdate(groupUpdate({
    chatId: -100456,
    userId: 55,
    text: '/grammar'
  }));

  assert.equal(agent.progress['telegram:-100456:55'].grade, 'grade_2_secondary');
  assert.equal(agent.progress['telegram:-100123:55'].grade, 'grade_3_secondary');
  assert.ok(sent.some(message => message.chatId === '-100456'));
  assert.ok(sent.some(message => message.chatId === '-100123'));

  const secondaryStudent = agent.findTelegramStudent(55);
  assert.equal(secondaryStudent[0], 'telegram:-100456:55');
  assert.equal(secondaryStudent[1].grade, 'grade_2_secondary');
});

test('Telegram exposes separate literature and spine lesson tracks without changing grammar progress', async t => {
  const { agent, directory, lessonManager, sent } = createFixture(t);
  const lessons = lessonManager.lessonsConfig.grade_3_secondary;
  const literatureLesson = {
    id: 'chapter_1',
    title: 'Chapter One',
    videoFile: 'chapter_1.mp4',
    caption: 'Chapter One',
    taskMessage: 'Answer the chapter question.',
    answerKey: ['correct answer']
  };
  const spineLesson = {
    id: 'spine_1',
    title: 'Spine Lesson One',
    videoFile: 'spine_1.mp4',
    caption: 'Spine Lesson One',
    taskMessage: 'Answer the spine question.',
    answerKey: ['correct answer']
  };
  const secondLiteratureLesson = {
    ...literatureLesson,
    id: 'chapter_2',
    title: 'Chapter Two',
    videoFile: 'chapter_2.mp4',
    caption: 'Chapter Two'
  };
  const secondSpineLesson = {
    ...spineLesson,
    id: 'spine_2',
    title: 'Spine Lesson Two',
    videoFile: 'spine_2.mp4'
  };
  const videoOnlyLesson = {
    id: 'video_only',
    title: 'Video Only',
    videoFile: 'video_only.mp4',
    hasExercise: false
  };
  fs.writeFileSync(path.join(directory, literatureLesson.videoFile), 'literature');
  fs.writeFileSync(path.join(directory, secondLiteratureLesson.videoFile), 'literature 2');
  fs.writeFileSync(path.join(directory, spineLesson.videoFile), 'spine');
  fs.writeFileSync(path.join(directory, secondSpineLesson.videoFile), 'spine 2');
  fs.writeFileSync(path.join(directory, videoOnlyLesson.videoFile), 'video-only');
  lessons.collections = {
    treasure_island: {
      title: 'Treasure Island',
      lessons: [literatureLesson, videoOnlyLesson, secondLiteratureLesson]
    }
  };
  lessons.standaloneLessons = [spineLesson, videoOnlyLesson, secondSpineLesson];

  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  const privateMessages = () => getSentMessagesTo(sent, '44');
  const studentKey = 'telegram:-100123:44';
  const grammarLessonId = agent.progress[studentKey].currentLessonId;
  assert.equal(grammarLessonId, 'lesson_1');
  assert.equal(agent.progress[studentKey].activeTelegramTrack, 'grammar');
  await agent.handleUpdate(groupUpdate({ text: '/literature' }));
  assert.equal(privateMessages().at(-2).type, 'video');
  assert.equal(privateMessages().at(-2).video.toString(), 'literature');
  assert.equal(sent.at(-1).text, 'تمام، بعت ليك الدرس في الخاص. كل التوفيق يا رب!');
  assert.doesNotMatch(sent.map(message => message.text || '').join('\n'), /اختار درس من Treasure Island/);
  assert.equal(privateMessages().at(-1).text, literatureLesson.taskMessage);
  assert.equal(agent.progress[studentKey].activeTelegramTrack, 'literature');
  assert.equal(agent.progress[studentKey].currentLessonId, grammarLessonId);
  assert.equal(agent.progress[studentKey].status, 'awaiting_task');

  await agent.handleUpdate(privateUpdate({ text: '/lesson' }));
  assert.match(sent.at(-1).text, /\/repeat/);
  assert.equal(sent.filter(message => message.type === 'video').length, 2);
  assert.equal(agent.progress[studentKey].activeTelegramTrack, 'grammar');
  assert.equal(agent.progress[studentKey].telegramLessonTracks.literature.activeLessonId, 'chapter_1');
  assert.equal(agent.progress[studentKey].telegramLessonTracks.literature.status, 'awaiting_task');
  await agent.handleUpdate(privateUpdate({ text: '/literature' }));
  assert.match(sent.at(-1).text, /منتظر إجابتك/);
  assert.equal(sent.filter(message => message.type === 'video').length, 2);
  assert.equal(agent.progress[studentKey].activeTelegramTrack, 'literature');
  await agent.handleUpdate(privateUpdate({ text: '/repeat' }));
  assert.equal(privateMessages().at(-2).video.toString(), 'literature');
  assert.equal(privateMessages().at(-1).text, literatureLesson.taskMessage);

  await agent.handleUpdate(privateUpdate({ text: 'correct answer' }));
  assert.equal(agent.progress[studentKey].telegramLessonTracks.literature.activeLessonId, 'chapter_2');
  assert.equal(privateMessages().at(-2).video.toString(), 'literature 2');
  assert.equal(privateMessages().at(-1).text, secondLiteratureLesson.taskMessage);

  await agent.handleUpdate(privateUpdate({ text: '/spine' }));
  assert.equal(privateMessages().at(-2).video.toString(), 'spine');
  assert.equal(privateMessages().at(-1).text, spineLesson.taskMessage);
  assert.equal(agent.progress[studentKey].telegramLessonTracks.literature.activeLessonId, 'chapter_2');
  assert.equal(agent.progress[studentKey].telegramLessonTracks.literature.status, 'awaiting_task');
  assert.equal(agent.progress[studentKey].activeTelegramTrack, 'spine');

  const videoCountBeforeSwitchBack = sent.filter(message => message.type === 'video').length;
  await agent.handleUpdate(privateUpdate({ text: '/literature' }));
  assert.equal(sent.filter(message => message.type === 'video').length, videoCountBeforeSwitchBack);
  assert.match(sent.at(-1).text, /منتظر إجابتك/);
  assert.equal(agent.progress[studentKey].telegramLessonTracks.literature.status, 'awaiting_task');
  assert.equal(agent.progress[studentKey].telegramLessonTracks.spine.activeLessonId, 'spine_1');

  await agent.handleUpdate(privateUpdate({ text: 'correct answer' }));
  assert.deepEqual(
    agent.progress[studentKey].telegramLessonTracks.literature.completedLessonIds,
    ['chapter_1', 'chapter_2']
  );
  assert.equal(agent.progress[studentKey].currentLessonId, grammarLessonId);
  assert.equal(agent.progress[studentKey].activeTelegramTrack, null);

  const videoCountBeforeSpineResume = sent.filter(message => message.type === 'video').length;
  await agent.handleUpdate(privateUpdate({ text: '/spine' }));
  assert.equal(sent.filter(message => message.type === 'video').length, videoCountBeforeSpineResume);
  assert.match(sent.at(-1).text, /منتظر إجابتك/);
  assert.equal(agent.progress[studentKey].activeTelegramTrack, 'spine');
  await agent.handleUpdate(privateUpdate({ text: '/repeat' }));
  assert.equal(privateMessages().at(-2).video.toString(), 'spine');
  assert.equal(privateMessages().at(-1).text, spineLesson.taskMessage);
  await agent.handleUpdate(privateUpdate({ text: 'correct answer' }));
  assert.equal(agent.progress[studentKey].telegramLessonTracks.spine.activeLessonId, 'spine_2');
  assert.equal(privateMessages().at(-2).video.toString(), 'spine 2');
  assert.equal(privateMessages().at(-1).text, secondSpineLesson.taskMessage);
  await agent.handleUpdate(privateUpdate({ text: 'correct answer' }));
  assert.deepEqual(
    agent.progress[studentKey].telegramLessonTracks.spine.completedLessonIds,
    ['spine_1', 'spine_2']
  );
  assert.equal(agent.progress[studentKey].currentLessonId, grammarLessonId);
});

test('Telegram grades the saved Grammar lesson ID after lesson types shift array positions', async t => {
  const evaluatedAnswerKeys = [];
  const { agent, lessonManager, sent } = createFixture(t, {
    evaluateTask: async lesson => {
      evaluatedAnswerKeys.push(lesson.answerKey[0]);
      return { isTaskSubmission: false };
    }
  });
  const studentKey = 'telegram:-100123:44';
  const lessons = lessonManager.lessonsConfig.grade_3_secondary.lessons;
  lessons.push({
    id: 'lesson_3',
    videoFile: 'lesson_3.mp4',
    taskMessage: 'Answer question 3.',
    answerKey: ['answer 3']
  });
  agent.progress[studentKey] = {
    grade: 'grade_3_secondary',
    currentLessonIndex: 1,
    currentLessonId: 'lesson_2',
    activeTelegramTrack: 'grammar',
    status: 'awaiting_task'
  };

  lessons.shift();
  await agent.gradeSubmission({
    chatId: '44',
    studentKey,
    studentName: 'Student 44',
    submission: 'answer for lesson 2'
  });
  assert.deepEqual(evaluatedAnswerKeys, ['answer 2']);

  lessons.splice(lessons.findIndex(lesson => lesson.id === 'lesson_2'), 1);
  const result = await agent.gradeSubmission({
    chatId: '44',
    studentKey,
    studentName: 'Student 44',
    submission: 'answer for a moved lesson'
  });
  assert.equal(result, false);
  assert.deepEqual(evaluatedAnswerKeys, ['answer 2']);
  assert.equal(agent.progress[studentKey].status, 'lesson_unavailable');
  assert.match(sent.at(-1).text, /ما راجعت إجابتك/);
});

test('Telegram grades a queued answer against the track active when it was submitted', async t => {
  const evaluatedLessonIds = [];
  const { agent, lessonManager } = createFixture(t, {
    evaluateTask: async lesson => {
      evaluatedLessonIds.push(lesson.id);
      return { isTaskSubmission: false };
    }
  });
  const studentKey = 'telegram:-100123:44';
  const student = agent.progress[studentKey];
  student.currentLessonId = 'lesson_1';
  student.currentLessonIndex = 0;
  student.activeTelegramTrack = 'grammar';
  student.status = 'awaiting_task';
  const spineLesson = {
    id: 'spine_1',
    videoFile: 'spine_1.mp4',
    taskMessage: 'Answer the spine question.',
    answerKey: ['spine answer']
  };
  lessonManager.lessonsConfig.grade_3_secondary.standaloneLessons = [spineLesson];
  student.telegramLessonTracks = {
    spine: {
      activeLessonId: spineLesson.id,
      status: 'awaiting_task'
    }
  };

  let releaseQueuedOperation;
  const queuedOperation = new Promise(resolve => {
    releaseQueuedOperation = resolve;
  });
  agent.studentOperations.set(studentKey, queuedOperation);
  const handling = agent.handleUpdate(privateUpdate({ text: 'answer for grammar lesson' }));

  student.activeTelegramTrack = 'spine';
  agent.saveProgress();
  releaseQueuedOperation();
  await handling;

  assert.deepEqual(evaluatedLessonIds, ['lesson_1']);
  assert.equal(student.activeTelegramTrack, 'spine');
});

test('Telegram allows a track change when the active lesson moved tracks', async t => {
  const { agent, directory, lessonManager, sent } = createFixture(t);
  const lessons = lessonManager.lessonsConfig.grade_3_secondary;
  const spineLesson = {
    id: 'spine_1',
    title: 'Spine Lesson One',
    videoFile: 'spine_1.mp4',
    taskMessage: 'Answer the spine question.',
    answerKey: ['spine answer']
  };
  fs.writeFileSync(path.join(directory, spineLesson.videoFile), 'spine');
  lessons.standaloneLessons = [spineLesson];
  lessons.lessons.shift();
  const studentKey = 'telegram:-100123:44';
  agent.progress[studentKey] = {
    grade: 'grade_3_secondary',
    telegramPrivateChatId: '44',
    currentLessonIndex: 0,
    currentLessonId: 'lesson_1',
    activeTelegramTrack: 'grammar',
    status: 'awaiting_task'
  };

  await agent.handleUpdate(groupUpdate({ text: '/spine' }));

  assert.equal(agent.progress[studentKey].status, 'lesson_unavailable');
  assert.equal(agent.progress[studentKey].activeTelegramTrack, 'spine');
  assert.equal(agent.progress[studentKey].telegramLessonTracks.spine.activeLessonId, 'spine_1');
  assert.ok(sent.some(message => message.text?.includes('ما حأصحح إجابته بمفتاح مختلف')));
  assert.ok(sent.some(message => message.type === 'video' && message.video.toString() === 'spine'));
});

test('Telegram marks an answer as checked after the grader reviews it', async t => {
  const { agent } = createFixture(t);
  const studentKey = 'telegram:-100123:44';

  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  await agent.handleUpdate(privateUpdate({ text: 'correct answer' }));

  assert.ok(Number.isFinite(Date.parse(
    agent.progress[studentKey].lastTaskSubmission.checkedAt
  )));
});

test('Telegram ignores unrelated private messages without saving them as task submissions', async t => {
  const { agent, sent } = createFixture(t, {
    evaluateTask: async () => ({ isTaskSubmission: false })
  });
  const studentKey = 'telegram:-100123:44';
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  const previousTaskSubmission = {
    text: 'previous task answer',
    checkedAt: '2026-01-01T00:00:00.000Z'
  };
  agent.progress[studentKey].lastTaskSubmission = previousTaskSubmission;
  sent.length = 0;

  await agent.handleUpdate(privateUpdate({ text: 'Just chatting' }));

  assert.deepEqual(sent, []);
  assert.deepEqual(agent.progress[studentKey].lastTaskSubmission, previousTaskSubmission);
});

test('Telegram records group payment questions and answers them in private', async t => {
  const { agent, sent } = createFixture(t);
  const studentKey = 'telegram:-100123:44';
  const message = 'عاوز اسجل يا استاذ الرسوم كم';

  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  await agent.handleUpdate(groupUpdate({ text: message, messageId: 18 }));

  assert.equal(agent.progress[studentKey].lastStudentMessage.text, message);
  assert.equal(agent.progress[studentKey].lastStudentMessage.source, 'group');
  assert.equal(agent.progress[studentKey].lastStudentMessage.messageId, 18);
  assert.equal(agent.progress[studentKey].telegramPrivateChatId, '44');
  assert.ok(agent.progress[studentKey].telegramChatHistory.some(item =>
    item.role === 'student' && item.text === message));
  assert.equal(sent.at(-1).chatId, '44');
  assert.match(sent.at(-1).text, /17 ألف جنيه سوداني/);
});

test('Telegram lesson-five payment reminder is a tracked fallback for unpaid students', async t => {
  const { agent, paymentLedger, sent } = createFixture(t);
  const studentKey = 'telegram:-100123:44';
  const enrolledAt = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
  const state = {
    ...agent.progress[studentKey],
    firstLessonStartedAt: enrolledAt,
    lessonsCompleted: 5
  };
  agent.progress[studentKey] = state;
  agent.saveProgress();

  await agent.sendLessonCompletionMilestones('44', studentKey, state);

  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /إكمال 5 دروس بنجاح/);
  assert.match(sent[0].text, /17 ألف جنيه سوداني/);
  assert.match(sent[0].text, /2865022/);
  assert.equal(paymentLedger.getPaymentInformationDelivery(studentKey, enrolledAt).status, 'sent');
  await agent.sendLessonCompletionMilestones('44', studentKey, state);
  assert.equal(sent.length, 1);
});

test('Telegram lesson-five reminder skips a paid student or an already-delivered reminder', async t => {
  const paidFixture = createFixture(t);
  const studentKey = 'telegram:-100123:44';
  const enrolledAt = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
  const state = {
    ...paidFixture.agent.progress[studentKey],
    firstLessonStartedAt: enrolledAt,
    lessonsCompleted: 5
  };
  paidFixture.agent.progress[studentKey] = state;
  paidFixture.paymentLedger.setStatus(studentKey, {
    enrolledAt,
    status: 'paid'
  });
  await paidFixture.agent.sendLessonCompletionMilestones('44', studentKey, state);
  assert.deepEqual(paidFixture.sent, []);

  const remindedFixture = createFixture(t);
  remindedFixture.agent.progress[studentKey] = state;
  const attempt = remindedFixture.paymentLedger.beginPaymentInformationDelivery(studentKey, {
    enrolledAt,
    force: true
  });
  assert.ok(attempt);
  assert.equal(remindedFixture.paymentLedger.completePaymentInformationDelivery(studentKey, {
    attemptId: attempt.attemptId,
    sent: true
  }), true);
  await remindedFixture.agent.sendLessonCompletionMilestones('44', studentKey, state);
  assert.deepEqual(remindedFixture.sent, []);
});

test('Telegram recovers unchecked submissions saved before the bot stopped', async t => {
  const { agent } = createFixture(t);
  const firstStudentKey = 'telegram:-100123:44';
  const secondStudentKey = 'telegram:-100123:45';
  markPrivateChatStarted(agent, 45);

  await agent.handleUpdate(groupUpdate({ userId: 44, text: '/grammar' }));
  agent.progress[firstStudentKey].lastTaskSubmission = {
    grade: 'grade_3_secondary',
    lessonId: 'lesson_1',
    text: 'correct answer',
    submittedAt: new Date().toISOString()
  };
  agent.saveProgress();

  await agent.handleUpdate(groupUpdate({ userId: 45, text: '/grammar' }));
  await agent.handleUpdate(privateUpdate({ userId: 45, text: 'incorrect answer' }));
  agent.progress[secondStudentKey].lastTaskSubmission = {
    grade: 'grade_3_secondary',
    lessonId: 'lesson_1',
    track: 'grammar',
    text: 'correct answer',
    submittedAt: new Date().toISOString(),
    checkingStartedAt: new Date().toISOString(),
    checkedAt: null
  };
  agent.saveProgress();

  await agent.processUncheckedTaskSubmissions();

  assert.ok(Number.isFinite(Date.parse(
    agent.progress[firstStudentKey].lastTaskSubmission.checkedAt
  )));
  assert.equal(agent.progress[firstStudentKey].currentLessonId, 'lesson_2');
  assert.ok(Number.isFinite(Date.parse(
    agent.progress[secondStudentKey].lastTaskSubmission.checkedAt
  )));
  assert.equal(agent.progress[secondStudentKey].currentLessonId, 'lesson_2');
});

test('Telegram does not repeatedly recover a saved message that is not a task submission', async t => {
  let evaluations = 0;
  const { agent } = createFixture(t, {
    evaluateTask: async () => {
      evaluations += 1;
      return { isTaskSubmission: false };
    }
  });
  const studentKey = 'telegram:-100123:44';
  const logs = [];
  agent.logger = { info: message => logs.push(message), error() {} };
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  const now = Date.now();
  agent.progress[studentKey].lastTaskSubmission = {
    grade: 'grade_3_secondary',
    lessonId: 'lesson_1',
    text: 'a saved message that is not an answer',
    submittedAt: new Date(now - 60_000).toISOString(),
    checkingStartedAt: new Date(now - 60_000).toISOString(),
    checkedAt: null
  };
  agent.saveProgress();

  await agent.processUncheckedTaskSubmissions({ now });
  await agent.processUncheckedTaskSubmissions({ now: now + 60 * 60 * 1000 });

  assert.equal(evaluations, 1);
  assert.ok(Number.isFinite(Date.parse(
    agent.progress[studentKey].lastTaskSubmission.recoverySkippedAt
  )));
  assert.equal(
    logs.filter(message => message.includes('Rechecking an unchecked saved task submission')).length,
    1
  );
});

test('Telegram backs off unchecked-submission recovery after a grading failure', async t => {
  let evaluations = 0;
  const { agent } = createFixture(t, {
    evaluateTask: async () => {
      evaluations += 1;
      if (evaluations === 1) throw new Error('Temporary grader failure');
      return {
        isTaskSubmission: true,
        allCorrect: true,
        answeredQuestionNumbers: [1],
        correctQuestionNumbers: [1],
        uncertainQuestionNumbers: [],
        incorrectAnswers: []
      };
    }
  });
  const studentKey = 'telegram:-100123:44';
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  const now = Date.now();
  agent.progress[studentKey].lastTaskSubmission = {
    grade: 'grade_3_secondary',
    lessonId: 'lesson_1',
    text: 'correct answer',
    submittedAt: new Date(now - 60_000).toISOString(),
    checkingStartedAt: new Date(now - 60_000).toISOString(),
    checkedAt: null
  };
  agent.saveProgress();

  await agent.processUncheckedTaskSubmissions({ now });
  await agent.processUncheckedTaskSubmissions({ now: now + 59_999 });
  assert.equal(evaluations, 1);
  await agent.processUncheckedTaskSubmissions({ now: now + 60_000 });

  assert.equal(evaluations, 2);
  assert.ok(Number.isFinite(Date.parse(
    agent.progress[studentKey].lastTaskSubmission.checkedAt
  )));
});

test('Telegram checks a recovered submission that repeats complete questions with verb hints', async t => {
  const { agent, lessonManager } = createFixture(t, {
    evaluateTask: evaluateStudentTask
  });
  const studentKey = 'telegram:-100123:44';
  const questions = [
    'What does Ahmed eat for breakfast every morning?',
    'Where does Sara study English after school?',
    'When does your father start work every day?',
    'Does Ali play football on Fridays?',
    'Why does the teacher explain the lesson again?',
    'What time does your sister get up every morning?',
    'How does Hassan go to school every day?',
    'Does the bus stop near your house every morning?',
    'Where does Mary do her homework?',
    'How often does your brother clean his room?'
  ];
  const verbs = [
    'eat', 'study', 'start', 'play', 'explain',
    'get', 'go', 'stop', 'do', 'clean'
  ];
  const lesson = lessonManager.lessonsConfig.grade_3_secondary.lessons[0];
  lesson.taskMessage = 'Complete each question using the present simple.';
  lesson.answerKey = questions.map((question, index) => `${index + 1}: ${question}`);

  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  agent.progress[studentKey].lastTaskSubmission = {
    grade: 'grade_3_secondary',
    lessonId: 'lesson_1',
    text: questions.map((question, index) =>
      `${index + 1}. ${question.replace(/\bdoes\b/gi, 'Does')} (${verbs[index]})`
    ).join('\n'),
    submittedAt: new Date().toISOString()
  };
  agent.saveProgress();

  await agent.processUncheckedTaskSubmissions();

  assert.ok(Number.isFinite(Date.parse(
    agent.progress[studentKey].lastTaskSubmission.checkedAt
  )));
  assert.equal(agent.progress[studentKey].lessonsCompleted, 1);
  assert.deepEqual(
    agent.progress[studentKey].exerciseScores.lesson_1.correctQuestionNumbers,
    questions.map((_, index) => index + 1)
  );
  assert.equal(agent.progress[studentKey].currentLessonId, 'lesson_2');
});

test('Telegram lesson questions resume the active lesson from student progress', async t => {
  const { agent, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  const progress = agent.progress['telegram:-100123:44'];
  progress.correctQuestionNumbers = [];
  agent.saveProgress();

  await agent.handleUpdate(privateUpdate({ text: 'وين الحصة؟' }));

  assert.equal(sent.filter(message => message.type === 'video').length, 2);
  const privateMessages = sent.filter(message => message.chatId === '44');
  assert.equal(privateMessages.at(-2).video.toString(), 'lesson_1');
  assert.equal(privateMessages.at(-1).text, 'Answer question 1.');
  assert.equal(progress.currentLessonId, 'lesson_1');
  assert.equal(progress.status, 'awaiting_task');
});

test('Telegram lesson questions continue to the next lesson when current work is complete', async t => {
  const { agent, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  const progress = agent.progress['telegram:-100123:44'];
  progress.status = 'awaiting_content';
  agent.saveProgress();

  await agent.handleUpdate(privateUpdate({ text: 'الدرس وين' }));

  assert.equal(sent.filter(message => message.type === 'video').length, 2);
  const privateMessages = sent.filter(message => message.chatId === '44');
  assert.equal(privateMessages.at(-2).video.toString(), 'lesson_2');
  assert.equal(privateMessages.at(-1).text, 'Answer question 2.');
  assert.equal(agent.progress['telegram:-100123:44'].currentLessonId, 'lesson_2');
  assert.equal(agent.progress['telegram:-100123:44'].status, 'awaiting_task');
});

test('Telegram announces a successfully delivered lesson in the student group with a mention', async t => {
  const { agent, directory, lessonManager, sent } = createFixture(t);
  const messagesFile = path.join(directory, 'bot_messages.json');
  saveBotMessages(listBotMessages(messagesFile).map(message => ({
    id: message.id,
    text: message.id === 'telegram_lesson_delivered_group'
      ? 'Saved template: {{studentMention}} received {{lessonTitle}}.'
      : message.text
  })), messagesFile);
  agent.botMessagesFile = messagesFile;
  const studentKey = 'telegram:-100123:44';
  const student = agent.progress[studentKey];
  student.name = 'Student 44';
  student.telegramUserId = 44;
  student.telegramChatId = '-100123';
  student.grade = 'grade_3_secondary';
  const lesson = lessonManager.lessonsConfig.grade_3_secondary.lessons[0];

  await agent.deliverLesson(studentKey, student.grade, 0, lesson);

  const announcement = sent.find(message =>
    message.chatId === '-100123' &&
    message.entities?.some(entity => entity.type === 'text_mention'));
  assert.ok(announcement);
  assert.equal(announcement.text, 'Saved template: Student 44 received Lesson 1.');
  const mention = announcement.entities.find(entity => entity.type === 'text_mention');
  assert.equal(announcement.text.slice(mention.offset, mention.offset + mention.length), 'Student 44');
  assert.deepEqual(mention.user, {
    id: 44,
    is_bot: false,
    first_name: 'Student 44'
  });
  assert.equal(
    getBotMessageSendCounts(agent.botMessageSendCountsFile).telegram_lesson_delivered_group,
    1
  );
  assert.ok(sent.findIndex(message => message.type === 'video') <
    sent.indexOf(announcement));
  assert.ok(sent.findIndex(message => message.text === lesson.taskMessage) <
    sent.indexOf(announcement));
});

test('Telegram group announcement failures do not undo a successful private lesson delivery', async t => {
  const { agent, lessonManager, sent } = createFixture(t);
  const studentKey = 'telegram:-100123:44';
  const student = agent.progress[studentKey];
  student.telegramUserId = 44;
  student.telegramChatId = '-100123';
  student.grade = 'grade_3_secondary';
  const sendMessage = agent.bot.sendMessage;
  agent.bot.sendMessage = (chatId, ...args) => {
    if (String(chatId) === '-100123') {
      throw new Error('Group messages are not allowed');
    }
    return sendMessage(chatId, ...args);
  };

  await assert.doesNotReject(agent.deliverLesson(
    studentKey,
    student.grade,
    0,
    lessonManager.lessonsConfig.grade_3_secondary.lessons[0]
  ));

  assert.equal(agent.progress[studentKey].currentLessonId, 'lesson_1');
  assert.equal(sent.filter(message => message.type === 'video').length, 1);
  assert.equal(sent.some(message => message.chatId === '-100123'), false);
});

test('Telegram does not announce a lesson when its private exercise message fails', async t => {
  const { agent, lessonManager, sent } = createFixture(t);
  const studentKey = 'telegram:-100123:44';
  const student = agent.progress[studentKey];
  student.telegramUserId = 44;
  student.telegramChatId = '-100123';
  student.grade = 'grade_3_secondary';
  agent.bot.sendMessage = async chatId => {
    if (String(chatId) === '44') throw new Error('Private message failed');
  };

  await assert.rejects(agent.deliverLesson(
    studentKey,
    student.grade,
    0,
    lessonManager.lessonsConfig.grade_3_secondary.lessons[0]
  ), /Private message failed/);

  assert.equal(sent.filter(message => message.type === 'video').length, 1);
  assert.equal(sent.some(message => message.chatId === '-100123'), false);
  assert.equal(agent.progress[studentKey].currentLessonId, undefined);
});

test('Telegram ignores standalone acknowledgments instead of replying or grading them', async t => {
  const { agent, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  const previousMessageCount = sent.length;
  const progress = agent.progress['telegram:-100123:44'];

  await agent.handleUpdate(privateUpdate({ text: 'تمام' }));

  assert.equal(sent.length, previousMessageCount);
  assert.equal(progress.status, 'awaiting_task');
  assert.equal(progress.submissionsReceived || 0, 0);
});

test('Telegram does not resend a pending Grammar lesson unless /repeat is requested', async t => {
  const { agent, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar', messageId: 17 }));
  assert.equal(sent.filter(message => message.type === 'video').length, 1);
  assert.equal(agent.progress['telegram:-100123:44'].currentLessonId, 'lesson_1');

  await agent.handleUpdate(groupUpdate({ text: '/grammar', messageId: 18 }));
  assert.equal(sent.filter(message => message.type === 'video').length, 1);
  assert.equal(
    sent.at(-1).text,
    'حسابك مسجل معانا وطلبك وصل قبل شوية. يرجى فتح الخاص مع @eSchoolsdBot واضغط Start لو لسه، وراجع آخر رسالة هناك.'
  );
  assert.equal(sent.at(-1).replyToMessageId, 18);

  agent.progress['telegram:-100123:44'].lastLessonRequestAt =
    new Date(Date.now() - 3 * 60 * 1000).toISOString();
  agent.saveProgress();
  await agent.handleUpdate(groupUpdate({ text: '/grammar', messageId: 19 }));
  assert.equal(sent.filter(message => message.type === 'video').length, 1);
  assert.match(sent.at(-2).text, /منتظر إجابتك/);
  assert.match(sent.at(-1).text, /منتظر في الخاص/);

  await agent.handleUpdate(groupUpdate({ text: '/repeat', messageId: 20 }));
  assert.equal(sent.filter(message => message.type === 'video').length, 2);
  assert.equal(sent.at(-4).video.toString(), 'lesson_1');
  assert.equal(sent.at(-1).text, 'تمام، أعدت إرسال الدرس في الخاص.');
});

test('Telegram /help explains lesson and payment commands in the group', async t => {
  const { agent, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/help', messageId: 18 }));

  assert.equal(sent.length, 1);
  assert.equal(sent[0].chatId, '-100123');
  assert.match(sent[0].text, /\/grammar/);
  assert.match(sent[0].text, /\/spine/);
  assert.match(sent[0].text, /\/literature/);
  assert.match(sent[0].text, /\/lesson/);
  assert.match(sent[0].text, /إجابات التمرين كنص في الخاص/);
  assert.match(sent[0].text, /\/previous/);
  assert.match(sent[0].text, /\/next/);
  assert.match(sent[0].text, /\/payment/);
  assert.match(sent[0].text, /\/goal/);
  assert.match(sent[0].text, /\/reminder/);
  assert.match(sent[0].text, /Start\.\n\n• .*\/grammar/);
  assert.match(sent[0].text, /تقدر تبدّل المسار في أي وقت/);
  assert.equal(sent[0].replyToMessageId, 18);
});

test('Telegram records supported student command usage per student', async t => {
  const { agent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/help', messageId: 18 }));
  await agent.handleUpdate(privateUpdate({ text: '/help' }));
  await agent.handleUpdate(privateUpdate({ text: '/goal 3' }));
  await agent.handleUpdate(privateUpdate({ text: '/goal 5' }));
  await agent.handleUpdate(privateUpdate({ text: '/unknown' }));

  assert.deepEqual(agent.progress['telegram:-100123:44'].telegramCommandUsage, {
    help: 2,
    goal: 2
  });
});

test('Telegram /help is available in private chat before registration', async t => {
  const { agent, sent } = createFixture(t);
  await agent.handleUpdate(privateUpdate({ userId: 99, text: '/help' }));

  assert.equal(sent.length, 1);
  assert.equal(sent[0].chatId, '99');
  assert.match(sent[0].text, /اضغط Start/);
  assert.match(sent[0].text, /\/paid/);
});

test('Telegram sends the saved text for editable bot messages', async t => {
  const { agent, sent, directory } = createFixture(t);
  const messagesFile = path.join(directory, 'bot_messages.json');
  const messages = listBotMessages(messagesFile).map(message => ({
    id: message.id,
    text: message.id === 'telegram_help'
      ? 'Custom help instructions'
      : message.text
  }));
  saveBotMessages(messages, messagesFile);
  agent.botMessagesFile = messagesFile;

  await agent.handleUpdate(privateUpdate({ text: '/help' }));

  assert.equal(sent.at(-1).text, 'Custom help instructions');
  assert.equal(getBotMessageSendCounts(agent.botMessageSendCountsFile).telegram_help, 1);
});

test('Telegram counts reusable messages only after the send succeeds', async t => {
  const { agent, setPrivateChatError } = createFixture(t);
  await agent.handleUpdate(privateUpdate({ text: '/help' }));
  assert.equal(getBotMessageSendCounts(agent.botMessageSendCountsFile).telegram_help, 1);

  setPrivateChatError(new Error('Telegram send failed.'));
  await assert.rejects(
    agent.handleUpdate(privateUpdate({ text: '/help' })),
    /Telegram send failed/
  );
  assert.equal(getBotMessageSendCounts(agent.botMessageSendCountsFile).telegram_help, 1);
});

test('Telegram sends the saved welcome message after /start', async t => {
  const { agent, sent, directory } = createFixture(t);
  const messagesFile = path.join(directory, 'bot_messages.json');
  saveBotMessages(listBotMessages(messagesFile).map(message => ({
    id: message.id,
    text: message.id === 'telegram_course_selection'
      ? 'Edited /start welcome'
      : message.text
  })), messagesFile);
  agent.botMessagesFile = messagesFile;
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));

  await agent.handleUpdate(privateUpdate({ text: '/start' }));

  assert.equal(sent.at(-1).text, 'Edited /start welcome');
});

test('Telegram uses edited new-student onboarding while retaining mention formatting', async t => {
  const { agent, sent, directory } = createFixture(t, { privateChatStarted: false });
  const messagesFile = path.join(directory, 'bot_messages.json');
  saveBotMessages(listBotMessages(messagesFile).map(message => ({
    id: message.id,
    text: message.id === 'telegram_new_student_onboarding'
      ? 'Edited welcome for {{studentNames}}; open /grammar to begin.'
      : message.text
  })), messagesFile);
  agent.botMessagesFile = messagesFile;

  await agent.handleUpdate({
    update_id: 89,
    message: {
      message_id: 90,
      date: 1_797_000_000,
      chat: { id: -100123, type: 'supergroup' },
      new_chat_members: [{ id: 44, first_name: 'Maha', last_name: 'Ahmed' }]
    }
  });

  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, 'Edited welcome for Maha Ahmed; open /grammar to begin.');
  assert.deepEqual(sent[0].entities, [
    {
      type: 'text_mention',
      offset: sent[0].text.indexOf('Maha Ahmed'),
      length: 'Maha Ahmed'.length,
      user: {
        id: 44,
        first_name: 'Maha',
        last_name: 'Ahmed'
      }
    },
    {
      type: 'code',
      offset: sent[0].text.indexOf('/grammar'),
      length: '/grammar'.length
    }
  ]);
});

test('Telegram lesson requests include students in announcements unless they explicitly opt out', async t => {
  const { agent, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  const student = agent.progress['telegram:-100123:44'];
  assert.equal(student.telegramAnnouncementsOptIn, true);
  assert.ok(student.telegramAnnouncementsOptInAt);

  await agent.handleUpdate(privateUpdate({ text: '/announcements_off' }));
  assert.equal(student.telegramAnnouncementsOptIn, false);
  assert.equal(student.telegramAnnouncementsOptInAt, null);
  assert.match(sent.at(-1).text, /تم إيقاف رسائل الإعلانات الخاصة/);

  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  assert.equal(agent.progress['telegram:-100123:44'].telegramAnnouncementsOptIn, false);
});

test('Telegram explains group celebrations are automatic when legacy commands are used', async t => {
  const { agent, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  assert.equal(agent.progress['telegram:-100123:44'].telegramCelebrationsOptIn, undefined);
  await agent.handleUpdate(privateUpdate({ text: '/start' }));
  const startMessage = sent.find(message =>
    message.type === 'text' && message.text.includes('حنحتفل بيك في القروب'));
  assert.match(startMessage.text, /للمساعدة رسل \/help/);
  assert.match(startMessage.text, /أو راسل مستر مازن هنا\n@eschoolsd$/);

  await agent.handleUpdate(privateUpdate({ text: '/celebrations_on' }));
  assert.equal(agent.progress['telegram:-100123:44'].telegramCelebrationsOptIn, undefined);
  assert.match(sent.at(-1).text, /بيحصل تلقائياً/);

  await agent.handleUpdate(privateUpdate({ text: '/celebrations_off' }));
  assert.equal(agent.progress['telegram:-100123:44'].telegramCelebrationsOptIn, undefined);
  assert.match(sent.at(-1).text, /بيحصل تلقائياً/);
});

test('Telegram celebrates every all-correct lesson in the group without opt-in', async t => {
  const { agent, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));

  await agent.handleUpdate(privateUpdate({ text: 'correct answer' }));

  const celebrations = sent.filter(message =>
    message.chatId === '-100123' && message.text.startsWith('عايز أحتفل معاكم'));
  assert.equal(celebrations.length, 1);
  assert.equal(celebrations[0].text, `عايز أحتفل معاكم
🎉 برافو يا Student 44!
تم حل تمرين الحصة Lesson 1 كامل وكل إجاباتك صحيحة 👏🌟

يلا نستمر كدا بي نفس التركيز، وعقبال الشهادة يا رب! 💪`);
  assert.ok(sent.filter(message => message.type === 'text' && message.chatId === '44').some(message =>
    message.text.includes('كل الإجابات صحيحة')));
});

test('Telegram tags the student username in a group lesson celebration', async t => {
  const { agent, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));

  await agent.handleUpdate(privateUpdate({
    text: 'correct answer',
    username: 'maha_ahmed'
  }));

  const celebration = sent.find(message =>
    message.chatId === '-100123' && message.text.startsWith('عايز أحتفل معاكم'));
  assert.match(celebration.text, /🎉 برافو يا @maha_ahmed!/);
});

test('Telegram weekly goals and reminder times are configurable privately', async t => {
  const { agent, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));

  await agent.handleUpdate(privateUpdate({ text: '/goal 3' }));
  await agent.handleUpdate(privateUpdate({ text: '/reminder 18:30' }));
  const state = agent.progress['telegram:-100123:44'];
  assert.equal(state.weeklyLessonGoal, 3);
  assert.equal(state.dailyMotivationReminderTime, '18:30');
  assert.match(sent.at(-2).text, /تم تسجيل هدفك/);
  assert.match(sent.at(-1).text, /18:30 بتوقيت السودان/);

  await agent.handleUpdate(privateUpdate({ text: '/goal_off' }));
  await agent.handleUpdate(privateUpdate({ text: '/reminder_off' }));
  assert.equal(agent.progress['telegram:-100123:44'].weeklyLessonGoal, undefined);
  assert.equal(agent.progress['telegram:-100123:44'].dailyMotivationReminderTime, undefined);
});

test('Telegram sends weekly goal messages once and gentle reminders only when due', async t => {
  const { agent, sent, directory } = createFixture(t, { motivationTimeZone: 'UTC' });
  const messagesFile = path.join(directory, 'bot_messages.json');
  saveBotMessages(listBotMessages(messagesFile).map(message => ({
    id: message.id,
    text: message.id === 'telegram_weekly_goal_not_met'
      ? 'Edited weekly summary: {{completed}} / {{goal}} {{goalUnit}}'
      : message.text
  })), messagesFile);
  agent.botMessagesFile = messagesFile;
  const state = {
    telegramPrivateChatId: '44',
    status: 'awaiting_task',
    weeklyLessonGoal: 2,
    lessonCompletionTimestamps: [
      '2026-10-25T17:00:00.000Z',
      '2026-10-26T17:00:00.000Z'
    ],
    dailyMotivationReminderTime: '18:00',
    lastActivityAt: '2026-10-25T18:00:00.000Z'
  };
  agent.progress['telegram:-100123:44'] = state;
  const mondayAtSix = Date.parse('2026-10-26T18:02:00.000Z');

  await agent.processDueStudentMotivationMessages(mondayAtSix);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, 'Edited weekly summary: 1 / 2 حصص');
  assert.equal(state.weeklyGoalMessageSentFor, '2026-10-26');
  assert.equal(state.dailyMotivationReminderSentFor, undefined);

  await agent.processDueStudentMotivationMessages(mondayAtSix + 60_000);
  assert.equal(sent.length, 1);
});

test('Telegram sends the saved daily motivation reminder text', async t => {
  const { agent, sent, directory } = createFixture(t, { motivationTimeZone: 'UTC' });
  const messagesFile = path.join(directory, 'bot_messages.json');
  saveBotMessages(listBotMessages(messagesFile).map(message => ({
    id: message.id,
    text: message.id === 'telegram_daily_motivation_reminder'
      ? 'Edited daily reminder'
      : message.text
  })), messagesFile);
  agent.botMessagesFile = messagesFile;
  const state = {
    telegramPrivateChatId: '44',
    status: 'awaiting_task',
    currentLessonId: 'lesson_1',
    dailyMotivationReminderTime: '18:00',
    lastActivityAt: '2026-10-25T18:00:00.000Z'
  };
  agent.progress['telegram:-100123:44'] = state;

  await agent.processDueStudentMotivationMessages(Date.parse('2026-10-26T18:02:00.000Z'));

  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, 'Edited daily reminder');
});

test('Telegram privately celebrates lesson milestones and records completion dates', async t => {
  const { agent, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  agent.progress['telegram:-100123:44'].lessonsCompleted = 2;

  await agent.handleUpdate(privateUpdate({ text: 'correct answer' }));

  const state = agent.progress['telegram:-100123:44'];
  assert.equal(state.lessonsCompleted, 3);
  assert.equal(state.lessonCompletionTimestamps.length, 1);
  assert.ok(Number.isFinite(Date.parse(state.lessonCompletionTimestamps[0])));
  assert.ok(sent.some(message =>
    message.chatId === '44' && message.type === 'text' &&
    message.text.includes('كملت 3 حصص بنجاح')));
});

test('Telegram admin task recheck grades the latest saved submission without treating it as a retry', async t => {
  let acceptSavedSubmission = false;
  const { agent, sent, lessonSkipQueue } = createFixture(t, {
    evaluateTask: async (_lesson, submission, _studentName, { pendingQuestionNumbers } = {}) => {
      const correct = acceptSavedSubmission && submission === 'incorrect answer';
      const answeredQuestionNumbers = pendingQuestionNumbers?.slice(0, 1) || [1];
      return {
        isTaskSubmission: true,
        allCorrect: correct,
        answeredQuestionNumbers,
        correctQuestionNumbers: correct ? answeredQuestionNumbers : [],
        incorrectAnswers: correct
          ? []
          : answeredQuestionNumbers.map(questionNumber => ({
              questionNumber,
              studentAnswer: submission,
              explanation: 'الإجابة ما مطابقة لمفتاح الدرس.'
            }))
      };
    }
  });
  const studentKey = 'telegram:-100123:44';
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  await agent.handleUpdate(privateUpdate({ text: '1' }));
  await agent.handleUpdate(privateUpdate({ text: 'incorrect answer' }));

  const student = agent.progress[studentKey];
  assert.equal(student.status, 'awaiting_reattempt');
  assert.equal(student.lastTaskSubmission.text, 'incorrect answer');
  assert.equal(student.lastTaskSubmission.lessonId, 'lesson_1');
  assert.ok(Number.isFinite(Date.parse(student.lastTaskSubmission.checkedAt)));
  acceptSavedSubmission = true;
  lessonSkipQueue.enqueue({
    requestType: 'regrade_task',
    platform: 'Telegram',
    studentKey,
    chatId: '-100123',
    userId: '44',
    gradeKey: student.grade,
    currentLessonId: student.currentLessonId,
    nextLessonId: student.currentLessonId,
    nextLessonTitle: 'Recheck latest task answers'
  });

  await agent.processPendingLessonSkips();

  assert.equal(agent.progress[studentKey].lessonsCompleted, 1);
  assert.ok(Number.isFinite(Date.parse(
    agent.progress[studentKey].lastTaskSubmission.checkedAt
  )));
  assert.equal(agent.progress[studentKey].currentLessonId, 'lesson_2');
  assert.equal(lessonSkipQueue.latestForStudent(studentKey).status, 'sent');
  assert.ok(sent.some(message =>
    message.type === 'text' && message.chatId === '44' &&
    message.text.includes('راجع الأستاذ إجابتك مرة تانية')));
});

test('Telegram applies a queued teacher approval to only the reviewed uncertain answers', async t => {
  let gradingCalls = 0;
  const { agent, sent, lessonManager, lessonSkipQueue } = createFixture(t, {
    evaluateTask: async (_lesson, _submission, _studentName, { pendingQuestionNumbers }) => {
      gradingCalls += 1;
      return {
        isTaskSubmission: true,
        allCorrect: false,
        answeredQuestionNumbers: pendingQuestionNumbers,
        correctQuestionNumbers: [],
        uncertainQuestionNumbers: pendingQuestionNumbers,
        incorrectAnswers: []
      };
    }
  });
  const studentKey = 'telegram:-100123:44';
  const lesson = lessonManager.lessonsConfig.grade_3_secondary.lessons[0];
  lesson.taskMessage = '1. First question\n2. Second question';
  lesson.answerKey = ['first answer', 'second answer'];
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  await agent.handleUpdate(privateUpdate({ text: 'a valid paraphrase' }));

  const student = agent.progress[studentKey];
  assert.deepEqual(student.lastTaskSubmission.reviewQuestionNumbers, [1, 2]);
  assert.equal(student.status, 'awaiting_reattempt');
  const queueApproval = questionNumbers => lessonSkipQueue.enqueue({
    requestType: 'approve_task_review',
    platform: 'Telegram',
    studentKey,
    chatId: '-100123',
    userId: '44',
    gradeKey: student.grade,
    track: 'grammar',
    currentLessonId: student.currentLessonId,
    nextLessonId: student.currentLessonId,
    nextLessonTitle: 'Apply teacher-reviewed answers',
    submittedAt: student.lastTaskSubmission.submittedAt,
    questionNumbers
  });
  queueApproval([1]);

  await agent.processPendingLessonSkips();

  assert.equal(gradingCalls, 1);
  assert.equal(agent.progress[studentKey].currentLessonId, 'lesson_1');
  assert.deepEqual(agent.progress[studentKey].correctQuestionNumbers, [1]);
  assert.deepEqual(agent.progress[studentKey].lastTaskSubmission.reviewQuestionNumbers, [2]);
  queueApproval([2]);
  await agent.processPendingLessonSkips();

  assert.equal(agent.progress[studentKey].currentLessonId, 'lesson_2');
  assert.deepEqual(agent.progress[studentKey].lastTaskSubmission.reviewQuestionNumbers, []);
  assert.equal(lessonSkipQueue.latestForStudent(studentKey).status, 'sent');
  assert.ok(sent.some(message =>
    String(message.chatId) === '44' && message.type === 'text' &&
    message.text.includes('الأستاذ')));
});

test('Telegram admin reminder sends the standard private reminder without changing lesson progress', async t => {
  const { agent, sent, lessonSkipQueue } = createFixture(t);
  const studentKey = 'telegram:-100123:44';
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  await agent.handleUpdate(privateUpdate({ text: '/start' }));
  const student = agent.progress[studentKey];
  const currentLessonId = student.currentLessonId;
  const deliveredAt = student.deliveredAt;
  lessonSkipQueue.enqueue({
    requestType: 'manual_reminder',
    platform: 'Telegram',
    studentKey,
    chatId: '-100123',
    userId: '44',
    gradeKey: student.grade,
    currentLessonId,
    nextLessonId: currentLessonId,
    nextLessonTitle: 'Send private lesson reminder'
  });

  await agent.processPendingLessonSkips();

  const reminder = sent.find(message =>
    message.type === 'text' && message.chatId === '44' &&
    message.text === LESSON_ANSWER_REMINDER_MESSAGE);
  assert.ok(reminder);
  assert.equal(student.currentLessonId, currentLessonId);
  assert.equal(student.deliveredAt, deliveredAt);
  assert.equal(student.answerReminderSentForDeliveryAt, deliveredAt);
  assert.equal(student.motivationMessageSentFor, getStudentLocalDate(Date.now()));
  assert.equal(lessonSkipQueue.latestForStudent(studentKey).status, 'sent');
});

test('Telegram score messages are delivered privately without changing lesson progress', async t => {
  const { agent, sent, lessonSkipQueue } = createFixture(t);
  const studentKey = 'telegram:-100123:44';
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  await agent.handleUpdate(privateUpdate({ text: '/start' }));
  const student = agent.progress[studentKey];
  const currentLessonId = student.currentLessonId;
  const message = 'Hello Student, your exercise score is 50%.';
  lessonSkipQueue.enqueue({
    requestType: 'score_message',
    platform: 'Telegram',
    studentKey,
    chatId: '-100123',
    userId: '44',
    gradeKey: student.grade,
    currentLessonId,
    nextLessonId: currentLessonId,
    nextLessonTitle: 'Exercise score update',
    scorePercent: 50,
    message
  });

  await agent.processPendingLessonSkips();

  assert.ok(sent.some(item =>
    item.type === 'text' && item.chatId === '44' && item.text === message));
  assert.equal(student.currentLessonId, currentLessonId);
  assert.equal(lessonSkipQueue.latestForStudent(studentKey).status, 'sent');
});

test('Telegram bot uses feminine wording for clearly female names and supports a manual override', async t => {
  const { agent, sent, directory } = createFixture(t);
  agent.studentGenderStore = createTelegramStudentGenderStore(
    path.join(directory, 'telegram_student_gender.json')
  );
  const update = groupUpdate({ text: '/grammar' });
  update.message.from.first_name = 'مريم';
  await agent.handleUpdate(update);

  const studentKey = 'telegram:-100123:44';
  assert.equal(agent.progress[studentKey].inferredGender, 'female');
  await agent.bot.sendMessage('44', 'إنت مسجل معانا، أرسلها هسي.');
  assert.equal(sent.at(-1).text, 'إنتي مسجلة معانا، أرسليها هسي.');

  agent.studentGenderStore.set(studentKey, 'male');
  await agent.bot.sendMessage('44', 'إنت مسجل معانا، أرسلها هسي.');
  assert.equal(sent.at(-1).text, 'إنت مسجل معانا، أرسلها هسي.');
});

test('Telegram reuses a manually recorded gender for an exact normalized name on new joins', async t => {
  const { agent, sent, directory } = createFixture(t, { privateChatStarted: false });
  const genderStore = createTelegramStudentGenderStore(
    path.join(directory, 'telegram_student_gender.json')
  );
  agent.studentGenderStore = genderStore;
  const knownStudentKey = 'telegram:-100123:45';
  agent.progress[knownStudentKey] = {
    grade: 'grade_3_secondary',
    status: 'awaiting_content',
    telegramChatId: '-100123',
    telegramUserId: 45,
    name: 'آمِنَة Ali'
  };
  genderStore.set(knownStudentKey, 'female');
  agent.saveProgress();

  await agent.handleUpdate({
    update_id: 91,
    message: {
      message_id: 92,
      date: 1_797_000_100,
      chat: { id: -100123, type: 'supergroup' },
      new_chat_members: [{ id: 46, first_name: 'أمنة', last_name: 'Hassan' }]
    }
  });

  const studentKey = 'telegram:-100123:46';
  assert.equal(agent.progress[studentKey].inferredGender, 'female');
  assert.equal(agent.progress[studentKey].inferredGenderSource, 'inferred from recorded name');
  agent.progress[studentKey].telegramPrivateChatId = '46';
  agent.saveProgress();
  await agent.bot.sendMessage('46', 'إنت مسجل معانا، أرسلها هسي.');
  assert.equal(sent.at(-1).text, 'إنتي مسجلة معانا، أرسليها هسي.');
});

test('Telegram accepts a typo-corrected answer and shows the right spelling privately', async t => {
  const { agent, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  agent.evaluateTask = async () => ({
    isTaskSubmission: true,
    allCorrect: true,
    answeredQuestionNumbers: [1],
    correctQuestionNumbers: [1],
    uncertainQuestionNumbers: [],
    incorrectAnswers: [],
    correctedAnswers: [{ questionNumber: 1, correctSpelling: 'correct answer' }]
  });

  await agent.handleUpdate(privateUpdate({ text: '1: corect answer' }));

  const response = sent.filter(message =>
    message.chatId === '44' && message.text?.includes('الكتابة الصحيحة')).at(-1);
  assert.ok(response);
  assert.match(response.text, /السؤال 1: إجابتك صحيحة؛ الكتابة الصحيحة «correct answer»/);
  assert.equal(agent.progress['telegram:-100123:44'].lessonsCompleted, 1);
});

test('Telegram hides spelling corrections when a submission also has a mistake', async t => {
  const { agent, sent } = createFixture(t);
  const lesson = agent.lessonManager.lessonsConfig.grade_3_secondary.lessons[0];
  lesson.answerKey = ['answer one', 'answer two'];
  lesson.taskMessage = '1. Question one\n2. Question two';
  agent.evaluateTask = async () => ({
    isTaskSubmission: true,
    allCorrect: false,
    answeredQuestionNumbers: [1, 2],
    correctQuestionNumbers: [1],
    uncertainQuestionNumbers: [],
    incorrectAnswers: [{
      questionNumber: 2,
      studentAnswer: 'wrong answer',
      explanation: 'Review the lesson rule.'
    }],
    correctedAnswers: [{ questionNumber: 1, correctSpelling: 'answer one' }]
  });

  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  await agent.handleUpdate(privateUpdate({ text: 'answer one\nwrong answer' }));

  assert.match(sent.at(-1).text, /السؤال 2/);
  assert.doesNotMatch(sent.at(-1).text, /answer one|الكتابة الصحيحة/);
});

test('Telegram announces a group achievement without student opt-in', async t => {
  const { agent, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  await agent.handleUpdate(privateUpdate({ text: 'correct answer' }));

  assert.deepEqual(
    agent.progress['telegram:-100123:44'].exerciseScores.lesson_1.attemptedQuestionNumbers,
    [1]
  );
  assert.deepEqual(
    agent.progress['telegram:-100123:44'].exerciseScores.lesson_1.correctQuestionNumbers,
    [1]
  );
  assert.equal(sent.filter(message =>
    message.chatId === '-100123' && message.text.startsWith('عايز أحتفل معاكم')).length, 1);
});

test('Telegram group celebrations are not suppressed by legacy opt-out settings', async t => {
  const { agent, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  agent.progress['telegram:-100123:44'].telegramCelebrationsOptIn = false;
  await agent.handleUpdate(privateUpdate({ text: '/celebrations_off' }));
  await agent.handleUpdate(privateUpdate({ text: 'correct answer' }));
  assert.equal(sent.filter(message =>
    message.chatId === '-100123' && message.text.startsWith('عايز أحتفل معاكم')).length, 1);
});

test('Telegram does not celebrate a lesson completed after a second wrong answer', async t => {
  const { agent, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));

  await agent.handleUpdate(privateUpdate({ text: 'wrong answer' }));
  await agent.handleUpdate(privateUpdate({ text: 'wrong answer again' }));

  assert.equal(agent.progress['telegram:-100123:44'].currentLessonId, 'lesson_2');
  assert.equal(agent.progress['telegram:-100123:44'].lessonsCompleted, 1);
  assert.deepEqual(
    agent.progress['telegram:-100123:44'].exerciseScores.lesson_1.correctQuestionNumbers,
    []
  );
  assert.equal(sent.filter(message =>
    message.chatId === '-100123' && message.text.startsWith('عايز أحتفل معاكم')).length, 0);
});

test('Telegram cumulative exercise score does not credit a correct answer after a retry', async t => {
  const { agent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));

  await agent.handleUpdate(privateUpdate({ text: 'wrong answer' }));
  await agent.handleUpdate(privateUpdate({ text: 'correct answer' }));

  assert.deepEqual(
    agent.progress['telegram:-100123:44'].exerciseScores.lesson_1.attemptedQuestionNumbers,
    [1]
  );
  assert.deepEqual(
    agent.progress['telegram:-100123:44'].exerciseScores.lesson_1.correctQuestionNumbers,
    []
  );
});

test('Telegram tracks failed lesson video delivery and retries it from the media queue', async t => {
  const { agent, mediaActivityFile, mediaRetryRequestsFile, sent, setPrivateChatError } = createFixture(t, {
    privateChatError: new Error('temporary Telegram send failure')
  });
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  const failedActivity = readAgentMediaActivities(mediaActivityFile)[0];
  assert.equal(failedActivity.platform, 'Telegram');
  assert.equal(failedActivity.status, 'failed');
  assert.equal(failedActivity.lessonId, 'lesson_1');

  setPrivateChatError(null);
  enqueueAgentMediaRetry(failedActivity.id, mediaRetryRequestsFile);
  writeAgentMediaActivity({ ...failedActivity, status: 'retrying' }, mediaActivityFile);
  await agent.processPendingMediaRetries();

  assert.equal(readAgentMediaActivities(mediaActivityFile)[0].status, 'sent');
  assert.equal(sent.filter(message => message.type === 'video').length, 1);
});

test('Telegram records percentage progress while uploading a lesson video', async t => {
  const { agent, bot, mediaActivityFile } = createFixture(t);
  const sendVideo = bot.sendVideo.bind(bot);
  const reportedProgress = [];
  bot.sendVideo = async (...args) => {
    const reportProgress = args[4];
    const total = args[1].length;
    for (const fraction of [0.25, 0.5, 1]) {
      reportProgress(Math.floor(total * fraction), total);
      reportedProgress.push(readAgentMediaActivities(mediaActivityFile)[0].percent);
    }
    return sendVideo(...args.slice(0, 4));
  };

  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));

  assert.deepEqual(reportedProgress, [25, 50, 100]);
  const activity = readAgentMediaActivities(mediaActivityFile)[0];
  assert.equal(activity.status, 'sent');
  assert.equal(activity.loaded, activity.total);
  assert.equal(activity.percent, 100);
});

test('Telegram does not retry lesson uploads to a student without a started private chat', async t => {
  const { agent, mediaActivityFile, mediaRetryRequestsFile, privateSendAttempts } = createFixture(t, {
    privateChatStarted: false
  });
  const activity = {
    id: 'unstarted-student-video',
    platform: 'Telegram',
    mediaType: 'video',
    recipientJid: '44',
    studentName: 'Student 44',
    description: 'Lesson 1',
    lessonId: 'lesson_1',
    videoFile: 'lesson_1.mp4',
    studentKey: 'telegram:-100123:44',
    grade: 'grade_3_secondary',
    lessonIndex: 0,
    status: 'retrying'
  };
  writeAgentMediaActivity(activity, mediaActivityFile);
  enqueueAgentMediaRetry(activity.id, mediaRetryRequestsFile);

  await agent.processPendingMediaRetries();

  assert.deepEqual(privateSendAttempts, []);
  const failedActivity = readAgentMediaActivities(mediaActivityFile)[0];
  assert.equal(failedActivity.status, 'failed');
  assert.match(failedActivity.retryError, /start a private chat/);
});

test('Telegram welcomes new group members with a tagged private lesson setup instruction', async t => {
  const { agent, sent } = createFixture(t, { privateChatStarted: false });
  const joinedAtSeconds = 1_797_000_000;
  await agent.handleUpdate({
    update_id: 90,
    message: {
      message_id: 91,
      date: joinedAtSeconds,
      chat: { id: -100123, type: 'supergroup' },
      new_chat_members: [
        {
          id: 44,
          first_name: 'Maha',
          last_name: 'Ahmed',
          username: 'maha_ahmed'
        },
        { id: 99, first_name: 'Bot account', is_bot: true }
      ]
    }
  });

  const student = agent.progress['telegram:-100123:44'];
  assert.equal(student.name, 'Maha Ahmed');
  assert.equal(student.telegramUsername, 'maha_ahmed');
  assert.equal(student.telegramUserId, 44);
  assert.equal(student.telegramChatId, '-100123');
  assert.equal(student.groupJoinedAt, new Date(joinedAtSeconds * 1000).toISOString());
  assert.equal(student.status, 'awaiting_content');
  assert.equal(agent.progress['telegram:-100123:99'], undefined);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chatId, '-100123');
  assert.equal(sent[0].replyToMessageId, 91);
  assert.match(sent[0].text, /أهلاً Maha Ahmed/);
  assert.match(sent[0].text, /أمشي للخاص مع @eSchoolsdBot ودوس على زر Start/);
  assert.match(sent[0].text, /بعد ما تدوس على Start، يمكن إرسال \/lesson في الخاص/);
  assert.doesNotMatch(sent[0].text, /\/lesson في قروب الدروس/);
  assert.match(sent[0].text, /الدروس كلها حتجيك في الخاص/);
  assert.match(sent[0].text, /\/spine/);
  assert.match(sent[0].text, /\/grammar/);
  assert.match(sent[0].text, /\/literature/);
  assert.deepEqual(sent[0].entities, [
    {
      type: 'text_mention',
      offset: sent[0].text.indexOf('Maha Ahmed'),
      length: 'Maha Ahmed'.length,
      user: {
        id: 44,
        first_name: 'Maha',
        last_name: 'Ahmed',
        username: 'maha_ahmed'
      }
    },
    ...['/spine', '/grammar', '/literature'].map(command => ({
      type: 'code',
      offset: sent[0].text.indexOf(command),
      length: command.length
    }))
  ]);
  assert.ok(student.onboardingInstructionsSentAt);

  await agent.handleUpdate({
    update_id: 90,
    message: {
      message_id: 92,
      date: joinedAtSeconds,
      chat: { id: -100123, type: 'supergroup' },
      new_chat_members: [{ id: 44, first_name: 'Maha', last_name: 'Ahmed' }]
    }
  });
  assert.equal(sent.length, 1);
});

test('Telegram enrolls and welcomes students added by an administrator', async t => {
  const { agent, sent } = createFixture(t, { privateChatStarted: false });
  await agent.handleUpdate({
    update_id: 93,
    message: {
      message_id: 94,
      date: 1_797_000_000,
      from: { id: 6413779313, first_name: 'Administrator' },
      chat: { id: -100123, type: 'supergroup' },
      new_chat_members: [{ id: 45, first_name: 'Sara', last_name: 'Ali' }]
    }
  });

  const student = agent.progress['telegram:-100123:45'];
  assert.equal(student.name, 'Sara Ali');
  assert.equal(student.telegramUserId, 45);
  assert.equal(student.grade, 'grade_3_secondary');
  assert.equal(student.status, 'awaiting_content');
  assert.equal(student.groupJoinedAt, new Date(1_797_000_000 * 1000).toISOString());
  assert.deepEqual(student.groupJoinTimestamps, [
    new Date(1_797_000_000 * 1000).toISOString()
  ]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chatId, '-100123');
  assert.match(sent[0].text, /أهلاً Sara Ali/);
  assert.ok(student.onboardingInstructionsSentAt);
});

test('Telegram records group departures and rejoins without resetting lesson progress', async t => {
  const { agent } = createFixture(t);
  const studentKey = 'telegram:-100123:44';
  const joinedAt = '2026-10-10T12:00:00.000Z';
  agent.progress[studentKey] = {
    grade: 'grade_3_secondary',
    status: 'awaiting_task',
    telegramChatId: '-100123',
    telegramUserId: 44,
    telegramPrivateChatId: '44',
    groupJoinedAt: joinedAt,
    currentLessonId: 'lesson_2',
    submissionsReceived: 3
  };
  const departureAtSeconds = 1_797_000_100;
  const member = {
    user: { id: 44, first_name: 'Maha', username: 'maha_ahmed' },
    status: 'left'
  };

  await agent.handleUpdate({
    update_id: 95,
    chat_member: {
      chat: { id: -100123, type: 'supergroup' },
      from: { id: 6413779313 },
      date: departureAtSeconds,
      old_chat_member: { ...member, status: 'member' },
      new_chat_member: member
    }
  });

  let student = agent.progress[studentKey];
  const departureAt = new Date(departureAtSeconds * 1000).toISOString();
  assert.equal(student.groupMembershipStatus, 'left');
  assert.equal(student.groupMembershipUpdatedAt, departureAt);
  assert.equal(student.groupLeftAt, departureAt);
  assert.equal(student.groupJoinedAt, joinedAt);
  assert.equal(student.groupJoinTimestamps, undefined);
  assert.equal(student.status, 'awaiting_task');
  assert.equal(student.currentLessonId, 'lesson_2');
  assert.equal(student.submissionsReceived, 3);

  const rejoinedAtSeconds = departureAtSeconds + 500;
  await agent.handleUpdate({
    update_id: 96,
    chat_member: {
      chat: { id: -100123, type: 'supergroup' },
      from: { id: 6413779313 },
      date: rejoinedAtSeconds,
      old_chat_member: { ...member, status: 'left' },
      new_chat_member: { ...member, status: 'member' }
    }
  });

  student = agent.progress[studentKey];
  assert.equal(student.groupMembershipStatus, 'member');
  assert.equal(student.groupMembershipUpdatedAt,
    new Date(rejoinedAtSeconds * 1000).toISOString());
  assert.equal(student.groupLeftAt, undefined);
  assert.equal(student.groupJoinedAt, joinedAt);
  assert.deepEqual(student.groupJoinTimestamps, [
    new Date(rejoinedAtSeconds * 1000).toISOString()
  ]);
  assert.equal(student.status, 'awaiting_task');
  assert.equal(student.currentLessonId, 'lesson_2');

  await agent.handleUpdate({
    update_id: 97,
    chat_member: {
      chat: { id: -100999, type: 'supergroup' },
      date: departureAtSeconds,
      old_chat_member: { ...member, status: 'member' },
      new_chat_member: member
    }
  });
  await agent.handleUpdate({
    update_id: 98,
    chat_member: {
      chat: { id: -100123, type: 'supergroup' },
      date: departureAtSeconds,
      old_chat_member: { ...member, status: 'member' },
      new_chat_member: {
        user: { id: 6413779313, first_name: 'Admin' },
        status: 'left'
      }
    }
  });
  await agent.handleUpdate({
    update_id: 99,
    chat_member: {
      chat: { id: -100123, type: 'supergroup' },
      date: departureAtSeconds,
      old_chat_member: { ...member, status: 'member' },
      new_chat_member: {
        user: { id: 99, first_name: 'Bot', is_bot: true },
        status: 'left'
      }
    }
  });
  assert.equal(agent.progress['telegram:-100999:44'], undefined);
  assert.equal(agent.progress['telegram:-100123:6413779313'], undefined);
  assert.equal(agent.progress['telegram:-100123:99'], undefined);
});

test('Telegram lets new students start and request lessons privately without a group command', async t => {
  const { agent, sent } = createFixture(t);

  await agent.handleUpdate(privateUpdate({ userId: 77, text: '/start' }));

  assert.equal(sent.length, 1);
  assert.equal(sent[0].chatId, '77');
  assert.match(sent[0].text, /\/lesson هنا في الخاص/);
  assert.equal(agent.progress['telegram:-100123:77'].grade, 'grade_3_secondary');
  assert.equal(agent.progress['telegram:-100123:77'].telegramPrivateChatId, '77');

  await agent.handleUpdate(privateUpdate({ userId: 77, text: '/lesson' }));

  assert.ok(sent.some(message =>
    message.chatId === '77' && message.type === 'video'));
  assert.ok(sent.some(message =>
    message.chatId === '77' && message.text === 'Answer question 1.'));
  assert.ok(sent.every(message =>
    message.chatId !== '-100123' || !/أرسل .*\/lesson.*قروب/.test(message.text)));
  assert.doesNotMatch(sent[0].text, /17 ألف جنيه سوداني|رقم الحساب|بنكك|الدفع/);
});

test('Telegram ignores casual private messages from unregistered contacts', async t => {
  const { agent, sent } = createFixture(t);

  await agent.handleUpdate(privateUpdate({ userId: 77, text: 'مرحبا' }));

  assert.deepEqual(sent, []);
});

test('Telegram tells private lesson requests to start the bot first', async t => {
  const { agent, sent } = createFixture(t);

  await agent.handleUpdate(privateUpdate({ userId: 77, text: '/lesson' }));
  await agent.handleUpdate(privateUpdate({ userId: 77, text: '/lesson' }));

  assert.equal(sent.length, 2);
  assert.ok(sent.every(message =>
    /\/start/.test(message.text) && /\/lesson/.test(message.text) && /الخاص/.test(message.text)));
  assert.ok(sent.every(message => !/في قروب الدروس/.test(message.text)));
  assert.ok(sent.every(message => !/أهلين بيك/.test(message.text)));
});

test('Telegram does not send a generic reply to unsupported private commands', async t => {
  const { agent, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  sent.length = 0;

  await agent.handleUpdate(privateUpdate({ text: '/unsupported' }));

  assert.deepEqual(sent, []);
});

test('Telegram /start asks registered students to choose a lesson track without changing progress', async t => {
  const { agent, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  agent.progress['telegram:-100123:44'].correctQuestionNumbers = [1];
  const currentLessonId = agent.progress['telegram:-100123:44'].currentLessonId;
  sent.length = 0;

  await agent.handleUpdate(privateUpdate({ text: '/start', messageId: 18 }));

  assert.equal(sent[0].chatId, '44');
  assert.match(sent[0].text, /المسار/);
  assert.match(sent[0].text, /\/spine/);
  assert.match(sent[0].text, /\/grammar/);
  assert.match(sent[0].text, /\/literature/);
  assert.doesNotMatch(sent[0].text, /17 ألف|رقم الحساب|بنكك|الدفع/);
  assert.equal(sent.length, 1);
  assert.equal(agent.progress['telegram:-100123:44'].currentLessonId, currentLessonId);
  assert.deepEqual(agent.progress['telegram:-100123:44'].correctQuestionNumbers, [1]);
});

test('Telegram mentions subscription payment once after the fifth completed lesson', async t => {
  const { agent, sent, directory } = createFixture(t);
  const messagesFile = path.join(directory, 'bot_messages.json');
  saveBotMessages(listBotMessages(messagesFile).map(message => ({
    id: message.id,
    text: message.id === 'telegram_five_lesson_payment_reminder'
      ? 'Edited: ما شاء الله، كملت 5 دروس بنجاح 😍 {{paymentInformation}}'
      : message.text
  })), messagesFile);
  agent.botMessagesFile = messagesFile;
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  const student = agent.progress['telegram:-100123:44'];
  student.lessonsCompleted = 4;

  await agent.handleUpdate(privateUpdate({ text: 'correct answer' }));

  const paymentNotices = sent.filter(message => /(?:كملت|تم إكمال) 5 دروس/.test(message.text));
  assert.equal(agent.progress['telegram:-100123:44'].lessonsCompleted, 5);
  assert.equal(paymentNotices.length, 1);
  assert.match(paymentNotices[0].text, /^Edited:/);
  assert.match(paymentNotices[0].text, /17 ألف جنيه سوداني/);
  assert.match(paymentNotices[0].text, /رقم الحساب: 2865022/);
  assert.match(paymentNotices[0].text, /ورسل الإشعار هنا نفس المحادثة دي/);

  await agent.handleUpdate(privateUpdate({ text: 'correct answer' }));
  assert.equal(
    sent.filter(message => /(?:كملت|تم إكمال) 5 دروس/.test(message.text)).length,
    1
  );
});

test('Telegram asks students to start the private chat before sending lessons there', async t => {
  const { agent, privateSendAttempts, sent, setPrivateChatError } = createFixture(t, {
    privateChatStarted: false,
    privateChatError: new Error("Telegram sendVideo failed: Forbidden: bot can't initiate conversation with a user")
  });
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));

  assert.equal(sent.length, 1);
  assert.deepEqual(privateSendAttempts, []);
  assert.equal(sent[0].chatId, '-100123');
  assert.match(sent[0].text, /أهلاً Student 44/);
  assert.match(sent[0].text, /@eSchoolsdBot/);
  assert.match(sent[0].text, /زر Start/);
  assert.match(sent[0].text, /\/spine/);
  assert.match(sent[0].text, /\/grammar/);
  assert.match(sent[0].text, /\/literature/);
  assert.deepEqual(sent[0].entities, [
    {
      type: 'text_mention',
      offset: sent[0].text.indexOf('Student 44'),
      length: 'Student 44'.length,
      user: { id: 44, first_name: 'Student 44', is_bot: false }
    },
    ...['/spine', '/grammar', '/literature'].map(command => ({
      type: 'code',
      offset: sent[0].text.indexOf(command),
      length: command.length
    }))
  ]);
  assert.equal(agent.progress['telegram:-100123:44'].currentLessonId, undefined);
  assert.equal(agent.progress['telegram:-100123:44'].telegramPrivateChatId, undefined);

  setPrivateChatError(null);
  await agent.handleUpdate(privateUpdate({ text: '/start' }));

  assert.equal(sent.at(-1).chatId, '44');
  assert.match(sent.at(-1).text, /\/spine/);
  assert.match(sent.at(-1).text, /\/grammar/);
  assert.match(sent.at(-1).text, /\/literature/);

  await agent.handleUpdate(privateUpdate({ text: '/grammar' }));
  assert.deepEqual(getSentMessagesTo(sent, '44').slice(-2).map(message => message.type), ['video', 'text']);
  assert.deepEqual(getSentMessagesTo(sent, '44').slice(-2).map(message => message.chatId), ['44', '44']);
  await agent.handleUpdate(groupUpdate({ text: '/lesson' }));
  assert.match(sent.at(-2).text, /\/literature/);
  assert.match(sent.at(-1).text, /خيارات المسارات في الخاص/);
});

test('Telegram group /lesson sends options privately after the student starts the bot', async t => {
  const { agent, privateSendAttempts, sent } = createFixture(t, {
    privateChatStarted: false
  });
  const studentKey = 'telegram:-100123:44';

  await agent.handleUpdate(groupUpdate({ text: '/lesson' }));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chatId, '-100123');
  assert.match(sent[0].text, /زر Start/);
  assert.deepEqual(privateSendAttempts, []);

  await agent.handleUpdate(privateUpdate({ text: '/start' }));
  assert.equal(sent.at(-1).chatId, '44');
  assert.match(sent.at(-1).text, /\/spine/);

  const previousPrivateMessageCount = sent.filter(message => message.chatId === '44').length;
  await agent.handleUpdate(groupUpdate({ text: '/lesson' }));

  const privateMessages = sent.filter(message => message.chatId === '44');
  assert.equal(privateMessages.length, previousPrivateMessageCount + 1);
  assert.match(privateMessages.at(-1).text, /\/spine/);
  assert.match(privateMessages.at(-1).text, /\/grammar/);
  assert.match(privateMessages.at(-1).text, /\/literature/);
  assert.equal(sent.at(-1).chatId, '-100123');
  assert.match(sent.at(-1).text, /خيارات المسارات في الخاص/);
  assert.equal(agent.progress[studentKey].currentLessonId, undefined);
});

test('Telegram track requests do not upload lessons before the student starts a private chat', async t => {
  const { agent, privateSendAttempts, sent } = createFixture(t, {
    privateChatStarted: false
  });
  await agent.handleUpdate(groupUpdate({ text: '/literature' }));

  assert.deepEqual(privateSendAttempts, []);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chatId, '-100123');
  assert.match(sent[0].text, /زر Start/);
  assert.equal(agent.progress['telegram:-100123:44'].telegramPrivateChatId, undefined);
  assert.equal(agent.progress['telegram:-100123:44'].activeTelegramTrack, undefined);
});

test('Telegram does not grade group messages for a student without a private chat', async t => {
  let evaluations = 0;
  const { agent } = createFixture(t, {
    privateChatStarted: false,
    evaluateTask: async () => {
      evaluations += 1;
      return { isTaskSubmission: true };
    }
  });
  const studentKey = 'telegram:-100123:44';
  agent.progress[studentKey] = {
    grade: 'grade_3_secondary',
    telegramChatId: '-100123',
    telegramUserId: 44,
    currentLessonId: 'lesson_1',
    status: 'awaiting_task'
  };
  agent.saveProgress();

  await agent.handleUpdate(groupUpdate({ text: 'My answer' }));

  assert.equal(evaluations, 0);
  assert.equal(agent.progress[studentKey].lastTaskSubmission, undefined);
});

test('admin lesson delivery fails without uploading when the student has no private chat', async t => {
  const { agent, lessonSkipQueue, privateSendAttempts } = createFixture(t, {
    privateChatStarted: false
  });
  const studentKey = 'telegram:-100123:44';
  agent.progress[studentKey] = {
    grade: 'grade_3_secondary',
    telegramChatId: '-100123',
    telegramUserId: 44,
    currentLessonId: 'lesson_1',
    status: 'awaiting_task'
  };
  agent.saveProgress();
  const request = lessonSkipQueue.enqueue({
    platform: 'Telegram',
    studentKey,
    chatId: '-100123',
    userId: '44',
    gradeKey: 'grade_3_secondary',
    currentLessonId: 'lesson_1',
    nextLessonId: 'lesson_2'
  }).request;

  await agent.processPendingLessonSkips();

  assert.deepEqual(privateSendAttempts, []);
  assert.equal(lessonSkipQueue.read().find(item => item.id === request.id).status, 'failed');
  assert.match(lessonSkipQueue.read().find(item => item.id === request.id).error, /No private Telegram chat/);
});

test('Telegram /lesson does not resend a pending task but /repeat does', async t => {
  const { agent, sent } = createFixture(t);
  const privateMessages = () => getSentMessagesTo(sent, '44');
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  sent.length = 0;

  await agent.handleUpdate(privateUpdate({ text: '/lesson', messageId: 18 }));

  assert.deepEqual(sent.map(message => message.type), ['text']);
  assert.match(sent[0].text, /\/repeat/);
  assert.equal(agent.progress['telegram:-100123:44'].currentLessonId, 'lesson_1');

  await agent.handleUpdate(privateUpdate({ text: '/repeat', messageId: 19 }));
  const privateLessonDelivery = privateMessages().filter(message =>
    message.type === 'video' || message.text === 'Answer question 1.');
  assert.deepEqual(privateLessonDelivery.slice(-2).map(message => message.type), ['video', 'text']);
  assert.equal(privateLessonDelivery.at(-2).video.toString(), 'lesson_1');
  assert.equal(privateLessonDelivery.at(-2).replyToMessageId, 19);
  assert.equal(privateLessonDelivery.at(-1).text, 'Answer question 1.');
  assert.equal(privateLessonDelivery.at(-1).replyToMessageId, 19);
  assert.deepEqual(
    agent.progress['telegram:-100123:44'].telegramChatHistory.map(message => message.role),
    ['student', 'bot', 'bot', 'student', 'bot', 'student', 'bot', 'bot']
  );
  assert.equal(
    agent.progress['telegram:-100123:44'].telegramChatHistory[3].text,
    '/lesson'
  );
});

test('Telegram private /previous and /next navigate lessons and persist lesson history', async t => {
  const { agent, directory, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  const privateMessages = () => getSentMessagesTo(sent, '44');
  assert.deepEqual(agent.progress['telegram:-100123:44'].lessonHistory, ['lesson_1']);

  await agent.handleUpdate(privateUpdate({ text: '/next', messageId: 20 }));
  let student = agent.progress['telegram:-100123:44'];
  assert.equal(student.currentLessonId, 'lesson_2');
  assert.equal(student.currentLessonIndex, 1);
  assert.equal(student.status, 'awaiting_task');
  assert.equal(student.lessonsCompleted, 0);
  assert.deepEqual(student.lessonHistory, ['lesson_1', 'lesson_2']);
  assert.deepEqual(privateMessages().slice(-2).map(message => message.type), ['video', 'text']);
  assert.equal(privateMessages().at(-1).text, 'Answer question 2.');

  await agent.handleUpdate(privateUpdate({ text: '/previous', messageId: 21 }));
  student = agent.progress['telegram:-100123:44'];
  assert.equal(student.currentLessonId, 'lesson_1');
  assert.deepEqual(student.lessonHistory, ['lesson_1', 'lesson_2']);
  assert.equal(privateMessages().at(-1).text, 'Answer question 1.');

  await agent.handleUpdate(privateUpdate({ text: '/next', messageId: 22 }));
  student = agent.progress['telegram:-100123:44'];
  assert.equal(student.currentLessonId, 'lesson_2');
  assert.deepEqual(student.lessonHistory, ['lesson_1', 'lesson_2']);
  assert.equal(student.lessonsCompleted, 0);
  const persisted = JSON.parse(fs.readFileSync(
    path.join(directory, 'telegram_progress.json'),
    'utf8'
  ));
  assert.deepEqual(persisted['telegram:-100123:44'].lessonHistory, ['lesson_1', 'lesson_2']);
});

test('Telegram /next returns to Grammar without discarding a pending Literature exercise', async t => {
  const { agent, directory, lessonManager, sent } = createFixture(t);
  const studentKey = 'telegram:-100123:44';
  const literatureLesson = {
    id: 'chapter_1',
    title: 'Chapter One',
    videoFile: 'chapter_1.mp4',
    taskMessage: 'Answer the chapter question.',
    answerKey: ['correct answer']
  };
  fs.writeFileSync(path.join(directory, literatureLesson.videoFile), 'literature');
  lessonManager.lessonsConfig.grade_3_secondary.collections = {
    treasure_island: { lessons: [literatureLesson] }
  };

  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  await agent.handleUpdate(groupUpdate({ text: '/literature' }));
  assert.equal(
    agent.progress[studentKey].telegramLessonTracks.literature.status,
    'awaiting_task'
  );

  await agent.handleUpdate(privateUpdate({ text: '/next' }));

  const student = agent.progress[studentKey];
  assert.equal(student.currentLessonId, 'lesson_2');
  assert.equal(student.activeTelegramTrack, 'grammar');
  assert.equal(student.telegramLessonTracks.literature.activeLessonId, 'chapter_1');
  assert.equal(student.telegramLessonTracks.literature.status, 'awaiting_task');
  const privateMessages = getSentMessagesTo(sent, '44');
  assert.equal(privateMessages.at(-2).type, 'video');
  assert.equal(privateMessages.at(-2).video.toString(), 'lesson_2');

  const videoCount = sent.filter(message => message.type === 'video').length;
  await agent.handleUpdate(privateUpdate({ text: '/literature' }));
  assert.equal(sent.filter(message => message.type === 'video').length, videoCount);
  assert.match(sent.at(-1).text, /منتظر إجابتك/);
});

test('Telegram lesson navigation restores previously saved task answers', async t => {
  const { agent, sent } = createFixture(t);
  const lesson = agent.lessonManager.lessonsConfig.grade_3_secondary.lessons[0];
  lesson.taskMessage = 'Answer questions 1 and 2.';
  lesson.answerKey = ['answer 1', 'answer 2'];
  agent.evaluateTask = async () => ({
    isTaskSubmission: true,
    allCorrect: false,
    answeredQuestionNumbers: [1],
    correctQuestionNumbers: [1],
    uncertainQuestionNumbers: [],
    incorrectAnswers: []
  });

  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  await agent.handleUpdate(privateUpdate({ text: 'answer 1' }));
  assert.deepEqual(agent.progress['telegram:-100123:44'].correctQuestionNumbers, [1]);

  await agent.handleUpdate(privateUpdate({ text: '/next' }));
  await agent.handleUpdate(privateUpdate({ text: '/previous' }));

  const student = agent.progress['telegram:-100123:44'];
  assert.equal(student.currentLessonId, 'lesson_1');
  assert.equal(student.status, 'awaiting_reattempt');
  assert.deepEqual(student.correctQuestionNumbers, [1]);
  assert.deepEqual(student.retryQuestionNumbers, []);
});

test('Telegram private lesson navigation reports when no previous or next lesson is available', async t => {
  const { agent, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));

  await agent.handleUpdate(privateUpdate({ text: '/previous' }));
  assert.match(sent.at(-1).text, /ما في حصة سابقة جاهزة/);
  assert.equal(agent.progress['telegram:-100123:44'].currentLessonId, 'lesson_1');

  await agent.handleUpdate(privateUpdate({ text: '/next' }));
  await agent.handleUpdate(privateUpdate({ text: '/next' }));
  assert.match(sent.at(-1).text, /ما في حصة جاية متوفرة/);
  assert.equal(agent.progress['telegram:-100123:44'].currentLessonId, 'lesson_2');
});

test('Telegram /number privately sends that lesson and makes it active', async t => {
  const { agent, directory, lessonManager, sent } = createFixture(t);
  const lesson6 = {
    id: 'lesson_6',
    title: 'Lesson 6',
    videoFile: 'lesson_6.mp4',
    caption: 'Watch lesson 6',
    taskMessage: 'Answer all ten questions.',
    answerKey: Array.from({ length: 10 }, (_, index) => `answer ${index + 1}`)
  };
  fs.writeFileSync(path.join(directory, lesson6.videoFile), Buffer.from(lesson6.id));
  lessonManager.lessonsConfig.grade_3_secondary.lessons.push(lesson6);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  sent.length = 0;

  await agent.handleUpdate(privateUpdate({ text: '/6', messageId: 19 }));

  const privateMessages = sent.filter(message => message.chatId === '44');
  assert.deepEqual(privateMessages.map(message => message.type), ['video', 'text']);
  assert.equal(privateMessages[0].video.toString(), 'lesson_6');
  assert.equal(privateMessages[1].text, 'Answer all ten questions.');
  const progress = agent.progress['telegram:-100123:44'];
  assert.equal(progress.currentLessonId, 'lesson_6');
  assert.equal(progress.currentLessonIndex, 2);
  assert.equal(progress.status, 'awaiting_task');
  assert.deepEqual(progress.correctQuestionNumbers, []);
});

test('Telegram marks a video-only lesson complete after delivery and /lesson advances normally', async t => {
  const { agent, directory, lessonManager, sent } = createFixture(t);
  const lessons = lessonManager.lessonsConfig.grade_3_secondary.lessons;
  lessons[1] = {
    ...lessons[1],
    hasExercise: false,
    taskMessage: '',
    answerKey: []
  };
  const lesson3 = {
    id: 'lesson_3',
    title: 'Lesson 3',
    videoFile: 'lesson_3.mp4',
    taskMessage: 'Answer question 3.',
    answerKey: ['answer 3']
  };
  fs.writeFileSync(path.join(directory, lesson3.videoFile), Buffer.from('lesson 3'));
  lessons.push(lesson3);

  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  await agent.handleUpdate(privateUpdate({ text: '2', messageId: 19 }));

  const completedVideoLesson = agent.progress['telegram:-100123:44'];
  assert.equal(completedVideoLesson.currentLessonId, 'lesson_2');
  assert.equal(completedVideoLesson.status, 'completed');
  assert.equal(completedVideoLesson.lessonsCompleted, 1);
  assert.deepEqual(completedVideoLesson.lessonCompletionCounts, { lesson_2: 1 });
  assert.deepEqual(sent.slice(-1).map(message => message.type), ['video']);

  await agent.handleUpdate(privateUpdate({ text: '/lesson', messageId: 20 }));
  assert.match(sent.at(-1).text, /1\. Lesson 1[\s\S]*3\. Lesson 3/);
  await agent.handleUpdate(privateUpdate({ text: '3', messageId: 21 }));
  const nextLesson = agent.progress['telegram:-100123:44'];
  assert.equal(nextLesson.currentLessonId, 'lesson_3');
  assert.equal(nextLesson.status, 'awaiting_task');
  assert.deepEqual(sent.slice(-2).map(message =>
    message.type === 'video' ? 'video' : message.text), ['video', 'Answer question 3.']);
});

test('Telegram grading keeps students isolated and sends the next lesson after a correct answer', async t => {
  const { agent, sent } = createFixture(t);
  markPrivateChatStarted(agent, 45);
  await agent.handleUpdate(groupUpdate({ userId: 44, text: '/grammar', messageId: 10 }));
  await agent.handleUpdate(groupUpdate({ userId: 45, text: '/grammar', messageId: 11 }));
  await agent.handleUpdate(privateUpdate({ userId: 44, text: '1', messageId: 19 }));
  await agent.handleUpdate(privateUpdate({ userId: 45, text: '1', messageId: 20 }));
  await agent.handleUpdate(privateUpdate({
    userId: 44,
    text: 'correct answer',
    messageId: 21
  }));

  assert.equal(agent.progress['telegram:-100123:44'].currentLessonId, 'lesson_2');
  assert.equal(agent.progress['telegram:-100123:44'].status, 'awaiting_task');
  assert.equal(agent.progress['telegram:-100123:45'].currentLessonId, 'lesson_1');
  assert.equal(agent.progress['telegram:-100123:45'].status, 'awaiting_task');
  assert.equal(agent.progress['telegram:-100123:44'].lessonsCompleted, 1);
  assert.deepEqual(agent.progress['telegram:-100123:44'].lessonCompletionCounts, {
    lesson_1: 1
  });
  assert.deepEqual(
    agent.progress['telegram:-100123:44'].exerciseScores.lesson_1.correctQuestionNumbers,
    [1]
  );
  assert.deepEqual(
    agent.progress['telegram:-100123:44'].exerciseScores.lesson_2.correctQuestionNumbers,
    []
  );
  assert.equal(agent.progress['telegram:-100123:44'].submissionsReceived, 1);
  assert.ok(agent.progress['telegram:-100123:44'].joinedAt);
  assert.deepEqual(
    sent.filter(message => message.chatId === '44').slice(-3)
      .map(message => message.type === 'video' ? 'video' : message.text),
    [
      'ممتاز! كل الإجابات صحيحة،\n\nيلا دا مستوى ناس الـ93 وفوق والله!\n\nخلينا نستمر كدا وحننبهر بالنتيجة.\n\nبجيك هسي الفيديو البعدو.',
      'video',
      'Answer question 2.'
    ]
  );
  assert.ok(sent.filter(message => message.chatId === '44').slice(-3)
    .every(message => message.chatId === '44'));
  assert.equal(sent.filter(message => message.chatId === '44').at(-3).replyToMessageId, 21);
  assert.equal(sent.filter(message =>
    message.chatId === '-100123' && message.text.startsWith('عايز أحتفل معاكم')).length, 1);
});

test('Telegram lesson campaigns send materials together but grade exercises in order', async t => {
  const { agent, sent } = createFixture(t);
  const studentKey = 'telegram:-100123:44';
  const result = await agent.deliverTelegramLessonCampaign(studentKey, {
    gradeKey: 'grade_3_secondary',
    privateChatId: '44',
    lessonIds: ['lesson_1', 'lesson_2'],
    expectedCurrentLessonId: null,
    expectedProgressStatus: 'awaiting_content',
    expectedActiveTelegramTrack: null
  }, 'campaign-1');

  assert.equal(result.status, 'sent');
  assert.equal(agent.progress[studentKey].currentLessonId, 'lesson_1');
  assert.deepEqual(agent.progress[studentKey].telegramLessonCampaign.pendingLessonIds, ['lesson_2']);
  assert.deepEqual(
    sent.filter(message => message.chatId === '44').map(message =>
      message.type === 'video' ? 'video' : message.text),
    ['video', 'Answer question 1.', 'video', 'Answer question 2.']
  );

  await agent.handleUpdate(privateUpdate({ text: '/next' }));
  assert.equal(agent.progress[studentKey].currentLessonId, 'lesson_1');
  assert.match(sent.at(-1).text, /بالترتيب/);

  await agent.handleUpdate(privateUpdate({ text: 'correct answer' }));
  assert.equal(agent.progress[studentKey].currentLessonId, 'lesson_2');
  assert.equal(agent.progress[studentKey].status, 'awaiting_task');
  assert.deepEqual(agent.progress[studentKey].telegramLessonCampaign.pendingLessonIds, []);
  assert.equal(
    agent.progress[studentKey].telegramLessonCampaign.assignments[0].taskStatus,
    'completed'
  );
  assert.equal(
    agent.progress[studentKey].telegramLessonCampaign.assignments[1].taskStatus,
    'in_progress'
  );
  assert.equal(
    sent.filter(message => message.chatId === '44' && message.type === 'video').length,
    2
  );
  assert.match(sent.at(-1).text, /مواد الدرس/);

  await agent.handleUpdate(privateUpdate({ text: 'correct answer' }));
  assert.equal(agent.progress[studentKey].status, 'completed');
  assert.equal(agent.progress[studentKey].telegramLessonCampaign.status, 'completed');
  assert.deepEqual(
    agent.progress[studentKey].telegramLessonCampaign.assignments.map(item => item.taskStatus),
    ['completed', 'completed']
  );
  assert.equal(
    agent.progress[studentKey].telegramLessonCampaign.assignments
      .every(item => item.attempts.length === 1 && item.attempts[0].checkedAt),
    true
  );
});

test('Telegram campaigns grade retries against the assigned task snapshot and ignore duplicate submissions', async t => {
  const evaluatedTasks = [];
  const { agent, lessonManager, sent } = createFixture(t, {
    evaluateTask: async lesson => {
      evaluatedTasks.push({
        taskMessage: lesson.taskMessage,
        answerKey: lesson.answerKey
      });
      return {
        isTaskSubmission: true,
        allCorrect: true,
        answeredQuestionNumbers: [1],
        correctQuestionNumbers: [1],
        incorrectAnswers: []
      };
    }
  });
  const studentKey = 'telegram:-100123:44';
  await agent.deliverTelegramLessonCampaign(studentKey, {
    gradeKey: 'grade_3_secondary',
    privateChatId: '44',
    lessonIds: ['lesson_1', 'lesson_2'],
    expectedCurrentLessonId: null,
    expectedProgressStatus: 'awaiting_content',
    expectedActiveTelegramTrack: null
  }, 'campaign-snapshot');
  const duplicateAnswer = privateUpdate({ text: 'answer for original task', messageId: 990 });
  lessonManager.lessonsConfig.grade_3_secondary.lessons[0].taskMessage = 'Edited after campaign send.';
  lessonManager.lessonsConfig.grade_3_secondary.lessons[0].answerKey = ['edited answer'];
  lessonManager.lessonsConfig.grade_3_secondary.lessons[1].taskMessage = 'Second task edited after send.';
  lessonManager.lessonsConfig.grade_3_secondary.lessons[1].answerKey = ['second edited answer'];

  await agent.handleUpdate(duplicateAnswer);
  assert.deepEqual(evaluatedTasks, [{
    taskMessage: 'Answer question 1.',
    answerKey: ['answer 1']
  }]);
  assert.equal(agent.progress[studentKey].currentLessonId, 'lesson_2');
  assert.equal(
    agent.progress[studentKey].telegramLessonCampaign.assignments[0].taskStatus,
    'completed'
  );

  await agent.handleUpdate(duplicateAnswer);
  assert.deepEqual(evaluatedTasks, [{
    taskMessage: 'Answer question 1.',
    answerKey: ['answer 1']
  }]);
  assert.equal(agent.progress[studentKey].currentLessonId, 'lesson_2');
  assert.equal(agent.progress[studentKey].status, 'awaiting_task');
  assert.equal(sent.filter(message =>
    message.chatId === '44' && message.text?.includes('أرسل إجابتك لآخر تمرين')).length, 0);

  await agent.handleUpdate(privateUpdate({ text: 'answer for second original task', messageId: 991 }));
  assert.deepEqual(evaluatedTasks, [
    { taskMessage: 'Answer question 1.', answerKey: ['answer 1'] },
    { taskMessage: 'Answer question 2.', answerKey: ['answer 2'] }
  ]);
  assert.deepEqual(
    agent.progress[studentKey].telegramLessonCampaign.assignments.map(item => item.taskStatus),
    ['completed', 'completed']
  );
});

test('Telegram campaign keeps a failed task active until the student retries it correctly', async t => {
  const { agent } = createFixture(t);
  const studentKey = 'telegram:-100123:44';
  await agent.deliverTelegramLessonCampaign(studentKey, {
    gradeKey: 'grade_3_secondary',
    privateChatId: '44',
    lessonIds: ['lesson_1'],
    expectedCurrentLessonId: null,
    expectedProgressStatus: 'awaiting_content',
    expectedActiveTelegramTrack: null
  }, 'campaign-retry');

  await agent.handleUpdate(privateUpdate({ text: 'wrong answer' }));
  const assignment = agent.progress[studentKey].telegramLessonCampaign.assignments[0];
  assert.equal(assignment.taskStatus, 'retry_needed');
  assert.equal(assignment.attempts[0].status, 'retry_needed');
  assert.ok(assignment.attempts[0].checkedAt);
  assert.equal(agent.progress[studentKey].currentLessonId, 'lesson_1');
  assert.equal(agent.progress[studentKey].status, 'awaiting_reattempt');

  await agent.handleUpdate(privateUpdate({ text: 'correct answer' }));
  assert.equal(assignment.taskStatus, 'completed');
  assert.deepEqual(assignment.attempts.map(attempt => attempt.status), [
    'retry_needed',
    'completed'
  ]);
  assert.equal(agent.progress[studentKey].telegramLessonCampaign.status, 'completed');
});

test('Telegram lesson campaign queue records delivery progress and honors cancellation', async t => {
  const { agent, directory, sent } = createFixture(t);
  const studentKey = 'telegram:-100123:44';
  const requestsFile = path.join(directory, 'lesson-campaigns.json');
  const stateFile = path.join(directory, 'lesson-campaign-state.json');
  agent.lessonCampaignRequestsFile = requestsFile;
  agent.lessonCampaignStateFile = stateFile;
  agent.lessonCampaignSendIntervalMs = 0;
  const plan = {
    jid: studentKey,
    name: 'Student',
    gradeKey: 'grade_3_secondary',
    privateChatId: '44',
    lessonIds: ['lesson_1'],
    lessonTitles: ['Lesson 1'],
    expectedCurrentLessonId: null,
    expectedProgressStatus: 'awaiting_content',
    expectedActiveTelegramTrack: null
  };
  fs.writeFileSync(requestsFile, JSON.stringify([{
    id: 'campaign-queued',
    telegramLessonCampaign: { lessonTitles: ['Lesson 1'] },
    recipients: [plan],
    createdAt: new Date().toISOString(),
    cancelled: false
  }]));

  assert.equal(await agent.processPendingLessonCampaigns(), true);
  const finished = JSON.parse(fs.readFileSync(stateFile, 'utf8')).jobs['campaign-queued'];
  assert.equal(finished.status, 'completed');
  assert.equal(finished.sent, 1);
  assert.equal(finished.recipientResults[0].status, 'sent');
  assert.equal(sent.filter(message => message.chatId === '44').length, 2);

  fs.writeFileSync(requestsFile, JSON.stringify([{
    id: 'campaign-cancelled',
    telegramLessonCampaign: { lessonTitles: ['Lesson 1'] },
    recipients: [plan],
    createdAt: new Date().toISOString(),
    cancelled: true
  }]));
  assert.equal(await agent.processPendingLessonCampaigns(), true);
  const cancelled = JSON.parse(fs.readFileSync(stateFile, 'utf8')).jobs['campaign-cancelled'];
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.sent, 0);
});

test('Telegram recurring campaigns queue fresh next lessons and skip busy students', async t => {
  const { agent, directory } = createFixture(t);
  const studentKey = 'telegram:-100123:44';
  const now = Date.now();
  agent.progress[studentKey].lastActivityAt = new Date(now).toISOString();
  agent.progress[studentKey].activityTimestamps = [new Date(now).toISOString()];
  agent.saveProgress();
  const requestsFile = path.join(directory, 'recurring-campaigns.json');
  const schedulesFile = path.join(directory, 'recurring-campaign-schedules.json');
  agent.lessonCampaignRequestsFile = requestsFile;
  agent.lessonCampaignSchedulesFile = schedulesFile;
  fs.writeFileSync(requestsFile, '[]');
  fs.writeFileSync(schedulesFile, JSON.stringify({
    schedules: [{
      id: 'daily-next-lesson',
      input: {
        activeDays: 7,
        gradeKey: 'grade_3_secondary',
        audience: 'all-active',
        jids: [],
        mode: 'next',
        lessonCount: 1
      },
      frequency: 'daily',
      time: '18:00',
      weekday: null,
      timeZone: 'Africa/Khartoum',
      nextRunAt: new Date(now - 1000).toISOString(),
      status: 'active'
    }]
  }));

  assert.equal(await agent.processDueLessonCampaignSchedules(now), true);
  const requests = JSON.parse(fs.readFileSync(requestsFile, 'utf8'));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].recipients[0].jid, studentKey);
  assert.deepEqual(requests[0].recipients[0].lessonIds, ['lesson_1']);
  const firstScheduleState = JSON.parse(fs.readFileSync(schedulesFile, 'utf8'));
  assert.equal(firstScheduleState.schedules[0].lastRun.status, 'queued');
  assert.ok(Date.parse(firstScheduleState.schedules[0].nextRunAt) > now);

  agent.progress[studentKey].status = 'awaiting_task';
  agent.saveProgress();
  const laterNow = now + 2000;
  firstScheduleState.schedules[0].nextRunAt = new Date(laterNow - 1000).toISOString();
  fs.writeFileSync(schedulesFile, JSON.stringify(firstScheduleState));
  assert.equal(await agent.processDueLessonCampaignSchedules(laterNow), true);
  assert.equal(JSON.parse(fs.readFileSync(requestsFile, 'utf8')).length, 1);
  const skippedScheduleState = JSON.parse(fs.readFileSync(schedulesFile, 'utf8'));
  assert.equal(skippedScheduleState.schedules[0].lastRun.status, 'skipped');
});

test('Telegram uses admin lesson edits when delivering the next lesson without restarting', async t => {
  let shouldApplyEdit = false;
  const { agent, sent } = createFixture(t, {
    refreshLessonsConfig: lessonManager => {
      if (!shouldApplyEdit) return false;
      shouldApplyEdit = false;
      lessonManager.lessonsConfig.grade_3_secondary.lessons[1].taskMessage =
        'Updated task from the admin dashboard.';
      return true;
    }
  });
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  const privateMessages = () => getSentMessagesTo(sent, '44');
  shouldApplyEdit = true;

  await agent.handleUpdate(privateUpdate({ text: 'correct answer' }));

  assert.equal(agent.progress['telegram:-100123:44'].currentLessonId, 'lesson_2');
  assert.equal(privateMessages().at(-1).text, 'Updated task from the admin dashboard.');
});

test('Telegram clears previously accepted answers when an active lesson task changes', async t => {
  const { agent, lessonManager, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  const student = agent.progress['telegram:-100123:44'];
  student.correctQuestionNumbers = [1];
  lessonManager.lessonsConfig.grade_3_secondary.lessons[0] = {
    ...lessonManager.lessonsConfig.grade_3_secondary.lessons[0],
    taskMessage: 'Updated two-question task.',
    answerKey: ['updated answer one', 'updated answer two']
  };
  let gradedQuestions;
  agent.evaluateTask = async (_lesson, _submission, _studentName, { pendingQuestionNumbers }) => {
    gradedQuestions = pendingQuestionNumbers;
    return {
      isTaskSubmission: true,
      allCorrect: true,
      answeredQuestionNumbers: pendingQuestionNumbers,
      correctQuestionNumbers: pendingQuestionNumbers
    };
  };

  await agent.handleUpdate(privateUpdate({ text: 'both updated answers' }));

  assert.deepEqual(gradedQuestions, [1, 2]);
  assert.equal(agent.progress['telegram:-100123:44'].currentLessonId, 'lesson_2');
  assert.ok(sent.some(message =>
    message.type === 'text' && message.chatId === '44' &&
    message.text.includes('كل الإجابات صحيحة')));
});

test('Telegram clears previously accepted answers when lesson source notes change', async t => {
  const { agent, lessonManager } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  const student = agent.progress['telegram:-100123:44'];
  student.correctQuestionNumbers = [1];
  lessonManager.lessonsConfig.grade_3_secondary.lessons[0].sourceNotes =
    'The video adds a new fact needed to answer the exercise.';
  let gradedQuestions;
  agent.evaluateTask = async (_lesson, _submission, _studentName, { pendingQuestionNumbers }) => {
    gradedQuestions = pendingQuestionNumbers;
    return {
      isTaskSubmission: true,
      allCorrect: true,
      answeredQuestionNumbers: pendingQuestionNumbers,
      correctQuestionNumbers: pendingQuestionNumbers
    };
  };

  await agent.handleUpdate(privateUpdate({ text: 'updated answer' }));

  assert.deepEqual(gradedQuestions, [1]);
});

test('Telegram keeps lesson answers and grading feedback out of the group', async t => {
  const { agent, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  const groupMessagesBeforeAnswer = sent.filter(message => message.chatId === '-100123').length;
  await agent.handleUpdate(groupUpdate({ text: 'correct answer', messageId: 21 }));

  assert.equal(agent.progress['telegram:-100123:44'].currentLessonId, 'lesson_1');
  assert.equal(sent.filter(message => message.chatId === '-100123').length, groupMessagesBeforeAnswer);
  assert.equal(sent.at(-1).chatId, '44');
  assert.match(sent.at(-1).text, /الأجوبة في المحادثة الخاصة معاي\./);
  await agent.handleUpdate(privateUpdate({ text: 'correct answer', messageId: 22 }));
  assert.equal(agent.progress['telegram:-100123:44'].currentLessonId, 'lesson_2');
  assert.ok(sent.filter(message => message.chatId === '44').slice(-3)
    .every(message => message.chatId === '44'));
});

test('Telegram ignores unrelated group chat while preserving task-answer routing', async t => {
  let classifications = 0;
  const { agent, sent } = createFixture(t, {
    evaluateTask: async () => {
      classifications += 1;
      return { isTaskSubmission: false };
    }
  });
  const studentKey = 'telegram:-100123:44';
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  sent.length = 0;

  await agent.handleUpdate(groupUpdate({ text: 'Good morning' }));
  await agent.handleUpdate(groupUpdate({ text: '/unknown' }));
  assert.equal(classifications, 1);
  assert.equal(sent.length, 0);
  assert.equal(agent.progress[studentKey].lastTaskSubmission, undefined);

  agent.progress[studentKey].status = 'awaiting_content';
  await agent.handleUpdate(groupUpdate({ text: 'Thanks' }));
  assert.equal(classifications, 1);
  assert.equal(sent.length, 0);
});

test('admin lesson skip delivers the next Telegram lesson and updates progress after delivery', async t => {
  const { agent, lessonSkipQueue, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar', messageId: 10 }));
  const studentKey = 'telegram:-100123:44';
  const created = lessonSkipQueue.enqueue({
    platform: 'Telegram',
    studentKey,
    chatId: '-100123',
    userId: '44',
    gradeKey: 'grade_3_secondary',
    currentLessonId: 'lesson_1',
    nextLessonId: 'lesson_2'
  });

  await agent.processPendingLessonSkips();

  assert.equal(agent.progress[studentKey].currentLessonId, 'lesson_2');
  assert.equal(agent.progress[studentKey].currentLessonIndex, 1);
  assert.equal(agent.progress[studentKey].status, 'awaiting_task');
  const privateMessages = getSentMessagesTo(sent, '44');
  assert.deepEqual(privateMessages.slice(-2).map(message =>
    message.type === 'video' ? 'video' : message.text), ['video', 'Answer question 2.']);
  assert.equal(lessonSkipQueue.latestForStudent(studentKey).status, 'sent');
  assert.equal(lessonSkipQueue.read().find(item => item.id === created.request.id).status, 'sent');
});

test('admin can send any configured Telegram lesson and make it active for the student', async t => {
  const { agent, directory, lessonManager, lessonSkipQueue, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar', messageId: 10 }));
  const studentKey = 'telegram:-100123:44';
  const lesson3 = {
    id: 'lesson_3',
    title: 'Lesson Three',
    videoFile: 'lesson_3.mp4',
    caption: 'Watch lesson three',
    taskMessage: 'Answer question 3.',
    answerKey: ['answer 3']
  };
  fs.writeFileSync(path.join(directory, lesson3.videoFile), Buffer.from('lesson 3'));
  lessonManager.lessonsConfig.grade_3_secondary.lessons.push(lesson3);
  const request = lessonSkipQueue.enqueue({
    requestType: 'send_lesson',
    platform: 'Telegram',
    studentKey,
    chatId: '-100123',
    userId: '44',
    gradeKey: 'grade_3_secondary',
    currentLessonId: 'lesson_1',
    nextLessonId: 'lesson_3'
  }).request;

  await agent.processPendingLessonSkips();

  assert.equal(agent.progress[studentKey].currentLessonId, 'lesson_3');
  assert.equal(agent.progress[studentKey].currentLessonIndex, 2);
  assert.equal(agent.progress[studentKey].status, 'awaiting_task');
  const privateMessages = getSentMessagesTo(sent, '44');
  assert.deepEqual(privateMessages.slice(-2).map(message =>
    message.type === 'video' ? 'video' : message.text), ['video', 'Answer question 3.']);
  assert.equal(lessonSkipQueue.read().find(item => item.id === request.id).status, 'sent');
});

test('admin can send a first Telegram lesson before the student has a current lesson', async t => {
  const { agent, lessonSkipQueue, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar', messageId: 10 }));
  const studentKey = 'telegram:-100123:44';
  const state = agent.progress[studentKey];
  delete state.currentLessonId;
  delete state.currentLessonIndex;
  state.status = 'awaiting_content';
  state.activeTelegramTrack = null;
  agent.saveProgress();

  const request = lessonSkipQueue.enqueue({
    requestType: 'send_lesson',
    platform: 'Telegram',
    studentKey,
    chatId: '-100123',
    userId: '44',
    gradeKey: 'grade_3_secondary',
    currentLessonId: '',
    nextLessonId: 'lesson_1',
    lessonIndex: 0,
    nextLessonTitle: 'Lesson 1',
    track: 'grammar',
    collectionId: null
  });
  await agent.processPendingLessonSkips();

  const privateMessages = getSentMessagesTo(sent, '44');
  assert.deepEqual(privateMessages.slice(-2).map(message =>
    message.type === 'video' ? 'video' : message.text), [
    'video',
    'Answer question 1.'
  ]);
  assert.equal(agent.progress[studentKey].currentLessonId, 'lesson_1');
  assert.equal(lessonSkipQueue.read().find(item =>
    item.id === request.request.id).status, 'sent');
});

test('admin can send Literature and SPINE lessons from their Telegram tracks', async t => {
  const { agent, directory, lessonManager, lessonSkipQueue, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar', messageId: 10 }));
  const studentKey = 'telegram:-100123:44';
  const literatureLesson = {
    id: 'literature_1',
    title: 'Treasure Island',
    videoFile: 'literature.mp4',
    taskMessage: 'Answer about Treasure Island.',
    answerKey: ['Treasure Island answer']
  };
  const spineLesson = {
    id: 'spine_1',
    title: 'SPINE lesson',
    videoFile: 'spine.mp4',
    taskMessage: 'Answer the SPINE question.',
    answerKey: ['SPINE answer']
  };
  fs.writeFileSync(path.join(directory, literatureLesson.videoFile), Buffer.from('literature'));
  fs.writeFileSync(path.join(directory, spineLesson.videoFile), Buffer.from('spine'));
  lessonManager.lessonsConfig.grade_3_secondary.collections = {
    treasure_island: { lessons: [literatureLesson] }
  };
  lessonManager.lessonsConfig.grade_3_secondary.standaloneLessons = [spineLesson];

  for (const { track, collectionId, lesson, answer } of [
    { track: 'literature', collectionId: 'treasure_island', lesson: literatureLesson, answer: 'Answer about Treasure Island.' },
    { track: 'spine', collectionId: 'standalone', lesson: spineLesson, answer: 'Answer the SPINE question.' }
  ]) {
    const request = lessonSkipQueue.enqueue({
      requestType: 'send_lesson',
      platform: 'Telegram',
      studentKey,
      chatId: '-100123',
      userId: '44',
      gradeKey: 'grade_3_secondary',
      currentLessonId: 'lesson_1',
      nextLessonId: lesson.id,
      track,
      collectionId
    }).request;

    await agent.processPendingLessonSkips();

    const privateMessages = getSentMessagesTo(sent, '44');
    assert.deepEqual(privateMessages.slice(-2).map(message =>
      message.type === 'video' ? 'video' : message.text), ['video', answer]);
    assert.equal(agent.progress[studentKey].activeTelegramTrack, track);
    assert.equal(lessonSkipQueue.read().find(item => item.id === request.id).status, 'sent');
  }
});

test('admin lesson skip rejects a stale Telegram lesson request without sending it', async t => {
  const { agent, lessonSkipQueue, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  const studentKey = 'telegram:-100123:44';
  const request = lessonSkipQueue.enqueue({
    platform: 'Telegram',
    studentKey,
    chatId: '-100123',
    userId: '44',
    gradeKey: 'grade_3_secondary',
    currentLessonId: 'lesson_0',
    nextLessonId: 'lesson_1'
  }).request;

  await agent.processPendingLessonSkips();

  assert.equal(lessonSkipQueue.read().find(item => item.id === request.id).status, 'failed');
  assert.equal(sent.filter(message => message.type === 'video').length, 1);
  assert.equal(agent.progress[studentKey].currentLessonId, 'lesson_1');
});

test('Telegram task answers are not graded against the next lesson during an admin skip', async t => {
  const { agent, bot, lessonSkipQueue, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  const studentKey = 'telegram:-100123:44';
  lessonSkipQueue.enqueue({
    platform: 'Telegram',
    studentKey,
    chatId: '-100123',
    userId: '44',
    gradeKey: 'grade_3_secondary',
    currentLessonId: 'lesson_1',
    nextLessonId: 'lesson_2'
  });

  let releaseVideo;
  let markSecondVideoStarted;
  const secondVideoStarted = new Promise(resolve => {
    markSecondVideoStarted = resolve;
  });
  const waitForVideo = new Promise(resolve => {
    releaseVideo = resolve;
  });
  const sendVideo = bot.sendVideo.bind(bot);
  let videoCount = 0;
  bot.sendVideo = async (...args) => {
    videoCount += 1;
    if (videoCount === 1) {
      markSecondVideoStarted();
      await waitForVideo;
    }
    return sendVideo(...args);
  };

  const skipProcessing = agent.processPendingLessonSkips();
  await secondVideoStarted;
  const submissionProcessing = agent.handleUpdate(privateUpdate({
    text: 'correct answer',
    messageId: 22
  }));
  releaseVideo();
  await Promise.all([skipProcessing, submissionProcessing]);

  assert.equal(agent.progress[studentKey].currentLessonId, 'lesson_2');
  assert.equal(agent.progress[studentKey].lessonsCompleted, 0);
  assert.ok(sent.at(-1).text.includes('الحصة اتغيرت'));
});

test('incorrect Telegram task answers require a reattempt without advancing', async t => {
  const { agent, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  await agent.handleUpdate(privateUpdate({ text: 'wrong answer', messageId: 25 }));

  assert.equal(agent.progress['telegram:-100123:44'].currentLessonId, 'lesson_1');
  assert.equal(agent.progress['telegram:-100123:44'].status, 'awaiting_reattempt');
  assert.match(sent.at(-1).text, /الإجابة المحتاجة تصحيح: السؤال 1: «wrong answer»/);
  assert.doesNotMatch(sent.at(-1).text, /الإجابة الصحيحة|answer 1/);
  assert.match(sent.at(-1).text, /بعد الفاعل المفرد بنضيف s للفعل في المضارع البسيط/);
  assert.match(sent.at(-1).text, /الأسئلة المحتاجة تصحيح أو إجابة: 1/);
  assert.match(sent.at(-1).text, /ما في داعي لإعادة الإجابات الصحيحة|ما محتاج تعيد الإجابات الصحيحة/);
  assert.match(sent.at(-1).text, /1\. إجابتك/);
  assert.equal(sent.filter(message => message.type === 'video').length, 1);
});

test('Telegram explains the single pending question when an answer is unclear', async t => {
  const { agent, sent } = createFixture(t, {
    evaluateTask: async () => ({
      isTaskSubmission: true,
      allCorrect: false,
      answeredQuestionNumbers: [],
      correctQuestionNumbers: [],
      uncertainQuestionNumbers: [],
      incorrectAnswers: []
    })
  });
  const lesson = agent.lessonManager.lessonsConfig.grade_3_secondary.lessons[0];
  lesson.answerKey = Array.from({ length: 15 }, (_, index) => `answer ${index + 1}`);
  lesson.taskMessage = Array.from(
    { length: 15 },
    (_, index) => `${index + 1}. Question ${index + 1}: choose the correct expression.`
  ).join('\n');

  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  const student = agent.progress['telegram:-100123:44'];
  student.correctQuestionNumbers = Array.from({ length: 15 }, (_, index) => index + 1)
    .filter(number => number !== 4);
  await agent.handleUpdate(privateUpdate({
    text: '1. do not allocate\n2. do not disclose\n3. do not assume'
  }));

  assert.match(sent.at(-1).text, /تقدمك 14 من 15 أسئلة/);
  assert.match(sent.at(-1).text, /السؤال 4: «Question 4: choose the correct expression\.»/);
  assert.match(sent.at(-1).text, /يمكن إرسال الإجابة بس، أو اكتبها بالشكل: 4\. إجابتك/);
  assert.match(sent.at(-1).text, /ما محتاج تعيد الإجابات الصحيحة|ما في داعي لإعادة الإجابات الصحيحة/);
});

test('Telegram accepts the pending numbered answer from a resent full answer list', async t => {
  const { agent, sent } = createFixture(t);
  const lesson = agent.lessonManager.lessonsConfig.grade_3_secondary.lessons[0];
  lesson.answerKey = Array.from({ length: 15 }, (_, index) => `answer ${index + 1}`);
  lesson.taskMessage = Array.from(
    { length: 15 },
    (_, index) => `${index + 1}. Question ${index + 1}`
  ).join('\n');
  agent.evaluateTask = evaluateStudentTask;

  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  const student = agent.progress['telegram:-100123:44'];
  student.correctQuestionNumbers = Array.from({ length: 15 }, (_, index) => index + 1)
    .filter(number => number !== 4);

  await agent.handleUpdate(privateUpdate({
    text: Array.from({ length: 15 }, (_, index) =>
      `${index + 1}. answer ${index + 1}`).join('\n')
  }));

  assert.ok(sent.some(message =>
    message.chatId === '44' && message.type === 'text' &&
    message.text.includes('كل الإجابات صحيحة')));
});

test('Telegram retains correct answers and accepts only the corrected question', async t => {
  const { agent, sent } = createFixture(t);
  const lesson = agent.lessonManager.lessonsConfig.grade_3_secondary.lessons[0];
  lesson.answerKey = ['answer one', 'answer two', 'answer three'];
  lesson.taskMessage = '1. Question one\n2. Question two\n3. Question three';
  agent.evaluateTask = async (_lesson, submission, _studentName, { pendingQuestionNumbers }) => {
    const answers = new Map();
    const lines = submission.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const numberedAnswers = lines
      .map(line => /^\s*(\d+)\s*[.)-]\s*(.+)$/.exec(line))
      .filter(Boolean);
    if (numberedAnswers.length) {
      for (const [, number, answer] of numberedAnswers) {
        answers.set(Number(number), answer.trim().toLowerCase());
      }
    } else if (lines.length === 1) {
      const answer = lines[0].toLowerCase();
      const matches = pendingQuestionNumbers.filter(number =>
        answer === `answer ${['one', 'two', 'three'][number - 1]}`);
      if (matches.length === 1) answers.set(matches[0], answer);
      else if (pendingQuestionNumbers.length === 1) answers.set(pendingQuestionNumbers[0], answer);
    } else {
      lines.slice(0, pendingQuestionNumbers.length).forEach((answer, index) => {
        answers.set(pendingQuestionNumbers[index], answer.toLowerCase());
      });
    }
    const answeredQuestionNumbers = [...answers.keys()]
      .filter(number => pendingQuestionNumbers.includes(number));
    const correctQuestionNumbers = answeredQuestionNumbers.filter(number =>
      answers.get(number) === `answer ${['one', 'two', 'three'][number - 1]}`);
    return {
      isTaskSubmission: true,
      allCorrect: pendingQuestionNumbers.every(number =>
        correctQuestionNumbers.includes(number)),
      answeredQuestionNumbers,
      correctQuestionNumbers,
      incorrectAnswers: answeredQuestionNumbers
        .filter(number => !correctQuestionNumbers.includes(number))
        .map(questionNumber => ({
          questionNumber,
          studentAnswer: answers.get(questionNumber)
        }))
    };
  };

  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  await agent.handleUpdate(privateUpdate({
    text: 'answer one\nwrong answer\nwrong answer'
  }));

  assert.deepEqual(agent.progress['telegram:-100123:44'].correctQuestionNumbers, [1]);
  assert.equal(agent.progress['telegram:-100123:44'].currentLessonId, 'lesson_1');
  assert.equal(agent.progress['telegram:-100123:44'].status, 'awaiting_reattempt');
  assert.match(sent.at(-1).text, /تقدمك 1 من 3 أسئلة/);
  assert.match(sent.at(-1).text, /السؤال 2: «wrong answer»، السؤال 3: «wrong answer»/);
  assert.match(sent.at(-1).text, /الأسئلة المحتاجة تصحيح أو إجابة: 2، 3/);

  await agent.handleUpdate(privateUpdate({ text: 'answer two' }));

  assert.deepEqual(agent.progress['telegram:-100123:44'].correctQuestionNumbers, [1, 2]);
  assert.equal(agent.progress['telegram:-100123:44'].currentLessonId, 'lesson_1');
  assert.match(sent.at(-1).text, /تقدمك 2 من 3 أسئلة/);
  assert.doesNotMatch(sent.at(-1).text, /إجاباتك الخاطئة في الأسئلة/);
  assert.match(sent.at(-1).text, /الأسئلة المحتاجة تصحيح أو إجابة: 3/);

  await agent.handleUpdate(privateUpdate({ text: 'answer three' }));

  assert.equal(agent.progress['telegram:-100123:44'].currentLessonId, 'lesson_2');
  assert.deepEqual(agent.progress['telegram:-100123:44'].correctQuestionNumbers, []);
  assert.deepEqual(
    sent.filter(message => message.chatId === '44').slice(-3)
      .map(message => message.type === 'video' ? 'video' : message.text),
    [
      'ممتاز! كل الإجابات صحيحة،\n\nيلا دا مستوى ناس الـ93 وفوق والله!\n\nخلينا نستمر كدا وحننبهر بالنتيجة.\n\nبجيك هسي الفيديو البعدو.',
      'video',
      'Answer question 2.'
    ]
  );
  assert.ok(sent.filter(message => message.chatId === '44').slice(-3)
    .every(message => message.chatId === '44'));
});

test('Telegram keeps uncertain answers pending without counting them as wrong', async t => {
  const { agent, sent } = createFixture(t);
  const lesson = agent.lessonManager.lessonsConfig.grade_3_secondary.lessons[0];
  lesson.answerKey = ['first answer', 'second answer'];
  lesson.taskMessage = '1. First question\n2. Second question';
  agent.evaluateTask = async (_lesson, _submission, _studentName, { pendingQuestionNumbers }) => ({
    isTaskSubmission: true,
    allCorrect: false,
    answeredQuestionNumbers: pendingQuestionNumbers,
    correctQuestionNumbers: pendingQuestionNumbers.includes(1) ? [1] : [],
    uncertainQuestionNumbers: pendingQuestionNumbers.includes(2) ? [2] : [],
    incorrectAnswers: []
  });

  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  await agent.handleUpdate(privateUpdate({ text: 'first answer; second answer maybe' }));

  const student = agent.progress['telegram:-100123:44'];
  assert.deepEqual(student.correctQuestionNumbers, [1]);
  assert.deepEqual(student.retryQuestionNumbers, []);
  assert.equal(student.status, 'awaiting_reattempt');
  assert.match(sent.at(-1).text, /ما اعتبرتها غلط/);
  assert.match(sent.at(-1).text, /السؤال 2/);
  assert.match(sent.at(-1).text, /الأسئلة المحتاجة تصحيح أو إجابة: 2/);

  agent.evaluateTask = async (_lesson, _submission, _studentName, { pendingQuestionNumbers }) => ({
    isTaskSubmission: true,
    allCorrect: true,
    answeredQuestionNumbers: pendingQuestionNumbers,
    correctQuestionNumbers: pendingQuestionNumbers,
    uncertainQuestionNumbers: [],
    incorrectAnswers: []
  });
  await agent.handleUpdate(privateUpdate({ text: 'second answer' }));

  assert.equal(agent.progress['telegram:-100123:44'].currentLessonId, 'lesson_2');
  assert.equal(agent.progress['telegram:-100123:44'].lessonsCompleted, 1);
});

test('Telegram flags a failed correction without revealing the answer', async t => {
  const { agent, sent } = createFixture(t);
  const lesson = agent.lessonManager.lessonsConfig.grade_3_secondary.lessons[0];
  lesson.answerKey = ['goes — بعد he بنضيف s للفعل في المضارع البسيط.'];
  lesson.taskMessage = 'Complete: He ____ to school. (go)';
  agent.evaluateTask = async (_lesson, submission, _studentName, { pendingQuestionNumbers }) => {
    const correct = submission.toLowerCase() === 'goes';
    const questionNumber = pendingQuestionNumbers[0];
    return {
      isTaskSubmission: true,
      allCorrect: correct,
      answeredQuestionNumbers: [questionNumber],
      correctQuestionNumbers: correct ? [questionNumber] : [],
      incorrectAnswers: correct ? [] : [{
        questionNumber,
        studentAnswer: submission,
        explanation: 'بعد he بنضيف s للفعل في المضارع البسيط.'
      }]
    };
  };

  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  await agent.handleUpdate(privateUpdate({ text: 'go' }));

  assert.equal(agent.progress['telegram:-100123:44'].currentLessonId, 'lesson_1');
  assert.deepEqual(agent.progress['telegram:-100123:44'].retryQuestionNumbers, [1]);
  assert.match(sent.at(-1).text, /السؤال 1: «go»/);
  assert.match(sent.at(-1).text, /ما في داعي لإعادة الإجابات الصحيحة|ما محتاج تعيد الإجابات الصحيحة/);
  assert.equal(sent.filter(message => message.type === 'video').length, 1);

  await agent.handleUpdate(privateUpdate({ text: 'go' }));

  assert.equal(agent.progress['telegram:-100123:44'].currentLessonId, 'lesson_2');
  assert.equal(agent.progress['telegram:-100123:44'].status, 'awaiting_task');
  assert.equal(agent.progress['telegram:-100123:44'].lessonsCompleted, 1);
  assert.deepEqual(agent.progress['telegram:-100123:44'].resolvedQuestionNumbers, []);
  assert.deepEqual(agent.progress['telegram:-100123:44'].retryQuestionNumbers, []);
  const privateMessages = getSentMessagesTo(sent, '44');
  assert.doesNotMatch(privateMessages.at(-3).text, /الإجابة الصحيحة|goes/);
  assert.match(privateMessages.at(-3).text, /لسه محتاج تصحيح بعد المحاولة التانية/);
  assert.equal(privateMessages.at(-2).type, 'video');
  assert.equal(privateMessages.at(-1).text, 'Answer question 2.');
});

test('Telegram advances after a second wrong answer even when other questions are unanswered', async t => {
  const { agent, sent } = createFixture(t);
  const lesson = agent.lessonManager.lessonsConfig.grade_3_secondary.lessons[0];
  lesson.answerKey = [
    'studies — With he, change consonant + y to -ies.',
    'enjoys — With she, add -s after vowel + y.',
    'finishes — Add -es after sh.'
  ];
  lesson.taskMessage = 'Complete all three sentences.';
  agent.evaluateTask = async (_lesson, submission, _studentName, { pendingQuestionNumbers }) => {
    const questionNumber = pendingQuestionNumbers[0];
    return {
      isTaskSubmission: true,
      allCorrect: false,
      answeredQuestionNumbers: [questionNumber],
      correctQuestionNumbers: [],
      incorrectAnswers: [{
        questionNumber,
        studentAnswer: submission,
        explanation: 'راجعي قاعدة إضافة s للفعل مع الفاعل المفرد.'
      }]
    };
  };

  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  await agent.handleUpdate(privateUpdate({ text: 'study' }));
  assert.equal(agent.progress['telegram:-100123:44'].currentLessonId, 'lesson_1');
  assert.match(sent.at(-1).text, /الأسئلة المحتاجة تصحيح أو إجابة: 1، 2، 3/);

  await agent.handleUpdate(privateUpdate({ text: 'study' }));

  assert.equal(agent.progress['telegram:-100123:44'].currentLessonId, 'lesson_2');
  assert.equal(agent.progress['telegram:-100123:44'].lessonsCompleted, 1);
  assert.equal(agent.progress['telegram:-100123:44'].status, 'awaiting_task');
  const privateMessages = getSentMessagesTo(sent, '44');
  assert.doesNotMatch(privateMessages.at(-3).text, /الإجابة الصحيحة|studies/);
  assert.match(privateMessages.at(-3).text, /لسه محتاج تصحيح بعد المحاولة التانية/);
  assert.match(privateMessages.at(-3).text, /بعد المحاولة التانية/);
  assert.doesNotMatch(privateMessages.at(-3).text, /الأسئلة المحتاجة تصحيح أو إجابة/);
  assert.equal(privateMessages.at(-2).type, 'video');
  assert.equal(privateMessages.at(-1).text, 'Answer question 2.');
});

test('students marked complete can receive lessons added to the curriculum later', async t => {
  const { agent, directory, lessonManager, sent } = createFixture(t);
  const lesson3 = {
    id: 'lesson_3',
    title: 'Lesson 3',
    videoFile: 'lesson_3.mp4',
    caption: 'Watch lesson 3',
    taskMessage: 'Answer question 3.',
    answerKey: ['answer 3']
  };
  fs.writeFileSync(path.join(directory, lesson3.videoFile), Buffer.from('lesson_3'));
  lessonManager.lessonsConfig.grade_3_secondary.lessons.push(lesson3);
  agent.progress['telegram:-100123:44'] = {
    grade: 'grade_3_secondary',
    currentLessonIndex: 1,
    currentLessonId: 'lesson_2',
    status: 'completed',
    deliveredAt: new Date().toISOString(),
    telegramPrivateChatId: '44'
  };
  agent.saveProgress();

  await agent.handleUpdate(groupUpdate({ text: '/grammar', messageId: 30 }));

  assert.equal(agent.progress['telegram:-100123:44'].currentLessonId, 'lesson_3');
  assert.equal(agent.progress['telegram:-100123:44'].status, 'awaiting_task');
  assert.deepEqual(sent.map(message => message.chatId), ['44', '44', '-100123', '-100123']);
  assert.deepEqual(
    sent.map(message => message.type === 'video' ? 'video' : message.text),
    [
      'video',
      'Answer question 3.',
      '📚 اتبعت حصة «Lesson 3» في الخاص لـ Student 44. يرجى فتح الخاص مع البوت وابدأ الحل، وبالتوفيق!',
      'تمام، رديت عليك في الخاص. يرجى مراجعة المحادثة هناك، كل التوفيق يا رب.'
    ]
  );
});

test('Telegram /lesson resumes from saved lesson index when the lesson ID is missing', async t => {
  const { agent, directory, lessonManager, sent } = createFixture(t);
  const lesson3 = {
    id: 'lesson_3',
    title: 'Lesson 3',
    videoFile: 'lesson_3.mp4',
    caption: 'Watch lesson 3',
    taskMessage: 'Answer question 3.',
    answerKey: ['answer 3']
  };
  fs.writeFileSync(path.join(directory, lesson3.videoFile), Buffer.from('lesson_3'));
  lessonManager.lessonsConfig.grade_3_secondary.lessons.push(lesson3);
  agent.progress['telegram:-100123:44'] = {
    grade: 'grade_3_secondary',
    currentLessonIndex: 1,
    status: 'completed',
    telegramPrivateChatId: '44'
  };

  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));

  assert.equal(agent.progress['telegram:-100123:44'].currentLessonId, 'lesson_3');
  assert.deepEqual(
    sent.map(message => message.type === 'video' ? message.video.toString() : message.text),
    [
      'lesson_3',
      'Answer question 3.',
      '📚 اتبعت حصة «Lesson 3» في الخاص لـ Student 44. يرجى فتح الخاص مع البوت وابدأ الحل، وبالتوفيق!',
      'تمام، رديت عليك في الخاص. يرجى مراجعة المحادثة هناك، كل التوفيق يا رب.'
    ]
  );
});

test('completed students are told they are done when no lessons remain configured', async t => {
  const { agent, sent } = createFixture(t);
  agent.progress['telegram:-100123:44'] = {
    grade: 'grade_3_secondary',
    currentLessonIndex: 1,
    currentLessonId: 'lesson_2',
    status: 'completed',
    telegramPrivateChatId: '44'
  };

  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));

  assert.equal(sent.length, 2);
  assert.equal(sent[0].chatId, '44');
  assert.equal(sent[0].text, 'كملت كل الدروس المتوفرة حالياً يا بطل.');
  assert.equal(sent[1].chatId, '-100123');
  assert.match(sent[1].text, /رديت عليك في الخاص.*كل التوفيق يا رب/);
});

test('Telegram grading failures do not mark answers wrong', async t => {
  const { agent, sent } = createFixture(t);
  agent.evaluateTask = async () => {
    throw new Error('grader unavailable');
  };
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  await agent.handleUpdate(privateUpdate({ text: 'submitted answer', messageId: 26 }));

  assert.equal(agent.progress['telegram:-100123:44'].status, 'awaiting_task');
  assert.match(sent.at(-1).text, /ما اتسجلت كغلط/);
});

test('Telegram reports when an oversized lesson video cannot be sent privately', async t => {
  const { agent, sent } = createFixture(t);
  agent.maxVideoBytes = 2;
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /مشكلة فنية في إرسال الدرس/);
  assert.equal(sent[0].chatId, '44');
  const progress = agent.progress['telegram:-100123:44'];
  assert.equal(progress.status, 'awaiting_content');
  assert.ok(progress.joinedAt);
  assert.equal(progress.currentLessonId, undefined);
});

test('Telegram agent ignores unrelated messages, bots, and other groups', async t => {
  const { agent, sent } = createFixture(t, { privateChatStarted: false });
  await agent.handleUpdate(groupUpdate({ text: 'hello' }));
  await agent.handleUpdate(groupUpdate({ text: '/grammar', chatId: -100456 }));
  await agent.handleUpdate(groupUpdate({ text: '/grammar', isBot: true }));
  await agent.handleUpdate(groupUpdate({ text: '/grammar', chatType: 'private' }));
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /حسابك ما اتربط بقروب الدروس/);
});

test('Telegram agent ignores Mazin Salih in groups and private chats', async t => {
  const { agent, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({
    userId: 6413779313,
    text: '/grammar'
  }));
  await agent.handleUpdate(privateUpdate({
    userId: 6413779313,
    text: '/start'
  }));

  assert.equal(sent.length, 0);
  assert.equal(agent.progress['telegram:-100123:6413779313'], undefined);
});

test('Telegram payment claims remain pending until an administrator reviews them', async t => {
  const { agent, paymentLedger, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  const firstLessonStartedAt = agent.progress['telegram:-100123:44'].firstLessonStartedAt;
  assert.ok(firstLessonStartedAt);
  const groupMessagesBeforeClaim = sent.filter(message => message.chatId === '-100123').length;
  await agent.handleUpdate(groupUpdate({ text: '/paid' }));

  const payment = paymentLedger.getCurrent(
    'telegram:-100123:44',
    firstLessonStartedAt
  );
  assert.equal(payment.status, 'pending_review');
  assert.equal(payment.periodStart, firstLessonStartedAt);
  assert.equal(sent.filter(message => message.chatId === '-100123').length, groupMessagesBeforeClaim);
  assert.equal(sent.at(-1).chatId, '44');
  assert.match(sent.at(-1).text, /وصل إشعار الدفع للمراجعة، حنراجعه وبأكد ليك\. موفق يا رب!/);
});

test('Telegram does not accept a payment claim before the first lesson starts', async t => {
  const { agent, paymentLedger } = createFixture(t);

  await agent.handleUpdate(groupUpdate({ text: '/paid' }));

  assert.deepEqual(paymentLedger.list(), {});
  assert.equal(
    agent.progress['telegram:-100123:44'].firstLessonStartedAt,
    undefined
  );
});

test('Telegram payment status is sent privately and group replies do not disclose it', async t => {
  const { agent, paymentLedger, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  const state = agent.progress['telegram:-100123:44'];
  paymentLedger.setStatus('telegram:-100123:44', {
    enrolledAt: state.firstLessonStartedAt,
    status: 'paid'
  });

  await agent.handleUpdate({
    message: {
      message_id: 12,
      chat: { id: 44, type: 'private' },
      from: { id: 44, first_name: 'Student 44' },
      text: '/start'
    }
  });
  assert.match(sent.at(-1).text, /\/grammar/);
  assert.match(sent.at(-1).text, /\/spine/);
  assert.match(sent.at(-1).text, /\/literature/);
  assert.doesNotMatch(sent.at(-1).text, /دفع|اشتراك|بنكك/);
  assert.equal(sent.at(-1).chatId, '44');

  await agent.handleUpdate({
    message: {
      message_id: 13,
      chat: { id: 44, type: 'private' },
      from: { id: 44, first_name: 'Student 44' },
      text: '/payment'
    }
  });
  assert.match(sent.at(-1).text, /تم تأكيد دفعك/);

  const groupMessagesBeforeStatus = sent.filter(message => message.chatId === '-100123').length;
  await agent.handleUpdate(groupUpdate({ text: '/payment' }));
  assert.equal(sent.at(-1).chatId, '44');
  assert.match(sent.at(-1).text, /تم تأكيد دفعك/);
  assert.equal(sent.filter(message => message.chatId === '-100123').length, groupMessagesBeforeStatus);

  await agent.handleUpdate({
    message: {
      message_id: 14,
      chat: { id: 44, type: 'private' },
      from: { id: 44, first_name: 'Student 44' },
      text: '/paid'
    }
  });
  assert.match(sent.at(-1).text, /متأكد من قبل/);
});

test('Telegram replies to group payment questions with private-chat startup instructions when needed', async t => {
  const { agent, sent } = createFixture(t, { privateChatStarted: false });

  await agent.handleUpdate(groupUpdate({ text: 'الرسوم كم؟' }));

  assert.equal(sent.length, 1);
  assert.equal(sent[0].chatId, '-100123');
  assert.match(sent[0].text, /أمشي للخاص مع @eSchoolsdBot ودوس على زر Start/);
  assert.doesNotMatch(sent[0].text, /17 ألف جنيه سوداني|رقم الحساب/);
});

test('Telegram replies to Sudanese Arabic questions about subscription fees and payment methods', async t => {
  const { agent, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  sent.length = 0;

  for (const text of ['الاشتراك كم؟', 'الرسوم كم', 'بنكك شنو؟', 'أحول ليكم كيف؟']) {
    await agent.handleUpdate(privateUpdate({ text }));
  }

  assert.equal(sent.length, 4);
  for (const reply of sent) {
    assert.match(reply.text, /17 ألف جنيه سوداني/);
    assert.match(reply.text, /رقم الحساب: 2865022/);
    assert.match(reply.text, /\/paid/);
  }
  assert.equal(agent.progress['telegram:-100123:44'].status, 'awaiting_task');
});

test('Telegram shares payment instructions with prospective students who are not registered yet', async t => {
  const { agent, sent } = createFixture(t);

  await agent.handleUpdate(privateUpdate({ userId: 77, text: 'رسوم الدروس كم؟' }));

  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /17 ألف جنيه سوداني/);
  assert.match(sent[0].text, /رقم الحساب: 2865022/);
  assert.doesNotMatch(sent[0].text, /حسابك ما اتربط بقروب الدروس/);
});

test('Telegram receipt scans are recorded as pending review', async t => {
  const { agent, paymentLedger, paymentReceiptImageDirectory, sent } = createFixture(t, {
    scanReceipt: async () => ({
      isPayment: true,
      details: {
        amount: 17000,
        currency: 'SDG',
        bank: 'Bankak',
        transactionId: 'TX-1'
      }
    })
  });
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  await agent.handleUpdate({
    message: {
      message_id: 15,
      chat: { id: 44, type: 'private' },
      from: { id: 44, first_name: 'Student 44' },
      photo: [{ file_id: 'receipt-1', file_size: 128 }]
    }
  });

  const payment = paymentLedger.getCurrent(
    'telegram:-100123:44',
    agent.progress['telegram:-100123:44'].firstLessonStartedAt
  );
  assert.equal(payment.status, 'pending_review');
  assert.equal(payment.amount, 17000);
  assert.equal(payment.details.transactionId, 'TX-1');
  assert.ok(payment.details.receiptId);
  assert.equal(
    fs.readFileSync(path.join(paymentReceiptImageDirectory, `${payment.details.receiptId}.jpg`)).toString(),
    'receipt-image'
  );
  assert.equal(sent.at(-1).text, 'وصل إشعار الدفع للمراجعة، حنراجعه وبأكد ليك. موفق يا رب!');
});

test('Telegram automatic unanswered lesson reminders are paused', async t => {
  const { agent, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  await agent.handleUpdate({
    message: {
      message_id: 50,
      chat: { id: 44, type: 'private' },
      from: { id: 44, first_name: 'Student 44' },
      text: '/start'
    }
  });
  const student = agent.progress['telegram:-100123:44'];
  student.deliveredAt = new Date(Date.now() - 9 * 60 * 60 * 1000).toISOString();
  agent.saveProgress();

  await agent.processDueLessonAnswerReminders();
  await agent.processDueLessonAnswerReminders();

  const reminders = sent.filter(message => /قلت أذكرك تشتغل التمرين/.test(message.text));
  assert.equal(reminders.length, 0);
  assert.equal(student.answerReminderSentForDeliveryAt, undefined);
});

test('Telegram paused reminders do not record automatic delivery or suppression', async t => {
  const { agent, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  const student = agent.progress['telegram:-100123:44'];
  const now = Date.now();
  student.deliveredAt = new Date(now - 9 * 60 * 60 * 1000).toISOString();
  student.motivationMessageSentFor = getStudentLocalDate(now);
  agent.saveProgress();

  await agent.processDueLessonAnswerReminders(now);
  assert.equal(sent.filter(message => /قلت أذكرك تشتغل التمرين/.test(message.text)).length, 0);
  assert.equal(student.answerReminderSuppressedForDeliveryAt, undefined);

  await agent.processDueLessonAnswerReminders(now + 24 * 60 * 60 * 1000);
  assert.equal(sent.filter(message => message.text?.includes('قلت أذكرك تشتغل التمرين')).length, 0);
});

test('Telegram automatic reminders stay paused when a private chat starts', async t => {
  const { agent, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  const student = agent.progress['telegram:-100123:44'];
  student.deliveredAt = new Date(Date.now() - 9 * 60 * 60 * 1000).toISOString();
  delete student.telegramPrivateChatId;
  agent.saveProgress();

  await agent.processDueLessonAnswerReminders();

  assert.equal(sent.filter(message => /قلت أذكرك تشتغل التمرين/.test(message.text)).length, 0);
  assert.equal(student.answerReminderSentForDeliveryAt, undefined);
  assert.equal(student.privateReminderUnavailableForDeliveryAt, undefined);

  await agent.handleUpdate({
    message: {
      message_id: 51,
      chat: { id: 44, type: 'private' },
      from: { id: 44, first_name: 'Student 44' },
      text: '/start'
    }
  });
  const resumedStudent = agent.progress['telegram:-100123:44'];
  resumedStudent.deliveredAt = new Date(Date.now() - 9 * 60 * 60 * 1000).toISOString();
  agent.saveProgress();
  await agent.processDueLessonAnswerReminders();

  const reminder = sent.find(message => /قلت أذكرك تشتغل التمرين/.test(message.text));
  assert.equal(reminder, undefined);
  assert.equal(resumedStudent.answerReminderSentForDeliveryAt, undefined);
});

test('Telegram does not remind students who submitted or received a newer lesson', async t => {
  const { agent, sent } = createFixture(t);
  await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
  const student = agent.progress['telegram:-100123:44'];
  student.deliveredAt = new Date(Date.now() - 9 * 60 * 60 * 1000).toISOString();
  student.status = 'awaiting_reattempt';
  await agent.processDueLessonAnswerReminders();
  assert.equal(sent.length, 4);

  student.status = 'awaiting_task';
  student.currentLessonId = 'lesson_2';
  student.deliveredAt = new Date().toISOString();
  await agent.processDueLessonAnswerReminders();
  assert.equal(sent.length, 4);
});

test('Telegram logs matching group messages when a student has no active lesson', async t => {
  const { agent, sent } = createFixture(t, { privateChatStarted: false });
  const messages = [];
  agent.logger.info = message => messages.push(message);
  await agent.handleUpdate(groupUpdate({ text: 'hello', userId: 44 }));

  assert.equal(sent.length, 0);
  assert.ok(messages.some(message => /Received text in the configured group/.test(message)));
  assert.ok(messages.some(message => /Send \/lesson to start/.test(message)));
});

test('Telegram logs when messages arrive from a group ID that does not match configuration', async t => {
  const { agent, sent } = createFixture(t);
  const messages = [];
  agent.logger.info = message => messages.push(message);
  await agent.handleUpdate(groupUpdate({ text: '/grammar', chatId: -100456 }));
  await agent.handleUpdate(groupUpdate({ text: 'answer', chatId: -100456 }));

  assert.equal(sent.length, 0);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /does not match TELEGRAM_GROUP_ID/);
});

test('Telegram group discovery logs its ID without responding until configured', async t => {
  const directory = makeTemporaryDirectory();
  const logged = [];
  const bot = { sendMessage: async () => assert.fail('Discovery must not send a message'), sendVideo: async () => {} };
  const agent = new TelegramLessonAgent({
    bot,
    groupId: '',
    progressFile: path.join(directory, 'progress.json'),
    logger: { info: message => logged.push(message), error() {} }
  });

  try {
    await agent.handleUpdate(groupUpdate({ text: '/grammar' }));
    await agent.handleUpdate(groupUpdate({ text: 'answer', chatId: -100123 }));
    assert.equal(logged.length, 1);
    assert.match(logged[0], /-100123/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('Telegram Bot API sends JSON requests and multipart lesson videos', async () => {
  const requests = [];
  const api = new TelegramBotApi('123:secret', async (url, options) => {
    requests.push({ url, options });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  });

  await api.getUpdates(9);
  const mention = {
    type: 'text_mention',
    offset: 7,
    length: 10,
    user: { id: 44, is_bot: false, first_name: 'Student' }
  };
  await api.sendMessage('-100123', 'Welcome Student', 6, [mention]);
  await api.sendVideo('-100123', Buffer.from('video'), 'Lesson 1', 7);
  assert.equal(requests[0].options.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    offset: 9,
    timeout: 25,
    allowed_updates: ['message', 'chat_member']
  });
  assert.deepEqual(JSON.parse(requests[1].options.body), {
    chat_id: '-100123',
    text: 'Welcome Student',
    entities: [mention],
    reply_parameters: { message_id: 6 }
  });
  assert.match(requests[2].options.body.get('video').type, /video\/mp4/);
  assert.equal(requests[2].options.body.get('chat_id'), '-100123');
  assert.equal(requests[2].options.body.get('caption'), 'Lesson 1');
  assert.equal(
    requests[2].options.body.get('reply_parameters'),
    JSON.stringify({ message_id: 7 })
  );
  assert.match(requests[0].url, /\/getUpdates$/);
});

test('Telegram Bot API reports the network cause when a video upload gets no response', async () => {
  const networkError = new TypeError('fetch failed', {
    cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
  });
  const api = new TelegramBotApi('123:secret', async () => {
    throw networkError;
  });

  await assert.rejects(
    api.sendVideo('-100123', Buffer.from('video'), 'Lesson 1'),
    /Telegram sendVideo request failed before a response was received \(ECONNRESET\)/
  );
});

test('Telegram state writer retries transient rename permission errors', t => {
  const directory = makeTemporaryDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const offsetFile = path.join(directory, 'offset.json');
  const originalRenameSync = fs.renameSync;
  let renameAttempts = 0;
  fs.renameSync = (source, destination) => {
    if (destination === offsetFile && renameAttempts === 0) {
      renameAttempts += 1;
      throw Object.assign(new Error('File is temporarily locked.'), { code: 'EPERM' });
    }
    return originalRenameSync(source, destination);
  };
  t.after(() => {
    fs.renameSync = originalRenameSync;
  });

  saveTelegramUpdateOffset(42, offsetFile);

  assert.equal(renameAttempts, 1);
  assert.equal(loadTelegramUpdateOffset(offsetFile), 42);
});

test('Telegram polling persists the next offset after processing updates', async t => {
  const directory = makeTemporaryDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const offsetFile = path.join(directory, 'offset.json');
  const queueFile = path.join(directory, 'telegram_update_queue.json');
  const controlFile = path.join(directory, 'telegram_agent_control.json');
  const updateQueue = new TelegramUpdateQueue({ queueFile, controlFile });
  const controller = new AbortController();
  const received = [];
  const activeDetails = [];
  const pollingHealth = [];
  const logs = [];
  let taskRecoveryCalled = false;
  let pollCount = 0;
  await startTelegramPolling({
    api: {
      getUpdates: async () => {
        pollCount += 1;
        if (pollCount === 1) return [{ update_id: 21 }, { update_id: 22 }];
        for (let attempt = 0; attempt < 100 && received.length < 2; attempt += 1) {
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        controller.abort();
        return [];
      }
    },
    agent: {
      handleUpdate: async (update, reportProgress) => {
        received.push(update.update_id);
        reportProgress('Onboarding 1 new student');
        activeDetails.push(readTelegramUpdateQueue(queueFile, controlFile).active.detail);
      },
      processUncheckedTaskSubmissions: async () => {
        taskRecoveryCalled = true;
      }
    },
    offsetFile,
    updateQueue,
    signal: controller.signal,
    onPollingStatus: status => pollingHealth.push(status),
    logger: { info: message => logs.push(message), error() {} }
  });

  assert.deepEqual(received, [21, 22]);
  assert.deepEqual(activeDetails, ['Onboarding 1 new student', 'Onboarding 1 new student']);
  assert.equal(taskRecoveryCalled, false);
  assert.ok(pollingHealth.some(status => status.lastUpdateReceivedAt));
  assert.ok(pollingHealth.some(status => status.lastUpdateProcessedAt));
  assert.ok(logs.some(message => /Telegram returned 2 update/.test(message)));
  assert.ok(logs.some(message => /shutdown signal received: yes/.test(message)));
  assert.equal(loadTelegramUpdateOffset(offsetFile), 23);
  assert.throws(() => saveTelegramUpdateOffset(-1, offsetFile), /non-negative safe integer/);
});

test('Telegram polling handles up to five different students at once', async t => {
  const directory = makeTemporaryDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const updateQueue = new TelegramUpdateQueue({
    queueFile: path.join(directory, 'telegram_update_queue.json'),
    controlFile: path.join(directory, 'telegram_agent_control.json')
  });
  const controller = new AbortController();
  const started = [];
  const activeByUser = new Map();
  let activeCount = 0;
  let maximumActiveCount = 0;
  let completedCount = 0;
  let pollCount = 0;

  await startTelegramPolling({
    api: {
      getUpdates: async () => {
        pollCount += 1;
        if (pollCount === 1) {
          return [
            { update_id: 111, message: { chat: { id: -100123 }, from: { id: 44 } } },
            { update_id: 112, message: { chat: { id: -100123 }, from: { id: 44 } } },
            { update_id: 113, message: { chat: { id: -100123 }, from: { id: 45 } } },
            { update_id: 114, message: { chat: { id: -100123 }, from: { id: 46 } } },
            { update_id: 115, message: { chat: { id: -100123 }, from: { id: 47 } } },
            { update_id: 116, message: { chat: { id: -100123 }, from: { id: 48 } } }
          ];
        }
        for (let attempt = 0; attempt < 100 && completedCount < 6; attempt += 1) {
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        controller.abort();
        return [];
      }
    },
    agent: {
      handleUpdate: async update => {
        const userId = update.message.from.id;
        started.push(update.update_id);
        activeCount += 1;
        maximumActiveCount = Math.max(maximumActiveCount, activeCount);
        activeByUser.set(userId, (activeByUser.get(userId) || 0) + 1);
        assert.equal(activeByUser.get(userId), 1, 'a student must not have overlapping updates');
        await new Promise(resolve => setTimeout(resolve, 40));
        activeByUser.set(userId, activeByUser.get(userId) - 1);
        activeCount -= 1;
        completedCount += 1;
      }
    },
    offsetFile: path.join(directory, 'offset.json'),
    updateQueue,
    signal: controller.signal,
    logger: { info() {}, error() {} }
  });

  assert.equal(maximumActiveCount, 5);
  assert.equal(started.indexOf(112) > started.indexOf(111), true);
});

test('Telegram grades unchecked submissions only after an empty poll becomes idle', async t => {
  const directory = makeTemporaryDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const offsetFile = path.join(directory, 'offset.json');
  const updateQueue = new TelegramUpdateQueue({
    queueFile: path.join(directory, 'telegram_update_queue.json'),
    controlFile: path.join(directory, 'telegram_agent_control.json')
  });
  const controller = new AbortController();
  let recoveryCalls = 0;
  let recoveryLimit;
  const processingOrder = [];
  let firstPoll = true;
  let commandAttempts = 0;

  await startTelegramPolling({
    api: {
      getUpdates: async () => {
        await new Promise(resolve => setTimeout(resolve, 20));
        if (firstPoll) {
          firstPoll = false;
          return [{
            update_id: 50,
            message: {
              text: '/lesson',
              chat: { id: -100123, type: 'supergroup' },
              from: { id: 44 }
            }
          }];
        }
        return [];
      }
    },
    agent: {
      handleUpdate: async () => {
        commandAttempts += 1;
        processingOrder.push(`command attempt ${commandAttempts}`);
        if (commandAttempts === 1) throw new Error('Temporary Telegram send failure.');
        await new Promise(resolve => setTimeout(resolve, 40));
        processingOrder.push('command handled');
      },
      processUncheckedTaskSubmissions: async options => {
        recoveryCalls += 1;
        recoveryLimit = options.limit;
        processingOrder.push('task recovery');
        controller.abort();
      }
    },
    offsetFile,
    updateQueue,
    signal: controller.signal,
    logger: { info() {}, error() {} }
  });

  assert.equal(recoveryCalls, 1);
  assert.equal(recoveryLimit, 1);
  assert.deepEqual(processingOrder, [
    'command attempt 1',
    'command attempt 2',
    'command handled',
    'task recovery'
  ]);
});

test('Telegram update queue persists order, pause state, and safe dashboard details', t => {
  const directory = makeTemporaryDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const queueFile = path.join(directory, 'telegram_update_queue.json');
  const controlFile = path.join(directory, 'telegram_agent_control.json');
  const queue = new TelegramUpdateQueue({ queueFile, controlFile });
  queue.enqueue({
    update_id: 51,
    message: {
      text: 'student private answer should not appear',
      chat: { id: -100123, type: 'supergroup', title: 'Lessons' },
      from: { id: 44, first_name: 'Ali' }
    }
  });
  setTelegramUpdateQueuePaused(true, controlFile);

  const snapshot = readTelegramUpdateQueue(queueFile, controlFile);
  assert.equal(snapshot.paused, true);
  assert.equal(snapshot.waiting.length, 1);
  assert.equal(snapshot.waiting[0].name, 'Ali');
  assert.equal(snapshot.waiting[0].chat, 'Lessons');
  assert.equal(snapshot.waiting[0].messageType, 'Text');
  assert.equal(JSON.stringify(snapshot).includes('student private answer'), false);
  assert.equal(queue.takeNext(), null);

  setTelegramUpdateQueuePaused(false, controlFile);
  const entry = queue.takeNext();
  assert.equal(entry.update.update_id, 51);
  assert.equal(readTelegramUpdateQueue(queueFile, controlFile).active.detail, 'Processing Telegram update');
  queue.updateActiveDetails(entry, 'Sending Grammar lesson 1: Welcome');
  queue.enqueue({
    update_id: 52,
    message: {
      text: 'another answer',
      chat: { id: -100123, type: 'supergroup', title: 'Lessons' },
      from: { id: 45, first_name: 'Sara' }
    }
  });
  const liveSnapshot = readTelegramUpdateQueue(queueFile, controlFile);
  assert.equal(liveSnapshot.active.id, '51');
  assert.equal(liveSnapshot.active.detail, 'Sending Grammar lesson 1: Welcome');
  assert.equal(liveSnapshot.waiting[0].id, '52');
  assert.equal(Object.hasOwn(liveSnapshot.waiting[0], 'detail'), false);
  queue.finish(entry);
  assert.equal(readTelegramUpdateQueue(queueFile, controlFile).waiting.length, 1);
});

test('Telegram update queue runs different students concurrently but preserves each student order', t => {
  const directory = makeTemporaryDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const queueFile = path.join(directory, 'telegram_update_queue.json');
  const controlFile = path.join(directory, 'telegram_agent_control.json');
  const queue = new TelegramUpdateQueue({ queueFile, controlFile });
  const enqueue = (updateId, userId) => queue.enqueue({
    update_id: updateId,
    message: {
      text: `message ${updateId}`,
      chat: { id: -100123, type: 'supergroup' },
      from: { id: userId, first_name: `Student ${userId}` }
    }
  });
  enqueue(101, 44);
  enqueue(102, 44);
  enqueue(103, 45);
  enqueue(104, 46);
  enqueue(105, 47);
  enqueue(106, 48);

  const active = [];
  for (let index = 0; index < 5; index += 1) {
    active.push(queue.takeNext());
  }
  assert.deepEqual(active.map(entry => entry.update.update_id), [101, 103, 104, 105, 106]);
  assert.equal(queue.takeNext(), null, 'the second update for student 44 waits for the first');
  assert.deepEqual(readTelegramUpdateQueue(queueFile, controlFile).activeEntries
    .map(entry => entry.id), ['101', '103', '104', '105', '106']);

  queue.finish(active[0]);
  assert.equal(queue.takeNext().update.update_id, 102);
  for (const entry of active.slice(1)) queue.finish(entry);
  const secondStudentUpdate = queue.active.find(entry => entry.update.update_id === 102);
  queue.finish(secondStudentUpdate);
});

test('Telegram membership updates share a student queue identity with their messages', t => {
  const directory = makeTemporaryDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const queueFile = path.join(directory, 'telegram_update_queue.json');
  const controlFile = path.join(directory, 'telegram_agent_control.json');
  const queue = new TelegramUpdateQueue({ queueFile, controlFile });
  const user = { id: 44, first_name: 'Maha' };
  queue.enqueue({
    update_id: 70,
    chat_member: {
      chat: { id: -100123, type: 'supergroup', title: 'Lessons' },
      old_chat_member: { user, status: 'member' },
      new_chat_member: { user, status: 'left' }
    }
  });
  queue.enqueue({
    update_id: 71,
    message: {
      chat: { id: -100123, type: 'supergroup', title: 'Lessons' },
      from: user,
      text: 'student message'
    }
  });

  const snapshot = readTelegramUpdateQueue(queueFile, controlFile);
  assert.equal(snapshot.waiting[0].name, 'Maha');
  assert.equal(snapshot.waiting[0].chat, 'Lessons');
  assert.equal(snapshot.waiting[0].messageType, 'Group departure');
  const departure = queue.takeNext();
  assert.equal(departure.update.update_id, 70);
  assert.equal(queue.takeNext(), null);
  queue.finish(departure);
  assert.equal(queue.takeNext().update.update_id, 71);
});

test('Telegram update queue retries transient rename permission errors', t => {
  const directory = makeTemporaryDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const queueFile = path.join(directory, 'telegram_update_queue.json');
  const controlFile = path.join(directory, 'telegram_agent_control.json');
  const originalRenameSync = fs.renameSync;
  let renameAttempts = 0;
  fs.renameSync = (source, destination) => {
    if (destination === queueFile && renameAttempts === 0) {
      renameAttempts += 1;
      throw Object.assign(new Error('File is temporarily locked.'), { code: 'EPERM' });
    }
    return originalRenameSync(source, destination);
  };
  t.after(() => {
    fs.renameSync = originalRenameSync;
  });

  new TelegramUpdateQueue({ queueFile, controlFile });

  assert.equal(renameAttempts, 1);
  assert.equal(readTelegramUpdateQueue(queueFile, controlFile).waiting.length, 0);
});

test('Telegram update queue prioritizes joins and commands before ordinary messages', t => {
  const directory = makeTemporaryDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const queueFile = path.join(directory, 'telegram_update_queue.json');
  const controlFile = path.join(directory, 'telegram_agent_control.json');
  const queue = new TelegramUpdateQueue({ queueFile, controlFile });
  const groupChat = { id: -100123, type: 'supergroup', title: 'Lessons' };
  const enqueueMessage = (updateId, message) => queue.enqueue({
    update_id: updateId,
    message: { chat: groupChat, ...message }
  });

  enqueueMessage(61, { text: 'student answer', from: { id: 1 } });
  enqueueMessage(62, { text: '/lesson', from: { id: 2 } });
  enqueueMessage(63, { new_chat_members: [{ id: 3 }] });
  enqueueMessage(64, { new_chat_members: [{ id: 4 }] });
  enqueueMessage(65, { text: '/start', from: { id: 1 } });

  const snapshot = readTelegramUpdateQueue(queueFile, controlFile);
  assert.deepEqual(snapshot.waiting.map(entry => entry.messageType), [
    'Text', 'Text', 'Group join', 'Group join', 'Text'
  ]);
  const processedIds = [];
  for (let entry = queue.takeNext(); entry; entry = queue.takeNext()) {
    processedIds.push(entry.update.update_id);
    queue.finish(entry);
  }
  assert.deepEqual(processedIds, [63, 64, 62, 65, 61]);
});

test('Telegram update queue waits for active commands before starting task submissions', t => {
  const directory = makeTemporaryDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const queue = new TelegramUpdateQueue({
    queueFile: path.join(directory, 'telegram_update_queue.json'),
    controlFile: path.join(directory, 'telegram_agent_control.json')
  });
  queue.enqueue({
    update_id: 71,
    message: {
      text: '/lesson',
      chat: { id: -100123, type: 'supergroup' },
      from: { id: 1 }
    }
  });
  queue.enqueue({
    update_id: 72,
    message: {
      text: 'student answer',
      chat: { id: -100123, type: 'supergroup' },
      from: { id: 2 }
    }
  });

  const command = queue.takeNext();
  assert.equal(command.update.update_id, 71);
  assert.equal(queue.takeNext(), null);
  queue.finish(command);
  assert.equal(queue.takeNext().update.update_id, 72);
});

test('Telegram update queue retries failed lesson commands and stops after three attempts', t => {
  const directory = makeTemporaryDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const queue = new TelegramUpdateQueue({
    queueFile: path.join(directory, 'telegram_update_queue.json'),
    controlFile: path.join(directory, 'telegram_agent_control.json')
  });
  queue.enqueue({
    update_id: 81,
    message: {
      text: '/lesson',
      chat: { id: -100123, type: 'supergroup' },
      from: { id: 8 }
    }
  });

  for (let attempt = 1; attempt < 3; attempt += 1) {
    const entry = queue.takeNext();
    assert.equal(entry.update.update_id, 81);
    const result = queue.retryTrackCommand(entry);
    assert.deepEqual(result, { retried: true, attempts: attempt });
    assert.equal(queue.isIdle(), false);
    assert.equal(queue.takeNext(), null);
    queue.waiting[0].retryAt = Date.now() - 1;
    queue.persist();
  }

  const finalAttempt = queue.takeNext();
  assert.equal(finalAttempt.update.update_id, 81);
  assert.deepEqual(queue.retryTrackCommand(finalAttempt), {
    retried: false,
    attempts: 3
  });
  queue.finish(finalAttempt);
  assert.equal(queue.isIdle(), true);
});

test("Telegram update queue keeps only each student's latest track selection", t => {
  const directory = makeTemporaryDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const queue = new TelegramUpdateQueue({
    queueFile: path.join(directory, 'telegram_update_queue.json'),
    controlFile: path.join(directory, 'telegram_agent_control.json')
  });
  const enqueueCommand = (updateId, userId, text) => queue.enqueue({
    update_id: updateId,
    message: {
      text,
      chat: { id: -100123, type: 'supergroup' },
      from: { id: userId, first_name: `Student ${userId}` }
    }
  });

  enqueueCommand(71, 44, '/spine');
  queue.enqueue({
    update_id: 72,
    message: {
      text: 'Keep this ordinary message',
      chat: { id: -100123, type: 'supergroup' },
      from: { id: 44, first_name: 'Student 44' }
    }
  });
  enqueueCommand(73, 44, '/grammar');
  enqueueCommand(74, 44, '/literature');
  enqueueCommand(75, 45, '/spine');
  enqueueCommand(76, 45, '/grammar');

  assert.deepEqual(queue.waiting.map(entry => entry.update.update_id), [72, 74, 76]);
  assert.deepEqual(queue.waiting.map(entry => entry.update.message.text), [
    'Keep this ordinary message', '/literature', '/grammar'
  ]);
});

test('Telegram polling handles only the latest track command in a rapid burst', async t => {
  const directory = makeTemporaryDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const updateQueue = new TelegramUpdateQueue({
    queueFile: path.join(directory, 'telegram_update_queue.json'),
    controlFile: path.join(directory, 'telegram_agent_control.json')
  });
  const controller = new AbortController();
  const handledTexts = [];
  let pollCount = 0;

  await startTelegramPolling({
    api: {
      getUpdates: async () => {
        pollCount += 1;
        if (pollCount === 1) {
          return ['/spine', '/grammar', '/literature'].map((text, index) => ({
            update_id: 81 + index,
            message: {
              text,
              chat: { id: -100123, type: 'supergroup' },
              from: { id: 44, first_name: 'Student 44' }
            }
          }));
        }
        for (let attempt = 0; attempt < 100 && handledTexts.length === 0; attempt += 1) {
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        controller.abort();
        return [];
      }
    },
    agent: {
      handleUpdate: async update => handledTexts.push(update.message.text),
      processUncheckedTaskSubmissions: async () => {}
    },
    offsetFile: path.join(directory, 'offset.json'),
    updateQueue,
    signal: controller.signal,
    logger: { info() {}, error() {} }
  });

  assert.deepEqual(handledTexts, ['/literature']);
});

test('Telegram agent status persists connection, heartbeat, and last-connected time', t => {
  const directory = makeTemporaryDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const statusFile = path.join(directory, 'telegram_agent_status.json');

  const connected = writeTelegramAgentStatus('connected', {
    filePath: statusFile,
    botUsername: 'lesson_bot',
    lastConnectedAt: '2026-10-22T00:00:00.000Z',
    polling: {
      lastSuccessfulPollAt: '2026-10-22T00:01:00.000Z',
      lastPollUpdateCount: 2,
      idleRecoveryRunning: true
    }
  });
  assert.equal(connected.connectionState, 'connected');
  assert.equal(connected.botUsername, 'lesson_bot');
  assert.equal(readTelegramAgentStatus(statusFile).lastConnectedAt, '2026-10-22T00:00:00.000Z');

  const disconnected = writeTelegramAgentStatus('disconnected', {
    filePath: statusFile,
    polling: { idleRecoveryRunning: false }
  });
  assert.equal(disconnected.connectionState, 'disconnected');
  assert.equal(disconnected.lastConnectedAt, connected.lastConnectedAt);
  assert.equal(disconnected.polling.lastSuccessfulPollAt, '2026-10-22T00:01:00.000Z');
  assert.equal(disconnected.polling.lastPollUpdateCount, 2);
  assert.equal(disconnected.polling.idleRecoveryRunning, false);
  assert.ok(Date.parse(disconnected.updatedAt) >= Date.parse(connected.updatedAt));
});

test('Telegram status writer replaces a corrupted status file and reports recovery', t => {
  const directory = makeTemporaryDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const statusFile = path.join(directory, 'telegram_agent_status.json');
  const warnings = [];
  fs.writeFileSync(statusFile, Buffer.alloc(182));

  const status = writeTelegramAgentStatus('connecting', {
    filePath: statusFile,
    botUsername: 'lesson_bot',
    logger: { warn: message => warnings.push(message) }
  });

  assert.equal(status.connectionState, 'connecting');
  assert.equal(readTelegramAgentStatus(statusFile).botUsername, 'lesson_bot');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /invalid JSON; replacing it/);
});

test('Telegram polling reports connecting, retrying, connected, and disconnected states', async t => {
  const directory = makeTemporaryDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const controller = new AbortController();
  const states = [];
  const pollingHealth = [];
  let pollCount = 0;

  await startTelegramPolling({
    api: {
      getUpdates: async () => {
        pollCount += 1;
        if (pollCount === 1) throw new Error('temporary failure');
        controller.abort();
        return [];
      }
    },
    agent: { handleUpdate: async () => {} },
    offsetFile: path.join(directory, 'offset.json'),
    updateQueue: new TelegramUpdateQueue({
      queueFile: path.join(directory, 'telegram_update_queue.json'),
      controlFile: path.join(directory, 'telegram_agent_control.json')
    }),
    signal: controller.signal,
    retryDelayMs: 0,
    onStatus: state => states.push(state),
    onPollingStatus: status => pollingHealth.push(status),
    logger: { info() {}, error() {} }
  });

  assert.deepEqual(states, ['connecting', 'retrying', 'connected', 'disconnected']);
  assert.equal(pollingHealth.some(status => status.lastPollError === 'temporary failure'), true);
  assert.equal(pollingHealth.at(-1).pollInProgress, false);
  assert.equal(pollingHealth.at(-1).lastPollUpdateCount, 0);
  assert.ok(Date.parse(pollingHealth.at(-1).lastSuccessfulPollAt));
  assert.equal(pollingHealth.at(-1).lastPollError, '');
});
