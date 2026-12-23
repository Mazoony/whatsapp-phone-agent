import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import ExcelJS from 'exceljs';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { writeAgentMediaActivity } from './agent_media_activity.js';
import { consumeAgentMediaRetryRequests } from './agent_media_retry.js';
import { appendAgentLog } from './agent_runtime.js';
import { writeAgentQr, writeAgentStatus } from './agent_status.js';
import { setTelegramUpdateQueuePaused } from './telegram_update_queue.js';
import { writeOverviewWorkbook } from './overview_workbook.js';
import { createTelegramSummaryWorkbook } from './telegram_report_workbook.js';
import {
  createDashboardDataCache,
  createAdminDashboardServer as createAuthenticatedDashboardServer,
  getDashboardAgentStatus,
  getDashboardTelegramAgentStatus,
  getDashboardConversation,
  getNextLessonToSkip,
  getDashboardOverview,
  getDashboardCrossPlatformLearnerSummary,
  getDashboardWhatsAppAnalytics,
  listDashboardStudentProgress,
  getDashboardStudentActivity,
  getDashboardWeeklyChatActivity,
  listRecentAgentMessages,
  listDashboardChats,
  listDashboardEsContacts
} from './admin_dashboard.js';
import { createContactPaymentLabelsStore } from './contact_payment_labels.js';
import { config } from './config.js';
import { STUDENT_PAYMENT_INFORMATION_MESSAGE } from './student_payment_information.js';
import {
  createStudentPaymentLedger,
  getRollingPaymentPeriod
} from './student_payment_ledger.js';
import { personalizeTelegramMessage } from './telegram_student_gender.js';
import { WhatsAppPresenceManager } from './whatsapp_presence.js';
import { createScheduledLessonStore } from './scheduled_lessons.js';
import { LessonSkipQueue } from './lesson_skip_queue.js';
import {
  getBotMessageSendCounts,
  listBotMessages,
  recordBotMessageSent
} from './bot_messages.js';

const testAuthManager = {
  status: () => ({ setupRequired: false, authenticated: true }),
  isAuthenticated: () => true,
  isConfigured: () => true,
  setup: async () => ({ ok: true }),
  login: async () => ({ ok: true, token: 'test-session', maxAge: 60 }),
  logout: () => {},
  setCookie: () => {},
  clearCookie: () => {}
};
const dashboardRoot = path.dirname(fileURLToPath(import.meta.url));

function createAdminDashboardServer(options = {}) {
  return createAuthenticatedDashboardServer({ ...options, authManager: testAuthManager });
}

test('dashboard data cache reuses a snapshot and reloads when a source file changes', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-data-cache-'));
  const sourceFile = path.join(directory, 'source.json');
  fs.writeFileSync(sourceFile, '{"revision":1}', 'utf8');
  let loadCount = 0;
  const readCachedData = createDashboardDataCache(() => {
    loadCount += 1;
    return fs.existsSync(sourceFile)
      ? JSON.parse(fs.readFileSync(sourceFile, 'utf8'))
      : { revision: 0 };
  }, [sourceFile]);

  try {
    const initial = readCachedData();
    assert.strictEqual(readCachedData(), initial);
    assert.equal(loadCount, 1);

    fs.writeFileSync(sourceFile, '{"revision":2}', 'utf8');
    const updated = readCachedData();
    assert.notStrictEqual(updated, initial);
    assert.equal(updated.revision, 2);
    assert.strictEqual(readCachedData(), updated);
    assert.equal(loadCount, 2);

    fs.rmSync(sourceFile);
    assert.deepEqual(readCachedData(), { revision: 0 });
    assert.equal(loadCount, 3);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('dashboard serves its favicon as an SVG image', async t => {
  const server = createAdminDashboardServer();
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  const response = await fetch(`http://127.0.0.1:${server.address().port}/favicon.svg`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^image\/svg\+xml/);
  assert.match(await response.text(), /<svg\b/);
});

test('dashboard reads and saves editable bot message templates', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-bot-messages-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'bot_messages.json');
  const countsFile = path.join(directory, 'bot_message_send_counts.json');
  const server = createAdminDashboardServer({
    botMessagesFile: filePath,
    botMessageSendCountsFile: countsFile
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;

  const response = await fetch(`${origin}/api/admin/bot-messages`);
  assert.equal(response.status, 200);
  const catalog = await response.json();
  assert.ok(catalog.messages.length > 10);
  assert.ok(catalog.messages.some(message => message.id === 'telegram_help'));
  assert.ok(catalog.messages.some(message =>
    message.id === 'telegram_lesson_delivered_group'));
  assert.equal(catalog.sendCounts.telegram_help, 0);

  const editedMessages = listBotMessages(filePath).map(message => ({
    id: message.id,
    text: message.id === 'telegram_navigation_start_first'
      ? 'Send /lesson to begin.'
      : message.text
  }));
  const saveResponse = await fetch(`${origin}/api/admin/bot-messages`, {
    method: 'PUT',
    headers: {
      Origin: origin,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ messages: editedMessages })
  });
  assert.equal(saveResponse.status, 200);
  assert.equal(
    (await saveResponse.json()).messages.find(message =>
      message.id === 'telegram_navigation_start_first').text,
    'Send /lesson to begin.'
  );
  assert.equal(fs.existsSync(filePath), true);
  recordBotMessageSent('Send /lesson to begin.', filePath, countsFile);
  recordBotMessageSent('Custom prefix: Send /lesson to begin. Custom suffix.', filePath, countsFile);
  const refreshedResponse = await fetch(`${origin}/api/admin/bot-messages`);
  assert.equal((await refreshedResponse.json()).sendCounts.telegram_navigation_start_first, 2);
  assert.equal(getBotMessageSendCounts(countsFile).telegram_navigation_start_first, 2);

  const invalidMessages = listBotMessages(filePath).map(message => ({
    id: message.id,
    text: message.id === 'telegram_track_task_waiting'
      ? 'Your lesson is waiting for an answer.'
      : message.text
  }));
  const invalidSaveResponse = await fetch(`${origin}/api/admin/bot-messages`, {
    method: 'PUT',
    headers: {
      Origin: origin,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ messages: invalidMessages })
  });
  assert.equal(invalidSaveResponse.status, 400);
});

test('dashboard streams lesson video previews with byte ranges and media-folder confinement', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-video-preview-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const mediaDirectory = path.join(directory, 'media');
  const videoPath = path.join(mediaDirectory, 'sample.mp4');
  const outsidePath = path.join(directory, 'outside.mp4');
  const videoBytes = Buffer.from('lesson video preview bytes');
  fs.mkdirSync(mediaDirectory);
  fs.writeFileSync(videoPath, videoBytes);
  fs.writeFileSync(outsidePath, videoBytes);

  const server = createAdminDashboardServer({ lessonMediaDirectory: mediaDirectory });
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  const previewUrl = filePath => {
    const query = new URLSearchParams({
      path: path.relative(dashboardRoot, filePath)
    });
    return `http://127.0.0.1:${server.address().port}/api/admin/curriculum/video-preview?${query}`;
  };

  const response = await fetch(previewUrl(videoPath));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'video/mp4');
  assert.equal(response.headers.get('accept-ranges'), 'bytes');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), videoBytes);

  const rangedResponse = await fetch(previewUrl(videoPath), {
    headers: { Range: 'bytes=7-11' }
  });
  assert.equal(rangedResponse.status, 206);
  assert.equal(rangedResponse.headers.get('content-range'), `bytes 7-11/${videoBytes.length}`);
  assert.deepEqual(Buffer.from(await rangedResponse.arrayBuffer()), videoBytes.subarray(7, 12));

  const invalidRangeResponse = await fetch(previewUrl(videoPath), {
    headers: { Range: `bytes=${videoBytes.length}-` }
  });
  assert.equal(invalidRangeResponse.status, 416);

  const outsideResponse = await fetch(previewUrl(outsidePath));
  assert.equal(outsideResponse.status, 404);
});

test('Telegram command usage separates activity and publishes live progress updates', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-command-usage-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const progressFile = path.join(directory, 'telegram_progress.json');
  fs.writeFileSync(progressFile, JSON.stringify({
    'telegram:-1001:10': {
      telegramChatId: '-1001',
      telegramUserId: 10,
      activityTimestamps: [new Date().toISOString()],
      telegramCommandUsage: { help: 4, grammar: 2 }
    },
    'telegram:-1002:10': {
      telegramChatId: '-1002',
      telegramUserId: 10,
      telegramCommandUsage: { help: 1, numbered_lesson: 2 }
    },
    'telegram:-1001:11': {
      telegramChatId: '-1001',
      telegramUserId: 11,
      activityTimestamps: [new Date().toISOString()],
      telegramCommandUsage: { help: 2 }
    }
  }));
  const server = createAdminDashboardServer({
    telegramProgressFile: progressFile,
    telegramGroupId: '-1001',
    telegramMemberCountProvider: async () => 2,
    telegramGroupMemberHistoryFile: path.join(directory, 'member_history.xlsx'),
    telegramUserBroadcastFiles: {
      requests: path.join(directory, 'broadcasts.json'),
      state: path.join(directory, 'broadcast_state.json')
    }
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/api/admin/telegram-stats?timeZone=UTC&days=7`
  );
  assert.equal(response.status, 200);
  const stats = await response.json();
  assert.equal(stats.commandUsage.totalUses, 11);
  assert.equal(stats.activeLearnersLast7Days, 2);
  assert.equal(stats.activeLearnersByDayLast7Days.length, 7);
  assert.equal(
    stats.activeLearnersByDayLast7Days.reduce((total, day) => total + day.activeLearners, 0),
    2
  );
  assert.deepEqual(
    stats.commandUsage.commands
      .filter(command => command.uses > 0)
      .map(({ command, uses, students }) => ({ command, uses, students })),
    [
      { command: '/help', uses: 7, students: 2 },
      { command: '/grammar', uses: 2, students: 1 },
      { command: '/<number>', uses: 2, students: 1 }
    ]
  );
  assert.ok(stats.commandUsage.commands.some(command =>
    command.command === '/payment' && command.uses === 0));

  const eventsResponse = await fetch(
    `http://127.0.0.1:${server.address().port}/api/admin/events`
  );
  assert.equal(eventsResponse.status, 200);
  const reader = eventsResponse.body.getReader();
  const decoder = new TextDecoder();
  let eventBuffer = '';
  const readEvent = async () => {
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw new Error('Dashboard event stream closed unexpectedly.');
      eventBuffer += decoder.decode(value, { stream: true });
      const eventEnd = eventBuffer.indexOf('\n\n');
      if (eventEnd < 0) continue;
      const event = eventBuffer.slice(0, eventEnd);
      eventBuffer = eventBuffer.slice(eventEnd + 2);
      return event;
    }
  };
  try {
    assert.match(await readEvent(), /event: connected/);
    const updatedProgress = JSON.parse(fs.readFileSync(progressFile, 'utf8'));
    updatedProgress['telegram:-1001:10'].telegramCommandUsage.help += 1;
    fs.writeFileSync(progressFile, JSON.stringify(updatedProgress));

    let updateTimeout;
    const dashboardUpdate = await Promise.race([
      (async () => {
        while (true) {
          const event = await readEvent();
          if (event.includes('event: dashboard-update')) return event;
        }
      })(),
      new Promise((_, reject) => {
        updateTimeout = setTimeout(
          () => reject(new Error('Telegram progress change was not published.')),
          3000
        );
      })
    ]).finally(() => clearTimeout(updateTimeout));
    assert.match(dashboardUpdate, /telegram_progress\.json/);

    const updatedStatsResponse = await fetch(
      `http://127.0.0.1:${server.address().port}/api/admin/telegram-stats?timeZone=UTC&days=7`
    );
    assert.equal(updatedStatsResponse.status, 200);
    const updatedStats = await updatedStatsResponse.json();
    assert.equal(updatedStats.commandUsage.totalUses, 12);
  } finally {
    await reader.cancel();
  }
});

test('PC dashboard securely proxies authenticated API requests to the phone server', async t => {
  const bridgeToken = 'test-dashboard-bridge-token-that-is-at-least-32-characters';
  assert.throws(() => createAuthenticatedDashboardServer({
    remoteDashboardUrl: 'http://192.168.1.50:3002',
    remoteDashboardToken: bridgeToken
  }), /HTTPS when connecting to another device/);
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-bridge-'));
  const telegramProgressFile = path.join(dataDirectory, 'telegram_progress.json');
  const chatReadStateFile = path.join(dataDirectory, 'chat_read_state.json');
  const studentKey = 'telegram:-1001:10';
  const lastMessageAt = '2026-11-27T13:00:00.000Z';
  fs.writeFileSync(telegramProgressFile, JSON.stringify({
    [studentKey]: {
      telegramChatId: '-1001',
      telegramUserId: 10,
      lastStudentMessage: { receivedAt: lastMessageAt }
    }
  }));
  t.after(() => fs.rmSync(dataDirectory, { recursive: true, force: true }));

  let logoutCookie = null;
  const phoneAuthManager = {
    ...testAuthManager,
    status: req => ({
      setupRequired: false,
      authenticated: req.headers.cookie === 'eshool_dashboard_session=phone-session'
    }),
    logout: req => { logoutCookie = req.headers.cookie; }
  };
  const phoneServer = createAuthenticatedDashboardServer({
    authManager: phoneAuthManager,
    bridgeToken,
    tlsKeyFile: null,
    tlsCertFile: null,
    remoteDashboardUrl: null,
    remoteDashboardToken: null,
    remoteCaFile: null,
    telegramProgressFile,
    chatReadStateFile
  });
  t.after(() => new Promise(resolve => phoneServer.close(resolve)));
  await new Promise(resolve => phoneServer.listen(0, '127.0.0.1', resolve));

  const pcServer = createAuthenticatedDashboardServer({
    authManager: testAuthManager,
    bridgeToken: '',
    tlsKeyFile: null,
    tlsCertFile: null,
    remoteDashboardUrl: `http://127.0.0.1:${phoneServer.address().port}`,
    remoteDashboardToken: bridgeToken,
    remoteCaFile: null
  });
  t.after(() => new Promise(resolve => pcServer.close(resolve)));
  await new Promise(resolve => pcServer.listen(0, '127.0.0.1', resolve));

  const phoneOrigin = `http://127.0.0.1:${phoneServer.address().port}`;
  const pcOrigin = `http://127.0.0.1:${pcServer.address().port}`;
  const directResponse = await fetch(`${phoneOrigin}/api/admin/auth/status`);
  assert.equal(directResponse.status, 401);

  const statusResponse = await fetch(`${pcOrigin}/api/admin/auth/status`, {
    headers: { Cookie: 'eshool_dashboard_session=phone-session' }
  });
  assert.deepEqual(await statusResponse.json(), {
    setupRequired: false,
    authenticated: true
  });

  const readResponse = await fetch(`${pcOrigin}/api/admin/telegram-student-chat-read`, {
    method: 'POST',
    headers: {
      Cookie: 'eshool_dashboard_session=phone-session',
      Origin: pcOrigin,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ studentKey, readThrough: lastMessageAt })
  });
  assert.equal(readResponse.status, 200);
  assert.deepEqual(JSON.parse(fs.readFileSync(chatReadStateFile, 'utf8')), {
    [studentKey]: Date.parse(lastMessageAt)
  });

  const logoutResponse = await fetch(`${pcOrigin}/api/admin/auth/logout`, {
    method: 'POST',
    headers: {
      Cookie: 'eshool_dashboard_session=phone-session',
      Origin: pcOrigin,
      'Content-Type': 'application/json'
    },
    body: '{}'
  });
  assert.equal(logoutResponse.status, 200);
  assert.equal(logoutCookie, 'eshool_dashboard_session=phone-session');

  const crossOriginResponse = await fetch(`${pcOrigin}/api/admin/auth/logout`, {
    method: 'POST',
    headers: { Origin: 'https://untrusted.example', 'Content-Type': 'application/json' },
    body: '{}'
  });
  assert.equal(crossOriginResponse.status, 403);
});

test('dashboard compresses HTML using client-supported encodings', async t => {
  const server = createAdminDashboardServer();
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  const getPage = acceptEncoding => new Promise((resolve, reject) => {
    const request = http.get({
      hostname: '127.0.0.1',
      port: server.address().port,
      path: '/',
      headers: acceptEncoding ? { 'Accept-Encoding': acceptEncoding } : {}
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({
        headers: response.headers,
        body: Buffer.concat(chunks)
      }));
    });
    request.on('error', reject);
  });
  const originalHtml = fs.readFileSync(new URL('./public/admin.html', import.meta.url));

  const brotliResponse = await getPage('br, gzip');
  assert.equal(brotliResponse.headers['content-encoding'], 'br');
  assert.equal(brotliResponse.headers.vary, 'Accept-Encoding');
  assert.ok(brotliResponse.body.length < originalHtml.length * 0.22);
  assert.deepEqual(brotliDecompressSync(brotliResponse.body), originalHtml);

  const gzipResponse = await getPage('gzip;q=1, br;q=0');
  assert.equal(gzipResponse.headers['content-encoding'], 'gzip');
  assert.ok(gzipResponse.body.length < originalHtml.length * 0.22);
  assert.deepEqual(gunzipSync(gzipResponse.body), originalHtml);

  const identityResponse = await getPage('gzip;q=0, br;q=0');
  assert.equal(identityResponse.headers['content-encoding'], undefined);
  assert.deepEqual(identityResponse.body, originalHtml);
});

test('Telegram dashboard summary and progress endpoints do not load WhatsApp dashboard data', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-dashboard-fast-path-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const progressFile = path.join(directory, 'telegram_progress.json');
  const lessonsFile = path.join(directory, 'lessons.json');
  const chatReadStateFile = path.join(directory, 'chat_read_state.json');
  const telegramAccountStateFile = path.join(directory, 'telegram_user_broadcast_state.json');
  fs.writeFileSync(progressFile, JSON.stringify({
    'telegram:-1001:10': {
      name: 'مريم',
      grade: 'grade_3_secondary',
      telegramChatId: '-1001',
      telegramUserId: 10,
      telegramPrivateChatId: '10',
      currentLessonIndex: 0,
      currentLessonId: 'lesson_1',
      status: 'awaiting_task',
      lessonsCompleted: 3,
      lessonCompletionCounts: {
        lesson_1: 2,
        video_only_lesson: 1
      },
      lessonCompletionTimestamps: [
        new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
        new Date(Date.now() - 6 * 24 * 60 * 60 * 1000).toISOString(),
        new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
        new Date(Date.now() + 60 * 60 * 1000).toISOString()
      ],
      groupJoinedAt: new Date().toISOString(),
      deliveredAt: new Date().toISOString(),
      lastTaskSubmission: {
        grade: 'grade_3_secondary',
        lessonId: 'lesson_1',
        text: 'My answer to the exercise',
        submittedAt: '2026-11-07T10:30:00.000Z',
        checkedAt: '2026-11-07T10:31:00.000Z'
      },
      lastStudentMessage: {
        text: 'عاوز اسجل يا استاذ الرسوم كم',
        receivedAt: '2026-11-09T15:00:00.000Z',
        source: 'group',
        messageId: 72
      },
      telegramChatHistory: [{
        role: 'student',
        text: '/lesson',
        timestamp: '2026-11-09T15:01:00.000Z'
      }]
    }
  }));
  fs.writeFileSync(lessonsFile, JSON.stringify({
    grade_3_secondary: {
      name: 'Third Secondary',
      lessons: [{ id: 'lesson_1', title: 'Lesson One' }]
    }
  }));
  const presenceSyncedAt = new Date().toISOString();
  fs.writeFileSync(telegramAccountStateFile, JSON.stringify({
    worker: {
      connected: true,
      lastHeartbeatAt: presenceSyncedAt
    },
    groupRosterSyncedAt: presenceSyncedAt,
    onlineGroupMembersCount: 7,
    onlineGroupMembersUpdatedAt: presenceSyncedAt,
    groupRoster: [{ userId: '10', presence: 'online' }]
  }));
  const groupMemberHistoryFile = path.join(directory, 'overview_statistics.xlsx');
  for (const [snapshotDate, totalGroupMembers] of [
    ['2026-11-11', 240],
    ['2026-11-12', 245]
  ]) {
    await writeOverviewWorkbook({
      snapshotDate,
      snapshotAt: `${snapshotDate}T12:00:00.000Z`,
      overview: { totalGroupMembers },
      classes: [],
      dailyStats: []
    }, groupMemberHistoryFile);
  }
  let memberCountCalls = 0;
  const sentReplies = [];
  const server = createAdminDashboardServer({
    readData: () => {
      throw new Error('Telegram-only endpoints must not read WhatsApp dashboard data.');
    },
    telegramProgressFile: progressFile,
    telegramGroupMemberHistoryFile: groupMemberHistoryFile,
    chatReadStateFile,
    telegramDashboardChatRepliesFile: path.join(directory, 'telegram_dashboard_chat_replies.json'),
    lessonsFile,
    telegramUserBroadcastFiles: {
      requests: path.join(directory, 'telegram_user_broadcasts.json'),
      state: telegramAccountStateFile
    },
    telegramGroupId: '-1001',
    telegramMessageNotifier: async (chatId, message) => {
      sentReplies.push({ chatId, message });
    },
    telegramMemberCountProvider: async groupId => {
      assert.equal(groupId, '-1001');
      memberCountCalls += 1;
      return 245;
    },
    paymentLedgerFile: path.join(directory, 'payment_ledger.json'),
    telegramLessonSkipRequestsFile: path.join(directory, 'telegram_skips.json'),
    whatsappLessonSkipRequestsFile: path.join(directory, 'whatsapp_skips.json')
  });
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}/api/admin`;

  const [overviewResponse, progressResponse] = await Promise.all([
    fetch(`${origin}/telegram-overview?timeZone=UTC`),
    fetch(`${origin}/telegram-progress?timeZone=UTC`)
  ]);
  assert.equal(overviewResponse.status, 200);
  assert.equal(progressResponse.status, 200);
  const overview = await overviewResponse.json();
  const progress = await progressResponse.json();
  assert.equal(overview.telegramStudents, 1);
  assert.equal(overview.telegramLessonsCompleted, 3);
  assert.equal(overview.telegramLessonCompletionsLast7Days, 2);
  assert.deepEqual(overview.telegramGenderStatistics, {
    female: 1,
    male: 0,
    unknown: 0
  });
  assert.equal(overview.awaitingTask, 1);
  assert.equal(progress.students.length, 1);
  assert.equal(progress.students[0].platform, 'Telegram');
  assert.equal(progress.students[0].telegramPresence, 'online');
  assert.equal(progress.students[0].unread, true);
  assert.equal(progress.students[0].telegramPresenceUpdatedAt, presenceSyncedAt);
  assert.deepEqual(progress.students[0].lastTaskSubmission, {
    lessonId: 'lesson_1',
    lessonTitle: 'Lesson One',
    text: 'My answer to the exercise',
    submittedAt: '2026-11-07T10:30:00.000Z',
    checkedAt: '2026-11-07T10:31:00.000Z',
    checked: true
  });
  assert.deepEqual(progress.students[0].lastStudentMessage, {
    text: 'عاوز اسجل يا استاذ الرسوم كم',
    receivedAt: '2026-11-09T15:00:00.000Z',
    source: 'group',
    checked: false
  });
  assert.equal(progress.students[0].canReplyPrivately, true);

  const historicalProgressResponse = await fetch(
    `${origin}/telegram-progress?timeZone=UTC&trendEndDate=2020-01-30&enrollmentEndDate=2020-01-20`
  );
  assert.equal(historicalProgressResponse.status, 200);
  const historicalProgress = await historicalProgressResponse.json();
  assert.equal(historicalProgress.insights.engagementTrend.at(-1).date, '2020-01-30');
  assert.equal(
    historicalProgress.insights.telegramEnrollment.dailyJoins.at(-1).date,
    '2020-01-20'
  );
  assert.equal(
    historicalProgress.insights.telegramEnrollment.joinPeaksByWeekday.length,
    7
  );
  assert.ok(historicalProgress.insights.telegramEnrollment.joinPeaksByWeekday
    .every(day => Array.isArray(day.hours) && day.hours.length === 24));
  assert.ok(historicalProgress.insights.telegramEnrollment.joinPeaksByWeekday
    .every(day => day.peakHourLabel === null || /^\d{2}:00$/.test(day.peakHourLabel)));

  const replyResponse = await fetch(`${origin}/telegram-student-reply`, {
    method: 'POST',
    headers: {
      Origin: `http://127.0.0.1:${server.address().port}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      studentKey: 'telegram:-1001:10',
      message: 'الرسوم الشهرية 17 ألف جنيه سوداني.'
    })
  });
  assert.equal(replyResponse.status, 200);
  assert.deepEqual(await replyResponse.json(), { sent: true });
  assert.deepEqual(sentReplies, [{
    chatId: '10',
    message: 'الرسوم الشهرية 17 ألف جنيه سوداني.'
  }]);
  const chatResponse = await fetch(
    `${origin}/telegram-student-chat?studentKey=${encodeURIComponent('telegram:-1001:10')}`
  );
  assert.equal(chatResponse.status, 200);
  const chat = await chatResponse.json();
  assert.equal(chat.student.name, 'مريم');
  assert.equal(chat.student.lastStudentActivityAt,
    Date.parse('2026-11-09T15:00:00.000Z'));
  assert.ok(chat.messages.some(message =>
    message.role === 'student' && message.text === '/lesson'));
  assert.ok(chat.messages.some(message =>
    message.role === 'student' && message.text === 'عاوز اسجل يا استاذ الرسوم كم'));
  assert.ok(chat.messages.some(message =>
    message.role === 'bot' && message.text === 'الرسوم الشهرية 17 ألف جنيه سوداني.'));
  const readResponse = await fetch(`${origin}/telegram-student-chat-read`, {
    method: 'POST',
    headers: {
      Origin: `http://127.0.0.1:${server.address().port}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      studentKey: 'telegram:-1001:10',
      readThrough: '2026-11-09T15:01:00.000Z'
    })
  });
  assert.equal(readResponse.status, 200);
  const readProgressResponse = await fetch(`${origin}/telegram-progress?timeZone=UTC`);
  assert.equal(readProgressResponse.status, 200);
  assert.equal((await readProgressResponse.json()).students[0].unread, false);

  const updatedTelegramProgress = JSON.parse(fs.readFileSync(progressFile, 'utf8'));
  updatedTelegramProgress['telegram:-1001:10'].lastStudentMessage.receivedAt =
    '2026-11-10T15:00:00.000Z';
  fs.writeFileSync(progressFile, JSON.stringify(updatedTelegramProgress));
  const newMessageProgressResponse = await fetch(`${origin}/telegram-progress?timeZone=UTC`);
  assert.equal(newMessageProgressResponse.status, 200);
  assert.equal((await newMessageProgressResponse.json()).students[0].unread, true);

  const statsResponse = await fetch(`${origin}/telegram-stats?timeZone=UTC`);
  assert.equal(statsResponse.status, 200);
  const stats = await statsResponse.json();
  assert.equal(stats.totalGroupMembers, 245);
  assert.equal(stats.onlineGroupMembers, 7);
  assert.equal(stats.onlineGroupMembersStatus, 'available');
  assert.equal(stats.onlineGroupMembersUpdatedAt, presenceSyncedAt);
  assert.equal(stats.onlineGroupMembersLastCheckedAt, presenceSyncedAt);
  assert.equal(stats.trackedLearners, 1);
  assert.ok(Number.isFinite(Date.parse(stats.generatedAt)));
  assert.equal(stats.joinsToday, 1);
  assert.equal(stats.dailyStats.length, 30);
  assert.equal(stats.dailyStats.at(-1).joins, 1);
  assert.equal(stats.dailyStats.at(-1).activeLearners, 1);
  assert.equal(stats.dailyJoinHours.length, 30);
  assert.equal(stats.dailyJoinHours.at(-1).date, stats.periodEnd);
  assert.equal(
    stats.dailyJoinHours.at(-1).hours.reduce((total, count) => total + count, 0),
    stats.dailyStats.at(-1).joins
  );
  assert.equal(stats.joinWeekdayHours.reduce((total, day) =>
    total + day.hours.reduce((dayTotal, count) => dayTotal + count, 0), 0), 1);
  assert.deepEqual(stats.groupMemberHistory, [
    { date: '2026-11-11', members: 240 },
    { date: '2026-11-12', members: 245 }
  ]);
  const historicalStatsResponse = await fetch(
    `${origin}/telegram-stats?timeZone=UTC&endDate=2020-01-30`
  );
  assert.equal(historicalStatsResponse.status, 200);
  const historicalStats = await historicalStatsResponse.json();
  assert.equal(historicalStats.periodStart, '2020-01-01');
  assert.equal(historicalStats.periodEnd, '2020-01-30');
  assert.equal(historicalStats.dailyStats.length, 30);
  assert.equal(historicalStats.dailyStats.at(-1).joins, 0);
  assert.equal(historicalStats.dailyJoinHours.length, 30);
  assert.ok(historicalStats.dailyJoinHours.every(day =>
    day.hours.reduce((total, count) => total + count, 0) === 0));
  assert.equal(historicalStats.joinWeekdayHours.reduce((total, day) =>
    total + day.hours.reduce((dayTotal, count) => dayTotal + count, 0), 0), 0);
  assert.deepEqual(historicalStats.groupMemberHistory, [
    { date: '2026-11-11', members: 240 },
    { date: '2026-11-12', members: 245 }
  ]);
  const invalidStatsDateResponse = await fetch(
    `${origin}/telegram-stats?timeZone=UTC&endDate=2020-02-31`
  );
  assert.equal(invalidStatsDateResponse.status, 400);
  const sevenDayStatsResponse = await fetch(
    `${origin}/telegram-stats?timeZone=UTC&endDate=2020-01-30&days=7`
  );
  assert.equal(sevenDayStatsResponse.status, 200);
  const sevenDayStats = await sevenDayStatsResponse.json();
  assert.equal(sevenDayStats.periodStart, '2020-01-24');
  assert.equal(sevenDayStats.dailyStats.length, 7);
  const ninetyDayStatsResponse = await fetch(
    `${origin}/telegram-stats?timeZone=UTC&endDate=2020-03-30&days=90`
  );
  assert.equal(ninetyDayStatsResponse.status, 200);
  const ninetyDayStats = await ninetyDayStatsResponse.json();
  assert.equal(ninetyDayStats.periodStart, '2020-01-01');
  assert.equal(ninetyDayStats.dailyStats.length, 90);
  const invalidStatsPeriodResponse = await fetch(
    `${origin}/telegram-stats?timeZone=UTC&days=14`
  );
  assert.equal(invalidStatsPeriodResponse.status, 400);
  await fetch(`${origin}/telegram-stats?timeZone=UTC`);
  assert.equal(memberCountCalls, 1);
  const syncResponse = await fetch(`${origin}/telegram-presence-sync`, {
    method: 'POST',
    headers: { Origin: `http://127.0.0.1:${server.address().port}` }
  });
  assert.equal(syncResponse.status, 202);
  const syncRequest = await syncResponse.json();
  assert.equal(syncRequest.status, 'queued');
  assert.match(syncRequest.note, /sender must be running/);
  const queuedState = JSON.parse(fs.readFileSync(telegramAccountStateFile, 'utf8'));
  assert.ok(queuedState.groupRosterSyncRequestId);
  assert.equal(queuedState.groupRosterSyncRequestedAt, syncRequest.requestedAt);
  const staleHeartbeat = new Date(Date.now() - 60 * 1000).toISOString();
  fs.writeFileSync(telegramAccountStateFile, JSON.stringify({
    ...queuedState,
    worker: { connected: true, lastHeartbeatAt: staleHeartbeat }
  }));
  const staleWorkerSyncResponse = await fetch(`${origin}/telegram-presence-sync`, {
    method: 'POST',
    headers: { Origin: `http://127.0.0.1:${server.address().port}` }
  });
  assert.equal(staleWorkerSyncResponse.status, 503);
  assert.match((await staleWorkerSyncResponse.json()).error, /heartbeat is stale/);
  assert.equal(
    JSON.parse(fs.readFileSync(telegramAccountStateFile, 'utf8')).groupRosterSyncRequestId,
    queuedState.groupRosterSyncRequestId
  );
  const rejectedSyncResponse = await fetch(`${origin}/telegram-presence-sync`, {
    method: 'POST',
    headers: { Origin: 'https://example.com' }
  });
  assert.equal(rejectedSyncResponse.status, 403);

  const stalePresence = new Date(Date.now() - 3 * 60 * 1000).toISOString();
  fs.writeFileSync(telegramAccountStateFile, JSON.stringify({
    groupRosterSyncedAt: stalePresence,
    onlineGroupMembersCount: 12,
    onlineGroupMembersUpdatedAt: stalePresence,
    groupRoster: [{ userId: '10', presence: 'online' }]
  }));
  const [staleProgressResponse, staleStatsResponse] = await Promise.all([
    fetch(`${origin}/telegram-progress?timeZone=UTC`),
    fetch(`${origin}/telegram-stats?timeZone=UTC`)
  ]);
  assert.equal((await staleProgressResponse.json()).students[0].telegramPresence, 'unknown');
  const staleStats = await staleStatsResponse.json();
  assert.equal(staleStats.onlineGroupMembers, null);
  assert.equal(staleStats.onlineGroupMembersStatus, 'stale');

  const invalidTimeZoneResponse = await fetch(`${origin}/telegram-overview?timeZone=Not%2FAZone`);
  assert.equal(invalidTimeZoneResponse.status, 400);
});

test('Telegram presence sync only queues when the account sender heartbeat is fresh', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-presence-sync-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const stateFile = path.join(directory, 'telegram_user_broadcast_state.json');
  const server = createAdminDashboardServer({
    readData: () => ({}),
    telegramUserBroadcastFiles: {
      state: stateFile,
      requests: path.join(directory, 'telegram_user_broadcasts.json')
    }
  });
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const syncUrl = `${origin}/api/admin/telegram-presence-sync`;
  const headers = { Origin: origin };
  fs.writeFileSync(stateFile, JSON.stringify({
    worker: {
      connected: true,
      lastHeartbeatAt: new Date(Date.now() - 60_000).toISOString()
    }
  }));
  const staleResponse = await fetch(syncUrl, { method: 'POST', headers });
  assert.equal(staleResponse.status, 503);
  assert.match((await staleResponse.json()).error, /heartbeat is stale/);

  fs.writeFileSync(stateFile, JSON.stringify({
    worker: { connected: true, lastHeartbeatAt: new Date().toISOString() }
  }));
  const freshResponse = await fetch(syncUrl, { method: 'POST', headers });
  assert.equal(freshResponse.status, 202);
  assert.equal((await freshResponse.json()).status, 'queued');
});

