import { clearSession, readSession } from '/family/session.js?v=3';
import { accessPath } from '/family/routes.js?v=1';
import { deriveFamilyTokenKey, loadFamilyWriteToken, maskWriteToken } from '/family/write-token.js?v=1';
import {
  FamilyGitHubStore,
  hydrateOrbitDb,
  loadSqlJs,
  parseJsonl,
  queryRows,
} from '/family/family-db.js?v=3';
import { ageInMonths, describePercentile, renderGrowthChartSvg } from './who-growth.js?v=2';
import { evaluateVaccinationMatrix } from './vaccine-schedule.js?v=2';
import { computeEducationMilestones, buildDecisionLights, buildDualCityTimeline } from './education-plan.js?v=2';

const archiveBase = new URL('../', import.meta.url);
const APP_ID = 'little-orbit';

const authGate = document.getElementById('authGate');
const orbitApp = document.getElementById('orbitApp');
const statusToast = document.getElementById('statusToast');
const syncPill = document.getElementById('syncPill');
const tokenStatus = document.getElementById('tokenStatus');
const memberBadge = document.getElementById('memberBadge');

const DEFAULT_PROFILE = {
  name: '',
  nickname: '小朋友',
  gender: 'boy',
  birthday: '',
  birthTime: '',
  birthPlace: '',
  city: '',
  school: '',
  schoolLevel: '',
  enrolledDate: '',
  bloodType: '',
  allergy: '',
  medicationAlert: '',
  primaryClinic: '',
  dentalClinic: '',
  idNumber: '',
  idExpiry: '',
  birthCertNumber: '',
  passportNumber: '',
  passportExpiry: '',
  dpFin: '',
  dpExpiry: '',
  prTargetDate: '',
  insuranceInfo: '',
  schoolContact: '',
  emergencyContact: '',
  notes: '',
};

const DEFAULT_EDUCATION = {
  meta: {
    sgIdentityStatus: '',
    sgP1Strategy: '',
    sgIntlBudget: '',
    shHukouStatus: '',
    shDistrictSchool: '',
    shLeaseExpiry: '',
  },
  schools: [],
};

let state = {
  profile: { ...DEFAULT_PROFILE },
  tasks: [],
  measurements: [],
  medicalRecords: [],
  journal: [],
  education: { meta: { ...DEFAULT_EDUCATION.meta }, schools: [] },
};

let activeTab = 'overview';
let chartMetric = 'height';
let vaccineStatusFilter = 'all';
let medicalTypeFilter = '';
let medicalSearch = '';
let schoolCityFilter = '';
let taskKindFilter = '';
let taskSearch = '';
let returnShCategoryFilter = '';
let returnShSearch = '';
let journalSearch = '';

let cachedPat = '';
let currentMember = 'Z';
let familyStore = null;
let sqlJs = null;
let sqliteDb = null;
let orbitEvents = [];
let pendingOrbitEvents = [];
let standaloneLock = null;
let toastTimer = null;

let syncInFlight = false;
let syncQueued = false;

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function todayIso() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function showToast(msg, kind = 'info', action = null) {
  if (!statusToast) return;
  statusToast.innerHTML = '';
  const span = document.createElement('span');
  span.textContent = msg;
  statusToast.append(span);

  if (action && typeof action.onClick === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action-btn';
    btn.textContent = action.label;
    btn.addEventListener('click', () => {
      statusToast.classList.add('hidden');
      action.onClick();
    });
    statusToast.append(btn);
  }

  statusToast.className = 'status-toast' + (kind === 'ok' ? ' is-ok' : kind === 'error' ? ' is-error' : '');
  statusToast.classList.remove('hidden');
  clearTimeout(toastTimer);
  const timeout = action ? 7500 : kind === 'error' ? 6000 : 3400;
  toastTimer = setTimeout(() => statusToast.classList.add('hidden'), timeout);
}

function parseDateSafe(str) {
  const s = String(str ?? '').trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const dt = new Date(`${s}T00:00:00`);
    return Number.isNaN(dt.getTime()) ? null : { date: dt, precision: 'day' };
  }
  if (/^\d{4}-\d{2}$/.test(s)) {
    const [y, m] = s.split('-').map(Number);
    const dt = new Date(y, m, 0);
    return Number.isNaN(dt.getTime()) ? null : { date: dt, precision: 'month' };
  }
  return null;
}

function daysUntil(str) {
  const parsed = parseDateSafe(str);
  if (!parsed) return null;
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((parsed.date.getTime() - todayStart.getTime()) / 86400000);
}

function formatCountdown(days, dueDate) {
  if (days == null) return dueDate || '未设日期';
  if (days < 0) return `已逾期 ${Math.abs(days)} 天`;
  if (days === 0) return '今天到期';
  if (days <= 60) return `${days} 天后`;
  const months = Math.round(days / 30.4);
  if (months < 24) return `约 ${months} 个月后`;
  return `约 ${(days / 365.25).toFixed(1)} 年后`;
}

function formatAgeLabel(birthdayIso, targetIso = todayIso()) {
  if (!birthdayIso || !targetIso) return '';
  const b = new Date(`${birthdayIso}T00:00:00`);
  const t = new Date(`${targetIso}T00:00:00`);
  if (Number.isNaN(b.getTime()) || Number.isNaN(t.getTime())) return '';
  if (t.getTime() <= b.getTime()) return '出生当天';

  let years = t.getFullYear() - b.getFullYear();
  let months = t.getMonth() - b.getMonth();
  let days = t.getDate() - b.getDate();
  if (days < 0) {
    months -= 1;
    const prevMonthLastDay = new Date(t.getFullYear(), t.getMonth(), 0).getDate();
    days += prevMonthLastDay;
  }
  if (months < 0) {
    years -= 1;
    months += 12;
  }
  if (years <= 0) {
    if (months <= 0) return `出生第 ${Math.max(1, days)} 天`;
    return `${months} 个月`;
  }
  if (months === 0) return `${years} 岁整`;
  return `${years} 岁 ${months} 个月`;
}

function recurrenceLabel(code) {
  switch (String(code || '').trim()) {
    case '1m': return '每月';
    case '3m': return '每 3 个月';
    case '6m': return '每 6 个月';
    case '12m': return '每年';
    default: return '';
  }
}

