import ExcelJS from 'exceljs';
import JSZip from 'jszip';

const COLORS = {
  navy: '1F3A5F',
  teal: '2A9D8F',
  lightBlue: 'EAF1F8',
  lightGrey: 'F5F7FA',
  border: 'D0D7E2',
  darkTeal: '1F6F8B',
  green: '008000',
  red: 'C00000',
  white: 'FFFFFF'
};
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const RAW_HEADERS = ['Section', 'Date', 'Metric', 'Value'];
const BORDER = {
  top: { style: 'thin', color: { argb: `FF${COLORS.border}` } },
  left: { style: 'thin', color: { argb: `FF${COLORS.border}` } },
  bottom: { style: 'thin', color: { argb: `FF${COLORS.border}` } },
  right: { style: 'thin', color: { argb: `FF${COLORS.border}` } }
};

function safeNumber(value) {
  return Number.isFinite(value) ? value : null;
}

function formula(cell, expression, result, numFmt) {
  cell.value = { formula: expression, result };
  if (numFmt) cell.numFmt = numFmt;
  return cell;
}

function setBaseSheet(sheet, title, subtitle, lastColumn, tabColor) {
  sheet.properties.tabColor = tabColor;
  sheet.views = [{ showGridLines: false }];
  sheet.pageSetup = {
    orientation: 'landscape',
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
    horizontalDpi: 300,
    verticalDpi: 300
  };
  sheet.pageMargins = { left: 0.25, right: 0.25, top: 0.5, bottom: 0.5, header: 0.2, footer: 0.2 };
  sheet.mergeCells(1, 1, 1, lastColumn);
  sheet.mergeCells(2, 1, 2, lastColumn);
  const titleCell = sheet.getCell(1, 1);
  titleCell.value = title;
  titleCell.font = { name: 'Arial', size: 20, bold: true, color: { argb: `FF${COLORS.white}` } };
  titleCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${COLORS.navy}` } };
  titleCell.alignment = { vertical: 'middle', horizontal: 'left' };
  sheet.getRow(1).height = 38;
  const subtitleCell = sheet.getCell(2, 1);
  subtitleCell.value = subtitle;
  subtitleCell.font = { name: 'Arial', size: 10, italic: true, color: { argb: 'FF667085' } };
  subtitleCell.alignment = { vertical: 'middle', wrapText: true };
  sheet.getRow(2).height = 38;
}

function sectionHeader(sheet, row, label, firstColumn, lastColumn) {
  if (lastColumn > firstColumn) sheet.mergeCells(row, firstColumn, row, lastColumn);
  const cell = sheet.getCell(row, firstColumn);
  cell.value = label;
  cell.font = { name: 'Arial', bold: true, color: { argb: `FF${COLORS.navy}` }, size: 12 };
  cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${COLORS.lightBlue}` } };
  cell.alignment = { vertical: 'middle' };
  sheet.getRow(row).height = 23;
}

function tableHeader(sheet, row, startColumn, endColumn) {
  for (let column = startColumn; column <= endColumn; column += 1) {
    const cell = sheet.getCell(row, column);
    cell.font = { name: 'Arial', bold: true, color: { argb: `FF${COLORS.white}` } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${COLORS.teal}` } };
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    cell.border = BORDER;
  }
  sheet.getRow(row).height = 28;
}

function styleTableBody(sheet, startRow, endRow, startColumn, endColumn) {
  for (let rowNumber = startRow; rowNumber <= endRow; rowNumber += 1) {
    const row = sheet.getRow(rowNumber);
    row.height = Math.max(row.height || 18, 20);
    for (let column = startColumn; column <= endColumn; column += 1) {
      const cell = row.getCell(column);
      cell.font = { name: 'Arial', size: 10, ...(cell.font || {}) };
      cell.border = BORDER;
      cell.alignment = { vertical: 'middle', wrapText: true, ...(cell.alignment || {}) };
      if ((rowNumber - startRow) % 2 === 1) {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${COLORS.lightGrey}` } };
      }
    }
  }
}