test('Telegram summary reports compare rolling periods and include dated breakdowns', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-summary-report-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const today = new Date(now).toISOString();
  const yesterday = new Date(now - day).toISOString();
  const progressFile = path.join(directory, 'telegram_progress.json');
  const lessonsFile = path.join(directory, 'lessons.json');
  const accountStateFile = path.join(directory, 'telegram_user_broadcast_state.json');
  fs.writeFileSync(progressFile, JSON.stringify({
    'telegram:-1001:10': {
      telegramUserId: 10,
      telegramChatId: '-1001',
      name: 'Learner One',
      groupJoinedAt: today,
      activityTimestamps: [today],
      lessonCompletionTimestamps: [today],
      lessonsCompleted: 2,
      status: 'completed'
    },
    'telegram:-1002:10': {
      telegramUserId: 10,
      telegramChatId: '-1002',
      name: 'Learner One',
      groupJoinedAt: yesterday,
      activityTimestamps: [yesterday],
      lessonCompletionTimestamps: [yesterday],
      lessonsCompleted: 1,
      status: 'awaiting_task'
    },
    'telegram:-1001:11': {
      telegramUserId: 11,
      telegramChatId: '-1001',
      name: 'Learner Two',
      groupJoinedAt: yesterday,
      activityTimestamps: [yesterday],
      lessonCompletionTimestamps: [yesterday],
      lessonsCompleted: 1,
      status: 'awaiting_task'
    }
  }));
  fs.writeFileSync(lessonsFile, JSON.stringify({
    grade_1: { lessons: [{ id: 'lesson_1' }] }
  }));
  fs.writeFileSync(accountStateFile, JSON.stringify({}));
  const server = createAdminDashboardServer({
    telegramProgressFile: progressFile,
    lessonsFile,
    telegramGroupId: '-1001',
    telegramGroupMemberHistoryFile: path.join(directory, 'overview_statistics.xlsx'),
    telegramStudentGenderFile: path.join(directory, 'telegram_student_genders.json'),
    telegramUserBroadcastFiles: {
      requests: path.join(directory, 'telegram_user_broadcasts.json'),
      state: accountStateFile
    },
    telegramMemberCountProvider: async () => 12
  });
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}/api/admin/telegram-report`;

  const dailyResponse = await fetch(`${origin}?period=daily&timeZone=UTC`);
  assert.equal(dailyResponse.status, 200);
  const daily = await dailyResponse.json();
  assert.equal(daily.periodDays, 1);
  assert.equal(daily.current.startDate, new Date(now).toISOString().slice(0, 10));
  assert.equal(daily.current.joins, 1);
  assert.equal(daily.current.activeLearners, 1);
  assert.equal(daily.current.lessonCompletions, 1);
  assert.equal(daily.previous.joins, 1);
  assert.equal(daily.previous.activeLearners, 1);
  assert.equal(daily.previous.lessonCompletions, 1);
  assert.equal(daily.currentStats.trackedLearners, 2);
  assert.equal(daily.currentStats.totalGroupMembers, 12);
  assert.equal(daily.currentStats.untrackedGroupMembers, 10);
  assert.equal(daily.current.dailyStats.length, 1);
  assert.equal(daily.current.dailyJoinHours.length, 1);
  assert.equal(daily.current.dailyJoinHours[0].date, daily.current.startDate);
  assert.equal(
    daily.current.dailyJoinHours[0].hours.reduce((total, count) => total + count, 0),
    daily.current.joins
  );
  assert.equal(daily.current.joinWeekdayHours.length, 7);
  assert.ok(daily.current.joinWeekdayHours.every(day => day.hours.length === 24));
  assert.equal(
    daily.current.joinWeekdayHours.reduce(
      (total, weekday) => total + weekday.hours.reduce((sum, count) => sum + count, 0),
      0
    ),
    daily.current.joins
  );
  assert.equal(
    daily.previous.joinWeekdayHours.reduce(
      (total, weekday) => total + weekday.hours.reduce((sum, count) => sum + count, 0),
      0
    ),
    daily.previous.joins
  );
  assert.deepEqual(daily.groupMemberHistory, []);

  const localResponse = await fetch(
    `${origin}?period=weekly&timeZone=Pacific/Kiritimati`
  );
  assert.equal(localResponse.status, 200);
  const localReport = await localResponse.json();
  const localJoinParts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'Pacific/Kiritimati',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(new Date(today)).map(part => [part.type, part.value])
  );
  const localJoinDate = `${localJoinParts.year}-${localJoinParts.month}-${localJoinParts.day}`;
  const localJoinHours = localReport.current.dailyJoinHours.find(
    day => day.date === localJoinDate
  );
  assert.ok(localJoinHours);
  assert.equal(localJoinHours.hours[Number(localJoinParts.hour)], 1);
  assert.ok(localReport.current.dailyJoinHours.every(day => {
    const dailyStats = localReport.current.dailyStats.find(stats => stats.date === day.date);
    return day.hours.reduce((total, count) => total + count, 0) === dailyStats.joins;
  }));

  const annualResponse = await fetch(`${origin}?period=annual&timeZone=UTC`);
  assert.equal(annualResponse.status, 200);
  const annual = await annualResponse.json();
  assert.equal(annual.current.dailyStats.length, 365);
  assert.equal(annual.current.dailyJoinHours.length, 365);
  assert.equal(annual.periodDays, 365);

  const workbookResponse = await fetch(`${origin}.xlsx?period=weekly&timeZone=UTC`);
  assert.equal(workbookResponse.status, 200);
  assert.match(workbookResponse.headers.get('content-disposition'), /telegram-weekly-summary-\d{4}-\d{2}-\d{2}\.xlsx/);
  assert.match(workbookResponse.headers.get('content-type'), /spreadsheetml\.sheet/);
  const downloadedWorkbook = new ExcelJS.Workbook();
  await downloadedWorkbook.xlsx.load(Buffer.from(await workbookResponse.arrayBuffer()));
  assert.deepEqual(downloadedWorkbook.worksheets.map(sheet => sheet.name), [
    'Dashboard', 'Daily Trend', 'Join Heatmap', 'Learners & Classes', 'Raw Data'
  ]);

  const invalidResponse = await fetch(`${origin}?period=fortnight&timeZone=UTC`);
  assert.equal(invalidResponse.status, 400);
});

test('Telegram workbook handles unavailable counts, empty classes, zero-join days, and cached formulas', async () => {
  const today = new Date();
  const dates = Array.from({ length: 7 }, (_, index) =>
    new Date(today.getTime() - (6 - index) * 24 * 60 * 60 * 1000)
      .toISOString().slice(0, 10));
  const weekdayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const currentJoinHours = weekdayNames.map(day => ({ day, hours: Array(24).fill(0) }));
  const lastWeekday = new Date(`${dates.at(-1)}T00:00:00.000Z`).getUTCDay();
  currentJoinHours[lastWeekday].hours[18] = 4;
  const previousJoinHours = weekdayNames.map(day => ({ day, hours: Array(24).fill(0) }));
  previousJoinHours[0].hours[15] = 2;
  const report = {
    period: 'weekly',
    periodDays: 7,
    periodLabel: 'Last 7 days',
    timeZone: 'UTC',
    generatedAt: today.toISOString(),
    current: {
      startDate: dates[0],
      endDate: dates.at(-1),
      joins: 4,
      activeLearners: 2,
      activeLearnerDays: 8,
      averageDailyActiveLearners: 8 / 7,
      lessonCompletions: 1,
      joinWeekdayHours: currentJoinHours,
      dailyStats: dates.map((date, index) => ({
        date,
        joins: index === 6 ? 4 : 0,
        activeLearners: index === 3 ? 0 : 2,
        lessonCompletions: index === 6 ? 1 : 0
      }))
    },
    previous: {
      startDate: dates[0],
      endDate: dates[0],
      joins: 2,
      activeLearners: 1,
      activeLearnerDays: 7,
      averageDailyActiveLearners: 1,
      lessonCompletions: 1,
      joinWeekdayHours: previousJoinHours
    },
    currentStats: {
      totalGroupMembers: 15,
      untrackedGroupMembers: 13,
      trackedLearners: 2,
      onlineGroupMembers: null,
      lifetimeLessonCompletions: 3,
      lessonCompletionsLast7Days: 1,
      configuredLessons: 4,
      genderStatistics: { female: 1, male: 0, unknown: 1 },
      statusCounts: { awaitingTask: 1, awaitingReattempt: 0, completed: 1 },
      classStatistics: [
        {
          name: 'Arabic empty',
          students: 0,
          joinedLast7Days: 0,
          activeLearnersLast7Days: 0,
          lessonsCompleted: 0,
          lessonCompletionsLast7Days: 0,
          awaitingTask: 0,
          awaitingReattempt: 0,
          completed: 0
        },
        {
          name: 'Class 1',
          students: 2,
          joinedLast7Days: 1,
          activeLearnersLast7Days: 2,
          lessonsCompleted: 3,
          lessonCompletionsLast7Days: 1,
          awaitingTask: 1,
          awaitingReattempt: 0,
          completed: 1
        }
      ]
    },
    groupMemberHistory: [
      { date: dates[0], members: 11 },
      { date: dates.at(-1), members: 15 }
    ]
  };
  const { buffer, rawRows, takeaways } = await createTelegramSummaryWorkbook(report);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const dailyTrend = workbook.getWorksheet('Daily Trend');
  const heatmap = workbook.getWorksheet('Join Heatmap');
  const learners = workbook.getWorksheet('Learners & Classes');
  const dashboard = workbook.getWorksheet('Dashboard');
  assert.equal(dashboard.getCell(6, 1).value.result, 1);
  assert.equal(dashboard.getCell(6, 1).numFmt, '0.0%;[Red]-0.0%');
  assert.equal(dashboard.getCell(10, 2).value.result, 4);
  assert.equal(dailyTrend.getCell(12, 3).value.result, 4);
  assert.equal(dailyTrend.getCell(8, 3).value, 0);
  assert.equal(heatmap.getCell(13, 26).value.result, 4);
  assert.equal(heatmap.getCell(28, 26).value.result, 2);
  assert.equal(learners.getCell(8, 2).value.result, 13);
  assert.equal(learners.getCell(16, 2).value.result, 'OK');
  assert.equal(learners.getCell(45, 4).value.result, 'OK');
  assert.equal(learners.getCell(9, 2).value, 'n/a');
  assert.ok(rawRows.some(row =>
    row[0] === 'Current statistics' && row[2] === 'Online group members' && row[3] === 'Unavailable'));
  assert.ok(takeaways.some(item => item.label === 'Class coverage'));
  for (const sheet of workbook.worksheets) {
    sheet.eachRow({ includeEmpty: true }, row => row.eachCell({ includeEmpty: true }, cell => {
      if (cell.value && typeof cell.value === 'object' && 'formula' in cell.value) {
        assert.notEqual(typeof cell.value.result === 'string' && cell.value.result.startsWith('#'), true);
      }
    }));
  }
  const archive = await (await import('jszip')).default.loadAsync(buffer);
  const chartFiles = Object.keys(archive.files).filter(file => /^xl\/charts\/chart\d+\.xml$/.test(file));
  assert.equal(chartFiles.length, 5);
  const memberChart = await archive.file('xl/charts/chart1.xml').async('string');
  assert.match(memberChart, /<c:roundedCorners val="0"\/>/);
  assert.match(memberChart, /<c:min val="9"\/>/);
  assert.ok(archive.file('xl/tables/table1.xml'));
});

test('Telegram dashboard stops private replies after Telegram reports a blocked bot', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-blocked-recipient-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const progressFile = path.join(directory, 'telegram_progress.json');
  const blockedRecipientsFile = path.join(directory, 'blocked_recipients.json');
  fs.writeFileSync(progressFile, JSON.stringify({
    'telegram:-1001:10': {
      telegramChatId: '-1001',
      telegramUserId: 10,
      telegramPrivateChatId: '10'
    }
  }));
  let sendAttempts = 0;
  const server = createAdminDashboardServer({
    telegramProgressFile: progressFile,
    telegramBlockedRecipientsFile: blockedRecipientsFile,
    telegramMessageNotifier: async () => {
      sendAttempts += 1;
      throw new Error('Forbidden: bot was blocked by the user');
    }
  });
  t.after(() => new Promise(resolve => {
    if (server.listening) server.close(resolve);
    else resolve();
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const sendReply = () => fetch(`${origin}/api/admin/telegram-student-reply`, {
    method: 'POST',
    headers: {
      Origin: origin,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      studentKey: 'telegram:-1001:10',
      message: 'A private update'
    })
  });

  assert.equal((await sendReply()).status, 502);
  assert.equal((await sendReply()).status, 409);
  assert.equal(sendAttempts, 1);
  const progressResponse = await fetch(`${origin}/api/admin/telegram-progress?timeZone=UTC`);
  assert.equal(progressResponse.status, 200);
  const progress = await progressResponse.json();
  const student = progress.students.find(item => item.jid === 'telegram:-1001:10');
  assert.equal(student.telegramBotBlocked, true);
  assert.equal(student.canReplyPrivately, false);
});

test('Telegram overview reports class-specific statistics and deduplicates all-class totals', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-class-statistics-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const now = Date.now();
  const recent = offset => new Date(now - offset).toISOString();
  const progressFile = path.join(directory, 'telegram_progress.json');
  const lessonsFile = path.join(directory, 'lessons.json');
  const stateFile = path.join(directory, 'telegram_user_broadcast_state.json');
  const primaryGroupId = '-1001';
  const secondYearGroupId = '-1002';
  fs.writeFileSync(progressFile, JSON.stringify({
    [`telegram:${primaryGroupId}:55`]: {
      name: 'Student in both classes',
      grade: 'grade_3_secondary',
      telegramChatId: primaryGroupId,
      telegramUserId: 55,
      status: 'awaiting_task',
      groupJoinedAt: recent(2 * 24 * 60 * 60 * 1000),
      lastActivityAt: recent(2 * 60 * 60 * 1000),
      activityTimestamps: [recent(2 * 60 * 60 * 1000)],
      lessonsCompleted: 1,
      lessonCompletionCounts: { lesson_1: 1 },
      lessonCompletionTimestamps: [recent(2 * 24 * 60 * 60 * 1000)]
    },
    [`telegram:${secondYearGroupId}:55`]: {
      name: 'Student in both classes',
      grade: 'grade_2_secondary',
      telegramChatId: secondYearGroupId,
      telegramUserId: 55,
      status: 'awaiting_reattempt',
      groupJoinedAt: recent(24 * 60 * 60 * 1000),
      lastTelegramGroupActivityAt: recent(30 * 60 * 1000),
      activityTimestamps: [recent(30 * 60 * 1000)],
      lessonsCompleted: 2,
      lessonCompletionCounts: { lesson_1: 2 },
      lessonCompletionTimestamps: [recent(24 * 60 * 60 * 1000), recent(12 * 60 * 60 * 1000)]
    },
    [`telegram:${primaryGroupId}:56`]: {
      name: 'Third-year student',
      grade: 'grade_3_secondary',
      telegramChatId: primaryGroupId,
      telegramUserId: 56,
      status: 'completed',
      groupJoinedAt: recent(60 * 60 * 1000),
      lastActivityAt: recent(45 * 60 * 1000),
      activityTimestamps: [recent(45 * 60 * 1000)],
      lessonsCompleted: 1,
      lessonCompletionCounts: { lesson_1: 1 },
      lessonCompletionTimestamps: [recent(45 * 60 * 1000)]
    },
    'telegram:-1003:57': {
      name: 'Unassigned legacy student',
      telegramChatId: '-1003',
      telegramUserId: 57,
      status: 'awaiting_content'
    }
  }));
  fs.writeFileSync(lessonsFile, JSON.stringify({
    grade_3_secondary: { name: 'Third Secondary', lessons: [{ id: 'lesson_1' }] },
    grade_2_secondary: { name: 'Second Secondary', lessons: [{ id: 'lesson_1' }] }
  }));
  fs.writeFileSync(stateFile, JSON.stringify({
    jobs: {},
    groupRosterSyncedAt: new Date(now).toISOString(),
    groupRoster: [{ userId: '58', joinedAt: recent(60 * 1000) }]
  }));
  const server = createAdminDashboardServer({
    readData: () => {
      throw new Error('Telegram-only endpoint must not read WhatsApp dashboard data.');
    },
    telegramProgressFile: progressFile,
    lessonsFile,
    telegramGroupId: primaryGroupId,
    telegramClassGroups: { [secondYearGroupId]: 'grade_2_secondary' },
    telegramUserBroadcastFiles: {
      requests: path.join(directory, 'telegram_user_broadcasts.json'),
      state: stateFile
    },
    telegramMemberCountProvider: async () => 0
  });
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/api/admin/telegram-overview?timeZone=UTC`
  );
  assert.equal(response.status, 200);
  const overview = await response.json();
  assert.equal(overview.telegramStudents, 3);
  assert.deepEqual(overview.taskGrading, config.geminiApiKeys.length > 0
    ? {
        provider: 'Gemini',
        fallbackProvider: 'Ollama',
        fallbackModel: config.ollamaModel
      }
    : {
        provider: 'Ollama',
        model: config.ollamaModel
      });
  assert.equal(overview.telegramJoinedToday, 2);
  assert.equal(overview.telegramJoinedLast7Days, 3);
  assert.equal(overview.telegramLessonsCompleted, 3);
  assert.equal(overview.awaitingTask, 0);
  assert.equal(overview.awaitingReattempt, 1);
  assert.equal(overview.completed, 1);
  assert.deepEqual(overview.telegramClasses.map(classStats => ({
    grade: classStats.grade,
    students: classStats.students,
    joinedToday: classStats.joinedToday,
    joinedLast7Days: classStats.joinedLast7Days,
    lessonsCompleted: classStats.lessonsCompleted,
    awaitingTask: classStats.awaitingTask,
    awaitingReattempt: classStats.awaitingReattempt,
    completed: classStats.completed,
    groupIds: classStats.groupIds
  })), [
    {
      grade: 'grade_2_secondary',
      students: 1,
      joinedToday: 0,
      joinedLast7Days: 1,
      lessonsCompleted: 2,
      awaitingTask: 0,
      awaitingReattempt: 1,
      completed: 0,
      groupIds: [secondYearGroupId]
    },
    {
      grade: 'grade_3_secondary',
      students: 1,
      joinedToday: 2,
      joinedLast7Days: 2,
      lessonsCompleted: 1,
      awaitingTask: 0,
      awaitingReattempt: 0,
      completed: 1,
      groupIds: [primaryGroupId]
    },
    {
      grade: 'unassigned',
      students: 1,
      joinedToday: 0,
      joinedLast7Days: 0,
      lessonsCompleted: 0,
      awaitingTask: 0,
      awaitingReattempt: 0,
      completed: 0,
      groupIds: ['-1003']
    }
  ]);
  assert.ok(overview.telegramClasses.every(classStats => classStats.dailyStats.length === 30));
  assert.equal(
    overview.telegramClasses.reduce((total, classStats) =>
      total + classStats.joinedLast7Days, 0),
    overview.telegramJoinedLast7Days
  );
  assert.equal(
    overview.telegramClasses.reduce((total, classStats) =>
      total + classStats.students, 0),
    overview.telegramStudents
  );
  const groupStatsResponse = await fetch(
    `http://127.0.0.1:${server.address().port}/api/admin/telegram-stats?timeZone=UTC&days=7`
  );
  assert.equal(groupStatsResponse.status, 200);
  const groupStats = await groupStatsResponse.json();
  assert.equal(groupStats.joinsLast7Days, overview.telegramJoinedLast7Days);
  assert.equal(
    groupStats.dailyStats.reduce((total, day) => total + day.joins, 0),
    overview.telegramJoinedLast7Days
  );

  const historicalResponse = await fetch(
    `http://127.0.0.1:${server.address().port}/api/admin/telegram-overview?timeZone=UTC&endDate=2020-01-30`
  );
  assert.equal(historicalResponse.status, 200);
  const historicalOverview = await historicalResponse.json();
  assert.ok(historicalOverview.telegramClasses.every(classStats =>
    classStats.dailyStats.at(-1).date === '2020-01-30'));
});

test('dashboard shares exercise-score ranges only with each student’s configured class group', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-score-distribution-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const progressFile = path.join(directory, 'telegram_progress.json');
  const lessonsFile = path.join(directory, 'lessons.json');
  const taskMessage = 'Choose the expected answer.';
  const answerKey = ['expected answer'];
  const taskVersion = createHash('sha256')
    .update(JSON.stringify([taskMessage, answerKey]))
    .digest('hex');
  const exerciseScores = {
    lesson_1: {
      taskVersion,
      scoringPolicy: 'first_attempt',
      totalQuestions: 1,
      attemptedQuestionNumbers: [1],
      correctQuestionNumbers: [1]
    }
  };
  const students = [
    { key: 'telegram:-1001:10', name: 'Third Secondary learner', grade: 'grade_3_secondary', telegramChatId: '-1001', telegramUserId: 10 },
    { key: 'telegram:-1002:11', name: 'Second Secondary learner', grade: 'grade_2_secondary', telegramChatId: '-1002', telegramUserId: 11 },
    { key: 'telegram:-1003:12', name: 'Unmapped learner', grade: 'grade_3_secondary', telegramChatId: '-1003', telegramUserId: 12 }
  ];
  fs.writeFileSync(progressFile, JSON.stringify(Object.fromEntries(students.map(student => [
    student.key,
    {
      name: student.name,
      grade: student.grade,
      telegramChatId: student.telegramChatId,
      telegramUserId: student.telegramUserId,
      currentLessonId: 'lesson_1',
      exerciseScores,
      status: 'awaiting_task'
    }
  ]))));
  fs.writeFileSync(lessonsFile, JSON.stringify({
    grade_3_secondary: { name: 'Third Secondary', lessons: [{ id: 'lesson_1', taskMessage, answerKey }] },
    grade_2_secondary: { name: 'Second Secondary', lessons: [{ id: 'lesson_1', taskMessage, answerKey }] }
  }));
  const sentMessages = [];
  const server = createAdminDashboardServer({
    telegramProgressFile: progressFile,
    lessonsFile,
    telegramGroupId: '-1001',
    telegramClassGroups: {
      '-1001': 'grade_3_secondary',
      '-1002': 'grade_2_secondary'
    },
    telegramLeaderboardNotifier: async (groupId, message) => {
      sentMessages.push({ groupId, message });
    }
  });
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const progressResponse = await fetch(`${origin}/api/admin/telegram-progress?timeZone=UTC`);
  assert.equal(progressResponse.status, 200);
  const progress = await progressResponse.json();
  const eligibleStudents = progress.students.filter(student =>
    student.canShareScoreToGroup);
  assert.deepEqual(eligibleStudents.map(student => student.jid).sort(), [
    'telegram:-1001:10',
    'telegram:-1002:11'
  ]);
  assert.equal(
    progress.students.find(student => student.jid === 'telegram:-1003:12')
      .canShareScoreToGroup,
    false
  );
  const response = await fetch(`${origin}/api/admin/telegram-score-distribution`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      rangeMin: 91,
      rangeMax: 100,
      expectedStudents: eligibleStudents.map(student => ({
        studentKey: student.jid,
        groupId: student.telegramGroupId,
        gradeKey: student.grade,
        name: student.name,
        percent: student.exerciseScorePercent
      }))
    })
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    sent: true,
    studentsCount: 2,
    groupsCount: 2,
    messagesSent: 2
  });
  assert.equal(sentMessages.length, 2);
  assert.ok(sentMessages.find(message => message.groupId === '-1001')
    .message.includes('Third Secondary learner — 100%'));
  assert.ok(!sentMessages.find(message => message.groupId === '-1001')
    .message.includes('Second Secondary learner'));
  assert.ok(sentMessages.find(message => message.groupId === '-1002')
    .message.includes('Second Secondary learner — 100%'));
  const staleResponse = await fetch(`${origin}/api/admin/telegram-score-distribution`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      rangeMin: 91,
      rangeMax: 100,
      expectedStudents: [{
        studentKey: eligibleStudents[0].jid,
        groupId: eligibleStudents[0].telegramGroupId,
        gradeKey: eligibleStudents[0].grade,
        name: eligibleStudents[0].name,
        percent: eligibleStudents[0].exerciseScorePercent
      }]
    })
  });
  assert.equal(staleResponse.status, 409);
  assert.equal(sentMessages.length, 2);
});

test('dashboard queues task rechecks only for an available active Telegram submission', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-task-recheck-dashboard-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const progressFile = path.join(directory, 'telegram_progress.json');
  const lessonsFile = path.join(directory, 'lessons.json');
  const requestFile = path.join(directory, 'telegram_lesson_skip_requests.json');
  const genderFile = path.join(directory, 'telegram_student_gender.json');
  const studentKey = 'telegram:-1001:10';
  const taskMessage = 'Choose the expected answer.';
  const answerKey = ['expected answer'];
  const taskVersion = createHash('sha256')
    .update(JSON.stringify([taskMessage, answerKey]))
    .digest('hex');
  fs.writeFileSync(progressFile, JSON.stringify({
    [studentKey]: {
      name: 'Telegram learner',
      grade: 'grade_3_secondary',
      telegramChatId: '-1001',
      telegramUserId: 10,
      telegramPrivateChatId: '10',
      currentLessonIndex: 0,
      currentLessonId: 'lesson_1',
      status: 'awaiting_reattempt',
      exerciseScores: {
        lesson_1: {
          taskVersion,
          scoringPolicy: 'first_attempt',
          totalQuestions: 1,
          attemptedQuestionNumbers: [1],
          correctQuestionNumbers: [1]
        }
      },
      lastTaskSubmission: {
        grade: 'grade_3_secondary',
        lessonId: 'lesson_1',
        track: 'grammar',
        text: 'student answer',
        taskVersion,
        reviewQuestionNumbers: [1],
        submittedAt: new Date().toISOString()
      }
    }
  }));
  fs.writeFileSync(lessonsFile, JSON.stringify({
    grade_3_secondary: {
      name: 'Third Secondary',
      lessons: [{
        id: 'lesson_1',
        title: 'Lesson One',
        taskMessage,
        answerKey
      }]
    }
  }));
  const server = createAdminDashboardServer({
    telegramProgressFile: progressFile,
    lessonsFile,
    telegramLessonSkipRequestsFile: requestFile,
    telegramStudentGenderFile: genderFile,
    whatsappLessonSkipRequestsFile: path.join(directory, 'whatsapp_lesson_skip_requests.json')
  });
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const progressResponse = await fetch(`${origin}/api/admin/telegram-progress?timeZone=UTC`);
  assert.equal(progressResponse.status, 200);
  const progress = await progressResponse.json();
  assert.equal(progress.students[0].canRegradeTask, true);
  assert.equal(progress.students[0].needsTeacherReview, true);
  assert.deepEqual(progress.students[0].manualReviewQuestionNumbers, [1]);
  assert.equal(progress.students[0].canApproveTeacherReview, true);
  assert.equal(progress.students[0].canSendReminder, true);
  assert.equal(progress.students[0].gender.value, 'unknown');
  assert.equal(progress.students[0].exerciseScorePercent, 100);

  const approvalBody = {
    jid: studentKey,
    currentLessonId: 'lesson_1',
    submittedAt: progress.students[0].lastTaskSubmission.submittedAt,
    questionNumbers: [1]
  };
  const approvalResponse = await fetch(
    `${origin}/api/admin/progress/approve-task-review`,
    {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(approvalBody)
    }
  );
  assert.equal(approvalResponse.status, 202);
  const approvalRequest = JSON.parse(fs.readFileSync(requestFile, 'utf8'))
    .find(request => request.requestType === 'approve_task_review');
  assert.equal(approvalRequest.track, 'grammar');
  assert.deepEqual(approvalRequest.questionNumbers, [1]);
  const staleApprovalResponse = await fetch(
    `${origin}/api/admin/progress/approve-task-review`,
    {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...approvalBody, questionNumbers: [2] })
    }
  );
  assert.equal(staleApprovalResponse.status, 409);
  new LessonSkipQueue(requestFile).complete(approvalRequest.id, 'sent');

  const scoreMessageResponse = await fetch(`${origin}/api/admin/telegram-score-messages`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      rangeMin: 91,
      rangeMax: 100,
      messageTemplates: {
        masculine: 'Hello {{name}}, your score is {{percent}}% ({{correct}}/{{total}}). Keep going!',
        feminine: 'Hello {{name}}, your score is {{percent}}% ({{correct}}/{{total}}). Keep going, girl!'
      },
      expectedStudents: [{
        studentKey,
        name: 'Telegram learner',
        percent: 100,
        correct: 1,
        total: 1,
        gender: 'unknown'
      }]
    })
  });
  assert.equal(scoreMessageResponse.status, 202);
  const scoreMessageResult = await scoreMessageResponse.json();
  assert.equal(scoreMessageResult.queuedCount, 1);
  assert.equal(scoreMessageResult.requestIds.length, 1);
  const scoreMessageRequest = JSON.parse(fs.readFileSync(requestFile, 'utf8'))
    .find(request => request.requestType === 'score_message');
  assert.equal(scoreMessageRequest.scorePercent, 100);
  assert.equal(
    scoreMessageRequest.message,
    'Hello Telegram learner, your score is 100% (1/1). Keep going!'
  );
  assert.equal(
    (await (await fetch(`${origin}/api/admin/telegram-progress?timeZone=UTC`)).json())
      .students[0].scoreMessageRequest.status,
    'queued'
  );
  const deliveryProgressQuery = new URLSearchParams({
    requestIds: scoreMessageResult.requestIds.join(',')
  });
  const queuedDeliveryProgress = await fetch(
    `${origin}/api/admin/telegram-score-messages?${deliveryProgressQuery}`
  );
  assert.equal(queuedDeliveryProgress.status, 200);
  assert.deepEqual((await queuedDeliveryProgress.json()).requests.map(request => request.status), ['queued']);
  const staleScoreMessageResponse = await fetch(`${origin}/api/admin/telegram-score-messages`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      rangeMin: 91,
      rangeMax: 100,
      messageTemplates: {
        masculine: 'Hello {{name}}, your score is {{percent}}%.',
        feminine: 'Hello {{name}}, your score is {{percent}}%.'
      },
      expectedStudents: [{
        studentKey,
        name: 'Telegram learner',
        percent: 100,
        correct: 2,
        total: 2,
        gender: 'unknown'
      }]
    })
  });
  assert.equal(staleScoreMessageResponse.status, 409);
  new LessonSkipQueue(requestFile).complete(scoreMessageRequest.id, 'sent');
  const sentDeliveryProgress = await fetch(
    `${origin}/api/admin/telegram-score-messages?${deliveryProgressQuery}`
  );
  assert.equal(sentDeliveryProgress.status, 200);
  assert.deepEqual((await sentDeliveryProgress.json()).requests.map(request => request.status), ['sent']);

  const genderResponse = await fetch(`${origin}/api/admin/telegram-student-gender`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jid: studentKey, gender: 'female' })
  });
  assert.equal(genderResponse.status, 200);
  assert.equal((await genderResponse.json()).gender.source, 'manual');
  assert.deepEqual(JSON.parse(fs.readFileSync(genderFile, 'utf8')), { [studentKey]: 'female' });
  const savedProgress = JSON.parse(fs.readFileSync(progressFile, 'utf8'));
  const matchingStudentKey = 'telegram:-1001:11';
  savedProgress[matchingStudentKey] = {
    name: 'Telegram learner',
    grade: 'grade_3_secondary',
    telegramChatId: '-1001',
    telegramUserId: 11,
    telegramPrivateChatId: '11',
    status: 'awaiting_content'
  };
  fs.writeFileSync(progressFile, JSON.stringify(savedProgress));
  const updatedProgressResponse = await fetch(
    `${origin}/api/admin/telegram-progress?timeZone=UTC`
  );
  assert.equal(updatedProgressResponse.status, 200);
  const updatedProgress = await updatedProgressResponse.json();
  const updatedStudent = updatedProgress.students.find(student => student.jid === studentKey);
  assert.equal(updatedStudent.genderOverride, 'female');
  assert.deepEqual(updatedStudent.gender, { value: 'female', source: 'manual' });
  const matchingStudent = updatedProgress.students.find(student =>
    student.jid === matchingStudentKey);
  assert.deepEqual(matchingStudent.gender, {
    value: 'female',
    source: 'inferred from recorded name'
  });
  delete savedProgress[matchingStudentKey];
  fs.writeFileSync(progressFile, JSON.stringify(savedProgress));
  const feminineScoreMessageResponse = await fetch(`${origin}/api/admin/telegram-score-messages`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      rangeMin: 91,
      rangeMax: 100,
      messageTemplates: {
        masculine: 'Hello {{name}}, your score is {{percent}}%. Keep working!',
        feminine: 'Hello {{name}}, your score is {{percent}}%. Keep going, girl!'
      },
      expectedStudents: [{
        studentKey,
        name: 'Telegram learner',
        percent: 100,
        correct: 1,
        total: 1,
        gender: 'female'
      }]
    })
  });
  assert.equal(feminineScoreMessageResponse.status, 202);
  const feminineScoreMessageRequest = JSON.parse(fs.readFileSync(requestFile, 'utf8'))
    .filter(request => request.requestType === 'score_message')
    .at(-1);
  assert.equal(
    feminineScoreMessageRequest.message,
    'Hello Telegram learner, your score is 100%. Keep going, girl!'
  );
  new LessonSkipQueue(requestFile).complete(feminineScoreMessageRequest.id, 'sent');
  const genderOverviewResponse = await fetch(`${origin}/api/admin/telegram-overview?timeZone=UTC`);
  assert.equal(genderOverviewResponse.status, 200);
  assert.equal((await genderOverviewResponse.json()).telegramGenderStatistics.female, 1);
  const resetGenderResponse = await fetch(`${origin}/api/admin/telegram-student-gender`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jid: studentKey, gender: 'auto' })
  });
  assert.equal(resetGenderResponse.status, 200);
  assert.equal((await resetGenderResponse.json()).gender.value, 'unknown');
  assert.deepEqual(JSON.parse(fs.readFileSync(genderFile, 'utf8')), {});

  const reminderResponse = await fetch(`${origin}/api/admin/progress/send-reminder`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jid: studentKey, currentLessonId: 'lesson_1' })
  });
  assert.equal(reminderResponse.status, 202);
  assert.equal((await reminderResponse.json()).status, 'queued');
  const reminderRequest = JSON.parse(fs.readFileSync(requestFile, 'utf8'))
    .find(request => request.requestType === 'manual_reminder');
  assert.equal(reminderRequest.requestType, 'manual_reminder');
  assert.equal(reminderRequest.studentKey, studentKey);
  new LessonSkipQueue(requestFile).complete(reminderRequest.id, 'sent');
  const sentReminderProgress = await fetch(`${origin}/api/admin/telegram-progress?timeZone=UTC`);
  assert.equal((await sentReminderProgress.json()).students[0].reminderRequest.status, 'sent');

  const queuedResponse = await fetch(`${origin}/api/admin/progress/regrade-task`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jid: studentKey, currentLessonId: 'lesson_1' })
  });
  assert.equal(queuedResponse.status, 202);
  const queued = await queuedResponse.json();
  assert.equal(queued.status, 'queued');
  const requests = JSON.parse(fs.readFileSync(requestFile, 'utf8'));
  const regradeRequest = requests.find(request => request.requestType === 'regrade_task');
  assert.equal(regradeRequest.studentKey, studentKey);

  const staleResponse = await fetch(`${origin}/api/admin/progress/regrade-task`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jid: studentKey, currentLessonId: 'lesson_2' })
  });
  assert.equal(staleResponse.status, 409);
});