function addMonthsToDate(baseIso, monthsToAdd) {
  const dt = new Date(`${baseIso}T00:00:00`);
  if (Number.isNaN(dt.getTime())) return todayIso();
  const day = dt.getDate();
  dt.setMonth(dt.getMonth() + monthsToAdd);
  if (dt.getDate() < day) dt.setDate(0);
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function recurrenceMonths(code) {
  const m = String(code || '').match(/^(\d+)m$/);
  return m ? Number(m[1]) : 0;
}

function normalizeData(raw) {
  const profile = { ...DEFAULT_PROFILE, ...(raw?.profile || {}) };
  const tasks = Array.isArray(raw?.tasks)
    ? raw.tasks.map((t, idx) => ({
        id: String(t?.id || `task-${String(idx + 1).padStart(2, '0')}`),
        title: String(t?.title || '未命名事项').trim(),
        kind: ['一次性', '周期', '路线图', '回沪预案'].includes(t?.kind) ? t.kind : '一次性',
        category: String(t?.category || '成长日常').trim(),
        dueDate: String(t?.dueDate || '').trim(),
        recurrence: String(t?.recurrence || '').trim(),
        stage: String(t?.stage || '').trim(),
        status: t?.status === '已完成' ? '已完成' : '待办',
        lastDone: String(t?.lastDone || '').trim(),
        note: String(t?.note || '').trim(),
      }))
    : [];

  const measurements = Array.isArray(raw?.measurements)
    ? raw.measurements.map((m, idx) => ({
        id: String(m?.id || `m-${String(idx + 1).padStart(2, '0')}`),
        date: String(m?.date || '').trim(),
        heightCm: m?.heightCm === '' || m?.heightCm == null ? null : Number(m.heightCm),
        weightKg: m?.weightKg === '' || m?.weightKg == null ? null : Number(m.weightKg),
        note: String(m?.note || '').trim(),
      }))
    : [];

  const medicalRecords = Array.isArray(raw?.medicalRecords)
    ? raw.medicalRecords.map((r, idx) => ({
        id: String(r?.id || `med-${String(idx + 1).padStart(2, '0')}`),
        date: String(r?.date || '').trim(),
        type: String(r?.type || '体检').trim(),
        title: String(r?.title || '未命名记录').trim(),
        clinic: String(r?.clinic || '').trim(),
        note: String(r?.note || '').trim(),
      }))
    : [];

  const journal = Array.isArray(raw?.journal)
    ? raw.journal.map((j, idx) => ({
        id: String(j?.id || `log-${String(idx + 1).padStart(2, '0')}`),
        date: String(j?.date || '').trim(),
        type: '里程碑',
        title: String(j?.title || '未命名里程碑').trim(),
        content: String(j?.content || '').trim(),
      }))
    : [];

  const rawEdu = raw?.education && typeof raw.education === 'object' ? raw.education : {};
  const education = {
    meta: { ...DEFAULT_EDUCATION.meta, ...(rawEdu.meta && typeof rawEdu.meta === 'object' ? rawEdu.meta : {}) },
    schools: Array.isArray(rawEdu.schools)
      ? rawEdu.schools.map((s, idx) => ({
          id: String(s?.id || `sch-${String(idx + 1).padStart(2, '0')}`),
          city: String(s?.city || '新加坡').trim(),
          name: String(s?.name || '未命名学校').trim(),
          type: String(s?.type || '政府公办').trim(),
          stage: String(s?.stage || '小学 P1').trim(),
          area: String(s?.area || '').trim(),
          status: String(s?.status || '调研中').trim(),
          note: String(s?.note || '').trim(),
        }))
      : [],
  };

  return { profile, tasks, measurements, medicalRecords, journal, education };
}

function snakeToCamel(key) {
  return String(key || '').replace(/_([a-z0-9])/g, (_, ch) => ch.toUpperCase());
}

function camelToSnake(key) {
  return String(key || '').replace(/[A-Z]/g, (ch) => `_${ch.toLowerCase()}`);
}

function stateFromSqlite(db) {
  const profile = { ...DEFAULT_PROFILE };
  for (const row of queryRows(db, 'SELECT key, value FROM orbit_profile')) {
    profile[snakeToCamel(row.key)] = row.value ?? '';
  }
  const tasks = queryRows(db, 'SELECT * FROM orbit_tasks').map((r) => ({
    id: r.id,
    title: r.title,
    kind: r.mode,
    category: r.category,
    dueDate: r.target_date,
    recurrence: r.repeat_cycle,
    stage: r.stage,
    status: r.status,
    lastDone: r.last_completed,
    note: r.note,
  }));
  const measurements = queryRows(db, 'SELECT * FROM orbit_measurements').map((r) => ({
    id: r.id,
    date: r.record_date,
    heightCm: r.height_cm,
    weightKg: r.weight_kg,
    note: r.note,
  }));
  const medicalRecords = queryRows(db, 'SELECT * FROM orbit_medical').map((r) => ({
    id: r.id,
    date: r.record_date,
    type: r.record_type,
    title: r.item,
    clinic: r.clinic,
    note: r.note,
  }));
  const journal = queryRows(db, 'SELECT * FROM orbit_journal').map((r) => ({
    id: r.id,
    date: r.record_date,
    type: r.entry_type,
    title: r.title,
    content: r.content,
  }));
  const eduMeta = { ...DEFAULT_EDUCATION.meta };
  for (const row of queryRows(db, 'SELECT key, value FROM orbit_education_meta')) {
    eduMeta[snakeToCamel(row.key)] = row.value ?? '';
  }
  const schools = queryRows(db, 'SELECT * FROM orbit_schools').map((r) => ({
    id: r.id,
    city: r.city,
    name: r.name,
    type: r.school_type,
    stage: r.stage,
    area: r.area,
    status: r.status,
    note: r.note,
  }));
  return normalizeData({
    profile,
    tasks,
    measurements,
    medicalRecords,
    journal,
    education: { meta: eduMeta, schools },
  });
}

function rehydrateFromOrbitEvents() {
  if (!sqlJs) return;
  if (sqliteDb) {
    try { sqliteDb.close(); } catch {}
  }
  sqliteDb = hydrateOrbitDb(sqlJs, orbitEvents);
  state = stateFromSqlite(sqliteDb);
}

/* ---------------- 家庭回写状态与 Markdown 导出 ---------------- */
function updateSyncBadge(statusText = '') {
  const hasPat = Boolean(cachedPat);
  if (syncPill) {
    syncPill.textContent = statusText || (hasPat ? '已连 meta_family' : '未配置令牌');
    syncPill.classList.toggle('connected', hasPat);
  }
  if (tokenStatus) {
    tokenStatus.textContent = hasPat
      ? `✓ 已启用家庭回写令牌（${maskWriteToken(cachedPat)}），增改将自动同步至 meta_family（成员 ${currentMember} 分片）`
      : '未配置 meta_family 回写令牌（请前往家庭空间「账号与同步设置」配置一次，全家庭应用自动共享）';
    tokenStatus.classList.toggle('ok', hasPat);
  }
}

function sanitizeCell(val) {
  return String(val ?? '').replace(/\|/g, '／').replace(/\r?\n/g, ' ').trim();
}

function yamlStr(val) {
  const s = String(val ?? '').replace(/\r?\n/g, ' ').trim();
  if (!s) return '""';
  if (/[:#[\]{},&*!?|>'"%@`]|^-|\s$/.test(s) || /^\d/.test(s)) return JSON.stringify(s);
  return s;
}

function serializeProfileMd(p) {
  const today = todayIso();
  return [
    '---',
    `name: ${yamlStr(p.name)}`,
    `nickname: ${yamlStr(p.nickname)}`,
    `gender: ${yamlStr(p.gender || 'boy')}`,
    `birthday: ${yamlStr(p.birthday)}`,
    `birth_time: ${yamlStr(p.birthTime)}`,
    `birth_place: ${yamlStr(p.birthPlace)}`,
    `city: ${yamlStr(p.city)}`,
    `school: ${yamlStr(p.school)}`,
    `school_level: ${yamlStr(p.schoolLevel)}`,
    `enrolled_date: ${yamlStr(p.enrolledDate)}`,
    `blood_type: ${yamlStr(p.bloodType)}`,
    `allergy: ${yamlStr(p.allergy)}`,
    `medication_alert: ${yamlStr(p.medicationAlert)}`,
    `primary_clinic: ${yamlStr(p.primaryClinic)}`,
    `dental_clinic: ${yamlStr(p.dentalClinic)}`,
    `id_number: ${yamlStr(p.idNumber)}`,
    `id_expiry: ${yamlStr(p.idExpiry)}`,
    `birth_cert_number: ${yamlStr(p.birthCertNumber)}`,
    `passport_number: ${yamlStr(p.passportNumber)}`,
    `passport_expiry: ${yamlStr(p.passportExpiry)}`,
    `dp_fin: ${yamlStr(p.dpFin)}`,
    `dp_expiry: ${yamlStr(p.dpExpiry)}`,
    `pr_target_date: ${yamlStr(p.prTargetDate)}`,
    `insurance_info: ${yamlStr(p.insuranceInfo)}`,
    `school_contact: ${yamlStr(p.schoolContact)}`,
    `emergency_contact: ${yamlStr(p.emergencyContact)}`,
    `notes: ${yamlStr(p.notes)}`,
    `updated: ${today}`,
    '---',
    '',
    `# ${p.nickname || p.name || 'Little Orbit'} · 基础与健康档案`,
    '',
    '> 由 **Little Orbit**（`app_little_orbit`）基于 `meta_family` SQLite 账本导出。请通过上方 YAML Frontmatter 或手机 PWA 维护字段。',
    '',
    `- **姓名 / 小名**：${p.name || '待填'} / ${p.nickname || '待填'}`,
    `- **出生**：${p.birthday || '待填'}${p.birthTime ? ` ${p.birthTime}` : ''}${p.birthPlace ? `（${p.birthPlace}）` : ''}`,
    `- **现居与学校**：${p.city || '待填'} · ${p.school || '待填'}${p.schoolLevel ? `（${p.schoolLevel}）` : ''}`,
    `- **血型 / 过敏**：${p.bloodType || '待填'} / ${p.allergy || '无记录'}`,
    `- **用药警示**：${p.medicationAlert || '无'}`,
    `- **PR 申请目标**：${p.prTargetDate || '待定'}`,
    '',
  ].join('\n');
}

function serializeTasksMd(tasks) {
  const today = todayIso();
  const header = [
    '---',
    'title: Little Orbit 待办与成长计划',
    `updated: ${today}`,
    '---',
    '',
    '# 待办与成长计划',
    '',
    '> 由 **Little Orbit**（`app_little_orbit`）基于 `meta_family` SQLite 账本导出。形态：`一次性` / `周期` / `路线图`；周期：`1m` / `3m` / `6m` / `12m`。',
    '',
    '| ID | 事项 | 形态 | 分类 | 目标日期 | 重复周期 | 阶段 | 状态 | 上次完成 | 备注 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  const rows = tasks.map((t) =>
    `| ${sanitizeCell(t.id)} | ${sanitizeCell(t.title)} | ${sanitizeCell(t.kind)} | ${sanitizeCell(t.category)} | ${sanitizeCell(t.dueDate)} | ${sanitizeCell(t.recurrence)} | ${sanitizeCell(t.stage)} | ${sanitizeCell(t.status)} | ${sanitizeCell(t.lastDone)} | ${sanitizeCell(t.note)} |`,
  );
  return [...header, ...rows, ''].join('\n');
}

function serializeHealthMd(measurements, medicalRecords) {
  const today = todayIso();
  const sortedMeasures = [...measurements].sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const sortedMedical = [...medicalRecords].sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const lines = [
    '---',
    'title: Little Orbit 体格与医疗记录',
    `updated: ${today}`,
    '---',
    '',
    '# 体格与医疗记录',
    '',
    '> 由 **Little Orbit**（`app_little_orbit`）基于 `meta_family` SQLite 账本导出。',
    '',
    '## 体格测量',
    '',
    '| ID | 日期 | 身高(cm) | 体重(kg) | 备注 |',
    '| --- | --- | --- | --- | --- |',
    ...sortedMeasures.map((m) =>
      `| ${sanitizeCell(m.id)} | ${sanitizeCell(m.date)} | ${m.heightCm != null && Number.isFinite(m.heightCm) ? m.heightCm : ''} | ${m.weightKg != null && Number.isFinite(m.weightKg) ? m.weightKg : ''} | ${sanitizeCell(m.note)} |`,
    ),
    '',
    '## 疫苗与医疗记录',
    '',
    '| ID | 日期 | 类型 | 项目 | 机构/诊所 | 备注 |',
    '| --- | --- | --- | --- | --- | --- |',
    ...sortedMedical.map((r) =>
      `| ${sanitizeCell(r.id)} | ${sanitizeCell(r.date)} | ${sanitizeCell(r.type)} | ${sanitizeCell(r.title)} | ${sanitizeCell(r.clinic)} | ${sanitizeCell(r.note)} |`,
    ),
    '',
  ];
  return lines.join('\n');
}

function serializeJournalMd(journal) {
  const today = todayIso();
  const sorted = [...journal].sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const header = [
    '---',
    'title: Little Orbit 成长里程碑',
    `updated: ${today}`,
    '---',
    '',
    '# 成长里程碑日志',
    '',
    '> 由 **Little Orbit**（`app_little_orbit`）基于 `meta_family` SQLite 账本导出。仅记录关键成长里程碑事件。',
    '',
    '| ID | 日期 | 类型 | 标题 | 内容 |',
    '| --- | --- | --- | --- | --- |',
  ];
  const rows = sorted.map((j) =>
    `| ${sanitizeCell(j.id)} | ${sanitizeCell(j.date)} | 里程碑 | ${sanitizeCell(j.title)} | ${sanitizeCell(j.content)} |`,
  );
  return [...header, ...rows, ''].join('\n');
}

function serializeEducationMd(edu) {
  const today = todayIso();
  const m = edu?.meta || DEFAULT_EDUCATION.meta;
  const schools = Array.isArray(edu?.schools) ? edu.schools : [];
  const header = [
    '---',
    'title: Little Orbit 教育与双城升学',
    `sg_identity_status: ${yamlStr(m.sgIdentityStatus)}`,
    `sg_p1_strategy: ${yamlStr(m.sgP1Strategy)}`,
    `sg_intl_budget: ${yamlStr(m.sgIntlBudget)}`,
    `sh_hukou_status: ${yamlStr(m.shHukouStatus)}`,
    `sh_district_school: ${yamlStr(m.shDistrictSchool)}`,
    `sh_lease_expiry: ${yamlStr(m.shLeaseExpiry)}`,
    `updated: ${today}`,
    '---',
    '',
    '# 教育与双城升学档案',
    '',
    '> 由 **Little Orbit**（`app_little_orbit`）基于 `meta_family` SQLite 账本导出。上方 YAML 记录留新/回沪核心策略与户籍租约状态，下方表格记录新加坡与上海目标学校及考察笔记。',
    '',
    '## 目标学校与考察清单',
    '',
    '| ID | 城市 | 学校名称 | 类型 | 阶段 | 区域/距离 | 状态 | 备注 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  const rows = schools.map((s) =>
    `| ${sanitizeCell(s.id)} | ${sanitizeCell(s.city)} | ${sanitizeCell(s.name)} | ${sanitizeCell(s.type)} | ${sanitizeCell(s.stage)} | ${sanitizeCell(s.area)} | ${sanitizeCell(s.status)} | ${sanitizeCell(s.note)} |`,
  );
  return [...header, ...rows, ''].join('\n');
}

function serializeByKey(fileKey) {
  if (fileKey === 'profile') return { name: 'profile.md', content: serializeProfileMd(state.profile) };
  if (fileKey === 'tasks') return { name: 'tasks.md', content: serializeTasksMd(state.tasks) };
  if (fileKey === 'health') return { name: 'health.md', content: serializeHealthMd(state.measurements, state.medicalRecords) };
  if (fileKey === 'education') return { name: 'education.md', content: serializeEducationMd(state.education) };
  return { name: 'journal.md', content: serializeJournalMd(state.journal) };
}

function diffTableEvents(entity, prevList, nextList, toRowData, nowIso) {
  const events = [];
  const prevMap = new Map(prevList.map((r) => [r.id, toRowData(r)]));
  const nextMap = new Map(nextList.map((r) => [r.id, toRowData(r)]));

  for (const [id, data] of nextMap.entries()) {
    const prev = prevMap.get(id);
    if (!prev || JSON.stringify(prev) !== JSON.stringify(data)) {
      events.push({ entity, id, op: 'upsert', updated_at: nowIso, updated_by: currentMember, data });
    }
  }
  for (const id of prevMap.keys()) {
    if (!nextMap.has(id)) {
      events.push({ entity, id, op: 'delete', updated_at: nowIso, updated_by: currentMember });
    }
  }
  return events;
}

function diffKeyValueEvents(entity, prevObj, nextObj, nowIso) {
  const events = [];
  const keys = new Set([...Object.keys(prevObj || {}), ...Object.keys(nextObj || {})]);
  for (const camelKey of keys) {
    const prevVal = String(prevObj?.[camelKey] ?? '');
    const nextVal = String(nextObj?.[camelKey] ?? '');
    if (prevVal !== nextVal) {
      events.push({
        entity,
        id: camelToSnake(camelKey),
        op: 'upsert',
        updated_at: nowIso,
        updated_by: currentMember,
        data: { value: nextVal },
      });
    }
  }
  return events;
}

function collectDomainDiffEvents(fileKeys) {
  const prev = sqliteDb ? stateFromSqlite(sqliteDb) : normalizeData({});
  const nowIso = new Date().toISOString();
  const events = [];
  const keys = new Set(Array.isArray(fileKeys) ? fileKeys : [fileKeys]);

  if (keys.has('profile')) {
    events.push(...diffKeyValueEvents('profile', prev.profile, state.profile, nowIso));
  }
  if (keys.has('tasks')) {
    events.push(...diffTableEvents('task', prev.tasks, state.tasks, (t) => ({
      title: t.title || '',
      mode: t.kind || '一次性',
      category: t.category || '',
      target_date: t.dueDate || '',
      repeat_cycle: t.recurrence || '',
      stage: t.stage || '',
      status: t.status || '待办',
      last_completed: t.lastDone || '',
      note: t.note || '',
    }), nowIso));
  }
  if (keys.has('health')) {
    events.push(...diffTableEvents('measurement', prev.measurements, state.measurements, (m) => ({
      record_date: m.date || '',
      height_cm: m.heightCm === '' || m.heightCm == null ? null : Number(m.heightCm),
      weight_kg: m.weightKg === '' || m.weightKg == null ? null : Number(m.weightKg),
      note: m.note || '',
    }), nowIso));
    events.push(...diffTableEvents('medical', prev.medicalRecords, state.medicalRecords, (r) => ({
      record_date: r.date || '',
      record_type: r.type || '',
      item: r.title || '',
      clinic: r.clinic || '',
      note: r.note || '',
    }), nowIso));
  }
  if (keys.has('journal')) {
    events.push(...diffTableEvents('journal', prev.journal, state.journal, (j) => ({
      record_date: j.date || '',
      entry_type: j.type || '里程碑',
      title: j.title || '',
      content: j.content || '',
    }), nowIso));
  }
  if (keys.has('education')) {
    events.push(...diffKeyValueEvents('education_meta', prev.education.meta, state.education.meta, nowIso));
    events.push(...diffTableEvents('school', prev.education.schools, state.education.schools, (s) => ({
      city: s.city || '',
      name: s.name || '',
      school_type: s.type || '',
      stage: s.stage || '',
      area: s.area || '',
      status: s.status || '',
      note: s.note || '',
    }), nowIso));
  }
  return events;
}

async function flushSyncQueue({ silent = false } = {}) {
  if (!familyStore || !pendingOrbitEvents.length) return;
  if (syncInFlight) {
    syncQueued = true;
    return;
  }
  syncInFlight = true;
  const batch = pendingOrbitEvents.splice(0, pendingOrbitEvents.length);
  updateSyncBadge('同步中…');
  if (!silent) showToast('正在同步到 meta_family…');
  try {
    const shardPath = `little_orbit/events/orbit.${currentMember}.jsonl`;
    await familyStore.upsertShardEvents(
      shardPath,
      batch,
      `chore(little-orbit): ${currentMember} sync ${batch.length} event(s)`,
      (r) => `${r.entity}:${r.id}`,
    );
    updateSyncBadge('已连 meta_family');
    if (!silent) showToast('已同步到 meta_family', 'ok');
  } catch (err) {
    pendingOrbitEvents.unshift(...batch);
    updateSyncBadge('同步失败');
    showToast(err?.message || '同步到 meta_family 失败，请点击同步重试', 'error');
  } finally {
    syncInFlight = false;
    if (syncQueued || pendingOrbitEvents.length) {
      syncQueued = false;
      flushSyncQueue({ silent: true });
    }
  }
}

async function loadFromCacheFirst() {
  if (!familyStore) return false;
  const cached = await familyStore.readCachedPrefix('little_orbit/events/');
  if (!cached.length) return false;
  try {
    const evs = [];
    for (const f of cached) {
      if (f.path.endsWith('.jsonl')) evs.push(...parseJsonl(f.text, f.path));
    }
    orbitEvents = evs;
    rehydrateFromOrbitEvents();
    return true;
  } catch {
    return false;
  }
}

async function syncFromRemote({ silent = false } = {}) {
  if (!familyStore) return;
  updateSyncBadge('拉取中…');
  try {
    orbitEvents = await familyStore.loadDomainShards('little_orbit/events');
    rehydrateFromOrbitEvents();
    renderAll();
    updateSyncBadge('已连 meta_family');
    if (!silent) showToast('已从 meta_family 拉取最新成长档案', 'ok');
  } catch (err) {
    updateSyncBadge('拉取失败');
    if (!silent) showToast(err?.message || '拉取成长档案失败', 'error');
  }
}

function persistAndSync(fileKeys, toastMsg = '', toastAction = null) {
  const newEvents = collectDomainDiffEvents(fileKeys);
  if (newEvents.length) {
    orbitEvents.push(...newEvents);
    pendingOrbitEvents.push(...newEvents);
    rehydrateFromOrbitEvents();
  }
  renderAll();
  if (familyStore && pendingOrbitEvents.length) {
    if (toastAction && toastMsg) {
      showToast(toastMsg, 'ok', toastAction);
      flushSyncQueue({ silent: true });
    } else {
      flushSyncQueue();
    }
  } else if (toastMsg) {
    showToast(toastMsg, 'ok', toastAction);
  }
}

/* ---------------- 任务分类与证件预警 ---------------- */
function classifyTask(task) {
  if (task.status === '已完成') return { bucket: 'done', days: null, priority: 99 };
  const days = daysUntil(task.dueDate);
  if (task.kind === '回沪预案') return { bucket: 'return-sh', days, priority: 5 };
  if (days != null && days < 0) return { bucket: 'overdue', days, priority: 1 };
  if (task.kind === '路线图' && (days == null || days > 120)) return { bucket: 'roadmap', days, priority: 4 };
  if (days == null || days <= 45) return { bucket: 'soon', days, priority: 2 };
  return { bucket: 'upcoming', days, priority: 3 };
}

function getDocumentWarnings() {
  const warnings = [];
  const check = (label, expiry, actionLabel = '续签') => {
    if (!expiry) return;
    const d = daysUntil(expiry);
    if (d == null) return;
    if (d <= 180) {
      warnings.push({
        label,
        expiry,
        days: d,
        level: d <= 60 ? 'is-medical' : 'is-warn',
        text: d < 0 ? `${label}已于 ${expiry} 过期（逾期 ${Math.abs(d)} 天）` : `${label}将于 ${expiry} 到期（剩余 ${d} 天，建议提前半年办理${actionLabel}）`,
      });
    }
  };
  check('中国居民身份证', state.profile.idExpiry, '换发');
  check('中国护照', state.profile.passportExpiry, '换发');
  check('新加坡 DP / 准证', state.profile.dpExpiry, '续签');
  return warnings;
}

/* ---------------- 视图 1：总览 ---------------- */
function renderOverview() {
  const p = state.profile;
  const ageStr = formatAgeLabel(p.birthday);
  const openTasks = state.tasks.filter((t) => t.status !== '已完成' && t.kind !== '回沪预案');
  const classified = openTasks.map((t) => ({ task: t, meta: classifyTask(t) }));
  const overdueCount = classified.filter((x) => x.meta.bucket === 'overdue').length;
  const soonCount = classified.filter((x) => x.meta.bucket === 'soon').length;
  const urgentCount = overdueCount + soonCount;

  const badge = document.getElementById('urgentTaskBadge');
  if (badge) {
    badge.textContent = String(urgentCount);
    badge.classList.toggle('hidden', urgentCount === 0);
  }

  const vMatrix = evaluateVaccinationMatrix(state.medicalRecords, p.birthday);
  const vDoneCount = vMatrix.filter((v) => v.status === 'done').length;
  const vSgActionCount = vMatrix.filter((v) => v.status === 'action-sg').length;
  const vShActionCount = vMatrix.filter((v) => v.status === 'action-sh').length;
  const vBadge = document.getElementById('vaccineActionBadge');
  if (vBadge) {
    vBadge.textContent = String(vSgActionCount);
    vBadge.classList.toggle('hidden', vSgActionCount === 0);
  }

  const hero = document.getElementById('overviewHero');
  const displayName = p.nickname ? `${p.nickname}${p.name ? ` · ${p.name}` : ''}` : (p.name || 'Little Orbit');
  const metaParts = [
    p.birthday ? `生日 ${p.birthday}` : '',
    p.school ? `${p.school}${p.schoolLevel ? ` (${p.schoolLevel})` : ''}` : '',
    p.city || '',
    p.prTargetDate ? `PR 目标 ${p.prTargetDate}` : '',
  ].filter(Boolean);

  hero.innerHTML = `
    <div class="hero-main">
      <span class="hero-kicker">${escapeHtml(ageStr || '成长轨迹看板')}</span>
      <h1 class="hero-name">${escapeHtml(displayName)}</h1>
      <div class="hero-meta">${metaParts.map((m) => `<span>${escapeHtml(m)}</span>`).join('')}</div>
    </div>
    <div class="hero-kpis">
      <div class="kpi-box">
        <span class="kpi-label">逾期 / 近期</span>
        <span class="kpi-val ${overdueCount > 0 ? 'is-error' : soonCount > 0 ? 'is-warn' : 'is-accent'}">${overdueCount} / ${soonCount}</span>
      </div>
      <div class="kpi-box">
        <span class="kpi-label">新待补 / 沪待补</span>
        <span class="kpi-val ${vSgActionCount > 0 ? 'is-warn' : 'is-accent'}">${vSgActionCount} / ${vShActionCount}</span>
      </div>
      <div class="kpi-box">
        <span class="kpi-label">疫苗已完成</span>
        <span class="kpi-val is-accent">${vDoneCount} 类</span>
      </div>
    </div>
  `;

  const alertEl = document.getElementById('overviewAlertBanner');
  if (p.medicationAlert || p.bloodType) {
    const parts = [];
    if (p.bloodType) parts.push(`血型：${p.bloodType}`);
    if (p.medicationAlert) parts.push(`用药警示：${p.medicationAlert}`);
    alertEl.innerHTML = `
      <div class="alert-banner is-medical" role="note">
        <div><strong>医疗速查</strong> · ${escapeHtml(parts.join(' ｜ '))}</div>
      </div>
    `;
  } else {
    alertEl.innerHTML = '';
  }

  const docWarnEl = document.getElementById('overviewDocWarnings');
  docWarnEl.innerHTML = getDocumentWarnings()
    .map((w) => `<div class="alert-banner ${w.level}" role="note"><div><strong>证件预警</strong> · ${escapeHtml(w.text)}</div></div>`)
    .join('');

  const topTasks = classified
    .sort((a, b) => {
      if (a.meta.priority !== b.meta.priority) return a.meta.priority - b.meta.priority;
      return (a.meta.days ?? 99999) - (b.meta.days ?? 99999);
    })
    .slice(0, 5);

  const overviewTaskList = document.getElementById('overviewTaskList');
  if (topTasks.length === 0) {
    overviewTaskList.innerHTML = '<div class="empty-state">当前没有待办事项，点击右上角「+ 待办」添加。</div>';
  } else {
    overviewTaskList.innerHTML = topTasks.map(({ task, meta }) => renderTaskCardHtml(task, meta, true)).join('');
  }

  const sortedM = [...state.measurements].sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const latestHeightM = sortedM.find((m) => m.heightCm != null) || null;
  const latestWeightM = sortedM.find((m) => m.weightKg != null) || null;
  const hMonths = latestHeightM ? ageInMonths(p.birthday, latestHeightM.date) : null;
  const wMonths = latestWeightM ? ageInMonths(p.birthday, latestWeightM.date) : null;
  const hPct = latestHeightM ? describePercentile('height', hMonths, latestHeightM.heightCm) : '待测量';
  const wPct = latestWeightM ? describePercentile('weight', wMonths, latestWeightM.weightKg) : '待测量';
  const sgActionVaccines = vMatrix.filter((v) => v.status === 'action-sg').map((v) => v.name.replace(/\s*\(.+\)/, ''));
  const shActionVaccines = vMatrix.filter((v) => v.status === 'action-sh').map((v) => v.name.replace(/\s*\(.+\)/, ''));

  document.getElementById('overviewHealthBody').innerHTML = `
    <div class="health-snapshot-grid">
      <div class="stat-tile">
        <div class="stat-tile-label">最近身高${latestHeightM ? `（${escapeHtml(latestHeightM.date)}）` : ''}</div>
        <div class="stat-tile-value">${latestHeightM ? `${escapeHtml(latestHeightM.heightCm)} cm` : '—'}</div>
        <div class="stat-tile-sub">${escapeHtml(hPct)}</div>
      </div>
      <div class="stat-tile">
        <div class="stat-tile-label">最近体重${latestWeightM ? `（${escapeHtml(latestWeightM.date)}）` : ''}</div>
        <div class="stat-tile-value">${latestWeightM ? `${escapeHtml(latestWeightM.weightKg)} kg` : '—'}</div>
        <div class="stat-tile-sub">${escapeHtml(wPct)}</div>
      </div>
    </div>
    <div class="mini-info-list">
      <div class="mini-info-row">
        <span>新加坡 NCIS 待补</span>
        <span>${sgActionVaccines.length ? escapeHtml(sgActionVaccines.join('、')) : '全部完成 ✓'}</span>
      </div>
      <div class="mini-info-row">
        <span>仅上海入学要求</span>
        <span>${shActionVaccines.length ? escapeHtml(shActionVaccines.join('、')) : '无待补项 ✓'}</span>
      </div>
      <div class="mini-info-row">
        <span>已登记接种 / 医疗</span>
        <span>${state.medicalRecords.length} 条记录</span>
      </div>
    </div>
  `;

  const recentLogs = [...state.journal].sort((a, b) => String(b.date).localeCompare(String(a.date))).slice(0, 3);
  const overviewJournalList = document.getElementById('overviewJournalList');
  if (recentLogs.length === 0) {
    overviewJournalList.innerHTML = '<div class="empty-state">还没有成长里程碑，记下第一条重要事件吧。</div>';
  } else {
    overviewJournalList.innerHTML = recentLogs.map((j) => renderJournalCardHtml(j, true)).join('');
  }
}

/* ---------------- 视图 2：个人档案（含独立证件卡包） ---------------- */
function renderDocCard({ title, badgeText, badgeCls = 'badge-neutral', number, metaLeft = '', metaRight = '', cardCls = '' }) {
  const hasNum = Boolean(number);
  return `
    <article class="doc-card ${cardCls}">
      <div class="doc-card-head">
        <h3 class="doc-card-title">${escapeHtml(title)}</h3>
        ${badgeText ? `<span class="badge ${badgeCls}">${escapeHtml(badgeText)}</span>` : ''}
      </div>
      <div class="doc-number-row">
        <span class="doc-number${hasNum ? '' : ' is-empty'}">${escapeHtml(hasNum ? number : '待补充')}</span>
        ${hasNum ? `<button type="button" class="copy-btn" data-copy-text="${escapeHtml(number)}" data-copy-label="${escapeHtml(title)}">复制</button>` : ''}
      </div>
      ${(metaLeft || metaRight) ? `<div class="doc-meta-row"><span>${escapeHtml(metaLeft)}</span><span>${escapeHtml(metaRight)}</span></div>` : ''}
    </article>
  `;
}

function renderProfileView() {
  const p = state.profile;
  const idDays = daysUntil(p.idExpiry);
  const passportDays = daysUntil(p.passportExpiry);
  const dpDays = daysUntil(p.dpExpiry);

  const expiryMeta = (expiry, days) => {
    if (!expiry) return { badge: '未填到期日', cls: 'badge-neutral', cardCls: '', text: '建议填写到期日以开启 6 个月预警' };
    if (days != null && days <= 60) return { badge: formatCountdown(days, expiry), cls: 'badge-error', cardCls: 'is-error', text: `到期日 ${expiry}` };
    if (days != null && days <= 180) return { badge: formatCountdown(days, expiry), cls: 'badge-warn', cardCls: 'is-warn', text: `到期日 ${expiry}` };
    return { badge: '有效', cls: 'badge-ok', cardCls: '', text: `到期日 ${expiry}（${formatCountdown(days, expiry)}）` };
  };

  const idInfo = expiryMeta(p.idExpiry, idDays);
  const passInfo = expiryMeta(p.passportExpiry, passportDays);
  const dpInfo = expiryMeta(p.dpExpiry, dpDays);

  document.getElementById('profileDocsGrid').innerHTML = [
    renderDocCard({
      title: '中国居民身份证',
      badgeText: idInfo.badge,
      badgeCls: idInfo.cls,
      cardCls: idInfo.cardCls,
      number: p.idNumber,
      metaLeft: idInfo.text,
      metaRight: '提前 6 个月换发',
    }),
    renderDocCard({
      title: '出生医学证明',
      badgeText: p.birthCertNumber ? '已建档' : '待填',
      badgeCls: p.birthCertNumber ? 'badge-teal' : 'badge-neutral',
      number: p.birthCertNumber,
      metaLeft: p.birthPlace || '',
      metaRight: p.birthTime ? `出生时间 ${p.birthTime}` : '',
    }),
    renderDocCard({
      title: '中国护照',
      badgeText: passInfo.badge,
      badgeCls: passInfo.cls,
      cardCls: passInfo.cardCls,
      number: p.passportNumber,
      metaLeft: passInfo.text,
      metaRight: '提前 6 个月换发',
    }),
    renderDocCard({
      title: '新加坡准证 (DP / PR)',
      badgeText: dpInfo.badge,
      badgeCls: dpInfo.cls,
      cardCls: dpInfo.cardCls,
      number: p.dpFin,
      metaLeft: dpInfo.text,
      metaRight: '提前 6 个月续签',
    }),
  ].join('');

  const kvRow = (key, val, cls = '') =>
    `<div class="kv-row"><span class="kv-key">${escapeHtml(key)}</span><span class="kv-val ${val ? cls : 'is-empty'}">${escapeHtml(val || '待补充')}</span></div>`;

  document.getElementById('basicProfileCard').innerHTML = `
    <div class="kv-list">
      ${kvRow('姓名 / 小名', [p.name, p.nickname].filter(Boolean).join(' · '))}
      ${kvRow('当前年龄', formatAgeLabel(p.birthday))}
      ${kvRow('出生日期与时间', [p.birthday, p.birthTime].filter(Boolean).join(' '))}
      ${kvRow('出生地点', p.birthPlace)}
      ${kvRow('现居地', p.city)}
      ${kvRow('幼儿园 / 学校', [p.school, p.schoolLevel].filter(Boolean).join(' · '))}
      ${kvRow('入园日期', p.enrolledDate)}
      ${p.notes ? kvRow('其他备注', p.notes) : ''}
    </div>
  `;

  document.getElementById('medicalProfileCard').innerHTML = `
    <div class="kv-list">
      ${kvRow('血型', p.bloodType)}
      ${kvRow('已知过敏史', p.allergy)}
      ${kvRow('重要用药警示', p.medicationAlert, 'is-alert')}
      ${kvRow('常去社区诊所 / 儿科', p.primaryClinic)}
      ${kvRow('牙科 / 眼科诊所', p.dentalClinic)}
    </div>
  `;

  document.getElementById('contactProfileCard').innerHTML = `
    <div class="kv-list">
      ${kvRow('医疗 / 住院保险信息', p.insuranceInfo)}
      ${kvRow('幼儿园 / 老师联系方式', p.schoolContact)}
      ${kvRow('紧急联系人', p.emergencyContact)}
    </div>
  `;
}

/* ---------------- 视图 3：身高体重 ---------------- */
function renderGrowthView() {
  const p = state.profile;
  const sortedDesc = [...state.measurements].sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const latestHeightM = sortedDesc.find((m) => m.heightCm != null) || null;
  const latestWeightM = sortedDesc.find((m) => m.weightKg != null) || null;
  const hMonths = latestHeightM ? ageInMonths(p.birthday, latestHeightM.date) : null;
  const wMonths = latestWeightM ? ageInMonths(p.birthday, latestWeightM.date) : null;

  document.getElementById('growthLatestTiles').innerHTML = `
    <div class="stat-tile">
      <div class="stat-tile-label">最新身高${latestHeightM ? `（${escapeHtml(latestHeightM.date)}）` : ''}</div>
      <div class="stat-tile-value">${latestHeightM ? `${escapeHtml(latestHeightM.heightCm)} cm` : '—'}</div>
      <div class="stat-tile-sub">${escapeHtml(latestHeightM ? describePercentile('height', hMonths, latestHeightM.heightCm) : '待测量')}</div>
    </div>
    <div class="stat-tile">
      <div class="stat-tile-label">最新体重${latestWeightM ? `（${escapeHtml(latestWeightM.date)}）` : ''}</div>
      <div class="stat-tile-value">${latestWeightM ? `${escapeHtml(latestWeightM.weightKg)} kg` : '—'}</div>
      <div class="stat-tile-sub">${escapeHtml(latestWeightM ? describePercentile('weight', wMonths, latestWeightM.weightKg) : '待测量')}</div>
    </div>
    <div class="stat-tile">
      <div class="stat-tile-label">体格测量累计</div>
      <div class="stat-tile-value">${state.measurements.length} 次</div>
      <div class="stat-tile-sub">${sortedDesc.length ? `最早记录 ${escapeHtml(sortedDesc[sortedDesc.length - 1].date)}` : '支持补录历史日期'}</div>
    </div>
  `;

  document.querySelectorAll('[data-chart-metric]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.chartMetric === chartMetric);
  });

  document.getElementById('growthChartWrap').innerHTML = renderGrowthChartSvg({
    metric: chartMetric,
    birthday: p.birthday || '',
    measurements: state.measurements,
  });

  const isWeight = chartMetric === 'weight';
  const latestForMetric = isWeight ? latestWeightM : latestHeightM;
  const chartSummary = document.getElementById('chartSummaryText');
  if (latestForMetric) {
    const months = ageInMonths(p.birthday, latestForMetric.date);
    const val = isWeight ? latestForMetric.weightKg : latestForMetric.heightCm;
    const unit = isWeight ? 'kg' : 'cm';
    const pct = describePercentile(chartMetric, months, val);
    chartSummary.textContent = `最新${isWeight ? '体重' : '身高'}（${latestForMetric.date} · ${formatAgeLabel(p.birthday, latestForMetric.date)}）：${val} ${unit} · ${pct}`;
  } else {
    chartSummary.textContent = `暂无${isWeight ? '体重' : '身高'}记录，点击「+ 记录身高体重」开始绘制曲线`;
  }

  document.getElementById('measureCountSub').textContent = `共 ${sortedDesc.length} 条记录，按日期倒序排列`;

  const mWrap = document.getElementById('measurementsList');
  if (sortedDesc.length === 0) {
    mWrap.innerHTML = '<div class="empty-state">尚未记录身高体重，支持随时按历史日期补录。</div>';
  } else {
    mWrap.innerHTML = `
      <div class="data-table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>测量日期</th>
              <th>当时年龄</th>
              <th>身高 (cm)</th>
              <th>体重 (kg)</th>
              <th>备注</th>
              <th class="actions-col">操作</th>
            </tr>
          </thead>
          <tbody>
            ${sortedDesc
              .map(
                (m) => `
              <tr>
                <td class="mono">${escapeHtml(m.date)}</td>
                <td>${escapeHtml(formatAgeLabel(p.birthday, m.date) || '—')}</td>
                <td class="mono">${m.heightCm != null ? escapeHtml(m.heightCm) : '—'}</td>
                <td class="mono">${m.weightKg != null ? escapeHtml(m.weightKg) : '—'}</td>
                <td>${escapeHtml(m.note || '—')}</td>
                <td class="actions-col"><button type="button" class="btn-ghost btn-xs" data-edit-measure="${escapeHtml(m.id)}">编辑</button></td>
              </tr>
            `,
              )
              .join('')}
          </tbody>
        </table>
      </div>
    `;
  }
}

/* ---------------- 视图 4：疫苗接种与医疗记录 ---------------- */
function renderVaccinesView() {
  const p = state.profile;
  const matrix = evaluateVaccinationMatrix(state.medicalRecords, p.birthday);
  const doneCount = matrix.filter((x) => x.status === 'done').length;
  const sgActionCount = matrix.filter((x) => x.status === 'action-sg').length;
  const shActionCount = matrix.filter((x) => x.status === 'action-sh').length;
  const upcomingCount = matrix.filter((x) => x.status === 'upcoming').length;

  document.getElementById('vaccineSummaryText').textContent =
    `新加坡 NCIS 待补 ${sgActionCount} 类 · 仅上海入学要求 ${shActionCount} 类 · 远期加强 ${upcomingCount} 类 · 已完成 ${doneCount} 类。`;

  const vFilters = [
    { key: 'all', label: `全部 (${matrix.length})` },
    { key: 'action-sg', label: `新加坡待补 (${sgActionCount})` },
    { key: 'action-sh', label: `仅上海要求 (${shActionCount})` },
    { key: 'upcoming', label: `远期加强 (${upcomingCount})` },
    { key: 'done', label: `已完成 (${doneCount})` },
  ];
  document.getElementById('vaccineStatusFilters').innerHTML = vFilters
    .map(
      (f) => `<button type="button" class="filter-chip${vaccineStatusFilter === f.key ? ' active' : ''}" data-vaccine-filter="${f.key}">${escapeHtml(f.label)}</button>`,
    )
    .join('');

  const visibleMatrix = matrix
    .filter((item) => {
      if (vaccineStatusFilter === 'all') return true;
      return item.status === vaccineStatusFilter;
    })
    .sort((a, b) => {
      const order = { 'action-sg': 0, 'action-sh': 1, upcoming: 2, done: 3 };
      return order[a.status] - order[b.status];
    });

  const matrixEl = document.getElementById('vaccineMatrixGrid');
  if (visibleMatrix.length === 0) {
    matrixEl.innerHTML = '<div class="empty-state">当前筛选下没有疫苗项目。</div>';
  } else {
    matrixEl.innerHTML = visibleMatrix
      .map((item) => {
        const cardCls =
          item.status === 'done'
            ? 'is-done'
            : item.status === 'action-sg'
              ? 'is-action'
              : item.status === 'action-sh'
                ? 'is-action-sh'
                : 'is-upcoming';
        const statusBadge =
          item.status === 'done'
            ? '<span class="badge badge-ok">✓ 已完成</span>'
            : item.status === 'action-sg'
              ? '<span class="badge badge-warn">新加坡 NCIS 待补</span>'
              : item.status === 'action-sh'
                ? '<span class="badge badge-info">仅上海入学要求</span>'
                : '<span class="badge badge-teal">远期加强</span>';

        return `
          <article class="vaccine-card ${cardCls}">
            <div class="vaccine-card-top">
              <h3 class="vaccine-name">${escapeHtml(item.name)}</h3>
              ${statusBadge}
            </div>
            <div class="vaccine-rules">
              <div><span class="vaccine-rule-tag">新加坡：</span>${escapeHtml(item.sgRule)}</div>
              <div><span class="vaccine-rule-tag">上海：</span>${escapeHtml(item.shRule)}</div>
            </div>
            <p class="vaccine-next-hint">${escapeHtml(item.nextHint)}</p>
            <div class="vaccine-card-foot">
              <span>已打 ${escapeHtml(item.progress)}${item.lastDate ? ` · 最近 ${escapeHtml(item.lastDate)}` : ''}</span>
              ${item.status !== 'done' ? `<button type="button" class="btn-ghost btn-xs" data-log-vaccine="${escapeHtml(item.presetTitle)}">+ 记一针</button>` : ''}
            </div>
          </article>
        `;
      })
      .join('');
  }

  // Medical records detail table
  const mTypes = [
    { key: '', label: '全部' },
    { key: '疫苗接种', label: '疫苗接种' },
    { key: '体检', label: '常规体检' },
    { key: '牙科', label: '牙科' },
    { key: '视力', label: '视力' },
    { key: '就诊用药', label: '就诊用药' },
  ];
  document.getElementById('medicalTypeFilters').innerHTML = mTypes
    .map(
      (t) => `<button type="button" class="filter-chip${medicalTypeFilter === t.key ? ' active' : ''}" data-medical-filter="${escapeHtml(t.key)}">${escapeHtml(t.label)}</button>`,
    )
    .join('');

  const q = medicalSearch.trim().toLowerCase();
  const sortedMed = [...state.medicalRecords]
    .sort((a, b) => String(b.date).localeCompare(String(a.date)))
    .filter((r) => {
      if (medicalTypeFilter && r.type !== medicalTypeFilter) return false;
      if (!q) return true;
      return [r.date, r.type, r.title, r.clinic, r.note].join(' ').toLowerCase().includes(q);
    });

  document.getElementById('medicalRecordsCount').textContent = `当前显示 ${sortedMed.length} / 共 ${state.medicalRecords.length} 条疫苗与医疗记录`;

  const medWrap = document.getElementById('medicalRecordsList');
  if (sortedMed.length === 0) {
    medWrap.innerHTML = '<div class="empty-state">没有匹配的疫苗或医疗记录。</div>';
  } else {
    medWrap.innerHTML = `
      <div class="data-table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>日期</th>
              <th>类型</th>
              <th>项目</th>
              <th>机构 / 诊所</th>
              <th>备注 / 批号</th>
              <th class="actions-col">操作</th>
            </tr>
          </thead>
          <tbody>
            ${sortedMed
              .map(
                (r) => `
              <tr>
                <td class="mono">${escapeHtml(r.date)}</td>
                <td><span class="badge ${r.type === '疫苗接种' ? 'badge-teal' : 'badge-neutral'}">${escapeHtml(r.type)}</span></td>
                <td><strong>${escapeHtml(r.title)}</strong></td>
                <td>${escapeHtml(r.clinic || '—')}</td>
                <td>${escapeHtml(r.note || '—')}</td>
                <td class="actions-col"><button type="button" class="btn-ghost btn-xs" data-edit-medical="${escapeHtml(r.id)}">编辑</button></td>
              </tr>
            `,
              )
              .join('')}
          </tbody>
        </table>
      </div>
    `;
  }
}

/* ---------------- 视图 5：教育升学（新加坡 × 上海双城时间表与决策） ---------------- */
function renderEducationView() {
  const p = state.profile;
  const edu = state.education || { meta: { ...DEFAULT_EDUCATION.meta }, schools: [] };
  const m = edu.meta || DEFAULT_EDUCATION.meta;
  const milestones = computeEducationMilestones(p.birthday);
  const sgP1Days = daysUntil(milestones.sgP1RegTarget);
  const shP1Days = daysUntil(milestones.shP1RegTarget);

  const curSchool = p.school ? `${p.school}${p.schoolLevel ? ` · ${p.schoolLevel}` : ''}` : '待在个人档案填写';
  const idText = m.sgIdentityStatus || (p.prTargetDate ? `当前 DP（PR 目标 ${p.prTargetDate}）` : '待填写');
  const shFallback = m.shHukouStatus || '待填写产证与户口状态';
  const shLeaseSub = m.shLeaseExpiry ? `租约到期：${m.shLeaseExpiry}（回沪需提前 3–6 个月通知腾退）` : (m.shDistrictSchool ? `对口关注：${m.shDistrictSchool}` : '可在右上角补充对口校与租约到期日');

  const summaryEl = document.getElementById('eduSummaryRow');
  if (summaryEl) {
    summaryEl.innerHTML = `
      <div class="edu-stat-card">
        <span class="edu-stat-label">当前在读与身份</span>
        <span class="edu-stat-val">${escapeHtml(curSchool)}</span>
        <span class="edu-stat-sub">${escapeHtml(idText)}</span>
      </div>
      <div class="edu-stat-card">
        <span class="edu-stat-label">新加坡 P1 报名窗口</span>
        <span class="edu-stat-val is-accent">${escapeHtml(milestones.sgP1RegTarget)}（${escapeHtml(formatCountdown(sgP1Days, milestones.sgP1RegTarget))}）</span>
        <span class="edu-stat-sub">${milestones.sgP1EntryYear}-01 正式入读小一（P1）</span>
      </div>
      <div class="edu-stat-card">
        <span class="edu-stat-label">上海幼升小登记死线</span>
        <span class="edu-stat-val is-warn">${escapeHtml(milestones.shP1RegTarget)}（${escapeHtml(formatCountdown(shP1Days, milestones.shP1RegTarget))}）</span>
        <span class="edu-stat-sub">${milestones.shP1Year}-09 入学${milestones.hasBufferMonths ? ` · 比新加坡 P1 晚 ${milestones.hasBufferMonths} 个月` : ''}</span>
      </div>
      <div class="edu-stat-card">
        <span class="edu-stat-label">上海回沪退路底气</span>
        <span class="edu-stat-val">${escapeHtml(shFallback)}</span>
        <span class="edu-stat-sub">${escapeHtml(shLeaseSub)}</span>
      </div>
    `;
  }

  const lights = buildDecisionLights(milestones, p, m);
  const decisionEl = document.getElementById('eduDecisionGrid');
  if (decisionEl) {
    decisionEl.innerHTML = lights
      .map(
        (card) => `
      <article class="decision-card is-${escapeHtml(card.level)}">
        <div class="decision-badge">${escapeHtml(card.badge)}</div>
        <h3 class="decision-title">${escapeHtml(card.title)}</h3>
        <div class="decision-subhead">判定条件</div>
        <ul class="decision-list">
          ${card.conditions.map((c) => `<li>${escapeHtml(c)}</li>`).join('')}
        </ul>
        <div class="decision-subhead">对应行动与时间死线</div>
        <ul class="decision-list">
          ${card.actions.map((a) => `<li>${escapeHtml(a)}</li>`).join('')}
        </ul>
      </article>
    `,
      )
      .join('');
  }

  const timeline = buildDualCityTimeline(milestones);
  const timelineEl = document.getElementById('eduTimelineList');
  if (timelineEl) {
    timelineEl.innerHTML = timeline
      .map(
        (row) => `
      <article class="dual-row${row.isCurrent ? ' is-current' : ''}${row.isPast ? ' is-past' : ''}">
        <div class="dual-row-head">
          <span class="dual-year">${escapeHtml(row.yearLabel)}</span>
          ${row.isCurrent ? '<span class="badge badge-teal">当前年份</span>' : row.isPast ? '<span class="badge badge-neutral">已过</span>' : ''}
        </div>
        <div class="dual-cols">
          <div class="dual-col">
            <span class="dual-city-tag">🇸🇬 新加坡（1 月自然年学制）</span>
            <p class="dual-stage">${escapeHtml(row.sgStage)}</p>
            <p class="dual-detail">${escapeHtml(row.sgDetail)}</p>
          </div>
          <div class="dual-col">
            <span class="dual-city-tag is-sh">🇨🇳 上海（9 月学制）</span>
            <p class="dual-stage">${escapeHtml(row.shStage)}</p>
            <p class="dual-detail">${escapeHtml(row.shDetail)}</p>
          </div>
        </div>
        <p class="dual-decision-note"><strong>当年决策重点：</strong>${escapeHtml(row.decisionNote)}</p>
      </article>
    `,
      )
      .join('');
  }

  const schools = Array.isArray(edu.schools) ? edu.schools : [];
  const cityFilters = [
    { key: '', label: `全部 (${schools.length})` },
    { key: '新加坡', label: `新加坡 (${schools.filter((s) => s.city === '新加坡').length})` },
    { key: '上海', label: `上海 (${schools.filter((s) => s.city === '上海').length})` },
  ];
  const filterEl = document.getElementById('schoolCityFilters');
  if (filterEl) {
    filterEl.innerHTML = cityFilters
      .map(
        (f) => `<button type="button" class="filter-chip${schoolCityFilter === f.key ? ' active' : ''}" data-school-filter="${escapeHtml(f.key)}">${escapeHtml(f.label)}</button>`,
      )
      .join('');
  }

  const filteredSchools = schools.filter((s) => !schoolCityFilter || s.city === schoolCityFilter);
  const countEl = document.getElementById('schoolsCountText');
  if (countEl) {
    countEl.textContent = `共收录 ${schools.length} 所候选/保底学校${m.sgP1Strategy ? ` · 主策略：${m.sgP1Strategy}` : ''}`;
  }

  const schoolsEl = document.getElementById('schoolsList');
  if (schoolsEl) {
    if (filteredSchools.length === 0) {
      schoolsEl.innerHTML = '<div class="empty-state">暂无匹配的目标学校，点击右上角「+ 添加目标学校」记录考察笔记。</div>';
    } else {
      schoolsEl.innerHTML = `
        <div class="data-table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>城市</th>
                <th>学校名称</th>
                <th>类型 / 阶段</th>
                <th>区域 / 距离</th>
                <th>状态</th>
                <th>考察备注</th>
                <th class="actions-col">操作</th>
              </tr>
            </thead>
            <tbody>
              ${filteredSchools
                .map((s) => {
                  const statusCls =
                    s.status === '重点关注' || s.status === '保底对口'
                      ? 'badge-teal'
                      : s.status === '在读中' || s.status === '已访校'
                        ? 'badge-ok'
                        : s.status === '已放弃'
                          ? 'badge-neutral'
                          : 'badge-info';
                  return `
                <tr>
                  <td><span class="badge ${s.city === '新加坡' ? 'badge-teal' : 'badge-info'}">${escapeHtml(s.city)}</span></td>
                  <td><strong>${escapeHtml(s.name)}</strong></td>
                  <td>${escapeHtml(s.type)}${s.stage ? ` · ${escapeHtml(s.stage)}` : ''}</td>
                  <td>${escapeHtml(s.area || '—')}</td>
                  <td><span class="badge ${statusCls}">${escapeHtml(s.status)}</span></td>
                  <td>${escapeHtml(s.note || '—')}</td>
                  <td class="actions-col"><button type="button" class="btn-ghost btn-xs" data-edit-school="${escapeHtml(s.id)}">编辑</button></td>
                </tr>
              `;
                })
                .join('')}
            </tbody>
          </table>
        </div>
      `;
    }
  }
}

/* ---------------- 视图 6：成长日志（纯里程碑） ---------------- */
function renderJournalCardHtml(entry, compact = false) {
  const ageTag = formatAgeLabel(state.profile.birthday, entry.date);
  return `
    <article class="journal-card${compact ? ' is-compact' : ''}">
      <div class="journal-top">
        <div class="journal-meta">
          <span class="journal-date">${escapeHtml(entry.date)}</span>
          ${ageTag ? `<span class="badge badge-teal">${escapeHtml(ageTag)}</span>` : ''}
        </div>
        ${compact ? '' : `<button type="button" class="btn-ghost btn-xs" data-edit-journal="${escapeHtml(entry.id)}">编辑</button>`}
      </div>
      <h3 class="journal-title">${escapeHtml(entry.title)}</h3>
      <p class="journal-content">${escapeHtml(entry.content)}</p>
    </article>
  `;
}

function renderJournalView() {
  const q = journalSearch.trim().toLowerCase();
  const filtered = [...state.journal]
    .sort((a, b) => String(b.date).localeCompare(String(a.date)))
    .filter((j) => {
      if (!q) return true;
      return [j.date, j.title, j.content].join(' ').toLowerCase().includes(q);
    });

  document.getElementById('journalStats').textContent = `共记录 ${state.journal.length} 个成长里程碑事件`;

  const listEl = document.getElementById('journalTimeline');
  if (filtered.length === 0) {
    listEl.innerHTML = '<div class="empty-state">没有匹配的里程碑记录。</div>';
  } else {
    listEl.innerHTML = filtered.map((j) => renderJournalCardHtml(j, false)).join('');
  }
}

/* ---------------- 视图 7：待办事项 ---------------- */
function renderTaskCardHtml(task, meta, compact = false) {
  const isDone = task.status === '已完成';
  const cardCls = isDone
    ? 'is-done'
    : meta.bucket === 'overdue'
      ? 'is-overdue'
      : meta.bucket === 'soon'
        ? 'is-soon'
        : meta.bucket === 'roadmap'
          ? 'is-roadmap'
          : '';

  const countdownText = isDone ? (task.lastDone ? `完成于 ${task.lastDone}` : '已完成') : formatCountdown(meta.days, task.dueDate);
  const countdownBadgeCls = isDone
    ? 'badge-ok'
    : meta.bucket === 'overdue'
      ? 'badge-error'
      : meta.bucket === 'soon'
        ? 'badge-warn'
        : 'badge-neutral';

  const recur = recurrenceLabel(task.recurrence);

  return `
    <article class="task-card ${cardCls}" data-task-id="${escapeHtml(task.id)}">
      <div class="task-left">
        <button type="button" class="task-check${isDone ? ' checked' : ''}" data-toggle-task="${escapeHtml(task.id)}" aria-label="${isDone ? '标为待办' : '完成任务'}" title="${recur ? `周期任务：完成后自动顺延（${recur}）` : '切换完成状态'}">
          ${isDone ? '✓' : ''}
        </button>
        <div class="task-body">
          <div class="task-title-row">
            <span class="task-title">${escapeHtml(task.title)}</span>
            <span class="badge ${countdownBadgeCls}">${escapeHtml(countdownText)}</span>
            ${recur ? `<span class="badge badge-teal">↻ ${escapeHtml(recur)}</span>` : ''}
          </div>
          <div class="task-meta">
            <span>${escapeHtml(task.category)}</span>
            <span>· ${escapeHtml(task.kind)}</span>
            ${task.dueDate ? `<span>· 目标 ${escapeHtml(task.dueDate)}</span>` : ''}
            ${task.stage ? `<span>· ${escapeHtml(task.stage)}</span>` : ''}
            ${!isDone && task.lastDone ? `<span>· 上次 ${escapeHtml(task.lastDone)}</span>` : ''}
          </div>
          ${!compact && task.note ? `<p class="task-note">${escapeHtml(task.note)}</p>` : ''}
        </div>
      </div>
      <button type="button" class="btn-ghost btn-xs" data-edit-task="${escapeHtml(task.id)}">编辑</button>
    </article>
  `;
}

function renderReturnShView() {
  const p = state.profile;
  const m = state.education?.meta || DEFAULT_EDUCATION.meta;
  const milestones = computeEducationMilestones(p.birthday);
  const allReturnTasks = state.tasks.filter((t) => t.kind === '回沪预案');
  const openCount = allReturnTasks.filter((t) => t.status !== '已完成').length;
  const doneCount = allReturnTasks.length - openCount;

  const statsEl = document.getElementById('returnShStats');
  if (statsEl) {
    statsEl.textContent = `共 ${allReturnTasks.length} 项回沪预案准备（待准备 ${openCount} 项 · 已就绪 ${doneCount} 项）；平时不计入临期待办红标。`;
  }

  const summaryEl = document.getElementById('returnShSummaryRow');
  if (summaryEl) {
    const shHukou = m.shHukouStatus || '待在「教育升学」补充';
    const leaseNote = m.shLeaseExpiry ? `租约到期 ${m.shLeaseExpiry}（需提前 3–6 个月腾退）` : '若回沪需提前 3–6 个月通知租客腾退';
    summaryEl.innerHTML = `
      <div class="edu-stat-card">
        <span class="edu-stat-label">预案清单进度</span>
        <span class="edu-stat-val is-accent">待准备 ${openCount} 项</span>
        <span class="edu-stat-sub">已就绪 ${doneCount} 项 · 共收录 ${allReturnTasks.length} 项</span>
      </div>
      <div class="edu-stat-card">
        <span class="edu-stat-label">上海退路与租约</span>
        <span class="edu-stat-val">${escapeHtml(shHukou)}</span>
        <span class="edu-stat-sub">${escapeHtml(leaseNote)}</span>
      </div>
      <div class="edu-stat-card">
        <span class="edu-stat-label">幼升小最晚撤退死线</span>
        <span class="edu-stat-val is-warn">${milestones.shP1Year}-03 前</span>
        <span class="edu-stat-sub">赶 ${milestones.shP1Year}-04–05 上海幼升小登记（9 月入学）</span>
      </div>
    `;
  }

  const catFilters = [
    { key: '', label: `全部 (${allReturnTasks.length})` },
    { key: '医疗疫苗', label: '医疗疫苗' },
    { key: '教育升学', label: '教育升学' },
    { key: '证件身份', label: '证件身份' },
    { key: '体检牙视', label: '体检牙视' },
    { key: '成长日常', label: '成长日常' },
  ];
  const filterEl = document.getElementById('returnShCategoryFilters');
  if (filterEl) {
    filterEl.innerHTML = catFilters
      .map(
        (f) => `<button type="button" class="filter-chip${returnShCategoryFilter === f.key ? ' active' : ''}" data-return-cat-filter="${escapeHtml(f.key)}">${escapeHtml(f.label)}</button>`,
      )
      .join('');
  }

  const q = returnShSearch.trim().toLowerCase();
  const filtered = allReturnTasks.filter((t) => {
    if (returnShCategoryFilter && t.category !== returnShCategoryFilter) return false;
    if (!q) return true;
    return [t.title, t.category, t.stage, t.note, t.dueDate].join(' ').toLowerCase().includes(q);
  });

  const pendingItems = filtered
    .filter((t) => t.status !== '已完成')
    .map((task) => ({ task, meta: classifyTask(task) }))
    .sort((a, b) => (a.meta.days ?? 99999) - (b.meta.days ?? 99999));
  const doneItems = filtered
    .filter((t) => t.status === '已完成')
    .map((task) => ({ task, meta: classifyTask(task) }));

  const groups = [
    { title: '待准备事项（万一决定回上海前须办妥）', items: pendingItems },
    { title: '已就绪 / 已完成', items: doneItems },
  ].filter((g) => g.items.length > 0);

  const container = document.getElementById('returnShGroupsContainer');
  if (!container) return;
  if (groups.length === 0) {
    container.innerHTML = '<div class="empty-state">暂无匹配的回沪预案准备项，点击右上角「+ 新增回沪准备项」添加。</div>';
    return;
  }

  container.innerHTML = groups
    .map(
      (g) => `
      <section class="task-group">
        <h2 class="task-group-head">${escapeHtml(g.title)} <span class="group-count">${g.items.length}</span></h2>
        <div class="task-list">
          ${g.items.map(({ task, meta }) => renderTaskCardHtml(task, meta, false)).join('')}
        </div>
      </section>
    `,
    )
    .join('');
}

function renderTasksView() {
  const filterKinds = [
    { key: '', label: '全部' },
    { key: '一次性', label: '一次性待办' },
    { key: '周期', label: '周期复发' },
    { key: '路线图', label: '远期路线图' },
  ];
  document.getElementById('taskKindFilters').innerHTML = filterKinds
    .map(
      (f) => `<button type="button" class="filter-chip${taskKindFilter === f.key ? ' active' : ''}" data-task-filter="${escapeHtml(f.key)}">${escapeHtml(f.label)}</button>`,
    )
    .join('');

  const regularTasks = state.tasks.filter((t) => t.kind !== '回沪预案');
  const q = taskSearch.trim().toLowerCase();
  const filtered = regularTasks.filter((t) => {
    if (taskKindFilter && t.kind !== taskKindFilter) return false;
    if (!q) return true;
    return [t.title, t.category, t.stage, t.note, t.dueDate].join(' ').toLowerCase().includes(q);
  });

  const openCount = regularTasks.filter((t) => t.status !== '已完成').length;
  const recurCount = regularTasks.filter((t) => t.kind === '周期').length;
  const roadmapCount = regularTasks.filter((t) => t.kind === '路线图').length;
  const returnCount = state.tasks.filter((t) => t.kind === '回沪预案' && t.status !== '已完成').length;
  document.getElementById('tasksStats').textContent = `待办 ${openCount} 项 · 周期任务 ${recurCount} 项 · 远期路线图 ${roadmapCount} 项${returnCount ? `（另含 ${returnCount} 项回沪预案在「回沪预案」页）` : ''}`;

  const groups = [
    { key: 'overdue', title: '已逾期（优先处理）', items: [] },
    { key: 'soon', title: '近期必办（45 天内 / 无死期）', items: [] },
    { key: 'upcoming', title: '后续计划', items: [] },
    { key: 'roadmap', title: '远期成长路线图（新加坡升学与身份节点）', items: [] },
    { key: 'done', title: '已完成', items: [] },
  ];
  const groupMap = new Map(groups.map((g) => [g.key, g]));

  for (const task of filtered) {
    const meta = classifyTask(task);
    const targetGroup = groupMap.get(meta.bucket);
    if (targetGroup) targetGroup.items.push({ task, meta });
  }
  for (const g of groups) {
    g.items.sort((a, b) => (a.meta.days ?? 99999) - (b.meta.days ?? 99999));
  }

  const nonEmpty = groups.filter((g) => g.items.length > 0);
  const container = document.getElementById('taskGroupsContainer');
  if (nonEmpty.length === 0) {
    container.innerHTML = '<div class="empty-state">没有匹配的待办事项。</div>';
    return;
  }

  container.innerHTML = nonEmpty
    .map(
      (g) => `
      <section class="task-group">
        <h2 class="task-group-head">${escapeHtml(g.title)} <span class="group-count">${g.items.length}</span></h2>
        <div class="task-list">
          ${g.items.map(({ task, meta }) => renderTaskCardHtml(task, meta, false)).join('')}
        </div>
      </section>
    `,
    )
    .join('');
}

function renderAll() {
  updateSyncBadge();
  renderOverview();
  renderProfileView();
  renderGrowthView();
  renderVaccinesView();
  renderEducationView();
  renderReturnShView();
  renderJournalView();
  renderTasksView();
}

/* ---------------- 导航与弹窗控制 ---------------- */
function switchTab(tab) {
  activeTab = tab;
  document.querySelectorAll('.subnav-tab').forEach((btn) => {
    const isActive = btn.dataset.tab === tab;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
    if (isActive && window.innerWidth <= 820) {
      btn.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
    }
  });
  document.querySelectorAll('.view-section').forEach((sec) => {
    sec.classList.toggle('hidden', sec.id !== `view-${tab}`);
  });
}

function syncModalBodyLock() {
  document.body.classList.toggle('modal-open', Boolean(document.querySelector('.modal-backdrop:not(.hidden)')));
}

function openModal(id) {
  document.getElementById(id)?.classList.remove('hidden');
  syncModalBodyLock();
}

function closeModal(id) {
  document.getElementById(id)?.classList.add('hidden');
  syncModalBodyLock();
}

function openTaskModal(taskId = '', preset = null) {
  const existing = taskId ? state.tasks.find((t) => t.id === taskId) : null;
  const kind = existing?.kind || preset?.kind || '一次性';
  const isReturnPlan = kind === '回沪预案';
  document.getElementById('taskModalTitle').textContent = existing
    ? (isReturnPlan ? '编辑回沪准备项' : '编辑待办')
    : (isReturnPlan ? '新增回沪准备项' : '新增待办');
  document.getElementById('taskEditId').value = existing?.id || '';
  document.getElementById('taskTitle').value = existing?.title || preset?.title || '';
  document.getElementById('taskKind').value = kind;
  document.getElementById('taskCategory').value = existing?.category || preset?.category || '医疗疫苗';
  document.getElementById('taskDueDate').value = existing?.dueDate || preset?.dueDate || '';
  document.getElementById('taskRecurrence').value = existing?.recurrence || '';
  document.getElementById('taskStage').value = existing?.stage || preset?.stage || (isReturnPlan ? '回沪前必办' : '近期');
  document.getElementById('taskStatus').value = existing?.status || '待办';
  document.getElementById('taskNote').value = existing?.note || preset?.note || '';
  document.getElementById('deleteTaskBtn').classList.toggle('hidden', !existing);
  openModal('taskModal');
}

function openMeasureModal(measureId = '') {
  const existing = measureId ? state.measurements.find((m) => m.id === measureId) : null;
  document.getElementById('measureModalTitle').textContent = existing ? '编辑体格记录' : '记录身高体重';
  document.getElementById('measureEditId').value = existing?.id || '';
  document.getElementById('measureDate').value = existing?.date || todayIso();
  document.getElementById('measureHeight').value = existing?.heightCm ?? '';
  document.getElementById('measureWeight').value = existing?.weightKg ?? '';
  document.getElementById('measureNote').value = existing?.note || '';
  document.getElementById('deleteMeasureBtn').classList.toggle('hidden', !existing);
  openModal('measureModal');
}

function openMedicalModal(recordId = '', preset = null) {
  const existing = recordId ? state.medicalRecords.find((r) => r.id === recordId) : null;
  document.getElementById('medicalModalTitle').textContent = existing ? '编辑医疗记录' : '新增疫苗 / 医疗记录';
  document.getElementById('medicalEditId').value = existing?.id || '';
  document.getElementById('medicalDate').value = existing?.date || preset?.date || todayIso();
  document.getElementById('medicalType').value = existing?.type || preset?.type || '疫苗接种';
  document.getElementById('medicalTitle').value = existing?.title || preset?.title || '';
  document.getElementById('medicalClinic').value = existing?.clinic || state.profile.primaryClinic || '';
  document.getElementById('medicalNote').value = existing?.note || preset?.note || '';
  document.getElementById('deleteMedicalBtn').classList.toggle('hidden', !existing);
  openModal('medicalModal');
}

function openJournalModal(entryId = '') {
  const existing = entryId ? state.journal.find((j) => j.id === entryId) : null;
  document.getElementById('journalModalTitle').textContent = existing ? '编辑成长里程碑' : '记一条成长里程碑';
  document.getElementById('journalEditId').value = existing?.id || '';
  document.getElementById('journalDate').value = existing?.date || todayIso();
  document.getElementById('journalTitle').value = existing?.title || '';
  document.getElementById('journalContent').value = existing?.content || '';
  document.getElementById('deleteJournalBtn').classList.toggle('hidden', !existing);
  openModal('journalModal');
}

function openDocsModal() {
  const p = state.profile;
  document.getElementById('profIdNumber').value = p.idNumber || '';
  document.getElementById('profIdExpiry').value = p.idExpiry || '';
  document.getElementById('profBirthCert').value = p.birthCertNumber || '';
  document.getElementById('profPassportNumber').value = p.passportNumber || '';
  document.getElementById('profPassportExpiry').value = p.passportExpiry || '';
  document.getElementById('profDpFin').value = p.dpFin || '';
  document.getElementById('profDpExpiry').value = p.dpExpiry || '';
  openModal('docsModal');
}

function openBasicModal() {
  const p = state.profile;
  document.getElementById('profName').value = p.name || '';
  document.getElementById('profNickname').value = p.nickname || '';
  document.getElementById('profBirthday').value = p.birthday || '';
  document.getElementById('profCity').value = p.city || '';
  document.getElementById('profSchool').value = p.school || '';
  document.getElementById('profSchoolLevel').value = p.schoolLevel || '';
  document.getElementById('profPrTarget').value = p.prTargetDate || '';
  document.getElementById('profNotes').value = p.notes || '';
  openModal('basicModal');
}

function openMedProfileModal() {
  const p = state.profile;
  document.getElementById('profBloodType').value = p.bloodType || '';
  document.getElementById('profAllergy').value = p.allergy || '';
  document.getElementById('profMedAlert').value = p.medicationAlert || '';
  document.getElementById('profPrimaryClinic').value = p.primaryClinic || '';
  document.getElementById('profDentalClinic').value = p.dentalClinic || '';
  openModal('medProfileModal');
}

function openContactModal() {
  const p = state.profile;
  document.getElementById('profInsurance').value = p.insuranceInfo || '';
  document.getElementById('profSchoolContact').value = p.schoolContact || '';
  document.getElementById('profEmergencyContact').value = p.emergencyContact || '';
  openModal('contactModal');
}

function handleToggleTask(taskId) {
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task) return;
  const today = todayIso();
  const isHealthTask = task.category === '医疗疫苗' || task.category === '体检牙视';
  const medicalPreset = isHealthTask
    ? {
        date: today,
        type: task.title.includes('牙') ? '牙科' : task.title.includes('视力') ? '视力' : task.title.includes('疫苗') ? '疫苗接种' : '体检',
        title: task.title,
      }
    : null;

  if (task.kind === '周期' && task.status !== '已完成') {
    const months = recurrenceMonths(task.recurrence) || 6;
    const nextDue = addMonthsToDate(today, months);
    task.lastDone = today;
    task.dueDate = nextDue;
    task.status = '待办';
    persistAndSync(
      'tasks',
      `已完成「${task.title}」，下次已顺延至 ${nextDue}`,
      medicalPreset ? { label: '顺手记入医疗记录', onClick: () => openMedicalModal('', medicalPreset) } : null,
    );
    return;
  }

  if (task.status === '已完成') {
    task.status = '待办';
    persistAndSync('tasks', `已将「${task.title}」恢复为待办`);
  } else {
    task.status = '已完成';
    task.lastDone = today;
    persistAndSync(
      'tasks',
      `已完成「${task.title}」`,
      medicalPreset ? { label: '顺手记入医疗记录', onClick: () => openMedicalModal('', medicalPreset) } : null,
    );
  }
}

function nextId(prefix, list) {
  let max = 0;
  for (const item of list) {
    const m = String(item.id || '').match(/(\d+)$/);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `${prefix}-${String(max + 1).padStart(2, '0')}`;
}

function downloadTextFile(filename, content) {
  const url = URL.createObjectURL(new Blob([content], { type: 'text/markdown;charset=utf-8' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function openEduMetaModal() {
  const m = state.education?.meta || DEFAULT_EDUCATION.meta;
  document.getElementById('eduSgIdentity').value = m.sgIdentityStatus || '';
  document.getElementById('eduSgP1Strategy').value = m.sgP1Strategy || '';
  document.getElementById('eduSgIntlBudget').value = m.sgIntlBudget || '';
  document.getElementById('eduShHukou').value = m.shHukouStatus || '';
  document.getElementById('eduShDistrictSchool').value = m.shDistrictSchool || '';
  document.getElementById('eduShLeaseExpiry').value = m.shLeaseExpiry || '';
  openModal('eduMetaModal');
}

function openSchoolModal(schoolId = '') {
  const schools = state.education?.schools || [];
  const item = schoolId ? schools.find((s) => s.id === schoolId) : null;
  document.getElementById('schoolModalTitle').textContent = item ? '编辑目标学校' : '添加目标学校';
  document.getElementById('schoolEditId').value = item?.id || '';
  document.getElementById('schoolCity').value = item?.city || '新加坡';
  document.getElementById('schoolType').value = item?.type || '政府公办';
  document.getElementById('schoolName').value = item?.name || '';
  document.getElementById('schoolStage').value = item?.stage || '小学 P1';
  document.getElementById('schoolArea').value = item?.area || '';
  document.getElementById('schoolStatus').value = item?.status || '调研中';
  document.getElementById('schoolNote').value = item?.note || '';
  document.getElementById('deleteSchoolBtn').classList.toggle('hidden', !item);
  openModal('schoolModal');
}

/* ---------------- 事件绑定 ---------------- */
function bindEvents() {
  document.querySelectorAll('.subnav-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.getElementById('quickAddBtn')?.addEventListener('click', () => openModal('quickAddModal'));
  document.getElementById('lockBtn')?.addEventListener('click', () => standaloneLock?.());

  let backdropPointerDownId = '';
  orbitApp.addEventListener('pointerdown', (e) => {
    backdropPointerDownId = e.target.classList?.contains('modal-backdrop') ? e.target.id : '';
  });

  orbitApp.addEventListener('click', async (e) => {
    const closeBtn = e.target.closest('[data-close-modal]');
    if (closeBtn) {
      closeModal(closeBtn.dataset.closeModal);
      return;
    }
    if (e.target.classList.contains('modal-backdrop')) {
      const clickedId = e.target.id;
      const startedOnSameBackdrop = clickedId && clickedId === backdropPointerDownId;
      backdropPointerDownId = '';
      // Form editing modals require explicit 取消 / ✕ to avoid accidental loss during typing or mobile scrolling.
      if (clickedId === 'quickAddModal' && startedOnSameBackdrop) {
        closeModal('quickAddModal');
      }
      return;
    }
    backdropPointerDownId = '';

    const copyBtn = e.target.closest('[data-copy-text]');
    if (copyBtn) {
      const text = copyBtn.dataset.copyText;
      const label = copyBtn.dataset.copyLabel || '证件号';
      try {
        await navigator.clipboard.writeText(text);
        showToast(`已复制${label}`, 'ok');
      } catch {
        showToast('复制失败，请长按手动选择', 'error');
      }
      return;
    }

    const gotoBtn = e.target.closest('[data-goto]');
    if (gotoBtn) {
      switchTab(gotoBtn.dataset.goto);
      return;
    }

    const actionBtn = e.target.closest('[data-action]');
    if (actionBtn) {
      const act = actionBtn.dataset.action;
      if (act === 'new-task') openTaskModal();
      else if (act === 'new-return-task') openTaskModal('', { kind: '回沪预案', stage: '回沪前必办', category: '医疗疫苗' });
      else if (act === 'new-measure') openMeasureModal();
      else if (act === 'new-medical') openMedicalModal();
      else if (act === 'new-journal') openJournalModal();
      else if (act === 'edit-docs') openDocsModal();
      else if (act === 'edit-basic') openBasicModal();
      else if (act === 'edit-medical-profile') openMedProfileModal();
      else if (act === 'edit-contact') openContactModal();
      else if (act === 'edit-edu-meta') openEduMetaModal();
      else if (act === 'new-school') openSchoolModal();
      return;
    }

    const quickBtn = e.target.closest('[data-quick-open]');
    if (quickBtn) {
      closeModal('quickAddModal');
      const target = quickBtn.dataset.quickOpen;
      if (target === 'task') openTaskModal();
      else if (target === 'return-task') openTaskModal('', { kind: '回沪预案', stage: '回沪前必办', category: '医疗疫苗' });
      else if (target === 'measure') openMeasureModal();
      else if (target === 'medical') openMedicalModal();
      else if (target === 'school') openSchoolModal();
      else if (target === 'journal') openJournalModal();
      return;
    }

    const logVaccineBtn = e.target.closest('[data-log-vaccine]');
    if (logVaccineBtn) {
      openMedicalModal('', { date: todayIso(), type: '疫苗接种', title: logVaccineBtn.dataset.logVaccine });
      return;
    }

    const chartBtn = e.target.closest('[data-chart-metric]');
    if (chartBtn) {
      chartMetric = chartBtn.dataset.chartMetric;
      renderGrowthView();
      return;
    }

    const vFilterBtn = e.target.closest('[data-vaccine-filter]');
    if (vFilterBtn) {
      vaccineStatusFilter = vFilterBtn.dataset.vaccineFilter;
      renderVaccinesView();
      return;
    }

    const mFilterBtn = e.target.closest('[data-medical-filter]');
    if (mFilterBtn) {
      medicalTypeFilter = mFilterBtn.dataset.medicalFilter;
      renderVaccinesView();
      return;
    }

    const schoolFilterBtn = e.target.closest('[data-school-filter]');
    if (schoolFilterBtn) {
      schoolCityFilter = schoolFilterBtn.dataset.schoolFilter;
      renderEducationView();
      return;
    }

    const returnCatBtn = e.target.closest('[data-return-cat-filter]');
    if (returnCatBtn) {
      returnShCategoryFilter = returnCatBtn.dataset.returnCatFilter;
      renderReturnShView();
      return;
    }

    const taskFilterBtn = e.target.closest('[data-task-filter]');
    if (taskFilterBtn) {
      taskKindFilter = taskFilterBtn.dataset.taskFilter;
      renderTasksView();
      return;
    }

    const toggleBtn = e.target.closest('[data-toggle-task]');
    if (toggleBtn) {
      handleToggleTask(toggleBtn.dataset.toggleTask);
      return;
    }

    const editTaskBtn = e.target.closest('[data-edit-task]');
    if (editTaskBtn) {
      openTaskModal(editTaskBtn.dataset.editTask);
      return;
    }

    const editMeasureBtn = e.target.closest('[data-edit-measure]');
    if (editMeasureBtn) {
      openMeasureModal(editMeasureBtn.dataset.editMeasure);
      return;
    }

    const editMedicalBtn = e.target.closest('[data-edit-medical]');
    if (editMedicalBtn) {
      openMedicalModal(editMedicalBtn.dataset.editMedical);
      return;
    }

    const editSchoolBtn = e.target.closest('[data-edit-school]');
    if (editSchoolBtn) {
      openSchoolModal(editSchoolBtn.dataset.editSchool);
      return;
    }

    const editJournalBtn = e.target.closest('[data-edit-journal]');
    if (editJournalBtn) {
      openJournalModal(editJournalBtn.dataset.editJournal);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.isComposing) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    const quickModal = document.getElementById('quickAddModal');
    if (quickModal && !quickModal.classList.contains('hidden')) {
      closeModal('quickAddModal');
    }
  });

  document.getElementById('medicalSearchInput')?.addEventListener('input', (e) => {
    medicalSearch = e.target.value;
    renderVaccinesView();
  });
  document.getElementById('taskSearchInput')?.addEventListener('input', (e) => {
    taskSearch = e.target.value;
    renderTasksView();
  });
  document.getElementById('returnShSearchInput')?.addEventListener('input', (e) => {
    returnShSearch = e.target.value;
    renderReturnShView();
  });
  document.getElementById('journalSearchInput')?.addEventListener('input', (e) => {
    journalSearch = e.target.value;
    renderJournalView();
  });

  // Task form
  document.getElementById('taskForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const editId = document.getElementById('taskEditId').value;
    const kind = document.getElementById('taskKind').value;
    const recurrence = kind === '周期' ? (document.getElementById('taskRecurrence').value || '6m') : '';
    const record = {
      id: editId || nextId('task', state.tasks),
      title: document.getElementById('taskTitle').value.trim(),
      kind,
      category: document.getElementById('taskCategory').value,
      dueDate: document.getElementById('taskDueDate').value.trim(),
      recurrence,
      stage: document.getElementById('taskStage').value.trim(),
      status: document.getElementById('taskStatus').value,
      lastDone: editId ? (state.tasks.find((t) => t.id === editId)?.lastDone || '') : '',
      note: document.getElementById('taskNote').value.trim(),
    };
    if (!record.title) return;
    if (editId) {
      const idx = state.tasks.findIndex((t) => t.id === editId);
      if (idx >= 0) state.tasks[idx] = record;
    } else {
      state.tasks.push(record);
    }
    closeModal('taskModal');
    persistAndSync('tasks', editId ? '已更新待办' : '已新增待办');
  });

  document.getElementById('deleteTaskBtn')?.addEventListener('click', () => {
    const editId = document.getElementById('taskEditId').value;
    if (!editId) return;
    state.tasks = state.tasks.filter((t) => t.id !== editId);
    closeModal('taskModal');
    persistAndSync('tasks', '已删除待办');
  });

  // Measurement form (supports 2-decimal weight & optional height or weight)
  document.getElementById('measureForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const editId = document.getElementById('measureEditId').value;
    const date = document.getElementById('measureDate').value.trim();
    const hRaw = document.getElementById('measureHeight').value.trim();
    const wRaw = document.getElementById('measureWeight').value.trim();
    const hParsed = hRaw ? Number(hRaw) : null;
    const wParsed = wRaw ? Number(wRaw) : null;
    const heightCm = hParsed != null && Number.isFinite(hParsed) && hParsed > 0 ? Math.round(hParsed * 10) / 10 : null;
    const weightKg = wParsed != null && Number.isFinite(wParsed) && wParsed > 0 ? Math.round(wParsed * 100) / 100 : null;
    if (!date || (heightCm == null && weightKg == null)) {
      showToast('请至少填写身高或体重中的一项', 'error');
      return;
    }
    const record = {
      id: editId || nextId('m', state.measurements),
      date,
      heightCm,
      weightKg,
      note: document.getElementById('measureNote').value.trim(),
    };
    if (editId) {
      const idx = state.measurements.findIndex((m) => m.id === editId);
      if (idx >= 0) state.measurements[idx] = record;
    } else {
      state.measurements.push(record);
    }
    closeModal('measureModal');
    persistAndSync('health', editId ? '已更新体格记录' : '已保存体格记录');
  });

  document.getElementById('deleteMeasureBtn')?.addEventListener('click', () => {
    const editId = document.getElementById('measureEditId').value;
    if (!editId) return;
    state.measurements = state.measurements.filter((m) => m.id !== editId);
    closeModal('measureModal');
    persistAndSync('health', '已删除体格记录');
  });

  // Medical record form
  document.getElementById('medicalForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const editId = document.getElementById('medicalEditId').value;
    const record = {
      id: editId || nextId('med', state.medicalRecords),
      date: document.getElementById('medicalDate').value.trim(),
      type: document.getElementById('medicalType').value,
      title: document.getElementById('medicalTitle').value.trim(),
      clinic: document.getElementById('medicalClinic').value.trim(),
      note: document.getElementById('medicalNote').value.trim(),
    };
    if (!record.date || !record.title) return;
    if (editId) {
      const idx = state.medicalRecords.findIndex((r) => r.id === editId);
      if (idx >= 0) state.medicalRecords[idx] = record;
    } else {
      state.medicalRecords.push(record);
    }
    closeModal('medicalModal');
    persistAndSync('health', editId ? '已更新医疗记录' : '已新增医疗记录');
  });

  document.getElementById('deleteMedicalBtn')?.addEventListener('click', () => {
    const editId = document.getElementById('medicalEditId').value;
    if (!editId) return;
    state.medicalRecords = state.medicalRecords.filter((r) => r.id !== editId);
    closeModal('medicalModal');
    persistAndSync('health', '已删除医疗记录');
  });

  // Milestone journal form (milestones only)
  document.getElementById('journalForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const editId = document.getElementById('journalEditId').value;
    const record = {
      id: editId || nextId('log', state.journal),
      date: document.getElementById('journalDate').value.trim(),
      type: '里程碑',
      title: document.getElementById('journalTitle').value.trim(),
      content: document.getElementById('journalContent').value.trim(),
    };
    if (!record.date || !record.title || !record.content) return;
    if (editId) {
      const idx = state.journal.findIndex((j) => j.id === editId);
      if (idx >= 0) state.journal[idx] = record;
    } else {
      state.journal.push(record);
    }
    closeModal('journalModal');
    persistAndSync('journal', editId ? '已更新成长里程碑' : '已记下新的成长里程碑');
  });

  document.getElementById('deleteJournalBtn')?.addEventListener('click', () => {
    const editId = document.getElementById('journalEditId').value;
    if (!editId) return;
    state.journal = state.journal.filter((j) => j.id !== editId);
    closeModal('journalModal');
    persistAndSync('journal', '已删除成长里程碑');
  });

  // Docs form
  document.getElementById('docsForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    state.profile = {
      ...state.profile,
      idNumber: document.getElementById('profIdNumber').value.trim(),
      idExpiry: document.getElementById('profIdExpiry').value.trim(),
      birthCertNumber: document.getElementById('profBirthCert').value.trim(),
      passportNumber: document.getElementById('profPassportNumber').value.trim(),
      passportExpiry: document.getElementById('profPassportExpiry').value.trim(),
      dpFin: document.getElementById('profDpFin').value.trim(),
      dpExpiry: document.getElementById('profDpExpiry').value.trim(),
    };
    closeModal('docsModal');
    persistAndSync('profile', '已保存证件信息');
  });

  // Basic profile form
  document.getElementById('basicForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    state.profile = {
      ...state.profile,
      name: document.getElementById('profName').value.trim(),
      nickname: document.getElementById('profNickname').value.trim(),
      birthday: document.getElementById('profBirthday').value.trim(),
      city: document.getElementById('profCity').value.trim(),
      school: document.getElementById('profSchool').value.trim(),
      schoolLevel: document.getElementById('profSchoolLevel').value.trim(),
      prTargetDate: document.getElementById('profPrTarget').value.trim(),
      notes: document.getElementById('profNotes').value.trim(),
    };
    closeModal('basicModal');
    persistAndSync('profile', '已保存基础信息与就学');
  });

  // Medical profile form
  document.getElementById('medProfileForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    state.profile = {
      ...state.profile,
      bloodType: document.getElementById('profBloodType').value.trim(),
      allergy: document.getElementById('profAllergy').value.trim(),
      medicationAlert: document.getElementById('profMedAlert').value.trim(),
      primaryClinic: document.getElementById('profPrimaryClinic').value.trim(),
      dentalClinic: document.getElementById('profDentalClinic').value.trim(),
    };
    closeModal('medProfileModal');
    persistAndSync('profile', '已保存医疗速查与诊所');
  });

  // Contact profile form
  document.getElementById('contactForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    state.profile = {
      ...state.profile,
      insuranceInfo: document.getElementById('profInsurance').value.trim(),
      schoolContact: document.getElementById('profSchoolContact').value.trim(),
      emergencyContact: document.getElementById('profEmergencyContact').value.trim(),
    };
    closeModal('contactModal');
    persistAndSync('profile', '已保存保险与紧急联系');
  });

  // Education strategy / lease meta form
  document.getElementById('eduMetaForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!state.education) state.education = { meta: { ...DEFAULT_EDUCATION.meta }, schools: [] };
    state.education.meta = {
      sgIdentityStatus: document.getElementById('eduSgIdentity').value.trim(),
      sgP1Strategy: document.getElementById('eduSgP1Strategy').value.trim(),
      sgIntlBudget: document.getElementById('eduSgIntlBudget').value.trim(),
      shHukouStatus: document.getElementById('eduShHukou').value.trim(),
      shDistrictSchool: document.getElementById('eduShDistrictSchool').value.trim(),
      shLeaseExpiry: document.getElementById('eduShLeaseExpiry').value.trim(),
    };
    closeModal('eduMetaModal');
    persistAndSync('education', '已保存升学策略与租约状态');
  });

  // Target school form
  document.getElementById('schoolForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!state.education) state.education = { meta: { ...DEFAULT_EDUCATION.meta }, schools: [] };
    const editId = document.getElementById('schoolEditId').value;
    const record = {
      id: editId || nextId('sch', state.education.schools),
      city: document.getElementById('schoolCity').value,
      name: document.getElementById('schoolName').value.trim(),
      type: document.getElementById('schoolType').value,
      stage: document.getElementById('schoolStage').value.trim(),
      area: document.getElementById('schoolArea').value.trim(),
      status: document.getElementById('schoolStatus').value,
      note: document.getElementById('schoolNote').value.trim(),
    };
    if (!record.name) return;
    if (editId) {
      const idx = state.education.schools.findIndex((s) => s.id === editId);
      if (idx >= 0) state.education.schools[idx] = record;
    } else {
      state.education.schools.push(record);
    }
    closeModal('schoolModal');
    persistAndSync('education', editId ? '已更新目标学校' : '已添加目标学校');
  });

  document.getElementById('deleteSchoolBtn')?.addEventListener('click', () => {
    const editId = document.getElementById('schoolEditId').value;
    if (!editId || !state.education) return;
    state.education.schools = state.education.schools.filter((s) => s.id !== editId);
    closeModal('schoolModal');
    persistAndSync('education', '已删除目标学校');
  });

  document.getElementById('syncAllNowBtn')?.addEventListener('click', () => {
    if (!familyStore) {
      showToast('请先前往家庭设置配置 meta_family 回写令牌', 'error');
      return;
    }
    if (pendingOrbitEvents.length) flushSyncQueue();
    else syncFromRemote({ silent: false });
  });

  document.getElementById('exportSqliteBtn')?.addEventListener('click', () => {
    if (!sqliteDb) {
      showToast('SQLite 尚未初始化', 'error');
      return;
    }
    const bytes = sqliteDb.export();
    const stamp = todayIso();
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/x-sqlite3' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: `little-orbit-${stamp}.sqlite` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('已导出 SQLite 数据库', 'ok');
  });

  document.getElementById('exportBundleBtn')?.addEventListener('click', () => {
    for (const k of ['profile', 'tasks', 'health', 'journal', 'education']) {
      const { name, content } = serializeByKey(k);
      downloadTextFile(name, content);
    }
    showToast('已导出 5 个 Markdown 文件', 'ok');
  });
}

