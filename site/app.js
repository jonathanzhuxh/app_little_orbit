import { deriveAppKey, loadArchive } from '/private/envelope.js?v=6';
import { clearSession, readSession } from '/private/session.js?v=1';
import { accessPath } from '/private/routes.js?v=14';
import { decode, encode, verifyContentKey } from '/private/vault.js?v=4';
import { readLocalVault, readPublishedVault } from '/private/vault-store.js?v=1';
import { ageInMonths, describePercentile, renderGrowthChartSvg } from './who-growth.js?v=1';

const archiveBase = new URL('../', import.meta.url);
const APP_ID = 'little-orbit';
const LOCAL_DATA_KEY = 'little-orbit:data-v1';
const LOCAL_PAT_KEY = 'little-orbit:pat-box-v1';
const META_OWNER = 'jonathanzhuxh';
const META_REPO = 'meta_obsidian';
const META_DIR = 'app/little_orbit';
const PAT_AAD = new TextEncoder().encode('little-orbit/github-pat-v1');

const authGate = document.getElementById('authGate');
const orbitApp = document.getElementById('orbitApp');
const statusToast = document.getElementById('statusToast');
const syncPill = document.getElementById('syncPill');
const syncDot = document.getElementById('syncDot');
const tokenStatus = document.getElementById('tokenStatus');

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
  birthCertNumber: '',
  passportNumber: '',
  passportExpiry: '',
  dpFin: '',
  dpExpiry: '',
  prTargetDate: '',
  notes: '',
};

let state = {
  profile: { ...DEFAULT_PROFILE },
  tasks: [],
  measurements: [],
  medicalRecords: [],
  journal: [],
};

let activeTab = 'overview';
let chartMetric = 'height';
let taskKindFilter = '';
let taskSearch = '';
let journalTypeFilter = '';
let journalSearch = '';

let patCryptoKey = null;
let cachedPat = '';
let standaloneLock = null;
let toastTimer = null;

const pendingSyncFiles = new Set();
let syncInFlight = false;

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
    const dt = new Date(y, m, 0); // last day of month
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
        kind: ['一次性', '周期', '路线图'].includes(t?.kind) ? t.kind : '一次性',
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
        type: ['里程碑', '童言金句', '日常记录'].includes(j?.type) ? j.type : '里程碑',
        title: String(j?.title || '未命名记录').trim(),
        content: String(j?.content || '').trim(),
      }))
    : [];

  return { profile, tasks, measurements, medicalRecords, journal };
}

function saveLocalState() {
  try {
    localStorage.setItem(LOCAL_DATA_KEY, JSON.stringify({ updatedAt: Date.now(), ...state }));
  } catch {}
}

function readLocalState() {
  try {
    const raw = localStorage.getItem(LOCAL_DATA_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/* ---------------- PAT 加密与多文件回写 ---------------- */
async function encryptPat(pat) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const buf = new TextEncoder().encode(pat);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: PAT_AAD }, patCryptoKey, buf);
  return { iv: encode(iv), ct: encode(new Uint8Array(ct)) };
}

async function decryptPat(box) {
  if (!box?.iv || !box?.ct || !patCryptoKey) return '';
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: decode(box.iv), additionalData: PAT_AAD },
    patCryptoKey,
    decode(box.ct),
  );
  return new TextDecoder().decode(pt);
}

function maskPat(pat) {
  if (!pat || pat.length < 10) return '已配置';
  return `${pat.slice(0, 8)}••••${pat.slice(-4)}`;
}

async function loadSavedPat() {
  try {
    const raw = localStorage.getItem(LOCAL_PAT_KEY);
    if (raw) {
      const localPat = await decryptPat(JSON.parse(raw));
      if (localPat) return localPat;
    }
  } catch {}
  try {
    const res = await fetch(new URL('write-token.enc.json', archiveBase), { cache: 'no-cache', credentials: 'omit' });
    if (res.ok) {
      const sharedPat = await decryptPat(await res.json());
      if (sharedPat) {
        try {
          const box = await encryptPat(sharedPat);
          localStorage.setItem(LOCAL_PAT_KEY, JSON.stringify(box));
        } catch {}
        return sharedPat;
      }
    }
  } catch {}
  return '';
}

