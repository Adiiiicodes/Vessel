// stands in for sandbox-base/page-probe.mjs in tests: prints the recorded report (plus the argv it got, and whether it could see
// secret-looking variables, to prove the env scrub), preceded by a noise line the parser must skip
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const report = JSON.parse(fs.readFileSync(fileURLToPath(new URL('./probe-broken-page.json', import.meta.url)), 'utf8'));
report.argv = process.argv.slice(2);
report.sawSecret = Boolean(process.env.SOME_API_KEY || process.env.ASTRA_BROKER_TOKEN);
console.log('noise line that is not json');
console.log(JSON.stringify(report));
