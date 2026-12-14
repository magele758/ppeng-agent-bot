import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  consolidateWikiPages,
  extractWikiLinks,
  getWikiPage,
  listWikiPages,
  parseWikiMarkdown,
  readWikiPage,
  renderWikiIndex,
  repairWikiLinks,
  resolveWikiRoot,
  searchWikiPages,
  serializeWikiMarkdown,
  slugifyWikiTopic,
  validateWikiDir
} from '../dist/memory/memory-wiki.js';

function makeTempDir(t: import('node:test').TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('[AC:memory-components-upgrade#AC-3] slugifyWikiTopic handles ASCII, CJK, reserved names, and long topics deterministically without collisions', () => {
  assert.equal(slugifyWikiTopic('Deployment Pipeline'), 'deployment-pipeline');
  assert.equal(slugifyWikiTopic('  deployment_pipeline  '), 'deployment-pipeline');
  assert.equal(slugifyWikiTopic('部署策略'), '部署策略');
  assert.equal(slugifyWikiTopic('回滚策略'), '回滚策略');
  assert.notEqual(slugifyWikiTopic('部署策略'), slugifyWikiTopic('回滚策略'));
  assert.notEqual(slugifyWikiTopic('🚀'), slugifyWikiTopic('🔥'));
  assert.equal(slugifyWikiTopic('Index'), 'index-page');
  assert.equal(slugifyWikiTopic('../etc/passwd'), 'etc-passwd');

  const longA = `${'architecture-decision-'.repeat(6)}alpha`;
  const longB = `${'architecture-decision-'.repeat(6)}beta`;
  const slugA = slugifyWikiTopic(longA);
  const slugB = slugifyWikiTopic(longB);
  assert.ok(slugA.length <= 80);
  assert.ok(slugB.length <= 80);
  assert.notEqual(slugA, slugB);
  assert.equal(slugA, slugifyWikiTopic(longA));
});

test('[AC:memory-components-upgrade#AC-3] parseWikiMarkdown and serializeWikiMarkdown round-trip Obsidian YAML frontmatter and handle raw Markdown', () => {
  const original = {
    title: 'Deploy: "Production" 指南',
    slug: 'deploy-prod',
    aliases: ['CI/CD', '生产发布'],
    updatedAt: '2026-12-14T10:00:00.000Z',
    sources: ['mem:1', 'session:s1#m2'],
    sourceChars: 640,
    links: ['rollback-guide', 'staging-env'],
    body: '# Deploy: "Production" 指南\n\n- Run DB migration first [[rollback-guide]]\n- Verify canary [[staging-env|Staging]]'
  };

  const markdown = serializeWikiMarkdown(original);
  const parsed = parseWikiMarkdown(markdown);
  assert.deepEqual(parsed, original);
  assert.deepEqual(extractWikiLinks(parsed.body), ['rollback-guide', 'staging-env']);

  // Inline YAML arrays + unquoted scalars + missing frontmatter Obsidian note
  const inlineRaw = [
    '---',
    'title: Inline Note',
    'aliases: [Alias One, "Alias: Two"]',
    'links: [target-a]',
    '---',
    '# Inline Note',
    '',
    'See [[target-b#Section|Target B]].'
  ].join('\n');
  const inlineParsed = parseWikiMarkdown(inlineRaw, 'inline-note');
  assert.equal(inlineParsed.title, 'Inline Note');
  assert.equal(inlineParsed.slug, 'inline-note');
  assert.deepEqual(inlineParsed.aliases, ['Alias One', 'Alias: Two']);
  assert.deepEqual(inlineParsed.links, ['target-a', 'target-b']);

  const plainObsidian = '# Plain Vault Note\n\nHand-written note linking [[deploy-prod]].\n';
  const plainParsed = parseWikiMarkdown(plainObsidian, 'plain-vault-note');
  assert.equal(plainParsed.title, 'Plain Vault Note');
  assert.equal(plainParsed.slug, 'plain-vault-note');
  assert.deepEqual(plainParsed.links, ['deploy-prod']);
});

test('[AC:memory-components-upgrade#AC-3] incremental consolidation merges across rounds, deduplicates lines/sources, preserves manual notes, and writes index.md', (t) => {
  const stateDir = makeTempDir(t, 'wiki-inc-');
  const wikiRoot = resolveWikiRoot({
    stateDir,
    scope: { userId: 'alice', tenantId: 'acme', agentId: 'ops-bot' }
  });

  const round1 = consolidateWikiPages({
    wikiRoot,
    now: '2026-12-14T10:00:00.000Z',
    items: [
      {
        id: 'm1',
        topic: 'Deployment Pipeline',
        content: 'Always run unit tests before deploying.',
        aliases: ['CI/CD'],
        links: ['rollback-guide'],
        sourceChars: 400,
        sourceRef: 'session:s1#1'
      },
      {
        id: 'm2',
        topic: '数据库迁移',
        title: '数据库迁移规范',
        content: '先备份再执行 schema 变更。',
        sourceChars: 300,
        sourceRef: 'session:s1#2'
      }
    ]
  });

  assert.equal(round1.totalPages, 2);
  assert.equal(round1.bloatGuarded, false);
  assert.deepEqual(round1.pagesWritten, ['deployment-pipeline', '数据库迁移']);
  assert.ok(existsSync(round1.indexPath));

  const indexRound1 = readFileSync(round1.indexPath, 'utf8');
  assert.match(indexRound1, /- \[\[deployment-pipeline\]\] — Deployment Pipeline:/);
  assert.match(indexRound1, /- \[\[数据库迁移\]\] — 数据库迁移规范:/);

  // Simulate user editing the Markdown file manually in Obsidian
  const deployPath = join(wikiRoot, 'deployment-pipeline.md');
  const rawAfterR1 = readFileSync(deployPath, 'utf8');
  writeFileSync(
    deployPath,
    rawAfterR1.replace('# Deployment Pipeline', '# Deployment Pipeline\n\nManual note: ping on-call before Friday release.'),
    'utf8'
  );

  // Round 2: one duplicate item + one new bullet on the same topic
  const round2 = consolidateWikiPages({
    wikiRoot,
    now: '2026-12-14T11:00:00.000Z',
    items: [
      {
        id: 'm1',
        topic: 'deployment-pipeline',
        content: 'Always run unit tests before deploying.',
        links: ['rollback-guide'],
        sourceChars: 400,
        sourceRef: 'session:s1#1'
      },
      {
        id: 'm3',
        topic: 'Deployment Pipeline',
        content: 'Watch error budget for 15 minutes after rollout.',
        aliases: ['Release Flow'],
        sourceChars: 350,
        sourceRef: 'session:s2#4'
      }
    ]
  });

  assert.equal(round2.totalPages, 2);
  assert.equal(round2.bloatGuarded, false);
  const deployPage = getWikiPage(wikiRoot, 'deployment-pipeline');
  assert.ok(deployPage);
  assert.equal(deployPage.sourceCount, 2);
  assert.deepEqual(deployPage.sources, ['session:s1#1', 'session:s2#4']);
  assert.ok(deployPage.aliases.includes('CI/CD'));
  assert.ok(deployPage.aliases.includes('Release Flow'));
  assert.match(deployPage.content, /Manual note: ping on-call before Friday release\./);
  assert.match(deployPage.content, /Watch error budget for 15 minutes after rollout\./);
  // Deduplicated: only 1 occurrence of the repeated bullet
  const occurrences = deployPage.content.match(/Always run unit tests before deploying\./g) ?? [];
  assert.equal(occurrences.length, 1);
  // sourceChars not double-counted for duplicate sourceRef
  assert.equal(round2.totalSourceChars, 400 + 300 + 350);
});

test('[AC:memory-components-upgrade#AC-3] repairWikiLinks merges duplicate pages and repoints dangling wiki-links while reporting remaining broken targets', (t) => {
  const wikiRoot = makeTempDir(t, 'wiki-repair-');

  // Canonical deployment page (more complete)
  writeFileSync(
    join(wikiRoot, 'deployment-guide.md'),
    serializeWikiMarkdown({
      title: 'Deployment Guide',
      slug: 'deployment-guide',
      aliases: ['ci-cd', 'release-playbook'],
      updatedAt: '2026-12-14T09:00:00.000Z',
      sources: ['s1', 's2'],
      sourceChars: 500,
      links: [],
      body: '# Deployment Guide\n\n- Run canary first.\n- Monitor latency p99 after rollout.'
    }),
    'utf8'
  );

  // Duplicate page sharing overlapping alias 'ci-cd' (less complete)
  writeFileSync(
    join(wikiRoot, 'deploy-notes-dup.md'),
    serializeWikiMarkdown({
      title: 'Deploy Notes',
      slug: 'deploy-notes-dup',
      aliases: ['ci-cd'],
      updatedAt: '2026-12-14T10:00:00.000Z',
      sources: ['s3'],
      sourceChars: 200,
      links: [],
      body: '# Deploy Notes\n\n- Tag release commit before pushing.'
    }),
    'utf8'
  );

  // CJK target page for token matching
  writeFileSync(
    join(wikiRoot, '数据库备份方案.md'),
    serializeWikiMarkdown({
      title: '数据库备份方案',
      slug: '数据库备份方案',
      aliases: ['pg-backup'],
      updatedAt: '2026-12-14T09:30:00.000Z',
      sources: ['s4'],
      sourceChars: 250,
      links: [],
      body: '# 数据库备份方案\n\n- 每日凌晨自动全量备份并验证恢复。'
    }),
    'utf8'
  );

  // Hub page containing dangling links: merged dup slug, alias with label, stem match, CJK partial match, and unresolvable target
  writeFileSync(
    join(wikiRoot, 'ops-handbook.md'),
    serializeWikiMarkdown({
      title: 'Ops Handbook',
      slug: 'ops-handbook',
      aliases: [],
      updatedAt: '2026-12-14T11:00:00.000Z',
      sources: ['s5'],
      sourceChars: 300,
      links: ['deploy-notes-dup', 'release-playbook', 'deploy-guide', '数据库备份', 'nonexistent-unicorn'],
      body: [
        '# Ops Handbook',
        '',
        '- Follow [[deploy-notes-dup]] during release.',
        '- Escalation steps in [[release-playbook|Release Playbook]].',
        '- Quick reference: [[deploy-guide]].',
        '- 备份步骤见 [[数据库备份]]。',
        '- Missing doc: [[nonexistent-unicorn]].'
      ].join('\n')
    }),
    'utf8'
  );

  const report = repairWikiLinks(wikiRoot);
  assert.equal(report.pageCount, 3);
  assert.deepEqual(report.mergedDuplicates, [{ kept: 'deployment-guide', merged: 'deploy-notes-dup' }]);
  assert.equal(existsSync(join(wikiRoot, 'deploy-notes-dup.md')), false);

  const kept = getWikiPage(wikiRoot, 'deployment-guide');
  assert.ok(kept);
  assert.match(kept.content, /Tag release commit before pushing\./);
  assert.deepEqual(kept.sources, ['s1', 's2', 's3']);
  assert.ok(kept.aliases.includes('Deploy Notes'));

  const repointedPairs = report.repointedLinks.map((r) => `${r.page}:${r.from}->${r.to}`).sort();
  assert.deepEqual(repointedPairs, [
    'ops-handbook:deploy-guide->deployment-guide',
    'ops-handbook:deploy-notes-dup->deployment-guide',
    'ops-handbook:release-playbook->deployment-guide',
    'ops-handbook:数据库备份->数据库备份方案'
  ]);
  assert.deepEqual(report.brokenRemaining, [{ page: 'ops-handbook', target: 'nonexistent-unicorn' }]);

  const hub = getWikiPage(wikiRoot, 'ops-handbook');
  assert.ok(hub);
  assert.match(hub.content, /\[\[deployment-guide\|Release Playbook\]\]/);
  assert.match(hub.content, /\[\[数据库备份方案\]\]/);
  assert.match(hub.content, /\[\[nonexistent-unicorn\]\]/);
  assert.ok(hub.links.includes('deployment-guide'));
  assert.ok(hub.links.includes('数据库备份方案'));
  assert.equal(hub.links.includes('deploy-notes-dup'), false);

  const indexText = readFileSync(report.indexPath, 'utf8');
  assert.equal(indexText.includes('deploy-notes-dup'), false);
  assert.match(indexText, /\[\[deployment-guide\]\]/);

  // Pass 2 should be idempotent
  const second = repairWikiLinks(wikiRoot);
  assert.deepEqual(second.mergedDuplicates, []);
  assert.deepEqual(second.repointedLinks, []);
  assert.deepEqual(second.brokenRemaining, [{ page: 'ops-handbook', target: 'nonexistent-unicorn' }]);

  // Identical normalized title duplicate merge (no shared alias)
  const titleDupRoot = makeTempDir(t, 'wiki-title-dup-');
  writeFileSync(
    join(titleDupRoot, 'auth-guide.md'),
    serializeWikiMarkdown({
      title: 'Auth Guide',
      slug: 'auth-guide',
      aliases: [],
      updatedAt: '2026-12-14T08:00:00.000Z',
      sources: ['a1', 'a2'],
      sourceChars: 300,
      links: [],
      body: '# Auth Guide\n\n- Rotate JWT signing keys quarterly.\n- Enforce short-lived access tokens.'
    }),
    'utf8'
  );
  writeFileSync(
    join(titleDupRoot, 'auth-guide-copy.md'),
    serializeWikiMarkdown({
      title: 'auth_guide',
      slug: 'auth-guide-copy',
      aliases: [],
      updatedAt: '2026-12-14T09:00:00.000Z',
      sources: ['a3'],
      sourceChars: 120,
      links: [],
      body: '# auth_guide\n\n- Audit OAuth scopes monthly.'
    }),
    'utf8'
  );
  const titleReport = repairWikiLinks(titleDupRoot);
  assert.deepEqual(titleReport.mergedDuplicates, [{ kept: 'auth-guide', merged: 'auth-guide-copy' }]);
  assert.equal(titleReport.pageCount, 1);
  assert.match(getWikiPage(titleDupRoot, 'auth-guide')!.content, /Audit OAuth scopes monthly\./);

  // Repair on non-existent directory returns empty report safely
  const emptyReport = repairWikiLinks(join(titleDupRoot, 'does-not-exist'));
  assert.equal(emptyReport.pageCount, 0);
  assert.deepEqual(emptyReport.repointedLinks, []);
});

test('[AC:memory-components-upgrade#AC-3] Borges Bloat Guard caps single-page size and total wiki size relative to source length', (t) => {
  // 1. Per-page cap drops oldest low-priority bullets first while retaining newer/verified bullets
  const perPageRoot = makeTempDir(t, 'wiki-bloat-page-');
  const items = [];
  for (let i = 1; i <= 10; i += 1) {
    items.push({
      id: `item-${i}`,
      topic: 'Service Notes',
      content:
        i === 9
          ? `[verified] Critical newest rule #${i}: always enable circuit breaker on upstream timeouts.`
          : `Routine historical observation #${i}: ${'verbose context detail '.repeat(4)}`,
      sourceChars: 1500,
      sourceRef: `src:${i}`
    });
  }
  const perPageRes = consolidateWikiPages({
    wikiRoot: perPageRoot,
    items,
    maxPageChars: 700,
    maxBloatRatio: 1.25,
    minBudgetFloorChars: 1200
  });
  assert.equal(perPageRes.bloatGuarded, true);
  assert.ok(perPageRes.totalWikiChars <= 700, `expected <= 700, got ${perPageRes.totalWikiChars}`);
  const savedPage = readWikiPage(perPageRoot, 'service-notes');
  assert.ok(savedPage);
  assert.ok(savedPage.totalChars <= 700);
  assert.match(savedPage.text, /Critical newest rule #9/);
  assert.doesNotMatch(savedPage.text, /Routine historical observation #1:/);

  // 2. Global Borges cap: wiki summary expands beyond max(minBudgetFloorChars, totalSourceChars * maxBloatRatio)
  const globalRoot = makeTempDir(t, 'wiki-bloat-global-');
  const globalRes = consolidateWikiPages({
    wikiRoot: globalRoot,
    maxPageChars: 4000,
    maxBloatRatio: 1.25,
    minBudgetFloorChars: 500,
    items: [
      {
        id: 'g1',
        topic: 'Topic Alpha',
        content: [
          'Old alpha bullet one with extra filler explanation text.',
          'Old alpha bullet two with redundant narrative explanation text.',
          'Newest alpha bullet three concise decision.'
        ].join('\n'),
        sourceChars: 220
      },
      {
        id: 'g2',
        topic: 'Topic Beta',
        content: [
          'Old beta bullet one with extra filler explanation text.',
          'Old beta bullet two with redundant narrative explanation text.',
          'Newest beta bullet three concise decision.'
        ].join('\n'),
        sourceChars: 220
      }
    ]
  });

  const cap = Math.max(500, Math.floor(globalRes.totalSourceChars * 1.25));
  assert.equal(globalRes.totalSourceChars, 440);
  assert.equal(cap, 550);
  assert.equal(globalRes.bloatGuarded, true);
  assert.ok(globalRes.totalWikiChars <= cap, `expected totalWikiChars (${globalRes.totalWikiChars}) <= cap (${cap})`);
});

test('[AC:memory-components-upgrade#AC-3] resolveWikiRoot supports external Obsidian mount and rejects sensitive paths and symlinks', (t) => {
  const base = makeTempDir(t, 'wiki-mount-');
  const fakeHome = join(base, 'home');
  const obsidianVault = join(base, 'Obsidian Vault');
  mkdirSync(join(fakeHome, '.ssh'), { recursive: true });
  mkdirSync(join(obsidianVault, '.obsidian'), { recursive: true });
  writeFileSync(join(obsidianVault, '.obsidian', 'workspace.json'), '{}', 'utf8');
  writeFileSync(join(obsidianVault, 'Team Conventions.md'), '# Team Conventions\n\nUse pnpm everywhere.\n', 'utf8');

  // Default scoped path neutralizes traversal segments
  const scopedRoot = resolveWikiRoot({
    stateDir: join(base, 'state'),
    scope: { userId: '../../Alice', tenantId: 't/1', agentId: 'Bot.A' }
  });
  assert.ok(scopedRoot.startsWith(resolve(base, 'state', 'memory-wiki') + '/'));
  assert.equal(scopedRoot.includes('..'), false);

  // External Obsidian folder mount works cleanly
  const mounted = resolveWikiRoot({ wikiDir: obsidianVault, homeDir: fakeHome });
  assert.equal(mounted, resolve(obsidianVault));
  const pages = listWikiPages(mounted);
  assert.equal(pages.length, 1);
  assert.equal(pages[0]!.slug, 'Team Conventions');
  assert.equal(pages[0]!.title, 'Team Conventions');

  // Sensitive paths & null bytes MUST be rejected
  assert.throws(() => validateWikiDir('/tmp/bad\0path', fakeHome), /null byte/i);
  assert.throws(() => resolveWikiRoot({ wikiDir: '~/.ssh', homeDir: fakeHome }), /unsafe/i);
  assert.throws(() => resolveWikiRoot({ wikiDir: join(fakeHome, '.aws'), homeDir: fakeHome }), /unsafe/i);
  assert.throws(() => resolveWikiRoot({ wikiDir: join(fakeHome, '.gnupg'), homeDir: fakeHome }), /unsafe/i);
  assert.throws(() => resolveWikiRoot({ wikiDir: '/etc', homeDir: fakeHome }), /unsafe/i);
  assert.throws(() => resolveWikiRoot({ wikiDir: '/System', homeDir: fakeHome }), /unsafe/i);
  assert.throws(() => resolveWikiRoot({ wikiDir: '/', homeDir: fakeHome }), /unsafe/i);

  // Symlink pointing to sensitive directory (and non-existent nested child under it) MUST also be rejected
  const evilLink = join(base, 'innocent-link');
  symlinkSync(join(fakeHome, '.ssh'), evilLink);
  assert.throws(() => resolveWikiRoot({ wikiDir: evilLink, homeDir: fakeHome }), /unsafe/i);
  assert.throws(() => resolveWikiRoot({ wikiDir: join(evilLink, 'nested-wiki'), homeDir: fakeHome }), /unsafe/i);

  // Scoped wikiDir MUST isolate distinct users, tenants, and bots into separate subdirectories
  const aliceMounted = resolveWikiRoot({ wikiDir: obsidianVault, scope: { userId: 'alice', tenantId: 't1' }, homeDir: fakeHome });
  const bobMounted = resolveWikiRoot({ wikiDir: obsidianVault, scope: { userId: 'bob', tenantId: 't1' }, homeDir: fakeHome });
  const botMounted = resolveWikiRoot({ wikiDir: obsidianVault, scope: { userId: 'alice', tenantId: 't1', agentId: 'bot-a' }, homeDir: fakeHome });
  assert.notEqual(aliceMounted, resolve(obsidianVault));
  assert.notEqual(aliceMounted, bobMounted);
  assert.notEqual(aliceMounted, botMounted);
  assert.ok(aliceMounted.startsWith(resolve(obsidianVault) + '/'));

  // Refuse writing through a pre-existing symlink .md file inside a vault
  const symVault = join(base, 'sym-vault');
  mkdirSync(symVault, { recursive: true });
  const targetOutside = join(base, 'do-not-clobber.txt');
  writeFileSync(targetOutside, 'ORIGINAL', 'utf8');
  symlinkSync(targetOutside, join(symVault, 'index.md'));
  assert.throws(() => consolidateWikiPages({
    wikiRoot: symVault,
    items: [{ id: 's1', topic: 'notes', content: 'hello', sourceChars: 10 }]
  }), /symlink/i);
  assert.equal(readFileSync(targetOutside, 'utf8'), 'ORIGINAL');

  // Direct list/search calls against sensitive directories fail closed
  assert.deepEqual(listWikiPages('/etc'), []);
  assert.deepEqual(searchWikiPages('/etc', 'passwd'), []);
});

test('[AC:memory-components-upgrade#AC-3] searchWikiPages, paginated readWikiPage (traversal-safe), and bounded renderWikiIndex work end-to-end', (t) => {
  const base = makeTempDir(t, 'wiki-read-');
  const wikiRoot = join(base, 'wiki');
  const secretOutside = join(base, 'outside.md');
  writeFileSync(secretOutside, 'TOP SECRET OUTSIDE WIKI', 'utf8');

  consolidateWikiPages({
    wikiRoot,
    now: '2026-12-14T12:00:00.000Z',
    items: [
      {
        id: 'a1',
        topic: 'Kubernetes Rollout',
        aliases: ['k8s-deploy'],
        links: ['incident-response'],
        content: [
          'Use maxUnavailable=0 during peak traffic windows.',
          `Detailed checklist: ${'verify readiness probes and pod disruption budgets. '.repeat(8)}`
        ].join('\n'),
        sourceChars: 900
      },
      {
        id: 'a2',
        topic: 'Incident Response',
        content: 'Page primary on-call within 5 minutes for P1 alerts.',
        sourceChars: 400
      },
      {
        id: 'a3',
        topic: '缓存架构',
        content: 'Redis 集群开启持久化，热点 key 使用本地二级缓存。',
        sourceChars: 350
      }
    ]
  });

  // Search matches alias, ASCII tokens, and CJK
  const k8sHits = searchWikiPages(wikiRoot, 'k8s-deploy', 5);
  assert.equal(k8sHits.length >= 1, true);
  assert.equal(k8sHits[0]!.slug, 'kubernetes-rollout');
  assert.equal(k8sHits[0]!.ref, 'memory:wiki:kubernetes-rollout');
  assert.deepEqual(k8sHits[0]!.links, ['incident-response']);
  assert.ok(k8sHits[0]!.score > 0);
  assert.ok(k8sHits[0]!.excerpt.length > 0);

  const cjkHits = searchWikiPages(wikiRoot, '热点 key 缓存', 5);
  assert.equal(cjkHits[0]?.slug, '缓存架构');
  assert.equal(cjkHits[0]?.ref, 'memory:wiki:缓存架构');

  // Paginated readWikiPage matches sourcePage format and reconstructs full file
  const page1 = readWikiPage(wikiRoot, 'kubernetes-rollout', 0, 180);
  assert.ok(page1);
  assert.equal(page1.offset, 0);
  assert.equal(page1.nextOffset, 180);
  assert.ok(page1.totalChars > 180);
  let reconstructed = page1.text;
  let cursor = page1.nextOffset;
  while (cursor !== null) {
    const next = readWikiPage(wikiRoot, 'kubernetes-rollout', cursor, 180);
    assert.ok(next);
    assert.equal(next.offset, cursor);
    reconstructed += next.text;
    cursor = next.nextOffset;
  }
  assert.equal(reconstructed, readFileSync(join(wikiRoot, 'kubernetes-rollout.md'), 'utf8'));

  // Path-traversal and symlink-escape protection on readWikiPage
  symlinkSync(secretOutside, join(wikiRoot, 'escape.md'));
  assert.equal(readWikiPage(wikiRoot, '../outside'), null);
  assert.equal(readWikiPage(wikiRoot, '../../etc/passwd'), null);
  assert.equal(readWikiPage(wikiRoot, 'sub/page'), null);
  assert.equal(readWikiPage(wikiRoot, '.hidden'), null);
  assert.equal(readWikiPage(wikiRoot, 'escape'), null);

  // renderWikiIndex strictly obeys maxChars budget
  const fullIndex = renderWikiIndex(wikiRoot, 1200);
  assert.ok(fullIndex.length > 0 && fullIndex.length <= 1200);
  assert.match(fullIndex, /\[\[kubernetes-rollout\]\]/);
  assert.match(fullIndex, /\[\[缓存架构\]\]/);

  const tightIndex = renderWikiIndex(wikiRoot, 140);
  assert.ok(tightIndex.length > 0 && tightIndex.length <= 140);
  assert.match(tightIndex, /\+\d+ more/);

  assert.equal(renderWikiIndex(wikiRoot, 0), '');
});
