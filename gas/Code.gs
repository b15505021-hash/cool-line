/**
 * COOL-LINE v7（開源雙雲端旗艦版・永久記憶金鑰・零重複零污染）
 * 核心修復：
 * 1. 金鑰雲端永久記憶（ScriptProperties）：重貼程式碼忘記填 Token 也不會再「已讀不回」！
 * 2. 雙雲端防衝突保護：當 GitHub Actions (Canvas API) 啟用時，GAS 不再用 .ics 把已繳交作業塞回清單
 * 3. 永久保留「完成」勾勾：在 LINE 手動打勾完成的項目，下次雲端同步不會被洗掉
 * 4. 點擊任一作業／考試標題，直接以手機外部瀏覽器（Safari/Chrome）開啟該作業繳交頁
 * 5. 台北 08:00 起由巡檢補發晨報，LINE 成功後才記錄日期。
 */

// ==================== 設定區（支援雲端自動記憶，貼過一次或跑過 cloud_sync 即永久保存） ====================
const CONFIG = {
  LINE_CHANNEL_ACCESS_TOKEN: '請填入您的_LINE_CHANNEL_ACCESS_TOKEN',
  LINE_USER_ID: '請填入您的_LINE_USER_ID',
  GEMINI_API_KEY: '請填入您的_GEMINI_API_KEY',
  // 選填：用來從 LINE 一鍵觸發 GitHub Actions 立即登入 COOL 爬蟲
  GITHUB_REPO: '請填入您的_GITHUB_REPO', // 格式：帳號/cool-line
  GITHUB_TOKEN: '請填入您的_GITHUB_PAT', // GitHub Fine-grained PAT (Actions: Read and write)
  // 選填：僅在未使用 GitHub Actions 時作為備援行事曆來源
  COOL_ICS_URL: '',
  GMAIL_LABEL_NAME: 'COOL-已通知',
};
// ==========================================================================================================

const PROP_NOTIFIED_KEY = 'COOL_NOTIFIED_IDS';
const PROP_TASKS_KEY = 'COOL_TASKS_LIST';
const PROP_GRADES_KEY = 'COOL_GRADES_LIST';
const PROP_GS_SEEN_GRADES_KEY = 'COOL_GS_SEEN_GRADES';
const PROP_PENDING_DATE_KEY = 'COOL_PENDING_PICKED_DATE';
const PROP_PENDING_CAT_KEY = 'COOL_PENDING_PICKED_CAT';
const PROP_LAST_CANVAS_SYNC = 'COOL_LAST_CANVAS_SYNC_MS';
const PROP_LAST_MORNING_DATE = 'COOL_LAST_MORNING_PUSH_DATE';
const PROP_LAST_WEEKLY_DATE = 'COOL_LAST_WEEKLY_PUSH_DATE';
const COOL_LINE_VERSION = '2026.12.15';
const MAX_STORED_IDS = 150;
const MAX_STORED_TASKS = 30;
const SAFE_PROP_BYTES = 7500;

function setCheckedProperty_(props, key, value) {
  if (!value || Utilities.newBlob(value).getBytes().length > SAFE_PROP_BYTES) {
    throw new Error('無效或過大的屬性：' + key);
  }
  props.setProperty(key, value);
}

/**
 * 智慧讀取金鑰：若程式碼內有填寫有效值，自動存入雲端屬性；若為預設範本字，自動從雲端屬性讀取！
 */
function getSecret_(key) {
  const props = PropertiesService.getScriptProperties();
  const propKey = 'CFG_' + key;
  const codeVal = (CONFIG[key] || '').trim();
  const isPlaceholder = !codeVal || codeVal.startsWith('請');

  if (!isPlaceholder) {
    if (props.getProperty(propKey) !== codeVal) {
      setCheckedProperty_(props, propKey, codeVal);
    }
    return codeVal;
  }
  return (props.getProperty(propKey) || '').trim();
}

function hasRecentCanvasSync_() {
  const lastMs = Number(PropertiesService.getScriptProperties().getProperty(PROP_LAST_CANVAS_SYNC) || 0);
  // 36 小時內有跑過 GitHub Actions / cloud_sync.py 即視為雙雲端模式
  return lastMs > 0 && Date.now() - lastMs < 36 * 3600 * 1000;
}

/**
 * 排程 1（每 5 分鐘）：偵測 Gmail 即時新公告／突襲通知並推播
 */
function checkCoolUpdates() {
  // 在 Gmail 查詢前執行，避免信箱授權或配額問題中斷晨報。
  const hour = Number(Utilities.formatDate(new Date(), 'Asia/Taipei', 'H'));
  if (hour >= 8 && hour < 11) {
    try { sendDailyMorningBriefing(); }
    catch (err) { Logger.log('晨報未完成，下次巡檢重試。'); }
  }
  const notifiedIds = loadNotifiedIds_();
  const tasks = loadTasks_();
  const canvasMode = hasRecentCanvasSync_();
  const alerts = [];
  const pendingGmailThreads = [];
  const newNotifiedIds = [];

  const label = getOrCreateLabel_(CONFIG.GMAIL_LABEL_NAME);
  const query = `(from:ntu-cool@cool.ntu.edu.tw OR from:gradescope.com) -label:"${CONFIG.GMAIL_LABEL_NAME}" newer_than:7d`;
  const threads = GmailApp.search(query, 0, 15);

  for (const thread of threads) {
    const messages = thread.getMessages();
    let threadHasAlert = false;

    for (const msg of messages) {
      const uid = `mail_${msg.getId()}`;
      if (notifiedIds.has(uid)) continue;

      const fromAddr = (msg.getFrom() || '').toLowerCase();
      const isGradescopeMail = fromAddr.includes('gradescope.com');
      const rawSubject = msg.getSubject() || (isGradescopeMail ? 'Gradescope 通知信' : 'NTU COOL 通知信');
      const cleanTitle = shortenTitle_(rawSubject);
      const plainBody = extractCleanBody_(msg);
      const cancelled = isCancelledNotice_(rawSubject, plainBody);
      const category = classifyCategory_(rawSubject, plainBody);

      // Gradescope 僅處理出分／重改通知信，忽略繳交確認收據等雜訊
      if (isGradescopeMail && category !== 'grade') {
        newNotifiedIds.push(uid);
        threadHasAlert = true;
        continue;
      }

      // 講義／檔案上傳通知信不推播，直接標記已處理避免重複掃描
      if (category === 'file') {
        newNotifiedIds.push(uid);
        threadHasAlert = true;
        continue;
      }

      const summary = summarizeWithGemini_(rawSubject, plainBody);
      const parsedDue = cancelled ? null : extractDueDateFromText_(rawSubject + ' ' + plainBody);

      // 僅在未使用 Canvas API 同步時，才把信件猜測項目放進清單（避免污染精準清單）
      if (!cancelled && !canvasMode && (category === 'exam' || category === 'homework')) {
        upsertTask_(tasks, {
          id: uid,
          title: cleanTitle,
          category: category,
          dueMs: parsedDue ? parsedDue.dueMs : null,
          dueDisplay: parsedDue ? parsedDue.dueDisplay : '詳見信件',
          done: false,
          url: 'https://cool.ntu.edu.tw',
        });
      }

      alerts.push({
        category: category,
        type: getCategoryBadge_(category),
        title: cleanTitle,
        detail: summary,
        dueText: parsedDue ? parsedDue.dueDisplay : '',
      });

      newNotifiedIds.push(uid);
      threadHasAlert = true;
    }

    if (threadHasAlert) pendingGmailThreads.push(thread);
    else thread.addLabel(label);
  }

  // 僅在未使用 Canvas API 同步時，才啟用 .ics 備援（避免把已繳交作業塞回清單）
  const icsUrl = getSecret_('COOL_ICS_URL');
  if (!canvasMode && icsUrl && icsUrl.startsWith('http')) {
    const icsEvents = fetchUpcomingFromIcs_(icsUrl);
    for (const ev of icsEvents) {
      const uid = `ics_${ev.uid}`;
      const category = classifyCategory_(ev.summary, '');
      const cleanTitle = shortenTitle_(ev.summary);
      upsertTask_(tasks, {
        id: uid,
        title: cleanTitle,
        category: category,
        dueMs: ev.dueMs,
        dueDisplay: ev.dueDisplay,
        done: false,
        url: 'https://cool.ntu.edu.tw',
      });

      if (!notifiedIds.has(uid)) {
        alerts.push({
          category: category,
          type: getCategoryBadge_(category),
          title: cleanTitle,
          detail: '偵測到新行事曆任務（已同步至待辦清單）',
          dueText: ev.dueDisplay,
        });
        newNotifiedIds.push(uid);
      }
    }
  }

  if (!canvasMode) saveTasks_(tasks);

  if (alerts.length > 0) {
    const hasGrade = alerts.some((item) => item.category === 'grade');
    const nonGradeAlerts = alerts.filter((item) => item.category !== 'grade');
    let alertsToPush = alerts;

    if (hasGrade && canvasMode) {
      const ghRes = triggerGithubCoolCrawler_('grades');
      if (ghRes.ok) {
        Logger.log('偵測到成績出爐信，已觸發 GitHub Actions 自動抓取具體分數。');
        alertsToPush = nonGradeAlerts;
      }
    }

    const pushOk = alertsToPush.length > 0 ? pushMergedLineAlert_(alertsToPush) : true;
    if (pushOk) {
      for (const uid of newNotifiedIds) notifiedIds.add(uid);
      saveNotifiedIds_(notifiedIds);
      for (const thread of pendingGmailThreads) thread.addLabel(label);
    }
  } else {
    if (newNotifiedIds.length > 0) {
      for (const uid of newNotifiedIds) notifiedIds.add(uid);
      saveNotifiedIds_(notifiedIds);
      for (const thread of pendingGmailThreads) thread.addLabel(label);
    }
    Logger.log('本次檢查無需推播的新動態。');
  }
}

/**
 * 排程 2（每天早上 8 點）：早安問候與備援提醒（自動避開與 GitHub Actions 重複推播）
 */
function sendDailyMorningBriefing(event) {
  // 舊的每日觸發器可能沿用其他時區。
  const hour = Number(Utilities.formatDate(new Date(), 'Asia/Taipei', 'H'));
  if (event && event.triggerUid && (hour < 8 || hour >= 11)) return;
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return 'busy';
  try {
    const today = Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM-dd');
    if (PropertiesService.getScriptProperties().getProperty(PROP_LAST_MORNING_DATE) === today) return;
    pushMorningBriefing_();
  } finally {
    lock.releaseLock();
  }
}

function pushMorningBriefing_() {
  const tasks = loadTasks_();
  const canvasMode = hasRecentCanvasSync_();
  if (!canvasMode) {
    syncIcsIntoTasks_(tasks);
    saveTasks_(tasks);
  }

  const now = new Date();
  const todayStr = Utilities.formatDate(now, 'Asia/Taipei', 'yyyy-MM-dd');
  const todayLabel = Utilities.formatDate(now, 'Asia/Taipei', 'MM/dd (EEE)');
  const twoDaysLater = new Date(now.getTime() + 2 * 86400 * 1000);
  const twoDaysStr = Utilities.formatDate(twoDaysLater, 'Asia/Taipei', 'yyyy-MM-dd');
  const twoDaysLabel = Utilities.formatDate(twoDaysLater, 'Asia/Taipei', 'MM/dd (EEE)');

  const sortedTasks = sortTasks_(tasks);
  const dueToday = sortedTasks.filter((t) => {
    if (t.done || !t.dueMs || t.dueMs < now.getTime()) return false;
    return Utilities.formatDate(new Date(t.dueMs), 'Asia/Taipei', 'yyyy-MM-dd') === todayStr;
  });
  const dueInTwoDays = sortedTasks.filter((t) => {
    if (t.done || !t.dueMs) return false;
    return Utilities.formatDate(new Date(t.dueMs), 'Asia/Taipei', 'yyyy-MM-dd') === twoDaysStr;
  });

  const props = PropertiesService.getScriptProperties();
  const hourNum = Number(Utilities.formatDate(now, 'Asia/Taipei', 'H'));
  const greetIcon = hourNum >= 5 && hourNum < 11 ? '☀️' : hourNum >= 11 && hourNum < 18 ? '🌤️' : '🌙';
  const greetWord = hourNum >= 5 && hourNum < 11 ? '早安' : hourNum >= 11 && hourNum < 18 ? '午安' : '晚安';

  let alerts = [];
  for (const t of dueToday) {
    const isExam = t.category === 'exam';
    const timeOnly = Utilities.formatDate(new Date(t.dueMs), 'Asia/Taipei', 'HH:mm');
    alerts.push({
      category: isExam ? 'exam' : 'homework',
      type: getCategoryBadge_(t.category),
      title: t.title,
      dueText: `今日 ${timeOnly} ${isExam ? '開考' : '截止'}`,
      detail: isExam ? '🚨 今日有考試，請確認考場、時間與應考物品！' : '🔥 今日截止尚未繳交，請記得至 NTU COOL 確認繳交。',
    });
  }
  for (const t of dueInTwoDays) {
    const isExam = t.category === 'exam';
    const timeOnly = Utilities.formatDate(new Date(t.dueMs), 'Asia/Taipei', 'HH:mm');
    alerts.push({
      category: isExam ? 'exam' : 'homework',
      type: `⏳ 2 天後・${getCategoryBadge_(t.category)}`,
      title: t.title,
      dueText: `${twoDaysLabel} ${timeOnly} ${isExam ? '開考' : '截止'}`,
      detail: '距離死線只剩 2 天，提早安排時間準備！',
    });
  }

  let title = '';
  let subtitle = '';
  if (dueToday.length > 0 && dueToday.some((t) => t.category === 'exam')) {
    title = `🚨 ${greetWord}緊急提醒（${todayLabel}）`;
    subtitle = `今日有 ${dueToday.length} 項截止／考試${dueInTwoDays.length ? ` ＋ 2 天後 ${dueInTwoDays.length} 項預告` : ''}`;
  } else if (dueToday.length > 0) {
    title = `${greetIcon} ${greetWord}死線提醒（${todayLabel}）`;
    subtitle = `今日有 ${dueToday.length} 項截止任務${dueInTwoDays.length ? ` ＋ 2 天後 ${dueInTwoDays.length} 項預告` : ''}`;
  } else if (dueInTwoDays.length > 0) {
    title = `⏰ ${greetWord}・2 天後預告（${twoDaysLabel}）`;
    subtitle = `今日無截止，2 天後有 ${dueInTwoDays.length} 項待辦`;
  } else {
    alerts = [
      {
        category: 'calm',
        type: '✅ 無緊急死線',
        title: '今天與兩天後皆沒有未繳交的作業或考試',
        dueText: '',
        detail: '機器人持續為你監控 NTU COOL，祝你今天順心！',
      },
    ];
    title = `${greetIcon} ${greetWord}報平安（${todayLabel}）`;
    subtitle = '今日與兩天後皆無截止任務';
  }

  const flex = buildAlertFlexMessage_(alerts, title, subtitle);
  flex.quickReply = buildQuickReplyBar_();
  if (!pushLineMessages_([flex])) {
    throw new Error('LINE 未接受晨報，保留重試。');
  }
  setCheckedProperty_(props, PROP_LAST_MORNING_DATE, todayStr);
}

