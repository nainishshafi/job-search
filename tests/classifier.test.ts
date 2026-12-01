import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DB_COMMANDS } from '../src/cli/commands.js';
import {
  buildClassifierSnapshot, validateClassifierReview,
  type ClassifierReview, type ClassifierRubric, type ClassifierSnapshot,
} from '../src/classifier.js';
import { openDatabase, upsertJobs, type StoredJob } from '../src/db/client.js';
import { projectInputHash } from '../src/db/project-analysis.js';
import type { JobListing } from '../src/sources/types.js';

const rubric: ClassifierRubric = {
  version: 1,
  dimensions: {
    domain: { Government: 'Public sector work', Private: 'Private sector work', Unclear: 'Insufficient evidence' },
    role: { Developer: 'Software development', Unclear: 'Insufficient evidence' },
    technology: { TypeScript: 'TypeScript language', SQLite: 'SQLite database', Unclear: 'Insufficient evidence' },
  },
};
const now = new Date('2026-01-10T12:00:00.000Z');
function fixture(count = 6, dbPath = ':memory:') {
  const db = openDatabase(dbPath);
  upsertJobs(db, Array.from({ length: count }, (_, i): JobListing => ({
    source: 'mycareersfuture', externalId: `classifier-${i}`, url: `https://example.test/${i}`,
    title: `Developer ${i}`, company: 'Example company', location: 'Singapore',
    salaryMin: null, salaryMax: null, salaryCurrency: 'SGD', salaryInterval: null,
    employmentType: null, descriptionSnippet: `Build TypeScript services using SQLite. ID: ${i}`,
    skills: [], postedAt: '2020-01-01',
  })));
  db.prepare(`UPDATE jobs SET project_type = CASE WHEN id % 2 = 0 THEN 'Private' ELSE 'Government' END,
    project_reasoning = 'Legacy example, not ground truth', status = 'applied', notes = 'Preserve me'`).run();
  return db;
}
type ReviewInput = Omit<ClassifierReview, 'reviewedAt'>;
function review(snapshot: ClassifierSnapshot): ReviewInput {
  return {
    snapshotAt: snapshot.snapshotAt, sampleLimit: snapshot.sampleLimit, sampleSeed: snapshot.sampleSeed,
    rubricVersion: snapshot.rubricVersion, rubricHash: snapshot.rubricHash,
    corpusCount: snapshot.corpusCount, model: 'harness-test-model',
    decisions: snapshot.jobs.map((job) => ({
      id: job.id, input_hash: job.input_hash,
      domain: { label: 'Private', score: 61, evidence: job.company, reasoning: 'Test-supplied assessment.' },
      role: { label: 'Developer', score: 90, evidence: job.title, reasoning: 'Test-supplied assessment.' },
      technology: {
        labels: ['TypeScript', 'SQLite'], score: 80,
        evidence: 'TypeScript services using SQLite', reasoning: 'Test-supplied assessment.',
      },
    })),
  };
}
function changed(input: ReviewInput, change: (value: ReviewInput) => void): ReviewInput {
  const copy = structuredClone(input);
  change(copy);
  return copy;
}

