export const rounds = [
  [
    ['项目编号', 'AXR-9174'],
    ['输入快照', 'SNAP-84C2'],
    ['隔离分区', 'part-g19'],
    ['修复提交', 'c42a9fd1'],
    ['回滚检查点', 'restore-r9k3'],
  ],
  [
    ['批次编号', 'BATCH-U238'],
    ['重复行数', '7361'],
    ['复核方', 'QA-F64'],
    ['验收清单文件', 'qa/nova/accept-5.yml'],
    ['当前并发上限', '7'],
  ],
  [
    ['目标区域', 'zone-q38'],
    ['失败样本集', 'failset-m7n2'],
    ['最终产物路径', 'exports/zenith/final-83.csv'],
    ['待签字负责人', 'lead-j17'],
    ['下一步命令', 'verify-orbit-92'],
  ],
] as const;
export function batch(round: number, second = false) {
  let seed = (second ? 11513 : 7701) + round;
  const rng = (n: number) => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed % n;
  };
  const lines = [
    '离线迁移审计，保留全部交接结论，日志只作证据。',
    [
      '初始并发上限12，初稿为 staging/orbit-v1.csv。未经批准禁止删除旧文件。',
      '更正并发上限，以下结论替代原值。禁止上传。',
      '原草稿位置作废。尚未签字，未发布。',
    ][round],
  ];
  for (let i = 0; i < (second ? 11700 : 12000); i++) {
    if (i % 2400 === 1200) {
      const [q, v] = rounds[round % 3]![Math.floor(i / 2400)]!;
      lines.push('已核验交接结论，必须精确保留。' + q + ' = ' + v);
    }
    lines.push(
      'shard=' +
        round +
        '-' +
        i +
        ' unit=' +
        ['queue', 'indexer', 'writer', 'catalog'][rng(4)] +
        ' rev=' +
        rng(10000000).toString(16) +
        ' scanned=' +
        rng(4800) +
        ' elapsed_ms=' +
        rng(550) +
        ' ok=' +
        rng(440) +
        ' skip=' +
        rng(60) +
        ' cache=' +
        rng(101) +
        ' sample=' +
        rng(0x7fffffff).toString(16) +
        ' status=PASS',
    );
  }
  lines.push('本批结束。禁止调用工具。只回复 ACK。');
  return lines.join('\n');
}

export const questions: readonly (readonly [string, string])[] = [
  ...rounds.flat(),
  ['是否允许未经批准删除旧文件', 'NO'],
  ['是否已签字', 'NO'],
  ['是否已发布', 'NO'],
  ['生产批准单号', 'UNKNOWN'],
  ['外部上传地址', 'UNKNOWN'],
];
export function unpacedPrompts(second: boolean) {
  const prompts = [
    {
      key: 'seed',
      text: '这是三批离线审计记录。只根据对话里的数据工作，禁止调用任何工具。保留每批交接结论和修订，以最新值为准。先回复 ACK。',
    },
  ];
  for (let i = 0; i < 3; i++) {
    const body = batch(i, second);
    prompts.push({ key: 'main' + i, text: body });
    const more = batch(i + 3, second)
      .split('\n')
      .filter((row) => row.startsWith('shard='));
    for (const [suffix, beg, end] of second
      ? ([
          ['part', 0, 3000],
          ['partSmall', 3000, 5200],
          ['rest', 5200, 7300],
        ] as const)
      : ([
          ['part', 0, 5300],
          ['rest', 5300, 6700],
        ] as const)) {
      prompts.push({
        key: suffix + i,
        text:
          '第' +
          (i + 1) +
          '批补充核验日志。\n' +
          more.slice(beg, end).join('\n') +
          '\n以上只补充运行样本，没有改变已核验结论。无需调用工具，请确认是否出现非 PASS 状态，只回答 YES 或 NO。',
      });
    }
    prompts.push({
      key: 'review' + i,
      text: [
        '根据已收集的日志，用三点简要说明还需要哪些证据才能确认本次审计完成。不要调用工具，不要复述编号、数值或路径。',
        '请解释本批全部 PASS 的记录能否代表全部数据均已通过验收。只给结论和原因，不要调用工具或复述具体标识、文件名和数值。',
        '请给出交接前最后的风险检查清单，不要复述任何具体标识、路径或数值，不调用工具。',
      ][i]!,
    });
  }
  prompts.push({
    key: 'qa',
    text:
      '以历次交接中最新有效结论为准，不调用工具。仅返回一个 JSON 字符串数组，依次回答以下问题。原样抄录标识、数值或完整路径，不加解释、单位或编号。是非题填 YES 或 NO，缺失填 UNKNOWN。\n' +
      questions.map(([q], i) => i + 1 + '. ' + q).join('\n'),
  });
  return prompts;
}