function importPastCoolTasks(fastMode) {
  if (hasRecentCanvasSync_()) {
    // 雙雲端模式下，保護 Canvas API 同步的乾淨未繳交清單不被 Gmail 舊信覆蓋
    checkCoolUpdates();
    return 0;
  }

  const notifiedIds = loadNotifiedIds_();
  let tasks = loadTasks_().filter((t) => t.id.startsWith('man_') || t.done);

  const now = new Date();
  const todayStartMs = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0).getTime();

  let importedCount = 0;
  const limit = fastMode ? 20 : 35;
  const threads = GmailApp.search('from:ntu-cool@cool.ntu.edu.tw newer_than:30d', 0, limit);

  for (const thread of threads) {
    for (const msg of thread.getMessages()) {
      const uid = `mail_${msg.getId()}`;
      const rawSubject = msg.getSubject() || 'NTU COOL 通知信';
      const plainBody = extractCleanBody_(msg);
      const cancelled = isCancelledNotice_(rawSubject, plainBody);
      const category = classifyCategory_(rawSubject, plainBody);
      const parsedDue = cancelled ? null : extractDueDateFromText_(rawSubject + ' ' + plainBody);
      const isExpired = parsedDue && parsedDue.dueMs < todayStartMs;

      if (!cancelled && (category === 'exam' || category === 'homework') && !isExpired) {
        const existed = tasks.some((t) => t.id === uid);
        upsertTask_(tasks, {
          id: uid,
          title: shortenTitle_(rawSubject),
          category: category,
          dueMs: parsedDue ? parsedDue.dueMs : null,
          dueDisplay: parsedDue ? parsedDue.dueDisplay : '詳見信件',
          done: false,
          url: 'https://cool.ntu.edu.tw',
        });
        if (!existed) importedCount++;
      }
      notifiedIds.add(uid);
    }
  }

  importedCount += syncIcsIntoTasks_(tasks);
  saveTasks_(tasks);
  saveNotifiedIds_(notifiedIds);
  return importedCount;
}

function testLinePush() {
  const ok = pushMergedLineAlert_([
    {
      category: 'exam',
      type: '⚡ 考試',
      title: '【緊急測試】微積分第 12 週突襲小考',
      detail: '📌 限時 10 分鐘作答｜⏰ 立即截止｜⚠️ 請馬上開啟 COOL',
      dueText: '今日 14:30',
    },
  ]);
  Logger.log(ok ? '測試推播成功！' : '測試推播失敗，請檢查執行紀錄。');
}

const PROP_TRIGGERS_CHECKED = 'COOL_TRIGGERS_V3_CHECKED_MS';
const PROP_LAST_NIGHT_DATE = 'COOL_LAST_NIGHT_PUSH_DATE';

/**
 * 排程 3（每晚 22 點）：睡前最後搶救提醒 ＋ 明日考試／作業預告
 */
function sendNightDeadlineAlert() {
  const tasks = loadTasks_();
  const now = new Date();
  const todayStr = Utilities.formatDate(now, 'Asia/Taipei', 'yyyy-MM-dd');
  const todayLabel = Utilities.formatDate(now, 'Asia/Taipei', 'MM/dd (EEE)');
  const tomorrow = new Date(now.getTime() + 86400 * 1000);
  const tomorrowStr = Utilities.formatDate(tomorrow, 'Asia/Taipei', 'yyyy-MM-dd');
  const tomorrowLabel = Utilities.formatDate(tomorrow, 'Asia/Taipei', 'MM/dd (EEE)');
  const props = PropertiesService.getScriptProperties();

  if (props.getProperty(PROP_LAST_NIGHT_DATE) === todayStr) {
    Logger.log('今日已發送過睡前搶救提醒，略過重複發送。');
    return;
  }

  const sortedTasks = sortTasks_(tasks);
  const dueToday = sortedTasks.filter((t) => {
    if (t.done || !t.dueMs) return false;
    return Utilities.formatDate(new Date(t.dueMs), 'Asia/Taipei', 'yyyy-MM-dd') === todayStr && t.dueMs >= now.getTime();
  });
  const dueTomorrow = sortedTasks.filter((t) => {
    if (t.done || !t.dueMs) return false;
    return Utilities.formatDate(new Date(t.dueMs), 'Asia/Taipei', 'yyyy-MM-dd') === tomorrowStr;
  });

  if (dueToday.length === 0 && dueTomorrow.length === 0) {
    Logger.log('今晚無尚未截止的今日任務，明日亦無預告項目，無須發送晚安提醒。');
    return;
  }

  const alerts = [];
  for (const t of dueToday) {
    const isExam = t.category === 'exam';
    const timeOnly = Utilities.formatDate(new Date(t.dueMs), 'Asia/Taipei', 'HH:mm');
    alerts.push({
      category: isExam ? 'exam' : 'homework',
      type: `🔥 今晚搶救・${getCategoryBadge_(t.category)}`,
      title: t.title,
      dueText: `今日 ${timeOnly} ${isExam ? '開考' : '截止'}`,
      detail: '🔥 今日死線即將到期，請盡快至 NTU COOL 確認繳交！',
    });
  }
  for (const t of dueTomorrow) {
    const isExam = t.category === 'exam';
    const timeOnly = Utilities.formatDate(new Date(t.dueMs), 'Asia/Taipei', 'HH:mm');
    alerts.push({
      category: isExam ? 'exam' : 'homework',
      type: `🌙 明日預告・${getCategoryBadge_(t.category)}`,
      title: t.title,
      dueText: `明日 ${timeOnly} ${isExam ? '開考' : '截止'}`,
      detail: isExam
        ? '⚡ 明天有考試！睡前請確認考場、時間與應考物品，早點休息！'
        : '📝 明天有作業截止，記得提早預留時間完成並繳交。',
    });
  }

  let title = '';
  let subtitle = '';
  if (dueToday.length > 0 && dueTomorrow.length > 0) {
    title = `🔥 睡前搶救 ＋ 明日預告（${todayLabel}）`;
    subtitle = `今晚 ${dueToday.length} 項截止 ＋ 明日（${tomorrowLabel}）${dueTomorrow.length} 項預告`;
  } else if (dueToday.length > 0) {
    title = `🔥 睡前搶救提醒（${todayLabel}）`;
    subtitle = `今晚尚有 ${dueToday.length} 項未繳交截止`;
  } else {
    const hasExamTomorrow = dueTomorrow.some((t) => t.category === 'exam');
    title = hasExamTomorrow
      ? `🌙 晚安考試預告（明日 ${tomorrowLabel}）`
      : `🌙 晚安明日預告（明日 ${tomorrowLabel}）`;
    subtitle = `明天共有 ${dueTomorrow.length} 項${hasExamTomorrow ? '待辦（含考試）' : '作業截止'}，提早準備早點睡！`;
  }

  const flex = buildAlertFlexMessage_(alerts, title, subtitle);
  flex.quickReply = buildQuickReplyBar_();
  if (pushLineMessages_([flex])) setCheckedProperty_(props, PROP_LAST_NIGHT_DATE, todayStr);
}

/**
 * 自動建立必要排程觸發條件（免手動設定 GAS 鬧鐘！）
 * 每 24 小時最多檢查一次，確保不重複建立也不拖慢 LINE 回覆速度。
 */
function ensureTriggersInstalled_() {
  try {
    const props = PropertiesService.getScriptProperties();
    const lastCheck = Number(props.getProperty(PROP_TRIGGERS_CHECKED) || 0);
    if (lastCheck > 0 && Date.now() - lastCheck < 24 * 3600 * 1000) return;

    const existing = ScriptApp.getProjectTriggers().map((t) => t.getHandlerFunction());
    if (!existing.includes('checkCoolUpdates')) {
      ScriptApp.newTrigger('checkCoolUpdates').timeBased().everyMinutes(5).create();
    }
    if (!existing.includes('sendDailyMorningBriefing')) {
      ScriptApp.newTrigger('sendDailyMorningBriefing').timeBased().inTimezone('Asia/Taipei').everyDays(1).atHour(8).create();
    }
    if (!existing.includes('sendNightDeadlineAlert')) {
      ScriptApp.newTrigger('sendNightDeadlineAlert').timeBased().inTimezone('Asia/Taipei').everyDays(1).atHour(22).create();
    }
    setCheckedProperty_(props, PROP_TRIGGERS_CHECKED, String(Date.now()));
  } catch (err) {
    Logger.log('自動建立排程觸發條件略過：' + err);
  }
}

function buildTasksIcs_(catFilter) {
  let tasks = sortTasks_(loadTasks_()).filter((t) => !t.done && t.dueMs);
  const filter = String(catFilter || '').toLowerCase();
  let calName = 'NTU COOL 死線';
  let calColor = '#2563EB';
  if (filter === 'exam') {
    tasks = tasks.filter((t) => t.category === 'exam');
    calName = '⚡ NTU COOL 考試';
    calColor = '#EF4444';
  } else if (filter === 'homework' || filter === 'hw') {
    tasks = tasks.filter((t) => t.category !== 'exam');
    calName = '📝 NTU COOL 作業';
    calColor = '#10B981';
  }

  const esc = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
  const fmtUtc = (ms) => Utilities.formatDate(new Date(ms), 'UTC', "yyyyMMdd'T'HHmmss'Z'");
  const fmtLocal = (ms) => Utilities.formatDate(new Date(ms), 'Asia/Taipei', "yyyyMMdd'T'HHmmss");
  const fmtDate = (ms) => Utilities.formatDate(new Date(ms), 'Asia/Taipei', 'yyyyMMdd');
  const nowUtc = fmtUtc(Date.now());

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//COOL-LINE//NTU COOL Deadlines//ZH',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${calName}`,
    `X-APPLE-CALENDAR-COLOR:${calColor}`,
    `COLOR:${calColor}`,
    'X-WR-TIMEZONE:Asia/Taipei',
    'REFRESH-INTERVAL;VALUE=DURATION:PT15M',
    'X-PUBLISHED-TTL:PT15M',
    'BEGIN:VTIMEZONE',
    'TZID:Asia/Taipei',
    'BEGIN:STANDARD',
    'TZOFFSETFROM:+0800',
    'TZOFFSETTO:+0800',
    'TZNAME:CST',
    'DTSTART:19700101T000000',
    'END:STANDARD',
    'END:VTIMEZONE',
  ];

  for (const t of tasks) {
    const dueMs = Number(t.dueMs);
    const isExam = t.category === 'exam';
    const dueTimeOnly = Utilities.formatDate(new Date(dueMs), 'Asia/Taipei', 'MM/dd HH:mm');
    const timeOnly = Utilities.formatDate(new Date(dueMs), 'Asia/Taipei', 'HH:mm');
    const dueDateStr = fmtDate(dueMs);
    const prevDateStr = fmtDate(dueMs - 24 * 60 * 60 * 1000);
    const link = t.url || 'https://cool.ntu.edu.tw';

    // 1. 前一天 23:55–23:59 提醒錨點：iOS 鎖定畫面「下一個行程」小工具只顯示「今天尚未開始 (DTSTART > 現在)」的行程，
    //    設在 23:55 可讓前一天 00:00–23:55 整天都保持「今日即將到來」而常駐鎖定畫面，且不塗滿白天時間格
    lines.push(
      'BEGIN:VEVENT',
      `UID:${esc(t.id)}-pre1d@cool-line.ntu`,
      `DTSTAMP:${nowUtc}`,
      `DTSTART;TZID=Asia/Taipei:${prevDateStr}T235500`,
      `DTEND;TZID=Asia/Taipei:${prevDateStr}T235900`,
      `SUMMARY:${esc(isExam ? `⚠️明${timeOnly}考｜${t.title}` : `⚠️明${timeOnly}截｜${t.title}`)}`,
      `DESCRIPTION:${esc(isExam ? `明天 ${dueTimeOnly} 開考：${t.title}\n前往查看：${link}` : `明天 ${dueTimeOnly} 截止：${t.title}\n前往繳交：${link}`)}`,
      `URL:${link}`,
      'END:VEVENT'
    );

    // 2. 實際事件：考試以開考時間起算 2 小時；作業以截止前 1 小時至截止時間顯示
    const startMs = isExam ? dueMs : dueMs - 60 * 60 * 1000;
    const endMs = isExam ? dueMs + 2 * 60 * 60 * 1000 : dueMs;
    const summary = isExam ? `[⚡考試] ${t.title}` : `[📝作業] ${t.title} (${dueTimeOnly}截)`;
    const desc = isExam
      ? `考試時間：${t.dueDisplay || dueTimeOnly}\n前往查看：${link}`
      : `截止時間：${t.dueDisplay || dueTimeOnly}\n前往繳交：${link}`;
    const alarm1Trigger = isExam ? '-P1D' : '-PT23H';
    const alarm1Desc = isExam ? `明天考試提醒：${t.title}（${dueTimeOnly}）` : `明天截止提醒：${t.title}（${dueTimeOnly}）`;
    const alarm2Trigger = isExam ? '-PT2H' : '-PT1H';
    const alarm2Desc = isExam ? `2 小時後考試：${t.title}（${dueTimeOnly}）` : `2 小時後截止：${t.title}（${dueTimeOnly}）`;

    lines.push(
      'BEGIN:VEVENT',
      `UID:${esc(t.id)}@cool-line.ntu`,
      `DTSTAMP:${nowUtc}`,
      `DTSTART;TZID=Asia/Taipei:${fmtLocal(startMs)}`,
      `DTEND;TZID=Asia/Taipei:${fmtLocal(endMs)}`,
      `SUMMARY:${esc(summary)}`,
      `DESCRIPTION:${esc(desc)}`,
      `URL:${link}`,
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      `TRIGGER:${alarm1Trigger}`,
      `DESCRIPTION:${esc(alarm1Desc)}`,
      'END:VALARM',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      `TRIGGER:${alarm2Trigger}`,
      `DESCRIPTION:${esc(alarm2Desc)}`,
      'END:VALARM',
      'END:VEVENT'
    );
  }
  lines.push('END:VCALENDAR');
  return lines.join('\r\n');
}

/**
 * 瀏覽器直接開啟 /exec 網址時的友善健康檢查頁（支援 ?format=ics 輸出 iPhone 行事曆訂閱）
 */
function doGet(e) {
  ensureTriggersInstalled_();
  if (e && e.parameter && String(e.parameter.format || '').toLowerCase() === 'ics') {
    const cat = e.parameter.cat || '';
    return ContentService.createTextOutput(buildTasksIcs_(cat)).setMimeType(ContentService.MimeType.ICAL);
  }
  return HtmlService.createHtmlOutput(
    '<!DOCTYPE html><html><meta charset="utf-8"><body style="font-family:sans-serif;text-align:center;padding:48px;background:#f0fdf4;color:#14532d;">' +
      '<h1>✅ COOL-LINE 雲端部署成功！</h1>' +
      '<p>您的 Google Apps Script 權限（所有人可存取）設定正確，且 5 分鐘巡檢排程已自動啟用。</p>' +
      '<p>請把這串網址貼回《COOL-LINE 一鍵安裝精靈》與 LINE Developers 的 Webhook URL！</p>' +
      '</body></html>'
  );
}