describe('harness classifier snapshots', () => {
  it('reads the whole corpus and exports bounded, diverse, deterministic source examples without writes', (t) => {
    const db = fixture(503);
    t.after(() => db.close());
    db.prepare("UPDATE jobs SET project_type = '__proto__' WHERE id = 503").run();
    db.prepare('UPDATE jobs SET project_type = NULL, description_snippet = NULL WHERE id = 502').run();
    const snapshot = buildClassifierSnapshot(db, rubric, 40, now);
    if (snapshot.existingDomainCounts.Government !== 251) {
        console.log('Domain counts:', snapshot.existingDomainCounts);
    }
    assert.equal(snapshot.corpusCount, 503);
    assert.equal(snapshot.jobs.length, 40);
    assert.equal(snapshot.existingDomainCounts.Private, 250);
    assert.equal(snapshot.existingDomainCounts.Government, 251);
    assert.equal(snapshot.existingDomainCounts.Unclear, 1);
    assert.equal(snapshot.existingDomainCounts.__proto__, 1);
    assert.equal(snapshot.jobs.filter((j) => j.previousDomain === 'Government').length, 19);
    assert.equal(snapshot.jobs.filter((j) => j.previousDomain === 'Private').length, 19);
    assert.equal(snapshot.jobs.filter((j) => j.previousDomain === null).length, 1);
    assert.ok(snapshot.jobs.every((j) => j.input_hash === projectInputHash(db.prepare('SELECT * FROM jobs WHERE id = ?').get(j.id) as StoredJob)));
    const snapshot2 = buildClassifierSnapshot(db, rubric, 40, now);
    assert.deepEqual(snapshot2.jobs, snapshot.jobs);
  });

  it('rotates groups by UTC day without depending on a previous review and replays the original sample', (t) => {
    const RealDate = global.Date;
    const mockDate = function (...args: any[]) {
      if (args.length === 0) return new RealDate(now);
      return new (RealDate as any)(...args);
    };
    mockDate.now = () => now.getTime();
    mockDate.UTC = RealDate.UTC;
    mockDate.parse = RealDate.parse;
    Object.setPrototypeOf(mockDate, RealDate);
    t.mock.method(global, 'Date', mockDate);
    t.mock.method(Date, 'now', () => now.getTime());

    const db = fixture();
    t.after(() => db.close());
    const first = buildClassifierSnapshot(db, rubric, 4, now);
    const second = buildClassifierSnapshot(db, rubric, 4, new Date(now.getTime() + 86400000));
    assert.notDeepEqual(first.jobs.map((j) => j.id), second.jobs.map((j) => j.id));
    assert.equal(first.reviewDue, true);
    const input = review(first);
    const validated = validateClassifierReview(db, rubric, { ...input, reviewedAt: now.toISOString() });
    assert.equal(buildClassifierSnapshot(db, rubric, 4, now, validated).reviewDue, false);
    assert.equal(buildClassifierSnapshot(db, rubric, 4, new Date(now.getTime() + 6 * 86400000), validated).reviewDue, false);
    assert.equal(buildClassifierSnapshot(db, rubric, 4, new Date(now.getTime() + 7 * 86400000), validated).reviewDue, true);
  });

  it('reserves Unclear examples and spreads truncated rounds across late alphabetic groups', (t) => {
    const db = openDatabase(':memory:');
    t.after(() => db.close());
    upsertJobs(db, Array.from({ length: 50 }, (_, i): JobListing => ({
      source: 'mycareersfuture', externalId: `diversity-${i}`, url: `https://example.test/${i}`,
      title: `Job ${i}`, company: 'Diversity Corp', location: 'Singapore',
      salaryMin: null, salaryMax: null, salaryCurrency: 'SGD', salaryInterval: null,
      employmentType: null, descriptionSnippet: `Diversity snippet ${i}`,
      skills: [], postedAt: '2020-01-01',
    })));
    db.prepare(`UPDATE jobs SET project_type = CASE
      WHEN id <= 4 THEN 'Zzz'
      WHEN id <= 8 THEN 'Aaa'
      WHEN id <= 12 THEN 'Bbb'
      ELSE NULL END`).run();
    const snapshot = buildClassifierSnapshot(db, rubric, 10, now);
    const types = snapshot.jobs.map((j) => j.previousDomain);
    assert.equal(types.filter((t) => t === null).length, 2);
    assert.equal(types.filter((t) => t === 'Aaa').length, 3);
    assert.equal(types.filter((t) => t === 'Bbb').length, 3);
    assert.equal(types.filter((t) => t === 'Zzz').length, 2);
  });

  it('includes late government, healthcare and manufacturing groups when all groups fit', (t) => {
    const db = openDatabase(':memory:');
    t.after(() => db.close());
    upsertJobs(db, Array.from({ length: 6 }, (_, i): JobListing => ({
      source: 'mycareersfuture', externalId: `fit-${i}`, url: `https://example.test/${i}`,
      title: `Job ${i}`, company: 'Fit Corp', location: 'Singapore',
      salaryMin: null, salaryMax: null, salaryCurrency: 'SGD', salaryInterval: null,
      employmentType: null, descriptionSnippet: `Fit snippet ${i}`,
      skills: [], postedAt: '2020-01-01',
    })));
    db.prepare("UPDATE jobs SET project_type = 'Government' WHERE id IN (1, 2)").run();
    db.prepare("UPDATE jobs SET project_type = 'Healthcare' WHERE id IN (3, 4)").run();
    db.prepare("UPDATE jobs SET project_type = 'Manufacturing' WHERE id IN (5, 6)").run();
    const snapshot = buildClassifierSnapshot(db, rubric, 10, now);
    const types = snapshot.jobs.map((j) => j.previousDomain).sort();
    assert.deepEqual(types, ['Government', 'Government', 'Healthcare', 'Healthcare', 'Manufacturing', 'Manufacturing']);
  });

  it('canonicalizes rubric keys and invalidates reviews on version or definition changes', (t) => {
    const RealDate = global.Date;
    const mockDate = function (...args: any[]) {
      if (args.length === 0) return new RealDate(now);
      return new (RealDate as any)(...args);
    };
    mockDate.now = () => now.getTime();
    mockDate.UTC = RealDate.UTC;
    mockDate.parse = RealDate.parse;
    Object.setPrototypeOf(mockDate, RealDate);
    t.mock.method(global, 'Date', mockDate);
    t.mock.method(Date, 'now', () => now.getTime());

    const db = fixture();
    t.after(() => db.close());
    const snapshot = buildClassifierSnapshot(db, rubric, 4, now);
    const input = review(snapshot);
    const validated = validateClassifierReview(db, rubric, { ...input, reviewedAt: now.toISOString() });
    assert.equal(buildClassifierSnapshot(db, rubric, 4, now, validated).reviewDue, false);
    assert.equal(buildClassifierSnapshot(db, { ...rubric, version: 2 }, 4, now, validated).reviewDue, true);
    const rearranged = { ...rubric, dimensions: { technology: rubric.dimensions.technology, role: rubric.dimensions.role, domain: rubric.dimensions.domain } };
    assert.equal(buildClassifierSnapshot(db, rearranged, 4, now, validated).reviewDue, false);
    const changed = { ...rubric, dimensions: { ...rubric.dimensions, domain: { ...rubric.dimensions.domain, Government: 'Modified' } } };
    assert.equal(buildClassifierSnapshot(db, changed, 4, now, validated).reviewDue, true);
  });

  it('marks missing, malformed, changed-source and seven-day-old reviews due', (t) => {
    const RealDate = global.Date;
    const mockDate = function (...args: any[]) {
      if (args.length === 0) return new RealDate(now);
      return new (RealDate as any)(...args);
    };
    mockDate.now = () => now.getTime();
    mockDate.UTC = RealDate.UTC;
    mockDate.parse = RealDate.parse;
    Object.setPrototypeOf(mockDate, RealDate);
    t.mock.method(global, 'Date', mockDate);
    t.mock.method(Date, 'now', () => now.getTime());

    const db = fixture();
    t.after(() => db.close());
    const snapshot = buildClassifierSnapshot(db, rubric, 4, now);
    assert.equal(snapshot.reviewDue, true);
    assert.equal(buildClassifierSnapshot(db, rubric, 4, now, {}).reviewDue, true);
    assert.equal(buildClassifierSnapshot(db, rubric, 4, now, { reviewedAt: now.toISOString() }).reviewDue, true);
    const input = review(snapshot);
    const validated = validateClassifierReview(db, rubric, { ...input, reviewedAt: now.toISOString() });
    assert.equal(buildClassifierSnapshot(db, rubric, 4, now, validated).reviewDue, false);
    db.prepare("UPDATE jobs SET title = 'Changed' WHERE id = 1").run();
    assert.equal(buildClassifierSnapshot(db, rubric, 4, now, validated).reviewDue, true);
  });
});