test('Telegram weekly leaderboard counts this week and only shares after dashboard confirmation', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-weekly-leaderboard-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const progressFile = path.join(directory, 'telegram_progress.json');
  const now = Date.now();
  fs.writeFileSync(progressFile, JSON.stringify({
    'telegram:-1001:10': {
      name: 'Zeinab',
      telegramUserId: 10,
      telegramCelebrationsOptIn: false,
      lessonCompletionTimestamps: [
        new Date(now).toISOString(),
        new Date(now - 1).toISOString(),
        new Date(now - 9 * 24 * 60 * 60 * 1000).toISOString()
      ]
    },
    'telegram:-1001:11': {
      name: 'Amina',
      telegramUserId: 11,
      telegramCelebrationsOptIn: false,
      lessonCompletionTimestamps: [
        new Date(now).toISOString(),
        new Date(now + 60 * 60 * 1000).toISOString()
      ]
    },
    'telegram:-1001:12': {
      name: 'No completions',
      lessonCompletionTimestamps: []
    },
    'telegram:-1001:13': {
      name: 'Nested track student',
      telegramUserId: 13,
      telegramLessonTracks: {
        treasure_island: {
          lessonCompletionTimestamps: [new Date(now).toISOString()]
        }
      }
    }
  }));
  const sentMessages = [];
  const server = createAdminDashboardServer({
    telegramProgressFile: progressFile,
    telegramGroupId: '-1001',
    telegramLeaderboardNotifier: async (chatId, message, entities) => {
      sentMessages.push({ chatId, message, entities });
    }
  });
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const leaderboardUrl = `${origin}/api/admin/telegram-leaderboard`;

  const previewResponse = await fetch(leaderboardUrl);
  assert.equal(previewResponse.status, 200);
  const preview = await previewResponse.json();
  assert.deepEqual(preview.students.map(student => [student.name, student.lessonsCompleted]), [
    ['Zeinab', 2],
    ['Amina', 1],
    ['Nested track student', 1]
  ]);
  assert.equal(preview.groupConfigured, true);
  assert.equal(preview.botConfigured, true);
  assert.equal(preview.period, 'weekly');
  assert.match(preview.message, /Zeinab/);
  assert.match(preview.message, /Amina/);
  assert.doesNotMatch(preview.message, /No completions/);
  assert.equal(sentMessages.length, 0);

  const dailyResponse = await fetch(`${leaderboardUrl}?period=daily`);
  assert.equal(dailyResponse.status, 200);
  const dailyPreview = await dailyResponse.json();
  assert.equal(dailyPreview.period, 'daily');
  assert.deepEqual(dailyPreview.students.map(student => [student.name, student.lessonsCompleted]), [
    ['Zeinab', 2],
    ['Amina', 1],
    ['Nested track student', 1]
  ]);
  assert.match(dailyPreview.message, /لوحة إنجازات اليوم/);
  assert.doesNotMatch(dailyPreview.message, /No completions/);

  const shareResponse = await fetch(leaderboardUrl, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({})
  });
  assert.equal(shareResponse.status, 200);
  const shared = await shareResponse.json();
  assert.equal(shared.sent, true);
  assert.equal(shared.studentsCount, 3);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].chatId, '-1001');
  assert.equal(sentMessages[0].message, preview.message);
  assert.deepEqual(sentMessages[0].entities.map(entity => ({
    name: sentMessages[0].message.slice(entity.offset, entity.offset + entity.length),
    id: entity.user.id,
    type: entity.type
  })), [
    { name: 'Zeinab', id: 10, type: 'text_mention' },
    { name: 'Amina', id: 11, type: 'text_mention' },
    { name: 'Nested track student', id: 13, type: 'text_mention' }
  ]);

  const shareDailyResponse = await fetch(`${leaderboardUrl}?period=daily`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({})
  });
  assert.equal(shareDailyResponse.status, 200);
  const sharedDaily = await shareDailyResponse.json();
  assert.equal(sharedDaily.sent, true);
  assert.equal(sharedDaily.period, 'daily');
  assert.equal(sharedDaily.studentsCount, 3);
  assert.equal(sentMessages.length, 2);
  assert.equal(sentMessages[1].message, dailyPreview.message);
  assert.equal(sentMessages[1].entities.length, 3);

  const invalidPeriodResponse = await fetch(`${leaderboardUrl}?period=monthly`);
  assert.equal(invalidPeriodResponse.status, 400);
});

const sampleData = {
  history: {
    '1001@s.whatsapp.net': [
      { role: 'client', text: 'I need help with grammar', timestamp: 1_700_000_000 },
      { role: 'agent', text: 'We can practice together.', timestamp: 1_700_000_100 }
    ],
    '1002@lid': [
      { role: 'client', text: 'My answer is ready', timestamp: 1_700_000_200 }
    ],
    '1003@g.us': [{ role: 'client', text: 'Group message', timestamp: 1_700_000_300 }],
    'status@broadcast': [{ role: 'client', text: 'Status update', timestamp: 1_700_000_400 }]
  },
  contacts: {
    '1001@s.whatsapp.net': { name: 'Ali', isEs: true, savedInAddressBook: true },
    '1002@lid': { name: 'Sara', isEs: false, savedInAddressBook: true },
    '1003@s.whatsapp.net': { name: 'Es New', isEs: true },
    '1004@lid': {
      jid: '1001@s.whatsapp.net',
      name: 'Ali',
      isEs: true,
      savedInAddressBook: true
    },
    '1005@s.whatsapp.net': { name: 'Regular Saved', isEs: false, savedInAddressBook: true }
  },
  progress: {
    '1001@s.whatsapp.net': { grade: 'grade_3_secondary', currentLessonIndex: 0, status: 'awaiting_task', deliveredAt: '2026-10-15T10:00:00.000Z' }
  },
  lessons: {
    grade_3_secondary: { name: 'Third Secondary', lessons: [{ title: 'Lesson One' }] }
  }
};

test('WhatsApp analytics deduplicates aliases and measures learner outcomes and reply times', () => {
  const now = Date.parse('2026-12-10T12:00:00.000Z');
  const answerKey = ['first', 'second'];
  const taskMessage = 'Complete the exercise.';
  const student = {
    grade: 'grade_3_secondary',
    currentLessonId: 'lesson_1',
    currentLessonIndex: 0,
    lessonHistory: ['lesson_1'],
    completedLessonIds: ['lesson_1'],
    status: 'completed',
    deliveredAt: '2026-12-09T10:00:00.000Z',
    exerciseScores: {
      lesson_1: {
        taskVersion: JSON.stringify([taskMessage, answerKey]),
        scoringPolicy: 'first_attempt',
        totalQuestions: 2,
        correctQuestionNumbers: [1]
      }
    }
  };
  const data = {
    ...sampleData,
    history: {
      '15551234567@s.whatsapp.net': [
        { role: 'client', timestamp: '2026-12-10T10:00:00.000Z' },
        { role: 'agent', timestamp: '2026-12-10T10:00:20.000Z' },
        { role: 'client', timestamp: '2026-12-10T10:05:00.000Z' }
      ],
      'abc@lid': [],
      '200@s.whatsapp.net': [
        { role: 'client', timestamp: '2026-11-25T10:00:00.000Z' }
      ]
    },
    contacts: {
      '15551234567@s.whatsapp.net': { name: 'Learner' },
      'abc@lid': { phoneJid: '15551234567@s.whatsapp.net', name: 'Learner' },
      '200@s.whatsapp.net': { name: 'Earlier Learner' }
    },
    progress: {
      '15551234567@s.whatsapp.net': student,
      'abc@lid': { ...student },
      '200@s.whatsapp.net': {
        grade: 'grade_3_secondary',
        status: 'awaiting_task'
      }
    },
    lessons: {
      grade_3_secondary: {
        name: 'Third Secondary',
        lessons: [{ id: 'lesson_1', taskMessage, answerKey }]
      }
    },
    paymentLabels: {
      '15551234567': { label: 'paid', source: 'manual' }
    }
  };

  const analytics = getDashboardWhatsAppAnalytics(data, now, 'UTC', 7);
  assert.equal(analytics.summary.students, 2);
  assert.equal(analytics.summary.activeStudentsLast7Days, 1);
  assert.equal(analytics.summary.activeStudentsLast30Days, 2);
  assert.equal(analytics.summary.lessonsPassed, 1);
  assert.equal(analytics.summary.lessonsReceived, 1);
  assert.equal(analytics.summary.firstAttemptAccuracyPercent, 50);
  assert.equal(analytics.summary.medianResponseMs, 20_000);
  assert.equal(analytics.summary.answeredStudentTurns, 1);
  assert.equal(analytics.summary.unansweredLatestTurns, 1);
  assert.equal(analytics.summary.manuallyMarkedPaid, 1);
  const today = analytics.dailyActivity.at(-1);
  assert.equal(today.incoming, 2);
  assert.equal(today.outgoing, 1);
  assert.equal(today.activeStudents, 1);
});

test('cross-platform learner totals merge only explicit links', () => {
  const data = {
    ...sampleData,
    contacts: { '15551234567@s.whatsapp.net': { name: 'Same Name' } },
    progress: {
      '15551234567@s.whatsapp.net': { grade: 'grade_3_secondary' }
    },
    telegramProgress: {
      'telegram:-100123:44': {
        name: 'Same Name',
        grade: 'grade_3_secondary',
        telegramChatId: '-100123',
        telegramUserId: 44
      }
    }
  };
  const whatsappJid = '15551234567@s.whatsapp.net';
  const telegramJid = 'telegram:-100123:44';
  const unlinked = getDashboardCrossPlatformLearnerSummary(data);
  assert.equal(unlinked.counts.uniqueLearners, 2);
  const linked = getDashboardCrossPlatformLearnerSummary(data, [{
    whatsappJid,
    telegramJid
  }]);
  assert.equal(linked.counts.uniqueLearners, 1);
  assert.equal(linked.counts.matchedLearners, 1);
  assert.equal(linked.counts.linkedPairs, 1);
});

test('WhatsApp analytics API records snapshots and validates explicit learner links', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-analytics-'));
  const analyticsStateFile = path.join(directory, 'dashboard_analytics.json');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const data = {
    ...sampleData,
    contacts: { '15551234567@s.whatsapp.net': { name: 'Learner' } },
    progress: { '15551234567@s.whatsapp.net': { grade: 'grade_3_secondary' } },
    telegramProgress: {
      'telegram:-100123:44': {
        name: 'Learner',
        grade: 'grade_3_secondary',
        telegramChatId: '-100123',
        telegramUserId: 44
      }
    }
  };
  const server = createAdminDashboardServer({
    readData: () => data,
    analyticsStateFile
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const headers = { Origin: origin, 'Content-Type': 'application/json' };
  const analyticsUrl = `${origin}/api/admin/whatsapp-analytics?timeZone=UTC&days=7`;
  const initial = await fetch(analyticsUrl);
  assert.equal(initial.status, 200);
  assert.equal((await initial.json()).crossPlatform.uniqueLearners, 2);

  const invalidLink = await fetch(`${origin}/api/admin/learner-links`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ whatsappJid: 'not-a-student', telegramJid: 'telegram:-100123:44' })
  });
  assert.equal(invalidLink.status, 400);

  const created = await fetch(`${origin}/api/admin/learner-links`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      whatsappJid: '15551234567@s.whatsapp.net',
      telegramJid: 'telegram:-100123:44'
    })
  });
  assert.equal(created.status, 200);
  const link = (await created.json()).link;
  const linkedAnalytics = await fetch(analyticsUrl);
  assert.equal((await linkedAnalytics.json()).crossPlatform.uniqueLearners, 1);

  const snapshot = await fetch(`${origin}/api/admin/whatsapp-analytics/snapshot`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ timeZone: 'UTC' })
  });
  assert.equal(snapshot.status, 200);
  const savedSnapshot = (await snapshot.json()).snapshot;
  assert.equal(savedSnapshot.timeZone, 'UTC');
  assert.equal(savedSnapshot.metrics.uniqueLearnersAcrossPlatforms, 1);
  const historyResponse = await fetch(analyticsUrl);
  assert.equal((await historyResponse.json()).snapshots.length, 1);

  const removed = await fetch(`${origin}/api/admin/learner-links/${link.id}`, {
    method: 'DELETE',
    headers
  });
  assert.equal(removed.status, 200);
  const unlinkedAnalytics = await fetch(analyticsUrl);
  assert.equal((await unlinkedAnalytics.json()).crossPlatform.uniqueLearners, 2);
});

test('student progress identifies a configured next lesson for WhatsApp and Telegram learners', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-skip-lesson-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const videoFile = path.join(directory, 'lesson_2.mp4');
  fs.writeFileSync(videoFile, 'video');
  const lessons = {
    grade_3_secondary: {
      name: 'Third Secondary',
      lessons: [
        { id: 'lesson_1', title: 'Lesson One' },
        {
          id: 'lesson_2',
          title: 'Lesson Two',
          videoFile,
          taskMessage: 'Answer this question.',
          answerKey: ['Correct answer']
        }
      ]
    }
  };
  const data = {
    ...sampleData,
    lessons,
    progress: {
      '1001@s.whatsapp.net': {
        grade: 'grade_3_secondary',
        currentLessonIndex: 0,
        currentLessonId: 'lesson_1',
        status: 'awaiting_task'
      }
    },
    telegramProgress: {
      'telegram:-100123:44': {
        grade: 'grade_3_secondary',
        currentLessonIndex: 0,
        currentLessonId: 'lesson_1',
        status: 'awaiting_reattempt',
        telegramChatId: '-100123',
        telegramUserId: 44
      }
    }
  };

  const progress = listDashboardStudentProgress(data);
  assert.deepEqual(progress.students.map(student => ({
    platform: student.platform,
    canSkip: student.canSkipToNextLesson,
    nextLessonId: student.nextLessonId,
    nextLessonTitle: student.nextLessonTitle
  })), [
    { platform: 'WhatsApp', canSkip: true, nextLessonId: 'lesson_2', nextLessonTitle: 'Lesson Two' },
    { platform: 'Telegram', canSkip: true, nextLessonId: 'lesson_2', nextLessonTitle: 'Lesson Two' }
  ]);
  assert.equal(getNextLessonToSkip({ ...data.progress['1001@s.whatsapp.net'], status: 'consulting' }, lessons), null);
  assert.equal(getNextLessonToSkip({
    ...data.progress['1001@s.whatsapp.net'],
    currentLessonId: 'lesson_2'
  }, lessons), null);
});

test('student progress reports cumulative lessons passed out of lessons received', () => {
  const taskMessage = 'Complete the exercise.';
  const answerKey = ['1: first answer', '2: second answer'];
  const whatsappTaskVersion = JSON.stringify([taskMessage, answerKey]);
  const telegramTaskVersion = createHash('sha256')
    .update(JSON.stringify([taskMessage, answerKey]))
    .digest('hex');
  const lessons = [1, 2, 3].map(number => ({
    id: `lesson_${number}`,
    title: `Lesson ${number}`,
    taskMessage,
    answerKey
  }));
  const scoreRecords = taskVersion => ({
    lesson_1: {
      taskVersion,
      scoringPolicy: 'first_attempt',
      totalQuestions: 2,
      attemptedQuestionNumbers: [1],
      correctQuestionNumbers: [1]
    },
    lesson_2: {
      taskVersion,
      scoringPolicy: 'first_attempt',
      totalQuestions: 2,
      attemptedQuestionNumbers: [1, 2],
      correctQuestionNumbers: [1, 2]
    },
    lesson_3: {
      taskVersion,
      scoringPolicy: 'first_attempt',
      totalQuestions: 2,
      attemptedQuestionNumbers: [],
      correctQuestionNumbers: []
    }
  });
  const progress = listDashboardStudentProgress({
    ...sampleData,
    lessons: {
      grade_3_secondary: {
        name: 'Third Secondary',
        lessons
      }
    },
    progress: {
      '1001@s.whatsapp.net': {
        grade: 'grade_3_secondary',
        currentLessonIndex: 2,
        currentLessonId: 'lesson_3',
        lessonHistory: ['lesson_1', 'lesson_2', 'lesson_3'],
        completedLessonIds: ['lesson_1', 'lesson_2'],
        exerciseScores: scoreRecords(whatsappTaskVersion),
        status: 'awaiting_task'
      }
    },
    telegramProgress: {
      'telegram:-100123:44': {
        grade: 'grade_3_secondary',
        currentLessonIndex: 2,
        currentLessonId: 'lesson_3',
        lessonHistory: ['lesson_1', 'lesson_2', 'lesson_3'],
        lessonCompletionCounts: { lesson_1: 2, lesson_2: 1 },
        lessonsCompleted: 3,
        exerciseScores: scoreRecords(telegramTaskVersion),
        status: 'awaiting_task'
      }
    }
  });

  for (const student of progress.students) {
    assert.equal(student.lessonsPassed, 2, student.platform);
    assert.equal(student.lessonsReceived, 3, student.platform);
    assert.equal(student.lessonCompletionPercent, 67, student.platform);
    assert.equal(student.scoreCorrectQuestions, 3, student.platform);
    assert.equal(student.scoreTotalQuestions, 6, student.platform);
    assert.equal(student.exerciseScorePercent, 50, student.platform);
  }
});

test('student profile lesson checklist separates campaign materials from completed exercises', () => {
  const lessons = Array.from({ length: 3 }, (_, index) => ({
    id: `lesson_${index + 1}`,
    title: `Lesson ${index + 1}`,
    taskMessage: `Task ${index + 1}`,
    answerKey: [`Answer ${index + 1}`]
  }));
  const spineLessons = [
    { id: 'spine_1', title: 'SPINE lesson 1' },
    { id: 'spine_2', title: 'SPINE lesson 2' }
  ];
  const literatureLessons = [
    { id: 'literature_1', title: 'Literature lesson 1' },
    { id: 'literature_2', title: 'Literature lesson 2' },
    { id: 'literature_3', title: 'Literature lesson 3' }
  ];
  const student = {
    grade: 'grade_3_secondary',
    telegramChatId: '-100123',
    telegramUserId: 44,
    currentLessonId: 'lesson_1',
    currentLessonIndex: 0,
    status: 'awaiting_task',
    lessonHistory: ['lesson_1', 'lesson_2'],
    telegramLessonCampaign: {
      id: 'campaign-profile',
      assignments: [
        {
          lessonId: 'lesson_1',
          track: 'grammar',
          deliveryStatus: 'sent',
          taskStatus: 'in_progress',
          deliveredAt: '2026-12-10T10:00:00.000Z'
        },
        {
          lessonId: 'lesson_2',
          track: 'grammar',
          deliveryStatus: 'sent',
          taskStatus: 'waiting',
          deliveredAt: '2026-12-10T10:00:05.000Z'
        }
      ],
      pendingLessonIds: ['lesson_2'],
      deliveredAtByLessonId: {
        lesson_1: '2026-12-10T10:00:00.000Z',
        lesson_2: '2026-12-10T10:00:05.000Z'
      }
    },
    telegramLessonTracks: {
      spine: {
        activeLessonId: 'spine_1',
        status: 'awaiting_reattempt',
        deliveredAt: '2026-12-10T11:00:00.000Z'
      },
      literature: {
        activeLessonId: 'literature_2',
        status: 'awaiting_task',
        completedLessonIds: ['literature_1'],
        lessonCompletionCounts: { literature_1: 1 },
        deliveredAt: '2026-12-10T12:00:00.000Z'
      }
    }
  };
  const data = {
    ...sampleData,
    lessons: {
      grade_3_secondary: {
        name: 'Third Secondary',
        lessons,
        standaloneLessons: spineLessons,
        collections: { treasure_island: { lessons: literatureLessons } }
      }
    },
    telegramProgress: { 'telegram:-100123:44': student }
  };

  const firstView = listDashboardStudentProgress(data).students
    .find(item => item.platform === 'Telegram').lessonProgress;
  assert.deepEqual(firstView.filter(lesson => lesson.track === 'grammar').map(lesson => lesson.status), [
    'in_progress',
    'received',
    'not_received'
  ]);
  assert.equal(firstView.find(lesson => lesson.id === 'lesson_2').deliveredAt,
    '2026-12-10T10:00:05.000Z');
  assert.equal(firstView.find(lesson => lesson.id === 'lesson_2').campaignStatus, 'waiting');
  assert.deepEqual(firstView.filter(lesson => lesson.track === 'spine').map(lesson => lesson.status), [
    'reattempt',
    'not_received'
  ]);
  assert.equal(firstView.find(lesson => lesson.id === 'spine_1').deliveredAt,
    '2026-12-10T11:00:00.000Z');
  assert.deepEqual(firstView.filter(lesson => lesson.track === 'literature').map(lesson => lesson.status), [
    'completed',
    'in_progress',
    'not_received'
  ]);
  assert.deepEqual([...new Set(firstView.map(lesson => lesson.trackName))], [
    'Grammar',
    'SPINE',
    'Literature'
  ]);

  const retryView = listDashboardStudentProgress({
    ...data,
    telegramProgress: {
      'telegram:-100123:44': { ...student, status: 'awaiting_reattempt' }
    }
  }).students.find(item => item.platform === 'Telegram').lessonProgress;
  assert.equal(retryView[0].status, 'reattempt');

  const checkedView = listDashboardStudentProgress({
    ...data,
    telegramProgress: {
      'telegram:-100123:44': {
        ...student,
        status: 'awaiting_task',
        currentLessonId: 'lesson_2',
        currentLessonIndex: 1,
        lessonCompletionCounts: { lesson_1: 1 },
        telegramLessonCampaign: {
          ...student.telegramLessonCampaign,
          assignments: student.telegramLessonCampaign.assignments.map(assignment => ({
            ...assignment,
            taskStatus: assignment.lessonId === 'lesson_1' ? 'completed' : 'in_progress'
          })),
          pendingLessonIds: []
        }
      }
    }
  }).students.find(item => item.platform === 'Telegram').lessonProgress;
  assert.deepEqual(checkedView.filter(lesson => lesson.track === 'grammar').map(lesson => lesson.status), [
    'completed',
    'in_progress',
    'not_received'
  ]);
  assert.deepEqual(
    checkedView.filter(lesson => lesson.track === 'grammar').map(lesson => lesson.campaignStatus),
    ['completed', 'in_progress', null]
  );
});

test('student progress excludes scores without first-attempt history', () => {
  const taskMessage = 'Complete the exercise.';
  const answerKey = ['1: first answer'];
  const taskVersion = createHash('sha256')
    .update(JSON.stringify([taskMessage, answerKey]))
    .digest('hex');
  const student = listDashboardStudentProgress({
    ...sampleData,
    lessons: {
      grade_3_secondary: {
        name: 'Third Secondary',
        lessons: [{
          id: 'lesson_1',
          title: 'Lesson 1',
          taskMessage,
          answerKey
        }]
      }
    },
    telegramProgress: {
      'telegram:-100123:44': {
        grade: 'grade_3_secondary',
        currentLessonIndex: 0,
        currentLessonId: 'lesson_1',
        taskVersion,
        correctQuestionNumbers: [1],
        lessonHistory: ['lesson_1'],
        lessonTaskProgress: {
          lesson_1: {
            taskVersion,
            correctQuestionNumbers: [1]
          }
        },
        exerciseScores: {
          lesson_1: { taskVersion, totalQuestions: 1, correctQuestionNumbers: [1] }
        }
      }
    }
  }).students.find(item => item.platform === 'Telegram');

  assert.equal(student.scoreCorrectQuestions, 0);
  assert.equal(student.scoreTotalQuestions, 0);
  assert.equal(student.exerciseScorePercent, null);
});

test('Telegram latest-answer progress reports whether grading has completed', () => {
  const progress = listDashboardStudentProgress({
    ...sampleData,
    lessons: {
      grade_3_secondary: {
        name: 'Third Secondary',
        lessons: [{ id: 'lesson_1', title: 'Lesson One' }]
      }
    },
    telegramProgress: {
      'telegram:-100123:44': {
        name: 'Telegram learner',
        grade: 'grade_3_secondary',
        currentLessonIndex: 0,
        currentLessonId: 'lesson_1',
        status: 'awaiting_task',
        lastTaskSubmission: {
          grade: 'grade_3_secondary',
          lessonId: 'lesson_1',
          text: 'Student answer',
          submittedAt: '2026-11-07T10:30:00.000Z'
        }
      },
      'telegram:-100123:45': {
        name: 'Another learner',
        grade: 'grade_3_secondary',
        currentLessonIndex: 0,
        currentLessonId: 'lesson_1',
        status: 'awaiting_reattempt',
        lastTaskSubmission: {
          grade: 'grade_3_secondary',
          lessonId: 'lesson_1',
          text: 'Student answer checked by prior bot version',
          submittedAt: '2026-11-07T10:30:00.000Z'
        }
      }
    }
  });

  const student = progress.students.find(item => item.platform === 'Telegram');
  assert.equal(student.lastTaskSubmission.checked, false);
  assert.equal(student.lastTaskSubmission.checkedAt, null);
  const previouslyChecked = progress.students.find(item => item.name === 'Another learner');
  assert.equal(previouslyChecked.lastTaskSubmission.checked, true);
});

test('dashboard queues validated lesson skips for both platforms and exposes queue state', async t => {
  const directory = fs.mkdtempSync(path.join(process.cwd(), '.dashboard-skip-api-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const firstVideoFile = path.join(directory, 'lesson_1.mp4');
  const videoFile = path.join(directory, 'lesson_2.mp4');
  const videoOnlyFile = path.join(directory, 'lesson_3.mp4');
  const spineVideoFile = path.join(directory, 'spine_lesson.mp4');
  const literatureVideoFile = path.join(directory, 'literature_lesson.mp4');
  const lessonsFile = path.join(directory, 'lessons.json');
  const whatsappQueueFile = path.join(directory, 'whatsapp-skip.json');
  const telegramQueueFile = path.join(directory, 'telegram-skip.json');
  const telegramProgressFile = path.join(directory, 'telegram-progress.json');
  const telegramMediaActivityFile = path.join(directory, 'telegram-media.json');
  const agentStatusFile = path.join(directory, 'agent_status.json');
  fs.writeFileSync(firstVideoFile, 'video 1');
  fs.writeFileSync(videoFile, 'video');
  fs.writeFileSync(videoOnlyFile, 'video only');
  fs.writeFileSync(spineVideoFile, 'spine video');
  fs.writeFileSync(literatureVideoFile, 'literature video');
  fs.writeFileSync(agentStatusFile, JSON.stringify({
    connectionState: 'connected',
    updatedAt: new Date().toISOString()
  }));
  const data = {
    ...sampleData,
    lessons: {
      grade_3_secondary: {
        name: 'Third Secondary',
        lessons: [
          {
            id: 'lesson_1',
            title: 'Lesson One',
            videoFile: firstVideoFile,
            taskMessage: 'Answer question one.',
            answerKey: ['Answer one']
          },
          {
            id: 'lesson_2',
            title: 'Lesson Two',
            videoFile,
            taskMessage: 'Answer this question.',
            answerKey: ['Correct answer']
          },
          {
            id: 'lesson_3',
            title: 'Video-only lesson',
            videoFile: videoOnlyFile,
            hasExercise: false
          }
        ],
        standaloneLessons: [{
          id: 'lesson_spine_1',
          title: 'SPINE lesson',
          videoFile: spineVideoFile,
          taskMessage: 'Answer the SPINE question.',
          answerKey: ['SPINE answer']
        }],
        collections: {
          treasure_island: {
            title: 'Treasure Island',
            lessons: [{
              id: 'lesson_literature_1',
              title: 'Treasure Island lesson',
              videoFile: literatureVideoFile,
              taskMessage: 'Answer the literature question.',
              answerKey: ['Literature answer']
            }]
          }
        }
      }
    },
    progress: {
      '1001@s.whatsapp.net': {
        grade: 'grade_3_secondary',
        currentLessonIndex: 0,
        currentLessonId: 'lesson_1',
        status: 'awaiting_task'
      }
    },
    telegramProgress: {
      'telegram:-100123:44': {
        grade: 'grade_3_secondary',
        currentLessonIndex: 0,
        currentLessonId: 'lesson_1',
        status: 'awaiting_task',
        telegramChatId: '-100123',
        telegramUserId: 44
      }
    }
  };
  fs.writeFileSync(telegramProgressFile, JSON.stringify(data.telegramProgress));
  fs.writeFileSync(lessonsFile, JSON.stringify(data.lessons));
  const server = createAdminDashboardServer({
    readData: () => data,
    agentStatusFile,
    lessonsFile,
    telegramProgressFile,
    telegramAgentMediaActivityFile: telegramMediaActivityFile,
    whatsappLessonSkipRequestsFile: whatsappQueueFile,
    telegramLessonSkipRequestsFile: telegramQueueFile
  });
  t.after(() => new Promise(resolve => server.close(resolve)));

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const postSkip = (platform, jid, currentLessonId = 'lesson_1', includeOrigin = true) =>
    fetch(`${origin}/api/admin/progress/skip-lesson`, {
      method: 'POST',
      headers: {
        ...(includeOrigin ? { Origin: origin } : {}),
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ platform, jid, currentLessonId })
    });

  const denied = await postSkip('WhatsApp', '1001@s.whatsapp.net', 'lesson_1', false);
  assert.equal(denied.status, 403);
  assert.equal(fs.existsSync(whatsappQueueFile), false);

  const whatsappResponse = await postSkip('WhatsApp', '1001@s.whatsapp.net');
  assert.equal(whatsappResponse.status, 202);
  assert.equal((await whatsappResponse.json()).status, 'queued');
  assert.equal(JSON.parse(fs.readFileSync(whatsappQueueFile, 'utf8'))[0].nextLessonId, 'lesson_2');

  const noPrivateChatSkip = await postSkip('Telegram', 'telegram:-100123:44');
  assert.equal(noPrivateChatSkip.status, 409);
  assert.match((await noPrivateChatSkip.json()).error, /start a private chat/);
  assert.equal(fs.existsSync(telegramQueueFile), false);
  data.telegramProgress['telegram:-100123:44'].telegramPrivateChatId = '44';
  fs.writeFileSync(telegramProgressFile, JSON.stringify(data.telegramProgress));

  const telegramResponse = await postSkip('Telegram', 'telegram:-100123:44');
  assert.equal(telegramResponse.status, 202);
  assert.equal((await telegramResponse.json()).status, 'queued');
  assert.equal(JSON.parse(fs.readFileSync(telegramQueueFile, 'utf8'))[0].chatId, '-100123');

  const progressResponse = await fetch(`${origin}/api/admin/progress`);
  assert.equal(progressResponse.status, 200);
  const progress = await progressResponse.json();
  assert.equal(progress.students.find(student => student.platform === 'WhatsApp').skipRequest.status, 'queued');
  assert.equal(progress.students.find(student => student.platform === 'Telegram').skipRequest.status, 'queued');
  const whatsappProgressResponse = await fetch(
    `${origin}/api/admin/progress?platform=whatsapp&timeZone=UTC`
  );
  assert.equal(whatsappProgressResponse.status, 200);
  const whatsappProgress = await whatsappProgressResponse.json();
  assert.deepEqual(whatsappProgress.students.map(student => student.platform), ['WhatsApp']);
  assert.equal('insights' in whatsappProgress, false);
  const invalidPlatformResponse = await fetch(
    `${origin}/api/admin/progress?platform=unknown`
  );
  assert.equal(invalidPlatformResponse.status, 400);
  const telegramSkipRequest = JSON.parse(fs.readFileSync(telegramQueueFile, 'utf8'))[0];
  new LessonSkipQueue(telegramQueueFile).complete(telegramSkipRequest.id, 'sent');

  const telegramProgressResponse = await fetch(`${origin}/api/admin/telegram-progress?timeZone=UTC`);
  assert.equal(telegramProgressResponse.status, 200);
  const telegramStudents = await telegramProgressResponse.json();
  const telegramStudent = telegramStudents.students[0];
  assert.deepEqual(telegramStudent.availableLessons.map(lesson => lesson.track), [
    'grammar',
    'grammar',
    'grammar',
    'spine',
    'literature'
  ]);
  assert.equal(telegramStudent.availableLessons[2].id, 'lesson_3');
  assert.equal(telegramStudent.availableLessons[3].selectionKey, 'spine:standalone:lesson_spine_1');
  assert.equal(telegramStudent.availableLessons[4].selectionKey,
    'literature:treasure_island:lesson_literature_1');
  delete data.telegramProgress['telegram:-100123:44'].telegramPrivateChatId;
  fs.writeFileSync(telegramProgressFile, JSON.stringify(data.telegramProgress));
  const noPrivateChatSend = await fetch(`${origin}/api/admin/progress/send-lesson`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jid: telegramStudent.jid,
      currentLessonId: telegramStudent.currentLessonId,
      lessonId: 'lesson_literature_1',
      track: 'literature',
      collectionId: 'treasure_island'
    })
  });
  assert.equal(noPrivateChatSend.status, 409);
  assert.match((await noPrivateChatSend.json()).error, /start a private chat/);
  data.telegramProgress['telegram:-100123:44'].telegramPrivateChatId = '44';
  fs.writeFileSync(telegramProgressFile, JSON.stringify(data.telegramProgress));
  const sendLessonResponse = await fetch(`${origin}/api/admin/progress/send-lesson`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jid: telegramStudent.jid,
      currentLessonId: telegramStudent.currentLessonId,
      lessonId: 'lesson_literature_1',
      track: 'literature',
      collectionId: 'treasure_island'
    })
  });
  assert.equal(sendLessonResponse.status, 202);
  assert.equal((await sendLessonResponse.json()).lessonId, 'lesson_literature_1');
  const queuedLesson = JSON.parse(fs.readFileSync(telegramQueueFile, 'utf8'))
    .find(request => request.requestType === 'send_lesson');
  assert.equal(queuedLesson.nextLessonId, 'lesson_literature_1');
  assert.equal(queuedLesson.track, 'literature');
  assert.equal(queuedLesson.collectionId, 'treasure_island');
  writeAgentMediaActivity({
    id: 'telegram-lesson-upload',
    platform: 'Telegram',
    mediaType: 'video',
    studentKey: telegramStudent.jid,
    lessonId: 'lesson_literature_1',
    status: 'uploading',
    loaded: 512,
    total: 1024,
    percent: 50,
    updatedAt: new Date(Date.parse(queuedLesson.createdAt) + 1).toISOString()
  }, telegramMediaActivityFile);
  const sendStatusResponse = await fetch(`${origin}/api/admin/telegram-progress?timeZone=UTC`);
  const sendStatus = await sendStatusResponse.json();
  assert.equal(sendStatus.students[0].sendLessonRequest.status, 'queued');
  assert.deepEqual(sendStatus.students[0].sendLessonRequest.progress, {
    status: 'uploading',
    percent: 50,
    loaded: 512,
    total: 1024
  });
  const conflictingSkip = await postSkip('Telegram', 'telegram:-100123:44');
  assert.equal(conflictingSkip.status, 409);

  const firstLessonStudentKey = 'telegram:-100123:45';
  data.telegramProgress[firstLessonStudentKey] = {
    name: 'New Telegram learner',
    grade: 'grade_3_secondary',
    status: 'awaiting_content',
    telegramChatId: '-100123',
    telegramUserId: 45,
    telegramPrivateChatId: '45'
  };
  fs.writeFileSync(telegramProgressFile, JSON.stringify(data.telegramProgress));
  const firstLessonResponse = await fetch(`${origin}/api/admin/progress/send-lesson`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jid: firstLessonStudentKey,
      currentLessonId: '',
      lessonId: 'lesson_1',
      track: 'grammar',
      collectionId: null
    })
  });
  assert.equal(firstLessonResponse.status, 202);
  const firstLessonRequest = JSON.parse(fs.readFileSync(telegramQueueFile, 'utf8'))
    .find(request => request.studentKey === firstLessonStudentKey);
  assert.equal(firstLessonRequest.currentLessonId, '');
  assert.equal(firstLessonRequest.nextLessonId, 'lesson_1');

  data.progress['1001@s.whatsapp.net'].currentLessonId = 'lesson_2';
  data.progress['1001@s.whatsapp.net'].currentLessonIndex = 1;
  const stale = await postSkip('WhatsApp', '1001@s.whatsapp.net');
  assert.equal(stale.status, 409);
});

test('recent agent message feed combines direct chats chronologically and resolves linked LID names', () => {
  const messages = listRecentAgentMessages({
    history: {
      '1001@s.whatsapp.net': [
        { role: 'agent', text: 'Recent response', timestamp: 1_700_000_040 }
      ],
      '1006@lid': [
        { role: 'client', text: 'Hello from a linked chat', timestamp: 1_700_000_050 },
        { role: 'agent', text: 'Hello back', timestamp: 1_700_000_060 }
      ],
      '1007@g.us': [{ role: 'client', text: 'Ignore group', timestamp: 1_700_000_070 }]
    },
    contacts: {
      ...sampleData.contacts,
      '1006@lid': {
        phoneJid: '1006@s.whatsapp.net',
        name: 'Amina'
      },
      '1001@s.whatsapp.net': { name: 'Ali' }
    }
  }, 3);

  assert.deepEqual(messages.map(({ name, role, text, phoneNumber }) => ({
    name,
    role,
    text,
    phoneNumber
  })), [
    { name: 'Ali', role: 'agent', text: 'Recent response', phoneNumber: '1001' },
    { name: 'Amina', role: 'client', text: 'Hello from a linked chat', phoneNumber: '1006' },
    { name: 'Amina', role: 'agent', text: 'Hello back', phoneNumber: '1006' }
  ]);
  assert.equal(listRecentAgentMessages(sampleData, 1).length, 1);
});