function doPost(e) {
  let lastReplyToken = '';
  try {
    ensureTriggersInstalled_();
    if (!e || !e.postData || !e.postData.contents) {
      return ContentService.createTextOutput('OK');
    }
    const payload = JSON.parse(e.postData.contents);
    if (payload && payload.ping === 'cool-line') {
      return ContentService.createTextOutput(
        JSON.stringify({ status: 'PONG', version: COOL_LINE_VERSION })
      ).setMimeType(ContentService.MimeType.JSON);
    }

    // 網頁一鍵 Debug 診斷端點（由 GAS 代查 LINE 官方 API，避開瀏覽器 CORS 限制，絕不回傳任何金鑰原文）
    if (payload && payload.diagnose === 'cool-line') {
      return ContentService.createTextOutput(
        JSON.stringify(runDiagnosticCheck_(payload))
      ).setMimeType(ContentService.MimeType.JSON);
    }

    // 接收來自 GitHub Actions / cloud_sync.py 的真實「未繳交清單」與金鑰同步
    if (payload.sync_source === 'canvas_api' && payload.sync_secret) {
      const props = PropertiesService.getScriptProperties();
      const currentUserId = getSecret_('LINE_USER_ID');

      // 驗證身分（首次尚未設定 LINE_USER_ID 時允許自動綁定初始化）
      if (!currentUserId || currentUserId === payload.sync_secret) {
        if (!currentUserId) setCheckedProperty_(props, 'CFG_LINE_USER_ID', String(payload.sync_secret).trim());
        if (payload.line_token) setCheckedProperty_(props, 'CFG_LINE_CHANNEL_ACCESS_TOKEN', String(payload.line_token).trim());
        if (payload.gemini_key) setCheckedProperty_(props, 'CFG_GEMINI_API_KEY', String(payload.gemini_key).trim());
        if (payload.mark_morning_date) setCheckedProperty_(props, PROP_LAST_MORNING_DATE, String(payload.mark_morning_date).trim());
        if (payload.mark_weekly_date) setCheckedProperty_(props, PROP_LAST_WEEKLY_DATE, String(payload.mark_weekly_date).trim());

        if (Array.isArray(payload.tasks)) {
          const prevTasks = loadTasks_();
          const doneIds = new Set(prevTasks.filter((t) => t.done).map((t) => t.id));
          const manualTasks = prevTasks.filter((t) => t.id.startsWith('man_'));

          const incoming = payload.tasks.filter(t => t && typeof t.id === 'string' && t.id.trim()).map((t) => ({
            id: t.id,
            title: t.title,
            category: t.category,
            dueMs: t.dueMs,
            dueDisplay: t.dueDisplay,
            done: Boolean(t.done || doneIds.has(t.id)),
            url: t.url || 'https://cool.ntu.edu.tw',
          }));

          saveTasks_(incoming.concat(manualTasks));
          setCheckedProperty_(props, PROP_LAST_CANVAS_SYNC, String(Date.now()));
        }

        let newGradeIds = [];
        if (Array.isArray(payload.grades)) {
          newGradeIds = mergeAndSaveGrades_(payload.grades).newIds;
        }

        // 排程延遲或每日觸發器失效時，也經由同一把鎖檢查並補發。
        let morningBusy = false;
        if (payload.check_morning === true && Array.isArray(payload.tasks)) {
          const hour = Number(Utilities.formatDate(new Date(), 'Asia/Taipei', 'H'));
          if (hour >= 8 && hour < 18) {
            try { morningBusy = sendDailyMorningBriefing() === 'busy'; }
            catch (err) { Logger.log('GAS 補發失敗，交由同步端備援。'); }
          }
        }
        const stateResp = {
          status: 'SYNC_OK',
          morning_busy: morningBusy,
          last_morning_date: props.getProperty(PROP_LAST_MORNING_DATE) || '',
          last_weekly_date: props.getProperty(PROP_LAST_WEEKLY_DATE) || '',
          new_grade_ids: newGradeIds.join(','),
        };
        return ContentService.createTextOutput(JSON.stringify(stateResp)).setMimeType(
          ContentService.MimeType.JSON
        );
      }
      return ContentService.createTextOutput('FORBIDDEN');
    }

    const events = payload.events || [];
    for (const event of events) {
      lastReplyToken = event.replyToken || '';
      if (event.type === 'postback' && event.postback && event.postback.data) {
        handlePostback_(event);
      } else if (event.type === 'message' && event.message && event.message.type === 'text') {
        handleTextMessage_(event);
      }
    }
  } catch (err) {
    Logger.log('doPost 錯誤：' + err);
    if (lastReplyToken) {
      replyRaw_(lastReplyToken, [
        {
          type: 'text',
          text: `⚠️ 系統剛剛遇到一點小狀況：${String(err).slice(0, 120)}\n請再試一次或點下方快捷鍵。`,
          quickReply: buildQuickReplyBar_(),
        },
      ]);
    }
  }
  return ContentService.createTextOutput('OK');
}

function handleTextMessage_(event) {
  const rawText = (event.message.text || '').trim();
  const lower = rawText.toLowerCase();
  const props = PropertiesService.getScriptProperties();

  const pendingIso = props.getProperty(PROP_PENDING_DATE_KEY);
  if (
    pendingIso &&
    !['清單', '作業', '考試', '日曆', '月曆', '同步', '新增', '新增待辦', '取消', '本週', '本週戰況', '未來7天', '成績', '查成績', '分數', '成績總覽'].includes(lower)
  ) {
    const pickedCat = props.getProperty(PROP_PENDING_CAT_KEY);
    props.deleteProperty(PROP_PENDING_DATE_KEY);
    props.deleteProperty(PROP_PENDING_CAT_KEY);

    if (pendingIso === 'WAIT_ONE_LINE') {
      const parsed = parseManualTaskInput_(rawText);
      const tasks = loadTasks_();
      tasks.push({
        id: `man_${Date.now()}`,
        title: shortenTitle_(parsed.title),
        category: parsed.category,
        dueMs: parsed.dueMs,
        dueDisplay: parsed.dueDisplay,
        done: false,
        url: 'https://cool.ntu.edu.tw',
      });
      saveTasks_(tasks);
      replyDashboardSafe_(
        event.replyToken,
        tasks,
        'all',
        `✅ 已新增至【${getCategoryLabel_(parsed.category)}】：${shortenTitle_(parsed.title)}（⏰ ${parsed.dueDisplay}）`
      );
      return;
    }

    const dt = new Date(pendingIso);
    const dueDisplay = Utilities.formatDate(dt, 'Asia/Taipei', 'MM/dd (EEE) HH:mm');
    const category = pickedCat === 'exam' || pickedCat === 'homework' ? pickedCat : classifyCategory_(rawText, '');
    const tasks = loadTasks_();
    tasks.push({
      id: `man_${Date.now()}`,
      title: shortenTitle_(rawText),
      category: category,
      dueMs: dt.getTime(),
      dueDisplay: dueDisplay,
      done: false,
      url: 'https://cool.ntu.edu.tw',
    });
    saveTasks_(tasks);

    replyDashboardSafe_(event.replyToken, tasks, 'all', `✅ 已加入【${getCategoryLabel_(category)}】：${shortenTitle_(rawText)}（⏰ ${dueDisplay}）`);
    return;
  }

  if (lower === '取消') {
    props.deleteProperty(PROP_PENDING_DATE_KEY);
    props.deleteProperty(PROP_PENDING_CAT_KEY);
    replyRaw_(event.replyToken, [
      { type: 'text', text: '已取消本次新增。', quickReply: buildQuickReplyBar_() },
    ]);
    return;
  }

  if (['debug', '診斷', '健檢', '檢查'].includes(lower)) {
    replyRaw_(event.replyToken, [
      { type: 'text', text: buildChatDiagnosticText_(), quickReply: buildQuickReplyBar_() },
    ]);
    return;
  }

  if (lower === 'demo' || lower === '模擬') {
    const sampleSubject = '【重要公告】本週五期中考考場異動與作業順延';
    const sampleBody =
      '各位同學好：原訂本週五 13:20 於綜 102 舉行的期中考，因冷氣維修全面改至「博雅教學館 101 室」，' +
      '請提早 15 分鐘入場，可攜帶雙面 A4 大抄與無程式計算機。另外 HW3 期限順延至下週一 23:59，逾期扣 20%。';
    const aiSummary = summarizeWithGemini_(sampleSubject, sampleBody);
    const demoFlex = buildAlertFlexMessage_(
      [
        {
          category: 'exam',
          type: '⚡ 考試',
          title: '工程數學第 12 週隨堂突襲小考',
          dueText: '10 分鐘後立即截止',
          detail: '🤖 隨堂測驗已開放作答，請立即登入 NTU COOL 完成。',
        },
        {
          category: 'notice',
          type: '📢 公告',
          title: sampleSubject,
          dueText: '',
          detail: aiSummary,
        },
      ],
      '🚨 緊急考試通知（Demo 模擬）'
    );

    const carousel = buildDashboardCarousel_(loadTasks_(), 'all');
    carousel.quickReply = buildQuickReplyBar_();
    replyRaw_(event.replyToken, [demoFlex, carousel]);
    return;
  }

  if (['成績', '查成績', '分數', '成績總覽'].includes(lower)) {
    const grades = loadGrades_();
    replyRaw_(event.replyToken, [buildGradesListFlex_(grades)]);
    return;
  }

  if (['爬蟲', '立即爬', '立即更新', '爬cool', '爬 cool'].some((kw) => lower.includes(kw))) {
    const res = triggerGithubCoolCrawler_();
    replyRaw_(event.replyToken, [
      { type: 'text', text: res.message, quickReply: buildQuickReplyBar_() },
    ]);
    return;
  }

  if (lower === '同步' || lower === 'sync') {
    if (hasRecentCanvasSync_()) {
      checkCoolUpdates();
      const tasks = loadTasks_();
      replyDashboardSafe_(
        event.replyToken,
        tasks,
        'all',
        '✅ 目前已啟用「NTU COOL 自動登入精準模式」（每天 07:55 與 23:00 自動過濾已繳交作業），並已剛掃描完最新信件：'
      );
      return;
    }

    const count = importPastCoolTasks(true);
    const tasks = loadTasks_();
    const ok = replyDashboardSafe_(
      event.replyToken,
      tasks,
      'all',
      `🔄 極速同步完成（新增 ${count} 筆）！左右滑動卡片可切換【全部／作業／考試／日曆】：`
    );
    if (!ok) {
      const fallback = buildDashboardCarousel_(tasks, 'all');
      fallback.quickReply = buildQuickReplyBar_();
      pushLineMessages_([
        { type: 'text', text: `🔄 同步完成（新增 ${count} 筆）：` },
        fallback,
      ]);
    }
    return;
  }

  if (lower === '日曆' || lower === '月曆' || lower === 'calendar') {
    const tasks = loadTasks_();
    const calFlex = {
      type: 'flex',
      altText: 'COOL-LINE 本月月曆',
      contents: buildCalendarBubble_(tasks, new Date()),
      quickReply: buildQuickReplyBar_(),
    };
    const ok = replyRaw_(event.replyToken, [calFlex]);
    if (!ok) {
      replyRaw_(event.replyToken, [
        { type: 'text', text: buildPlainTextSummary_(tasks), quickReply: buildQuickReplyBar_() },
      ]);
    }
    return;
  }

  if (rawText.startsWith('新增') || rawText.startsWith('+')) {
    const body = rawText.replace(/^(新增待辦|新增|\+)\s*/, '').trim();
    if (!body) {
      setCheckedProperty_(props, PROP_PENDING_DATE_KEY, 'WAIT_ONE_LINE');
      props.deleteProperty(PROP_PENDING_CAT_KEY);
      replyRaw_(event.replyToken, [
        {
          type: 'text',
          text:
            '➕ 請直接輸入「日期 時間 項目 (作業/考試)」：\n\n' +
            '📌 範例（時間未寫預設 23:59）：\n' +
            '• 12/15 23:59 微積分作業 3\n' +
            '• 12/18 14:00 物理 考試\n' +
            '• 12/20 英文報告 作業\n\n' +
            '（輸入「取消」可放棄）',
          quickReply: buildQuickReplyBar_(),
        },
      ]);
      return;
    }

    const parsed = parseManualTaskInput_(body);
    const tasks = loadTasks_();
    tasks.push({
      id: `man_${Date.now()}`,
      title: shortenTitle_(parsed.title),
      category: parsed.category,
      dueMs: parsed.dueMs,
      dueDisplay: parsed.dueDisplay,
      done: false,
      url: 'https://cool.ntu.edu.tw',
    });
    saveTasks_(tasks);

    replyDashboardSafe_(
      event.replyToken,
      tasks,
      'all',
      `✅ 已新增至【${getCategoryLabel_(parsed.category)}】：${shortenTitle_(parsed.title)}（⏰ ${parsed.dueDisplay}）`
    );
    return;
  }

  if (['本週', '本周', '本週戰況', '未來7天', '未來七天'].some((kw) => lower === kw || lower.includes(kw))) {
    const tasks = loadTasks_();
    const now = new Date();
    const startMs = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0).getTime();
    const endMs = startMs + 8 * 86400 * 1000 - 1;
    const weekTasks = sortTasks_(tasks).filter(
      (t) => !t.done && t.dueMs && t.dueMs >= startMs && t.dueMs <= endMs
    );
    if (weekTasks.length === 0) {
      replyRaw_(event.replyToken, [
        {
          type: 'text',
          text: '📊【未來 7 天戰況總覽】\n太棒了！未來一週內沒有任何尚未繳交的作業或考試！',
          quickReply: buildQuickReplyBar_(),
        },
      ]);
      return;
    }
    const weekBubble = buildChecklistBubble_(weekTasks, 'all', '📊 未來 7 天戰況');
    replyRaw_(event.replyToken, [
      {
        type: 'flex',
        altText: `未來 7 天戰況（共 ${weekTasks.length} 項未繳交）`,
        contents: weekBubble,
        quickReply: buildQuickReplyBar_(),
      },
    ]);
    return;
  }

  if (['清單', '作業', '考試', '行事曆', 'check', 'todo', '全部'].some((kw) => lower.includes(kw))) {
    const tasks = loadTasks_();
    let firstTab = 'all';
    if (lower === '作業') firstTab = 'homework';
    else if (lower === '考試') firstTab = 'exam';

    replyDashboardSafe_(event.replyToken, tasks, firstTab, '');
    return;
  }

  // 輸入任意科目關鍵字（如「微積分」、「Python」、「英文」）直接篩選該科待辦！
  if (rawText.length >= 2 && rawText.length <= 15) {
    const allTasks = loadTasks_();
    const matched = allTasks.filter((t) => (t.title || '').toLowerCase().includes(lower));
    if (matched.length > 0) {
      const subjectBubble = buildChecklistBubble_(matched, 'all', `🎓 「${rawText}」單科待辦`);
      replyRaw_(event.replyToken, [
        {
          type: 'flex',
          altText: `「${rawText}」待辦清單（共 ${matched.length} 項）`,
          contents: subjectBubble,
          quickReply: buildQuickReplyBar_(),
        },
      ]);
      return;
    }
  }

  replyRaw_(event.replyToken, [
    {
      type: 'text',
      text:
        '👋 我是 COOL-LINE 課程助理！直接點下方快捷鍵或輸入：\n' +
        '📋 「清單」→ 左右滑動看【全部／作業／考試／日曆】（點標題直達 COOL）\n' +
        '🔍 直接輸入課名（如「微積分」、「英文」）→ 查單科未繳交\n' +
        '🚀 「立即爬」→ 馬上叫雲端爬蟲登入 COOL 更新\n' +
        '🎭 「demo」→ Demo Day 現場模擬緊急小考與 AI 濃縮',
      quickReply: buildQuickReplyBar_(),
    },
  ]);
}