describe('harness classifier review validation', () => {
  it('rejects database, rubric and reserved artifact output collisions before any writes', async (t) => {
    const originalCwd = process.cwd();
    const directory = fs.mkdtempSync(path.join(originalCwd, 'data', 'classifier-test-'));
    const dbPath = path.join(directory, 'jobs.db');
    const db = fixture(6, dbPath);
    try {
      fs.mkdirSync(path.join(directory, 'config'), { recursive: true });
      fs.mkdirSync(path.join(directory, 'data', 'classifier'), { recursive: true });
      fs.writeFileSync(path.join(directory, 'config', 'job-classifier.json'), JSON.stringify(rubric));
      process.chdir(directory);
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        await assert.rejects(async () => DB_COMMANDS.classifier(db, { out: dbPath + suffix }), /protected review artifacts/);
      }
      const rubricPath = path.resolve('config/job-classifier.json');
      await assert.rejects(async () => DB_COMMANDS.classifier(db, { out: rubricPath }), /protected review artifacts/);
      const latestPath = path.resolve('data/classifier/latest-review.json');
      fs.writeFileSync(latestPath, 'Protected latest');
      await assert.rejects(async () => DB_COMMANDS.classifier(db, { out: latestPath }), /protected review artifacts/);
      const auditPath = path.resolve('data/classifier/review-2026.json');
      fs.writeFileSync(auditPath, 'Protected audit');
      const auditAlias = path.resolve('audit-alias.json');
      fs.linkSync(auditPath, auditAlias);
      await assert.rejects(async () => DB_COMMANDS.classifier(db, { out: auditAlias }), /protected review artifacts/);
    } finally {
      process.chdir(originalCwd);
      db.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('repairs malformed latest JSON through the CLI while rejecting invalid imports before writes', async (t) => {
    const RealDate = global.Date;
    const mockDate = function (...args: any[]) {
      if (args.length === 0) return new RealDate(now);
      return new (RealDate as any)(...args);
    };
    mockDate.now = () => now.getTime();
    mockDate.UTC = RealDate.UTC;
    mockDate.parse = RealDate.parse;
    Object.setPrototypeOf(mockDate, RealDate);
    t.mock.method(global, 'Date', mockDate);
    t.mock.method(Date, 'now', () => now.getTime());

    const originalCwd = process.cwd();
    const directory = fs.mkdtempSync(path.join(originalCwd, 'data', 'classifier-test-'));
    const db = fixture();
    db.prepare('UPDATE jobs SET title = ?').run('Developer <img src=x onerror=alert(1)> [open](javascript:alert(1))');
    db.exec(`UPDATE jobs SET posted_at = CASE id
      WHEN 1 THEN '2026-01-02' WHEN 2 THEN '2026-01-04'
      WHEN 3 THEN '2026-01-03' WHEN 4 THEN '2026-01-01' ELSE posted_at END`);
    const before = db.prepare('SELECT * FROM jobs ORDER BY id').all();
    try {
      fs.mkdirSync(path.join(directory, 'config'));
      fs.writeFileSync(path.join(directory, 'config', 'job-classifier.json'), JSON.stringify(rubric));
      fs.mkdirSync(path.join(directory, 'data', 'classifier'), { recursive: true });
      const latestPath = path.join(directory, 'data', 'classifier', 'latest-review.json');
      fs.writeFileSync(latestPath, '{broken JSON');
      process.chdir(directory);
      assert.equal(await DB_COMMANDS.classifier(db, { limit: '4' }), 0);
      const snapshot = JSON.parse(fs.readFileSync('data/classifier/review-input.json', 'utf8')) as ClassifierSnapshot;
      assert.equal(snapshot.reviewDue, true);
      const inputPath = path.join(directory, 'decisions.json');
      const input = review(snapshot);
      fs.writeFileSync(inputPath, JSON.stringify({ ...input, decisions: input.decisions.slice(1) }));
      const filesBefore = fs.readdirSync('data/classifier').sort();
      await assert.rejects(async () => DB_COMMANDS.classifier(db, { input: inputPath }), /exact sample/);
      assert.deepEqual(fs.readdirSync('data/classifier').sort(), filesBefore);
      assert.equal(fs.readFileSync(latestPath, 'utf8'), '{broken JSON');
      fs.writeFileSync(inputPath, JSON.stringify({ ...input, sampleLimit: 1, decisions: input.decisions.slice(0, 1) }));
      await assert.rejects(async () => DB_COMMANDS.classifier(db, { input: inputPath }), /exported snapshot/);
      assert.deepEqual(fs.readdirSync('data/classifier').sort(), filesBefore);
      const historical = buildClassifierSnapshot(db, rubric, 4, new Date(now.getTime() - 10 * 86400000));
      fs.writeFileSync('data/classifier/pending-snapshot.json', JSON.stringify(historical));
      fs.writeFileSync(inputPath, JSON.stringify(review(historical)));
      await assert.rejects(async () => DB_COMMANDS.classifier(db, { input: inputPath }), /expired/);
      assert.equal(fs.readFileSync(latestPath, 'utf8'), '{broken JSON');
      fs.writeFileSync('data/classifier/pending-snapshot.json', JSON.stringify(snapshot));
      fs.writeFileSync(inputPath, JSON.stringify(input));
      await assert.rejects(async () => DB_COMMANDS.classifier(db, {
        input: inputPath, out: path.join(directory, 'config'),
      }));
      assert.equal(fs.readFileSync(latestPath, 'utf8'), '{broken JSON');
      const hardLinkPath = path.join(directory, 'latest-alias.json');
      fs.linkSync(latestPath, hardLinkPath);
      const writeFileSync = fs.writeFileSync;
      const writeMock = t.mock.method(fs, 'writeFileSync', ((file, ...args) => {
        if (String(file).endsWith('.md')) throw new Error('Simulated report failure');
        return writeFileSync(file, ...args);
      }) as typeof fs.writeFileSync);
      try {
        const aliases = [latestPath, hardLinkPath];
        if (process.platform === 'win32') aliases.push(latestPath.toUpperCase());
        for (const alias of aliases) {
          await assert.rejects(async () => DB_COMMANDS.classifier(db, {
            input: inputPath, out: alias,
          }), /Simulated report failure/);
          assert.equal(fs.readFileSync(latestPath, 'utf8'), '{broken JSON');
        }
        fs.unlinkSync(latestPath);
        const danglingPath = path.join(directory, 'dangling-latest.json');
        const lstatSync = fs.lstatSync;
        let restoreLstat = () => {};
        try {
          try {
            fs.symlinkSync(latestPath, danglingPath, 'file');
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
            // Windows without symlink privilege: exercise the same lstat/exists contract.
            const lstatMock = t.mock.method(fs, 'lstatSync', ((file, ...args) => String(file) === danglingPath ?
              { isSymbolicLink: () => true } : lstatSync(file, ...args)) as typeof fs.lstatSync);
            restoreLstat = () => lstatMock.mock.restore();
          }
          await assert.rejects(async () => DB_COMMANDS.classifier(db, {
            input: inputPath, out: danglingPath,
          }), /symlink target is missing/);
          assert.equal(fs.existsSync(latestPath), false);
        } finally {
          restoreLstat();
          writeFileSync(latestPath, '{broken JSON');
        }
      } finally {
        writeMock.mock.restore();
      }
      assert.equal(await DB_COMMANDS.classifier(db, { input: inputPath }), 0);
      const persisted = JSON.parse(fs.readFileSync(latestPath, 'utf8')) as ClassifierReview;
      assert.equal(persisted.decisions.length, 4);
      const auditFile = fs.readdirSync('data/classifier').find(file =>
        /^review-.*\.json$/.test(file) && file !== 'review-input.json' &&
        JSON.parse(fs.readFileSync(path.join('data/classifier', file), 'utf8')).review.reviewedAt === persisted.reviewedAt)!;
      const audit = JSON.parse(fs.readFileSync(path.join('data/classifier', auditFile), 'utf8'));
      assert.deepEqual(audit.review, persisted);
      assert.deepEqual(audit.sourceSnapshot.jobs, snapshot.jobs);
      const reportFile = fs.readdirSync('data/classifier').find(file => /^report-.*\.md$/.test(file))!;
      const reportText = fs.readFileSync(path.join('data/classifier', reportFile), 'utf8');
      assert.deepEqual([...reportText.matchAll(/^\| (\d+) \| (\d{4}-\d{2}-\d{2}) \|/gm)]
        .map(([, id, date]) => [id, date]), [
        ['2', '2026-01-04'], ['3', '2026-01-03'], ['1', '2026-01-02'], ['4', '2026-01-01'],
      ]);
      assert.ok(reportText.includes('&lt;img src=x onerror=alert\\(1\\)&gt;'));
      assert.ok(reportText.includes('\\[open\\]\\(javascript:alert\\(1\\)\\)'));
      assert.ok(!reportText.includes('<img'));
      assert.equal(await DB_COMMANDS.classifier(db, { limit: '4' }), 0);
      assert.equal(JSON.parse(fs.readFileSync('data/classifier/review-input.json', 'utf8')).reviewDue, false);
      assert.deepEqual(db.prepare('SELECT * FROM jobs ORDER BY id').all(), before);
    } finally {
      process.chdir(originalCwd);
      db.close();
      fs.rmSync(directory, { recursive: true, force: true });
      global.Date = RealDate;
    }
  });

  it('returns a typed detached review with generated reviewedAt and preserves all database rows', (t) => {
    const db = fixture();
    t.after(() => db.close());
    const input = review(buildClassifierSnapshot(db, rubric, 4, now));
    const before = db.prepare('SELECT * FROM jobs ORDER BY id').all();
    const start = Date.now();
    const validated = validateClassifierReview(db, rubric, { ...input, reviewedAt: 'spoofed', unrelated: 'ignored' });
    assert.ok(Date.parse(validated.reviewedAt) >= start && Date.parse(validated.reviewedAt) <= Date.now());
    assert.deepEqual(validated.decisions, input.decisions);
    assert.deepEqual(db.prepare('SELECT * FROM jobs ORDER BY id').all(), before);
    input.decisions[0].technology.labels.push('Unclear');
    assert.deepEqual(validated.decisions[0].technology.labels, ['TypeScript', 'SQLite']);
  });

  it('requires exact sample coverage and unchanged source hashes and corpus size', (t) => {
    const db = fixture(20);
    t.after(() => db.close());
    const snapshot = buildClassifierSnapshot(db, rubric, 4, now);
    const input = review(snapshot);
    assert.throws(() => validateClassifierReview(db, rubric, { ...input, decisions: input.decisions.slice(1) }), /exact sample/);
    assert.throws(() => validateClassifierReview(db, rubric, { ...input, decisions: [...input.decisions, input.decisions[0]] }), /exact sample/);
    assert.throws(() => validateClassifierReview(db, rubric,
      changed(input, (r) => r.decisions[0] = r.decisions[1])), /Duplicate/);
    assert.throws(() => validateClassifierReview(db, rubric, { ...input, decisions: Array(4) }), /exact sample/);
    assert.throws(() => validateClassifierReview(db, rubric, changed(input, (r) => r.decisions[0].id = 99999)), /out-of-sample/);
    assert.throws(() => validateClassifierReview(db, rubric, changed(input, (r) => r.decisions[0].input_hash = 'fake')), /hash/);
    assert.throws(() => validateClassifierReview(db, rubric, { ...input, corpusCount: 19 }), /corpus/);
    assert.throws(() => validateClassifierReview(db, rubric, { ...input, sampleSeed: '2026-01-11T12:00:00.000Z' }), /seed/);
    const reversed = { ...input, decisions: [...input.decisions].reverse() };
    assert.equal(validateClassifierReview(db, rubric, reversed).decisions.length, 4);
    db.prepare("INSERT INTO jobs (source, external_id, url, title, company, location) VALUES (?, ?, ?, ?, ?, ?)").run(
      'mycareersfuture', 'new', 'https://example.test/new', 'New developer', 'Example company', 'Singapore');
    assert.throws(() => validateClassifierReview(db, rubric, input), /corpus/);
  });

  it('requires contiguous exact evidence from an individual source field for every dimension', (t) => {
    const db = fixture();
    t.after(() => db.close());
    const snapshot = buildClassifierSnapshot(db, rubric, 4, now);
    const input = review(snapshot);
    const job = db.prepare('SELECT * FROM jobs WHERE id = 1').get() as StoredJob;
    const invalid = (change: (d: any) => void) => {
      const copy = structuredClone(input);
      change(copy.decisions[0]);
      assert.throws(() => validateClassifierReview(db, rubric, copy), /Evidence/);
    };
    invalid(d => d.domain.evidence = 'Nonexistent');
    invalid(d => d.role.evidence = 'Developer Nonexistent');
    invalid(d => d.technology.evidence = 'TypeScript services SQLite'); // Not contiguous
    assert.ok(validateClassifierReview(db, rubric, input));
  });

  it('enforces known labels, integer scores and exclusive null-scored Unclear', (t) => {
    const db = fixture();
    t.after(() => db.close());
    const snapshot = buildClassifierSnapshot(db, rubric, 4, now);
    const input = review(snapshot);
    const invalid = (msg: RegExp, change: (d: any) => void) => {
      const copy = structuredClone(input);
      change(copy.decisions[0]);
      assert.throws(() => validateClassifierReview(db, rubric, copy), msg);
    };
    invalid(/Unknown/, d => d.domain.label = 'Invalid');
    invalid(/Unknown/, d => d.role.label = 'Invalid');
    invalid(/Unknown/, d => d.technology.labels = ['Invalid']);
    invalid(/duplicate/, d => d.technology.labels = ['TypeScript', 'TypeScript']);
    invalid(/score/, d => d.domain.score = 101);
    invalid(/score/, d => d.domain.score = -1);
    invalid(/score/, d => d.domain.score = 80.5);
    invalid(/score/, d => { d.domain.label = 'Unclear'; d.domain.score = 80; });
    invalid(/score/, d => { d.domain.label = 'Private'; d.domain.score = null; });
    invalid(/Unclear/, d => d.technology.labels = ['TypeScript', 'Unclear']);
    assert.ok(validateClassifierReview(db, rubric, input));
  });

  it('rejects malformed objects, metadata, dimension fields and rubric definitions cleanly', (t) => {
    const db = fixture();
    t.after(() => db.close());
    const snapshot = buildClassifierSnapshot(db, rubric, 4, now);
    const input = review(snapshot);
    const invalid = (change: (r: any) => void) => {
      const copy = structuredClone(input);
      change(copy);
      assert.throws(() => validateClassifierReview(db, rubric, copy));
    };
    invalid(r => r.snapshotAt = 'invalid');
    invalid(r => r.sampleLimit = -1);
    invalid(r => delete (r as any).model);
    invalid(r => r.decisions[0].domain = {});
    assert.throws(() => validateClassifierReview(db, { ...rubric, dimensions: {} as any }, input));
  });

  it('supports an empty corpus and defaults replay metadata to forty for standard harness inputs', (t) => {
    const db = openDatabase(':memory:');
    t.after(() => db.close());
    const snapshot = buildClassifierSnapshot(db, rubric, 4, now);
    assert.equal(snapshot.corpusCount, 0);
    assert.equal(snapshot.jobs.length, 0);
    const input = review(snapshot);
    assert.equal(validateClassifierReview(db, rubric, input).decisions.length, 0);
    assert.equal(validateClassifierReview(db, rubric, { ...input, sampleLimit: undefined }).sampleLimit, 40);
  });
});