test('agent conversation API returns the latest saved incoming messages and replies', async () => {
  const server = createAdminDashboardServer({ readData: () => sampleData });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const response = await fetch(`${origin}/api/admin/agent-conversation?limit=10`);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.ok(result.messages.some(message =>
      message.role === 'client' && message.text === 'I need help with grammar'));
    assert.ok(result.messages.some(message =>
      message.role === 'agent' && message.text === 'We can practice together.'));

    const invalidLimit = await fetch(`${origin}/api/admin/agent-conversation?limit=201`);
    assert.equal(invalidLimit.status, 400);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('overview gender statistics count only saved Es phone-book contacts', () => {
  assert.deepEqual(getDashboardOverview({
    ...sampleData,
    genderOverrides: { '1001': 'female' }
  }, 1_700_000_500), {
    totalChats: 2,
    activeToday: 2,
    handledChats: 1,
    esContacts: 1,
    permanentHistoryContacts: 3,
    genderStatistics: {
      female: 1,
      male: 0,
      unknown: 0,
      manual: 1,
      inferred: 0,
      total: 1
    },
    weeklyChatActivity: {
      timeZone: 'UTC',
      days: [
        { date: '2023-11-08', day: 'Wed', chats: 0, newChats: 0, telegramActiveStudents: 0 },
        { date: '2023-11-09', day: 'Thu', chats: 0, newChats: 0, telegramActiveStudents: 0 },
        { date: '2023-11-10', day: 'Fri', chats: 0, newChats: 0, telegramActiveStudents: 0 },
        { date: '2023-11-11', day: 'Sat', chats: 0, newChats: 0, telegramActiveStudents: 0 },
        { date: '2023-11-12', day: 'Sun', chats: 0, newChats: 0, telegramActiveStudents: 0 },
        { date: '2023-11-13', day: 'Mon', chats: 0, newChats: 0, telegramActiveStudents: 0 },
        { date: '2023-11-14', day: 'Tue', chats: 2, newChats: 2, telegramActiveStudents: 0 }
      ]
    },
    studentsWithProgress: 1,
    awaitingTask: 1,
    awaitingReattempt: 0,
    completed: 0,
    telegramStudents: 0,
    telegramJoinedToday: 0,
    telegramJoinedLast7Days: 0,
    telegramDailyJoins: [
      { date: '2023-11-08', students: 0 },
      { date: '2023-11-09', students: 0 },
      { date: '2023-11-10', students: 0 },
      { date: '2023-11-11', students: 0 },
      { date: '2023-11-12', students: 0 },
      { date: '2023-11-13', students: 0 },
      { date: '2023-11-14', students: 0 }
    ],
    configuredLessons: 1
  });
});

test('overview and student progress report Telegram learner joins and lesson activity', () => {
  const now = Date.parse('2026-10-16T12:00:00.000Z');
  const nowSeconds = Math.floor(now / 1000);
  const day = 24 * 60 * 60 * 1000;
  const data = {
    ...sampleData,
    telegramProgress: {
      'telegram:-100123:41': {
        name: 'Amina Telegram',
        telegramChatId: '-100123',
        telegramUserId: 41,
        grade: 'grade_3_secondary',
        currentLessonIndex: 0,
        currentLessonId: 'lesson_1',
        status: 'awaiting_task',
        joinedAt: new Date(now).toISOString(),
        groupJoinedAt: new Date(now).toISOString(),
        groupMembershipStatus: 'member',
        deliveredAt: new Date(now).toISOString(),
        lastActivityAt: new Date(now).toISOString(),
        submissionsReceived: 2,
        lessonsCompleted: 1,
        lessonCompletionTimestamps: [
          new Date(now).toISOString(),
          '2026-10-15T21:00:00.000Z',
          '2026-10-15T20:59:59.999Z',
          new Date(now + 1000).toISOString()
        ],
        telegramLessonTracks: {
          spine: { lessonCompletionTimestamps: [new Date(now).toISOString()] }
        },
        activityTimestamps: [
          new Date(now - day).toISOString(),
          new Date(now).toISOString()
        ]
      },
      'telegram:-100123:42': {
        name: 'Musa Telegram',
        grade: 'grade_3_secondary',
        currentLessonIndex: 0,
        currentLessonId: 'lesson_1',
        status: 'awaiting_reattempt',
        groupJoinedAt: new Date(now - day).toISOString(),
        groupMembershipStatus: 'left',
        groupLeftAt: new Date(now - day / 2).toISOString(),
        deliveredAt: new Date(now - day).toISOString(),
        submissionsReceived: 1,
        lessonCompletionTimestamps: [new Date(now - 1000).toISOString()]
      }
    },
    telegramGroupRosterIsFresh: true,
    telegramGroupRoster: [
      { userId: '41', joinedAt: new Date(now).toISOString() },
      { userId: '50', joinedAt: new Date(now - 30 * 60 * 1000).toISOString() },
      { userId: '51', joinedAt: new Date(now - 60 * 60 * 1000).toISOString() },
      { userId: '52', joinedAt: new Date(now + 1000).toISOString() }
    ]
  };

  const overview = getDashboardOverview(data, nowSeconds, 'Africa/Mogadishu');
  assert.equal(overview.studentsWithProgress, 3);
  assert.equal(overview.awaitingTask, 2);
  assert.equal(overview.awaitingReattempt, 1);
  assert.equal(overview.telegramStudents, 2);
  assert.equal(overview.telegramJoinedToday, 3);
  assert.equal(overview.telegramJoinedLast7Days, 4);
  assert.equal(overview.telegramDailyJoins.at(-1).students, 3);
  assert.equal(overview.telegramDailyJoins.at(-2).students, 1);

  const staleOverview = getDashboardOverview(
    { ...data, telegramGroupRosterIsFresh: false },
    nowSeconds,
    'Africa/Mogadishu'
  );
  assert.equal(staleOverview.telegramJoinedToday, 1);
  const staleProgress = listDashboardStudentProgress(
    { ...data, telegramGroupRosterIsFresh: false },
    nowSeconds,
    'Africa/Mogadishu'
  );
  assert.equal(staleProgress.insights.telegramEnrollment.joinedToday, 1);

  const progress = listDashboardStudentProgress(data, nowSeconds, 'Africa/Mogadishu');
  assert.equal(progress.total, 3);
  const telegram = progress.students.filter(student => student.platform === 'Telegram');
  assert.deepEqual(telegram.map(student => student.name).sort(), ['Amina Telegram', 'Musa Telegram']);
  const amina = telegram.find(student => student.name === 'Amina Telegram');
  assert.equal(amina.totalIncomingMessages, 2);
  assert.equal(amina.incomingMessagesLast7Days, 2);
  assert.equal(amina.activeDaysLast30Days, 2);
  assert.equal(amina.lessonsCompleted, 1);
  assert.equal(amina.groupMembershipStatus, 'member');
  assert.equal(amina.groupLeftAt, null);
  assert.equal(progress.insights.engagementTrend.at(-1).telegramActiveStudents, 1);
  assert.equal(progress.insights.engagementTrend.at(-2).telegramActiveStudents, 2);
  assert.equal(progress.insights.telegramEnrollment.joinedToday, 3);
  assert.equal(progress.insights.telegramEnrollment.joinedLast7Days, 4);
  assert.equal(progress.insights.telegramEnrollment.lessonsCompletedToday, 3);
  assert.equal(progress.insights.engagementTrend.at(-1).activeStudents, 1);
  const musa = telegram.find(student => student.name === 'Musa Telegram');
  assert.equal(musa.joinedAt, new Date(now - day).toISOString());
  assert.equal(musa.groupMembershipStatus, 'left');
  assert.equal(musa.groupLeftAt, new Date(now - day / 2).toISOString());
  assert.equal(musa.incomingMessagesLast7Days, 1);
});

test('lesson participation counts unique Telegram learners across all tracks', () => {
  const grade = 'grade_3_secondary';
  const progress = listDashboardStudentProgress({
    ...sampleData,
    lessons: {
      [grade]: {
        name: 'Third Secondary',
        lessons: [
          { id: 'lesson_1', title: 'Lesson One' },
          { id: 'lesson_2', title: 'Lesson Two' },
          { id: 'lesson_3', title: 'Lesson Three' }
        ],
        standaloneLessons: [
          { id: 'spine_1', title: 'SPINE One' },
          { id: 'spine_2', title: 'SPINE Two' }
        ],
        collections: {
          treasure_island: {
            lessons: [
              { id: 'literature_1', title: 'Literature One' },
              { id: 'literature_2', title: 'Literature Two' }
            ]
          }
        }
      }
    },
    telegramProgress: {
      'telegram:-100:11': {
        telegramUserId: 11,
        grade,
        lessonHistory: ['lesson_1', 'lesson_2'],
        currentLessonId: 'lesson_2',
        currentLessonIndex: 1,
        status: 'awaiting_task',
        lessonCompletionCounts: { lesson_1: 1 },
        telegramLessonTracks: {
          spine: {
            completedLessonIds: ['spine_1'],
            activeLessonId: 'spine_2',
            status: 'awaiting_task'
          },
          literature: {
            completedLessonIds: ['literature_1'],
            activeLessonId: 'literature_2',
            status: 'awaiting_task'
          }
        }
      },
      'telegram:-101:11': {
        telegramUserId: 11,
        grade,
        lessonHistory: ['lesson_1'],
        currentLessonId: 'lesson_1',
        status: 'awaiting_task',
        lessonCompletionCounts: { lesson_1: 1 }
      },
      'telegram:-100:12': {
        telegramUserId: 12,
        grade,
        currentLessonId: 'lesson_2',
        currentLessonIndex: 1,
        status: 'awaiting_reattempt',
        lessonCompletionCounts: { lesson_1: 2 },
        telegramLessonTracks: {
          spine: {
            activeLessonId: 'spine_1',
            status: 'awaiting_reattempt'
          },
          literature: {
            activeLessonId: 'literature_1',
            status: 'awaiting_task'
          }
        }
      },
      'telegram:-100:13': {
        telegramUserId: 13,
        grade,
        currentLessonId: 'lesson_1',
        status: 'awaiting_task',
        telegramLessonTracks: {
          literature: {
            activeLessonId: 'literature_2',
            status: 'awaiting_task'
          }
        }
      }
    }
  });

  assert.deepEqual(progress.insights.lessonParticipationByGrade, [{
    gradeKey: grade,
    gradeName: 'Third Secondary',
    tracks: [
      {
        track: 'grammar',
        trackName: 'Grammar',
        lessons: [
          {
            id: 'lesson_1',
            title: 'Lesson One',
            studentsReached: 3,
            studentsCompleted: 2,
            studentsInProgress: 2,
            dropFromPrevious: null
          },
          {
            id: 'lesson_2',
            title: 'Lesson Two',
            studentsReached: 2,
            studentsCompleted: 0,
            studentsInProgress: 2,
            dropFromPrevious: 1
          },
          {
            id: 'lesson_3',
            title: 'Lesson Three',
            studentsReached: 0,
            studentsCompleted: 0,
            studentsInProgress: 0,
            dropFromPrevious: 2
          }
        ]
      },
      {
        track: 'spine',
        trackName: 'SPINE',
        lessons: [
          {
            id: 'spine_1',
            title: 'SPINE One',
            studentsReached: 2,
            studentsCompleted: 1,
            studentsInProgress: 1,
            dropFromPrevious: null
          },
          {
            id: 'spine_2',
            title: 'SPINE Two',
            studentsReached: 1,
            studentsCompleted: 0,
            studentsInProgress: 1,
            dropFromPrevious: 1
          }
        ]
      },
      {
        track: 'literature',
        trackName: 'Literature',
        lessons: [
          {
            id: 'literature_1',
            title: 'Literature One',
            studentsReached: 3,
            studentsCompleted: 1,
            studentsInProgress: 1,
            dropFromPrevious: null
          },
          {
            id: 'literature_2',
            title: 'Literature Two',
            studentsReached: 2,
            studentsCompleted: 0,
            studentsInProgress: 2,
            dropFromPrevious: 1
          }
        ]
      }
    ]
  }]);
});

test('overview counts rejoin events by day without double-counting duplicate updates', () => {
  const now = Date.parse('2026-10-16T12:00:00.000Z');
  const day = 24 * 60 * 60 * 1000;
  const overview = getDashboardOverview({
    ...sampleData,
    telegramProgress: {
      'telegram:-100123:61': {
        telegramUserId: 61,
        telegramChatId: '-100123',
        groupJoinedAt: new Date(now - day).toISOString(),
        groupJoinTimestamps: [
          new Date(now).toISOString(),
          new Date(now + 60 * 60 * 1000).toISOString()
        ],
        groupMembershipStatus: 'member'
      },
      'telegram:-100123:62': {
        telegramUserId: 62,
        telegramChatId: '-100123',
        groupJoinedAt: new Date(now).toISOString()
      }
    }
  }, Math.floor(now / 1000), 'UTC');

  assert.equal(overview.telegramJoinedToday, 2);
  assert.equal(overview.telegramJoinedLast7Days, 3);
});

test('weekly dashboard activity counts distinct direct chats for the local calendar days', () => {
  const now = Date.parse('2026-10-16T12:00:00.000Z');
  const activity = getDashboardWeeklyChatActivity({
    ...sampleData,
    history: {
      '1001@s.whatsapp.net': [
        { role: 'client', text: 'Saturday one', timestamp: Date.parse('2026-10-10T09:00:00.000Z') },
        { role: 'client', text: 'Saturday again', timestamp: Date.parse('2026-10-10T10:00:00.000Z') },
        { role: 'client', text: 'Friday', timestamp: Date.parse('2026-10-16T11:00:00.000Z') }
      ],
      '1002@s.whatsapp.net': [
        { role: 'client', text: 'Saturday other chat', timestamp: Date.parse('2026-10-10T12:00:00.000Z') },
        { role: 'client', text: 'Monday', timestamp: Date.parse('2026-10-12T12:00:00.000Z') },
        { role: 'agent', text: 'Agent reply', timestamp: Date.parse('2026-10-13T12:00:00.000Z') }
      ],
      '1003@g.us': [
        { role: 'client', text: 'Group', timestamp: Date.parse('2026-10-16T11:00:00.000Z') }
      ]
    }
  }, 'UTC', now);

  assert.deepEqual(activity, {
    timeZone: 'UTC',
    days: [
      { date: '2026-10-10', day: 'Sat', chats: 2, newChats: 2, telegramActiveStudents: 0, telegramJoins: 0 },
      { date: '2026-10-11', day: 'Sun', chats: 0, newChats: 0, telegramActiveStudents: 0, telegramJoins: 0 },
      { date: '2026-10-12', day: 'Mon', chats: 1, newChats: 0, telegramActiveStudents: 0, telegramJoins: 0 },
      { date: '2026-10-13', day: 'Tue', chats: 0, newChats: 0, telegramActiveStudents: 0, telegramJoins: 0 },
      { date: '2026-10-14', day: 'Wed', chats: 0, newChats: 0, telegramActiveStudents: 0, telegramJoins: 0 },
      { date: '2026-10-15', day: 'Thu', chats: 0, newChats: 0, telegramActiveStudents: 0, telegramJoins: 0 },
      { date: '2026-10-16', day: 'Fri', chats: 1, newChats: 0, telegramActiveStudents: 0, telegramJoins: 0 }
    ]
  });
});

test('weekly dashboard activity can browse an earlier seven-day calendar window', () => {
  const now = Date.parse('2026-10-16T12:00:00.000Z');
  const activity = getDashboardWeeklyChatActivity({
    ...sampleData,
    telegramProgress: {},
    history: {
      '1001@s.whatsapp.net': [
        { role: 'client', timestamp: Date.parse('2026-10-10T09:00:00.000Z') },
        { role: 'client', timestamp: Date.parse('2026-10-16T09:00:00.000Z') }
      ],
      '1002@s.whatsapp.net': [
        { role: 'client', timestamp: Date.parse('2026-10-12T09:00:00.000Z') }
      ]
    }
  }, 'UTC', now, '2026-10-12');

  assert.equal(activity.days.length, 7);
  assert.equal(activity.days[0].date, '2026-10-06');
  assert.equal(activity.days.at(-1).date, '2026-10-12');
  assert.equal(activity.days.find(day => day.date === '2026-10-10').chats, 1);
  assert.equal(activity.days.find(day => day.date === '2026-10-12').chats, 1);
  assert.equal(activity.days.some(day => day.date === '2026-10-16'), false);
});

test('overview API validates and serves a historical weekly activity window', async () => {
  const server = createAdminDashboardServer({ readData: () => sampleData });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}/api/admin/overview`;
    const historicalResponse = await fetch(
      `${baseUrl}?timeZone=UTC&endDate=2020-01-30`
    );
    assert.equal(historicalResponse.status, 200);
    const overview = await historicalResponse.json();
    assert.equal(overview.weeklyChatActivity.days.at(-1).date, '2020-01-30');

    const invalidResponse = await fetch(
      `${baseUrl}?timeZone=UTC&endDate=2020-02-31`
    );
    assert.equal(invalidResponse.status, 400);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('weekly dashboard activity counts distinct Telegram learners per local calendar day', () => {
  const now = Date.parse('2026-10-16T12:00:00.000Z');
  const activity = getDashboardWeeklyChatActivity({
    ...sampleData,
    telegramProgress: {
      'telegram:-100123:41': {
        activityTimestamps: [
          '2026-10-10T09:00:00.000Z',
          '2026-10-10T10:00:00.000Z',
          '2026-10-12T12:00:00.000Z'
        ]
      },
      'telegram:-100123:42': {
        activityTimestamps: ['2026-10-10T11:00:00.000Z']
      },
      'telegram:-100123:43': {
        deliveredAt: '2026-10-15T12:00:00.000Z'
      },
      'telegram:-100123:44': {
        deliveredAt: '2026-10-09T12:00:00.000Z'
      },
      'telegram:-100123:45': {
        groupJoinedAt: '2026-10-10T09:00:00.000Z'
      },
      'telegram:-100123:46': {
        groupJoinedAt: '2026-10-10T23:30:00.000Z'
      },
      'telegram:-100123:47': {
        groupJoinedAt: '2026-10-11T00:30:00.000Z'
      }
    }
  }, 'UTC', now);

  assert.deepEqual(
    activity.days.map(day => day.telegramActiveStudents),
    [2, 0, 1, 0, 0, 1, 0]
  );
  assert.deepEqual(
    activity.days.map(day => day.telegramJoins),
    [2, 1, 0, 0, 0, 0, 0]
  );
});

test('weekly dashboard activity assigns Telegram joins to the requested local calendar day', () => {
  const activity = getDashboardWeeklyChatActivity({
    ...sampleData,
    telegramProgress: {
      'telegram:-100123:45': {
        groupJoinedAt: '2026-10-11T06:30:00.000Z'
      }
    }
  }, 'America/Los_Angeles', Date.parse('2026-10-16T12:00:00.000Z'));

  assert.equal(
    activity.days.find(day => day.date === '2026-10-10').telegramJoins,
    1
  );
  assert.equal(
    activity.days.find(day => day.date === '2026-10-11').telegramJoins,
    0
  );
});

test('weekly dashboard activity counts a returning chat once as new across linked phone and LID histories', () => {
  const now = Date.parse('2026-10-16T12:00:00.000Z');
  const activity = getDashboardWeeklyChatActivity({
    ...sampleData,
    contacts: {
      ...sampleData.contacts,
      '2001@s.whatsapp.net': { name: 'New student' },
      '9001@lid': { jid: '2001@s.whatsapp.net' },
      '2002@s.whatsapp.net': { name: 'Returning student' }
    },
    history: {
      '2001@s.whatsapp.net': [
        { role: 'client', text: 'Joined', timestamp: Date.parse('2026-10-10T10:00:00.000Z') }
      ],
      '9001@lid': [
        { role: 'client', text: 'Returned', timestamp: Date.parse('2026-10-12T10:00:00.000Z') }
      ],
      '2002@s.whatsapp.net': [
        { role: 'client', text: 'Older conversation', timestamp: Date.parse('2026-10-03T10:00:00.000Z') },
        { role: 'client', text: 'Returned this week', timestamp: Date.parse('2026-10-15T10:00:00.000Z') }
      ]
    }
  }, 'UTC', now);

  assert.equal(activity.days[0].chats, 1);
  assert.equal(activity.days[0].newChats, 1);
  assert.equal(activity.days[2].chats, 1);
  assert.equal(activity.days[2].newChats, 0);
  assert.equal(activity.days[5].chats, 1);
  assert.equal(activity.days[5].newChats, 0);
});

test('weekly dashboard activity uses the requested timezone and rejects invalid zones', () => {
  const now = Date.parse('2026-10-11T01:00:00.000Z');
  const data = {
    ...sampleData,
    history: {
      '1001@s.whatsapp.net': [
        { role: 'client', text: 'Late message', timestamp: now }
      ]
    }
  };
  const losAngeles = getDashboardWeeklyChatActivity(data, 'America/Los_Angeles', now);
  assert.equal(losAngeles.days.at(-1).date, '2026-10-10');
  assert.equal(losAngeles.days.at(-1).day, 'Sat');
  assert.equal(losAngeles.days.at(-1).chats, 1);
  assert.equal(losAngeles.days.at(-1).newChats, 1);
  assert.throws(() => getDashboardWeeklyChatActivity(data, 'Not/A_Timezone', now), /timezone is invalid/);
});

test('chat search includes names and message text, excludes groups, and paginates', () => {
  const byMessage = listDashboardChats(sampleData, 'grammar');
  assert.equal(byMessage.total, 1);
  assert.equal(byMessage.chats[0].name, 'Ali');
  assert.equal(byMessage.chats[0].progress.lessonTitle, 'Lesson One');

  const page = listDashboardChats(sampleData, '', 1, 1);
  assert.equal(page.total, 2);
  assert.equal(page.chats.length, 1);
  assert.equal(page.chats[0].name, 'Ali');
});

test('chat list supports date ordering and read/unread sorting and filtering', () => {
  const readState = {
    '1001@s.whatsapp.net': 1_700_000_000_000,
    '1002@lid': 0
  };
  const oldestFirst = listDashboardChats(sampleData, '', 0, 30, {
    readState,
    sort: 'date-asc'
  });
  assert.deepEqual(oldestFirst.chats.map(chat => chat.jid), ['1001@s.whatsapp.net', '1002@lid']);
  assert.equal(oldestFirst.chats[0].unread, false);
  assert.equal(oldestFirst.chats[1].unread, true);

  const unreadFirst = listDashboardChats(sampleData, '', 0, 30, {
    readState,
    sort: 'unread-first'
  });
  assert.equal(unreadFirst.chats[0].jid, '1002@lid');
  assert.deepEqual(listDashboardChats(sampleData, '', 0, 30, {
    readState,
    readFilter: 'unread'
  }).chats.map(chat => chat.jid), ['1002@lid']);
  assert.deepEqual(listDashboardChats(sampleData, '', 0, 30, {
    readState,
    readFilter: 'read'
  }).chats.map(chat => chat.jid), ['1001@s.whatsapp.net']);
});

test('student progress shows incoming-message volume and frequency across linked WhatsApp IDs', () => {
  const now = Date.UTC(2026, 9, 16, 12);
  const result = listDashboardStudentProgress({
    ...sampleData,
    contacts: {
      ...sampleData.contacts,
      '1001@lid': {
        jid: '1001@s.whatsapp.net',
        phoneJid: '1001@s.whatsapp.net',
        name: 'Ali LID'
      }
    },
    history: {
      ...sampleData.history,
      '1001@lid': [
        { role: 'client', text: 'Recent question', timestamp: now / 1000 - 2 * 24 * 60 * 60 },
        { role: 'client', text: 'Another question', timestamp: now / 1000 - 6 * 24 * 60 * 60 },
        { role: 'agent', text: 'Reply', timestamp: now / 1000 - 24 * 60 * 60 }
      ],
      '1001@s.whatsapp.net': [
        { role: 'client', text: 'Older question', timestamp: now / 1000 - 15 * 24 * 60 * 60 },
        { role: 'client', text: 'Old question', timestamp: now / 1000 - 40 * 24 * 60 * 60 }
      ]
    }
  }, now);

  assert.equal(result.total, 1);
  assert.equal(result.students[0].jid, '1001@s.whatsapp.net');
  assert.equal(result.students[0].lastStudentActivityAt, now - 2 * 24 * 60 * 60 * 1000);
  assert.equal(result.students[0].totalIncomingMessages, 4);
  assert.equal(result.students[0].incomingMessagesLast7Days, 2);
  assert.equal(result.students[0].incomingMessagesLast30Days, 3);
  assert.equal(result.students[0].activeDaysLast30Days, 3);
});

test('student progress insights show calendar-day engagement and stale lesson follow-ups', () => {
  const now = Date.UTC(2026, 9, 16, 12);
  const day = 24 * 60 * 60 * 1000;
  const data = {
    ...sampleData,
    contacts: {
      ...sampleData.contacts,
      '1001@lid': {
        jid: '1001@s.whatsapp.net',
        phoneJid: '1001@s.whatsapp.net',
        name: 'Ali LID'
      },
      '2001@s.whatsapp.net': { name: 'Needs support' },
      '2002@s.whatsapp.net': { name: 'Recently delivered' },
      '2003@s.whatsapp.net': { name: 'Recently replied' }
    },
    progress: {
      ...sampleData.progress,
      '2001@s.whatsapp.net': {
        grade: 'grade_3_secondary',
        currentLessonIndex: 0,
        status: 'awaiting_task',
        deliveredAt: new Date(now - 9 * day).toISOString()
      },
      '2002@s.whatsapp.net': {
        grade: 'grade_3_secondary',
        currentLessonIndex: 0,
        status: 'awaiting_task',
        deliveredAt: new Date(now - 6 * day).toISOString()
      },
      '2003@s.whatsapp.net': {
        grade: 'grade_3_secondary',
        currentLessonIndex: 0,
        status: 'awaiting_reattempt',
        deliveredAt: new Date(now - 10 * day).toISOString()
      }
    },
    history: {
      ...sampleData.history,
      '1001@lid': [
        { role: 'client', text: 'Yesterday', timestamp: (now - day) / 1000 },
        { role: 'client', text: 'Another message today', timestamp: now / 1000 }
      ],
      '2003@s.whatsapp.net': [
        { role: 'client', text: 'I tried again', timestamp: (now - 5 * day) / 1000 }
      ]
    }
  };
  const result = listDashboardStudentProgress(data, now, 'UTC');

  assert.equal(result.insights.activeStudentsLast7Days, 2);
  const today = result.insights.engagementTrend.at(-1);
  assert.deepEqual(today, {
    date: '2026-10-16',
    activeStudents: 1,
    telegramActiveStudents: 0,
    incomingMessages: 1
  });
  assert.deepEqual(result.insights.followUpStudents.map(student => ({
    jid: student.jid,
    daysSinceActivity: student.daysSinceActivity
  })), [{ jid: '2001@s.whatsapp.net', daysSinceActivity: 9 }]);

  const historical = listDashboardStudentProgress(
    data,
    now,
    'UTC',
    '2026-10-05',
    '2026-10-05'
  );
  assert.equal(historical.insights.engagementTrend[0].date, '2026-09-06');
  assert.equal(historical.insights.engagementTrend.at(-1).date, '2026-10-05');
  assert.equal(historical.insights.telegramEnrollment.dailyJoins[0].date, '2026-09-29');
  assert.equal(historical.insights.telegramEnrollment.dailyJoins.at(-1).date, '2026-10-05');
});

test('student progress deduplicates Telegram records by learner account', () => {
  const now = Date.UTC(2026, 9, 16, 12);
  const telegramProgress = {
    'telegram:-1001:10': {
      telegramChatId: '-1001',
      telegramUserId: '10',
      name: 'Learner',
      grade: 'grade_3_secondary',
      status: 'awaiting_task',
      groupJoinedAt: new Date(now - 3 * 24 * 60 * 60 * 1000).toISOString(),
      lastActivityAt: new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString()
    },
    'telegram:-1002:10': {
      telegramChatId: '-1002',
      telegramUserId: '10',
      name: 'Learner',
      grade: 'grade_2_secondary',
      status: 'awaiting_task',
      groupJoinedAt: new Date(now - 4 * 24 * 60 * 60 * 1000).toISOString(),
      lastActivityAt: new Date(now - 1 * 24 * 60 * 60 * 1000).toISOString()
    }
  };
  const result = listDashboardStudentProgress({
    ...sampleData,
    telegramProgress
  }, now, 'UTC');
  const telegramStudents = result.students.filter(student =>
    student.platform === 'Telegram');

  assert.equal(telegramStudents.length, 1);
  assert.equal(result.insights.telegramEnrollment.totalStudents, 1);
  assert.equal(telegramStudents[0].jid, 'telegram:-1002:10');
});

test('chat list and conversation show the manually selected contact gender', () => {
  const data = {
    ...sampleData,
    genderOverrides: { '1001': 'female' }
  };
  const chat = listDashboardChats(data).chats.find(item => item.jid === '1001@s.whatsapp.net');
  const conversation = getDashboardConversation(data, '1001@s.whatsapp.net');

  assert.deepEqual(chat.gender, { value: 'female', source: 'manual' });
  assert.deepEqual(conversation.gender, { value: 'female', source: 'manual' });
});

test('chat activity filter only includes chats active on or after the supplied cutoff', () => {
  const filtered = listDashboardChats(sampleData, '', 0, 30, {
    activeSince: 1_700_000_150_000
  });
  assert.equal(filtered.total, 1);
  assert.equal(filtered.chats[0].name, 'Sara');
});

test('handled chat filter returns direct chats ordered by their latest agent reply', () => {
  const data = {
    ...sampleData,
    history: {
      ...sampleData.history,
      '1001@s.whatsapp.net': [
        { role: 'agent', text: 'Older reply', timestamp: 1_700_000_100 },
        { role: 'client', text: 'Recent incoming message', timestamp: 1_700_000_500 }
      ],
      '1002@lid': [
        { role: 'client', text: 'Question', timestamp: 1_700_000_300 },
        { role: 'agent', text: 'Recent agent reply', timestamp: 1_700_000_400 }
      ],
      '1003@g.us': [
        { role: 'agent', text: 'Group reply', timestamp: 1_700_000_600 }
      ]
    }
  };
  const result = listDashboardChats(data, '', 0, 30, { handledOnly: true });

  assert.equal(result.total, 2);
  assert.equal(result.chats[0].jid, '1002@lid');
  assert.equal(result.chats[0].lastHandledAt, 1_700_000_400_000);
  assert.equal(result.chats[1].jid, '1001@s.whatsapp.net');
  assert.equal(result.chats[1].lastActivity, 1_700_000_500_000);
});

test('chats API validates the agent-handled filter and returns handled chats', async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-chats-api-test-'));
  const chatReadStateFile = path.join(temporaryDirectory, 'chat_read_state.json');
  fs.writeFileSync(chatReadStateFile, JSON.stringify({
    '1001@s.whatsapp.net': 1_700_000_000_000,
    '1002@lid': 0
  }));
  const server = createAdminDashboardServer({
    readData: () => sampleData,
    chatReadStateFile
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}/api/admin/chats`;
    const response = await fetch(`${baseUrl}?handled=1`);
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.total, 1);
    assert.equal(result.chats[0].jid, '1001@s.whatsapp.net');
    assert.equal(result.chats[0].lastHandledAt, 1_700_000_100_000);

    const invalidFilter = await fetch(`${baseUrl}?handled=true`);
    assert.equal(invalidFilter.status, 400);
    const combinedFilters = await fetch(`${baseUrl}?handled=1&active=24h`);
    assert.equal(combinedFilters.status, 400);
    const invalidSort = await fetch(`${baseUrl}?sort=unknown`);
    assert.equal(invalidSort.status, 400);
    const invalidReadFilter = await fetch(`${baseUrl}?read=unknown`);
    assert.equal(invalidReadFilter.status, 400);
    const unreadChats = await (await fetch(`${baseUrl}?read=unread&sort=unread-first`)).json();
    assert.deepEqual(unreadChats.chats.map(chat => chat.jid), ['1002@lid']);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('chat read API records the latest incoming message as read', async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-chat-read-test-'));
  const chatReadStateFile = path.join(temporaryDirectory, 'chat_read_state.json');
  const server = createAdminDashboardServer({
    readData: () => sampleData,
    chatReadStateFile
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const response = await fetch(`${baseUrl}/api/admin/chat-read`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jid: '1001@s.whatsapp.net' })
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      jid: '1001@s.whatsapp.net',
      lastIncomingAt: 1_700_000_000_000,
      unread: false
    });
    assert.equal(JSON.parse(fs.readFileSync(chatReadStateFile, 'utf8'))['1001@s.whatsapp.net'], 1_700_000_000_000);

    const invalid = await fetch(`${baseUrl}/api/admin/chat-read`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jid: '1003@g.us' })
    });
    assert.equal(invalid.status, 400);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('conversation detail returns recent messages and rejects non-direct chat IDs', () => {
  const conversation = getDashboardConversation(sampleData, '1001@s.whatsapp.net');
  assert.equal(conversation.name, 'Ali');
  assert.equal(conversation.messages.length, 2);
  assert.equal(getDashboardConversation(sampleData, '1003@g.us'), null);
  assert.equal(getDashboardConversation(sampleData, 'missing@s.whatsapp.net'), null);
});

test('conversation detail merges linked WhatsApp histories and pages older messages', () => {
  const phoneJid = '249000000030@s.whatsapp.net';
  const lidJid = '100000000000030@lid';
  const data = {
    ...sampleData,
    history: {
      ...sampleData.history,
      [phoneJid]: [
        { id: 'first', role: 'client', text: 'First question', timestamp: 1_700_000_000_000 },
        { id: 'reply', role: 'agent', text: 'First answer', timestamp: 1_700_000_001_000 }
      ],
      [lidJid]: [
        { id: 'reply', role: 'agent', text: 'First answer', timestamp: 1_700_000_001_000 },
        { id: 'latest', role: 'client', text: 'Follow-up question', timestamp: 1_700_000_002_000 }
      ]
    },
    contacts: {
      ...sampleData.contacts,
      [phoneJid]: { jid: phoneJid, phoneJid, name: 'Linked student', isEs: true },
      [lidJid]: { jid: lidJid, phoneJid, name: 'Linked student', isEs: true }
    }
  };

  const latestPage = getDashboardConversation(data, lidJid, 0, 2);
  assert.equal(latestPage.totalMessages, 3);
  assert.equal(latestPage.hasMore, true);
  assert.deepEqual(latestPage.messages.map(message => message.text), [
    'First answer',
    'Follow-up question'
  ]);

  const earlierPage = getDashboardConversation(data, lidJid, 2, 2);
  assert.equal(earlierPage.hasMore, false);
  assert.deepEqual(earlierPage.messages.map(message => message.text), ['First question']);
});

