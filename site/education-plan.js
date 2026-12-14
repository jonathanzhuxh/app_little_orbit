// Dual-city (Singapore × Shanghai) schooling timeline & stay-vs-return decision engine.
// Pure zero-dependency module; computes cohort years dynamically from birthdayIso.

function parseYear(birthdayIso) {
  const m = String(birthdayIso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return { year: 2023, month: 1, day: 1 };
  return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
}

export function computeEducationMilestones(birthdayIso) {
  const { year, month } = parseYear(birthdayIso);
  // Singapore: calendar-year cohort (Jan 1 – Dec 31). P1 entry = birthYear + 7 (Jan), registration = birthYear + 6 (May–Oct).
  const sgP1EntryYear = year + 7;
  const sgP1RegYear = year + 6;
  const sgK1Year = year + 5;
  const sgN2Year = year + 4;

  // Shanghai: Sep 1 – Aug 31 cohort. Children born Sep–Dec enter next calendar year's Sep cohort.
  const shCohortBase = month >= 9 ? year + 1 : year;
  const shSmallYear = shCohortBase + 3; // 小班 Sep
  const shMidYear = shCohortBase + 4;   // 中班 Sep
  const shBigYear = shCohortBase + 5;   // 大班 Sep
  const shP1Year = shCohortBase + 6;    // 幼升小 Sep (registration Apr–May of shP1Year)

  return {
    sgN2Year,
    sgK1Year,
    sgP1RegYear,
    sgP1RegTarget: `${sgP1RegYear}-05`,
    sgP1EntryYear,
    sgP1EntryTarget: `${sgP1EntryYear}-01`,
    shSmallYear,
    shMidYear,
    shBigYear,
    shP1Year,
    shP1RegTarget: `${shP1Year}-04`,
    shP1EntryTarget: `${shP1Year}-09`,
    hasBufferMonths: month >= 9 ? 8 : 0,
  };
}

export function buildDecisionLights(milestones, profile, eduMeta) {
  const { sgP1RegYear, sgP1EntryYear, shP1Year } = milestones;
  const hasPrNote = eduMeta?.sgIdentityStatus || (profile?.prTargetDate ? `当前 DP（PR 目标 ${profile.prTargetDate}）` : '当前 DP');
  const shHukou = eduMeta?.shHukouStatus || '户口与产证状态待在档案补充';

  return [
    {
      level: 'green',
      badge: '🟢 绿灯 · 稳健留新（最优）',
      title: 'PR 获批或身份稳固，走新加坡政府小学主路径',
      conditions: [
        `核心条件：家庭 EP/PR 身份稳定（${hasPrNote}）且经济可承受。`,
        `若 PR 在 ${sgP1RegYear} 年中前获批，可直接参加 MOE P1 Phase 2B（社区/学校义工）或 Phase 2C，进本地政府小学且学费极低。`,
      ],
      actions: [
        `${milestones.sgK1Year} 年（K1）前研究 1km/2km 内目标政府小学与历年 Phase 2C 抽签率。`,
        `若冲热门学校 Phase 2B，需提前 1–2 年报名社区或学校义工（满 40 小时）。`,
      ],
    },
    {
      level: 'amber',
      badge: '🟡 黄灯 · 过渡留新（备选）',
      title: '仍为 DP 国际生，以 Phase 3 或本地私立小学过渡（不考虑国际学校）',
      conditions: [
        `核心条件：${sgP1RegYear} 年报名时 PR 尚未获批，但 EP 工作稳定，且家庭经济可承受本地私立小学学费（不考虑高学费国际学校）。`,
        '先稳住新加坡生活与学业节奏，不强求一步到位进政府小学。',
      ],
      actions: [
        `${sgP1RegYear}-05 至 06 务必先提交 MOE P1 Phase 3 国际生意向书（不浪费公办摇号机会）。`,
        `同步锁定 1–2 所本地私立小学作过渡备选（核对学费、通勤与入学测试；不考虑国际学校）；后续获 PR 或通过 AEIS 仍可转回政府小学。`,
      ],
    },
    {
      level: 'red',
      badge: '🔴 红灯 · 必须启动回沪退路',
      title: 'EP/身份断档且无 PR，或私立小学教育成本超出家庭预算',
      conditions: [
        '触发红线：长期准证（EP/DP）断档无法续签且未获 PR；或未能进入政府小学且本地私立小学费用/综合成本超出家庭经济预期（不考虑国际学校）。',
        `上海退路底气：${shHukou}。`,
      ],
      actions: [
        `学龄前撤退（${milestones.shSmallYear}–${milestones.shBigYear}）：盯住每年 4–5 月上海幼儿园统一报名（9 月入园），提前 3–6 个月通知租客腾退。`,
        `幼升小黄金死线（最晚 ${shP1Year}-03 前）：赶 ${shP1Year}-04–05 上海幼升小信息登记与公民同招（新加坡 P1 在 ${sgP1RegYear}-05–10 出结果，比上海幼升小早 6–10 个月，天然有充足撤退缓冲）。`,
        `小学阶段撤退（${shP1Year}-09 以后）：走上海中小学寒暑假跨国转学插班窗口（每年 1 月 / 7 月）。`,
      ],
    },
  ];
}

export function buildDualCityTimeline(milestones) {
  const { sgN2Year, sgK1Year, sgP1RegYear, sgP1EntryYear, shSmallYear, shMidYear, shBigYear, shP1Year } = milestones;
  const currentYear = new Date().getFullYear();

  const rows = [
    {
      year: sgN2Year - 1,
      yearLabel: `${sgN2Year - 1} 年`,
      sgStage: '幼儿园 N1 → N2',
      sgDetail: '完成入园适应；按自然年于年底升入 N2。',
      shStage: '未到入园月龄',
      shDetail: '自然年 9 月后出生属次年届，上海尚未到小班报名窗口；可安心在新加坡过渡。',
      decisionNote: '保持现状，观察幼儿园适应度与家庭工作稳定性。',
    },
    {
      year: sgN2Year,
      yearLabel: `${sgN2Year} 年`,
      sgStage: '幼儿园 N2 · 关键身份年',
      sgDetail: '推进家庭 PR 申请与材料核对；关注 DP 续签节点。',
      shStage: `${shSmallYear}-04–05 小班报名 / 09 入园`,
      shDetail: '若本年需回上海，须在 4–5 月完成上海幼儿园小班信息登记（9 月入园）。',
      decisionNote: '优先推进 PR 申请；如无回沪计划，跳过上海小班报名即可。',
    },
    {
      year: sgK1Year,
      yearLabel: `${sgK1Year} 年`,
      sgStage: '幼儿园 K1 · 小学调研年',
      sgDetail: '盘点 1km/2km 政府小学与历年 Phase 2C 抽签率；若冲 Phase 2B 需最晚今年启动义工；同步了解本地私立小学学费与招生要求（不考虑国际学校）。',
      shStage: `${shMidYear}-04–05 中班插班 / 09 升中班`,
      shDetail: '若本年回沪，走上海幼儿园中班插班/转园流程（提前核对租约腾退）。',
      decisionNote: '结合 PR 审批进度与家庭预算，敲定 2029 年 P1 报名主方案（政府小学 vs 本地私立小学）。',
    },
    {
      year: sgP1RegYear,
      yearLabel: `${sgP1RegYear} 年（关键分水岭）`,
      sgStage: '幼儿园 K2 · P1 小一报名（5–10 月）',
      sgDetail: '5–6 月 DP 国际生交 Phase 3 意向书；7–8 月 PR 走 Phase 2B/2C；10 月前后全部公办结果尘埃落定。',
      shStage: `${shBigYear}-09 升大班`,
      shDetail: '上海仍处于幼儿园大班阶段，距离幼升小还有整整一年缓冲。',
      decisionNote: '若 10 月公办落空且决定不读私立小学，有 5–6 个月充裕时间安排上海房屋腾退，无缝衔接次年 4 月上海幼升小。',
    },
    {
      year: sgP1EntryYear,
      yearLabel: `${sgP1EntryYear} 年（入学年）`,
      sgStage: `${sgP1EntryYear}-01 正式升入新加坡 P1`,
      sgDetail: '1 月开学入读政府小学或本地私立小学一年级，同步安排 Student Care 托管与通学动线。',
      shStage: `${shP1Year}-04–05 幼升小登记 / 09 入小学一年级`,
      shDetail: '上海幼升小信息登记（4 月）、公办验证/民办摇号（5 月）、9 月 1 日正式入一年级（最晚撤退准备死线：3 月前）。',
      decisionNote: '新加坡 P1 比上海早开学 8 个月；一旦确定留新，上海幼升小可直接放弃，日后若回沪走小学插班。',
    },
    {
      year: sgP1EntryYear + 1,
      yearLabel: `${sgP1EntryYear + 1} 年及以后`,
      sgStage: '小学 P2–P6（小五 Tdap-IPV / 小六 PSLE）',
      sgDetail: '私立小学在读生如后续获 PR 或通过 AEIS 考试可申请转入政府小学；小六参加 PSLE 分流。',
      shStage: '中小学跨国转学插班（每年 1 月 / 7 月）',
      shDetail: '持新加坡在读证明与学籍材料，在寒暑假窗口向对口区教育局申请转学插班（人户一致统筹或对口安排）。',
      decisionNote: '此阶段回沪不再受幼升小单次窗口限制，按学期寒暑假衔接即可。',
    },
  ];

  return rows.map((row) => ({
    ...row,
    isCurrent: row.year === currentYear,
    isPast: row.year < currentYear,
  }));
}