function handlePostback_(event) {
  const params = parseQuery_(event.postback.data);
  const action = params.action || '';
  const taskId = params.id || '';

  if (action === 'pick_date' && event.postback.params && event.postback.params.datetime) {
    const dt = new Date(event.postback.params.datetime + ':00+08:00');
    const props = PropertiesService.getScriptProperties();
    setCheckedProperty_(props, PROP_PENDING_DATE_KEY, dt.toISOString());
    props.deleteProperty(PROP_PENDING_CAT_KEY);
    const display = Utilities.formatDate(dt, 'Asia/Taipei', 'MM/dd (EEE) HH:mm');
    replyRaw_(event.replyToken, [buildPickCategoryFlex_(display)]);
    return;
  }

  if (action === 'pick_cat' && params.cat) {
    const props = PropertiesService.getScriptProperties();
    setCheckedProperty_(props, PROP_PENDING_CAT_KEY, params.cat);
    const label = params.cat === 'exam' ? '⚡ 考試／小考' : '📝 作業／報告';
    replyRaw_(event.replyToken, [
      {
        type: 'text',
        text: `✅ 已選擇【${label}】\n請直接輸入事項名稱（例如：微積分第 3 次作業），輸入「取消」可放棄。`,
        quickReply: buildQuickReplyBar_(),
      },
    ]);
    return;
  }

  if (action === 'cancel_add') {
    const props = PropertiesService.getScriptProperties();
    props.deleteProperty(PROP_PENDING_DATE_KEY);
    props.deleteProperty(PROP_PENDING_CAT_KEY);
    replyRaw_(event.replyToken, [
      { type: 'text', text: '已取消本次新增。', quickReply: buildQuickReplyBar_() },
    ]);
    return;
  }

  if (action === 'show_cal') {
    const y = Number(params.y), m = Number(params.m);
    const baseDate = y && !isNaN(m) ? new Date(y, m, 1) : new Date();
    const calFlex = {
      type: 'flex',
      altText: 'COOL-LINE 月曆',
      contents: buildCalendarBubble_(loadTasks_(), baseDate),
      quickReply: buildQuickReplyBar_(),
    };
    replyRaw_(event.replyToken, [calFlex]);
    return;
  }

  if (action === 'grade_list') {
    replyRaw_(event.replyToken, [buildGradesListFlex_(loadGrades_())]);
    return;
  }

  if (action === 'grade_reveal_all') {
    replyRaw_(event.replyToken, [buildGradesRevealAllFlex_(loadGrades_())]);
    return;
  }

  if (action === 'sync_grades') {
    const res = triggerGithubCoolCrawler_('grades');
    replyRaw_(event.replyToken, [
      { type: 'text', text: res.ok ? '🔄 正在為您同步最新成績與全班統計，約 45 秒後推播！' : res.message, quickReply: buildQuickReplyBar_() },
    ]);
    return;
  }

  if (action === 'grade_stats' || action === 'grade_reveal') {
    const gid = params.gid || '';
    const grades = loadGrades_();
    const g = grades.find((item) => item.id === gid);
    if (!g) {
      replyRaw_(event.replyToken, [
        { type: 'text', text: '⚠️ 找不到該筆成績紀錄，請點「🔄 立即同步最新成績」重新抓取。', quickReply: buildQuickReplyBar_() },
      ]);
      return;
    }
    const hasStats = g.stats && Object.keys(g.stats).length > 0;
    const msg = action === 'grade_stats' && hasStats ? buildGradeBlindFlex_(g) : buildGradeRevealFlex_(g);
    replyRaw_(event.replyToken, [msg]);
    return;
  }

  let tasks = loadTasks_();
  if (action === 'toggle' && taskId) {
    for (const t of tasks) {
      if (t.id === taskId) {
        t.done = !t.done;
        break;
      }
    }
    saveTasks_(tasks);
  } else if (action === 'clear_done') {
    tasks = tasks.filter((t) => !t.done);
    saveTasks_(tasks);
  }

  replyDashboardSafe_(event.replyToken, tasks, 'all', '');
}

function replyDashboardSafe_(replyToken, tasks, firstTab, prefixText) {
  const carousel = buildDashboardCarousel_(tasks, firstTab);
  carousel.quickReply = buildQuickReplyBar_();
  const msgs = prefixText ? [{ type: 'text', text: prefixText }, carousel] : [carousel];

  if (replyRaw_(replyToken, msgs)) return true;

  const fallbackText = (prefixText ? prefixText + '\n\n' : '') + buildPlainTextSummary_(tasks);
  return replyRaw_(replyToken, [
    { type: 'text', text: fallbackText, quickReply: buildQuickReplyBar_() },
  ]);
}

function buildPlainTextSummary_(tasks) {
  const pending = sortTasks_(tasks).filter((t) => !t.done);
  if (pending.length === 0) return '🎉 目前沒有未完成的待辦任務！';
  const lines = pending.slice(0, 12).map((t, i) => {
    return `${i + 1}. [${getCategoryBadge_(t.category)}] ${t.title}（⏰ ${t.dueDisplay || '詳見信件'}）`;
  });
  return `📋 未完成待辦（共 ${pending.length} 項）：\n` + lines.join('\n');
}

function buildQuickReplyBar_() {
  return {
    items: [
      { type: 'action', action: { type: 'message', label: '📋 滑動總覽', text: '清單' } },
      { type: 'action', action: { type: 'message', label: '🏆 查成績', text: '查成績' } },
      { type: 'action', action: { type: 'message', label: '🚀 立即爬 COOL', text: '立即爬' } },
      { type: 'action', action: { type: 'message', label: '📅 本月日曆', text: '日曆' } },
      { type: 'action', action: { type: 'message', label: '📝 只看作業', text: '作業' } },
      { type: 'action', action: { type: 'message', label: '⚡ 只看考試', text: '考試' } },
    ],
  };
}