function updateSyncBadge() {
  const hasPat = Boolean(cachedPat);
  if (syncPill) {
    syncPill.textContent = hasPat ? '已连 meta_obsidian' : '仅本地缓存';
    syncPill.classList.toggle('connected', hasPat);
  }
  if (syncDot) {
    syncDot.classList.toggle('connected', hasPat);
  }
  if (tokenStatus) {
    tokenStatus.textContent = hasPat
      ? `✓ 已加密保存回写令牌（${maskPat(cachedPat)}），增改将自动同步至 meta_obsidian`
      : '未配置回写令牌（当前改动仅保存在本设备浏览器）';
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
    `birth_cert_number: ${yamlStr(p.birthCertNumber)}`,
    `passport_number: ${yamlStr(p.passportNumber)}`,
    `passport_expiry: ${yamlStr(p.passportExpiry)}`,
    `dp_fin: ${yamlStr(p.dpFin)}`,
    `dp_expiry: ${yamlStr(p.dpExpiry)}`,
    `pr_target_date: ${yamlStr(p.prTargetDate)}`,
    `notes: ${yamlStr(p.notes)}`,
    `updated: ${today}`,
    '---',
    '',
    `# ${p.nickname || p.name || 'Little Orbit'} · 基础与健康档案`,
    '',
    '> 由 **Little Orbit**（`app_little_orbit`）与 `meta_obsidian` 双向联动维护。请通过上方 YAML Frontmatter 或手机 PWA 维护字段。',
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
    '> 由 **Little Orbit**（`app_little_orbit`）与 `meta_obsidian` 双向联动维护。形态：`一次性` / `周期` / `路线图`；周期：`1m` / `3m` / `6m` / `12m`。',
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
    '> 由 **Little Orbit**（`app_little_orbit`）与 `meta_obsidian` 双向联动维护。',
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
    'title: Little Orbit 成长里程碑与日常金句',
    `updated: ${today}`,
    '---',
    '',
    '# 成长里程碑与日常金句',
    '',
    '> 由 **Little Orbit**（`app_little_orbit`）与 `meta_obsidian` 双向联动维护。类型：`里程碑` / `童言金句` / `日常记录`。',
    '',
    '| ID | 日期 | 类型 | 标题 | 内容 |',
    '| --- | --- | --- | --- | --- |',
  ];
  const rows = sorted.map((j) =>
    `| ${sanitizeCell(j.id)} | ${sanitizeCell(j.date)} | ${sanitizeCell(j.type)} | ${sanitizeCell(j.title)} | ${sanitizeCell(j.content)} |`,
  );
  return [...header, ...rows, ''].join('\n');
}

function serializeByKey(fileKey) {
  if (fileKey === 'profile') return { name: 'profile.md', content: serializeProfileMd(state.profile) };
  if (fileKey === 'tasks') return { name: 'tasks.md', content: serializeTasksMd(state.tasks) };
  if (fileKey === 'health') return { name: 'health.md', content: serializeHealthMd(state.measurements, state.medicalRecords) };
  return { name: 'journal.md', content: serializeJournalMd(state.journal) };
}

function toBase64Utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

async function flushSyncQueue({ silent = false } = {}) {
  if (!cachedPat || syncInFlight || pendingSyncFiles.size === 0) return;
  syncInFlight = true;
  const batch = [...pendingSyncFiles];
  pendingSyncFiles.clear();

  if (!silent) showToast(`正在写回 meta_obsidian（${batch.map((k) => `${k}.md`).join(', ')}）…`);
  try {
    const headers = {
      Authorization: `Bearer ${cachedPat}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };

    for (const fileKey of batch) {
      const { name, content } = serializeByKey(fileKey);
      const apiUrl = `https://api.github.com/repos/${META_OWNER}/${META_REPO}/contents/${META_DIR}/${name}`;
      let sha;
      const getRes = await fetch(apiUrl, { headers, cache: 'no-store', credentials: 'omit' });
      if (getRes.ok) {
        const meta = await getRes.json();
        sha = meta.sha;
      } else if (getRes.status !== 404) {
        throw new Error(`读取 ${name} 远端状态失败（HTTP ${getRes.status}）`);
      }

      const putRes = await fetch(apiUrl, {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/json' },
        credentials: 'omit',
        body: JSON.stringify({
          message: `chore(little-orbit): update ${name} (${new Date().toISOString().slice(0, 16)}Z)`,
          content: toBase64Utf8(content),
          branch: 'main',
          ...(sha ? { sha } : {}),
        }),
      });
      if (!putRes.ok) {
        const errText = putRes.status === 403
          ? '令牌缺少 meta_obsidian Contents 写权限（403）'
          : `写回 ${name} 失败（HTTP ${putRes.status}）`;
        throw new Error(errText);
      }
    }
    showToast('已同步写回 meta_obsidian（将自动触发加密重建）', 'ok');
  } catch (err) {
    showToast(err?.message || '写回 meta_obsidian 失败，已保留本地修改', 'error');
  } finally {
    syncInFlight = false;
    if (pendingSyncFiles.size > 0) {
      flushSyncQueue({ silent: true });
    }
  }
}

