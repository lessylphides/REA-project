// 앱이 자동으로 놓은 노란 주차금지 선을 떠서 yellow.json 에 저장 (wrangler dev 8787 필요). 평면도 도구(build.cjs)가 읽음
const { chromium, devices } = require('playwright'), fs = require('fs'), path = require('path');
(async () => {
  const b = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const p = await (await b.newContext({ ...devices['iPhone 13'] })).newPage();
  await p.goto('http://localhost:8787/?time=14&debug'); await p.waitForFunction(() => window.__geo && __geo.yellow && __geo.yellow.length, null, { timeout: 60000 });
  const y = await p.evaluate(() => __geo.yellow);
  fs.writeFileSync(path.join(__dirname, 'yellow.json'), JSON.stringify(y)); console.log('노란 선', y.length, '개'); await b.close();
})();
