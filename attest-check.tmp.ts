import { runs } from '@trigger.dev/sdk';
const jobs: Record<string,string> = {
  'run_06hah5gc731vaflphh9anuepa2':'517 unproven-change/exact',
  'run_06hah5gcnqgh87tl2j8m5pa8a2':'344 rattestations/delegate',
  'run_06hah5gd8jiicbrbhdvqbsuoa2':'7   hognose/boxdump',
  'run_06hah5gdp5nll1r6dpjnu34ia2':'248 rattle-stack/ascii',
  'run_06hah5gea8aaimg4nm6et4lva2':'12  Rattle-Fang/root',
  'run_06hah5georl9ot7mk41u2k6aa2':'5   upstream/zlib',
  'run_06hah5gfcii4j0pbhl43bhe1a2':'6   upstream/ray_tracer',
  'run_06hah5gfu1lovmpmjhbkqbrba2':'509 rattle-trigger/fixture',
  'run_06hah5gge18trfpu1btdkceba2':'15  rattle-docker/hello',
  'run_06hah5gh12mnsa7ntgot3peta2':'10  rattle-kit/policy',
  'run_06hah5ghfu70jta6gdljumqaa2':'13  rattle-guide/starter',
  'run_06hah5gi2r94ia4vprqorim2a2':'246 rattlebench/templates',
};
for (const [id, label] of Object.entries(jobs)) {
  const r = await runs.retrieve(id);
  const o = r.output as any;
  const line = o
    ? `${o.verified_boundary ?? o.verification_status} | mismatch:${o.mismatch} | ${(o.verification_error||'').slice(0,90)}`
    : String(r.error?.message || r.metadata?.phase || '').slice(0,90);
  console.log(label.padEnd(28), r.status.padEnd(10), line);
}