function persistAndSync(fileKeys, toastMsg = '', toastAction = null) {
  saveLocalState();
  renderAll();
  const keys = Array.isArray(fileKeys) ? fileKeys : [fileKeys];
  if (cachedPat) {
    for (const k of keys) pendingSyncFiles.add(k);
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

/* ---------------- 任务分类与紧急度计算 ---------------- */
function classifyTask(task) {
  if (task.status === '已完成') return { bucket: 'done', days: null, priority: 99 };
  const days = daysUntil(task.dueDate);
  if (days != null && days < 0) return { bucket: 'overdue', days, priority: 1 };
  if (task.kind === '路线图' && (days == null || days > 120)) return { bucket: 'roadmap', days, priority: 4 };
  if (days == null || days <= 45) return { bucket: 'soon', days, priority: 2 };
  return { bucket: 'upcoming', days, priority: 3 };
}

function getDocumentWarnings() {
  const warnings = [];
  const check = (label, expiry) => {
    if (!expiry) return;
    const d = daysUntil(expiry);
    if (d == null) return;
    if (d <= 180) {
      warnings.push({
        label,
        expiry,
        days: d,
        level: d <= 60 ? 'is-medical' : 'is-warn',
        text: d < 0 ? `${label}已于 ${expiry} 过期（逾期 ${Math.abs(d)} 天）` : `${label}将于 ${expiry} 到期（剩余 ${d} 天，建议提前半年办理续签）`,
      });
    }
  };
  check('中国护照', state.profile.passportExpiry);
  check('新加坡 DP', state.profile.dpExpiry);
  return warnings;
}

/* ---------------- 渲染：总览 ---------------- */
function renderOverview() {
  const p = state.profile;
  const ageStr = formatAgeLabel(p.birthday);
  const openTasks = state.tasks.filter((t) => t.status !== '已完成');
  const classified = openTasks.map((t) => ({ task: t, meta: classifyTask(t) }));
  const overdueCount = classified.filter((x) => x.meta.bucket === 'overdue').length;
  const soonCount = classified.filter((x) => x.meta.bucket === 'soon').length;
  const urgentCount = overdueCount + soonCount;

  const badge = document.getElementById('urgentTaskBadge');
  if (badge) {
    badge.textContent = String(urgentCount);
    badge.classList.toggle('hidden', urgentCount === 0);
  }

  // Hero card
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
        <span class="kpi-label">计划待办</span>
        <span class="kpi-val">${openTasks.length}</span>
      </div>
      <div class="kpi-box">
        <span class="kpi-label">成长记录</span>
        <span class="kpi-val is-accent">${state.journal.length}</span>
      </div>
    </div>
  `;

  // Medical alert banner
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

  // Document expiry warnings
  const docWarnEl = document.getElementById('overviewDocWarnings');
  const docWarnings = getDocumentWarnings();
  docWarnEl.innerHTML = docWarnings
    .map(
      (w) => `<div class="alert-banner ${w.level}" role="note"><div><strong>证件预警</strong> · ${escapeHtml(w.text)}</div></div>`,
    )
    .join('');

  // Top urgent tasks
  const topTasks = classified
    .sort((a, b) => {
      if (a.meta.priority !== b.meta.priority) return a.meta.priority - b.meta.priority;
      const da = a.meta.days ?? 99999;
      const db = b.meta.days ?? 99999;
      return da - db;
    })
    .slice(0, 5);

  const overviewTaskList = document.getElementById('overviewTaskList');
  if (topTasks.length === 0) {
    overviewTaskList.innerHTML = '<div class="empty-state">当前没有待办事项，点击右上角「+ 待办」添加。</div>';
  } else {
    overviewTaskList.innerHTML = topTasks.map(({ task, meta }) => renderTaskCardHtml(task, meta, true)).join('');
  }

  // Health snapshot
  const sortedM = [...state.measurements].sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const latestM = sortedM[0] || null;
  const latestMonths = latestM ? ageInMonths(p.birthday, latestM.date) : null;
  const hPct = latestM?.heightCm ? describePercentile('height', latestMonths, latestM.heightCm) : '待测量';
  const wPct = latestM?.weightKg ? describePercentile('weight', latestMonths, latestM.weightKg) : '待测量';
  const sortedMed = [...state.medicalRecords].sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const latestMed = sortedMed[0] || null;

  document.getElementById('overviewHealthBody').innerHTML = `
    <div class="health-snapshot-grid">
      <div class="stat-tile">
        <div class="stat-tile-label">最近身高${latestM ? `（${escapeHtml(latestM.date)}）` : ''}</div>
        <div class="stat-tile-value">${latestM?.heightCm != null ? `${escapeHtml(latestM.heightCm)} cm` : '—'}</div>
        <div class="stat-tile-sub">${escapeHtml(hPct)}</div>
      </div>
      <div class="stat-tile">
        <div class="stat-tile-label">最近体重${latestM ? `（${escapeHtml(latestM.date)}）` : ''}</div>
        <div class="stat-tile-value">${latestM?.weightKg != null ? `${escapeHtml(latestM.weightKg)} kg` : '—'}</div>
        <div class="stat-tile-sub">${escapeHtml(wPct)}</div>
      </div>
    </div>
    <div class="mini-info-list">
      <div class="mini-info-row">
        <span>最近医疗/接种</span>
        <span>${latestMed ? `${escapeHtml(latestMed.date)} · ${escapeHtml(latestMed.title)}` : '暂无记录'}</span>
      </div>
      <div class="mini-info-row">
        <span>体格记录条数</span>
        <span>${state.measurements.length} 条（随时可补录历史日期）</span>
      </div>
      <div class="mini-info-row">
        <span>证件完善度</span>
        <span>${[p.idNumber, p.passportNumber, p.dpFin].filter(Boolean).length} / 3 项已填</span>
      </div>
    </div>
  `;

  // Recent journal
  const recentLogs = [...state.journal].sort((a, b) => String(b.date).localeCompare(String(a.date))).slice(0, 3);
  const overviewJournalList = document.getElementById('overviewJournalList');
  if (recentLogs.length === 0) {
    overviewJournalList.innerHTML = '<div class="empty-state">还没有成长日志，记下孩子的第一条里程碑或金句吧。</div>';
  } else {
    overviewJournalList.innerHTML = recentLogs.map((j) => renderJournalCardHtml(j, true)).join('');
  }
}

/* ---------------- 渲染：待办计划 ---------------- */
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

  const q = taskSearch.trim().toLowerCase();
  const filtered = state.tasks.filter((t) => {
    if (taskKindFilter && t.kind !== taskKindFilter) return false;
    if (!q) return true;
    return [t.title, t.category, t.stage, t.note, t.dueDate].join(' ').toLowerCase().includes(q);
  });

  const openCount = state.tasks.filter((t) => t.status !== '已完成').length;
  const recurCount = state.tasks.filter((t) => t.kind === '周期').length;
  const roadmapCount = state.tasks.filter((t) => t.kind === '路线图').length;
  document.getElementById('tasksStats').textContent = `待办 ${openCount} 项 · 周期任务 ${recurCount} 项 · 远期路线图 ${roadmapCount} 项`;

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
    groupMap.get(meta.bucket).items.push({ task, meta });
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

/* ---------------- 渲染：体格与健康 ---------------- */
function renderHealthView() {
  const p = state.profile;

  // Toggle active segmented buttons
  document.querySelectorAll('[data-chart-metric]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.chartMetric === chartMetric);
  });

  // Render WHO inline SVG chart
  document.getElementById('growthChartWrap').innerHTML = renderGrowthChartSvg({
    metric: chartMetric,
    birthday: p.birthday || '',
    measurements: state.measurements,
  });

  const sortedDesc = [...state.measurements].sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const latest = sortedDesc[0];
  const chartSummary = document.getElementById('chartSummaryText');
  if (latest) {
    const months = ageInMonths(p.birthday, latest.date);
    const val = chartMetric === 'weight' ? latest.weightKg : latest.heightCm;
    const unit = chartMetric === 'weight' ? 'kg' : 'cm';
    const pct = val != null ? describePercentile(chartMetric, months, val) : '该日无此项测量';
    chartSummary.textContent = `最新记录（${latest.date} · ${formatAgeLabel(p.birthday, latest.date)}）：${val != null ? `${val} ${unit}` : '—'} · ${pct}`;
  } else {
    chartSummary.textContent = '暂无体格记录，点击「+ 记录身高体重」开始绘制曲线';
  }

  // Measurements table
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

  // Medical profile card
  const kvRow = (key, val, cls = '') =>
    `<div class="kv-row"><span class="kv-key">${escapeHtml(key)}</span><span class="kv-val ${val ? cls : 'is-empty'}">${escapeHtml(val || '待补充')}</span></div>`;

  document.getElementById('medicalProfileCard').innerHTML = `
    <div class="kv-list">
      ${kvRow('血型', p.bloodType)}
      ${kvRow('过敏史', p.allergy)}
      ${kvRow('重要用药警示', p.medicationAlert, 'is-alert')}
      ${kvRow('常去诊所 / 儿科', p.primaryClinic)}
      ${kvRow('牙科 / 眼科诊所', p.dentalClinic)}
      ${kvRow('出生信息', [p.birthday, p.birthTime, p.birthPlace].filter(Boolean).join(' · '))}
    </div>
  `;

  // Identity & document card
  const expiryText = (dateStr) => {
    if (!dateStr) return '';
    const d = daysUntil(dateStr);
    if (d == null) return dateStr;
    return `${dateStr}（${formatCountdown(d, dateStr)}）`;
  };
  document.getElementById('identityProfileCard').innerHTML = `
    <div class="kv-list">
      ${kvRow('中国身份证号', p.idNumber, 'mono')}
      ${kvRow('出生医学证明号', p.birthCertNumber, 'mono')}
      ${kvRow('中国护照号', p.passportNumber, 'mono')}
      ${kvRow('护照到期日', expiryText(p.passportExpiry), p.passportExpiry && (daysUntil(p.passportExpiry) ?? 999) <= 180 ? 'is-alert' : 'mono')}
      ${kvRow('新加坡 DP FIN', p.dpFin, 'mono')}
      ${kvRow('DP 到期日', expiryText(p.dpExpiry), p.dpExpiry && (daysUntil(p.dpExpiry) ?? 999) <= 180 ? 'is-alert' : 'mono')}
      ${kvRow('家庭 PR 申请目标', p.prTargetDate)}
    </div>
  `;

  // Medical records list
  const sortedMed = [...state.medicalRecords].sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const medWrap = document.getElementById('medicalRecordsList');
  if (sortedMed.length === 0) {
    medWrap.innerHTML = '<div class="empty-state">暂无疫苗、体检或就诊记录，点击右上角「+ 新增医疗记录」录入。</div>';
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
              <th>备注</th>
              <th class="actions-col">操作</th>
            </tr>
          </thead>
          <tbody>
            ${sortedMed
              .map(
                (r) => `
              <tr>
                <td class="mono">${escapeHtml(r.date)}</td>
                <td><span class="badge badge-teal">${escapeHtml(r.type)}</span></td>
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

/* ---------------- 渲染：成长日志 ---------------- */
function renderJournalCardHtml(entry, compact = false) {
  const ageTag = formatAgeLabel(state.profile.birthday, entry.date);
  const typeBadgeCls = entry.type === '童言金句' ? 'badge-warn' : entry.type === '里程碑' ? 'badge-teal' : 'badge-neutral';
  return `
    <article class="journal-card${compact ? ' is-compact' : ''}">
      <div class="journal-top">
        <div class="journal-meta">
          <span class="journal-date">${escapeHtml(entry.date)}</span>
          ${ageTag ? `<span class="badge badge-neutral">${escapeHtml(ageTag)}</span>` : ''}
          <span class="badge ${typeBadgeCls}">${escapeHtml(entry.type)}</span>
        </div>
        ${compact ? '' : `<button type="button" class="btn-ghost btn-xs" data-edit-journal="${escapeHtml(entry.id)}">编辑</button>`}
      </div>
      <h3 class="journal-title">${escapeHtml(entry.title)}</h3>
      <p class="journal-content">${escapeHtml(entry.content)}</p>
    </article>
  `;
}

function renderJournalView() {
  const types = [
    { key: '', label: '全部' },
    { key: '里程碑', label: '里程碑' },
    { key: '童言金句', label: '童言金句' },
    { key: '日常记录', label: '日常记录' },
  ];
  document.getElementById('journalTypeFilters').innerHTML = types
    .map(
      (t) => `<button type="button" class="filter-chip${journalTypeFilter === t.key ? ' active' : ''}" data-journal-filter="${escapeHtml(t.key)}">${escapeHtml(t.label)}</button>`,
    )
    .join('');

  const q = journalSearch.trim().toLowerCase();
  const filtered = [...state.journal]
    .sort((a, b) => String(b.date).localeCompare(String(a.date)))
    .filter((j) => {
      if (journalTypeFilter && j.type !== journalTypeFilter) return false;
      if (!q) return true;
      return [j.date, j.type, j.title, j.content].join(' ').toLowerCase().includes(q);
    });

  const milestones = state.journal.filter((j) => j.type === '里程碑').length;
  const quotes = state.journal.filter((j) => j.type === '童言金句').length;
  document.getElementById('journalStats').textContent = `共 ${state.journal.length} 条记录（里程碑 ${milestones} · 童言金句 ${quotes}）`;

  const listEl = document.getElementById('journalTimeline');
  if (filtered.length === 0) {
    listEl.innerHTML = '<div class="empty-state">没有匹配的成长日志。</div>';
  } else {
    listEl.innerHTML = filtered.map((j) => renderJournalCardHtml(j, false)).join('');
  }
}

function renderAll() {
  updateSyncBadge();
  renderOverview();
  renderTasksView();
  renderHealthView();
  renderJournalView();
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

function openModal(id) {
  document.getElementById(id)?.classList.remove('hidden');
}

function closeModal(id) {
  document.getElementById(id)?.classList.add('hidden');
}

function openTaskModal(taskId = '') {
  const existing = taskId ? state.tasks.find((t) => t.id === taskId) : null;
  document.getElementById('taskModalTitle').textContent = existing ? '编辑待办' : '新增待办';
  document.getElementById('taskEditId').value = existing?.id || '';
  document.getElementById('taskTitle').value = existing?.title || '';
  document.getElementById('taskKind').value = existing?.kind || '一次性';
  document.getElementById('taskCategory').value = existing?.category || '医疗疫苗';
  document.getElementById('taskDueDate').value = existing?.dueDate || '';
  document.getElementById('taskRecurrence').value = existing?.recurrence || '';
  document.getElementById('taskStage').value = existing?.stage || '近期';
  document.getElementById('taskStatus').value = existing?.status || '待办';
  document.getElementById('taskNote').value = existing?.note || '';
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
  document.getElementById('medicalModalTitle').textContent = existing ? '编辑医疗记录' : '新增医疗记录';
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
  document.getElementById('journalModalTitle').textContent = existing ? '编辑成长日志' : '记一条成长日志';
  document.getElementById('journalEditId').value = existing?.id || '';
  document.getElementById('journalDate').value = existing?.date || todayIso();
  document.getElementById('journalType').value = existing?.type || '里程碑';
  document.getElementById('journalTitle').value = existing?.title || '';
  document.getElementById('journalContent').value = existing?.content || '';
  document.getElementById('deleteJournalBtn').classList.toggle('hidden', !existing);
  openModal('journalModal');
}

function openProfileModal() {
  const p = state.profile;
  document.getElementById('profName').value = p.name || '';
  document.getElementById('profNickname').value = p.nickname || '';
  document.getElementById('profBirthday').value = p.birthday || '';
  document.getElementById('profCity').value = p.city || '';
  document.getElementById('profSchool').value = p.school || '';
  document.getElementById('profSchoolLevel').value = p.schoolLevel || '';
  document.getElementById('profBloodType').value = p.bloodType || '';
  document.getElementById('profAllergy').value = p.allergy || '';
  document.getElementById('profMedAlert').value = p.medicationAlert || '';
  document.getElementById('profPrimaryClinic').value = p.primaryClinic || '';
  document.getElementById('profDentalClinic').value = p.dentalClinic || '';
  document.getElementById('profIdNumber').value = p.idNumber || '';
  document.getElementById('profBirthCert').value = p.birthCertNumber || '';
  document.getElementById('profPassportNumber').value = p.passportNumber || '';
  document.getElementById('profPassportExpiry').value = p.passportExpiry || '';
  document.getElementById('profDpFin').value = p.dpFin || '';
  document.getElementById('profDpExpiry').value = p.dpExpiry || '';
  document.getElementById('profPrTarget').value = p.prTargetDate || '';
  document.getElementById('profNotes').value = p.notes || '';
  openModal('profileModal');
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

/* ---------------- 事件绑定 ---------------- */
function bindEvents() {
  // Tab switches
  document.querySelectorAll('.subnav-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Top bar buttons
  document.getElementById('openSyncBtn')?.addEventListener('click', () => openModal('syncModal'));
  document.getElementById('quickAddBtn')?.addEventListener('click', () => openModal('quickAddModal'));
  document.getElementById('lockBtn')?.addEventListener('click', () => standaloneLock?.());

  // Delegated click actions across the app
  orbitApp.addEventListener('click', (e) => {
    const closeBtn = e.target.closest('[data-close-modal]');
    if (closeBtn) {
      closeModal(closeBtn.dataset.closeModal);
      return;
    }

    if (e.target.classList.contains('modal-backdrop')) {
      e.target.classList.add('hidden');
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
      else if (act === 'new-measure') openMeasureModal();
      else if (act === 'new-medical') openMedicalModal();
      else if (act === 'new-journal') openJournalModal();
      else if (act === 'edit-profile') openProfileModal();
      return;
    }

    const quickBtn = e.target.closest('[data-quick-open]');
    if (quickBtn) {
      closeModal('quickAddModal');
      const target = quickBtn.dataset.quickOpen;
      if (target === 'task') openTaskModal();
      else if (target === 'measure') openMeasureModal();
      else if (target === 'medical') openMedicalModal();
      else if (target === 'journal') openJournalModal();
      return;
    }

    const chartBtn = e.target.closest('[data-chart-metric]');
    if (chartBtn) {
      chartMetric = chartBtn.dataset.chartMetric;
      renderHealthView();
      return;
    }

    const taskFilterBtn = e.target.closest('[data-task-filter]');
    if (taskFilterBtn) {
      taskKindFilter = taskFilterBtn.dataset.taskFilter;
      renderTasksView();
      return;
    }

    const journalFilterBtn = e.target.closest('[data-journal-filter]');
    if (journalFilterBtn) {
      journalTypeFilter = journalFilterBtn.dataset.journalFilter;
      renderJournalView();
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

    const editJournalBtn = e.target.closest('[data-edit-journal]');
    if (editJournalBtn) {
      openJournalModal(editJournalBtn.dataset.editJournal);
    }
  });

  // Escape key closes open modals
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      document.querySelectorAll('.modal-backdrop:not(.hidden)').forEach((m) => m.classList.add('hidden'));
    }
  });

  // Search inputs
  document.getElementById('taskSearchInput')?.addEventListener('input', (e) => {
    taskSearch = e.target.value;
    renderTasksView();
  });
  document.getElementById('journalSearchInput')?.addEventListener('input', (e) => {
    journalSearch = e.target.value;
    renderJournalView();
  });

  // Task form submit & delete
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

  // Measurement form submit & delete
  document.getElementById('measureForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const editId = document.getElementById('measureEditId').value;
    const date = document.getElementById('measureDate').value.trim();
    const hRaw = document.getElementById('measureHeight').value.trim();
    const wRaw = document.getElementById('measureWeight').value.trim();
    const heightCm = hRaw ? Number(hRaw) : null;
    const weightKg = wRaw ? Number(wRaw) : null;
    if (!date || (heightCm == null && weightKg == null)) {
      showToast('请至少填写身高或体重中的一项', 'error');
      return;
    }
    const record = {
      id: editId || nextId('m', state.measurements),
      date,
      heightCm: Number.isFinite(heightCm) ? heightCm : null,
      weightKg: Number.isFinite(weightKg) ? weightKg : null,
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

  // Medical record form submit & delete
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

  // Journal form submit & delete
  document.getElementById('journalForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const editId = document.getElementById('journalEditId').value;
    const record = {
      id: editId || nextId('log', state.journal),
      date: document.getElementById('journalDate').value.trim(),
      type: document.getElementById('journalType').value,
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
    persistAndSync('journal', editId ? '已更新成长日志' : '已记下新的成长日志');
  });

  document.getElementById('deleteJournalBtn')?.addEventListener('click', () => {
    const editId = document.getElementById('journalEditId').value;
    if (!editId) return;
    state.journal = state.journal.filter((j) => j.id !== editId);
    closeModal('journalModal');
    persistAndSync('journal', '已删除成长日志');
  });

  // Profile form submit
  document.getElementById('profileForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    state.profile = {
      ...state.profile,
      name: document.getElementById('profName').value.trim(),
      nickname: document.getElementById('profNickname').value.trim(),
      birthday: document.getElementById('profBirthday').value.trim(),
      city: document.getElementById('profCity').value.trim(),
      school: document.getElementById('profSchool').value.trim(),
      schoolLevel: document.getElementById('profSchoolLevel').value.trim(),
      bloodType: document.getElementById('profBloodType').value.trim(),
      allergy: document.getElementById('profAllergy').value.trim(),
      medicationAlert: document.getElementById('profMedAlert').value.trim(),
      primaryClinic: document.getElementById('profPrimaryClinic').value.trim(),
      dentalClinic: document.getElementById('profDentalClinic').value.trim(),
      idNumber: document.getElementById('profIdNumber').value.trim(),
      birthCertNumber: document.getElementById('profBirthCert').value.trim(),
      passportNumber: document.getElementById('profPassportNumber').value.trim(),
      passportExpiry: document.getElementById('profPassportExpiry').value.trim(),
      dpFin: document.getElementById('profDpFin').value.trim(),
      dpExpiry: document.getElementById('profDpExpiry').value.trim(),
      prTargetDate: document.getElementById('profPrTarget').value.trim(),
      notes: document.getElementById('profNotes').value.trim(),
    };
    closeModal('profileModal');
    persistAndSync('profile', '已保存基础档案与证件信息');
  });

  // Sync PAT form
  document.getElementById('tokenForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = document.getElementById('patInput');
    const saveBtn = document.getElementById('saveTokenBtn');
    const pat = input.value.trim();
    if (!pat) return;
    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.textContent = '验证并保存中…';
    }
    try {
      const checkRes = await fetch(`https://api.github.com/repos/${META_OWNER}/${META_REPO}`, {
        headers: {
          Authorization: `Bearer ${pat}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        cache: 'no-store',
        credentials: 'omit',
      });
      if (!checkRes.ok) {
        throw new Error(`令牌验证失败（HTTP ${checkRes.status}），请确认已授权 meta_obsidian`);
      }
      const box = await encryptPat(pat);
      localStorage.setItem(LOCAL_PAT_KEY, JSON.stringify(box));
      cachedPat = pat;
      input.value = '';
      updateSyncBadge();

      // 若该 PAT 同时具备 app_little_orbit 写权限，顺带加密上传 write-token.enc.json 实现跨设备共享
      let uploadedShared = false;
      try {
        const sharedUrl = `https://api.github.com/repos/${META_OWNER}/app_little_orbit/contents/write-token.enc.json`;
        const headers = {
          Authorization: `Bearer ${pat}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
        };
        let sha;
        const g = await fetch(sharedUrl, { headers, cache: 'no-store', credentials: 'omit' });
        if (g.ok) sha = (await g.json()).sha;
        const pRes = await fetch(sharedUrl, {
          method: 'PUT',
          headers: { ...headers, 'Content-Type': 'application/json' },
          credentials: 'omit',
          body: JSON.stringify({
            message: 'chore: update encrypted write-back token',
            content: toBase64Utf8(JSON.stringify(box, null, 2) + '\n'),
            branch: 'main',
            ...(sha ? { sha } : {}),
          }),
        });
        uploadedShared = pRes.ok;
      } catch {}

      showToast(
        uploadedShared
          ? '已加密保存回写令牌，并已同步至跨设备共享配置'
          : '已加密保存回写令牌至本设备',
        'ok',
      );
    } catch (err) {
      showToast(err?.message || '保存令牌失败', 'error');
    } finally {
      if (saveBtn) {
        saveBtn.disabled = false;
        saveBtn.textContent = '验证并加密保存';
      }
    }
  });

  document.getElementById('clearTokenBtn')?.addEventListener('click', () => {
    localStorage.removeItem(LOCAL_PAT_KEY);
    cachedPat = '';
    updateSyncBadge();
    showToast('已清除本设备的回写令牌');
  });

  document.getElementById('syncAllNowBtn')?.addEventListener('click', () => {
    if (!cachedPat) {
      showToast('请先保存 GitHub 回写令牌', 'error');
      return;
    }
    ['profile', 'tasks', 'health', 'journal'].forEach((k) => pendingSyncFiles.add(k));
    flushSyncQueue();
  });

  document.getElementById('exportBundleBtn')?.addEventListener('click', () => {
    for (const k of ['profile', 'tasks', 'health', 'journal']) {
      const { name, content } = serializeByKey(k);
      downloadTextFile(name, content);
    }
    showToast('已导出 4 个 Markdown 文件', 'ok');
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
    cachedPat = '';
    patCryptoKey = null;
    pendingSyncFiles.clear();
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
    const verify = async (key) => {
      const local = readLocalVault();
      if (local && (await verifyContentKey(local.vault, key))) return true;
      const published = await readPublishedVault();
      return Boolean(published && (await verifyContentKey(published, key)));
    };

    standaloneLock = () => {
      clearSession();
      conceal();
      location.replace(accessPath(APP_ID));
    };

    session = await readSession();
    if (concealed) return;
    if (!session || !(await verify(session.rawKey)) || session.expires <= Date.now()) {
      if (!concealed) standaloneLock();
      return;
    }

    patCryptoKey = await deriveAppKey(session.rawKey, APP_ID);
    cachedPat = await loadSavedPat();

    const opened = await loadArchive(session.rawKey, APP_ID, archiveBase);
    if (concealed) return;

    const localCache = readLocalState();
    if (opened.status === 'ready') {
      const remoteData = JSON.parse(opened.text);
      const remoteTs = Date.parse(remoteData.updatedAt || '') || 0;
      const localTs = Number(localCache?.updatedAt || 0);
      const useLocal = Boolean(localCache && localTs > remoteTs);
      state = normalizeData(useLocal ? localCache : remoteData);
    } else if (localCache) {
      state = normalizeData(localCache);
      showToast('正在使用本机缓存（上传 orbit-key.json 并运行同步后即可跨设备读取）');
    } else if (opened.status === 'missing-key') {
      showError('尚未配置加密密钥。请在私人领域「Profile」中生成并上传 orbit-key.json 到 app_little_orbit 仓库。');
      return;
    } else {
      state = normalizeData({});
      showToast('加密档案尚未发布，请前往 meta_obsidian 运行 sync-little-orbit 工作流。');
    }

    authGate.classList.add('hidden');
    orbitApp.classList.remove('hidden');
    bindEvents();
    renderAll();
    switchTab('overview');
    timer = setTimeout(standaloneLock, Math.max(0, session.expires - Date.now()));
  } catch {
    if (!concealed) showError('无法解密档案数据。请确认当前私人领域账号与 orbit-key.json 匹配。');
  } finally {
    session?.rawKey.fill(0);
  }
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register(new URL('../sw.js', import.meta.url).href, { scope: archiveBase.href }).catch(() => {});
}

startStandalone();
