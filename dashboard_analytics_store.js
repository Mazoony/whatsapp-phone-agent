import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DASHBOARD_ANALYTICS_FILE = path.join(ROOT_DIR, 'data', 'dashboard_analytics.json');
const MAX_SNAPSHOTS_PER_TIME_ZONE = 365;
const EMPTY_STATE = { version: 1, snapshots: [], learnerLinks: [] };

function isCalendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

function isValidSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' ||
      !isCalendarDate(snapshot.date) ||
      typeof snapshot.timeZone !== 'string' ||
      !Number.isFinite(Date.parse(snapshot.capturedAt)) ||
      !snapshot.metrics || typeof snapshot.metrics !== 'object') {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: snapshot.timeZone });
  } catch {
    return false;
  }
  const requiredMetricsValid = [
    'students',
    'activeStudentsLast7Days',
    'activeStudentsLast30Days',
    'lessonsPassed',
    'lessonsReceived',
    'exerciseCorrectQuestions',
    'exerciseTotalQuestions',
    'manuallyMarkedPaid'
  ].every(key => Number.isSafeInteger(snapshot.metrics[key]) && snapshot.metrics[key] >= 0);
  if (!requiredMetricsValid) return false;
  const optionalCountMetrics = [
    'answeredStudentTurns',
    'unansweredLatestTurns',
    'whatsappStudents',
    'telegramStudents',
    'linkedPairs',
    'matchedLearners',
    'uniqueLearnersAcrossPlatforms'
  ];
  if (optionalCountMetrics.some(key =>
    key in snapshot.metrics &&
    (!Number.isSafeInteger(snapshot.metrics[key]) || snapshot.metrics[key] < 0))) {
    return false;
  }
  if (['medianResponseMs', 'averageResponseMs'].some(key =>
    key in snapshot.metrics &&
    snapshot.metrics[key] !== null &&
    (!Number.isFinite(snapshot.metrics[key]) || snapshot.metrics[key] < 0))) {
    return false;
  }
  if ('statusCounts' in snapshot.metrics &&
      (!snapshot.metrics.statusCounts ||
        typeof snapshot.metrics.statusCounts !== 'object' ||
        Array.isArray(snapshot.metrics.statusCounts) ||
        Object.values(snapshot.metrics.statusCounts).some(count =>
          !Number.isSafeInteger(count) || count < 0))) {
    return false;
  }
  return true;
}

function validateState(state, filePath) {
  if (!state || typeof state !== 'object' || Array.isArray(state) ||
      state.version !== 1 ||
      !Array.isArray(state.snapshots) ||
      !Array.isArray(state.learnerLinks) ||
      state.snapshots.some(snapshot => !isValidSnapshot(snapshot)) ||
      state.learnerLinks.some(link =>
        !link || typeof link.id !== 'string' || !link.id ||
        typeof link.whatsappJid !== 'string' || !link.whatsappJid ||
        typeof link.telegramJid !== 'string' || !link.telegramJid)) {
    throw new Error(`Invalid dashboard analytics data in ${filePath}`);
  }
  return state;
}

export function createDashboardAnalyticsStore(filePath = DASHBOARD_ANALYTICS_FILE) {
  function read() {
    if (!fs.existsSync(filePath)) return { ...EMPTY_STATE, snapshots: [], learnerLinks: [] };
    return validateState(JSON.parse(fs.readFileSync(filePath, 'utf8')), filePath);
  }

  function write(state) {
    const directory = path.dirname(filePath);
    fs.mkdirSync(directory, { recursive: true });
    const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporaryPath, JSON.stringify(state, null, 2), 'utf8');
      fs.renameSync(temporaryPath, filePath);
    } catch (error) {
      try {
        fs.rmSync(temporaryPath, { force: true });
      } catch (cleanupError) {
        console.error('[Dashboard Analytics] Could not remove temporary state file:', cleanupError.message);
      }
      throw error;
    }
  }

  return {
    filePath,
    read,
    saveSnapshot(snapshot) {
      if (!isValidSnapshot(snapshot)) {
        throw new Error('WhatsApp analytics snapshot is invalid.');
      }
      const state = read();
      const key = `${snapshot.timeZone}\u0000${snapshot.date}`;
      const snapshots = state.snapshots.filter(existing =>
        `${existing.timeZone}\u0000${existing.date}` !== key);
      snapshots.push(snapshot);
      const retained = snapshots
        .sort((left, right) =>
          left.timeZone.localeCompare(right.timeZone) || left.date.localeCompare(right.date))
        .reduce((byTimeZone, item) => {
          const records = byTimeZone.get(item.timeZone) || [];
          records.push(item);
          byTimeZone.set(item.timeZone, records.slice(-MAX_SNAPSHOTS_PER_TIME_ZONE));
          return byTimeZone;
        }, new Map());
      const nextState = {
        version: 1,
        snapshots: [...retained.values()].flat(),
        learnerLinks: state.learnerLinks
      };
      write(nextState);
      return snapshot;
    },
    addLearnerLink(whatsappJid, telegramJid) {
      if (typeof whatsappJid !== 'string' || !whatsappJid.trim() ||
          typeof telegramJid !== 'string' || !telegramJid.trim()) {
        throw new Error('Both WhatsApp and Telegram learner IDs are required.');
      }
      const state = read();
      const existing = state.learnerLinks.find(link =>
        link.whatsappJid === whatsappJid && link.telegramJid === telegramJid);
      if (existing) return existing;
      const link = {
        id: randomUUID(),
        whatsappJid,
        telegramJid,
        linkedAt: new Date().toISOString()
      };
      write({ ...state, learnerLinks: [...state.learnerLinks, link] });
      return link;
    },
    removeLearnerLink(id) {
      const state = read();
      const learnerLinks = state.learnerLinks.filter(link => link.id !== id);
      if (learnerLinks.length === state.learnerLinks.length) return false;
      write({ ...state, learnerLinks });
      return true;
    }
  };
}