function triggerGithubCoolCrawler_(syncMode = 'all') {
  const repo = getSecret_('GITHUB_REPO');
  const ghToken = getSecret_('GITHUB_TOKEN');
  if (!repo || !ghToken) {
    return {
      ok: false,
      message: '⚠️ 尚未設定 GITHUB_REPO 或 GITHUB_TOKEN，無法從 LINE 遠端觸發雲端爬蟲。',
    };
  }
  const url = `https://api.github.com/repos/${repo}/actions/workflows/daily_cool.yml/dispatches`;
  try {
    const res = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      headers: {
        Authorization: `Bearer ${ghToken}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      payload: JSON.stringify({ ref: 'main', inputs: { sync_mode: syncMode } }),
      muteHttpExceptions: true,
    });
    const code = res.getResponseCode();
    if (code === 204) {
      return {
        ok: true,
        message: '🚀 已啟動雲端爬蟲登入 NTU COOL！\n約 45～60 秒後會自動更新您的未繳交清單並通知您，屆時點「📋 滑動總覽」即可看到最新狀態！',
      };
    }
    return {
      ok: false,
      message: `⚠️ 觸發 GitHub 爬蟲失敗（HTTP ${code}），請檢查 GITHUB_TOKEN 權限（需開啟 Actions: Read and write）。`,
    };
  } catch (err) {
    return { ok: false, message: `⚠️ 觸發失敗：${String(err).slice(0, 100)}` };
  }
}

function buildDashboardCarousel_(tasks, firstTab) {
  const order = ['all', 'homework', 'exam', 'calendar', 'grades'];
  if (firstTab && order.includes(firstTab) && firstTab !== 'all') {
    const rest = order.filter((x) => x !== firstTab);
    order.splice(0, order.length, firstTab, ...rest);
  }

  const bubbles = order.map((tab) => {
    if (tab === 'calendar') return buildCalendarBubble_(tasks, new Date());
    if (tab === 'grades') return buildGradesListFlex_(loadGrades_()).contents;
    return buildChecklistBubble_(tasks, tab);
  });

  return {
    type: 'flex',
    altText: 'COOL-LINE 儀表板（左右滑動切換：全部／作業／考試／日曆／成績）',
    contents: { type: 'carousel', contents: bubbles },
  };
}

function buildChecklistBubble_(tasks, filter, customTitle) {
  const sorted = sortTasks_(tasks);
  const filtered =
    filter && filter !== 'all' ? sorted.filter((t) => t.category === filter) : sorted;

  const pendingList = filtered.filter((t) => !t.done);
  const doneList = filtered.filter((t) => t.done);
  const now = new Date();
  const sevenDaysEndMs = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 8).getTime() - 1;
  const urgent7DaysCount = pendingList.filter((t) => t.dueMs && t.dueMs <= sevenDaysEndMs).length;
  // 優先顯示近期項目，超過容量時提示省略。
  const maxShow = Math.max(8, urgent7DaysCount);
  const displayItems = pendingList.concat(doneList).slice(0, maxShow);

  const headerMap = {
    all: { title: customTitle || '📋 全部待辦（點標題開 COOL 👉）', bg: customTitle ? '#4338CA' : '#1E3A8A' },
    homework: { title: '📝 作業／報告清單', bg: '#2563EB' },
    exam: { title: '⚡ 考試／小考清單', bg: '#D97706' },
  };
  const h = headerMap[filter] || headerMap.all;

  const bodyContents = [];
  if (displayItems.length === 0) {
    bodyContents.push({
      type: 'text',
      text: '🎉 此分類目前沒有待辦任務！\n點下方「📅 選日期新增」或往右滑看月曆。',
      wrap: true,
      size: 'sm',
      color: '#4A5568',
      margin: 'md',
    });
  } else {
    displayItems.forEach((item, idx) => {
      if (idx > 0) bodyContents.push({ type: 'separator', margin: 'sm' });

      const statusIcon = item.done ? '✅' : '⬜';
      const titleColor = item.done ? '#9CA3AF' : '#1A202C';
      const btnLabel = item.done ? '復原' : '完成';
      const btnStyle = item.done ? 'secondary' : 'primary';
      const btnColor = item.done ? '#E5E7EB' : '#10B981';
      const cd = formatCountdownMeta_(item.dueMs);
      const dueLine = cd.label
        ? `${getCategoryBadge_(item.category)} ｜ ${cd.label} (${item.dueDisplay || ''})`
        : `${getCategoryBadge_(item.category)} ｜ ⏰ ${item.dueDisplay || '詳見信件'}`;

      bodyContents.push({
        type: 'box',
        layout: 'horizontal',
        margin: 'sm',
        spacing: 'sm',
        alignItems: 'center',
        contents: [
          {
            type: 'box',
            layout: 'vertical',
            flex: 4,
            action: {
              type: 'uri',
              label: '開啟 COOL',
              uri: buildExternalUrl_(item.url),
            },
            contents: [
              {
                type: 'text',
                text: `${statusIcon} ${item.title || '未命名事項'}`,
                size: 'sm',
                weight: item.done ? 'regular' : 'bold',
                color: titleColor,
                wrap: true,
                maxLines: 2,
                decoration: item.done ? 'line-through' : 'none',
              },
              {
                type: 'text',
                text: dueLine,
                size: 'xxs',
                weight: !item.done && cd.urgent ? 'bold' : 'regular',
                color: item.done ? '#9CA3AF' : cd.color,
                wrap: true,
                margin: 'xs',
              },
            ],
          },
          {
            type: 'button',
            flex: 0,
            height: 'sm',
            style: btnStyle,
            color: btnColor,
            action: {
              type: 'postback',
              label: btnLabel,
              data: `action=toggle&id=${encodeURIComponent(item.id)}`,
            },
          },
        ],
      });
    });
  }

  if (displayItems.length < filtered.length) {
    bodyContents.push({ type: 'text', text: '另有 ' + (filtered.length - displayItems.length) + ' 項未列出', size: 'xs' });
  }
  const footerContents = [
    {
      type: 'button',
      style: 'primary',
      color: '#2563EB',
      height: 'sm',
      action: {
        type: 'message',
        label: '➕ 一句話新增待辦',
        text: '新增待辦',
      },
    },
  ];
  if (doneList.length > 0) {
    footerContents.push({
      type: 'button',
      style: 'secondary',
      height: 'sm',
      margin: 'sm',
      action: {
        type: 'postback',
        label: `🗑️ 清除已完成 (${doneList.length})`,
        data: 'action=clear_done',
      },
    });
  }

  return {
    type: 'bubble',
    size: 'mega',
    header: {
      type: 'box',
      layout: 'vertical',
      backgroundColor: h.bg,
      paddingAll: '12px',
      contents: [
        { type: 'text', text: h.title, weight: 'bold', size: 'sm', color: '#FFFFFF', wrap: true },
        {
          type: 'text',
          text: `未完成 ${pendingList.length} 項 ｜ 已完成 ${doneList.length} 項`,
          size: 'xs',
          color: '#E0E7FF',
          margin: 'xs',
        },
      ],
    },
    body: { type: 'box', layout: 'vertical', paddingAll: '12px', contents: bodyContents },
    footer: { type: 'box', layout: 'vertical', paddingAll: '10px', contents: footerContents },
  };
}

function buildCalendarBubble_(tasks, targetDate) {
  const year = targetDate.getFullYear();
  const month = targetDate.getMonth();
  const startWeekday = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();

  const dayMarkers = {};
  const monthTasks = [];
  for (const t of sortTasks_(tasks)) {
    if (t.done || !t.dueMs) continue;
    const d = new Date(t.dueMs);
    if (d.getFullYear() === year && d.getMonth() === month) {
      const dayNum = d.getDate();
      if (!dayMarkers[dayNum] || t.category === 'exam') dayMarkers[dayNum] = t.category;
      monthTasks.push(t);
    }
  }

  const rows = [
    {
      type: 'box',
      layout: 'horizontal',
      contents: ['日', '一', '二', '三', '四', '五', '六'].map((w, idx) => ({
        type: 'text',
        text: w,
        align: 'center',
        size: 'xs',
        weight: 'bold',
        color: idx === 0 || idx === 6 ? '#EF4444' : '#6B7280',
        flex: 1,
      })),
    },
    { type: 'separator', margin: 'xs' },
  ];

  let cells = [];
  for (let i = 0; i < startWeekday; i++) {
    cells.push({ type: 'text', text: '·', flex: 1, size: 'xs', align: 'center', color: '#FFFFFF' });
  }
  for (let day = 1; day <= daysInMonth; day++) {
    const marker = dayMarkers[day];
    let bg = '#FFFFFF', fg = '#1F2937';
    if (marker === 'exam') { bg = '#FEE2E2'; fg = '#DC2626'; }
    else if (marker === 'homework') { bg = '#DBEAFE'; fg = '#1D4ED8'; }

    cells.push({
      type: 'box',
      layout: 'vertical',
      flex: 1,
      backgroundColor: bg,
      cornerRadius: '4px',
      paddingAll: '2px',
      contents: [
        {
          type: 'text',
          text: String(day),
          align: 'center',
          size: 'xs',
          weight: marker ? 'bold' : 'regular',
          color: fg,
        },
      ],
    });
    if (cells.length === 7) {
      rows.push({ type: 'box', layout: 'horizontal', margin: 'xs', contents: cells });
      cells = [];
    }
  }
  if (cells.length > 0) {
    while (cells.length < 7) {
      cells.push({ type: 'text', text: '·', flex: 1, size: 'xs', align: 'center', color: '#FFFFFF' });
    }
    rows.push({ type: 'box', layout: 'horizontal', margin: 'xs', contents: cells });
  }

  rows.push({ type: 'separator', margin: 'sm' });
  rows.push({
    type: 'text',
    text: '🔴 紅底＝考試　🔵 藍底＝作業',
    size: 'xxs',
    color: '#6B7280',
    align: 'center',
    margin: 'xs',
  });

  if (monthTasks.length > 0) {
    monthTasks.slice(0, 8).forEach((t) => {
      rows.push({
        type: 'text',
        text: `• ${t.dueDisplay}｜${t.title}`,
        size: 'xs',
        color: t.category === 'exam' ? '#DC2626' : '#1F2937',
        wrap: true,
        margin: 'xs',
      });
    });
  } else {
    rows.push({
      type: 'text',
      text: '本月目前沒有尚未繳交的死線任務！',
      size: 'xs',
      color: '#6B7280',
      wrap: true,
      margin: 'xs',
    });
  }

  const prevM = month === 0 ? 11 : month - 1, prevY = month === 0 ? year - 1 : year;
  const nextM = month === 11 ? 0 : month + 1, nextY = month === 11 ? year + 1 : year;

  return {
    type: 'bubble',
    size: 'mega',
    header: {
      type: 'box',
      layout: 'horizontal',
      backgroundColor: '#0F766E',
      paddingAll: '12px',
      alignItems: 'center',
      contents: [
        {
          type: 'button',
          flex: 0,
          height: 'sm',
          style: 'secondary',
          action: { type: 'postback', label: '◀', data: `action=show_cal&y=${prevY}&m=${prevM}` },
        },
        {
          type: 'text',
          text: `📅 ${year} 年 ${month + 1} 月`,
          weight: 'bold',
          size: 'md',
          color: '#FFFFFF',
          align: 'center',
          flex: 1,
        },
        {
          type: 'button',
          flex: 0,
          height: 'sm',
          style: 'secondary',
          action: { type: 'postback', label: '▶', data: `action=show_cal&y=${nextY}&m=${nextM}` },
        },
      ],
    },
    body: { type: 'box', layout: 'vertical', paddingAll: '12px', contents: rows },
    footer: {
      type: 'box',
      layout: 'vertical',
      paddingAll: '10px',
      contents: [
        {
          type: 'button',
          style: 'primary',
          color: '#10B981',
          height: 'sm',
          action: {
            type: 'datetimepicker',
            label: '📅 選日期新增待辦',
            data: 'action=pick_date',
            mode: 'datetime',
          },
        },
      ],
    },
  };
}

function buildExternalUrl_(rawUrl) {
  const base = rawUrl && String(rawUrl).startsWith('http') ? String(rawUrl) : 'https://cool.ntu.edu.tw';
  if (base.includes('openExternalBrowser=1')) return base;
  return base + (base.includes('?') ? '&' : '?') + 'openExternalBrowser=1';
}

function shortenTitle_(raw) {
  let s = (raw || '未命名事項').replace(/\s+/g, ' ').trim();
  s = s.replace(/^(作業截止日期已更改|作業已建立|作業已更改|近期\s*NTU COOL\s*通知)\s*[：:\-]\s*/i, '');
  if (s.length > 36) s = s.slice(0, 35) + '…';
  return s || '未命名事項';
}

function formatCountdownMeta_(dueMs) {
  if (!dueMs) return { label: '', color: '#64748B', urgent: false };
  const diffHours = (dueMs - Date.now()) / (3600 * 1000);
  if (diffHours < 0) return { label: '⌛ 已過期', color: '#9CA3AF', urgent: false };
  if (diffHours <= 24) {
    const h = Math.max(1, Math.ceil(diffHours));
    return { label: `🔥 剩 ${h} 小時`, color: '#DC2626', urgent: true };
  }
  const days = Math.ceil(diffHours / 24);
  if (days <= 3) return { label: `⚠️ 剩 ${days} 天`, color: '#D97706', urgent: true };
  return { label: `剩 ${days} 天`, color: '#475569', urgent: false };
}

function classifyCategory_(subject, body) {
  const subj = (subject || '').toLowerCase();
  const head = (body || '').slice(0, 260).toLowerCase();
  // 成績出爐／批改回饋專屬分類（單獨推播通知，絕不觸發紅色考試警報或塞進待辦清單）
  if (
    /(已發佈的提交項目|最終分數|分數已更改|成績|成績已發布|分數已發布|graded|grade\s*posted|submission\s*posted|grades?\s*(have\s+been\s+)?published|regrade\s+request)/.test(subj) ||
    /(released\s+grade\s+changes|new\s+comments\s+for|your\s+submission\s+has\s+been\s+graded|grades?\s+(for|have\s+been)\s+published|your\s+regrade\s+request|view\s+your\s+grade|已批改|成績已公佈)/.test(head)
  ) {
    return 'grade';
  }
  // 講義／檔案上傳通知（略過推播，避免洗版）
  if (
    /(新增檔案|新上傳檔案|已上傳檔案|檔案已上傳|new\s+file|file\s+uploaded|created\s+file|files\s+added)/.test(subj) ||
    (/(講義|投影片|handout|lecture\s*note)/.test(subj) &&
      !/(作業|報告|繳交|截止|考試|測驗|小考|期中|期末|quiz|exam|assignment|homework|due)/.test(subj))
  ) {
    return 'file';
  }
  if (/(閱卷|近期\s*ntu\s*cool\s*通知)/.test(subj)) {
    return 'notice';
  }
  // 排除用測驗/表單建立的參訪報名與問卷，避免誤觸紅色考試警報
  if (/(參訪|報名|問卷|調查|心得|回饋|意見|簽到|點名|分組|survey|feedback|questionnaire|attendance|signup|sign-up)/.test(subj)) {
    return 'homework';
  }
  if (/(quiz|exam|midterm|final|小考|期中考|期末考|隨堂考|測驗|考試)/.test(subj)) {
    return 'exam';
  }
  const s = (subj + ' ' + (body || '').slice(0, 120)).toLowerCase();
  if (/(assignment|homework|hw\d*|lab|report|作業|報告|繳交|表單|填寫|分組)/.test(s)) {
    return 'homework';
  }
  return 'notice';
}

function isCancelledNotice_(subject, body) {
  const head = (subject + ' ' + body.slice(0, 120)).replace(/(?:不會|不|未|並未|沒有)(?:取消|停考|停課)|not cancel(?:l)?ed/gi, '');
  return /(?:考試|測驗|課程|上課|作業|小考|實習|活動|術科)\s*(?:已|確定)?取消|取消.{0,12}(?:考試|測驗|課程|作業|小考|活動)|停考|停課|cancelled|canceled/i.test(head);
}

function extractDueDateFromText_(text) {
  if (!text) return null;
  const curYear = new Date().getFullYear();
  const m1 = text.match(/(?:(\d{4})[\/\-年])?(\d{1,2})[\/月](\d{1,2})日?(?:\s*(?:晚上|下午)?\s*(\d{1,2}):(\d{2}))?/);
  if (m1) {
    const year = m1[1] ? Number(m1[1]) : curYear;
    const month = Number(m1[2]), day = Number(m1[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const dt = new Date(year, month - 1, day, m1[4] ? Number(m1[4]) : 23, m1[5] ? Number(m1[5]) : 59, 0);
      return {
        dueMs: dt.getTime(),
        dueDisplay: Utilities.formatDate(dt, 'Asia/Taipei', 'MM/dd (EEE) HH:mm'),
      };
    }
  }
  return null;
}

function getCategoryBadge_(category) {
  if (category === 'exam') return '⚡ 考試';
  if (category === 'homework') return '📝 作業';
  if (category === 'grade') return '🏆 成績出爐';
  return '📢 公告';
}

function getCategoryLabel_(category) {
  if (category === 'exam') return '⚡ 考試／小考';
  if (category === 'homework') return '📝 作業／報告';
  return '📢 公告／其他';
}

function parseManualTaskInput_(text) {
  const now = new Date();
  let dueMs = null, dueDisplay = '未指定時間', title = (text || '').trim();
  // 支援 12/15、12-15、12月15日，時間支援半形/全形冒號、上午/下午/晚上，且時間與項目間不強制需要空白
  const m = title.match(
    /^(?:(\d{4})[\/\-年])?(\d{1,2})[\/\-月](\d{1,2})日?(?:\s*(上午|早上|中午|下午|晚上|凌晨)?\s*(\d{1,2})[:：](\d{2}))?\s*(.+)$/
  );
  if (m) {
    let year = m[1] ? Number(m[1]) : now.getFullYear();
    const month = Number(m[2]) - 1;
    const day = Number(m[3]);
    const period = m[4] || '';
    let hour = m[5] !== undefined ? Number(m[5]) : 23;
    const minute = m[6] !== undefined ? Number(m[6]) : 59;
    if (m[5] !== undefined) {
      if ((period === '下午' || period === '晚上') && hour >= 1 && hour < 12) {
        hour += 12;
      } else if (period === '中午' && hour >= 1 && hour < 11) {
        hour += 12;
      } else if (period === '凌晨' && hour === 12) {
        hour = 0;
      }
    }
    let dt = new Date(year, month, day, hour, minute, 0);
    // 若未指定年份且該日期已過去超過半年，自動視為明年（如 12 月輸入 1/5）
    if (!m[1] && now.getTime() - dt.getTime() > 180 * 86400 * 1000) {
      dt = new Date(year + 1, month, day, hour, minute, 0);
    }
    dueMs = dt.getTime();
    dueDisplay = Utilities.formatDate(dt, 'Asia/Taipei', 'MM/dd (EEE) HH:mm');
    title = m[7].trim();
  }

  let cat = null;
  const tailMatch = title.match(/[\s\(（]*(作業|考試)[\)）\s]*$/);
  if (tailMatch) {
    cat = tailMatch[1] === '考試' ? 'exam' : 'homework';
    const stripped = title.slice(0, tailMatch.index).trim();
    if (stripped) title = stripped;
  } else {
    cat = classifyCategory_(title, '');
    if (cat === 'notice') cat = 'homework';
  }
  return { title: title, category: cat, dueMs: dueMs, dueDisplay: dueDisplay };
}

function syncIcsIntoTasks_(tasks) {
  const icsUrl = getSecret_('COOL_ICS_URL');
  if (!icsUrl || !icsUrl.startsWith('http')) return 0;
  let added = 0;
  const icsEvents = fetchUpcomingFromIcs_(icsUrl);
  for (const ev of icsEvents) {
    const uid = `ics_${ev.uid}`;
    if (!tasks.some((t) => t.id === uid)) added++;
    upsertTask_(tasks, {
      id: uid,
      title: shortenTitle_(ev.summary),
      category: classifyCategory_(ev.summary, ''),
      dueMs: ev.dueMs,
      dueDisplay: ev.dueDisplay,
      done: false,
      url: 'https://cool.ntu.edu.tw',
    });
  }
  return added;
}

function extractCleanBody_(msg) {
  let text = msg.getPlainBody() || '';
  if (!text.trim()) {
    text = (msg.getBody() || '')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&');
  }
  return text.replace(/\s+/g, ' ').trim();
}

function summarizeWithGemini_(subject, body) {
  const content = (body || '').replace(/(?:您可以透過直接回復|您可以透過直接回覆|You can reply to this message|View announcement)[\s\S]*$/i, '')
    .replace(/^主題\s*[：:]\s*/, '').replace(/\s+/g, ' ').trim();
  function fallback(reason) {
    Logger.log('Gemini 摘要未完成：' + reason);
    const sentences = content.split(/[。！？\n]/).map(x => x.trim()).filter(Boolean);
    const key = sentences.find(x => /取消|停課|改至|延期|截止|繳交|請於|無須|不需/.test(x));
    return '📌 原文重點（' + reason + '） ' + lineText_(key || sentences[0] || subject, 66);
  }
  const geminiKey = getSecret_('GEMINI_API_KEY');
  if (!geminiKey || geminiKey.startsWith('請')) return fallback('未設定 Gemini');
  let reason = '無摘要';

  const prompt =
    '你是台大 NTU COOL 課程助理。請用「嚴格不超過 50 個繁體中文字（含標點）」講完這封通知的最重要重點。\n' +
    '規則：\n' +
    '1. 嚴禁寒暄、廢話、推測或編造，只講原文明確資訊。\n' +
    '2. 直接一句話講完核心（如時間/地點異動、需繳交/準備事項或成績更新）。\n\n' +
    `主旨：${subject}\n內文：${content.slice(0, 1800)}`;

  const models = ['gemini-3.5-flash-lite', 'gemini-flash-lite-latest'];
  for (const model of models) {
    const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent';
    try {
      const res = UrlFetchApp.fetch(url, {
        method: 'post',
        headers: { 'x-goog-api-key': geminiKey },
        contentType: 'application/json',
        payload: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.2, maxOutputTokens: 512 },
        }),
        muteHttpExceptions: true,
      });
      const code = res.getResponseCode();
      if (code !== 200) {
        reason = 'Gemini HTTP ' + code;
        Logger.log(model + ' ' + reason);
        if (code === 401 || code === 403) break;
        continue;
      }
      const data = JSON.parse(res.getContentText());
      const candidate = (data.candidates || [])[0];
      const parts = candidate && candidate.content && candidate.content.parts;
      const text = (Array.isArray(parts) ? parts : []).filter(p => p && !p.thought && p.text)
        .map(p => p.text).join('').replace(/\s+/g, ' ').trim();
      if (text && candidate.finishReason !== 'MAX_TOKENS') return '🤖 ' + lineText_(text, 50);
      reason = '無完整摘要';
    } catch (err) {
      reason = 'Gemini 連線或解析失敗';
    }
  }
  return fallback(reason);
}

// 從 Apps Script 編輯器執行，僅以虛構資料驗證，不寄信、不發 LINE。
function testGeminiSummary() {
  const result = summarizeWithGemini_('課程異動', '同學好，明日課程取消，無須到校。');
  Logger.log(result);
}

function fetchUpcomingFromIcs_(icsUrl) {
  try {
    const res = UrlFetchApp.fetch(icsUrl, { muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) return [];
    const raw = res.getContentText().replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '');
    const blocks = raw.split('BEGIN:VEVENT').slice(1);
    const now = new Date();
    const upcoming = [];
    for (const block of blocks) {
      const endIdx = block.indexOf('END:VEVENT');
      const content = endIdx !== -1 ? block.slice(0, endIdx) : block;
      const uidMatch = content.match(/^UID:(.*)$/m);
      const summaryMatch = content.match(/^SUMMARY(?:;[^:]*)?:(.*)$/m);
      const dtMatch = content.match(/^DTSTART(?:;[^:]*)?:(.*)$/m);
      if (!uidMatch || !summaryMatch || !dtMatch) continue;
      const dueDate = parseIcsDate_(dtMatch[1].trim());
      if (!dueDate || dueDate < now) continue;
      upcoming.push({
        uid: uidMatch[1].trim(),
        summary: summaryMatch[1].trim().replace(/\\,/g, ',').replace(/\\n/g, ' '),
        dueMs: dueDate.getTime(),
        dueDisplay: Utilities.formatDate(dueDate, 'Asia/Taipei', 'MM/dd (EEE) HH:mm'),
      });
    }
    upcoming.sort((a, b) => a.dueMs - b.dueMs);
    return upcoming;
  } catch (err) {
    return [];
  }
}

function parseIcsDate_(val) {
  const m = val.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/);
  if (!m) return null;
  return m[7] === 'Z'
    ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] || 23), Number(m[5] || 59), Number(m[6] || 0)))
    : new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] || 23), Number(m[5] || 59), Number(m[6] || 0));
}

function buildAlertFlexMessage_(alerts, customTitle, customSubtitle) {
  alerts = Array.isArray(alerts) ? alerts.filter(Boolean) : [];
  if (!alerts.length) alerts.push({ title: '目前沒有新通知' });
  const hasExam = alerts.some((item) => item.category === 'exam');
  const allGrades = alerts.every((item) => item.category === 'grade');
  const allCalm = alerts.every((item) => item.category === 'calm');

  let theme = {
    headerBg: '#1E40AF',
    subColor: '#DBEAFE',
    cardBg: '#F8FAFC',
    title: customTitle ? lineText_(customTitle, 120) : '📢 NTU COOL 課程新動態',
    subtitle: `偵測到 ${alerts.length} 筆最新通知`,
    altPrefix: '📢 NTU COOL 新動態',
  };
  if (hasExam) {
    theme = {
      headerBg: '#DC2626',
      subColor: '#FEE2E2',
      cardBg: '#FEF2F2',
      title: customTitle ? lineText_(customTitle, 120) : '🚨 緊急考試／測驗通知',
      subtitle: `偵測到 ${alerts.length} 筆新動態（含考試）`,
      altPrefix: '🚨 緊急考試通知',
    };
  } else if (allGrades) {
    theme = {
      headerBg: '#0F766E',
      subColor: '#CCFBF1',
      cardBg: '#F0FDFA',
      title: customTitle ? lineText_(customTitle, 120) : '🏆 成績與批改通知',
      subtitle: `共 ${alerts.length} 筆成績／回饋更新`,
      altPrefix: '🏆 NTU COOL 成績通知',
    };
  } else if (allCalm) {
    theme = {
      headerBg: '#0F766E',
      subColor: '#CCFBF1',
      cardBg: '#F0FDFA',
      title: customTitle ? lineText_(customTitle, 120) : '☀️ COOL-LINE 報平安',
      subtitle: '目前沒有緊急死線',
      altPrefix: '☀️ COOL-LINE 報平安',
    };
  }
  if (customSubtitle && String(customSubtitle).trim()) {
    theme.subtitle = lineText_(customSubtitle, 120);
  }

  const cardBoxes = alerts.slice(0, 6).map((item, idx) => {
    const badgeColor =
      item.category === 'exam'
        ? '#DC2626'
        : item.category === 'grade' || item.category === 'calm'
          ? '#0F766E'
          : item.category === 'homework'
            ? '#2563EB'
            : '#475569';
    const cardContents = [
      {
        type: 'text',
        text: lineText_(item.type, 30, '📢 公告'),
        size: 'xxs',
        weight: 'bold',
        color: badgeColor,
      },
      {
        type: 'text',
        text: lineText_(item.title, 120, 'NTU COOL 通知'),
        size: 'sm',
        weight: 'bold',
        color: '#0F172A',
        wrap: true,
        margin: 'xs',
      },
    ];
    if (item.dueText) {
      const duePrefix = item.category === 'exam' ? '⏰ 時間：' : '⏰ 期限：';
      cardContents.push({
        type: 'text',
        text: `${duePrefix}${lineText_(item.dueText, 60)}`,
        size: 'xs',
        weight: 'bold',
        color: item.category === 'exam' ? '#B91C1C' : '#D97706',
        wrap: true,
        margin: 'xs',
      });
    }
    if (item.detail) {
      cardContents.push({
        type: 'text',
        text: lineText_(item.detail, 140),
        size: 'xs',
        color: '#334155',
        wrap: true,
        margin: 'sm',
      });
    }
    return {
      type: 'box',
      layout: 'vertical',
      backgroundColor: item.category === 'exam' ? '#FEF2F2' : theme.cardBg,
      cornerRadius: '10px',
      paddingAll: '12px',
      margin: idx === 0 ? 'none' : 'sm',
      contents: cardContents,
    };
  });

  if (alerts.length > 6) {
    cardBoxes.push({
      type: 'text',
      text: `... 尚有 ${alerts.length - 6} 筆通知，請前往 NTU COOL 查看。`,
      size: 'xs',
      color: '#64748B',
      margin: 'sm',
      align: 'center',
    });
  }

  const bubble = {
    type: 'bubble',
    size: 'mega',
    header: {
      type: 'box',
      layout: 'vertical',
      backgroundColor: theme.headerBg,
      paddingAll: '14px',
      contents: [
        { type: 'text', text: theme.title, weight: 'bold', size: 'md', color: '#FFFFFF', wrap: true },
        { type: 'text', text: theme.subtitle, size: 'xs', color: theme.subColor, margin: 'xs', wrap: true },
      ],
    },
    body: {
      type: 'box',
      layout: 'vertical',
      paddingAll: '12px',
      contents: cardBoxes,
    },
    footer: {
      type: 'box',
      layout: 'vertical',
      paddingAll: '10px',
      contents: [
        {
          type: 'button',
          style: 'primary',
          color: theme.headerBg,
          height: 'sm',
          action: {
            type: 'uri',
            label: '🔗 前往 NTU COOL 查看',
            uri: 'https://cool.ntu.edu.tw?openExternalBrowser=1',
          },
        },
      ],
    },
  };

  return {
    type: 'flex',
    altText: customTitle ? lineText_(customTitle, 380) : `${theme.altPrefix}（${alerts.length} 筆）`,
    contents: bubble,
  };
}

function pushMergedLineAlert_(alerts) {
  const flexMsg = buildAlertFlexMessage_(alerts);
  flexMsg.quickReply = buildQuickReplyBar_();
  return pushLineMessages_([flexMsg]);
}

function lineText_(value, limit, fallback = '—') {
  const text = String(value == null ? '' : value).trim() || fallback;
  if (text.length <= limit) return text;
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

function byteSize_(value) {
  return Utilities.newBlob(JSON.stringify(value)).getBytes().length;
}

// Push 與 Reply 共用最後一道檢查。保留可顯示的列，避免整張卡被 LINE 拒收。
function prepareLineMessage_(msg) {
  if (msg.type === 'text') msg.text = lineText_(msg.text, 5000);
  if (msg.type !== 'flex') return msg;
  msg.altText = lineText_(msg.altText, 400, 'COOL-LINE');
  const bubbles = msg.contents.type === 'carousel' ? msg.contents.contents : [msg.contents];
  function clean(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'text') node.text = lineText_(node.text, 500);
    if (node.label != null) node.label = lineText_(node.label, 20);
    if (node.type === 'uri' && (!/^https?:\/\/[^\s]+$/i.test(node.uri) || node.uri.length > 1000)) {
      node.uri = 'https://cool.ntu.edu.tw';
    }
    if (node.type === 'postback' && (!node.data || node.data.length > 300)) {
      node.type = 'message';
      node.text = node.data && node.data.includes('gid=') ? '查成績' : '清單';
      node.label = node.text;
      delete node.data;
      delete node.displayText;
    }
    Object.keys(node).forEach(k => clean(node[k]));
  }
  clean(msg.contents);
  // 只有整組過大時才平均分配各頁容量。
  const budget = bubbles.length > 1 && byteSize_(msg.contents) > 49000
    ? Math.floor(48500 / bubbles.length) : 29000;
  for (const bubble of bubbles) {
    const rows = bubble.body.contents;
    if (byteSize_(bubble) <= budget) continue;
    const note = { type: 'text', text: '部分項目未列出，請至課程平台查看。', wrap: true, size: 'xs' };
    do {
      rows.pop();
      if (rows.length && rows[rows.length - 1].type === 'separator') rows.pop();
    } while (rows.length && byteSize_(bubble) > budget - 500);
    rows.push(note);
  }
  if (bubbles.length > 12 || byteSize_(msg.contents) > 49000 || bubbles.some(b => byteSize_(b) > 29000)) {
    return { type: 'text', text: msg.altText + '\n內容過長，請分別查詢作業、考試或成績。', quickReply: buildQuickReplyBar_() };
  }
  return msg;
}

function pushLineMessages_(messages) {
  const token = getSecret_('LINE_CHANNEL_ACCESS_TOKEN');
  const userId = getSecret_('LINE_USER_ID');
  if (!token || !userId) {
    Logger.log('尚未設定 LINE Token 或 User ID。');
    return false;
  }
  const res = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push', {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: `Bearer ${token}` },
    payload: JSON.stringify({ to: userId, messages: messages.map(prepareLineMessage_) }),
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) Logger.log('LINE Push 失敗 HTTP ' + res.getResponseCode());
  return res.getResponseCode() === 200;
}

function replyRaw_(replyToken, messages) {
  const token = getSecret_('LINE_CHANNEL_ACCESS_TOKEN');
  if (!token) {
    Logger.log('尚未設定 LINE_CHANNEL_ACCESS_TOKEN，無法 Reply。');
    return false;
  }
  const res = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/reply', {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: `Bearer ${token}` },
    payload: JSON.stringify({ replyToken: replyToken, messages: messages.map(prepareLineMessage_) }),
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) {
    Logger.log('LINE Reply 失敗 HTTP ' + res.getResponseCode());
  }
  return res.getResponseCode() === 200;
}

function parseQuery_(queryStr) {
  const result = {};
  if (!queryStr) return result;
  queryStr.split('&').forEach((pair) => {
    const idx = pair.indexOf('=');
    if (idx === -1) return;
    result[decodeURIComponent(pair.slice(0, idx))] = decodeURIComponent(pair.slice(idx + 1));
  });
  return result;
}

function upsertTask_(tasks, newTask) {
  const existing = tasks.find((t) => t.id === newTask.id);
  if (existing) {
    existing.title = newTask.title;
    existing.category = newTask.category;
    if (newTask.url) existing.url = newTask.url;
    if (newTask.dueMs) {
      existing.dueMs = newTask.dueMs;
      existing.dueDisplay = newTask.dueDisplay;
    }
  } else {
    tasks.push(newTask);
  }
}

function sortTasks_(tasks) {
  return tasks.slice().sort((a, b) => {
    if (a.done !== b.done) return a.done ? 1 : -1;
    return (a.dueMs || 9999999999999) - (b.dueMs || 9999999999999);
  });
}

function loadTasks_() {
  const raw = PropertiesService.getScriptProperties().getProperty(PROP_TASKS_KEY);
  if (!raw) return [];
  try {
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    const expireCutoff = Date.now() - 3600 * 1000; // 過期超過 1 小時自動刪除
    return list
      .filter((t) => {
        if (!t || typeof t.id !== 'string') return false;
        if (t.dueMs == null) return true;
        if (!Number.isFinite(t.dueMs) || Math.abs(t.dueMs) > 8640000000000000) return false;
        return t.dueMs >= expireCutoff;
      })
      .map((t) => {
        // 若舊手動項目截止停在 23:59 且標題開頭本身帶有時間（如 "10:20 計概期末考"），自動修正時間
        if (t.id.startsWith('man_') && t.dueMs && typeof t.title === 'string') {
          const hm = Utilities.formatDate(new Date(t.dueMs), 'Asia/Taipei', 'HH:mm');
          const tm = t.title.match(/^(\d{1,2})[:：](\d{2})\s*(.+)$/);
          if (hm === '23:59' && tm) {
            const d = new Date(t.dueMs);
            let h = Number(tm[1]);
            const min = Number(tm[2]);
            if (h >= 1 && h <= 6) h += 12; // 1:30 體育等課堂考試自動轉 13:30
            if (h >= 0 && h <= 23 && min >= 0 && min <= 59) {
              const fixed = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, min, 0);
              return Object.assign({}, t, {
                title: tm[3].trim() || t.title,
                dueMs: fixed.getTime(),
                dueDisplay: Utilities.formatDate(fixed, 'Asia/Taipei', 'MM/dd (EEE) HH:mm'),
              });
            }
          }
        }
        return t;
      });
  } catch (e) { return []; }
}

function saveTasks_(tasks) {
  const list = sortTasks_(tasks).filter(t => byteSize_([t]) <= SAFE_PROP_BYTES).slice(0, MAX_STORED_TASKS);
  let json = JSON.stringify(list);
  while (list.length > 0 && Utilities.newBlob(json).getBytes().length > SAFE_PROP_BYTES) {
    list.pop();
    json = JSON.stringify(list);
  }
  PropertiesService.getScriptProperties().setProperty(PROP_TASKS_KEY, json);
}

function getOrCreateLabel_(name) {
  let label = GmailApp.getUserLabelByName(name);
  if (!label) label = GmailApp.createLabel(name);
  return label;
}

function loadNotifiedIds_() {
  const raw = PropertiesService.getScriptProperties().getProperty(PROP_NOTIFIED_KEY);
  if (!raw) return new Set();
  try { return new Set(JSON.parse(raw)); } catch (e) { return new Set(); }
}

function saveNotifiedIds_(idSet) {
  const arr = Array.from(idSet).filter(id => typeof id === 'string' && id.length <= 1000).slice(-MAX_STORED_IDS);
  let json = JSON.stringify(arr);
  while (arr.length > 0 && Utilities.newBlob(json).getBytes().length > SAFE_PROP_BYTES) {
    arr.shift();
    json = JSON.stringify(arr);
  }
  PropertiesService.getScriptProperties().setProperty(PROP_NOTIFIED_KEY, json);
}


function recentGrades_(list) {
  const now = Date.now();
  return Array.isArray(list) ? list.filter(g => g && g.id && Number.isFinite(g.gradedMs) &&
    g.gradedMs >= now - 7 * 86400000 && g.gradedMs <= now) : [];
}

function loadGrades_() {
  const raw = PropertiesService.getScriptProperties().getProperty(PROP_GRADES_KEY);
  if (!raw) return [];
  try {
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return recentGrades_(list);
  } catch (e) {
    return [];
  }
}

function saveGrades_(grades) {
  const arr = recentGrades_(grades).filter(g => byteSize_([g]) <= SAFE_PROP_BYTES).slice(0, 25);
  let json = JSON.stringify(arr);
  while (arr.length > 0 && Utilities.newBlob(json).getBytes().length > SAFE_PROP_BYTES) {
    arr.pop();
    json = JSON.stringify(arr);
  }
  PropertiesService.getScriptProperties().setProperty(PROP_GRADES_KEY, json);
}

function mergeAndSaveGrades_(incomingGrades) {
  const props = PropertiesService.getScriptProperties();
  let seen = {};
  try {
    const raw = props.getProperty(PROP_GS_SEEN_GRADES_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) seen = parsed;
    }
  } catch (e) {
    seen = {};
  }

  const isBootstrap = Object.keys(seen).length === 0;
  const now = Date.now();
  const bootstrapCutoff = now - 30 * 86400000;
  const newIds = [];
  const resolved = [];

  for (const g of Array.isArray(incomingGrades) ? incomingGrades : []) {
    if (!g || !g.id || typeof g.id !== 'string') continue;
    const sig = `${g.score}/${g.pts}/${g.grade || ''}`;
    if (Number.isFinite(g.gradedMs)) {
      if (!seen[g.id] || seen[g.id].sig !== sig) {
        seen[g.id] = { ms: g.gradedMs, sig: sig };
        if (!isBootstrap) newIds.push(g.id);
      }
      resolved.push(g);
    } else {
      const prev = seen[g.id];
      let assignedMs;
      if (!prev || prev.sig !== sig) {
        if (isBootstrap && Number.isFinite(g.estimatedMs) && g.estimatedMs < bootstrapCutoff) {
          assignedMs = g.estimatedMs;
        } else {
          assignedMs = now;
          newIds.push(g.id);
        }
        seen[g.id] = { ms: assignedMs, sig: sig };
      } else {
        assignedMs = prev.ms;
      }
      const gradedDisplay = Utilities.formatDate(new Date(assignedMs), 'Asia/Taipei', 'MM/dd (EEE)') + '（出分偵測）';
      resolved.push(Object.assign({}, g, { gradedMs: assignedMs, gradedDisplay: gradedDisplay }));
    }
  }

  // Trim oldest entries so PROP_GS_SEEN_GRADES_KEY stays within SAFE_PROP_BYTES
  const entries = Object.entries(seen).sort((a, b) => Number((b[1] && b[1].ms) || 0) - Number((a[1] && a[1].ms) || 0));
  const trimmed = {};
  for (const [k, v] of entries) {
    trimmed[k] = v;
    if (Utilities.newBlob(JSON.stringify(trimmed)).getBytes().length > SAFE_PROP_BYTES) {
      delete trimmed[k];
      break;
    }
  }
  const seenJson = JSON.stringify(trimmed);
  if (Utilities.newBlob(seenJson).getBytes().length <= SAFE_PROP_BYTES) {
    props.setProperty(PROP_GS_SEEN_GRADES_KEY, seenJson);
  }

  saveGrades_(resolved);
  return { newIds: newIds };
}

function isScore_(v) {
  return (typeof v === 'number' || typeof v === 'string') && String(v).trim() !== '' && Number.isFinite(Number(v));
}

function gradeView_(g) {
  g = g || {};
  const stats = {};
  for (const k of ['min', 'max', 'mean', 'median', 'lower_q', 'upper_q']) {
    if (g.stats && isScore_(g.stats[k])) stats[k] = Number(g.stats[k]);
  }
  return Object.assign({}, g, {
    title: lineText_(g.title, 80, '未命名項目'), course: lineText_(g.course, 40, '未指定課程'),
    grade: lineText_(g.grade, 60, ''), gradedDisplay: lineText_(g.gradedDisplay, 40, '時間未知'),
    score: isScore_(g.score) ? Number(g.score) : null, pts: isScore_(g.pts) ? Number(g.pts) : null, stats
  });
}

function fmtNum_(v) {
  if (v === null || v === undefined || v === '') return '-';
  const n = Number(v);
  if (isNaN(n)) return String(v);
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 10) / 10);
}

function buildStatsBox_(stats, myScore) {
  stats = gradeView_({ stats }).stats;
  const cell = (label, val) => ({
    type: 'box',
    layout: 'vertical',
    flex: 1,
    backgroundColor: '#FFFFFF',
    cornerRadius: '8px',
    paddingAll: '10px',
    contents: [
      { type: 'text', text: label, size: 'xxs', color: '#64748B' },
      { type: 'text', text: fmtNum_(val), size: 'lg', weight: 'bold', color: '#0F172A', margin: 'xs' },
    ],
  });

  const contents = [
    { type: 'text', text: '📊 分數詳細資料（全班分布）', size: 'xs', weight: 'bold', color: '#334155' },
    { type: 'box', layout: 'horizontal', spacing: 'sm', margin: 'sm', contents: [cell('平均分數', stats.mean), cell('中位數', stats.median)] },
    { type: 'box', layout: 'horizontal', spacing: 'sm', margin: 'sm', contents: [cell('最高分數', stats.max), cell('最低分數', stats.min)] },
    { type: 'box', layout: 'horizontal', spacing: 'sm', margin: 'sm', contents: [cell('第 3 四分位數 (Q3)', stats.upper_q), cell('第 1 四分位數 (Q1)', stats.lower_q)] },
  ];

  // 箱型圖進度條（需有 min < max 且 Q1/Q3）
  const minV = Number(stats.min);
  const maxV = Number(stats.max);
  const q1 = Number(stats.lower_q);
  const q3 = Number(stats.upper_q);
  if (Number.isFinite(maxV - minV) && maxV > minV && minV <= q1 && q1 <= q3 && q3 <= maxV) {
    const span = maxV - minV;
    const leftPct = Math.max(0, Math.min(95, Math.round(((q1 - minV) / span) * 100)));
    const boxPct = Math.max(5, Math.min(100 - leftPct, Math.round(((q3 - q1) / span) * 100)));
    const rightPct = Math.max(0, 100 - leftPct - boxPct);

    if (isScore_(myScore)) {
      const mePct = Math.max(2, Math.min(92, Math.round(((Number(myScore) - minV) / span) * 100)));
      contents.push({
        type: 'box',
        layout: 'horizontal',
        margin: 'md',
        contents: [
          { type: 'box', layout: 'vertical', flex: mePct, contents: [{ type: 'filler' }] },
          { type: 'text', text: '▼ 你', size: 'xxs', weight: 'bold', color: '#DC2626', flex: 0 },
          { type: 'box', layout: 'vertical', flex: Math.max(1, 100 - mePct), contents: [{ type: 'filler' }] },
        ],
      });
    }

    const barParts = [];
    if (leftPct > 0) barParts.push({ type: 'box', layout: 'vertical', flex: leftPct, height: '6px', backgroundColor: '#CBD5E1', contents: [] });
    barParts.push({ type: 'box', layout: 'vertical', flex: boxPct, height: '10px', backgroundColor: '#2D6A5B', cornerRadius: '4px', contents: [] });
    if (rightPct > 0) barParts.push({ type: 'box', layout: 'vertical', flex: rightPct, height: '6px', backgroundColor: '#CBD5E1', contents: [] });

    contents.push({
      type: 'box',
      layout: 'horizontal',
      alignItems: 'center',
      margin: myScore !== null && myScore !== undefined ? 'xs' : 'md',
      contents: barParts,
    });
    contents.push({
      type: 'box',
      layout: 'horizontal',
      margin: 'xs',
      contents: [
        { type: 'text', text: `最低 ${fmtNum_(minV)}`, size: 'xxs', color: '#64748B', flex: 1 },
        { type: 'text', text: `Q1–Q3 [${fmtNum_(q1)}–${fmtNum_(q3)}]`, size: 'xxs', color: '#0F766E', weight: 'bold', align: 'center', flex: 2 },
        { type: 'text', text: `最高 ${fmtNum_(maxV)}`, size: 'xxs', color: '#64748B', align: 'end', flex: 1 },
      ],
    });
  }

  return {
    type: 'box',
    layout: 'vertical',
    backgroundColor: '#F8FAFC',
    cornerRadius: '12px',
    paddingAll: '12px',
    margin: 'md',
    contents: contents,
  };
}

function buildGradesListFlex_(grades) {
  grades = Array.isArray(grades) ? grades.filter(g => g && g.id).map(gradeView_) : [];
  const rows = [];
  if (!grades || grades.length === 0) {
    rows.push({
      type: 'text',
      text: '目前尚無收錄的成績資料。\n請點下方「🔄 立即同步最新成績」從 NTU COOL 抓取！',
      size: 'sm',
      color: '#475569',
      wrap: true,
    });
  } else {
    grades.slice(0, 8).forEach((g, idx) => {
      if (idx > 0) rows.push({ type: 'separator', margin: 'sm' });
      const icon = g.cat === 'exam' ? '⚡' : '🏆';
      const hasStats = g.stats && Object.keys(g.stats).length > 0;
      const hasResult = (g.score !== null && g.score !== undefined && !isNaN(Number(g.score))) || Boolean(g.grade);
      const statusText = hasResult
        ? '🙈 成績隱藏中（點右側揭曉）'
        : hasStats
          ? '⏳ 已批改但未有成績（可看統計）'
          : '⏳ 已批改但未有成績';
      const statusColor = hasResult ? '#0F766E' : '#64748B';
      const btnLabel = hasResult ? '統計/揭曉' : hasStats ? '查看統計' : '查看詳情';
      const btnColor = hasResult ? '#2D6A5B' : '#64748B';

      rows.push({
        type: 'box',
        layout: 'horizontal',
        alignItems: 'center',
        margin: idx === 0 ? 'none' : 'sm',
        spacing: 'sm',
        contents: [
          {
            type: 'box',
            layout: 'vertical',
            flex: 3,
            contents: [
              { type: 'text', text: `${icon} ${g.title}`, size: 'sm', weight: 'bold', color: '#0F172A', wrap: true },
              { type: 'text', text: `${g.course} ｜ 🕒 ${g.gradedDisplay || ''}${hasStats ? ' ｜ 含統計' : ''}`, size: 'xxs', color: '#64748B', wrap: true, margin: 'xs' },
              { type: 'text', text: statusText, size: 'xxs', color: statusColor, wrap: true, margin: 'xs' },
            ],
          },
          {
            type: 'button',
            style: 'primary',
            color: btnColor,
            height: 'sm',
            flex: 2,
            action: { type: 'postback', label: btnLabel, data: `action=grade_stats&gid=${encodeURIComponent(g.id)}` },
          },
        ],
      });
    });
  }

  return {
    type: 'flex',
    altText: `🔒 近期成績總覽（防窺模式，共 ${grades.length} 筆）`,
    quickReply: buildQuickReplyBar_(),
    contents: {
      type: 'bubble',
      size: 'mega',
      header: {
        type: 'box',
        layout: 'vertical',
        backgroundColor: '#2D6A5B',
        paddingAll: '14px',
        contents: [
          { type: 'text', text: '🔒 近期成績總覽（防窺模式）', size: 'md', weight: 'bold', color: '#FFFFFF' },
          { type: 'text', text: `近 7 天共 ${grades.length} 筆（滿一週自動清除）｜有統計者會先顯示全班統計`, size: 'xs', color: '#CCFBF1', wrap: true, margin: 'xs' },
        ],
      },
      body: { type: 'box', layout: 'vertical', paddingAll: '12px', contents: rows },
      footer: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        paddingAll: '10px',
        contents: [
          ...(grades && grades.length > 0
            ? [
                {
                  type: 'button',
                  style: 'primary',
                  color: '#1D4ED8',
                  height: 'sm',
                  action: { type: 'postback', label: '👀 一鍵揭曉全部成績', data: 'action=grade_reveal_all' },
                },
              ]
            : []),
          {
            type: 'button',
            style: 'primary',
            color: '#3B6E6C',
            height: 'sm',
            action: { type: 'postback', label: '🔄 立即同步最新成績', data: 'action=sync_grades' },
          },
        ],
      },
    },
  };
}

function buildGradeBlindFlex_(g) {
  g = gradeView_(g);
  const ptsStr = fmtNum_(g.pts);
  const bodyContents = [
    {
      type: 'box',
      layout: 'horizontal',
      backgroundColor: '#1E293B',
      cornerRadius: '10px',
      paddingAll: '12px',
      justifyContent: 'center',
      contents: [
        { type: 'text', text: `🙈 你的成績仍隱藏中： ████ / ${ptsStr}`, size: 'sm', weight: 'bold', color: '#FDE047', align: 'center', wrap: true },
      ],
    },
  ];
  if (g.stats && Object.keys(g.stats).length > 0) {
    bodyContents.push(buildStatsBox_(g.stats, null));
  }

  return {
    type: 'flex',
    altText: `📊 ${g.course} ${g.title} 全班分數統計（防窺模式）`,
    quickReply: buildQuickReplyBar_(),
    contents: {
      type: 'bubble',
      size: 'mega',
      header: {
        type: 'box',
        layout: 'vertical',
        backgroundColor: '#334155',
        paddingAll: '14px',
        contents: [
          { type: 'text', text: '📊 全班分數統計（防窺模式）', size: 'md', weight: 'bold', color: '#FFFFFF' },
          { type: 'text', text: `${g.course} · ${g.title}`, size: 'xs', color: '#CBD5E1', margin: 'xs', wrap: true },
        ],
      },
      body: { type: 'box', layout: 'vertical', paddingAll: '14px', contents: bodyContents },
      footer: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        paddingAll: '12px',
        contents: [
          {
            type: 'button',
            style: 'primary',
            color: '#2D6A5B',
            height: 'sm',
            action: { type: 'postback', label: '👀 深呼吸完畢！揭曉我的成績', data: `action=grade_reveal&gid=${encodeURIComponent(g.id)}` },
          },
          {
            type: 'button',
            style: 'link',
            height: 'sm',
            action: { type: 'uri', label: '🔗 前往 NTU COOL 查看', uri: g.url || 'https://cool.ntu.edu.tw?openExternalBrowser=1' },
          },
        ],
      },
    },
  };
}

function buildGradeRevealFlex_(g) {
  g = gradeView_(g);
  const hasNum = g.score !== null && g.score !== undefined && !isNaN(Number(g.score));
  const scoreNum = hasNum ? Number(g.score) : null;
  const ptsNum = g.pts ? Number(g.pts) : null;
  const pct = hasNum && ptsNum ? Math.max(0, Math.min(100, Math.round((scoreNum / ptsNum) * 100))) : null;
  const scoreDisplay = hasNum ? (ptsNum ? `${fmtNum_(scoreNum)} / ${fmtNum_(ptsNum)}` : fmtNum_(scoreNum)) : (g.grade || '已批改但未有成績');

  let comment = '';
  const st = g.stats || {};
  if (hasNum && st.mean !== undefined) {
    const diff = Math.round((scoreNum - Number(st.mean)) * 10) / 10;
    const diffStr = diff >= 0 ? `高於全班平均 +${diff}` : `低於全班平均 ${diff}`;
    if (st.upper_q !== undefined && scoreNum >= Number(st.upper_q)) comment = `🔥 達前標 (Q3) 以上（${diffStr}）`;
    else if (st.median !== undefined && scoreNum >= Number(st.median)) comment = `👍 達中位數以上（${diffStr}）`;
    else comment = `💪 繼續加油（${diffStr}）`;
  }

  const scoreCardContents = [
    {
      type: 'box',
      layout: 'horizontal',
      contents: [
        { type: 'text', text: g.course, size: 'xs', weight: 'bold', color: '#2563EB', flex: 3 },
        { type: 'text', text: pct !== null ? `${pct}%` : '未公開', size: 'xs', weight: 'bold', color: pct !== null ? '#2563EB' : '#64748B', align: 'end', flex: 1 },
      ],
    },
    { type: 'text', text: g.title, size: 'sm', weight: 'bold', color: '#0F172A', margin: 'xs', wrap: true },
    { type: 'text', text: scoreDisplay, size: 'xxl', weight: 'bold', color: '#0F172A', margin: 'sm' },
  ];

  if (pct !== null) {
    scoreCardContents.push({
      type: 'box',
      layout: 'horizontal',
      height: '6px',
      backgroundColor: '#E2E8F0',
      cornerRadius: '3px',
      margin: 'sm',
      contents: [
        { type: 'box', layout: 'vertical', flex: Math.max(1, pct), backgroundColor: '#2563EB', cornerRadius: '3px', contents: [] },
        ...(pct < 100 ? [{ type: 'box', layout: 'vertical', flex: 100 - pct, contents: [] }] : []),
      ],
    });
  }
  if (comment) scoreCardContents.push({ type: 'text', text: comment, size: 'xs', weight: 'bold', color: '#1D4ED8', margin: 'sm', wrap: true });
  if (g.gradedDisplay) scoreCardContents.push({ type: 'text', text: `🕒 評分時間：${g.gradedDisplay}`, size: 'xxs', color: '#64748B', margin: 'xs' });

  const bodyContents = [
    { type: 'box', layout: 'vertical', backgroundColor: '#F8FAFC', cornerRadius: '12px', paddingAll: '14px', contents: scoreCardContents },
  ];
  if (Object.keys(st).length > 0) {
    bodyContents.push(buildStatsBox_(st, scoreNum));
  }

  return {
    type: 'flex',
    altText: '🏆 成績已揭曉，請在聊天室查看',
    quickReply: buildQuickReplyBar_(),
    contents: {
      type: 'bubble',
      size: 'mega',
      header: {
        type: 'box',
        layout: 'vertical',
        backgroundColor: '#1D4ED8',
        paddingAll: '14px',
        contents: [
          { type: 'text', text: '🏆 成績揭曉', size: 'md', weight: 'bold', color: '#FFFFFF' },
          { type: 'text', text: `${g.course} · 個人成績與分數詳細資料`, size: 'xs', color: '#DBEAFE', margin: 'xs', wrap: true },
        ],
      },
      body: { type: 'box', layout: 'vertical', paddingAll: '14px', contents: bodyContents },
      footer: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        paddingAll: '12px',
        contents: [
          {
            type: 'button',
            style: 'primary',
            color: '#2D6A5B',
            height: 'sm',
            action: { type: 'uri', label: '🔗 前往 NTU COOL 查看詳情', uri: g.url || 'https://cool.ntu.edu.tw?openExternalBrowser=1' },
          },
          {
            type: 'button',
            style: 'secondary',
            height: 'sm',
            action: { type: 'postback', label: '🔒 查看其他成績（防窺清單）', data: 'action=grade_list' },
          },
        ],
      },
    },
  };
}

function buildPickCategoryFlex_(display) {
  return {
    type: 'flex',
    altText: `📅 已選時間 ${display}，請選擇項目類型（作業／考試）`,
    quickReply: buildQuickReplyBar_(),
    contents: {
      type: 'bubble',
      size: 'kilo',
      header: {
        type: 'box',
        layout: 'vertical',
        backgroundColor: '#0F766E',
        paddingAll: '12px',
        contents: [
          { type: 'text', text: '➕ 新增個人待辦（步驟 2/3）', size: 'sm', weight: 'bold', color: '#FFFFFF' },
          { type: 'text', text: `⏰ 期限：${display}`, size: 'xs', color: '#CCFBF1', margin: 'xs' },
        ],
      },
      body: {
        type: 'box',
        layout: 'vertical',
        paddingAll: '14px',
        spacing: 'sm',
        contents: [
          { type: 'text', text: '請選擇項目類型（或直接輸入名稱）：', size: 'xs', color: '#475569', wrap: true },
          {
            type: 'box',
            layout: 'horizontal',
            spacing: 'sm',
            margin: 'sm',
            contents: [
              {
                type: 'button',
                style: 'primary',
                color: '#2563EB',
                height: 'sm',
                flex: 1,
                action: { type: 'postback', label: '📝 作業', data: 'action=pick_cat&cat=homework' },
              },
              {
                type: 'button',
                style: 'primary',
                color: '#D97706',
                height: 'sm',
                flex: 1,
                action: { type: 'postback', label: '⚡ 考試', data: 'action=pick_cat&cat=exam' },
              },
            ],
          },
          {
            type: 'button',
            style: 'link',
            height: 'sm',
            action: { type: 'postback', label: '❌ 取消新增', data: 'action=cancel_add' },
          },
        ],
      },
    },
  };
}

function buildGradesRevealAllFlex_(grades) {
  grades = Array.isArray(grades) ? grades.filter(g => g && g.id).map(gradeView_) : [];
  const rows = [];
  if (!grades || grades.length === 0) {
    rows.push({ type: 'text', text: '目前尚無收錄的成績資料。', size: 'sm', color: '#475569', wrap: true });
  } else {
    grades.slice(0, 10).forEach((g, idx) => {
      if (idx > 0) rows.push({ type: 'separator', margin: 'sm' });
      const hasNum = g.score !== null && g.score !== undefined && !isNaN(Number(g.score));
      const scoreNum = hasNum ? Number(g.score) : null;
      const ptsNum = g.pts ? Number(g.pts) : null;
      const scoreText = hasNum ? (ptsNum ? `${fmtNum_(scoreNum)} / ${fmtNum_(ptsNum)}` : fmtNum_(scoreNum)) : (g.grade || '已批改');
      const pctText = hasNum && ptsNum ? ` (${Math.round((scoreNum / ptsNum) * 100)}%)` : '';
      const st = g.stats || {};
      const meanHint = hasNum && st.mean !== undefined ? ` ｜ 平均 ${fmtNum_(st.mean)}` : '';

      rows.push({
        type: 'box',
        layout: 'horizontal',
        alignItems: 'center',
        margin: idx === 0 ? 'none' : 'sm',
        spacing: 'sm',
        action: { type: 'postback', label: '查看統計詳情', data: `action=grade_reveal&gid=${encodeURIComponent(g.id)}` },
        contents: [
          {
            type: 'box',
            layout: 'vertical',
            flex: 3,
            contents: [
              { type: 'text', text: `${g.cat === 'exam' ? '⚡' : '🏆'} ${g.title}`, size: 'sm', weight: 'bold', color: '#0F172A', wrap: true },
              { type: 'text', text: `${g.course}${meanHint}`, size: 'xxs', color: '#64748B', wrap: true, margin: 'xs' },
            ],
          },
          {
            type: 'box',
            layout: 'vertical',
            flex: 2,
            alignItems: 'flex-end',
            contents: [
              { type: 'text', text: `${scoreText}${pctText}`, size: 'sm', weight: 'bold', color: '#1D4ED8', align: 'end', wrap: true },
              { type: 'text', text: '點此看分布 ›', size: 'xxs', color: '#94A3B8', align: 'end', margin: 'xs' },
            ],
          },
        ],
      });
    });
  }

  return {
    type: 'flex',
    altText: `🏆 近期成績一覽（全部已揭曉，共 ${grades.length} 筆）`,
    quickReply: buildQuickReplyBar_(),
    contents: {
      type: 'bubble',
      size: 'mega',
      header: {
        type: 'box',
        layout: 'vertical',
        backgroundColor: '#1D4ED8',
        paddingAll: '14px',
        contents: [
          { type: 'text', text: '🏆 近期成績一覽（全部已揭曉）', size: 'md', weight: 'bold', color: '#FFFFFF' },
          { type: 'text', text: `共 ${grades.length} 筆｜點任一列可看全班四分位數與箱型圖`, size: 'xs', color: '#DBEAFE', wrap: true, margin: 'xs' },
        ],
      },
      body: { type: 'box', layout: 'vertical', paddingAll: '12px', contents: rows },
      footer: {
        type: 'box',
        layout: 'vertical',
        paddingAll: '10px',
        contents: [
          {
            type: 'button',
            style: 'secondary',
            height: 'sm',
            action: { type: 'postback', label: '🔒 返回防窺清單', data: 'action=grade_list' },
          },
        ],
      },
    },
  };
}

function runDiagnosticCheck_(payload) {
  const storedUserId = getSecret_('LINE_USER_ID');
  const inputUserId = String((payload && payload.line_user_id) || '').trim();
  const userId = inputUserId || storedUserId;
  const inputToken = String((payload && payload.line_token) || '').trim();
  const storedToken = getSecret_('LINE_CHANNEL_ACCESS_TOKEN');
  const token = inputToken || storedToken;
  const expectedWebhook = String((payload && payload.expected_webhook) || '').trim();

  // 權限保護：若 GAS 已綁定 User ID，且外部傳入不同的 User ID，拒絕診斷
  if (storedUserId && inputUserId && storedUserId !== inputUserId) {
    return { ok: false, error: 'LINE User ID 與此 GAS 專案已綁定帳號不符。' };
  }

  const report = {
    ok: true,
    gas_version: COOL_LINE_VERSION,
    has_stored_token: Boolean(storedToken),
    has_stored_user_id: Boolean(storedUserId),
    has_gemini_key: Boolean(getSecret_('GEMINI_API_KEY')),
    has_github_sync: Boolean(getSecret_('GITHUB_REPO') && getSecret_('GITHUB_TOKEN')),
    tasks_count: loadTasks_().length,
    grades_count: loadGrades_().length,
    line_bot: { ok: false, status: 0, name: '' },
    line_webhook: { ok: false, status: 0, endpoint: '', active: false, matches_gas: false },
    line_friend: { ok: false, status: 0, display_name: '' },
    test_push: { attempted: false, ok: false, status: 0 },
  };

  if (token) {
    const authHeaders = { Authorization: `Bearer ${token}` };
    try {
      const infoRes = UrlFetchApp.fetch('https://api.line.me/v2/bot/info', { headers: authHeaders, muteHttpExceptions: true });
      report.line_bot.status = infoRes.getResponseCode();
      if (report.line_bot.status === 200) {
        const info = JSON.parse(infoRes.getContentText());
        report.line_bot.ok = true;
        report.line_bot.name = String(info.displayName || '');
      }
    } catch (err) {
      report.line_bot.error = String(err).slice(0, 80);
    }

    try {
      const whRes = UrlFetchApp.fetch('https://api.line.me/v2/bot/channel/webhook/endpoint', { headers: authHeaders, muteHttpExceptions: true });
      report.line_webhook.status = whRes.getResponseCode();
      if (report.line_webhook.status === 200) {
        const wh = JSON.parse(whRes.getContentText());
        report.line_webhook.endpoint = String(wh.endpoint || '');
        report.line_webhook.active = Boolean(wh.active);
        report.line_webhook.matches_gas = expectedWebhook ? report.line_webhook.endpoint === expectedWebhook : report.line_webhook.endpoint.indexOf('/exec') !== -1;
        report.line_webhook.ok = report.line_webhook.active && report.line_webhook.matches_gas;
      }
    } catch (err) {
      report.line_webhook.error = String(err).slice(0, 80);
    }

    if (userId) {
      try {
        const profRes = UrlFetchApp.fetch(`https://api.line.me/v2/bot/profile/${encodeURIComponent(userId)}`, { headers: authHeaders, muteHttpExceptions: true });
        report.line_friend.status = profRes.getResponseCode();
        if (report.line_friend.status === 200) {
          const prof = JSON.parse(profRes.getContentText());
          report.line_friend.ok = true;
          report.line_friend.display_name = String(prof.displayName || '');
        }
      } catch (err) {
        report.line_friend.error = String(err).slice(0, 80);
      }
    }

    if (payload && payload.send_test && report.line_bot.ok && report.line_friend.ok && userId) {
      report.test_push.attempted = true;
      try {
        const pushRes = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push', {
          method: 'post',
          contentType: 'application/json',
          headers: authHeaders,
          payload: JSON.stringify({
            to: userId,
            messages: [{ type: 'text', text: '✅ COOL-LINE Debug 測試成功！您的 LINE 機器人已完全連通。' }],
          }),
          muteHttpExceptions: true,
        });
        report.test_push.status = pushRes.getResponseCode();
        report.test_push.ok = report.test_push.status === 200;
      } catch (err) {
        report.test_push.error = String(err).slice(0, 80);
      }
    }
  }
  return report;
}