/* ---------------- 启动与安全门禁 ---------------- */
async function startStandalone() {
  authGate.classList.remove('hidden');
  const loading = document.getElementById('appLoading');
  const errorPanel = document.getElementById('appError');
  const description = errorPanel.querySelector('.auth-desc');
  const showError = (msg) => {
    loading.classList.add('hidden');
    description.textContent = msg;
    errorPanel.classList.remove('hidden');
  };

  let concealed = false;
  let session;
  let timer;
  const conceal = () => {
    clearTimeout(timer);
    concealed = true;
    state = normalizeData({});
    orbitEvents = [];
    pendingOrbitEvents = [];
    cachedPat = '';
    familyStore = null;
    if (sqliteDb) {
      try { sqliteDb.close(); } catch {}
      sqliteDb = null;
    }
    orbitApp.classList.add('hidden');
    authGate.classList.remove('hidden');
    loading.classList.remove('hidden');
    errorPanel.classList.add('hidden');
  };

  window.addEventListener('pagehide', conceal);
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) location.reload();
  });

  try {
    standaloneLock = () => {
      clearSession();
      conceal();
      location.replace(accessPath(APP_ID));
    };

    const sqlPromise = loadSqlJs();
    session = await readSession();
    if (concealed) return;
    if (!session || session.expires <= Date.now()) {
      if (!concealed) standaloneLock();
      return;
    }

    currentMember = session.member;
    if (memberBadge) memberBadge.textContent = session.username || currentMember;

    const familyTokenKey = await deriveFamilyTokenKey(session.rawKey);
    const loadedToken = await loadFamilyWriteToken(familyTokenKey);
    cachedPat = loadedToken.token || '';
    if (!cachedPat) {
      showError('尚未配置 meta_family 专属回写令牌。请先前往家庭空间「账号与同步设置」完成一次性配置。');
      return;
    }

    familyStore = new FamilyGitHubStore(cachedPat, currentMember);
    sqlJs = await sqlPromise;
    if (concealed) return;

    const hasCache = await loadFromCacheFirst();
    authGate.classList.add('hidden');
    orbitApp.classList.remove('hidden');
    bindEvents();
    switchTab('overview');
    if (hasCache) {
      renderAll();
      syncFromRemote({ silent: true });
    } else {
      await syncFromRemote({ silent: true });
    }
    const scheduleLock = () => {
      const remaining = session.expires - Date.now();
      if (remaining <= 0) {
        if (!concealed) standaloneLock();
        return;
      }
      // Cap delay to <= 24h to avoid 32-bit signed int overflow on 30-day trusted sessions.
      timer = setTimeout(scheduleLock, Math.min(remaining, 24 * 60 * 60 * 1000));
    };
    scheduleLock();
  } catch (err) {
    if (!concealed) showError(err?.message || '无法加载成长档案数据库，请检查家庭登录状态与回写令牌。');
  } finally {
    session?.rawKey.fill(0);
  }
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register(new URL('../sw.js', import.meta.url).href, { scope: archiveBase.href }).catch(() => {});
}

startStandalone();