test('dashboard exposes WhatsApp presence and queues subscriptions for an opened chat', async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-whatsapp-presence-'));
  const presenceFile = path.join(temporaryDirectory, 'presence.json');
  const presenceRequestsFile = path.join(temporaryDirectory, 'presence-requests.json');
  const presenceManager = new WhatsAppPresenceManager({ presenceFile, requestsFile: presenceRequestsFile });
  presenceManager.recordPresenceUpdate({
    id: '1001@s.whatsapp.net',
    presences: {
      '1001@s.whatsapp.net': { lastKnownPresence: 'available' }
    }
  });
  const server = createAdminDashboardServer({
    readData: () => sampleData,
    whatsappPresenceFile: presenceFile,
    whatsappPresenceRequestsFile: presenceRequestsFile
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const chatsResponse = await fetch(`${baseUrl}/api/admin/chats?limit=10`);
    const chats = await chatsResponse.json();
    assert.equal(chats.chats.find(chat => chat.jid === '1001@s.whatsapp.net').presence.status, 'online');
    assert.equal(chats.chats.find(chat => chat.jid === '1002@lid').presence.status, 'unknown');

    const conversationResponse = await fetch(
      `${baseUrl}/api/admin/conversation?jid=${encodeURIComponent('1001@s.whatsapp.net')}`
    );
    const conversation = await conversationResponse.json();
    assert.equal(conversation.presence.status, 'online');

    const subscriptionResponse = await fetch(`${baseUrl}/api/admin/presence-subscribe`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jids: ['1001@s.whatsapp.net', '1002@lid'] })
    });
    assert.equal(subscriptionResponse.status, 202);
    assert.deepEqual(
      (await subscriptionResponse.json()).subscriptions.map(subscription => subscription.status),
      ['queued', 'queued']
    );
    assert.deepEqual(
      JSON.parse(fs.readFileSync(presenceRequestsFile, 'utf8')).map(request => request.jid),
      ['1001@s.whatsapp.net', '1002@lid']
    );

    const invalidSubscription = await fetch(`${baseUrl}/api/admin/presence-subscribe`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jids: ['1003@g.us'] })
    });
    assert.equal(invalidSubscription.status, 400);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('student activity counts incoming messages by local weekday and hour for the selected period', () => {
  const now = Date.UTC(2026, 9, 15, 12);
  const data = {
    ...sampleData,
    history: {
      ...sampleData.history,
      '1001@s.whatsapp.net': [
        { role: 'client', text: 'Morning', timestamp: Date.UTC(2026, 9, 15, 9) / 1000 },
        { role: 'client', text: 'Evening', timestamp: Date.UTC(2026, 9, 14, 23) / 1000 },
        { role: 'client', text: 'Older', timestamp: Date.UTC(2026, 7, 1, 12) / 1000 },
        { role: 'agent', text: 'Agent message', timestamp: Date.UTC(2026, 9, 15, 10) / 1000 },
        { role: 'client', text: 'Future', timestamp: Date.UTC(2026, 9, 16, 9) / 1000 }
      ]
    }
  };

  const recent = getDashboardStudentActivity(data, '1001@s.whatsapp.net', 30, 'America/New_York', now);
  assert.equal(recent.totalMessages, 2);
  assert.equal(recent.activeDays, 2);
  assert.equal(recent.timeZone, 'America/New_York');
  assert.equal(recent.hourlyTotals[5], 1);
  assert.equal(recent.hourlyTotals[19], 1);
  assert.equal(recent.hourlyTotals.reduce((total, count) => total + count, 0), 2);
  assert.equal(recent.weekdays.find(day => day.day === 'Thursday').hours[5], 1);
  assert.equal(recent.weekdays.find(day => day.day === 'Wednesday').hours[19], 1);

  const extended = getDashboardStudentActivity(data, '1001@s.whatsapp.net', 90, 'America/New_York', now);
  assert.equal(extended.totalMessages, 3);
  assert.equal(extended.activeDays, 3);
  assert.throws(
    () => getDashboardStudentActivity(data, '1001@s.whatsapp.net', 30, 'Invalid/Timezone', now),
    /timezone is invalid/
  );
  assert.equal(getDashboardStudentActivity(data, '1003@g.us', 30, 'UTC', now), null);
});

test('Telegram student activity returns timezone-aware daily counts and ignores out-of-range events', () => {
  const now = Date.UTC(2026, 9, 15, 12);
  const jid = 'telegram:-100123:44';
  const data = {
    telegramProgress: {
      [jid]: {
        activityTimestamps: [
          new Date(Date.UTC(2026, 9, 15, 1)).toISOString(),
          new Date(Date.UTC(2026, 9, 15, 4)).toISOString(),
          new Date(Date.UTC(2026, 9, 15, 4)).toISOString(),
          new Date(Date.UTC(2026, 9, 16, 3)).toISOString(),
          new Date(Date.UTC(2026, 8, 15, 12)).toISOString()
        ]
      }
    }
  };
  const activity = getDashboardStudentActivity(data, jid, 30, 'America/New_York', now);

  assert.equal(activity.totalMessages, 3);
  assert.equal(activity.activeDays, 2);
  assert.equal(activity.dailyActivity.length, 30);
  assert.equal(activity.dailyActivity.find(day => day.date === '2026-10-14').incoming, 1);
  assert.equal(activity.dailyActivity.find(day => day.date === '2026-10-15').incoming, 2);
  assert.equal(activity.dailyActivity.find(day => day.date === '2026-10-13').incoming, 0);
  assert.equal(getDashboardStudentActivity({ telegramProgress: {} }, jid, 30, 'UTC', now), null);
});

test('student activity can browse an earlier date range without counting newer messages', () => {
  const now = Date.UTC(2026, 9, 16, 12);
  const data = {
    ...sampleData,
    history: {
      ...sampleData.history,
      '1001@s.whatsapp.net': [
        { role: 'client', timestamp: Date.UTC(2026, 9, 10, 9) / 1000 },
        { role: 'agent', timestamp: Date.UTC(2026, 9, 10, 10) / 1000 },
        { role: 'client', timestamp: Date.UTC(2026, 9, 16, 9) / 1000 }
      ]
    }
  };
  const activity = getDashboardStudentActivity(
    data,
    '1001@s.whatsapp.net',
    30,
    'UTC',
    now,
    '2026-10-12'
  );

  assert.equal(activity.totalMessages, 1);
  assert.equal(activity.responseCount, 1);
  assert.equal(activity.dailyActivity[0].date, '2026-09-13');
  assert.equal(activity.dailyActivity.at(-1).date, '2026-10-12');
  assert.equal(activity.dailyActivity.find(day => day.date === '2026-10-10').incoming, 1);
  assert.equal(activity.dailyActivity.find(day => day.date === '2026-10-10').outgoing, 1);
});

test('student activity resolves phone-book contacts to LID history and handles contacts with no messages', () => {
  const now = Date.UTC(2026, 9, 15, 12);
  const phoneJid = '2001@s.whatsapp.net';
  const data = {
    ...sampleData,
    history: {
      '2001@lid': [
        { role: 'client', text: 'Question', timestamp: Date.UTC(2026, 9, 15, 9) / 1000 },
        { role: 'agent', text: 'Answer', timestamp: Date.UTC(2026, 9, 15, 10) / 1000 }
      ]
    },
    contacts: {
      [phoneJid]: { name: 'Student with LID history', isEs: true, savedInAddressBook: true },
      '2001@lid': { jid: phoneJid, name: 'Student with LID history', isEs: true }
    }
  };

  const activity = getDashboardStudentActivity(data, phoneJid, 30, 'UTC', now);
  assert.equal(activity.totalMessages, 1);
  assert.equal(activity.jid, phoneJid);
  assert.equal(activity.weekdays.find(day => day.day === 'Thursday').hours[9], 1);

  const noHistory = getDashboardStudentActivity({
    ...data,
    history: {},
    contacts: { [phoneJid]: { name: 'New Es student', isEs: true, savedInAddressBook: true } }
  }, phoneJid, 30, 'UTC', now);
  assert.equal(noHistory.totalMessages, 0);
  assert.equal(noHistory.activeDays, 0);
  assert.equal(noHistory.hourlyTotals.length, 24);
  assert.equal(noHistory.hourlyTotals.reduce((total, count) => total + count, 0), 0);
});

test('student activity API validates chat, range, and timezone', async () => {
  const server = createAdminDashboardServer({ readData: () => sampleData });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}/api/admin/student-activity`;
    const validQuery = new URLSearchParams({
      jid: '1001@s.whatsapp.net',
      days: '30',
      timeZone: 'Africa/Khartoum'
    });
    const validResponse = await fetch(`${baseUrl}?${validQuery}`);
    assert.equal(validResponse.status, 200);
    assert.equal((await validResponse.json()).timeZone, 'Africa/Khartoum');

    const historicalQuery = new URLSearchParams({
      jid: '1001@s.whatsapp.net',
      days: '30',
      timeZone: 'UTC',
      endDate: '2020-01-30'
    });
    const historicalResponse = await fetch(`${baseUrl}?${historicalQuery}`);
    assert.equal(historicalResponse.status, 200);
    assert.equal((await historicalResponse.json()).dailyActivity.at(-1).date, '2020-01-30');
    const invalidEndDate = await fetch(
      `${baseUrl}?jid=1001%40s.whatsapp.net&days=30&timeZone=UTC&endDate=2020-02-31`
    );
    assert.equal(invalidEndDate.status, 400);

    const invalidRange = await fetch(`${baseUrl}?jid=1001%40s.whatsapp.net&days=60&timeZone=UTC`);
    assert.equal(invalidRange.status, 400);
    const invalidTimezone = await fetch(`${baseUrl}?jid=1001%40s.whatsapp.net&days=30&timeZone=invalid`);
    assert.equal(invalidTimezone.status, 400);
    const unknownChat = await fetch(`${baseUrl}?jid=9999%40s.whatsapp.net&days=30&timeZone=UTC`);
    assert.equal(unknownChat.status, 404);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('Es phone-book contacts include saved Es numbers, filter by search, and deduplicate aliases', () => {
  const allContacts = listDashboardEsContacts(sampleData);
  assert.equal(allContacts.total, 1);
  assert.deepEqual(allContacts.contacts[0], {
    jid: '1001@s.whatsapp.net',
    name: 'Ali',
    phoneNumber: '1001',
    gender: { value: 'unknown', confidence: 'not clearly stated', source: 'inferred' },
    paid: null,
    canMessage: true
  });

  assert.equal(listDashboardEsContacts(sampleData, '1001').total, 1);
  assert.equal(listDashboardEsContacts(sampleData, 'not found').total, 0);
});

test('Es contact gender is inferred from linked client messages, not agent replies', () => {
  const phoneJid = '249000000008@s.whatsapp.net';
  const lidJid = '100000000000008@lid';
  const data = {
    ...sampleData,
    contacts: {
      ...sampleData.contacts,
      [phoneJid]: { name: 'Es Student', isEs: true, savedInAddressBook: true },
      [lidJid]: { jid: phoneJid, name: 'Es Student', isEs: true }
    },
    history: {
      ...sampleData.history,
      [lidJid]: [
        { role: 'client', text: 'أنا طالبة في الصف الثالث' },
        { role: 'agent', text: 'هل إنتِ طالبة؟' }
      ]
    }
  };

  const contact = listDashboardEsContacts(data).contacts
    .find(item => item.phoneNumber === '249000000008');
  assert.deepEqual(contact.gender, {
    value: 'female',
    confidence: 'inferred from self-description',
    source: 'inferred'
  });
});

test('manual gender selection persists and can switch back to inference', async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-contact-gender-test-'));
  const contactGenderFile = path.join(temporaryDirectory, 'contact_gender.json');
  const phoneJid = '249000000009@s.whatsapp.net';
  const data = {
    ...sampleData,
    contacts: {
      ...sampleData.contacts,
      [phoneJid]: { name: 'Es Student', isEs: true, savedInAddressBook: true }
    },
    history: {
      ...sampleData.history,
      [phoneJid]: [{ role: 'client', text: 'أنا طالبة' }]
    }
  };
  const server = createAdminDashboardServer({
    readData: () => data,
    contactGenderFile
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const origin = baseUrl;
    const contactsUrl = `${baseUrl}/api/admin/es-contacts`;
    const genderUrl = `${baseUrl}/api/admin/contact-gender/249000000009`;

    let contact = (await (await fetch(contactsUrl)).json()).contacts
      .find(item => item.phoneNumber === '249000000009');
    assert.deepEqual(contact.gender, {
      value: 'female',
      confidence: 'inferred from self-description',
      source: 'inferred'
    });
    let genderStatistics = (await (await fetch(`${baseUrl}/api/admin/overview`)).json()).genderStatistics;
    assert.deepEqual(genderStatistics, {
      female: 1,
      male: 0,
      unknown: 1,
      manual: 0,
      inferred: 2,
      total: 2
    });
    const overviewResponse = await fetch(`${baseUrl}/api/admin/overview?timeZone=America%2FLos_Angeles`);
    const overview = await overviewResponse.json();
    assert.equal(overviewResponse.status, 200);
    assert.equal(overview.weeklyChatActivity.timeZone, 'America/Los_Angeles');
    assert.equal(overview.weeklyChatActivity.days.length, 7);
    const invalidTimezoneResponse = await fetch(`${baseUrl}/api/admin/overview?timeZone=Not%2FA_Timezone`);
    assert.equal(invalidTimezoneResponse.status, 400);

    const manualResponse = await fetch(genderUrl, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ gender: 'male' })
    });
    assert.equal(manualResponse.status, 200);
    assert.deepEqual(await manualResponse.json(), {
      number: '249000000009',
      gender: 'male',
      source: 'manual'
    });

    contact = (await (await fetch(contactsUrl)).json()).contacts
      .find(item => item.phoneNumber === '249000000009');
    assert.deepEqual(contact.gender, { value: 'male', source: 'manual' });
    assert.deepEqual(JSON.parse(fs.readFileSync(contactGenderFile, 'utf8')), {
      '249000000009': 'male'
    });
    genderStatistics = (await (await fetch(`${baseUrl}/api/admin/overview`)).json()).genderStatistics;
    assert.deepEqual(genderStatistics, {
      female: 0,
      male: 1,
      unknown: 1,
      manual: 1,
      inferred: 1,
      total: 2
    });

    const autoResponse = await fetch(genderUrl, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ gender: 'auto' })
    });
    assert.equal(autoResponse.status, 200);
    contact = (await (await fetch(contactsUrl)).json()).contacts
      .find(item => item.phoneNumber === '249000000009');
    assert.equal(contact.gender.value, 'female');
    assert.equal(contact.gender.source, 'inferred');
    assert.deepEqual(JSON.parse(fs.readFileSync(contactGenderFile, 'utf8')), {});
    genderStatistics = (await (await fetch(`${baseUrl}/api/admin/overview`)).json()).genderStatistics;
    assert.equal(genderStatistics.female, 1);
    assert.equal(genderStatistics.manual, 0);

    const invalidResponse = await fetch(genderUrl, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ gender: 'unsure' })
    });
    assert.equal(invalidResponse.status, 400);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('Es phone-book contact resolves a phone number from a linked LID record', () => {
  const phoneJid = '249000000007@s.whatsapp.net';
  const lidJid = '100000000000007@lid';
  const data = {
    ...sampleData,
    contacts: {
      ...sampleData.contacts,
      [lidJid]: {
        jid: lidJid,
        phoneJid,
        name: 'New Es contact',
        isEs: true,
        savedInAddressBook: true
      }
    }
  };

  const result = listDashboardEsContacts(data);
  assert.ok(result.contacts.some(contact =>
    contact.jid === phoneJid && contact.name === 'New Es contact'));
});

test('banning and deleting a number suppresses it and allows explicit unblocking', async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-blocked-contact-test-'));
  const contactsFile = path.join(temporaryDirectory, 'contacts.json');
  const blockedContactsFile = path.join(temporaryDirectory, 'blocked_contacts.json');
  const phoneJid = '249111111111@s.whatsapp.net';
  const lidJid = '100000000000111@lid';
  const contacts = {
    [phoneJid]: { name: 'Es Test Student', isEs: true, savedInAddressBook: true },
    [lidJid]: { jid: phoneJid, name: 'Es Test Student', isEs: true }
  };
  fs.writeFileSync(contactsFile, JSON.stringify(contacts));
  const readData = () => ({
    ...sampleData,
    contacts: JSON.parse(fs.readFileSync(contactsFile, 'utf8'))
  });
  const server = createAdminDashboardServer({ readData, contactsFile, blockedContactsFile });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const origin = baseUrl;
    const numberUrl = `${baseUrl}/api/admin/contacts/249111111111`;
    const rejectedBan = await fetch(`${numberUrl}/ban`, { method: 'POST' });
    assert.equal(rejectedBan.status, 403);

    const banResponse = await fetch(`${numberUrl}/ban`, {
      method: 'POST',
      headers: { Origin: origin }
    });
    assert.equal(banResponse.status, 200);
    const banResult = await banResponse.json();
    assert.equal(banResult.name, 'Es Test Student');
    assert.equal(banResult.reason, 'banned');

    let contactsResponse = await fetch(`${baseUrl}/api/admin/es-contacts`);
    let dashboardContacts = await contactsResponse.json();
    assert.equal(dashboardContacts.contacts[0].canMessage, false);
    assert.equal(dashboardContacts.contacts[0].block.reason, 'banned');
    let blockedContacts = (await (await fetch(`${baseUrl}/api/admin/blocked-contacts`)).json())
      .blockedNumbers;
    assert.deepEqual(blockedContacts.map(record => record.number), ['249111111111']);
    assert.equal(blockedContacts[0].name, 'Es Test Student');

    const deleteResponse = await fetch(numberUrl, {
      method: 'DELETE',
      headers: { Origin: origin }
    });
    assert.equal(deleteResponse.status, 200);
    assert.equal((await deleteResponse.json()).removedContacts, 2);
    assert.deepEqual(JSON.parse(fs.readFileSync(contactsFile, 'utf8')), {});
    blockedContacts = (await (await fetch(`${baseUrl}/api/admin/blocked-contacts`)).json())
      .blockedNumbers;
    assert.equal(blockedContacts[0].reason, 'deleted');
    assert.equal(blockedContacts[0].name, 'Es Test Student');

    const unblockResponse = await fetch(`${numberUrl}/unblock`, {
      method: 'POST',
      headers: { Origin: origin }
    });
    assert.equal(unblockResponse.status, 200);
    assert.deepEqual((await (await fetch(`${baseUrl}/api/admin/blocked-contacts`)).json())
      .blockedNumbers, []);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('Es contacts API reflects new agent-synced contacts without restarting the dashboard', async () => {
  let data = sampleData;
  const server = createAdminDashboardServer({ readData: () => data });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/api/admin/es-contacts?limit=50`;
    const firstResponse = await fetch(url);
    assert.equal((await firstResponse.json()).total, 1);

    data = {
      ...sampleData,
      contacts: {
        ...sampleData.contacts,
        '1006@s.whatsapp.net': {
          name: 'New Es Student',
          isEs: true,
          savedInAddressBook: true
        }
      }
    };
    const refreshedResponse = await fetch(url);
    const refreshed = await refreshedResponse.json();
    assert.equal(refreshed.total, 2);
    assert.ok(refreshed.contacts.some(contact => contact.name === 'New Es Student'));

    const eligibleResponse = await fetch(
      `http://127.0.0.1:${server.address().port}/api/admin/broadcast-recipients?limit=50`
    );
    const eligible = await eligibleResponse.json();
    assert.ok(eligible.contacts.every(contact => contact.gender?.value));

    const invalidDateResponse = await fetch(
      `http://127.0.0.1:${server.address().port}/api/admin/broadcast-recipients?date=2026-02-30`
    );
    assert.equal(invalidDateResponse.status, 400);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('Es contacts API does not treat student-reported claims as confirmed payments', async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-paid-contact-test-'));
  const phoneNumber = '249123456789';
  const paymentLabelsFile = path.join(temporaryDirectory, 'contact_payment_labels.json');
  createContactPaymentLabelsStore(paymentLabelsFile)
    .markPaid(phoneNumber, `${phoneNumber}@s.whatsapp.net`);
  const data = {
    ...sampleData,
    contacts: {
      ...sampleData.contacts,
      [`${phoneNumber}@s.whatsapp.net`]: {
        name: 'Paid Es Student',
        isEs: true,
        savedInAddressBook: true
      }
    }
  };
  const server = createAdminDashboardServer({
    readData: () => data,
    readContacts: () => data.contacts,
    paymentLabelsFile
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/api/admin/es-contacts?limit=50`
    );
    assert.equal(response.status, 200);
    const result = await response.json();
    const paidContact = result.contacts.find(contact => contact.phoneNumber === phoneNumber);
    assert.equal(paidContact.paid, null);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('Telegram progress includes validated motivation reminder settings and send dates', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-motivation-dashboard-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const progressFile = path.join(directory, 'telegram_progress.json');
  const lessonsFile = path.join(directory, 'lessons.json');
  fs.writeFileSync(progressFile, JSON.stringify({
    'telegram:-1001:10': {
      name: 'Telegram learner',
      grade: 'grade_3_secondary',
      telegramChatId: '-1001',
      telegramUserId: 10,
      currentLessonId: 'lesson_1',
      status: 'awaiting_task',
      weeklyLessonGoal: 3,
      dailyMotivationReminderTime: '18:30',
      dailyMotivationReminderSentFor: '2026-10-25',
      weeklyGoalMessageSentFor: '2026-10-19'
    },
    'telegram:-1001:11': {
      name: 'Learner with invalid reminder preferences',
      grade: 'grade_3_secondary',
      telegramChatId: '-1001',
      telegramUserId: 11,
      currentLessonId: 'lesson_1',
      status: 'awaiting_task',
      weeklyLessonGoal: 12,
      dailyMotivationReminderTime: '25:80',
      dailyMotivationReminderSentFor: '2026-02-31',
      weeklyGoalMessageSentFor: 'not-a-date'
    }
  }));
  fs.writeFileSync(lessonsFile, JSON.stringify({
    grade_3_secondary: {
      name: 'Third Secondary',
      lessons: [{ id: 'lesson_1', title: 'Lesson One' }]
    }
  }));
  const server = createAdminDashboardServer({
    telegramProgressFile: progressFile,
    lessonsFile
  });
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/api/admin/telegram-progress?timeZone=UTC`
  );
  assert.equal(response.status, 200);
  const { students } = await response.json();
  assert.deepEqual({
    weeklyLessonGoal: students[0].weeklyLessonGoal,
    dailyMotivationReminderTime: students[0].dailyMotivationReminderTime,
    dailyMotivationReminderSentFor: students[0].dailyMotivationReminderSentFor,
    weeklyGoalMessageSentFor: students[0].weeklyGoalMessageSentFor
  }, {
    weeklyLessonGoal: 3,
    dailyMotivationReminderTime: '18:30',
    dailyMotivationReminderSentFor: '2026-10-25',
    weeklyGoalMessageSentFor: '2026-10-19'
  });
  const invalidPreferencesStudent = students.find(student => student.jid === 'telegram:-1001:11');
  assert.equal(invalidPreferencesStudent.weeklyLessonGoal, null);
  assert.equal(invalidPreferencesStudent.dailyMotivationReminderTime, null);
  assert.equal(invalidPreferencesStudent.dailyMotivationReminderSentFor, null);
  assert.equal(invalidPreferencesStudent.weeklyGoalMessageSentFor, null);
});

test('dashboard lists and reviews rolling student payment-ledger records', async t => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-payment-ledger-test-'));
  t.after(() => fs.rmSync(temporaryDirectory, { recursive: true, force: true }));
  const paymentLedgerFile = path.join(temporaryDirectory, 'student_payment_ledger.json');
  const paymentReceiptImageDirectory = path.join(temporaryDirectory, 'payment_receipts');
  const historicalPaymentReceiptsFile = path.join(temporaryDirectory, 'historical_payment_receipts.json');
  const enrolledAt = '2026-01-01T12:00:00.000Z';
  const lessonStartedAt = '2026-01-10T12:00:00.000Z';
  const studentKey = 'telegram:-100123:44';
  const unstartedStudentKey = 'telegram:-100123:45';
  const telegramProgressFile = path.join(temporaryDirectory, 'telegram_progress.json');
  const paymentNotifications = [];
  const data = {
    ...sampleData,
    lessons: {
      grade_3_secondary: {
        name: 'Third Secondary',
        lessons: [{ id: 'lesson_1', title: 'Lesson One' }]
      }
    },
    telegramProgress: {
      [studentKey]: {
        grade: 'grade_3_secondary',
        currentLessonIndex: 0,
        status: 'awaiting_task',
        enrolledAt,
        deliveredAt: lessonStartedAt,
        firstLessonStartedAt: lessonStartedAt,
        telegramChatId: '-100123',
        telegramUserId: 44,
        telegramPrivateChatId: '44'
      },
      'telegram:-100123:45': {
        name: 'Joined Only Student',
        grade: 'grade_3_secondary',
        enrolledAt,
        joinedAt: enrolledAt,
        telegramChatId: '-100123',
        telegramUserId: 45
      }
    }
  };
  fs.writeFileSync(telegramProgressFile, JSON.stringify(data.telegramProgress));
  createStudentPaymentLedger(paymentLedgerFile).setStatus(unstartedStudentKey, {
    enrolledAt,
    status: 'paid',
    amount: 12000,
    reviewedAt: '2026-01-15T12:00:00.000Z'
  });
  const server = createAdminDashboardServer({
    readData: () => data,
    telegramProgressFile,
    paymentLedgerFile,
    paymentReceiptImageDirectory,
    historicalPaymentReceiptsFile,
    telegramPaymentNotifier: async (chatId, text) => {
      paymentNotifications.push({ chatId, text });
    }
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const ledgerUrl = `${origin}/api/admin/payment-ledger`;
    const initialResponse = await fetch(ledgerUrl);
    assert.equal(initialResponse.status, 200);
    const initial = await initialResponse.json();
    assert.equal(initial.students.length, 1);
    assert.equal(initial.students[0].studentKey, studentKey);
    assert.equal(initial.students[0].hasStartedLessons, true);
    assert.equal(initial.students[0].payment.status, 'unpaid');
    assert.equal(initial.students[0].paymentInformationDelivery.status, 'not_sent');
    assert.equal(initial.students[0].currentLessonNumber, 1);
    const initialProgress = await (await fetch(
      `${origin}/api/admin/telegram-progress?timeZone=UTC`
    )).json();
    assert.equal(
      initialProgress.students.find(student => student.jid === studentKey).paymentVerified,
      false
    );
    assert.equal(
      initialProgress.students.find(student => student.jid === unstartedStudentKey).paymentVerified,
      false
    );
    assert.equal(
      initial.students[0].payment.periodStart,
      getRollingPaymentPeriod(lessonStartedAt).periodStart
    );
    assert.equal(initial.payments.length, 1);
    assert.equal(initial.payments[0].studentKey, unstartedStudentKey);
    assert.equal(initial.payments[0].name, 'Joined Only Student');

    const manualSendResponse = await fetch(`${origin}/api/admin/payment-information`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ studentKey })
    });
    assert.equal(manualSendResponse.status, 200);
    assert.equal(paymentNotifications[0].chatId, '44');
    assert.equal(
      paymentNotifications[0].text,
      personalizeTelegramMessage(STUDENT_PAYMENT_INFORMATION_MESSAGE, 'unknown')
    );
    const deliveredLedger = await (await fetch(ledgerUrl)).json();
    assert.equal(deliveredLedger.students[0].paymentInformationDelivery.status, 'sent');
    assert.ok(deliveredLedger.students[0].paymentInformationDelivery.sentAt);

    const deniedResponse = await fetch(ledgerUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ studentKey, status: 'paid' })
    });
    assert.equal(deniedResponse.status, 403);

    const reviewResponse = await fetch(ledgerUrl, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        studentKey,
        status: 'paid',
        amount: 17000,
        currency: 'SDG'
      })
    });
    assert.equal(reviewResponse.status, 200);
    const reviewed = await reviewResponse.json();
    assert.equal(reviewed.payment.status, 'paid');
    assert.equal(reviewed.payment.amount, 17000);
    assert.equal(reviewed.payment.currency, 'SDG');
    const verifiedProgress = await (await fetch(
      `${origin}/api/admin/telegram-progress?timeZone=UTC`
    )).json();
    assert.equal(
      verifiedProgress.students.find(student => student.jid === studentKey).paymentVerified,
      true
    );
    assert.equal(
      verifiedProgress.students.find(student => student.jid === unstartedStudentKey).paymentVerified,
      false
    );
    assert.deepEqual(reviewed.notification, { sent: true, reason: 'sent' });
    assert.equal(paymentNotifications.length, 2);
    assert.equal(paymentNotifications[1].chatId, '44');
    assert.match(paymentNotifications[1].text, /تم تأكيد دفعك/);

    const receiptId = 'c0a80123-4567-489a-8bcd-0123456789ab';
    const receiptImage = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    fs.mkdirSync(paymentReceiptImageDirectory, { recursive: true });
    fs.writeFileSync(path.join(paymentReceiptImageDirectory, `${receiptId}.jpg`), receiptImage);
    const paymentLedger = JSON.parse(fs.readFileSync(paymentLedgerFile, 'utf8'));
    const currentPeriod = paymentLedger[studentKey].periods[reviewed.payment.periodStart];
    currentPeriod.source = 'telegram-receipt';
    currentPeriod.details = { receiptId };
    fs.writeFileSync(paymentLedgerFile, JSON.stringify(paymentLedger));

    const paidHistoryResponse = await fetch(ledgerUrl);
    assert.equal(paidHistoryResponse.status, 200);
    const paidHistory = await paidHistoryResponse.json();
    assert.equal(paidHistory.payments.length, 2);
    const reviewedStudentPayment = paidHistory.payments.find(payment =>
      payment.studentKey === studentKey);
    assert.equal(reviewedStudentPayment.amount, 17000);
    assert.equal(reviewedStudentPayment.currency, 'SDG');
    assert.equal(reviewedStudentPayment.paidAt, reviewed.payment.paidAt);

    const historicalReceipt = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const historicalPaymentDate = '2026-02-20T12:00:00.000Z';
    const historicalUploadHeaders = {
      Origin: origin,
      'Content-Type': 'image/jpeg',
      'x-payment-student-key': studentKey,
      'x-payment-paid-at': historicalPaymentDate,
      'x-payment-amount': '12500',
      'x-payment-currency': 'SDG'
    };
    const historicalUploadResponse = await fetch(
      `${origin}/api/admin/historical-payment-receipts`,
      {
        method: 'POST',
        headers: historicalUploadHeaders,
        body: historicalReceipt
      }
    );
    assert.equal(historicalUploadResponse.status, 201);
    const historicalUpload = await historicalUploadResponse.json();
    assert.equal(historicalUpload.payment.studentKey, studentKey);
    assert.equal(historicalUpload.payment.paidAt, historicalPaymentDate);
    assert.equal(historicalUpload.payment.amount, 12500);
    assert.equal(historicalUpload.payment.currency, 'SDG');
    assert.equal(historicalUpload.payment.source, 'historical-receipt');

    const historyWithHistorical = await (await fetch(ledgerUrl)).json();
    assert.equal(historyWithHistorical.students[0].payment.status, 'paid');
    assert.equal(historyWithHistorical.payments.length, 3);
    const storedHistoricalPayment = historyWithHistorical.payments.find(payment =>
      payment.source === 'historical-receipt');
    assert.equal(storedHistoricalPayment.amount, 12500);
    assert.equal(storedHistoricalPayment.receiptId, historicalUpload.payment.receiptId);

    const historicalReceiptResponse = await fetch(
      `${origin}/api/admin/payment-receipts/${historicalUpload.payment.receiptId}`
    );
    assert.equal(historicalReceiptResponse.status, 200);
    assert.equal(historicalReceiptResponse.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(Buffer.from(await historicalReceiptResponse.arrayBuffer()), historicalReceipt);

    const duplicateHistoricalUpload = await fetch(
      `${origin}/api/admin/historical-payment-receipts`,
      {
        method: 'POST',
        headers: historicalUploadHeaders,
        body: historicalReceipt
      }
    );
    assert.equal(duplicateHistoricalUpload.status, 409);

    const alreadyPaidResponse = await fetch(ledgerUrl, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        studentKey,
        status: 'paid',
        amount: 17000,
        currency: 'SDG'
      })
    });
    assert.equal(alreadyPaidResponse.status, 200);
    const alreadyPaid = await alreadyPaidResponse.json();
    assert.deepEqual(alreadyPaid.notification, { sent: true, reason: 'sent' });
    assert.equal(paymentNotifications.length, 3);
    assert.equal(paymentNotifications[2].chatId, '44');
    assert.match(paymentNotifications[2].text, /تم تأكيد دفعك/);

    const receiptImageResponse = await fetch(
      `${origin}/api/admin/payment-receipts/${receiptId}`
    );
    assert.equal(receiptImageResponse.status, 200);
    assert.equal(receiptImageResponse.headers.get('content-type'), 'image/jpeg');
    assert.equal(receiptImageResponse.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(Buffer.from(await receiptImageResponse.arrayBuffer()), receiptImage);
    const unknownReceiptResponse = await fetch(
      `${origin}/api/admin/payment-receipts/00000000-0000-4000-8000-000000000000`
    );
    assert.equal(unknownReceiptResponse.status, 404);

    const invalidResponse = await fetch(ledgerUrl, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ studentKey, status: 'verified' })
    });
    assert.equal(invalidResponse.status, 400);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('dashboard manually sets and clears contact paid labels', async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-manual-paid-test-'));
  const phoneNumber = '249123456789';
  const paymentLabelsFile = path.join(temporaryDirectory, 'contact_payment_labels.json');
  const data = {
    ...sampleData,
    history: {
      ...sampleData.history,
      [`${phoneNumber}@s.whatsapp.net`]: [
        { role: 'client', text: 'Hello', timestamp: 1_700_000_000 }
      ]
    },
    contacts: {
      ...sampleData.contacts,
      [`${phoneNumber}@s.whatsapp.net`]: {
        name: 'Manual Es Student',
        isEs: true,
        savedInAddressBook: true
      }
    }
  };
  const server = createAdminDashboardServer({
    readData: () => data,
    readContacts: () => data.contacts,
    paymentLabelsFile
  });

  test('dashboard lists and manages student-confirmed lesson schedules', async t => {
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-scheduled-lessons-'));
    t.after(() => fs.rmSync(temporaryDirectory, { recursive: true, force: true }));
    const scheduledLessonsFile = path.join(temporaryDirectory, 'scheduled_lessons.json');
    const store = createScheduledLessonStore({ filePath: scheduledLessonsFile });
    const schedule = store.create({
      jid: '1001@s.whatsapp.net',
      phoneJid: '1001@s.whatsapp.net',
      studentName: 'Ali',
      gradeKey: 'grade_3_secondary',
      lessonIndex: 0,
      lessonId: 'lesson_1',
      lessonTitle: 'Lesson One',
      scheduledAt: new Date(Date.now() + 60 * 60_000).toISOString()
    });
    const server = createAdminDashboardServer({
      readData: () => sampleData,
      scheduledLessonsFile
    });

    try {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const origin = `http://127.0.0.1:${server.address().port}`;
      const listResponse = await fetch(`${origin}/api/admin/scheduled-lessons`);
      assert.equal(listResponse.status, 200);
      assert.equal((await listResponse.json()).schedules[0].id, schedule.id);

      const denied = await fetch(`${origin}/api/admin/scheduled-lessons`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'cancel', id: schedule.id })
      });
      assert.equal(denied.status, 403);

      const rescheduledAt = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
      const editResponse = await fetch(`${origin}/api/admin/scheduled-lessons`, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'reschedule',
          id: schedule.id,
          scheduledAt: rescheduledAt
        })
      });
      assert.equal(editResponse.status, 200);
      assert.equal((await editResponse.json()).schedule.scheduledAt, rescheduledAt);

      const sendNowResponse = await fetch(`${origin}/api/admin/scheduled-lessons`, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'send_now', id: schedule.id })
      });
      assert.equal(sendNowResponse.status, 200);
      assert.equal((await sendNowResponse.json()).schedule.status, 'scheduled');

      const cancelResponse = await fetch(`${origin}/api/admin/scheduled-lessons`, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'cancel', id: schedule.id })
      });
      assert.equal(cancelResponse.status, 200);
      assert.equal((await cancelResponse.json()).schedule.status, 'cancelled');
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/api/admin/contact-payment-label/${phoneNumber}`;
    const paidResponse = await fetch(url, {
      method: 'POST',
      headers: {
        Origin: `http://127.0.0.1:${server.address().port}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ status: 'paid' })
    });
    assert.equal(paidResponse.status, 200);
    const paidResult = await paidResponse.json();
    assert.equal(paidResult.label.source, 'manual');

    const paymentCalendarResponse = await fetch(
      `http://127.0.0.1:${server.address().port}/api/admin/payment-calendar`
    );
    assert.equal(paymentCalendarResponse.status, 200);
    assert.deepEqual(await paymentCalendarResponse.json(), {
      payments: [{
        phoneNumber,
        jid: `${phoneNumber}@s.whatsapp.net`,
        studentName: 'Manual Es Student',
        paidAt: paidResult.label.paymentHistory[0].paidAt
      }]
    });

    const contactsResponse = await fetch(
      `http://127.0.0.1:${server.address().port}/api/admin/es-contacts?limit=50`
    );
    const paidContact = (await contactsResponse.json()).contacts
      .find(contact => contact.phoneNumber === phoneNumber);
    assert.equal(paidContact.paid.source, 'manual');
    const chatResponse = await fetch(
      `http://127.0.0.1:${server.address().port}/api/admin/chats?q=${phoneNumber}&limit=10`
    );
    const paidChat = (await chatResponse.json()).chats
      .find(chat => chat.jid === `${phoneNumber}@s.whatsapp.net`);
    assert.equal(paidChat.paid.source, 'manual');
    const conversationResponse = await fetch(
      `http://127.0.0.1:${server.address().port}/api/admin/conversation?jid=${encodeURIComponent(`${phoneNumber}@s.whatsapp.net`)}`
    );
    assert.equal((await conversationResponse.json()).paid.source, 'manual');

    const unpaidResponse = await fetch(url, {
      method: 'POST',
      headers: {
        Origin: `http://127.0.0.1:${server.address().port}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ status: 'unpaid' })
    });
    assert.equal(unpaidResponse.status, 200);
    const unpaidLabel = (await unpaidResponse.json()).label;
    assert.equal(unpaidLabel.label, 'unpaid');
    assert.equal(unpaidLabel.whatsappAction, 'remove');

    const clearedContactsResponse = await fetch(
      `http://127.0.0.1:${server.address().port}/api/admin/es-contacts?limit=50`
    );
    const unpaidContact = (await clearedContactsResponse.json()).contacts
      .find(contact => contact.phoneNumber === phoneNumber);
    assert.equal(unpaidContact.paid, null);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('manual lesson scheduling exposes eligible choices and creates only validated future schedules', async t => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-manual-schedule-'));
  t.after(() => fs.rmSync(temporaryDirectory, { recursive: true, force: true }));
  const mediaDirectory = path.join(temporaryDirectory, 'lesson-media');
  fs.mkdirSync(mediaDirectory);
  const videoPath = path.join(mediaDirectory, 'lesson-1.mp4');
  fs.writeFileSync(videoPath, 'video');
  const lessonsFile = path.join(temporaryDirectory, 'lessons.json');
  const progressFile = path.join(temporaryDirectory, 'student_progress.json');
  const scheduledLessonsFile = path.join(temporaryDirectory, 'scheduled_lessons.json');
  fs.writeFileSync(lessonsFile, JSON.stringify({
    grade_3_secondary: {
      name: 'Third Secondary',
      lessons: [{
        id: 'lesson_1',
        title: 'Lesson One',
        videoFile: videoPath,
        taskMessage: 'Answer the question.',
        answerKey: ['Correct answer']
      }]
    }
  }));
  fs.writeFileSync(progressFile, JSON.stringify({
    '249123456789@s.whatsapp.net': { grade: 'grade_3_secondary' }
  }));
  const server = createAdminDashboardServer({
    readData: () => sampleData,
    readContacts: () => ({
      '249123456789@s.whatsapp.net': { name: 'Manual Student' }
    }),
    lessonsFile,
    lessonMediaDirectory: mediaDirectory,
    progressFile,
    scheduledLessonsFile
  });
  t.after(() => new Promise(resolve => server.close(resolve)));

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const optionsResponse = await fetch(`${origin}/api/admin/scheduled-lessons/options`);
  assert.equal(optionsResponse.status, 200);
  const options = await optionsResponse.json();
  assert.deepEqual(options.students, [{
    jid: '249123456789@s.whatsapp.net',
    phoneJid: '249123456789@s.whatsapp.net',
    name: 'Manual Student',
    gradeKey: 'grade_3_secondary'
  }]);
  assert.equal(options.lessons.length, 1);
  assert.equal(options.lessons[0].lessonId, 'lesson_1');
  assert.equal(options.lessons[0].gradeName, 'Third Secondary');

  const deniedResponse = await fetch(`${origin}/api/admin/scheduled-lessons/manual`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({})
  });
  assert.equal(deniedResponse.status, 403);

  const response = await fetch(`${origin}/api/admin/scheduled-lessons/manual`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jid: '249123456789@s.whatsapp.net',
      gradeKey: 'grade_3_secondary',
      lessonId: 'lesson_1',
      scheduledAt: new Date(Date.now() + 60 * 60_000).toISOString()
    })
  });
  assert.equal(response.status, 201);
  const { schedule } = await response.json();
  assert.equal(schedule.studentName, 'Manual Student');
  assert.equal(schedule.lessonTitle, 'Lesson One');
  assert.equal(schedule.lessonIndex, 0);
  assert.equal(schedule.status, 'scheduled');

  const invalidStudentResponse = await fetch(`${origin}/api/admin/scheduled-lessons/manual`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jid: '999999999999@s.whatsapp.net',
      gradeKey: 'grade_3_secondary',
      lessonId: 'lesson_1',
      scheduledAt: new Date(Date.now() + 60 * 60_000).toISOString()
    })
  });
  assert.equal(invalidStudentResponse.status, 404);

  const invalidLessonResponse = await fetch(`${origin}/api/admin/scheduled-lessons/manual`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jid: '249123456789@s.whatsapp.net',
      gradeKey: 'grade_3_secondary',
      lessonId: 'unconfigured_lesson',
      scheduledAt: new Date(Date.now() + 60 * 60_000).toISOString()
    })
  });
  assert.equal(invalidLessonResponse.status, 409);

  const pastTimeResponse = await fetch(`${origin}/api/admin/scheduled-lessons/manual`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jid: '249123456789@s.whatsapp.net',
      gradeKey: 'grade_3_secondary',
      lessonId: 'lesson_1',
      scheduledAt: new Date(Date.now() - 60 * 60_000).toISOString()
    })
  });
  assert.equal(pastTimeResponse.status, 409);
});