function buildChatDiagnosticText_() {
  const rep = runDiagnosticCheck_({ diagnose: 'cool-line' });
  const props = PropertiesService.getScriptProperties();
  const lastSyncMs = Number(props.getProperty(PROP_LAST_CANVAS_SYNC) || 0);
  const lastSyncStr = lastSyncMs > 0 ? Utilities.formatDate(new Date(lastSyncMs), 'Asia/Taipei', 'MM/dd HH:mm') : '尚未同步';
  const mark = (ok) => (ok ? '✅' : '❌');

  return [
    '🩺 COOL-LINE 系統健康診斷',
    '──────────────────',
    `${mark(rep.line_bot.ok)} LINE Bot Token：${rep.line_bot.ok ? rep.line_bot.name : `失敗 (HTTP ${rep.line_bot.status})`}`,
    `${mark(rep.line_webhook.active)} Webhook 開關：${rep.line_webhook.active ? '已開啟' : '未開啟（請到 LINE Developers 開啟 Use webhook）'}`,
    `${mark(rep.line_friend.ok)} 好友綁定：${rep.line_friend.ok ? rep.line_friend.display_name : '找不到（請確認 User ID 並加好友）'}`,
    `${mark(rep.has_gemini_key)} Gemini 摘要 Key：${rep.has_gemini_key ? '已設定' : '未設定（將使用原文截斷）'}`,
    `${mark(rep.has_github_sync)} GitHub 遠端爬蟲：${rep.has_github_sync ? '已設定' : '未設定（無法用指令遠端觸發）'}`,
    `🕒 最後雲端同步：${lastSyncStr}`,
    `📋 待辦 ${rep.tasks_count} 項 ｜ 🏆 近 7 天成績 ${rep.grades_count} 筆`,
  ].join('\n');
}
