// Dual-standard childhood vaccination checklist engine:
// 1. Singapore National Childhood Immunisation Schedule (NCIS, 2026) — Boys
// 2. Shanghai Expanded Programme on Immunization & School Entry Verification (上海入托入学标准, 2025/2026)
// Dynamically evaluates recorded doses from state.medicalRecords.

function parseDateMs(iso) {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const t = Date.parse(`${iso}T00:00:00`);
  return Number.isNaN(t) ? null : t;
}

function ageMonthsNow(birthdayIso) {
  const b = parseDateMs(birthdayIso);
  if (b == null) return 36;
  return Math.max(0, (Date.now() - b) / (86400000 * 30.4375));
}

export const VACCINE_STANDARDS = [
  {
    key: 'bcg',
    name: '卡介苗 (BCG)',
    presetTitle: '卡介苗 (BCG) 第1针',
    match: (r) => /\bBCG\b|卡介苗/i.test(r.title),
    sgRule: 'NCIS 常规：出生 1 针',
    shRule: '入托入学必查：出生 1 针',
    evaluate(records) {
      const n = records.length;
      if (n >= 1) return { status: 'done', progress: `${n}/1 针`, nextHint: '新加坡与上海标准均已完成' };
      return { status: 'action-sg', progress: '0/1 针', nextHint: '待补种 1 针' };
    },
  },
  {
    key: 'hepb',
    name: '乙肝疫苗 (HepB)',
    presetTitle: '乙肝疫苗 (HepB)',
    match: (r) => /\bHepB\b|乙肝/i.test(r.title),
    sgRule: 'NCIS 常规：3 针（0/2/6 月）',
    shRule: '入托入学必查：3 针（0/1/6 月）',
    evaluate(records) {
      const n = records.length;
      if (n >= 3) return { status: 'done', progress: `${n}/3 针`, nextHint: '新加坡与上海标准均已完成' };
      return { status: 'action-sg', progress: `${n}/3 针`, nextHint: `还差 ${3 - n} 针` };
    },
  },
  {
    key: 'mmr',
    name: '麻腮风疫苗 (MMR)',
    presetTitle: '麻腮风疫苗 (MMR)',
    match: (r) => /\bMMR(V)?\b|麻腮风|麻风/i.test(r.title),
    sgRule: '法定必打：2 针（12/15 月）',
    shRule: '入托入学必查：2 针（8/18 月）',
    evaluate(records) {
      const n = records.length;
      if (n >= 2) return { status: 'done', progress: `${n}/2 针`, nextHint: '新加坡法定与上海标准均已完成' };
      return { status: 'action-sg', progress: `${n}/2 针`, nextHint: `新加坡法定必打，待补第 ${n + 1} 针` };
    },
  },
  {
    key: 'dtap',
    name: '百白破 / 破伤风 (DTaP / Tdap)',
    presetTitle: '百白破疫苗 (DTaP) 第5针',
    match: (r) => /\b(DTaP|Tdap|DT)\b|百白破|五联|六联|白破/i.test(r.title),
    sgRule: '法定必打：4 针基础+加强（18 月内），小五（10–11 岁）Tdap-IPV',
    shRule: '入托入学必查：2/4/6/18 月 + 6 岁加强（共 5 针）',
    evaluate(records, months) {
      const n = records.length;
      const hasLateBooster = records.some((r) => /\bTdap\b|小五|P5/i.test(r.title));
      if (n < 4) return { status: 'action-sg', progress: `${n}/4+ 针`, nextHint: '学龄前基础免疫未满 4 针（新加坡法定必打）' };
      if (n === 4) {
        return {
          status: months >= 70 ? 'action-sh' : 'upcoming',
          progress: '4/5 针（学龄前已满）',
          nextHint: '学龄前已完成；上海 6 岁需第 5 针百白破，新加坡小五（10–11 岁）校内打 Tdap-IPV',
        };
      }
      if (!hasLateBooster && months < 132) {
        return {
          status: 'upcoming',
          progress: `${n} 针（上海已满）`,
          nextHint: '上海 6 岁加强已完成；新加坡小五（10–11 岁）校内打 Tdap-IPV',
        };
      }
      return { status: 'done', progress: `${n} 针`, nextHint: '双标含大龄加强均已完成' };
    },
  },
  {
    key: 'ipv',
    name: '脊灰疫苗 (IPV / OPV)',
    presetTitle: '脊灰加强 (IPV)',
    match: (r) => /\b(IPV|OPV|bOPV)\b|脊灰|五联|六联/i.test(r.title),
    sgRule: 'NCIS 常规：4 针（18 月内）+ 小五（10–11 岁）Tdap-IPV',
    shRule: '入托入学必查：4 针（五联含 4 针 IPV 即满程）',
    evaluate(records, months) {
      const n = records.length;
      if (n < 4) return { status: 'action-sg', progress: `${n}/4 针`, nextHint: `还差 ${4 - n} 针` };
      if (n === 4 && months < 132) {
        return {
          status: 'upcoming',
          progress: '4/4 针（上海已满）',
          nextHint: '上海全程及新加坡学龄前均已完成；新加坡小五（10–11 岁）随 Tdap-IPV 加强',
        };
      }
      return { status: 'done', progress: `${n} 针`, nextHint: '双标均已完成' };
    },
  },
  {
    key: 'hib',
    name: 'b 型流感嗜血杆菌 (Hib)',
    presetTitle: 'Hib 疫苗 (Hib)',
    match: (r) => /\bHib\b|五联|六联/i.test(r.title),
    sgRule: 'NCIS 常规：4 针（2/4/6/18 月）',
    shRule: '非免疫规划推荐（已含于五联）',
    evaluate(records) {
      const n = records.length;
      if (n >= 4) return { status: 'done', progress: `${n}/4 针`, nextHint: '新加坡 NCIS 全程已完成（含于五联）' };
      return { status: 'action-sg', progress: `${n}/4 针`, nextHint: `还差 ${4 - n} 针` };
    },
  },
  {
    key: 'pcv',
    name: '肺炎球菌结合疫苗 (PCV)',
    presetTitle: '肺炎结合疫苗 (PCV)',
    match: (r) => /\bPCV(13|15|20)?\b|肺炎/i.test(r.title),
    sgRule: 'NCIS 常规：3 针（4/6/12 月）',
    shRule: '非免疫规划推荐（自费 3+1）',
    evaluate(records) {
      const n = records.length;
      if (n >= 3) return { status: 'done', progress: `${n} 针`, nextHint: '新加坡 NCIS 及自费全程均已完成' };
      return { status: 'action-sg', progress: `${n}/3 针`, nextHint: '新加坡 NCIS 建议补足至 3 针' };
    },
  },
  {
    key: 'var',
    name: '水痘疫苗 (Var)',
    presetTitle: '水痘疫苗 (Var) 第2针',
    match: (r) => /\b(Var|VZV|MMRV)\b|水痘/i.test(r.title),
    sgRule: 'NCIS 常规：2 针（12/15 月）',
    shRule: '上海入托入学必查：2 针（1 岁 + 4 岁）',
    evaluate(records) {
      const n = records.length;
      if (n >= 2) return { status: 'done', progress: `${n}/2 针`, nextHint: '新加坡与上海双标 2 针均已完成' };
      return {
        status: 'action-sg',
        progress: `${n}/2 针`,
        nextHint: n === 1
          ? '新加坡 NCIS（15 月龄起）现即可补第 2 针；上海 4 岁入托入学亦必查第 2 针'
          : '待接种第 1、2 针',
      };
    },
  },
  {
    key: 'flu',
    name: '季节性流感疫苗 (Flu / INF)',
    presetTitle: '季节性流感疫苗 (Flu)',
    match: (r) => /\b(Flu|INF|Influenza)\b|流感/i.test(r.title),
    sgRule: 'NCIS 常规：6 月–5 岁以下每年接种（首年 <9 岁打 2 针）',
    shRule: '非免疫规划，建议每年秋季接种',
    evaluate(records, months) {
      const now = Date.now();
      const recent = records.filter((r) => {
        const ms = parseDateMs(r.date);
        return ms != null && now - ms <= 365 * 86400000;
      });
      if (recent.length > 0) {
        return {
          status: 'done',
          progress: `近一年已打 ${recent.length} 针`,
          nextHint: '本年度已接种；明年同期再续打一针',
        };
      }
      return {
        status: months < 60 ? 'action-sg' : 'upcoming',
        progress: `累计 ${records.length} 针（近一年未打）`,
        nextHint: '新加坡 NCIS 推荐 5 岁以下每年接种（首次接种通常需间隔 4 周打 2 针）',
      };
    },
  },
  {
    key: 'mcv',
    name: '流脑疫苗 (MCV)',
    presetTitle: '流脑疫苗 (MCV) 第3针',
    match: (r) => /\b(MCV|MPSV|MenACWY|MenB)\b|流脑/i.test(r.title),
    sgRule: '非 NCIS 常规（自费可选）',
    shRule: '上海入托入学必查：3 岁 & 6 岁各 1 剂 A+C 群流脑',
    evaluate(records, months, birthdayIso) {
      const n = records.length;
      const bMs = parseDateMs(birthdayIso);
      const threeYearMs = bMs != null ? bMs + 3 * 365.25 * 86400000 : null;
      const after3y = threeYearMs != null
        ? records.filter((r) => {
            const d = parseDateMs(r.date);
            return d != null && d >= threeYearMs;
          }).length
        : 0;
      if (n >= 4 || after3y >= 2) {
        return { status: 'done', progress: `${n} 针`, nextHint: '上海 3 岁及 6 岁流脑阶段均已完成' };
      }
      if (after3y >= 1) {
        return {
          status: months >= 72 ? 'action-sh' : 'upcoming',
          progress: `${n} 针（3 岁阶段已打）`,
          nextHint: '3 岁加强已完成；上海标准 6 岁需再加强 1 针（新加坡不强制）',
        };
      }
      return {
        status: months >= 36 ? 'action-sh' : 'upcoming',
        progress: `${n} 针（满 3 岁待加强）`,
        nextHint: '新加坡不强制；上海入托入学查验 3 岁及 6 岁流脑加强，可按需补种',
      };
    },
  },
  {
    key: 'hepa',
    name: '甲肝疫苗 (HepA)',
    presetTitle: '甲肝疫苗 (HepA) 第2针',
    match: (r) => /\bHepA\b|甲肝/i.test(r.title),
    sgRule: '非 NCIS 常规（自费推荐 2 针）',
    shRule: '上海免疫规划必查：灭活苗共 2 针（18 月 + 24 月）',
    evaluate(records) {
      const n = records.length;
      if (n >= 2) return { status: 'done', progress: `${n}/2 针`, nextHint: '上海免疫规划 2 针全程已完成' };
      return {
        status: 'action-sh',
        progress: `${n}/2 针`,
        nextHint: n === 1
          ? '新加坡不强制；按上海标准满 2 岁且间隔 ≥6 个月应补灭活苗第 2 针'
          : '新加坡不强制；上海标准需 2 针',
      };
    },
  },
  {
    key: 'jev',
    name: '乙脑疫苗 (JEV)',
    presetTitle: '乙脑疫苗 (JEV) 第3针',
    match: (r) => /\bJEV\b|乙脑/i.test(r.title),
    sgRule: '非 NCIS 常规',
    shRule: '上海入托入学必查：灭活苗共 4 针（8 月两针 + 2 岁 + 6 岁）',
    evaluate(records, months) {
      const n = records.length;
      if (n >= 4) return { status: 'done', progress: `${n}/4 针`, nextHint: '上海乙脑灭活 4 针全程已完成' };
      if (n === 3) {
        return {
          status: months >= 72 ? 'action-sh' : 'upcoming',
          progress: '3/4 针',
          nextHint: '2 岁加强已完成；上海 6 岁需打第 4 针（新加坡不强制）',
        };
      }
      return {
        status: months >= 24 ? 'action-sh' : 'upcoming',
        progress: `${n}/4 针（灭活苗）`,
        nextHint: '新加坡不强制；若回上海上学，乙脑灭活苗需在 2 岁补第 3 针、6 岁第 4 针',
      };
    },
  },
  {
    key: 'rot',
    name: '轮状病毒疫苗 (Rot/RV)',
    presetTitle: '轮状病毒疫苗 (Rot/RV)',
    match: (r) => /\b(Rot|RV)\b|轮状/i.test(r.title),
    sgRule: '非 NCIS 常规（婴儿期自费可选）',
    shRule: '非免疫规划（婴儿期自费可选）',
    evaluate(records) {
      const n = records.length;
      if (n >= 3) return { status: 'done', progress: `${n}/3 剂`, nextHint: '婴儿期五价轮状全程已完成' };
      return { status: 'done', progress: `${n} 剂`, nextHint: '已超婴儿期接种窗口，无需补种' };
    },
  },
  {
    key: 'hfmd',
    name: '手足口疫苗 (HFMD/EV71)',
    presetTitle: '手足口疫苗 (HFMD/EV71)',
    match: (r) => /\b(HFMD|EV71)\b|手足口/i.test(r.title),
    sgRule: '非 NCIS 常规',
    shRule: '非免疫规划推荐（共 2 针）',
    evaluate(records) {
      const n = records.length;
      if (n >= 2) return { status: 'done', progress: `${n}/2 针`, nextHint: 'EV71 手足口 2 针全程已完成' };
      return { status: 'upcoming', progress: `${n}/2 针`, nextHint: '可按需补足第 2 针' };
    },
  },
];

export function evaluateVaccinationMatrix(medicalRecords, birthdayIso) {
  const months = ageMonthsNow(birthdayIso);
  const vaccineRecords = medicalRecords.filter((r) => r.type === '疫苗接种' || /\b(BCG|HepB|MMR|DTaP|Tdap|IPV|Hib|PCV|Var|Flu|MCV|HepA|JEV|Rot|EV71|HFMD)\b|疫苗/i.test(r.title));

  return VACCINE_STANDARDS.map((item) => {
    const matched = vaccineRecords
      .filter((r) => item.match(r))
      .sort((a, b) => String(a.date).localeCompare(String(b.date)));
    const result = item.evaluate(matched, months, birthdayIso);
    const lastDate = matched.length ? matched[matched.length - 1].date : '';
    return {
      key: item.key,
      name: item.name,
      presetTitle: item.presetTitle,
      sgRule: item.sgRule,
      shRule: item.shRule,
      matchedCount: matched.length,
      lastDate,
      ...result,
    };
  });
}