test('payment calendar loads without reading conversation history', async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-payment-calendar-test-'));
  const paymentLabelsFile = path.join(temporaryDirectory, 'contact_payment_labels.json');
  const phoneNumber = '249123456789';
  createContactPaymentLabelsStore(paymentLabelsFile)
    .setManualStatus(phoneNumber, `${phoneNumber}@s.whatsapp.net`, 'paid');
  const server = createAdminDashboardServer({
    readData: () => {
      throw new Error('Conversation history should not be read for payment calendar data.');
    },
    readContacts: () => ({
      [`${phoneNumber}@s.whatsapp.net`]: { name: 'Calendar Student' }
    }),
    paymentLabelsFile
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/api/admin/payment-calendar`
    );
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.payments.length, 1);
    assert.equal(result.payments[0].studentName, 'Calendar Student');
    assert.equal(result.payments[0].phoneNumber, phoneNumber);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('agent status only reports connected when its heartbeat is fresh', () => {
  const now = Date.now();
  const freshStatus = {
    connectionState: 'connected',
    updatedAt: new Date(now - 5_000).toISOString(),
    lastConnectedAt: new Date(now - 60_000).toISOString(),
    account: { name: 'WhatsApp User', phoneNumber: '249123456789' }
  };
  const connected = getDashboardAgentStatus(freshStatus, 12, now);
  assert.equal(connected.connectionState, 'connected');
  assert.equal(connected.connected, true);
  assert.equal(connected.handledChats, 12);
  assert.equal(connected.lastConnectedAt, freshStatus.lastConnectedAt);
  assert.deepEqual(connected.account, freshStatus.account);
  assert.equal(connected.respondingEnabled, true);
  assert.equal(getDashboardAgentStatus({
    ...freshStatus,
    respondingEnabled: false
  }, 12, now).respondingEnabled, false);
  assert.equal(getDashboardAgentStatus({
    ...freshStatus,
    account: { name: 'WhatsApp User', phoneNumber: 'not-a-number' }
  }, 12, now).account.phoneNumber, null);

  assert.equal(getDashboardAgentStatus({
    ...freshStatus,
    updatedAt: new Date(now - 60_000).toISOString()
  }, 12, now).connected, false);
  assert.equal(getDashboardAgentStatus({
    ...freshStatus,
    connectionState: 'disconnected'
  }, 12, now).connected, false);
  assert.equal(getDashboardAgentStatus({
    ...freshStatus,
    connectionState: 'connecting'
  }, 12, now).connectionState, 'connecting');
  assert.equal(getDashboardAgentStatus(null, 0, now).connected, false);
  assert.equal(getDashboardAgentStatus(null, 0, now).connectionState, 'unknown');
});

test('agent status API reports live connection heartbeat and handled chat total', async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-agent-status-test-'));
  const agentStatusFile = path.join(temporaryDirectory, 'agent_status.json');
  fs.writeFileSync(agentStatusFile, JSON.stringify({
    connectionState: 'connected',
    lastConnectedAt: '2026-10-15T10:00:00.000Z',
    account: { name: 'WhatsApp User', phoneNumber: '249123456789' },
    updatedAt: new Date().toISOString()
  }));
  const server = createAdminDashboardServer({ readData: () => sampleData, agentStatusFile });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/agent-status`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      connectionState: 'connected',
      connected: true,
      respondingEnabled: true,
      queuePaused: false,
      lastConnectedAt: '2026-10-15T10:00:00.000Z',
      lastHeartbeatAt: JSON.parse(fs.readFileSync(agentStatusFile, 'utf8')).updatedAt,
      account: { name: 'WhatsApp User', phoneNumber: '249123456789' },
      handledChats: 1
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('Telegram agent status requires a fresh heartbeat and is exposed through the dashboard API', async t => {
  const now = Date.now();
  const connectedStatus = {
    connectionState: 'connected',
    botUsername: 'lesson_bot',
    lastConnectedAt: new Date(now - 60_000).toISOString(),
    updatedAt: new Date(now - 5_000).toISOString(),
    polling: {
      pollInProgress: true,
      pollStartedAt: new Date(now - 1_000).toISOString(),
      lastSuccessfulPollAt: new Date(now - 2_000).toISOString(),
      lastPollUpdateCount: 1,
      lastUpdateReceivedAt: new Date(now - 2_000).toISOString(),
      lastUpdateProcessedAt: new Date(now - 3_000).toISOString(),
      idleRecoveryRunning: false,
      lastIdleRecoveryAt: new Date(now - 4_000).toISOString(),
      lastPollError: '',
      lastIdleRecoveryError: ''
    }
  };
  assert.deepEqual(getDashboardTelegramAgentStatus(connectedStatus, now), {
    connectionState: 'connected',
    connected: true,
    botUsername: 'lesson_bot',
    lastConnectedAt: connectedStatus.lastConnectedAt,
    lastHeartbeatAt: connectedStatus.updatedAt,
    polling: connectedStatus.polling
  });
  assert.equal(getDashboardTelegramAgentStatus({
    ...connectedStatus,
    connectionState: 'retrying'
  }, now).connectionState, 'retrying');
  assert.equal(getDashboardTelegramAgentStatus({
    ...connectedStatus,
    updatedAt: new Date(now - 60_000).toISOString()
  }, now).connectionState, 'disconnected');
  assert.equal(getDashboardTelegramAgentStatus(null, now).connectionState, 'unknown');

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-telegram-agent-status-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const telegramAgentStatusFile = path.join(directory, 'telegram_agent_status.json');
  fs.writeFileSync(telegramAgentStatusFile, JSON.stringify(connectedStatus));
  const server = createAdminDashboardServer({
    readData: () => sampleData,
    telegramAgentStatusFile
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/api/admin/telegram-agent-status`
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      connectionState: 'connected',
      connected: true,
      botUsername: 'lesson_bot',
      lastConnectedAt: connectedStatus.lastConnectedAt,
      lastHeartbeatAt: connectedStatus.updatedAt,
      polling: connectedStatus.polling
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('dashboard reply-mode endpoint queues pause and resume for a connected agent', async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-agent-replies-test-'));
  const agentStatusFile = path.join(temporaryDirectory, 'agent_status.json');
  const agentControlFile = path.join(temporaryDirectory, 'agent_control.json');
  fs.writeFileSync(agentStatusFile, JSON.stringify({
    connectionState: 'connected',
    updatedAt: new Date().toISOString()
  }));
  const server = createAdminDashboardServer({ agentStatusFile, agentControlFile });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const requestMode = enabled => fetch(`${origin}/api/admin/agent-replies`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled })
    });

    const pauseResponse = await requestMode(false);
    assert.equal(pauseResponse.status, 202);
    assert.equal((await pauseResponse.json()).status, 'pausing_replies');
    assert.equal(JSON.parse(fs.readFileSync(agentControlFile, 'utf8')).action, 'pause_replies');

    const resumeResponse = await requestMode(true);
    assert.equal(resumeResponse.status, 202);
    assert.equal((await resumeResponse.json()).status, 'resuming_replies');
    assert.equal(JSON.parse(fs.readFileSync(agentControlFile, 'utf8')).action, 'resume_replies');

    const invalidResponse = await fetch(`${origin}/api/admin/agent-replies`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: 'false' })
    });
    assert.equal(invalidResponse.status, 400);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('dashboard chat queue control pauses and resumes handling only for a connected agent', async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-chat-queue-control-test-'));
  const agentStatusFile = path.join(temporaryDirectory, 'agent_status.json');
  const agentControlFile = path.join(temporaryDirectory, 'agent_control.json');
  fs.writeFileSync(agentStatusFile, JSON.stringify({
    connectionState: 'connected',
    updatedAt: new Date().toISOString()
  }));
  const server = createAdminDashboardServer({ agentStatusFile, agentControlFile });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const setPaused = paused => fetch(`${origin}/api/admin/chat-queue-control`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ paused })
    });

    const pauseResponse = await setPaused(true);
    assert.equal(pauseResponse.status, 202);
    assert.equal((await pauseResponse.json()).status, 'pausing_queue');
    assert.equal(JSON.parse(fs.readFileSync(agentControlFile, 'utf8')).action, 'pause_queue');

    const resumeResponse = await setPaused(false);
    assert.equal(resumeResponse.status, 202);
    assert.equal((await resumeResponse.json()).status, 'resuming_queue');
    assert.equal(JSON.parse(fs.readFileSync(agentControlFile, 'utf8')).action, 'resume_queue');

    const invalidResponse = await fetch(`${origin}/api/admin/chat-queue-control`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ paused: 'true' })
    });
    assert.equal(invalidResponse.status, 400);

    fs.writeFileSync(agentStatusFile, JSON.stringify({
      connectionState: 'disconnected',
      updatedAt: new Date().toISOString()
    }));
    const disconnectedResponse = await setPaused(true);
    assert.equal(disconnectedResponse.status, 409);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('dashboard cancels waiting chats but does not allow cancelling the active chat', async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-chat-queue-cancel-test-'));
  const agentStatusFile = path.join(temporaryDirectory, 'agent_status.json');
  const agentControlFile = path.join(temporaryDirectory, 'agent_control.json');
  const incomingChatQueueFile = path.join(temporaryDirectory, 'incoming_chat_queue.json');
  fs.writeFileSync(agentStatusFile, JSON.stringify({
    connectionState: 'connected',
    updatedAt: new Date().toISOString()
  }));
  fs.writeFileSync(incomingChatQueueFile, JSON.stringify({
    active: { jid: '1001@s.whatsapp.net', name: 'Ali', position: 1 },
    waiting: [{ jid: '1002@s.whatsapp.net', name: 'Sara', position: 2 }],
    paused: false,
    updatedAt: new Date().toISOString()
  }));
  const server = createAdminDashboardServer({
    agentStatusFile,
    agentControlFile,
    incomingChatQueueFile
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const cancel = jid => fetch(`${origin}/api/admin/chat-queue-cancel`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jid })
    });

    const waitingResponse = await cancel('1002@s.whatsapp.net');
    assert.equal(waitingResponse.status, 202);
    assert.equal((await waitingResponse.json()).status, 'cancellation_requested');
    assert.deepEqual(JSON.parse(fs.readFileSync(agentControlFile, 'utf8')).jid, '1002@s.whatsapp.net');

    const activeResponse = await cancel('1001@s.whatsapp.net');
    assert.equal(activeResponse.status, 409);
    assert.match((await activeResponse.json()).error, /already being handled/);

    const invalidResponse = await cancel('1003@g.us');
    assert.equal(invalidResponse.status, 400);

    fs.writeFileSync(agentStatusFile, JSON.stringify({
      connectionState: 'disconnected',
      updatedAt: new Date().toISOString()
    }));
    const disconnectedResponse = await cancel('1002@s.whatsapp.net');
    assert.equal(disconnectedResponse.status, 409);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('dashboard disconnect endpoint queues a stop request only for a live agent', async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-agent-disconnect-test-'));
  const agentStatusFile = path.join(temporaryDirectory, 'agent_status.json');
  const agentControlFile = path.join(temporaryDirectory, 'agent_control.json');
  fs.writeFileSync(agentStatusFile, JSON.stringify({
    connectionState: 'connected',
    updatedAt: new Date().toISOString()
  }));
  const server = createAdminDashboardServer({
    agentStatusFile,
    agentControlFile
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const response = await fetch(`${origin}/api/admin/agent-disconnect`, {
      method: 'POST',
      headers: { Origin: origin }
    });
    assert.equal(response.status, 202);
    assert.equal((await response.json()).status, 'disconnecting');
    assert.deepEqual(JSON.parse(fs.readFileSync(agentControlFile, 'utf8')).action, 'disconnect');

    fs.writeFileSync(agentStatusFile, JSON.stringify({
      connectionState: 'disconnected',
      updatedAt: new Date().toISOString()
    }));
    const disconnectedResponse = await fetch(`${origin}/api/admin/agent-disconnect`, {
      method: 'POST',
      headers: { Origin: origin }
    });
    assert.equal(disconnectedResponse.status, 409);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('dashboard can request older chat history only while the agent is connected', async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-agent-history-test-'));
  const agentStatusFile = path.join(temporaryDirectory, 'agent_status.json');
  const agentControlFile = path.join(temporaryDirectory, 'agent_control.json');
  const server = createAdminDashboardServer({ agentStatusFile, agentControlFile });
  const requestBody = {
    jid: '100000000000023@lid',
    messageKey: {
      remoteJid: '249000000023@s.whatsapp.net',
      id: 'oldest-message-id',
      fromMe: false
    },
    timestamp: 1_700_000_000_000
  };

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    fs.writeFileSync(agentStatusFile, JSON.stringify({
      connectionState: 'connected',
      updatedAt: new Date().toISOString()
    }));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const response = await fetch(`${origin}/api/admin/agent-history`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody)
    });
    assert.equal(response.status, 202);
    assert.equal((await response.json()).status, 'requested');
    const controlRequest = JSON.parse(fs.readFileSync(agentControlFile, 'utf8'));
    assert.equal(controlRequest.action, 'fetch_message_history');
    assert.deepEqual(controlRequest.messageKey, requestBody.messageKey);

    fs.writeFileSync(agentStatusFile, JSON.stringify({
      connectionState: 'disconnected',
      updatedAt: new Date().toISOString()
    }));
    const disconnectedResponse = await fetch(`${origin}/api/admin/agent-history`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody)
    });
    assert.equal(disconnectedResponse.status, 409);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('dashboard connect endpoint starts one local agent process when disconnected', async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-agent-connect-test-'));
  const agentStatusFile = path.join(temporaryDirectory, 'agent_status.json');
  const { EventEmitter } = await import('node:events');
  const child = new EventEmitter();
  child.exitCode = null;
  child.pid = 12345;
  child.unref = () => {};
  let launchCount = 0;
  const server = createAdminDashboardServer({
    agentStatusFile,
    launchAgent: () => {
      launchCount += 1;
      return child;
    }
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    fs.writeFileSync(agentStatusFile, JSON.stringify({
      connectionState: 'connected',
      updatedAt: new Date().toISOString()
    }));
    const activeResponse = await fetch(`${origin}/api/admin/agent-connect`, {
      method: 'POST',
      headers: { Origin: origin }
    });
    assert.equal(activeResponse.status, 409);
    assert.equal(launchCount, 0);

    fs.rmSync(agentStatusFile);
    const response = await fetch(`${origin}/api/admin/agent-connect`, {
      method: 'POST',
      headers: { Origin: origin }
    });
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { status: 'connecting', processId: child.pid });
    assert.equal(launchCount, 1);

    const duplicateResponse = await fetch(`${origin}/api/admin/agent-connect`, {
      method: 'POST',
      headers: { Origin: origin }
    });
    assert.equal(duplicateResponse.status, 409);
    assert.equal(launchCount, 1);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('dashboard requests contact sync only when the agent is connected', async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-contact-sync-test-'));
  const agentStatusFile = path.join(temporaryDirectory, 'agent_status.json');
  const contactSyncRequestsFile = path.join(temporaryDirectory, 'contact_sync_requests.json');
  const contactSyncStatusFile = path.join(temporaryDirectory, 'contact_sync_status.json');
  fs.writeFileSync(agentStatusFile, JSON.stringify({
    connectionState: 'connected',
    updatedAt: new Date().toISOString()
  }));
  const server = createAdminDashboardServer({
    readData: () => sampleData,
    agentStatusFile,
    contactSyncRequestsFile,
    contactSyncStatusFile
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const queuedResponse = await fetch(`${baseUrl}/api/admin/contact-sync`, {
      method: 'POST',
      headers: { Origin: baseUrl }
    });
    assert.equal(queuedResponse.status, 202);
    const queued = await queuedResponse.json();
    assert.equal(queued.status, 'queued');
    assert.ok(queued.id);

    const requests = JSON.parse(fs.readFileSync(contactSyncRequestsFile, 'utf8'));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].id, queued.id);
    const statusResponse = await fetch(`${baseUrl}/api/admin/contact-sync/${queued.id}`);
    assert.equal(statusResponse.status, 200);
    assert.equal((await statusResponse.json()).status, 'queued');

    const invalidOriginResponse = await fetch(`${baseUrl}/api/admin/contact-sync`, {
      method: 'POST',
      headers: { Origin: 'https://example.com' }
    });
    assert.equal(invalidOriginResponse.status, 403);

    fs.writeFileSync(agentStatusFile, JSON.stringify({
      connectionState: 'disconnected',
      updatedAt: new Date().toISOString()
    }));
    const disconnectedResponse = await fetch(`${baseUrl}/api/admin/contact-sync`, {
      method: 'POST',
      headers: { Origin: baseUrl }
    });
    assert.equal(disconnectedResponse.status, 503);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('agent logs API serves recent output and pairing QR only while fresh', async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-agent-runtime-test-'));
  const agentLogFile = path.join(temporaryDirectory, 'agent.log');
  const telegramAgentLogFile = path.join(temporaryDirectory, 'telegram_agent.log');
  const agentQrFile = path.join(temporaryDirectory, 'agent_qr.json');
  appendAgentLog('info', ['Agent is listening'], agentLogFile);
  appendAgentLog('info', ['Telegram polling started'], telegramAgentLogFile);
  writeAgentQr('test-pairing-token', agentQrFile);
  const server = createAdminDashboardServer({
    readData: () => sampleData,
    agentLogFile,
    telegramAgentLogFile,
    agentQrFile
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}/api/admin`;
    const logsResponse = await fetch(`${baseUrl}/agent-logs?limit=10`);
    assert.equal(logsResponse.status, 200);
    assert.match((await logsResponse.json()).lines[0], /\[info\] Agent is listening/);

    const telegramLogsResponse = await fetch(`${baseUrl}/telegram-agent-logs?limit=10`);
    assert.equal(telegramLogsResponse.status, 200);
    assert.match((await telegramLogsResponse.json()).lines[0], /\[info\] Telegram polling started/);

    const invalidLimit = await fetch(`${baseUrl}/agent-logs?limit=501`);
    assert.equal(invalidLimit.status, 400);
    const invalidTelegramLimit = await fetch(`${baseUrl}/telegram-agent-logs?limit=501`);
    assert.equal(invalidTelegramLimit.status, 400);

    const qrResponse = await fetch(`${baseUrl}/agent-qr`);
    const qr = await qrResponse.json();
    assert.equal(qrResponse.status, 200);
    assert.match(qr.qrSvg, /^<svg/);

    const expiredQr = JSON.parse(fs.readFileSync(agentQrFile, 'utf8'));
    expiredQr.updatedAt = new Date(Date.now() - 120_000).toISOString();
    fs.writeFileSync(agentQrFile, JSON.stringify(expiredQr));
    assert.equal((await (await fetch(`${baseUrl}/agent-qr`)).json()).qrSvg, null);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('agent media API exposes live upload progress and delivery results', async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-agent-media-test-'));
  const agentMediaActivityFile = path.join(temporaryDirectory, 'agent_media_activity.json');
  writeAgentMediaActivity({
    id: 'video-test',
    mediaType: 'video',
    label: 'Video',
    recipientJid: '1001@s.whatsapp.net',
    description: 'Lesson 2',
    status: 'uploading',
    loaded: 512,
    total: 1024,
    percent: 50,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  }, agentMediaActivityFile);
  const server = createAdminDashboardServer({
    readData: () => { throw new Error('Media activity must not read conversation history.'); },
    readContacts: () => sampleData.contacts,
    agentMediaActivityFile
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/agent-media`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      activities: [{
        id: 'video-test',
        mediaType: 'video',
        label: 'Video',
        recipientJid: '1001@s.whatsapp.net',
        studentName: 'Ali',
        description: 'Lesson 2',
        status: 'uploading',
        retryAvailable: false,
        loaded: 512,
        total: 1024,
        percent: 50,
        startedAt: JSON.parse(fs.readFileSync(agentMediaActivityFile, 'utf8')).activities[0].startedAt,
        updatedAt: JSON.parse(fs.readFileSync(agentMediaActivityFile, 'utf8')).activities[0].updatedAt
      }]
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('failed lesson videos expose a retry action and queue the exact activity', async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-agent-media-retry-test-'));
  const agentMediaActivityFile = path.join(temporaryDirectory, 'agent_media_activity.json');
  const agentStatusFile = path.join(temporaryDirectory, 'agent_status.json');
  const agentMediaRetryRequestsFile = path.join(temporaryDirectory, 'media_retry_requests.json');
  const lessonsFile = path.join(temporaryDirectory, 'lessons.json');
  const activity = {
    id: 'failed-video-1',
    mediaType: 'video',
    label: 'Video',
    recipientJid: '1001@s.whatsapp.net',
    description: 'Lesson one caption',
    status: 'failed',
    loaded: 256,
    total: 1024,
    percent: 25,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  writeAgentMediaActivity(activity, agentMediaActivityFile);
  writeAgentStatus('connected', new Date().toISOString(), null, agentStatusFile);
  fs.writeFileSync(lessonsFile, JSON.stringify({
    grade_3_secondary: {
      lessons: [{
        id: 'lesson_1',
        title: 'Lesson one',
        videoFile: 'media/lesson_1.mp4',
        caption: 'Lesson one caption'
      }]
    }
  }));
  const server = createAdminDashboardServer({
    readData: () => sampleData,
    readContacts: () => sampleData.contacts,
    agentMediaActivityFile,
    agentMediaRetryRequestsFile,
    agentStatusFile,
    lessonsFile
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const activitiesResponse = await fetch(`${origin}/api/admin/agent-media`);
    const activities = await activitiesResponse.json();
    assert.equal(activities.activities[0].retryAvailable, true);

    const retryResponse = await fetch(`${origin}/api/admin/agent-media/failed-video-1/retry`, {
      method: 'POST',
      headers: { origin },
      body: '{}'
    });
    assert.equal(retryResponse.status, 202);
    assert.deepEqual(await retryResponse.json(), {
      status: 'retrying',
      activityId: 'failed-video-1'
    });
    assert.equal(
      JSON.parse(fs.readFileSync(agentMediaActivityFile, 'utf8')).activities[0].status,
      'retrying'
    );
    assert.equal(
      JSON.parse(fs.readFileSync(agentMediaRetryRequestsFile, 'utf8'))[0].activityId,
      'failed-video-1'
    );
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('Telegram queue and video panels expose pause, update state, and retry controls', async t => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-telegram-runtime-test-'));
  t.after(() => fs.rmSync(temporaryDirectory, { recursive: true, force: true }));
  const telegramAgentStatusFile = path.join(temporaryDirectory, 'telegram_agent_status.json');
  const telegramUpdateQueueFile = path.join(temporaryDirectory, 'telegram_update_queue.json');
  const telegramAgentControlFile = path.join(temporaryDirectory, 'telegram_agent_control.json');
  const telegramProgressFile = path.join(temporaryDirectory, 'telegram_progress.json');
  const telegramLessonSkipRequestsFile = path.join(temporaryDirectory, 'telegram_lesson_skip_requests.json');
  const telegramAgentMediaActivityFile = path.join(temporaryDirectory, 'telegram_agent_media_activity.json');
  const telegramAgentMediaRetryRequestsFile = path.join(temporaryDirectory, 'telegram_media_retry_requests.json');
  const lessonsFile = path.join(temporaryDirectory, 'lessons.json');
  fs.writeFileSync(telegramAgentStatusFile, JSON.stringify({ connectionState: 'connected' }));
  fs.writeFileSync(lessonsFile, JSON.stringify({
    grade_3_secondary: {
      lessons: [{ id: 'lesson_1', videoFile: 'media/lesson_1.mp4' }]
    }
  }));
  fs.writeFileSync(telegramUpdateQueueFile, JSON.stringify({
    active: {
      update: {
        update_id: 2,
        message: {
          text: '/lesson',
          chat: { id: -100123, type: 'supergroup', title: 'Lessons' },
          from: { id: 45, first_name: 'Sara' }
        }
      },
      queuedAt: new Date().toISOString(),
      startedAt: new Date().toISOString(),
      detail: 'Sending Grammar lesson 1: Welcome'
    },
    waiting: [{
      update: {
        update_id: 1,
        message: {
          text: 'private student answer',
          chat: { id: -100123, type: 'supergroup', title: 'Lessons' },
          from: { id: 44, first_name: 'Ali' }
        }
      },
      queuedAt: new Date().toISOString()
    }],
    updatedAt: new Date().toISOString()
  }));
  fs.writeFileSync(telegramProgressFile, JSON.stringify({
    'telegram:-100123:44': {
      name: 'Ali',
      telegramUserId: 44,
      telegramChatId: '-100123',
      telegramPrivateChatId: '44'
    },
    'telegram:-100123:45': { name: 'Sara', telegramUserId: 45 }
  }));
  const adminActionQueue = new LessonSkipQueue(telegramLessonSkipRequestsFile);
  const processingRequest = adminActionQueue.enqueue({
    requestType: 'send_lesson',
    studentKey: 'telegram:-100123:44',
    userId: '44',
    currentLessonId: 'lesson_1',
    nextLessonId: 'lesson_10',
    nextLessonTitle: 'Lesson 10'
  }).request;
  adminActionQueue.enqueue({
    requestType: 'regrade_task',
    studentKey: 'telegram:-100123:45',
    userId: '45',
    currentLessonId: 'lesson_2',
    nextLessonId: 'lesson_2',
    nextLessonTitle: 'Recheck latest task answers'
  });
  adminActionQueue.claimNext();
  writeAgentMediaActivity({
    id: 'telegram-failed-video-1',
    platform: 'Telegram',
    mediaType: 'video',
    recipientJid: '44',
    studentName: 'Ali',
    description: 'Lesson 1',
    lessonId: 'lesson_1',
    videoFile: 'media/lesson_1.mp4',
    grade: 'grade_3_secondary',
    lessonIndex: 0,
    studentKey: 'telegram:-100123:44',
    status: 'failed',
    total: 1024,
    updatedAt: new Date().toISOString()
  }, telegramAgentMediaActivityFile);
  const server = createAdminDashboardServer({
    readData: () => sampleData,
    telegramAgentStatusFile,
    telegramUpdateQueueFile,
    telegramAgentControlFile,
    telegramProgressFile,
    telegramLessonSkipRequestsFile,
    telegramAgentMediaActivityFile,
    telegramAgentMediaRetryRequestsFile,
    lessonsFile
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const queueResponse = await fetch(`${origin}/api/admin/telegram-chat-queue`);
    const queue = await queueResponse.json();
    assert.equal(queueResponse.status, 200);
    assert.equal(queue.active.detail, 'Sending Grammar lesson 1: Welcome');
    assert.equal(queue.activeEntries.length, 1);
    assert.equal(queue.activeEntries[0].id, queue.active.id);
    assert.equal(queue.waiting[0].name, 'Ali');
    assert.equal(JSON.stringify(queue).includes('private student answer'), false);
    assert.deepEqual(queue.adminActions.map(action => ({
      name: action.name,
      action: action.action,
      status: action.status
    })), [
      { name: 'Ali', action: 'Send Lesson 10', status: 'processing' },
      { name: 'Sara', action: 'Recheck latest task answers', status: 'queued' }
    ]);
    assert.equal(queue.adminActions[0].id, processingRequest.id);

    const pauseResponse = await fetch(`${origin}/api/admin/telegram-chat-queue-mode`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ paused: true })
    });
    assert.equal(pauseResponse.status, 202);
    assert.equal(JSON.parse(fs.readFileSync(telegramAgentControlFile, 'utf8')).paused, true);

    const mediaResponse = await fetch(`${origin}/api/admin/telegram-agent-media`);
    const media = await mediaResponse.json();
    assert.equal(mediaResponse.status, 200);
    assert.equal(media.activities[0].retryAvailable, true);

    const telegramProgress = JSON.parse(fs.readFileSync(telegramProgressFile, 'utf8'));
    delete telegramProgress['telegram:-100123:44'].telegramPrivateChatId;
    fs.writeFileSync(telegramProgressFile, JSON.stringify(telegramProgress));
    const blockedRetry = await fetch(
      `${origin}/api/admin/telegram-agent-media/telegram-failed-video-1/retry`,
      {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: '{}'
      }
    );
    assert.equal(blockedRetry.status, 409);
    assert.match((await blockedRetry.json()).error, /start a private chat/);
    telegramProgress['telegram:-100123:44'].telegramPrivateChatId = '44';
    fs.writeFileSync(telegramProgressFile, JSON.stringify(telegramProgress));

    const retryResponse = await fetch(
      `${origin}/api/admin/telegram-agent-media/telegram-failed-video-1/retry`,
      {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: '{}'
      }
    );
    assert.equal(retryResponse.status, 202);
    assert.equal(
      JSON.parse(fs.readFileSync(telegramAgentMediaActivityFile, 'utf8')).activities[0].status,
      'retrying'
    );
    assert.equal(consumeAgentMediaRetryRequests(telegramAgentMediaRetryRequestsFile)[0].activityId,
      'telegram-failed-video-1');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('lesson broadcast preview queues only eligible Es contacts inactive for over ten days', async () => {
  const previousAllowedNumbers = config.allowedNumbers;
  const previousBlockedNumbers = config.blockedNumbers;
  config.allowedNumbers = 'all';
  config.blockedNumbers = [];
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-lesson-broadcast-test-'));
  const lessonMediaDirectory = path.join(temporaryDirectory, 'media', 'lessons');
  const videoPath = path.join(lessonMediaDirectory, 'grade_1_primary', 'lesson.mp4');
  fs.mkdirSync(path.dirname(videoPath), { recursive: true });
  fs.writeFileSync(videoPath, Buffer.from('lesson video'));
  const lessonsFile = path.join(temporaryDirectory, 'lessons.json');
  fs.writeFileSync(lessonsFile, JSON.stringify({
    grade_1_primary: {
      lessons: [{
        id: 'lesson_1',
        title: 'Lesson One',
        caption: 'Watch lesson one',
        videoFile: videoPath
      }]
    }
  }));
  const now = Date.now();
  const contacts = {
    '249111111111@s.whatsapp.net': {
      name: 'Inactive Es',
      isEs: true,
      savedInAddressBook: true
    },
    '249222222222@s.whatsapp.net': {
      name: 'Recent Es',
      isEs: true,
      savedInAddressBook: true
    },
    '249333333333@s.whatsapp.net': {
      name: 'Opted Out Es',
      isEs: true,
      savedInAddressBook: true
    },
    '249444444444@s.whatsapp.net': {
      name: 'Unknown Activity Es',
      isEs: true,
      savedInAddressBook: true
    }
  };
  const whatsappChatActivityFile = path.join(temporaryDirectory, 'chat_activity.json');
  fs.writeFileSync(whatsappChatActivityFile, JSON.stringify({
    '249111111111@s.whatsapp.net': now - 11 * 24 * 60 * 60 * 1000,
    '249222222222@s.whatsapp.net': now - 2 * 24 * 60 * 60 * 1000,
    '249333333333@s.whatsapp.net': now - 15 * 24 * 60 * 60 * 1000
  }));
  const followUpStateFile = path.join(temporaryDirectory, 'follow-up.json');
  fs.writeFileSync(followUpStateFile, JSON.stringify({
    optedOutJids: ['249333333333@s.whatsapp.net']
  }));
  const requestsFile = path.join(temporaryDirectory, 'broadcast_requests.json');
  const server = createAdminDashboardServer({
    readData: () => { throw new Error('Lesson broadcast must not read conversation history.'); },
    readContacts: () => contacts,
    whatsappChatActivityFile,
    followUpStateFile,
    blockedContactsFile: path.join(temporaryDirectory, 'blocked.json'),
    broadcastFiles: {
      requests: requestsFile,
      state: path.join(temporaryDirectory, 'broadcast_state.json')
    },
    lessonsFile,
    lessonMediaDirectory
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const query = new URLSearchParams({
      gradeKey: 'grade_1_primary',
      lessonId: 'lesson_1',
      isStandalone: 'false'
    });
    const previewResponse = await fetch(`${origin}/api/admin/curriculum/lesson-broadcast?${query}`);
    assert.equal(previewResponse.status, 200);
    const preview = await previewResponse.json();
    assert.equal(preview.title, 'Lesson One');
    assert.equal(preview.total, 1);
    assert.equal(preview.inactiveDays, 10);

    fs.writeFileSync(whatsappChatActivityFile, JSON.stringify({
      '249111111111@s.whatsapp.net': now - 1 * 24 * 60 * 60 * 1000,
      '249222222222@s.whatsapp.net': now - 2 * 24 * 60 * 60 * 1000,
      '249333333333@s.whatsapp.net': now - 15 * 24 * 60 * 60 * 1000
    }));
    const changedRecipientsResponse = await fetch(`${origin}/api/admin/curriculum/lesson-broadcast`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ previewId: preview.previewId })
    });
    assert.equal(changedRecipientsResponse.status, 409);
    assert.equal(fs.existsSync(requestsFile), false);

    fs.writeFileSync(whatsappChatActivityFile, JSON.stringify({
      '249111111111@s.whatsapp.net': now - 11 * 24 * 60 * 60 * 1000,
      '249222222222@s.whatsapp.net': now - 2 * 24 * 60 * 60 * 1000,
      '249333333333@s.whatsapp.net': now - 15 * 24 * 60 * 60 * 1000
    }));
    const queuedResponse = await fetch(`${origin}/api/admin/curriculum/lesson-broadcast`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ previewId: preview.previewId })
    });
    assert.equal(queuedResponse.status, 202);
    assert.equal((await queuedResponse.json()).total, 1);
    const [job] = JSON.parse(fs.readFileSync(requestsFile, 'utf8'));
    assert.deepEqual(job.jids, ['249111111111@s.whatsapp.net']);
    assert.deepEqual(job.lessonVideo, {
      title: 'Lesson One',
      caption: 'Watch lesson one',
      videoFile: path.join('grade_1_primary', 'lesson.mp4')
    });
    assert.equal(job.recipientType, 'es');
    assert.equal(job.inactiveDays, 10);
  } finally {
    config.allowedNumbers = previousAllowedNumbers;
    config.blockedNumbers = previousBlockedNumbers;
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('chat queue API returns the current ordered agent workload', async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-chat-queue-test-'));
  const incomingChatQueueFile = path.join(temporaryDirectory, 'incoming_chat_queue.json');
  const queueSnapshot = {
    active: {
      jid: '1001@s.whatsapp.net',
      name: 'Ali',
      position: 1,
      queuedAt: '2026-10-20T10:00:00.000Z',
      startedAt: '2026-10-20T10:00:06.000Z'
    },
    waiting: [{
      jid: '1002@s.whatsapp.net',
      name: 'Sara',
      position: 2,
      queuedAt: '2026-10-20T10:00:02.000Z'
    }],
    paused: false,
    updatedAt: '2026-10-20T10:00:06.000Z'
  };
  fs.writeFileSync(incomingChatQueueFile, JSON.stringify(queueSnapshot));
  const server = createAdminDashboardServer({ incomingChatQueueFile });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/chat-queue`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), queueSnapshot);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('student workbook API reports current data and downloads an Excel file', async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-student-workbook-test-'));
  const studentWorkbookFile = path.join(temporaryDirectory, 'students.xlsx');
  const server = createAdminDashboardServer({
    readData: () => sampleData,
    studentWorkbookFile
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}/api/admin`;
    const statusResponse = await fetch(`${baseUrl}/student-workbook`);
    assert.equal(statusResponse.status, 200);
    const status = await statusResponse.json();
    assert.equal(status.state, 'ready');
    assert.ok(status.students > 0);

    const downloadResponse = await fetch(`${baseUrl}/student-workbook.xlsx`);
    assert.equal(downloadResponse.status, 200);
    assert.match(
      downloadResponse.headers.get('content-type'),
      /application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet/
    );
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(Buffer.from(await downloadResponse.arrayBuffer()));
    assert.ok(workbook.getWorksheet('Students'));
    assert.ok(workbook.getWorksheet('Conversation History'));
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('Overview workbook refreshes when source data changes without duplicating today', async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-overview-workbook-test-'));
  const telegramProgressFile = path.join(temporaryDirectory, 'telegram_progress.json');
  const lessonsFile = path.join(temporaryDirectory, 'lessons.json');
  const telegramStudentGenderFile = path.join(temporaryDirectory, 'telegram_student_gender.json');
  const broadcastRequestsFile = path.join(temporaryDirectory, 'broadcast_requests.json');
  const broadcastStateFile = path.join(temporaryDirectory, 'broadcast_state.json');
  const overviewWorkbookFile = path.join(temporaryDirectory, 'overview.xlsx');
  const server = createAdminDashboardServer({
    lessonsFile,
    telegramProgressFile,
    telegramStudentGenderFile,
    telegramUserBroadcastFiles: {
      requests: broadcastRequestsFile,
      state: broadcastStateFile
    },
    overviewWorkbookFile,
    overviewGoogleSheetStateFile: path.join(temporaryDirectory, 'google_sheets_state.json'),
    telegramGroupId: '-1001',
    telegramMemberCountProvider: async () => 10
  });

  fs.writeFileSync(telegramProgressFile, '{}');
  fs.writeFileSync(lessonsFile, JSON.stringify({
    grade_3_secondary: { name: 'Third Secondary', lessons: [] }
  }));
  fs.writeFileSync(telegramStudentGenderFile, '{}');
  fs.writeFileSync(broadcastRequestsFile, '{}');
  fs.writeFileSync(broadcastStateFile, '{}');

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const statusUrl = `http://127.0.0.1:${server.address().port}/api/admin/overview-workbook`;
    const getStatus = async () => {
      const response = await fetch(statusUrl);
      assert.equal(response.status, 200);
      return response.json();
    };
    const waitForStatus = async predicate => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const status = await getStatus();
        if (predicate(status)) return status;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      throw new Error('Timed out waiting for the Overview workbook to refresh.');
    };
    const waitForUpdate = previousStatus => waitForStatus(status =>
      status.state === 'ready' && status.updatedAt !== previousStatus.updatedAt);
    const initialStatus = await waitForStatus(status => status.state === 'ready');

    fs.writeFileSync(telegramProgressFile, JSON.stringify({
      'telegram:-1001:44': {
        telegramChatId: '-1001',
        telegramUserId: '44',
        grade: 'grade_3_secondary',
        groupJoinedAt: new Date().toISOString(),
        status: 'awaiting_task'
      }
    }));

    let refreshedStatus = await waitForUpdate(initialStatus);
    fs.writeFileSync(telegramStudentGenderFile, JSON.stringify({
      'telegram:-1001:44': 'female'
    }));
    refreshedStatus = await waitForUpdate(refreshedStatus);

    fs.writeFileSync(lessonsFile, JSON.stringify({
      grade_3_secondary: {
        name: 'Third Secondary',
        lessons: [{ id: 'lesson-1', title: 'Lesson 1' }]
      }
    }));
    refreshedStatus = await waitForUpdate(refreshedStatus);

    fs.writeFileSync(broadcastStateFile, JSON.stringify({
      onlineGroupMembersCount: 6,
      onlineGroupMembersUpdatedAt: new Date().toISOString()
    }));
    refreshedStatus = await waitForUpdate(refreshedStatus);
    assert.equal(refreshedStatus.snapshots, 1);

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(overviewWorkbookFile);
    const overview = workbook.getWorksheet('Daily Overview');
    assert.equal(overview.rowCount, 2);
    assert.equal(overview.getRow(2).getCell(3).value, 1);
    assert.equal(overview.getRow(2).getCell(4).value, 1);
    assert.equal(overview.getRow(2).getCell(14).value, 1);
    assert.equal(overview.getRow(2).getCell(16).value, 6);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('dashboard event stream pushes Telegram progress updates', async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-events-test-'));
  const telegramProgressFile = path.join(temporaryDirectory, 'telegram_progress.json');
  const telegramLessonSkipRequestsFile = path.join(
    temporaryDirectory,
    'telegram_lesson_skip_requests.json'
  );
  const telegramDashboardChatRepliesFile = path.join(
    temporaryDirectory,
    'telegram_dashboard_chat_replies.json'
  );
  const telegramAgentMediaActivityFile = path.join(
    temporaryDirectory,
    'telegram_agent_media_activity.json'
  );
  const server = createAdminDashboardServer({
    readData: () => sampleData,
    telegramProgressFile,
    telegramLessonSkipRequestsFile,
    telegramDashboardChatRepliesFile,
    telegramAgentMediaActivityFile
  });
  const controller = new AbortController();
  let reader;

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/api/admin/events`,
      { signal: controller.signal }
    );
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    reader = response.body.getReader();
    const decoder = new TextDecoder();
    const initialEvent = decoder.decode((await reader.read()).value);
    assert.match(initialEvent, /event: connected/);

    fs.writeFileSync(telegramProgressFile, JSON.stringify({ 'telegram:-100123:44': {} }));
    const update = await Promise.race([
      reader.read().then(result => decoder.decode(result.value)),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for dashboard update.')), 2_000))
    ]);
    assert.match(update, /event: dashboard-update/);
    assert.match(update, /telegram_progress\.json/);

    fs.writeFileSync(telegramLessonSkipRequestsFile, JSON.stringify([{
      id: 'recheck-1',
      studentKey: 'telegram:-100123:44',
      status: 'processing'
    }]));
    const queueUpdate = await Promise.race([
      reader.read().then(result => decoder.decode(result.value)),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for lesson queue update.')), 2_000))
    ]);
    assert.match(queueUpdate, /event: dashboard-update/);
    assert.match(queueUpdate, /telegram_lesson_skip_requests\.json/);

    fs.writeFileSync(telegramDashboardChatRepliesFile, JSON.stringify({
      'telegram:-100123:44': [{
        role: 'bot',
        text: 'Reply from the dashboard',
        timestamp: new Date().toISOString()
      }]
    }));
    const replyUpdate = await Promise.race([
      reader.read().then(result => decoder.decode(result.value)),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for a student chat reply update.')), 2_000))
    ]);
    assert.match(replyUpdate, /event: dashboard-update/);
    assert.match(replyUpdate, /telegram_dashboard_chat_replies\.json/);

    fs.writeFileSync(telegramAgentMediaActivityFile, JSON.stringify({ activities: [] }));
    const mediaUpdate = await Promise.race([
      reader.read().then(result => decoder.decode(result.value)),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for Telegram media update.')), 2_000))
    ]);
    assert.match(mediaUpdate, /event: dashboard-update/);
    assert.match(mediaUpdate, /telegram_agent_media_activity\.json/);
  } finally {
    controller.abort();
    if (reader) await reader.cancel().catch(() => {});
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('broadcast API queues only eligible recipients and supports stopping a queued job', async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-broadcast-test-'));
  const server = createAdminDashboardServer({
    readData: () => ({
      ...sampleData,
      whatsappChatActivity: { '1001@s.whatsapp.net': 1_700_000_000 }
    }),
    broadcastFiles: {
      requests: path.join(temporaryDirectory, 'requests.json'),
      state: path.join(temporaryDirectory, 'state.json')
    }
  });

  test('broadcast API lists and queues non-Es tracked chats without accepting Es targets', async () => {
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-non-es-broadcast-test-'));
    const regularJid = '1006@s.whatsapp.net';
    const data = {
      ...sampleData,
      contacts: {
        ...sampleData.contacts,
        [regularJid]: { name: 'Amina', isEs: false, savedInAddressBook: false }
      },
      history: {
        ...sampleData.history,
        [regularJid]: [{ role: 'client', text: 'Please help', timestamp: 1_700_000_000 }]
      }
    };
    const server = createAdminDashboardServer({
      readData: () => data,
      broadcastFiles: {
        requests: path.join(temporaryDirectory, 'requests.json'),
        state: path.join(temporaryDirectory, 'state.json')
      }
    });

    try {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const origin = `http://127.0.0.1:${server.address().port}`;
      const recipientsResponse = await fetch(
        `${origin}/api/admin/broadcast-recipients?recipientType=non-es&limit=5000`
      );
      assert.equal(recipientsResponse.status, 200);
      const recipients = await recipientsResponse.json();
      assert.ok(recipients.contacts.some(contact => contact.jid === regularJid));
      assert.ok(!recipients.contacts.some(contact => contact.jid === '1001@s.whatsapp.net'));
      assert.ok(!recipients.contacts.some(contact => contact.jid === '1005@s.whatsapp.net'));

      const url = `${origin}/api/admin/broadcasts`;
      const mismatchedResponse = await fetch(url, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'Hello',
          jids: ['1001@s.whatsapp.net'],
          recipientType: 'non-es'
        })
      });
      assert.equal(mismatchedResponse.status, 400);

      const queuedResponse = await fetch(url, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'Hello Amina',
          jids: [regularJid],
          recipientType: 'non-es'
        })
      });
      assert.equal(queuedResponse.status, 202);
      const requests = JSON.parse(fs.readFileSync(path.join(temporaryDirectory, 'requests.json'), 'utf8'));
      assert.equal(requests[0].recipientType, 'non-es');
      assert.deepEqual(requests[0].jids, [regularJid]);
    } finally {
      await new Promise(resolve => server.close(resolve));
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  test('Telegram account announcements include only private-chat opt-ins and can be cancelled', async () => {
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-telegram-broadcast-test-'));
    const progressFile = path.join(temporaryDirectory, 'telegram_progress.json');
    const requestsFile = path.join(temporaryDirectory, 'telegram_broadcasts.json');
    const stateFile = path.join(temporaryDirectory, 'telegram_broadcast_state.json');
    fs.writeFileSync(progressFile, JSON.stringify({
      'telegram:-1001:11': {
        name: 'Opted-in learner',
        telegramUserId: 11,
        telegramChatId: '-1001',
        telegramPrivateChatId: '11',
        telegramAnnouncementsOptIn: true,
        lessonsCompleted: 4
      },
      'telegram:-1001:12': {
        name: 'Opted-out learner',
        telegramUserId: 12,
        telegramChatId: '-1001',
        telegramPrivateChatId: '12',
        telegramAnnouncementsOptIn: false
      },
      'telegram:-1001:13': {
        name: 'Not started privately',
        telegramUserId: 13,
        telegramChatId: '-1001',
        telegramAnnouncementsOptIn: true
      },
      'telegram:-1002:14': {
        name: 'Opted-in learner from another group',
        telegramUserId: 14,
        telegramChatId: '-1002',
        telegramPrivateChatId: '14',
        telegramAnnouncementsOptIn: true
      },
      'telegram:-1001:15': {
        name: 'Returning lesson learner',
        telegramUserId: 15,
        telegramChatId: '-1001',
        telegramPrivateChatId: '15',
        currentLessonId: 'lesson_2'
      }
    }));
    const server = createAdminDashboardServer({
      telegramProgressFile: progressFile,
      telegramGroupId: '-1001',
      telegramUserBroadcastFiles: { requests: requestsFile, state: stateFile }
    });

    try {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const origin = `http://127.0.0.1:${server.address().port}`;
      const url = `${origin}/api/admin/telegram-user-broadcasts`;
      const summary = await (await fetch(url)).json();
      assert.equal(summary.optedInCount, 2);
      assert.equal('optedInStudents' in summary, false);
      assert.equal(summary.workerConnected, false);
      const recipients = await (await fetch(`${url}?includeStudents=true`)).json();
      assert.deepEqual(
        recipients.optedInStudents.map(student => student.name),
        ['Opted-in learner', 'Returning lesson learner']
      );
      assert.deepEqual(
        recipients.optedInStudents.map(student => student.userId),
        ['11', '15']
      );
      assert.deepEqual(
        recipients.optedInStudents.map(student => student.lessonsCompleted),
        [4, 0]
      );
      assert.equal(recipients.optedInOffset, 0);
      const nextRecipients = await (await fetch(`${url}?includeStudents=true&offset=1`)).json();
      assert.deepEqual(nextRecipients.optedInStudents.map(student => student.name), ['Returning lesson learner']);

      fs.writeFileSync(requestsFile, JSON.stringify([{
        id: 'legacy-broadcast',
        text: 'Old announcement',
        recipients: [{ userId: '11' }],
        createdAt: '2026-11-01T00:00:00.000Z',
        cancelled: false
      }]));
      const legacyJob = (await (await fetch(url)).json()).jobs[0];
      assert.equal(legacyJob.status, 'needs_review');
      fs.writeFileSync(requestsFile, JSON.stringify([]));

      const denied = await fetch(url, {
        method: 'POST',
        headers: { Origin: 'http://example.com', 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Announcement' })
      });
      assert.equal(denied.status, 403);

      const queuedResponse = await fetch(url, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '  Announcement  ' })
      });
      assert.equal(queuedResponse.status, 202);
      const queued = await queuedResponse.json();
      const requests = JSON.parse(fs.readFileSync(requestsFile, 'utf8'));
      assert.equal(requests.length, 1);
      assert.equal(requests[0].text, 'Announcement');
      assert.deepEqual(requests[0].recipients, [
        { userId: '11' },
        { userId: '15' }
      ]);
      const queuedState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      assert.equal(queuedState.jobs[queued.id].status, 'queued');

      const cancelled = await fetch(url, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'cancel', id: queued.id })
      });
      assert.equal(cancelled.status, 200);
      const refreshed = await (await fetch(url)).json();
      assert.equal(refreshed.jobs[0].status, 'cancelled');

      fs.writeFileSync(stateFile, JSON.stringify({
        jobs: {
          [queued.id]: {
            status: 'running',
            total: 2,
            sent: 1,
            skipped: 0,
            uncertain: 0,
            nextIndex: 1,
            recipientResults: [
              { index: 0, userId: '11', name: 'Opted-in learner', status: 'sent' }
            ]
          }
        }
      }));
      const inProgressJob = (await (await fetch(`${url}?jobId=${queued.id}`)).json()).jobs[0];
      assert.deepEqual(inProgressJob.recipientOutcomes.remaining.map(recipient => recipient.name), [
        'Returning lesson learner'
      ]);

      fs.writeFileSync(stateFile, JSON.stringify({
        jobs: {
          [queued.id]: {
            status: 'failed',
            total: 2,
            sent: 1,
            skipped: 0,
            uncertain: 1,
            nextIndex: 1,
            recipientResults: [
              { index: 0, userId: '11', name: 'Opted-in learner', status: 'sent' },
              {
                index: 1,
                userId: '15',
                name: 'Returning lesson learner',
                status: 'uncertain',
                reason: 'Telegram send failed'
              }
            ],
            error: 'Telegram send failed'
          }
        }
      }));
      const detailedJob = (await (await fetch(`${url}?jobId=${queued.id}`)).json()).jobs[0];
      assert.equal(detailedJob.recipientDetailsComplete, true);
      assert.deepEqual(detailedJob.recipientOutcomes.sent.map(recipient => recipient.name), [
        'Opted-in learner'
      ]);
      assert.deepEqual(detailedJob.recipientOutcomes.uncertain.map(recipient => ({
        name: recipient.name,
        reason: recipient.reason
      })), [{
        name: 'Returning lesson learner',
        reason: 'Telegram send failed'
      }]);
      assert.deepEqual(detailedJob.recipientOutcomes.skipped, []);
      assert.deepEqual(detailedJob.recipientOutcomes.remaining, []);
      const summaryJobs = (await (await fetch(url)).json()).jobs;
      assert.equal('recipientOutcomes' in summaryJobs[0], false);

      const expandedProgress = JSON.parse(fs.readFileSync(progressFile, 'utf8'));
      for (let index = 0; index < 31; index += 1) {
        const userId = 100 + index;
        expandedProgress[`telegram:-1001:${userId}`] = {
          name: `Eligible learner ${index}`,
          telegramUserId: userId,
          telegramChatId: '-1001',
          telegramPrivateChatId: String(userId),
          telegramAnnouncementsOptIn: true
        };
      }
      fs.writeFileSync(progressFile, JSON.stringify(expandedProgress));
      const firstPage = await (await fetch(`${url}?includeStudents=true`)).json();
      assert.equal(firstPage.optedInCount, 33);
      assert.equal(firstPage.optedInStudents.length, 30);
      const finalPage = await (await fetch(`${url}?includeStudents=true&offset=30`)).json();
      assert.equal(finalPage.optedInStudents.length, 3);
      expandedProgress['telegram:-1001:11'].lessonsCompleted = 5;
      fs.writeFileSync(progressFile, JSON.stringify(expandedProgress));
      const updatedRecipients = await (await fetch(`${url}?includeStudents=true`)).json();
      assert.equal(updatedRecipients.optedInStudents[0].lessonsCompleted, 5);

      const personalizedWithoutName = await fetch(url, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'Special discount for you',
          personalized: true,
          expectedCount: 33
        })
      });
      assert.equal(personalizedWithoutName.status, 400);

      const stalePreview = await fetch(url, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'Hello {{name}}',
          personalized: true,
          expectedCount: 32
        })
      });
      assert.equal(stalePreview.status, 409);

      const staleExclusion = await fetch(url, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'Hello {{name}}',
          personalized: true,
          expectedCount: 33,
          excludedUserIds: ['9999']
        })
      });
      assert.equal(staleExclusion.status, 409);

      const noRecipientsSelected = await fetch(url, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'Hello {{name}}',
          personalized: true,
          expectedCount: 33,
          excludedUserIds: [
            '11',
            '15',
            ...Array.from({ length: 31 }, (_, index) => String(100 + index))
          ]
        })
      });
      assert.equal(noRecipientsSelected.status, 409);

      const personalizedResponse = await fetch(url, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'Hello {{name}}, enjoy your discount.',
          personalized: true,
          expectedCount: 33,
          excludedUserIds: ['11']
        })
      });
      assert.equal(personalizedResponse.status, 202);
      const queuedPersonalized = await personalizedResponse.json();
      assert.equal(queuedPersonalized.total, 32);
      const updatedRequests = JSON.parse(fs.readFileSync(requestsFile, 'utf8'));
      assert.equal(updatedRequests[1].personalized, true);
      assert.equal(updatedRequests[1].text, 'Hello {{name}}, enjoy your discount.');
      assert.deepEqual(updatedRequests[1].excludedUserIds, ['11']);
      assert.equal(updatedRequests[1].recipients.some(recipient => recipient.userId === '11'), false);
      assert.equal(updatedRequests[1].recipients.length, 32);

      const rosterUpdatedAt = new Date().toISOString();
      const groupRoster = [
        {
          userId: '201',
          name: 'Group member without bot chat',
          presence: 'online',
          joinedAt: '2026-10-10T23:30:00.000Z'
        },
        {
          userId: '202',
          name: 'Opted-out group member',
          presence: 'offline',
          joinedAt: '2026-10-11T00:30:00.000Z'
        },
        { userId: '203', name: 'Another group member', presence: 'unknown' }
      ];
      const progressWithPrivateChats = JSON.parse(fs.readFileSync(progressFile, 'utf8'));
      progressWithPrivateChats['telegram:-1001:202'] = {
        telegramChatId: '-1001',
        telegramUserId: 202,
        telegramPrivateChatId: '202'
      };
      fs.writeFileSync(progressFile, JSON.stringify(progressWithPrivateChats));
      fs.writeFileSync(stateFile, JSON.stringify({
        jobs: {},
        worker: { connected: true, lastHeartbeatAt: new Date().toISOString() },
        groupRoster,
        groupRosterSyncedAt: new Date().toISOString(),
        groupRosterUpdatedAt: rosterUpdatedAt
      }));
      const groupPreview = await (await fetch(
        `${url}?audience=group-members&includeStudents=true`
      )).json();
      assert.equal(groupPreview.groupMemberCount, 3);
      assert.equal(groupPreview.allGroupMemberCount, 3);
      assert.deepEqual(groupPreview.groupMembers.map(member => member.userId), [
        '201',
        '202',
        '203'
      ]);
      assert.deepEqual(groupPreview.groupMembers.map(member => member.name), [
        'Group member without bot chat',
        'Opted-out group member',
        'Another group member'
      ]);
      assert.deepEqual(groupPreview.groupMembers.map(member => member.hasPrivateChat), [
        false,
        true,
        false
      ]);
      assert.deepEqual(groupPreview.groupMembers.map(member => member.joinedAt), [
        '2026-10-10T23:30:00.000Z',
        '2026-10-11T00:30:00.000Z',
        null
      ]);
      const utcJoinDatePreview = await (await fetch(
        `${url}?audience=group-members&includeStudents=true&joinedAfter=2026-10-10&joinedBefore=2026-10-10&timeZone=UTC`
      )).json();
      assert.equal(utcJoinDatePreview.groupMemberCount, 1);
      assert.equal(utcJoinDatePreview.allGroupMemberCount, 3);
      assert.equal(utcJoinDatePreview.unknownGroupJoinDateCount, 1);
      assert.deepEqual(utcJoinDatePreview.groupMembers.map(member => member.userId), ['201']);
      const localJoinDatePreview = await (await fetch(
        `${url}?audience=group-members&includeStudents=true&joinedAfter=2026-10-11&joinedBefore=2026-10-11&timeZone=Africa%2FKhartoum`
      )).json();
      assert.equal(localJoinDatePreview.groupMemberCount, 2);
      assert.deepEqual(localJoinDatePreview.groupMembers.map(member => member.userId), ['201', '202']);
      const invalidJoinDatePreview = await fetch(
        `${url}?audience=group-members&joinedAfter=2026-02-30`
      );
      assert.equal(invalidJoinDatePreview.status, 400);
      const reversedJoinDatePreview = await fetch(
        `${url}?audience=group-members&joinedAfter=2026-10-12&joinedBefore=2026-10-11`
      );
      assert.equal(reversedJoinDatePreview.status, 400);
      const noPrivateMessagePreview = await (await fetch(
        `${url}?audience=group-members&filter=not-messaged-privately&includeStudents=true`
      )).json();
      assert.equal(noPrivateMessagePreview.groupMemberCount, 2);
      assert.equal(noPrivateMessagePreview.allGroupMemberCount, 3);
      assert.deepEqual(noPrivateMessagePreview.groupMembers.map(member => member.userId), [
        '201',
        '203'
      ]);
      const onlinePreview = await (await fetch(
        `${url}?audience=group-members&filter=online-only&includeStudents=true`
      )).json();
      assert.equal(onlinePreview.groupMemberCount, 1);
      assert.equal(onlinePreview.groupMembers[0].userId, '201');
      assert.equal(onlinePreview.groupMembers[0].name, 'Group member without bot chat');

      const staleRoster = await fetch(url, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'Hello {{name}}',
          personalized: true,
          audience: 'group-members',
          expectedCount: 3,
          expectedRosterUpdatedAt: new Date(Date.parse(rosterUpdatedAt) - 1000).toISOString(),
          expectedAudienceVersion: groupPreview.groupAudienceVersion
        })
      });
      assert.equal(staleRoster.status, 409);

      const groupOfferResponse = await fetch(url, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'Hello {{name}}, enjoy your discount.',
          personalized: true,
          audience: 'group-members',
          audienceFilter: 'all',
          expectedCount: 3,
          expectedRosterUpdatedAt: rosterUpdatedAt,
          expectedAudienceVersion: groupPreview.groupAudienceVersion,
          excludedUserIds: ['202']
        })
      });
      assert.equal(groupOfferResponse.status, 202);
      const groupOffer = await groupOfferResponse.json();
      assert.equal(groupOffer.total, 2);
      const groupRequests = JSON.parse(fs.readFileSync(requestsFile, 'utf8'));
      const queuedGroupOffer = groupRequests.find(request => request.id === groupOffer.id);
      assert.equal(queuedGroupOffer.audience, 'group-members');
      assert.deepEqual(queuedGroupOffer.recipients, [
        { userId: '201', name: 'Group member without bot chat' },
        { userId: '203', name: 'Another group member' }
      ]);
      const dateFilteredOfferResponse = await fetch(url, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'Hello {{name}}, a date-filtered offer.',
          personalized: true,
          audience: 'group-members',
          audienceFilter: 'all',
          joinedAfter: '2026-10-10',
          joinedBefore: '2026-10-10',
          timeZone: 'UTC',
          expectedCount: utcJoinDatePreview.groupMemberCount,
          expectedRosterUpdatedAt: utcJoinDatePreview.groupRosterUpdatedAt,
          expectedAudienceVersion: utcJoinDatePreview.groupAudienceVersion
        })
      });
      assert.equal(dateFilteredOfferResponse.status, 202);
      const dateFilteredOffer = await dateFilteredOfferResponse.json();
      assert.equal(dateFilteredOffer.total, 1);
      const dateFilteredRequest = JSON.parse(fs.readFileSync(requestsFile, 'utf8'))
        .find(request => request.id === dateFilteredOffer.id);
      assert.equal(dateFilteredRequest.joinedAfter, '2026-10-10');
      assert.equal(dateFilteredRequest.joinedBefore, '2026-10-10');
      assert.equal(dateFilteredRequest.timeZone, 'UTC');
      assert.deepEqual(dateFilteredRequest.recipients, [
        { userId: '201', name: 'Group member without bot chat' }
      ]);
      const onlineOfferResponse = await fetch(url, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'Hello {{name}}, a reminder.',
          personalized: true,
          audience: 'group-members',
          audienceFilter: 'online-only',
          expectedCount: 1,
          expectedRosterUpdatedAt: rosterUpdatedAt,
          expectedAudienceVersion: groupPreview.groupAudienceVersion
        })
      });
      assert.equal(onlineOfferResponse.status, 202);
      const onlineOffer = await onlineOfferResponse.json();
      const requestsAfterOnlineOffer = JSON.parse(fs.readFileSync(requestsFile, 'utf8'));
      const queuedOnlineOffer = requestsAfterOnlineOffer.find(request =>
        request.id === onlineOffer.id);
      assert.deepEqual(queuedOnlineOffer.recipients, [
        { userId: '201', name: 'Group member without bot chat' }
      ]);
      fs.writeFileSync(stateFile, JSON.stringify({
        jobs: {
          [groupOffer.id]: {
            status: 'failed',
            total: 2,
            sent: 1,
            skipped: 0,
            uncertain: 1,
            nextIndex: 1,
            error: 'Telegram send failed'
          }
        }
      }));
      const legacyDetailedJob = (await (await fetch(
        `${url}?jobId=${groupOffer.id}`
      )).json()).jobs[0];
      assert.equal(legacyDetailedJob.recipientDetailsComplete, true);
      assert.deepEqual(legacyDetailedJob.recipientOutcomes.sent.map(recipient => recipient.name), [
        'Group member without bot chat'
      ]);
      assert.deepEqual(legacyDetailedJob.recipientOutcomes.uncertain.map(recipient => recipient.name), [
        'Another group member'
      ]);

      const filteredGroupOfferResponse = await fetch(url, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'Hello {{name}}, your offer is ready.',
          personalized: true,
          audience: 'group-members',
          audienceFilter: 'not-messaged-privately',
          expectedCount: noPrivateMessagePreview.groupMemberCount,
          expectedRosterUpdatedAt: noPrivateMessagePreview.groupRosterUpdatedAt,
          expectedAudienceVersion: noPrivateMessagePreview.groupAudienceVersion
        })
      });
      assert.equal(filteredGroupOfferResponse.status, 202);
      const filteredGroupOffer = await filteredGroupOfferResponse.json();
      assert.equal(filteredGroupOffer.total, 2);
      const afterFilteredRequests = JSON.parse(fs.readFileSync(requestsFile, 'utf8'));
      const queuedFilteredOffer = afterFilteredRequests.find(request =>
        request.id === filteredGroupOffer.id);
      assert.equal(queuedFilteredOffer.audienceFilter, 'not-messaged-privately');
      assert.deepEqual(queuedFilteredOffer.recipients, [
        { userId: '201', name: 'Group member without bot chat' },
        { userId: '203', name: 'Another group member' }
      ]);

      const progressAfterPrivateMessage = JSON.parse(fs.readFileSync(progressFile, 'utf8'));
      progressAfterPrivateMessage['telegram:-1001:201'] = {
        telegramChatId: '-1001',
        telegramUserId: 201,
        telegramPrivateChatId: '201'
      };
      fs.writeFileSync(progressFile, JSON.stringify(progressAfterPrivateMessage));
      const stalePrivateStatusOffer = await fetch(url, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'Hello {{name}}',
          personalized: true,
          audience: 'group-members',
          audienceFilter: 'not-messaged-privately',
          expectedCount: noPrivateMessagePreview.groupMemberCount,
          expectedRosterUpdatedAt: noPrivateMessagePreview.groupRosterUpdatedAt,
          expectedAudienceVersion: noPrivateMessagePreview.groupAudienceVersion
        })
      });
      assert.equal(stalePrivateStatusOffer.status, 409);
    } finally {
      await new Promise(resolve => server.close(resolve));
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  test('direct-message API queues a message for a selected chat and rejects opted-out chats', async () => {
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-message-test-'));
    const messageRequestsFile = path.join(temporaryDirectory, 'messages.json');
    const stateFile = path.join(temporaryDirectory, 'state.json');
    let data = sampleData;
    const server = createAdminDashboardServer({
      readData: () => data,
      messageRequestsFile,
      broadcastFiles: {
        requests: path.join(temporaryDirectory, 'broadcasts.json'),
        state: stateFile
      }
    });

    try {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const origin = `http://127.0.0.1:${server.address().port}`;
      const url = `${origin}/api/admin/messages`;
      const denied = await fetch(url, {
        method: 'POST',
        headers: { Origin: 'http://example.com', 'Content-Type': 'application/json' },
        body: JSON.stringify({ jid: '1001@s.whatsapp.net', text: 'Hello Ali' })
      });
      assert.equal(denied.status, 403);

      data = { ...sampleData, optedOutJids: ['1001@s.whatsapp.net'] };
      const optedOutResponse = await fetch(url, {
        method: 'POST',
        headers: {
          Origin: origin,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ jid: '1001@s.whatsapp.net', text: 'Hello Ali' })
      });
      assert.equal(optedOutResponse.status, 400);
      assert.match((await optedOutResponse.json()).error, /opted out/);

      data = {
        ...sampleData,
        contacts: {
          ...sampleData.contacts,
          '1001@s.whatsapp.net': { ...sampleData.contacts['1001@s.whatsapp.net'], ownerBlocked: true }
        }
      };
      const ownerBlockedResponse = await fetch(url, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jid: '1001@s.whatsapp.net', text: 'Hello Ali' })
      });
      assert.equal(ownerBlockedResponse.status, 400);
      assert.match((await ownerBlockedResponse.json()).error, /blocked by the owner/);

      data = sampleData;
      const queuedResponse = await fetch(url, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jid: '1001@s.whatsapp.net', text: '  Hello Ali  ' })
      });
      assert.equal(queuedResponse.status, 202);
      const queued = await queuedResponse.json();
      const requests = JSON.parse(fs.readFileSync(messageRequestsFile, 'utf8'));
      assert.equal(requests.length, 1);
      assert.equal(requests[0].jid, '1001@s.whatsapp.net');
      assert.equal(requests[0].text, 'Hello Ali');

      const statusResponse = await fetch(`${url}?jid=1001%40s.whatsapp.net`);
      assert.deepEqual((await statusResponse.json()).messages[0], {
        id: queued.id,
        status: 'queued',
        createdAt: queued.createdAt
      });
    } finally {
      await new Promise(resolve => server.close(resolve));
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const url = `http://127.0.0.1:${address.port}/api/admin/broadcasts`;
    const origin = `http://127.0.0.1:${address.port}`;
    const denied = await fetch(url, {
      method: 'POST',
      headers: { Origin: 'http://example.com', 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hello', jids: ['1001@s.whatsapp.net'] })
    });
    assert.equal(denied.status, 403);

    const recipientsResponse = await fetch(
      `http://127.0.0.1:${address.port}/api/admin/broadcast-recipients?limit=5000&date=2023-11-14&timeZone=UTC`
    );
    const recipients = await recipientsResponse.json();
    assert.equal(recipients.total, 1);
    assert.equal(recipients.contacts[0].jid, '1001@s.whatsapp.net');
    assert.equal(recipients.contacts[0].lastIncomingAt, 1_700_000_000_000);
    assert.equal(recipients.contacts[0].lastActivityAt, 1_700_000_000_000);

    const ineligibleResponse = await fetch(url, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hello', jids: ['1003@s.whatsapp.net'] })
    });
    assert.equal(ineligibleResponse.status, 400);

    const queuedResponse = await fetch(url, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hello students', jids: ['1001@s.whatsapp.net'] })
    });
    assert.equal(queuedResponse.status, 202);
    const queued = await queuedResponse.json();
    assert.equal(queued.total, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(temporaryDirectory, 'requests.json'), 'utf8')).length, 1);

    const statusResponse = await fetch(url);
    assert.equal((await statusResponse.json()).jobs[0].status, 'queued');

    const cancelResponse = await fetch(url, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'cancel', id: queued.id })
    });
    assert.equal(cancelResponse.status, 200);
    const cancelled = await fetch(url);
    assert.equal((await cancelled.json()).jobs[0].status, 'cancelled');

    const datedQueueResponse = await fetch(url, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'Follow up',
        jids: ['1001@s.whatsapp.net'],
        activityDate: '2023-11-14',
        activityTimeZone: 'UTC'
      })
    });
    assert.equal(datedQueueResponse.status, 202);
    const queuedRequests = JSON.parse(fs.readFileSync(path.join(temporaryDirectory, 'requests.json'), 'utf8'));
    assert.deepEqual(queuedRequests[1].activityAt, {
      '1001@s.whatsapp.net': 1_700_000_000_000
    });
    assert.equal(queuedRequests[1].activityDate, '2023-11-14');
    assert.equal(queuedRequests[1].activityTimeZone, 'UTC');

    const mismatchedDateResponse = await fetch(url, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'Follow up',
        jids: ['1001@s.whatsapp.net'],
        activityDate: '2023-11-13',
        activityTimeZone: 'UTC'
      })
    });
    assert.equal(mismatchedDateResponse.status, 400);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('WhatsApp lesson campaigns preview active students, queue fresh plans, and reject stale previews', async t => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-lesson-campaign-'));
  t.after(() => fs.rmSync(temporaryDirectory, { recursive: true, force: true }));
  const jid = '249123456789@s.whatsapp.net';
  const videoFile = path.join(temporaryDirectory, 'lesson-1.mp4');
  const lessonsFile = path.join(temporaryDirectory, 'lessons.json');
  const lesson = {
    id: 'lesson_1',
    title: 'Lesson One',
    videoFile,
    taskMessage: 'Answer the question.',
    answerKey: ['Correct answer']
  };
  fs.writeFileSync(videoFile, 'video');
  fs.writeFileSync(lessonsFile, JSON.stringify({
    grade_3_secondary: { name: 'Third Secondary', lessons: [lesson] }
  }));
  const data = {
    history: {
      [jid]: [{ role: 'client', text: 'Ready to learn', timestamp: Date.now() }]
    },
    contacts: {
      [jid]: { name: 'Active student', isEs: true, savedInAddressBook: true }
    },
    progress: {
      [jid]: { grade: 'grade_3_secondary', status: 'consulting' }
    },
    optedOutJids: []
  };
  const requestsFile = path.join(temporaryDirectory, 'broadcasts.json');
  const stateFile = path.join(temporaryDirectory, 'broadcast-state.json');
  const server = createAdminDashboardServer({
    readData: () => data,
    broadcastFiles: { requests: requestsFile, state: stateFile },
    blockedContactsFile: path.join(temporaryDirectory, 'blocked.json'),
    chatReadStateFile: path.join(temporaryDirectory, 'chat-read-state.json'),
    lessonsFile,
    lessonMediaDirectory: temporaryDirectory
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const optionsResponse = await fetch(`${origin}/api/admin/lesson-campaigns/options?activeDays=7`);
    assert.equal(optionsResponse.status, 200);
    const options = await optionsResponse.json();
    assert.deepEqual(options.students.map(student => student.jid), [jid]);
    assert.equal(options.grades[0].lessons[0].ready, true);

    const request = (url, body) => fetch(url, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const previewUrl = `${origin}/api/admin/lesson-campaigns/preview`;
    const previewResponse = await request(previewUrl, {
      audience: 'selected',
      activeDays: 7,
      gradeKey: 'grade_3_secondary',
      jids: [jid],
      mode: 'selected',
      lessonIds: ['lesson_1']
    });
    assert.equal(previewResponse.status, 200);
    const preview = await previewResponse.json();
    assert.equal(preview.total, 1);
    assert.deepEqual(preview.plans[0].lessonIds, ['lesson_1']);

    const queueUrl = `${origin}/api/admin/lesson-campaigns/queue`;
    const queueResponse = await request(queueUrl, { previewId: preview.previewId });
    assert.equal(queueResponse.status, 202);
    const queued = await queueResponse.json();
    const jobs = JSON.parse(fs.readFileSync(requestsFile, 'utf8'));
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].lessonCampaign.recipients[jid].lessonIds[0], 'lesson_1');
    const statusResponse = await fetch(`${origin}/api/admin/lesson-campaigns`);
    const status = await statusResponse.json();
    assert.equal(status.jobs[0].id, queued.id);
    assert.equal(status.jobs[0].status, 'queued');
    const broadcastsResponse = await fetch(`${origin}/api/admin/broadcasts`);
    assert.deepEqual((await broadcastsResponse.json()).jobs, []);
    const cancelResponse = await request(`${origin}/api/admin/broadcasts`, {
      action: 'cancel',
      id: queued.id
    });
    assert.equal(cancelResponse.status, 200);
    const cancelledCampaignResponse = await fetch(`${origin}/api/admin/lesson-campaigns`);
    assert.equal((await cancelledCampaignResponse.json()).jobs[0].status, 'cancelled');

    const stalePreviewResponse = await request(previewUrl, {
      audience: 'selected',
      activeDays: 7,
      gradeKey: 'grade_3_secondary',
      jids: [jid],
      mode: 'selected',
      lessonIds: ['lesson_1']
    });
    assert.equal(stalePreviewResponse.status, 200);
    const stalePreview = await stalePreviewResponse.json();
    data.progress[jid] = {
      grade: 'grade_3_secondary',
      currentLessonId: 'lesson_1',
      status: 'awaiting_task'
    };
    const staleQueueResponse = await request(queueUrl, { previewId: stalePreview.previewId });
    assert.equal(staleQueueResponse.status, 409);
    assert.equal(JSON.parse(fs.readFileSync(requestsFile, 'utf8')).length, 1);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('adding a sequential lesson automatically queues it for recent WhatsApp and Telegram completers', async t => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-auto-new-lesson-'));
  t.after(() => fs.rmSync(temporaryDirectory, { recursive: true, force: true }));
  const gradeKey = 'grade_3_secondary';
  const whatsappCompleter = '249111111111@s.whatsapp.net';
  const whatsappIncomplete = '249222222222@s.whatsapp.net';
  const timestamp = Date.now();
  const firstVideo = path.join(temporaryDirectory, 'lesson-1.mp4');
  const secondVideo = path.join(temporaryDirectory, 'lesson-2.mp4');
  fs.writeFileSync(firstVideo, 'video');
  fs.writeFileSync(secondVideo, 'video');
  const lessonsFile = path.join(temporaryDirectory, 'lessons.json');
  fs.writeFileSync(lessonsFile, JSON.stringify({
    [gradeKey]: {
      name: 'Third Secondary',
      lessons: [{
        id: 'lesson_1',
        title: 'Lesson One',
        videoFile: firstVideo,
        taskMessage: 'First task.',
        answerKey: ['First answer']
      }]
    }
  }));
  const data = {
    history: {
      [whatsappCompleter]: [{ role: 'client', timestamp }],
      [whatsappIncomplete]: [{ role: 'client', timestamp }]
    },
    contacts: {
      [whatsappCompleter]: { name: 'WhatsApp Completer', isEs: true, savedInAddressBook: true },
      [whatsappIncomplete]: { name: 'WhatsApp Incomplete', isEs: true, savedInAddressBook: true }
    },
    progress: {
      [whatsappCompleter]: {
        grade: gradeKey,
        currentLessonId: 'lesson_1',
        completedLessonIds: ['lesson_1'],
        status: 'completed'
      },
      [whatsappIncomplete]: {
        grade: gradeKey,
        currentLessonId: 'lesson_1',
        status: 'awaiting_task'
      }
    },
    optedOutJids: []
  };
  const telegramProgressFile = path.join(temporaryDirectory, 'telegram_progress.json');
  const telegramCompleter = 'telegram:-1001:101';
  const telegramIncomplete = 'telegram:-1001:102';
  fs.writeFileSync(telegramProgressFile, JSON.stringify({
    [telegramCompleter]: {
      telegramChatId: '-1001',
      telegramUserId: 101,
      telegramPrivateChatId: '101',
      grade: gradeKey,
      currentLessonId: 'lesson_1',
      completedLessonIds: ['lesson_1'],
      status: 'completed',
      lastActivityAt: new Date(timestamp).toISOString()
    },
    [telegramIncomplete]: {
      telegramChatId: '-1001',
      telegramUserId: 102,
      telegramPrivateChatId: '102',
      grade: gradeKey,
      currentLessonId: 'lesson_1',
      status: 'awaiting_task',
      lastActivityAt: new Date(timestamp).toISOString()
    }
  }));
  const whatsappQueueFile = path.join(temporaryDirectory, 'whatsapp-campaigns.json');
  const telegramQueueFile = path.join(temporaryDirectory, 'telegram-campaigns.json');
  const server = createAdminDashboardServer({
    readData: () => data,
    lessonsFile,
    lessonMediaDirectory: temporaryDirectory,
    broadcastFiles: {
      requests: whatsappQueueFile,
      state: path.join(temporaryDirectory, 'whatsapp-state.json')
    },
    telegramLessonCampaignFiles: {
      requests: telegramQueueFile,
      state: path.join(temporaryDirectory, 'telegram-state.json')
    },
    telegramProgressFile,
    telegramGroupId: '-1001',
    blockedContactsFile: path.join(temporaryDirectory, 'blocked.json'),
    chatReadStateFile: path.join(temporaryDirectory, 'chat-read-state.json')
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const saveLesson = () => fetch(`${origin}/api/admin/curriculum/lesson`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        gradeKey,
        lesson: {
          id: 'lesson_2',
          title: 'Lesson Two',
          videoFile: secondVideo,
          taskMessage: 'Second task.',
          answerKey: ['Second answer']
        }
      })
    });

    const response = await saveLesson();
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.isNew, true);
    assert.deepEqual(result.automaticLessonDelivery, {
      whatsappRecipients: 1,
      telegramRecipients: 1,
      errors: []
    });
    const whatsappJobs = JSON.parse(fs.readFileSync(whatsappQueueFile, 'utf8'));
    assert.deepEqual(whatsappJobs[0].jids, [whatsappCompleter]);
    assert.deepEqual(
      whatsappJobs[0].lessonCampaign.recipients[whatsappCompleter].lessonIds,
      ['lesson_2']
    );
    const telegramJobs = JSON.parse(fs.readFileSync(telegramQueueFile, 'utf8'));
    assert.deepEqual(
      telegramJobs[0].recipients.map(recipient => recipient.jid),
      [telegramCompleter]
    );
    assert.deepEqual(telegramJobs[0].recipients[0].lessonIds, ['lesson_2']);

    const editResponse = await saveLesson();
    assert.equal(editResponse.status, 200);
    assert.equal((await editResponse.json()).isNew, false);
    assert.equal(JSON.parse(fs.readFileSync(whatsappQueueFile, 'utf8')).length, 1);
    assert.equal(JSON.parse(fs.readFileSync(telegramQueueFile, 'utf8')).length, 1);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('Telegram lesson campaigns preview private recipients and queue ordered plans', async t => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-telegram-lesson-campaign-'));
  t.after(() => fs.rmSync(temporaryDirectory, { recursive: true, force: true }));
  const lessons = Array.from({ length: 3 }, (_, index) => {
    const videoFile = path.join(temporaryDirectory, `lesson-${index + 1}.mp4`);
    fs.writeFileSync(videoFile, 'video');
    return {
      id: `lesson_${index + 1}`,
      title: `Lesson ${index + 1}`,
      videoFile,
      taskMessage: `Answer question ${index + 1}.`,
      answerKey: [`Answer ${index + 1}`]
    };
  });
  const lessonsFile = path.join(temporaryDirectory, 'lessons.json');
  fs.writeFileSync(lessonsFile, JSON.stringify({
    grade_3_secondary: { name: 'Third Secondary', lessons }
  }));
  const telegramProgressFile = path.join(temporaryDirectory, 'telegram_progress.json');
  const paymentLedgerFile = path.join(temporaryDirectory, 'student_payment_ledger.json');
  const lessonStartedAt = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
  const telegramProgress = {
    'telegram:-100123:44': {
      telegramChatId: '-100123',
      telegramUserId: 44,
      telegramPrivateChatId: '44',
      name: 'New student',
      grade: 'grade_3_secondary',
      firstLessonStartedAt: lessonStartedAt,
      status: 'awaiting_content',
      activityTimestamps: [new Date().toISOString()]
    },
    'telegram:-100123:45': {
      telegramChatId: '-100123',
      telegramUserId: 45,
      telegramPrivateChatId: '45',
      name: 'Continuing student',
      grade: 'grade_3_secondary',
      currentLessonId: 'lesson_1',
      status: 'awaiting_content',
      lastActivityAt: new Date().toISOString()
    },
    'telegram:-100123:46': {
      telegramChatId: '-100123',
      telegramUserId: 46,
      telegramPrivateChatId: '46',
      name: 'Busy student',
      grade: 'grade_3_secondary',
      currentLessonId: 'lesson_1',
      status: 'awaiting_task',
      lastActivityAt: new Date().toISOString()
    }
  };
  fs.writeFileSync(telegramProgressFile, JSON.stringify(telegramProgress));
  createStudentPaymentLedger(paymentLedgerFile).setStatus('telegram:-100123:44', {
    enrolledAt: lessonStartedAt,
    status: 'paid'
  });
  const requestsFile = path.join(temporaryDirectory, 'campaigns.json');
  const stateFile = path.join(temporaryDirectory, 'campaign-state.json');
  const schedulesFile = path.join(temporaryDirectory, 'campaign-schedules.json');
  const server = createAdminDashboardServer({
    telegramProgressFile,
    paymentLedgerFile,
    telegramClassGroups: { '-100123': 'grade_3_secondary' },
    telegramBlockedRecipientsFile: path.join(temporaryDirectory, 'blocked.json'),
    telegramLessonCampaignFiles: { requests: requestsFile, state: stateFile },
    telegramLessonCampaignSchedulesFile: schedulesFile,
    lessonsFile,
    lessonMediaDirectory: temporaryDirectory
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const optionsResponse = await fetch(
      `${origin}/api/admin/telegram-lesson-campaigns/options?activeDays=7`
    );
    assert.equal(optionsResponse.status, 200);
    const options = await optionsResponse.json();
    assert.equal(options.students.length, 3);
    assert.equal(options.grades[0].lessons[0].ready, true);

    const request = (url, body) => fetch(url, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const previewResponse = await request(
      `${origin}/api/admin/telegram-lesson-campaigns/preview`,
      {
        audience: 'all-active',
        activeDays: 7,
        gradeKey: 'grade_3_secondary',
        mode: 'next',
        lessonCount: 2
      }
    );
    assert.equal(previewResponse.status, 200);
    const preview = await previewResponse.json();
    assert.deepEqual(preview.plans.map(plan => plan.lessonIds), [
      ['lesson_1', 'lesson_2'],
      ['lesson_2', 'lesson_3']
    ]);
    assert.match(preview.excluded[0].reason, /exercise is already underway/);

    const paidPreviewResponse = await request(
      `${origin}/api/admin/telegram-lesson-campaigns/preview`,
      {
        audience: 'paid',
        activeDays: 7,
        gradeKey: 'grade_3_secondary',
        mode: 'next',
        lessonCount: 1
      }
    );
    assert.equal(paidPreviewResponse.status, 200);
    const paidPreview = await paidPreviewResponse.json();
    assert.equal(paidPreview.candidateCount, 1);
    assert.deepEqual(paidPreview.plans.map(plan => plan.privateChatId), ['44']);

    const queueResponse = await request(
      `${origin}/api/admin/telegram-lesson-campaigns/queue`,
      { previewId: preview.previewId }
    );
    assert.equal(queueResponse.status, 202);
    const queued = await queueResponse.json();
    const jobs = JSON.parse(fs.readFileSync(requestsFile, 'utf8'));
    assert.deepEqual(jobs[0].recipients.map(plan => plan.privateChatId), ['44', '45']);
    const statusResponse = await fetch(`${origin}/api/admin/telegram-lesson-campaigns`);
    const status = await statusResponse.json();
    assert.equal(status.jobs[0].id, queued.id);
    assert.equal(status.jobs[0].status, 'queued');

    const stalePreviewResponse = await request(
      `${origin}/api/admin/telegram-lesson-campaigns/preview`,
      {
        audience: 'selected',
        activeDays: 7,
        gradeKey: 'grade_3_secondary',
        jids: ['telegram:-100123:44'],
        mode: 'next',
        lessonCount: 1
      }
    );
    assert.equal(stalePreviewResponse.status, 200);
    const stalePreview = await stalePreviewResponse.json();
    telegramProgress['telegram:-100123:44'].currentLessonId = 'lesson_1';
    fs.writeFileSync(telegramProgressFile, JSON.stringify(telegramProgress));
    const staleQueueResponse = await request(
      `${origin}/api/admin/telegram-lesson-campaigns/queue`,
      { previewId: stalePreview.previewId }
    );
    assert.equal(staleQueueResponse.status, 409);

    const cancelResponse = await request(
      `${origin}/api/admin/telegram-lesson-campaigns/cancel`,
      { id: queued.id }
    );
    assert.equal(cancelResponse.status, 200);
    const cancelledStatus = await fetch(`${origin}/api/admin/telegram-lesson-campaigns`);
    assert.equal((await cancelledStatus.json()).jobs[0].status, 'cancelled');

    const recurringPreviewResponse = await request(
      `${origin}/api/admin/telegram-lesson-campaigns/preview`,
      {
        audience: 'all-active',
        activeDays: 7,
        gradeKey: 'grade_3_secondary',
        mode: 'next',
        lessonCount: 1
      }
    );
    assert.equal(recurringPreviewResponse.status, 200);
    const recurringPreview = await recurringPreviewResponse.json();
    const scheduleResponse = await request(
      `${origin}/api/admin/telegram-lesson-campaign-schedules`,
      {
        previewId: recurringPreview.previewId,
        frequency: 'weekly',
        weekday: 5,
        time: '18:30'
      }
    );
    assert.equal(scheduleResponse.status, 201);
    const scheduled = await scheduleResponse.json();
    assert.ok(Date.parse(scheduled.nextRunAt) > Date.now());
    assert.equal(scheduled.timeZone, 'Africa/Khartoum');
    const schedulesResponse = await fetch(
      `${origin}/api/admin/telegram-lesson-campaign-schedules`
    );
    const schedules = await schedulesResponse.json();
    assert.equal(schedules.schedules[0].id, scheduled.id);
    assert.equal(schedules.schedules[0].frequency, 'weekly');

    const stopScheduleResponse = await request(
      `${origin}/api/admin/telegram-lesson-campaign-schedules/cancel`,
      { id: scheduled.id }
    );
    assert.equal(stopScheduleResponse.status, 200);
    assert.equal((await stopScheduleResponse.json()).status, 'cancelled');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('Telegram payment reminders use and refresh the current unpaid-student audience', async t => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-telegram-payment-reminders-'));
  t.after(() => fs.rmSync(temporaryDirectory, { recursive: true, force: true }));
  const progressFile = path.join(temporaryDirectory, 'telegram_progress.json');
  const paymentLedgerFile = path.join(temporaryDirectory, 'student_payment_ledger.json');
  const requestsFile = path.join(temporaryDirectory, 'broadcasts.json');
  const stateFile = path.join(temporaryDirectory, 'broadcast_state.json');
  const enrolledAt = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
  const studentKeys = [11, 12, 13, 14, 15].map(userId => `telegram:-1001:${userId}`);
  const progress = Object.fromEntries(studentKeys.map((studentKey, index) => {
    const userId = index + 11;
    return [studentKey, {
      name: `Learner ${userId}`,
      firstLessonStartedAt: enrolledAt,
      deliveredAt: enrolledAt,
      lessonsCompleted: index === 4 ? 2 : 3,
      telegramUserId: userId,
      telegramChatId: '-1001',
      telegramPrivateChatId: String(userId),
      telegramAnnouncementsOptIn: true
    }];
  }));
  fs.writeFileSync(progressFile, JSON.stringify(progress));
  const paymentLedger = createStudentPaymentLedger(paymentLedgerFile);
  paymentLedger.setStatus(studentKeys[1], {
    enrolledAt,
    status: 'rejected'
  });
  paymentLedger.setStatus(studentKeys[2], {
    enrolledAt,
    status: 'pending_review'
  });
  paymentLedger.setStatus(studentKeys[3], {
    enrolledAt,
    status: 'paid'
  });
  const server = createAdminDashboardServer({
    telegramProgressFile: progressFile,
    paymentLedgerFile,
    telegramGroupId: '-1001',
    telegramUserBroadcastFiles: { requests: requestsFile, state: stateFile }
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const url = `${origin}/api/admin/telegram-user-broadcasts`;
    const preview = await (await fetch(`${url}?includePaymentReminderCount=true`)).json();
    assert.equal(preview.paymentReminderCount, 2);

    const queueResponse = await fetch(url, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ audience: 'unpaid-students', expectedCount: 2 })
    });
    assert.equal(queueResponse.status, 202);
    const queued = await queueResponse.json();
    const [job] = JSON.parse(fs.readFileSync(requestsFile, 'utf8'));
    assert.equal(job.id, queued.id);
    assert.equal(job.audience, 'unpaid-students');
    assert.equal(job.text, STUDENT_PAYMENT_INFORMATION_MESSAGE);
    assert.deepEqual(job.recipients.map(recipient => recipient.userId), ['11', '12']);

    paymentLedger.setStatus(studentKeys[0], {
      enrolledAt,
      status: 'paid'
    });
    const refreshedPreview = await (await fetch(`${url}?includePaymentReminderCount=true`)).json();
    assert.equal(refreshedPreview.paymentReminderCount, 1);
    const staleQueueResponse = await fetch(url, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ audience: 'unpaid-students', expectedCount: 2 })
    });
    assert.equal(staleQueueResponse.status, 409);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('curriculum API endpoints allow viewing, saving, uploading video, and managing lessons', async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'curriculum-api-test-'));
  const testLessonsFile = path.join(temporaryDirectory, 'lessons.json');
  const testTelegramProgressFile = path.join(temporaryDirectory, 'telegram_progress.json');
  const testMediaDir = path.join(temporaryDirectory, 'media', 'lessons');
  fs.mkdirSync(path.join(testMediaDir, 'grade_3_secondary'), { recursive: true });
  fs.writeFileSync(
    path.join(testMediaDir, 'grade_3_secondary', 'lesson_1.mp4'),
    Buffer.from('assigned-video')
  );
  fs.writeFileSync(
    path.join(testMediaDir, 'grade_3_secondary', 'unused_clip.mp4'),
    Buffer.from('unused-video')
  );

  const initialLessons = {
    grade_3_secondary: {
      name: 'الصف الثالث ثانوي',
      keywords: ['تالتة ثانوي'],
      lessons: [
        {
          id: 'lesson_1',
          title: 'Lesson 1: Intro',
          videoFile: 'media/lessons/grade_3_secondary/lesson_1.mp4',
          taskMessage: '1. What is X?',
          answerKey: ['1. X is Y']
        }
      ]
    }
  };
  fs.writeFileSync(testLessonsFile, JSON.stringify(initialLessons, null, 2), 'utf8');
  fs.writeFileSync(testTelegramProgressFile, JSON.stringify({
    studentOne: {
      grade: 'grade_3_secondary',
      lessonCompletionCounts: { lesson_1: 2 },
      currentLessonId: 'lesson_1',
      status: 'awaiting_task'
    },
    studentTwo: {
      grade: 'grade_3_secondary',
      lessonCompletionCounts: { lesson_1: 1 },
      currentLessonId: 'lesson_1',
      status: 'awaiting_reattempt'
    },
    activeStudentWithoutCompletionHistory: {
      grade: 'grade_3_secondary',
      currentLessonId: 'lesson_1',
      status: 'awaiting_task'
    },
    otherGradeStudent: {
      grade: 'grade_2_secondary',
      lessonCompletionCounts: { lesson_1: 5 },
      currentLessonId: 'lesson_1',
      status: 'awaiting_task'
    }
  }), 'utf8');

  const server = createAdminDashboardServer({
    readData: () => ({ ...sampleData, lessons: JSON.parse(fs.readFileSync(testLessonsFile, 'utf8')) }),
    lessonsFile: testLessonsFile,
    lessonMediaDirectory: testMediaDir,
    telegramProgressFile: testTelegramProgressFile
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const origin = `http://127.0.0.1:${port}`;

    // 1. GET /api/admin/curriculum
    const overviewRes = await fetch(`${origin}/api/admin/curriculum`);
    assert.equal(overviewRes.status, 200);
    const overviewData = await overviewRes.json();
    assert.ok(Array.isArray(overviewData.stages));
    assert.equal(overviewData.totalLessons, 1);

    // 2. GET /api/admin/curriculum/grade
    const gradeRes = await fetch(`${origin}/api/admin/curriculum/grade?key=grade_3_secondary`);
    assert.equal(gradeRes.status, 200);
    const gradeData = await gradeRes.json();
    assert.equal(gradeData.key, 'grade_3_secondary');
    assert.equal(gradeData.lessons.length, 1);
    assert.equal(gradeData.lessons[0].completionCount, 3);
    assert.equal(gradeData.lessons[0].studentCount, 2);
    assert.equal(gradeData.lessons[0].inProgressStudentCount, 3);

    const assignedVideoDeleteRes = await fetch(
      `${origin}/api/admin/curriculum/video?gradeKey=grade_3_secondary&relativePath=${encodeURIComponent('media/lessons/grade_3_secondary/lesson_1.mp4')}`,
      { method: 'DELETE', headers: { Origin: origin } }
    );
    assert.equal(assignedVideoDeleteRes.status, 400);
    assert.equal(
      fs.existsSync(path.join(testMediaDir, 'grade_3_secondary', 'lesson_1.mp4')),
      true
    );

    const unusedVideoDeleteRes = await fetch(
      `${origin}/api/admin/curriculum/video?gradeKey=grade_3_secondary&relativePath=${encodeURIComponent('media/lessons/grade_3_secondary/unused_clip.mp4')}`,
      { method: 'DELETE', headers: { Origin: origin } }
    );
    assert.equal(unusedVideoDeleteRes.status, 200);
    assert.equal(
      fs.existsSync(path.join(testMediaDir, 'grade_3_secondary', 'unused_clip.mp4')),
      false
    );

    // 3. POST /api/admin/curriculum/video (upload lesson video)
    const videoBuffer = Buffer.from('simulated-mp4-stream');
    const uploadId = '123e4567-e89b-42d3-a456-426614174000';
    const uploadRes = await fetch(`${origin}/api/admin/curriculum/video`, {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'video/mp4',
        'x-grade-key': 'grade_3_secondary',
        'x-file-name': 'lesson_2.mp4',
        'x-upload-id': uploadId
      },
      body: videoBuffer
    });
    assert.equal(uploadRes.status, 201);
    const uploadData = await uploadRes.json();
    assert.equal(uploadData.success, true);
    assert.equal(uploadData.fileName, 'lesson_2.mp4');

    const uploadProgressRes = await fetch(
      `${origin}/api/admin/curriculum/video-progress?id=${uploadId}`
    );
    assert.equal(uploadProgressRes.status, 200);
    assert.deepEqual(await uploadProgressRes.json(), { phase: 'complete', percent: 100 });
    const invalidUploadProgressRes = await fetch(
      `${origin}/api/admin/curriculum/video-progress?id=invalid`
    );
    assert.equal(invalidUploadProgressRes.status, 400);

    // 4. POST /api/admin/curriculum/lesson (add new lesson)
    const saveRes = await fetch(`${origin}/api/admin/curriculum/lesson`, {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        gradeKey: 'grade_3_secondary',
        lesson: {
          title: 'Lesson 2: Past Simple',
          videoFile: 'media/lessons/grade_3_secondary/lesson_2.mp4',
          taskMessage: '1. Conjugate verb.',
          answerKey: ['1. went']
        }
      })
    });
    assert.equal(saveRes.status, 200);
    const saveData = await saveRes.json();
    assert.equal(saveData.success, true);
    assert.equal(saveData.lesson.id, 'lesson_2');

    // Verify it was persisted to file
    const fileContent = JSON.parse(fs.readFileSync(testLessonsFile, 'utf8'));
    assert.equal(fileContent.grade_3_secondary.lessons.length, 2);

    const changeLesson = async ({
      sourceType,
      sourceLessonId = 'lesson_2',
      lessonId = sourceLessonId,
      targetType = sourceType
    }) => fetch(`${origin}/api/admin/curriculum/lesson`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        gradeKey: 'grade_3_secondary',
        sourceGradeKey: 'grade_3_secondary',
        sourceType,
        sourceLessonId,
        isStandalone: targetType === 'standalone',
        collectionId: targetType === 'treasure_island' ? targetType : null,
        lesson: {
          id: lessonId,
          title: 'Lesson 2: Past Simple',
          videoFile: 'media/lessons/grade_3_secondary/lesson_2.mp4',
          taskMessage: '1. Conjugate verb.',
          answerKey: ['1. went']
        }
      })
    });
    const renameResponse = await changeLesson({
      sourceType: 'sequential',
      sourceLessonId: 'lesson_2',
      lessonId: 'lesson_3'
    });
    assert.equal(renameResponse.status, 200);
    let updatedCurriculum = JSON.parse(fs.readFileSync(testLessonsFile, 'utf8')).grade_3_secondary;
    assert.equal(updatedCurriculum.lessons.some(lesson => lesson.id === 'lesson_2'), false);
    assert.equal(updatedCurriculum.lessons.some(lesson => lesson.id === 'lesson_3'), true);

    const standaloneResponse = await changeLesson({
      sourceType: 'sequential',
      sourceLessonId: 'lesson_3',
      lessonId: 'lesson_3',
      targetType: 'standalone'
    });
    assert.equal(standaloneResponse.status, 200);
    updatedCurriculum = JSON.parse(fs.readFileSync(testLessonsFile, 'utf8')).grade_3_secondary;
    assert.equal(updatedCurriculum.lessons.some(lesson => lesson.id === 'lesson_3'), false);
    assert.equal(updatedCurriculum.standaloneLessons[0].id, 'lesson_3');

    const sequentialResponse = await changeLesson({
      sourceType: 'standalone',
      sourceLessonId: 'lesson_3',
      lessonId: 'lesson_3',
      targetType: 'sequential'
    });
    assert.equal(sequentialResponse.status, 200);
    updatedCurriculum = JSON.parse(fs.readFileSync(testLessonsFile, 'utf8')).grade_3_secondary;
    assert.equal(updatedCurriculum.standaloneLessons.length, 0);
    assert.equal(updatedCurriculum.lessons.some(lesson => lesson.id === 'lesson_3'), true);

    const treasureUploadRes = await fetch(`${origin}/api/admin/curriculum/video`, {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'video/mp4',
        'x-grade-key': 'grade_3_secondary',
        'x-collection-id': 'treasure_island',
        'x-file-name': 'chapter_1.mp4'
      },
      body: Buffer.from('treasure-island-video')
    });
    assert.equal(treasureUploadRes.status, 201);
    const treasureUpload = await treasureUploadRes.json();
    assert.equal(treasureUpload.relativePath, 'media/lessons/grade_3_secondary/treasure_island/chapter_1.mp4');

    const treasureSaveRes = await fetch(`${origin}/api/admin/curriculum/lesson`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        gradeKey: 'grade_3_secondary',
        collectionId: 'treasure_island',
        lesson: {
          id: 'chapter_1',
          title: 'Chapter One',
          videoFile: treasureUpload.relativePath,
          taskMessage: 'Answer the Chapter One questions.',
          answerKey: ['Jim Hawkins is the narrator.']
        }
      })
    });
    assert.equal(treasureSaveRes.status, 200);
    assert.equal(JSON.parse(fs.readFileSync(testLessonsFile, 'utf8'))
      .grade_3_secondary.collections.treasure_island.lessons[0].id, 'chapter_1');

    // 5. POST /api/admin/curriculum/reorder
    const reorderRes = await fetch(`${origin}/api/admin/curriculum/reorder`, {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        gradeKey: 'grade_3_secondary',
        lessonIds: ['lesson_3', 'lesson_1']
      })
    });
    assert.equal(reorderRes.status, 200);
    const reorderData = await reorderRes.json();
    assert.equal(reorderData.lessons[0].id, 'lesson_3');

    // 6. DELETE /api/admin/curriculum/lesson
    const deleteRes = await fetch(`${origin}/api/admin/curriculum/lesson?gradeKey=grade_3_secondary&lessonId=lesson_3`, {
      method: 'DELETE',
      headers: { Origin: origin }
    });
    assert.equal(deleteRes.status, 200);
    const postDelContent = JSON.parse(fs.readFileSync(testLessonsFile, 'utf8'));
    assert.equal(postDelContent.grade_3_secondary.lessons.length, 1);
    assert.equal(postDelContent.grade_3_secondary.lessons[0].id, 'lesson_1');

    const treasureDeleteRes = await fetch(`${origin}/api/admin/curriculum/lesson?gradeKey=grade_3_secondary&lessonId=chapter_1&collectionId=treasure_island`, {
      method: 'DELETE',
      headers: { Origin: origin }
    });
    assert.equal(treasureDeleteRes.status, 200);
    assert.equal(JSON.parse(fs.readFileSync(testLessonsFile, 'utf8'))
      .grade_3_secondary.collections.treasure_island.lessons.length, 0);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('answer-key generation API is local-dashboard-only and returns drafts without saving lessons', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'answer-key-api-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const lessonsFile = path.join(directory, 'lessons.json');
  fs.writeFileSync(lessonsFile, JSON.stringify({ grade_3_secondary: { lessons: [] } }));
  const calls = [];
  const server = createAdminDashboardServer({
    lessonsFile,
    generateAnswerKey: async (taskMessage, notes) => {
      calls.push({ taskMessage, notes });
      return {
        answers: [{
          questionNumber: 1,
          answer: 'goes',
          explanation: 'Third-person singular takes -es here.',
          confidence: 'high'
        }]
      };
    }
  });
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/admin/curriculum/generate-answer-key`;

  const denied = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ taskMessage: '1. She ___ (go).' })
  });
  assert.equal(denied.status, 403);
  assert.equal(calls.length, 0);

  const invalidRequest = await fetch(url, {
    method: 'POST',
    headers: { Origin: `http://127.0.0.1:${server.address().port}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ taskMessage: '  ' })
  });
  assert.equal(invalidRequest.status, 400);
  assert.equal(calls.length, 0);

  const response = await fetch(url, {
    method: 'POST',
    headers: { Origin: `http://127.0.0.1:${server.address().port}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      taskMessage: '1. She ___ (go).',
      notes: 'Present simple'
    })
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    answers: [{
      questionNumber: 1,
      answer: 'goes',
      explanation: 'Third-person singular takes -es here.',
      confidence: 'high'
    }]
  });
  assert.deepEqual(calls, [{ taskMessage: '1. She ___ (go).', notes: 'Present simple' }]);
  assert.deepEqual(JSON.parse(fs.readFileSync(lessonsFile, 'utf8')), {
    grade_3_secondary: { lessons: [] }
  });
});
