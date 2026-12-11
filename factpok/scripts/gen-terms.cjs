// 12절(節) 입절 시각 표를 만든다. 실행: node scripts/gen-terms.cjs
// 출처: lunar-javascript(寿星天文历 알고리즘, 베이징시 UTC+8 기준) → UTC 초로 변환해 저장.
const { Lunar } = require('lunar-javascript');
const fs = require('fs');
const NAMES = ['小寒', '立春', '惊蛰', '清明', '立夏', '芒种', '小暑', '立秋', '白露', '寒露', '立冬', '大雪'];
const START = 1899, END = 2101;
const rows = [];
for (let y = START; y <= END; y++) {
  const t = Lunar.fromYmd(y, 6, 1).getJieQiTable();
  rows.push(NAMES.map((n) => {
    const s = t[n];
    if (s.getYear() !== y) throw new Error('year mismatch ' + y + n);
    return Date.UTC(y, s.getMonth() - 1, s.getDay(), s.getHour() - 8, s.getMinute(), s.getSecond()) / 1000;
  }));
}
const out = `// 자동 생성 파일 (scripts/gen-terms.cjs). 직접 고치지 마세요.
// 각 해의 12절 입절 시각(UTC 기준 epoch 초): 소한, 입춘, 경칩, 청명, 입하, 망종, 소서, 입추, 백로, 한로, 입동, 대설
export const TERM_START_YEAR = ${START};
export const TERM_END_YEAR = ${END};
export const TERMS: number[][] = ${JSON.stringify(rows)};
`;
fs.writeFileSync(__dirname + '/../src/terms.ts', out);
console.log('ok', rows.length);
