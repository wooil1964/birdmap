// Read-only Cloudflare GraphQL: invocations by script/version/status since a time. Token from the local wrangler login, never printed.
import { readFileSync } from 'node:fs'; import { join } from 'node:path';
// usage: node worker-errors.mjs <ISO time, e.g. 2026-12-03T09:31:00Z>
const since = process.argv[2];
const token = /^oauth_token\s*=\s*"([^"]+)"/m.exec(readFileSync(join(process.env.APPDATA, 'xdg.config/.wrangler/config/default.toml'), 'utf8'))[1];
const query = `query($a:String!,$s:Time!){viewer{accounts(filter:{accountTag:$a}){workersInvocationsAdaptive(limit:100,filter:{datetime_geq:$s,scriptName_in:["birdmap-reports","birdmap-reports-admin"]}){sum{requests errors subrequests}dimensions{scriptName scriptVersion status}}}}}`;
const r = await fetch('https://api.cloudflare.com/client/v4/graphql', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ query, variables: { a: '1d697c22a32447b386b9fac6a3538597', s: since } }) });
const j = await r.json(); if (j.errors?.length) { console.log('ERR', JSON.stringify(j.errors.map(e => e.message))); process.exit(1); }
for (const x of j.data.viewer.accounts[0].workersInvocationsAdaptive) console.log(x.dimensions.scriptName, x.dimensions.scriptVersion.slice(0, 8), x.dimensions.status, 'req', x.sum.requests, 'err', x.sum.errors);