function styleTotalRow(sheet, rowNumber, startColumn, endColumn) {
  const row = sheet.getRow(rowNumber);
  row.font = { name: 'Arial', bold: true, color: { argb: `FF${COLORS.navy}` } };
  for (let column = startColumn; column <= endColumn; column += 1) {
    const cell = row.getCell(column);
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${COLORS.lightBlue}` } };
    cell.border = BORDER;
  }
}

function setAllFonts(workbook) {
  for (const sheet of workbook.worksheets) {
    sheet.eachRow({ includeEmpty: true }, row => {
      row.eachCell({ includeEmpty: true }, cell => {
        cell.font = { name: 'Arial', ...(cell.font || {}) };
      });
    });
  }
}

function formatValue(value) {
  return value ?? 'Unavailable';
}

function getLegacyCsvSuggestions(report) {
  const { current, previous, currentStats: stats } = report;
  const suggestions = [];
  if (current.joins === 0) {
    suggestions.push('No new learners joined in this period. Share the group invitation and remind new members how to start private lessons.');
  }
  if (previous.activeLearners >= 3 && current.activeLearners < previous.activeLearners * 0.8) {
    suggestions.push('Active learners declined by at least 20%. Consider a short group reminder or a private follow-up to inactive learners.');
  }
  if (previous.lessonCompletions >= 3 && current.lessonCompletions < previous.lessonCompletions * 0.8) {
    suggestions.push('Recorded lesson completions declined by at least 20%. Check lesson delivery and whether learners need help with exercises.');
  }
  if (stats.untrackedGroupMembers > 0) {
    suggestions.push(`${stats.untrackedGroupMembers.toLocaleString()} group members are not tracked as learners. Check the join-to-private-bot onboarding steps.`);
  }
  const unknownGender = stats.genderStatistics?.unknown || 0;
  if (stats.trackedLearners > 0 && unknownGender / stats.trackedLearners >= 0.5) {
    suggestions.push('At least half of tracked learners have unidentified gender. Review those records where it is appropriate and available.');
  }
  if (!suggestions.length) {
    suggestions.push('Engagement is holding steady. Keep the current lesson and onboarding routine, and review the next report for changes.');
  }
  return suggestions;
}

function getActionTakeaways(report) {
  const current = report.current;
  const previous = report.previous;
  const stats = report.currentStats;
  const actions = [];
  const add = (label, text) => {
    if (text) actions.push({ label, text });
  };
  const percentChange = (currentValue, previousValue) =>
    previousValue > 0 ? (currentValue - previousValue) / previousValue : null;

  if (current.joins === 0) {
    add('Onboarding', 'No new learners joined in this period. Share the group invitation and remind new members how to start private lessons.');
  }
  if (previous.activeLearners >= 3 && current.activeLearners < previous.activeLearners * 0.8) {
    const decline = Math.round((previous.activeLearners - current.activeLearners) / previous.activeLearners * 100);
    add('Engagement', `Active learners declined by ${decline}%. Consider a short group reminder or a private follow-up to inactive learners.`);
  }
  if (previous.lessonCompletions >= 3 && current.lessonCompletions < previous.lessonCompletions * 0.8) {
    const decline = Math.round((previous.lessonCompletions - current.lessonCompletions) / previous.lessonCompletions * 100);
    add('Lesson progress', `Recorded lesson completions declined by ${decline}%. Check lesson delivery and whether learners need help with exercises.`);
  }
  if (stats.untrackedGroupMembers > 0) {
    add('Onboarding gap', `${stats.untrackedGroupMembers.toLocaleString()} group members are not tracked as learners. Check the join-to-private-bot onboarding steps.`);
  }
  const unknownGender = stats.genderStatistics?.unknown || 0;
  if (stats.trackedLearners > 0 && unknownGender / stats.trackedLearners >= 0.5) {
    const share = Math.round(unknownGender / stats.trackedLearners * 100);
    add('Learner records', `${share}% of tracked learners have unidentified gender. Review those records where it is appropriate and available.`);
  }
  if (!actions.length) {
    add('Steady progress', 'Engagement is holding steady. Keep the current lesson and onboarding routine, and review the next report for changes.');
  }

  const change = percentChange(current.joins, previous.joins);
  const displayChange = change === null
    ? 'the previous period had no recorded joins'
    : `${change >= 0 ? 'increased' : 'decreased'} by ${Math.abs(change * 100).toFixed(1)}%`;
  const spike = previous.joins > 0 && current.joins < previous.joins / 1.5;
  add('Join trend', `New joins ${displayChange} compared with the previous period${spike ? ', which was a spike' : ''}.`);

  const snapshots = [...(report.groupMemberHistory || [])].sort((a, b) => a.date.localeCompare(b.date));
  if (snapshots.length >= 2 && Number.isFinite(current.joins)) {
    const growth = snapshots.at(-1).members - snapshots[0].members;
    if (growth > current.joins) {
      add('Group growth', `Group membership grew by ${growth.toLocaleString()}, exceeding registered joins by ${(growth - current.joins).toLocaleString()}. The gap likely includes members who joined without starting the bot.`);
    }
  }

  const hourlyTotals = Array.from({ length: 24 }, (_, hour) =>
    (current.joinWeekdayHours || []).reduce(
      (total, day) => total + (Number.isFinite(day.hours?.[hour]) ? day.hours[hour] : 0), 0
    ));
  let bestWindow = { start: 0, count: -1 };
  for (let start = 0; start <= 20; start += 1) {
    const count = hourlyTotals.slice(start, start + 4).reduce((sum, value) => sum + value, 0);
    if (count > bestWindow.count) bestWindow = { start, count };
  }
  const previousPeak = (report.previous.joinWeekdayHours || [])
    .flatMap(day => day.hours.map((count, hour) => ({ day: day.day, hour, count })))
    .sort((a, b) => b.count - a.count)[0];
  if (bestWindow.count > 0) {
    const end = bestWindow.start + 3;
    add(
      'Best time to post',
      `The busiest consecutive ${end - bestWindow.start + 1}-hour window was ${String(bestWindow.start).padStart(2, '0')}:00–${String(end + 1).padStart(2, '0')}:00. Last period’s peak was ${previousPeak?.count > 0 ? `${previousPeak.day} at ${String(previousPeak.hour).padStart(2, '0')}:00` : 'not available'}.`
    );
  }

  const awaiting = (stats.statusCounts?.awaitingTask || 0) +
    (stats.statusCounts?.awaitingReattempt || 0);
  const completed = stats.statusCounts?.completed || 0;
  if (awaiting > completed) {
    add('Progress bottleneck', `${awaiting.toLocaleString()} learners are awaiting a first task or reattempt, compared with ${completed.toLocaleString()} in completed status. Consider targeted support for learners at this step.`);
  }
  const emptyClasses = (stats.classStatistics || [])
    .filter(classStats => classStats.students === 0)
    .map(classStats => classStats.name || classStats.grade);
  if (emptyClasses.length) {
    add('Class coverage', `No learners are registered in ${emptyClasses.join(', ')}. Verify the class setup or direct new learners to the correct group.`);
  }

  return actions;
}

function buildRawRows(report, csvSuggestions) {
  const rows = [RAW_HEADERS];
  rows.push(
    ['Report', '', 'Period', report.periodLabel],
    ['Report', '', 'Window days', report.periodDays],
    ['Report', '', 'Timezone', report.timeZone],
    ['Report', '', 'Generated at', report.generatedAt]
  );
  for (const [section, summary] of [
    ['Current period', report.current],
    ['Previous period', report.previous]
  ]) {
    rows.push(
      [section, '', 'Start date', summary.startDate],
      [section, '', 'End date', summary.endDate],
      [section, '', 'New joins', summary.joins],
      [section, '', 'Active learners', summary.activeLearners],
      [section, '', 'Active learner-days', summary.activeLearnerDays],
      [section, '', 'Average active learners per day', summary.averageDailyActiveLearners],
      [section, '', 'Timestamp-recorded lesson completions', summary.lessonCompletions]
    );
    for (const weekday of summary.joinWeekdayHours || []) {
      weekday.hours.forEach((count, hour) => rows.push([
        `${section} join hours`,
        weekday.day,
        `${String(hour).padStart(2, '0')}:00 joins`,
        count
      ]));
    }
  }
  const stats = report.currentStats;
  for (const [label, value] of [
    ['Total group members', stats.totalGroupMembers],
    ['Untracked group members', stats.untrackedGroupMembers],
    ['Tracked learners', stats.trackedLearners],
    ['Online group members', stats.onlineGroupMembers],
    ['Lifetime lesson completions', stats.lifetimeLessonCompletions],
    ['Lesson completions in last 7 days', stats.lessonCompletionsLast7Days],
    ['Configured lessons', stats.configuredLessons],
    ['Female learners', stats.genderStatistics.female],
    ['Male learners', stats.genderStatistics.male],
    ['Gender unidentified', stats.genderStatistics.unknown],
    ['Female percentage', stats.trackedLearners ? Math.round(stats.genderStatistics.female / stats.trackedLearners * 100) : 0],
    ['Male percentage', stats.trackedLearners ? Math.round(stats.genderStatistics.male / stats.trackedLearners * 100) : 0],
    ['Unidentified gender percentage', stats.trackedLearners ? Math.round(stats.genderStatistics.unknown / stats.trackedLearners * 100) : 0],
    ['Awaiting task', stats.statusCounts.awaitingTask],
    ['Awaiting reattempt', stats.statusCounts.awaitingReattempt],
    ['Completed status', stats.statusCounts.completed]
  ]) rows.push(['Current statistics', '', label, formatValue(value)]);
  for (const classStats of stats.classStatistics || []) {
    for (const [label, value] of [
      ['Learners', classStats.students],
      ['Joined in last 7 days', classStats.joinedLast7Days],
      ['Active in last 7 days', classStats.activeLearnersLast7Days],
      ['Lifetime lesson completions', classStats.lessonsCompleted],
      ['Lesson completions in last 7 days', classStats.lessonCompletionsLast7Days],
      ['Awaiting task', classStats.awaitingTask],
      ['Awaiting reattempt', classStats.awaitingReattempt],
      ['Completed status', classStats.completed]
    ]) rows.push(['Class statistics', '', `${classStats.name || classStats.grade}: ${label}`, value]);
  }
  for (const day of report.current.dailyStats) {
    rows.push(
      ['Daily breakdown', day.date, 'New joins', day.joins],
      ['Daily breakdown', day.date, 'Active learners', day.activeLearners],
      ['Daily breakdown', day.date, 'Timestamp-recorded lesson completions', day.lessonCompletions]
    );
  }
  for (const snapshot of report.groupMemberHistory || []) {
    rows.push(['Membership snapshots', snapshot.date, 'Group members', snapshot.members]);
  }
  for (const suggestion of csvSuggestions) {
    rows.push(['Suggested action', '', 'Recommendation', suggestion]);
  }
  return rows;
}

function addDashboardSheet(workbook, report, takeaways) {
  const sheet = workbook.addWorksheet('Dashboard');
  setBaseSheet(sheet, 'Telegram Weekly Summary', `${report.periodLabel} · ${report.current.startDate} to ${report.current.endDate} · Previous period ${report.previous.startDate} to ${report.previous.endDate} · Generated ${report.generatedAt} (${report.timeZone})`, 12, COLORS.navy);
  sheet.columns = Array.from({ length: 12 }, (_, index) => ({ width: index % 3 === 0 ? 14 : 12 }));

  const cardSpecs = [
    { first: 1, last: 3, label: 'New joins', formula: '=B10', result: report.current.joins, change: '=E10', changeResult: report.previous.joins ? (report.current.joins - report.previous.joins) / report.previous.joins : 0, format: '0.0%;[Red]-0.0%' },
    { first: 4, last: 6, label: 'Active learners', formula: '=B11', result: report.current.activeLearners, change: '=E11', changeResult: report.previous.activeLearners ? (report.current.activeLearners - report.previous.activeLearners) / report.previous.activeLearners : 0, format: '0.0%;[Red]-0.0%' },
    { first: 7, last: 9, label: 'Lesson completions', formula: '=B14', result: report.current.lessonCompletions, change: '=E14', changeResult: report.previous.lessonCompletions ? (report.current.lessonCompletions - report.previous.lessonCompletions) / report.previous.lessonCompletions : 0, format: '0.0%;[Red]-0.0%' },
    { first: 10, last: 12, label: 'Group members (weekly net growth below)', formula: "='Learners & Classes'!B6", result: safeNumber(report.currentStats.totalGroupMembers) ?? 'n/a' }
  ];
  const snapshots = [...(report.groupMemberHistory || [])].sort((a, b) => a.date.localeCompare(b.date));
  const memberGrowth = snapshots.length >= 2 ? snapshots.at(-1).members - snapshots[0].members : 'n/a';
  const dailyRowsByDate = new Map(report.current.dailyStats.map((day, index) => [day.date, index + 5]));
  const firstSnapshotRow = snapshots.length >= 2 ? dailyRowsByDate.get(snapshots[0].date) : null;
  const lastSnapshotRow = snapshots.length >= 2 ? dailyRowsByDate.get(snapshots.at(-1).date) : null;
  cardSpecs[3].change = firstSnapshotRow && lastSnapshotRow
    ? `=IF(AND(ISNUMBER('Daily Trend'!G${firstSnapshotRow}),ISNUMBER('Daily Trend'!G${lastSnapshotRow})),'Daily Trend'!G${lastSnapshotRow}-'Daily Trend'!G${firstSnapshotRow},"n/a")`
    : '="n/a"';
  cardSpecs[3].changeResult = memberGrowth;
  cardSpecs.forEach(card => {
    sheet.mergeCells(4, card.first, 4, card.last);
    sheet.mergeCells(5, card.first, 5, card.last);
    sheet.mergeCells(6, card.first, 6, card.last);
    const label = sheet.getCell(4, card.first);
    label.value = card.label;
    label.font = { bold: true, color: { argb: `FF${COLORS.navy}` }, size: 11 };
    label.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${COLORS.lightBlue}` } };
    label.alignment = { horizontal: 'center', vertical: 'middle' };
    const value = formula(sheet.getCell(5, card.first), card.formula.slice(1), card.result);
    value.font = { bold: true, color: { argb: `FF${COLORS.navy}` }, size: 26 };
    value.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${COLORS.lightBlue}` } };
    value.alignment = { horizontal: 'center', vertical: 'middle' };
    value.numFmt = '#,##0';
    const change = formula(sheet.getCell(6, card.first), card.change.slice(1), card.changeResult, card.format || '+#,##0;-#,##0;0');
    change.font = { bold: true, color: { argb: `FF${COLORS.navy}` }, size: 10 };
    change.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${COLORS.lightBlue}` } };
    change.alignment = { horizontal: 'center', vertical: 'middle' };
    for (let column = card.first; column <= card.last; column += 1) {
      sheet.getCell(4, column).border = { top: { style: 'medium', color: { argb: `FF${COLORS.teal}` } }, ...BORDER };
      sheet.getCell(5, column).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${COLORS.lightBlue}` } };
      sheet.getCell(6, column).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${COLORS.lightBlue}` } };
    }
  });
  sheet.getRow(4).height = 23;
  sheet.getRow(5).height = 38;
  sheet.getRow(6).height = 22;
  sheet.getCell(6, 1).value = { formula: 'E10', result: report.previous.joins ? (report.current.joins - report.previous.joins) / report.previous.joins : 0 };
  sheet.getCell(6, 4).value = { formula: 'E11', result: report.previous.activeLearners ? (report.current.activeLearners - report.previous.activeLearners) / report.previous.activeLearners : 0 };
  sheet.getCell(6, 7).value = { formula: 'E14', result: report.previous.lessonCompletions ? (report.current.lessonCompletions - report.previous.lessonCompletions) / report.previous.lessonCompletions : 0 };
  sheet.getCell(6, 10).value = { formula: cardSpecs[3].change.slice(1), result: memberGrowth };

  sectionHeader(sheet, 8, 'Week over week', 1, 6);
  const wowHeaders = ['Metric', 'This week', 'Last week', 'Change', '% change', 'Signal'];
  wowHeaders.forEach((value, index) => { sheet.getCell(9, index + 1).value = value; });
  tableHeader(sheet, 9, 1, 6);
  const wowMetrics = [
    ['New joins', report.current.joins, report.previous.joins],
    ['Active learners', report.current.activeLearners, report.previous.activeLearners],
    ['Active learner-days', report.current.activeLearnerDays, report.previous.activeLearnerDays],
    ['Avg active learners per day', report.current.averageDailyActiveLearners, report.previous.averageDailyActiveLearners],
    ['Lesson completions', report.current.lessonCompletions, report.previous.lessonCompletions]
  ];
  wowMetrics.forEach(([label, currentValue, previousValue], index) => {
    const row = 10 + index;
    sheet.getCell(row, 1).value = label;
    if (label === 'Avg active learners per day') {
      formula(sheet.getCell(row, 2), `IF(${report.periodDays}=0,0,'Daily Trend'!D${5 + report.current.dailyStats.length}/${report.periodDays})`, report.current.averageDailyActiveLearners, '0.0');
      formula(sheet.getCell(row, 3), `IF(${report.periodDays}=0,0,C12/${report.periodDays})`, report.previous.averageDailyActiveLearners, '0.0');
    } else {
      const dailyTotalRow = 5 + report.current.dailyStats.length;
      const dailyTotalColumn = label === 'New joins'
        ? 'C'
        : label === 'Active learner-days' ? 'D'
          : label === 'Lesson completions' ? 'E' : null;
      if (dailyTotalColumn) {
        formula(sheet.getCell(row, 2), `'Daily Trend'!${dailyTotalColumn}${dailyTotalRow}`, currentValue);
      } else {
        sheet.getCell(row, 2).value = currentValue;
      }
      sheet.getCell(row, 3).value = previousValue;
    }
    formula(sheet.getCell(row, 4), `B${row}-C${row}`, currentValue - previousValue, '+#,##0.0;-#,##0.0;0.0');
    formula(sheet.getCell(row, 5), `IF(C${row}=0,0,D${row}/C${row})`, previousValue > 0 ? (currentValue - previousValue) / previousValue : 0, '0.0%;[Red]-0.0%');
    const signal = Math.abs(previousValue) > 0 ? (currentValue - previousValue) / previousValue : 0;
    const signalText = signal <= -0.2 ? '▼ Sharp drop' : signal < 0 ? '▼ Down' : signal >= 0.2 ? '▲ Strong rise' : signal > 0 ? '▲ Up' : '● Flat';
    formula(sheet.getCell(row, 6), `IF(E${row}<=-20%,"▼ Sharp drop",IF(E${row}<0,"▼ Down",IF(E${row}>=20%,"▲ Strong rise",IF(E${row}>0,"▲ Up","● Flat"))))`, signalText);
  });
  styleTableBody(sheet, 10, 14, 1, 6);
  sheet.addConditionalFormatting({ ref: 'D10:E14', rules: [
    { type: 'cellIs', operator: 'lessThan', formulae: ['0'], style: { font: { color: { argb: `FF${COLORS.red}` } } } },
    { type: 'cellIs', operator: 'greaterThan', formulae: ['0'], style: { font: { color: { argb: `FF${COLORS.green}` } } } }
  ] });

  sectionHeader(sheet, 17, 'Audience snapshot', 1, 4);
  sectionHeader(sheet, 17, 'Learner progress & lessons', 6, 9);
  const audienceRows = [
    ['Total members', "='Learners & Classes'!B6", safeNumber(report.currentStats.totalGroupMembers) ?? 'n/a', "='Learners & Classes'!C6", 1],
    ['Tracked learners', "='Learners & Classes'!B7", report.currentStats.trackedLearners, "='Learners & Classes'!C7", safeNumber(report.currentStats.trackedLearners) && safeNumber(report.currentStats.totalGroupMembers) ? report.currentStats.trackedLearners / report.currentStats.totalGroupMembers : 'n/a'],
    ['Untracked members', "='Learners & Classes'!B8", report.currentStats.untrackedGroupMembers ?? 'n/a', "='Learners & Classes'!C8", safeNumber(report.currentStats.untrackedGroupMembers) && safeNumber(report.currentStats.totalGroupMembers) ? report.currentStats.untrackedGroupMembers / report.currentStats.totalGroupMembers : 'n/a'],
    ['Female learners', "='Learners & Classes'!B13", report.currentStats.genderStatistics.female, "='Learners & Classes'!C13", report.currentStats.trackedLearners ? report.currentStats.genderStatistics.female / report.currentStats.trackedLearners : 'n/a'],
    ['Male learners', "='Learners & Classes'!B14", report.currentStats.genderStatistics.male, "='Learners & Classes'!C14", report.currentStats.trackedLearners ? report.currentStats.genderStatistics.male / report.currentStats.trackedLearners : 'n/a'],
    ['Online members', "='Learners & Classes'!B9", safeNumber(report.currentStats.onlineGroupMembers) ?? 'n/a', "='Learners & Classes'!C9", 'n/a']
  ];
  audienceRows.forEach(([label, ref, result, shareRef, shareResult], index) => {
    const row = 18 + index;
    sheet.getCell(row, 1).value = label;
    formula(sheet.getCell(row, 2), ref.slice(1), result);
    formula(sheet.getCell(row, 3), shareRef.slice(1), shareResult, '0.0%');
  });
  const statusLinks = [
    ['Awaiting task', 'B21', report.currentStats.statusCounts.awaitingTask],
    ['Awaiting reattempt', 'B22', report.currentStats.statusCounts.awaitingReattempt],
    ['Completed', 'B23', report.currentStats.statusCounts.completed],
    ['Lifetime completions', 'B30', report.currentStats.lifetimeLessonCompletions],
    ['Last 7 day completions', 'B31', report.currentStats.lessonCompletionsLast7Days],
    ['Configured lessons', 'B29', report.currentStats.configuredLessons]
  ];
  statusLinks.forEach(([label, address, result], index) => {
    const row = 18 + index;
    sheet.getCell(row, 6).value = label;
    formula(sheet.getCell(row, 7), `'Learners & Classes'!${address}`, safeNumber(result) ?? 'n/a');
  });
  styleTableBody(sheet, 18, 23, 1, 3);
  styleTableBody(sheet, 18, 23, 6, 7);

  const snapshot = [...(report.groupMemberHistory || [])].sort((a, b) => a.date.localeCompare(b.date));
  const latestSnapshot = snapshot.at(-1);
  if (latestSnapshot && Number.isFinite(report.currentStats.totalGroupMembers) &&
      latestSnapshot.members !== report.currentStats.totalGroupMembers) {
    sectionHeader(sheet, 24, `Note: current group member count (${report.currentStats.totalGroupMembers}) differs from the latest daily snapshot (${latestSnapshot.members} on ${latestSnapshot.date}).`, 1, 12);
  }

  sectionHeader(sheet, 26, 'Key takeaways & suggested actions', 1, 12);
  takeaways.forEach((takeaway, index) => {
    const row = 27 + index;
    sheet.getCell(row, 1).value = takeaway.label;
    sheet.getCell(row, 1).font = { bold: true, color: { argb: `FF${COLORS.navy}` } };
    sheet.mergeCells(row, 2, row, 12);
    sheet.getCell(row, 2).value = takeaway.text;
    sheet.getCell(row, 2).alignment = { wrapText: true, vertical: 'middle' };
    if (index % 2) {
      for (let column = 1; column <= 12; column += 1) {
        sheet.getCell(row, column).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${COLORS.lightGrey}` } };
      }
    }
    sheet.getRow(row).height = 34;
  });
  const noteRow = 27 + takeaways.length;
  sheet.mergeCells(noteRow, 1, noteRow, 12);
  sheet.getCell(noteRow, 1).value = 'Takeaways are generated at export time from the report data.';
  sheet.getCell(noteRow, 1).font = { italic: true, color: { argb: 'FF667085' }, size: 9 };

  sheet.columns[0].width = 28;
  sheet.columns[1].width = 17;
  sheet.columns[2].width = 15;
  sheet.columns[3].width = 13;
  sheet.columns[4].width = 13;
  sheet.columns[5].width = 25;
  sheet.columns[6].width = 16;
  for (const reference of ['A6:A6', 'D6:D6', 'G6:G6', 'J6:J6']) {
    sheet.addConditionalFormatting({ ref: reference, rules: [
      { type: 'cellIs', operator: 'lessThan', formulae: ['0'], style: { font: { color: { argb: `FF${COLORS.red}` } } } },
      { type: 'cellIs', operator: 'greaterThan', formulae: ['0'], style: { font: { color: { argb: `FF${COLORS.green}` } } } }
    ] });
  }
  return { sheet, chartStartRow: noteRow + 2 };
}

function addDailyTrendSheet(workbook, report) {
  const sheet = workbook.addWorksheet('Daily Trend');
  const days = report.current.dailyStats || [];
  setBaseSheet(sheet, 'Daily Trend', `Daily activity for ${report.current.startDate} to ${report.current.endDate}. The last day is partial; generated at ${new Intl.DateTimeFormat('en-US', { timeZone: report.timeZone, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(report.generatedAt))} local time. Active learner total is learner-days, not unique learners.`, 8, COLORS.teal);
  sheet.columns = [
    { width: 14 }, { width: 16 }, { width: 14 }, { width: 18 },
    { width: 18 }, { width: 28 }, { width: 16 }, { width: 20 }
  ];
  const headers = ['Date', 'Weekday', 'New joins', 'Active learners', 'Lesson completions', 'Completions per active learner', 'Group members', 'Net member change'];
  headers.forEach((value, index) => { sheet.getCell(4, index + 1).value = value; });
  tableHeader(sheet, 4, 1, 8);
  const snapshots = new Map((report.groupMemberHistory || []).map(snapshot => [snapshot.date, snapshot.members]));
  days.forEach((day, index) => {
    const row = 5 + index;
    const date = new Date(`${day.date}T00:00:00.000Z`);
    sheet.getCell(row, 1).value = date;
    sheet.getCell(row, 1).numFmt = 'yyyy-mm-dd';
    formula(sheet.getCell(row, 2), `TEXT(A${row},"dddd")`, WEEKDAYS[date.getUTCDay()]);
    sheet.getCell(row, 3).value = safeNumber(day.joins) ?? 0;
    sheet.getCell(row, 4).value = safeNumber(day.activeLearners) ?? 0;
    sheet.getCell(row, 5).value = safeNumber(day.lessonCompletions) ?? 0;
    const ratio = day.activeLearners > 0 ? day.lessonCompletions / day.activeLearners : 'n/a';
    formula(sheet.getCell(row, 6), `IF(D${row}=0,"n/a",E${row}/D${row})`, ratio, '0.00');
    sheet.getCell(row, 7).value = safeNumber(snapshots.get(day.date)) ?? 'n/a';
    if (index === 0) {
      sheet.getCell(row, 8).value = 'n/a';
    } else {
      const previousDate = days[index - 1].date;
      const previousMembers = safeNumber(snapshots.get(previousDate));
      const members = safeNumber(snapshots.get(day.date));
      formula(sheet.getCell(row, 8), `IF(OR(NOT(ISNUMBER(G${row - 1})),NOT(ISNUMBER(G${row}))),"n/a",G${row}-G${row - 1})`, previousMembers !== null && members !== null ? members - previousMembers : 'n/a', '+#,##0;-#,##0;0');
    }
  });
  const firstDayRow = 5;
  const lastDayRow = 4 + days.length;
  const totalRow = lastDayRow + 1;
  sheet.getCell(totalRow, 1).value = 'Total';
  for (const column of [3, 4, 5, 8]) {
    const values = days.map(day => column === 3 ? day.joins : column === 4 ? day.activeLearners : column === 5 ? day.lessonCompletions : 0);
    if (column === 8) {
      const changes = days.slice(1).map((day, index) => {
        const before = safeNumber(snapshots.get(days[index].date));
        const after = safeNumber(snapshots.get(day.date));
        return before !== null && after !== null ? after - before : 0;
      });
      formula(sheet.getCell(totalRow, column), `SUM(H${firstDayRow}:H${lastDayRow})`, changes.reduce((sum, value) => sum + value, 0), '+#,##0;-#,##0;0');
    } else {
      formula(sheet.getCell(totalRow, column), `SUM(${String.fromCharCode(64 + column)}${firstDayRow}:${String.fromCharCode(64 + column)}${lastDayRow})`, values.reduce((sum, value) => sum + (Number.isFinite(value) ? value : 0), 0), '#,##0');
    }
  }
  sheet.getCell(totalRow, 6).value = 'n/a';
  const lastMembers = days.length ? safeNumber(snapshots.get(days.at(-1).date)) : null;
  formula(sheet.getCell(totalRow, 7), `IF(ISNUMBER(G${lastDayRow}),G${lastDayRow},"n/a")`, lastMembers ?? 'n/a');
  styleTableBody(sheet, firstDayRow, lastDayRow, 1, 8);
  styleTotalRow(sheet, totalRow, 1, 8);
  for (const column of [3, 4, 5]) {
    const letter = String.fromCharCode(64 + column);
    sheet.addConditionalFormatting({
      ref: `${letter}${firstDayRow}:${letter}${lastDayRow}`,
      rules: [{
        type: 'colorScale',
        cfvo: [{ type: 'min' }, { type: 'percentile', value: 50 }, { type: 'max' }],
        color: [{ argb: 'FFFFFFFF' }, { argb: 'FFB8E3DD' }, { argb: `FF${COLORS.teal}` }]
      }]
    });
  }
  const noteRow = totalRow + 2;
  sheet.mergeCells(noteRow, 1, noteRow, 8);
  sheet.getCell(noteRow, 1).value = `The final date is partial; report generated at ${new Intl.DateTimeFormat('en-US', { timeZone: report.timeZone, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(report.generatedAt))} local time. Active learner total represents learner-days, not unique learners.`;
  sheet.getCell(noteRow, 1).font = { italic: true, color: { argb: 'FF667085' }, size: 9 };
  sheet.getCell(noteRow, 1).alignment = { wrapText: true };
  sheet.getRow(noteRow).height = 32;
  return { sheet, firstDayRow, lastDayRow, totalRow, chartStartRow: noteRow + 2 };
}

function addJoinHeatmapSheet(workbook, report) {
  const sheet = workbook.addWorksheet('Join Heatmap');
  setBaseSheet(sheet, 'Join Heatmap', `Telegram group joins by weekday and local hour (${report.timeZone}). Both grids include formula totals and peak-hour/day checks.`, 26, COLORS.teal);
  sheet.columns = [{ width: 15 }, ...Array.from({ length: 24 }, () => ({ width: 5.2 })), { width: 12 }];
  const renderGrid = (summary, headingRow, title) => {
    sectionHeader(sheet, headingRow, title, 1, 26);
    const headerRow = headingRow + 1;
    sheet.getCell(headerRow, 1).value = 'Weekday';
    for (let hour = 0; hour < 24; hour += 1) {
      sheet.getCell(headerRow, hour + 2).value = String(hour).padStart(2, '0');
      sheet.getCell(headerRow, hour + 2).alignment = { horizontal: 'center' };
    }
    sheet.getCell(headerRow, 26).value = 'Total';
    tableHeader(sheet, headerRow, 1, 26);
    const rowsByDay = new Map((summary.joinWeekdayHours || []).map(day => [day.day, day.hours]));
    const dailyRows = [];
    for (let dayIndex = 0; dayIndex < 7; dayIndex += 1) {
      const row = headerRow + dayIndex + 1;
      const weekday = WEEKDAYS[dayIndex];
      sheet.getCell(row, 1).value = weekday;
      const hours = rowsByDay.get(weekday) || Array(24).fill(0);
      dailyRows.push(hours);
      hours.forEach((count, hour) => { sheet.getCell(row, hour + 2).value = safeNumber(count) ?? 0; });
      formula(sheet.getCell(row, 26), `SUM(B${row}:Y${row})`, hours.reduce((sum, value) => sum + (Number.isFinite(value) ? value : 0), 0), '#,##0');
    }
    const totalRow = headerRow + 8;
    sheet.getCell(totalRow, 1).value = 'Total';
    for (let hour = 0; hour < 24; hour += 1) {
      const column = hour + 2;
      const total = dailyRows.reduce((sum, day) => sum + (Number.isFinite(day[hour]) ? day[hour] : 0), 0);
      formula(sheet.getCell(totalRow, column), `SUM(${String.fromCharCode(64 + column)}${headerRow + 2}:${String.fromCharCode(64 + column)}${headerRow + 8})`, total, '#,##0');
    }
    const totalJoins = dailyRows.flat().reduce((sum, value) => sum + (Number.isFinite(value) ? value : 0), 0);
    formula(sheet.getCell(totalRow, 26), `SUM(Z${headerRow + 2}:Z${headerRow + 8})`, totalJoins, '#,##0');
    styleTableBody(sheet, headerRow + 1, headerRow + 7, 1, 26);
    styleTotalRow(sheet, totalRow, 1, 26);
    for (let row = headerRow + 1; row <= totalRow; row += 1) {
      for (let column = 2; column <= 25; column += 1) {
        sheet.getCell(row, column).alignment = { horizontal: 'center', vertical: 'middle' };
      }
    }
    sheet.addConditionalFormatting({
      ref: `B${headerRow + 1}:Y${headerRow + 7}`,
      rules: [{
        type: 'colorScale',
        cfvo: [{ type: 'min' }, { type: 'percentile', value: 90 }, { type: 'max' }],
        color: [{ argb: 'FFFFFFFF' }, { argb: 'FFB8E3DD' }, { argb: `FF${COLORS.darkTeal}` }]
      }]
    });
    const peakHour = Math.max(...Array.from({ length: 24 }, (_, hour) =>
      dailyRows.reduce((sum, day) => sum + (Number.isFinite(day[hour]) ? day[hour] : 0), 0)));
    const peakDay = Math.max(...dailyRows.map(day => day.reduce((sum, value) => sum + (Number.isFinite(value) ? value : 0), 0)));
    const peakHourIndex = Array.from({ length: 24 }, (_, hour) => hour).find(hour =>
      dailyRows.reduce((sum, day) => sum + (Number.isFinite(day[hour]) ? day[hour] : 0), 0) === peakHour);
    const peakDayIndex = dailyRows.findIndex(day => day.reduce((sum, value) => sum + (Number.isFinite(value) ? value : 0), 0) === peakDay);
    const peakRow = totalRow + 2;
    sheet.getCell(peakRow, 1).value = 'Peak hour';
    formula(sheet.getCell(peakRow, 2), `IF(MAX(B${totalRow}:Y${totalRow})=0,"n/a",INDEX(B${headerRow}:Y${headerRow},1,MATCH(MAX(B${totalRow}:Y${totalRow}),B${totalRow}:Y${totalRow},0)))`, peakHour ? String(peakHourIndex).padStart(2, '0') : 'n/a');
    sheet.getCell(peakRow + 1, 1).value = 'Peak day';
    formula(sheet.getCell(peakRow + 1, 2), `IF(MAX(Z${headerRow + 2}:Z${headerRow + 8})=0,"n/a",INDEX(A${headerRow + 2}:A${headerRow + 8},MATCH(MAX(Z${headerRow + 2}:Z${headerRow + 8}),Z${headerRow + 2}:Z${headerRow + 8},0)))`, peakDay ? WEEKDAYS[peakDayIndex] : 'n/a');
    styleTableBody(sheet, peakRow, peakRow + 1, 1, 2);
  };
  renderGrid(report.current, 4, 'This week');
  renderGrid(report.previous, 19, 'Previous week');
  return sheet;
}

function addLearnersSheet(workbook, report) {
  const sheet = workbook.addWorksheet('Learners & Classes');
  const stats = report.currentStats;
  const classes = stats.classStatistics || [];
  setBaseSheet(sheet, 'Learners & Classes', 'Current audience, gender, learner progress, lesson totals, and class-by-class comparison. Class-level calculated status totals are shown separately.', Math.max(8, classes.length + 4), COLORS.teal);
  sheet.columns = [{ width: 31 }, { width: 18 }, { width: 15 }, { width: 4 }, ...Array.from({ length: Math.max(4, classes.length + 1) }, () => ({ width: 18 }))];

  sectionHeader(sheet, 4, 'Membership', 1, 3);
  ['Metric', 'Count', 'Share'].forEach((value, index) => { sheet.getCell(5, index + 1).value = value; });
  tableHeader(sheet, 5, 1, 3);
  const membershipRows = [
    ['Total group members', safeNumber(stats.totalGroupMembers) ?? 'n/a'],
    ['Tracked learners', stats.trackedLearners],
    ['Untracked members', null],
    ['Online members', safeNumber(stats.onlineGroupMembers) ?? 'n/a']
  ];
  membershipRows.forEach(([label, count], index) => {
    const row = 6 + index;
    sheet.getCell(row, 1).value = label;
    if (count === null) {
      formula(sheet.getCell(row, 2), 'IF(NOT(ISNUMBER(B6)),"n/a",MAX(0,B6-B7))',
        safeNumber(stats.untrackedGroupMembers) ?? 'n/a');
    } else {
      sheet.getCell(row, 2).value = count;
    }
  });
  formula(sheet.getCell(6, 3), 'IF(OR(NOT(ISNUMBER(B6)),B6=0),"n/a",B6/B6)', Number.isFinite(stats.totalGroupMembers) && stats.totalGroupMembers > 0 ? 1 : 'n/a', '0.0%');
  formula(sheet.getCell(7, 3), 'IF(OR(NOT(ISNUMBER(B6)),B6=0),"n/a",B7/B6)', Number.isFinite(stats.totalGroupMembers) && stats.totalGroupMembers > 0 ? stats.trackedLearners / stats.totalGroupMembers : 'n/a', '0.0%');
  formula(sheet.getCell(8, 3), 'IF(OR(NOT(ISNUMBER(B6)),B6=0),"n/a",B8/B6)', Number.isFinite(stats.totalGroupMembers) && stats.totalGroupMembers > 0 ? stats.untrackedGroupMembers / stats.totalGroupMembers : 'n/a', '0.0%');
  sheet.getCell(9, 3).value = 'n/a';
  styleTableBody(sheet, 6, 9, 1, 3);

  sectionHeader(sheet, 11, 'Learner gender', 1, 3);
  ['Gender', 'Count', 'Share'].forEach((value, index) => { sheet.getCell(12, index + 1).value = value; });
  tableHeader(sheet, 12, 1, 3);
  const genderRows = [
    ['Female', stats.genderStatistics.female],
    ['Male', stats.genderStatistics.male],
    ['Unidentified', stats.genderStatistics.unknown]
  ];
  genderRows.forEach(([label, count], index) => {
    const row = 13 + index;
    sheet.getCell(row, 1).value = label;
    sheet.getCell(row, 2).value = count;
    formula(sheet.getCell(row, 3), `IF($B$7=0,"n/a",B${row}/$B$7)`, stats.trackedLearners ? count / stats.trackedLearners : 'n/a', '0.0%');
  });
  sheet.getCell(16, 1).value = 'Check vs tracked learners';
  formula(sheet.getCell(16, 2), 'IF(SUM(B13:B15)=B7,"OK","Check")',
    stats.genderStatistics.female + stats.genderStatistics.male + stats.genderStatistics.unknown === stats.trackedLearners ? 'OK' : 'Check');
  styleTableBody(sheet, 13, 16, 1, 3);

  sectionHeader(sheet, 19, 'Learner progress', 1, 3);
  ['Status', 'Count', 'Notes'].forEach((value, index) => { sheet.getCell(20, index + 1).value = value; });
  tableHeader(sheet, 20, 1, 3);
  const statuses = [
    ['Awaiting task', stats.statusCounts.awaitingTask, ''],
    ['Awaiting reattempt', stats.statusCounts.awaitingReattempt, ''],
    ['Completed', stats.statusCounts.completed, ''],
    ['Other / in progress', null, 'Calculated as tracked learners minus the three statuses above.']
  ];
  statuses.forEach(([label, count, note], index) => {
    const row = 21 + index;
    sheet.getCell(row, 1).value = label;
    if (count === null) {
      const other = Math.max(0, stats.trackedLearners -
        stats.statusCounts.awaitingTask - stats.statusCounts.awaitingReattempt - stats.statusCounts.completed);
      formula(sheet.getCell(row, 2), 'MAX(0,B7-SUM(B21:B23))', other);
    } else {
      sheet.getCell(row, 2).value = count;
    }
    sheet.getCell(row, 3).value = note;
  });
  styleTableBody(sheet, 21, 24, 1, 3);

  sectionHeader(sheet, 27, 'Lessons', 1, 3);
  ['Metric', 'Value', 'Notes'].forEach((value, index) => { sheet.getCell(28, index + 1).value = value; });
  tableHeader(sheet, 28, 1, 3);
  [
    ['Configured lessons', stats.configuredLessons, ''],
    ['Lifetime completions', stats.lifetimeLessonCompletions, ''],
    ['Last 7 day completions', stats.lessonCompletionsLast7Days, 'Timestamp-recorded'],
    ['Average completions per tracked learner', null, 'Lifetime completions divided by tracked learners']
  ].forEach(([label, value, note], index) => {
    const row = 29 + index;
    sheet.getCell(row, 1).value = label;
    if (value === null) {
      const avg = stats.trackedLearners ? stats.lifetimeLessonCompletions / stats.trackedLearners : 'n/a';
      formula(sheet.getCell(row, 2), 'IF(B7=0,"n/a",B30/B7)', avg, '0.00');
    } else sheet.getCell(row, 2).value = value;
    sheet.getCell(row, 3).value = note;
  });
  styleTableBody(sheet, 29, 32, 1, 3);

  const classHeaderRow = 35;
  sectionHeader(sheet, classHeaderRow, 'Class comparison', 1, Math.max(3, classes.length + 2));
  sheet.getCell(classHeaderRow + 1, 1).value = 'Metric';
  const classList = classes.length ? classes : [{ name: 'No class data', students: 0 }];
  classList.forEach((classStats, index) => {
    const cell = sheet.getCell(classHeaderRow + 1, index + 2);
    cell.value = classStats.name || classStats.grade || 'Unassigned';
    cell.alignment = { horizontal: 'right', vertical: 'middle', readingOrder: 'rtl', wrapText: true };
  });
  const totalColumn = classList.length + 2;
  sheet.getCell(classHeaderRow + 1, totalColumn).value = 'Total / check';
  tableHeader(sheet, classHeaderRow + 1, 1, totalColumn);
  const classMetrics = [
    ['Learners', 'students'],
    ['Joined in last 7 days', 'joinedLast7Days'],
    ['Active in last 7 days', 'activeLearnersLast7Days'],
    ['Lifetime completions', 'lessonsCompleted'],
    ['Completions in last 7 days', 'lessonCompletionsLast7Days'],
    ['Awaiting task', 'awaitingTask'],
    ['Awaiting reattempt', 'awaitingReattempt'],
    ['Completed status', 'completed']
  ];
  classMetrics.forEach(([label, property], metricIndex) => {
    const row = classHeaderRow + 2 + metricIndex;
    sheet.getCell(row, 1).value = label;
    classList.forEach((classStats, classIndex) => {
      sheet.getCell(row, classIndex + 2).value = safeNumber(classStats[property]) ?? 0;
    });
    const firstClassColumn = 2;
    const lastClassColumn = classList.length + 1;
    formula(sheet.getCell(row, totalColumn), `SUM(${sheet.getColumn(firstClassColumn).letter}${row}:${sheet.getColumn(lastClassColumn).letter}${row})`,
      classList.reduce((sum, classStats) => sum + (Number.isFinite(classStats[property]) ? classStats[property] : 0), 0), '#,##0');
  });
  const checkRow = classHeaderRow + 2 + classMetrics.length;
  sheet.getCell(checkRow, 1).value = 'Learners across classes check';
  const totalLearners = classList.reduce((sum, classStats) => sum + (Number.isFinite(classStats.students) ? classStats.students : 0), 0);
  formula(sheet.getCell(checkRow, totalColumn), `IF(${sheet.getColumn(totalColumn).letter}${classHeaderRow + 2}=$B$7,"OK","Check")`,
    totalLearners === stats.trackedLearners ? 'OK' : 'Check');
  styleTableBody(sheet, classHeaderRow + 2, checkRow, 1, totalColumn);
  styleTotalRow(sheet, checkRow, 1, totalColumn);
  const emptyClassNames = classes.filter(classStats => classStats.students === 0)
    .map(classStats => classStats.name || classStats.grade);
  if (emptyClassNames.length) {
    sheet.mergeCells(checkRow + 2, 1, checkRow + 2, Math.max(3, classes.length + 2));
    sheet.getCell(checkRow + 2, 1).value = `Zero-learner classes: ${emptyClassNames.join(', ')}`;
    sheet.getCell(checkRow + 2, 1).font = { italic: true, color: { argb: 'FF667085' } };
    sheet.getRow(checkRow + 2).height = 30;
  }
  sheet.views = [{ showGridLines: false, state: 'frozen', ySplit: 5 }];
}

function addRawDataSheet(workbook, rawRows) {
  const sheet = workbook.addWorksheet('Raw Data');
  setBaseSheet(sheet, 'Raw Data', 'Original flat report rows for audit and downstream analysis. Use the table filters to explore sections and metrics.', 4, COLORS.teal);
  sheet.columns = [{ width: 30 }, { width: 18 }, { width: 45 }, { width: 80 }];
  sheet.views = [{ showGridLines: false, state: 'frozen', ySplit: 4 }];
  const dataRows = rawRows.length > 1 ? rawRows.slice(1) : [];
  sheet.addTable({
    name: 'TelegramReportRawData',
    ref: 'A4',
    headerRow: true,
    totalsRow: false,
    style: { theme: 'TableStyleMedium2', showRowStripes: true },
    columns: RAW_HEADERS.map(name => ({ name, filterButton: true })),
    rows: dataRows.map(row => row.map(value => value ?? 'Unavailable'))
  });
  tableHeader(sheet, 4, 1, 4);
  styleTableBody(sheet, 5, 4 + dataRows.length, 1, 4);
  return sheet;
}

function xmlEscape(value) {
  return String(value).replace(/[<>&'"]/g, char => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;'
  })[char]);
}

function chartTitleXml(title) {
  return `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr/></a:pPr><a:r><a:rPr lang="en-US" sz="1400" b="1"/><a:t>${xmlEscape(title)}</a:t></a:r><a:endParaRPr lang="en-US"/></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>`;
}

function chartXml(chart, axisSeed) {
  const isLine = chart.type === 'line';
  const horizontal = chart.type === 'bar';
  const chartType = isLine ? 'lineChart' : 'barChart';
  const seriesXml = chart.series.map((series, index) => {
    const color = isLine || horizontal || index === 0 ? COLORS.teal : COLORS.navy;
    const pointStyle = isLine
      ? `<c:spPr><a:ln w="28575"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></a:ln></c:spPr><c:marker><c:symbol val="circle"/><c:size val="4"/></c:marker>`
      : `<c:spPr><a:solidFill><a:srgbClr val="${color}"/></a:solidFill><a:ln><a:noFill/></a:ln></c:spPr>`;
    return `<c:ser><c:idx val="${index}"/><c:order val="${index}"/><c:tx><c:v>${xmlEscape(series.name)}</c:v></c:tx>${pointStyle}<c:cat><c:numRef><c:f>${xmlEscape(chart.categories)}</c:f></c:numRef></c:cat><c:val><c:numRef><c:f>${xmlEscape(series.values)}</c:f></c:numRef></c:val>${isLine ? '<c:smooth val="0"/>' : ''}</c:ser>`;
  }).join('');
  const grouping = horizontal ? 'barDir val="bar"/><c:grouping val="clustered"' : isLine ? 'grouping val="standard"' : 'barDir val="col"/><c:grouping val="clustered"';
  const catAxis = `<c:catAx><c:axId val="${axisSeed}"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="${horizontal ? 'l' : 'b'}"/><c:majorTickMark val="out"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:crossAx val="${axisSeed + 1}"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/></c:catAx>`;
  const axisMinimum = Number.isFinite(chart.valueAxisMin)
    ? `<c:min val="${chart.valueAxisMin}"/>`
    : '';
  const valAxis = `<c:valAx><c:axId val="${axisSeed + 1}"/><c:scaling><c:orientation val="minMax"/>${axisMinimum}</c:scaling><c:delete val="0"/><c:axPos val="${horizontal ? 'b' : 'l'}"/><c:majorGridlines/><c:majorTickMark val="out"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:crossAx val="${axisSeed}"/><c:crosses val="autoZero"/><c:crossesAt val="0"/></c:valAx>`;
  const chartSettings = isLine
    ? '<c:marker val="1"/><c:smooth val="0"/>'
    : '<c:gapWidth val="80"/><c:overlap val="0"/>';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><c:lang val="en-US"/><c:roundedCorners val="0"/><c:chart>${chartTitleXml(chart.title)}<c:autoTitleDeleted val="0"/><c:plotArea><c:layout/><c:${chartType}><c:${grouping}/><c:varyColors val="0"/>${seriesXml}${chartSettings}<c:axId val="${axisSeed}"/><c:axId val="${axisSeed + 1}"/></c:${chartType}>${catAxis}${valAxis}</c:plotArea><c:legend><c:legendPos val="b"/><c:overlay val="0"/></c:legend><c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/><c:showDLblsOverMax val="0"/></c:chart></c:chartSpace>`;
}

function anchorXml(chart, index) {
  return `<xdr:twoCellAnchor editAs="oneCell"><xdr:from><xdr:col>${chart.from.col}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${chart.from.row}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:to><xdr:col>${chart.to.col}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${chart.to.row}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to><xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${index + 2}" name="Chart ${index + 1}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rId${index + 1}"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>`;
}

async function addNativeCharts(buffer, sheetCharts) {
  const zip = await JSZip.loadAsync(buffer);
  const contentTypesPath = '[Content_Types].xml';
  let contentTypes = await zip.file(contentTypesPath).async('string');
  let nextChart = 1;
  let nextDrawing = 1;
  const overrides = [];
  for (const sheetChartGroup of sheetCharts) {
    const drawingNumber = nextDrawing++;
    const drawingPath = `xl/drawings/drawing${drawingNumber}.xml`;
    const drawingRelsPath = `xl/drawings/_rels/drawing${drawingNumber}.xml.rels`;
    const anchors = [];
    const drawingRelationships = [];
    for (const chart of sheetChartGroup.charts) {
      const chartNumber = nextChart++;
      const chartPath = `xl/charts/chart${chartNumber}.xml`;
      zip.file(chartPath, chartXml(chart, 100000 + chartNumber * 2));
      anchors.push(anchorXml(chart, anchors.length));
      drawingRelationships.push(`<Relationship Id="rId${anchors.length}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart${chartNumber}.xml"/>`);
      overrides.push(`<Override PartName="/${chartPath}" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`);
    }
    zip.file(drawingPath, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">${anchors.join('')}</xdr:wsDr>`);
    zip.file(drawingRelsPath, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${drawingRelationships.join('')}</Relationships>`);
    const sheetPath = `xl/worksheets/sheet${sheetChartGroup.sheetIndex}.xml`;
    let sheetXml = await zip.file(sheetPath).async('string');
    sheetXml = sheetXml.replace('</worksheet>', `<drawing r:id="rId1"/></worksheet>`);
    zip.file(sheetPath, sheetXml);
    zip.file(`xl/worksheets/_rels/sheet${sheetChartGroup.sheetIndex}.xml.rels`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing${drawingNumber}.xml"/></Relationships>`);
    overrides.push(`<Override PartName="/${drawingPath}" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>`);
  }
  contentTypes = contentTypes.replace('</Types>', `${overrides.join('')}</Types>`);
  zip.file(contentTypesPath, contentTypes);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}

function prepareCharts(daily, report, dashboardChartStartRow) {
  const last = daily.lastDayRow;
  const dailyCategories = `'Daily Trend'!$A$${daily.firstDayRow}:$A$${last}`;
  const dailyMembers = `'Daily Trend'!$G$${daily.firstDayRow}:$G$${last}`;
  const dailyJoins = `'Daily Trend'!$C$${daily.firstDayRow}:$C$${last}`;
  const dailyCompletions = `'Daily Trend'!$E$${daily.firstDayRow}:$E$${last}`;
  const statusLastRow = 24;
  const observedMembership = (report.groupMemberHistory || [])
    .map(snapshot => snapshot.members)
    .filter(Number.isFinite);
  const memberAxisMin = observedMembership.length
    ? Math.max(0, Math.floor(Math.min(...observedMembership) * 0.9))
    : 0;
  return [
    {
      sheetIndex: 1,
      charts: [
        {
          type: 'line',
          title: 'Group members by day',
          categories: dailyCategories,
          series: [{ name: 'Group members', values: dailyMembers }],
          valueAxisMin: memberAxisMin,
          from: { col: 0, row: dashboardChartStartRow - 1 },
          to: { col: 7, row: dashboardChartStartRow + 15 }
        },
        {
          type: 'column',
          title: 'New joins by day',
          categories: dailyCategories,
          series: [{ name: 'New joins', values: dailyJoins }],
          from: { col: 7, row: dashboardChartStartRow - 1 },
          to: { col: 12, row: dashboardChartStartRow + 15 }
        }
      ]
    },
    {
      sheetIndex: 2,
      charts: [
        {
          type: 'column',
          title: 'New joins vs lesson completions',
          categories: dailyCategories,
          series: [
            { name: 'New joins', values: dailyJoins },
            { name: 'Lesson completions', values: dailyCompletions }
          ],
          from: { col: 0, row: daily.chartStartRow - 1 },
          to: { col: 8, row: daily.chartStartRow + 16 }
        },
        {
          type: 'line',
          title: 'Active learners per day',
          categories: dailyCategories,
          series: [{ name: 'Active learners', values: `'Daily Trend'!$D$${daily.firstDayRow}:$D$${last}` }],
          from: { col: 8, row: daily.chartStartRow - 1 },
          to: { col: 16, row: daily.chartStartRow + 16 }
        }
      ]
    },
    {
      sheetIndex: 4,
      charts: [{
        type: 'bar',
        title: 'Learners by progress status',
        categories: `'Learners & Classes'!$A$21:$A$${statusLastRow}`,
        series: [{ name: 'Learners', values: `'Learners & Classes'!$B$21:$B$${statusLastRow}` }],
        from: { col: 7, row: 3 },
        to: { col: 15, row: 20 }
      }]
    }
  ];
}

export async function createTelegramSummaryWorkbook(report) {
  if (!report || !report.current || !report.previous || !report.currentStats ||
      !Array.isArray(report.current.dailyStats)) {
    throw new Error('Telegram summary report data is invalid.');
  }
  const takeaways = getActionTakeaways(report);
  const rawRows = buildRawRows(report, getLegacyCsvSuggestions(report));
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'WhatsApp Phone Agent';
  workbook.subject = 'Telegram weekly summary';
  workbook.title = 'Telegram Weekly Summary';
  workbook.created = new Date(report.generatedAt);
  workbook.modified = new Date(report.generatedAt);
  const dashboard = addDashboardSheet(workbook, report, takeaways);
  const daily = addDailyTrendSheet(workbook, report);
  addJoinHeatmapSheet(workbook, report);
  addLearnersSheet(workbook, report);
  addRawDataSheet(workbook, rawRows);
  setAllFonts(workbook);

  const buffer = await workbook.xlsx.writeBuffer();
  const charts = prepareCharts(daily, report, dashboard.chartStartRow);
  const output = await addNativeCharts(buffer, charts);
  return { buffer: output, rawRows, takeaways };
}

