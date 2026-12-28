import { expect, test, type Page } from '@playwright/test';

async function advancePoll(page: Page, getCount: () => number, stepMs = 3500) {
  const before = getCount();
  await expect
    .poll(async () => {
      if (getCount() <= before) await page.clock.fastForward(stepMs);
      return getCount();
    })
    .toBeGreaterThan(before);
}

async function mockPreferences(page: Page) {
  const values: Record<string, string> = {};
  await page.route('**/api/user/preferences', async (route) => {
    if (route.request().method() === 'PATCH') {
      const body = route.request().postDataJSON() as { values?: Record<string, string | null> };
      for (const [k, v] of Object.entries(body.values ?? {})) {
        if (v === null) delete values[k];
        else values[k] = v;
      }
    }
    return route.fulfill({ json: { scope: 'mock', values } });
  });
}

async function setupCaptures(page: Page) {
  await mockPreferences(page);
  const sessions = ['a', 'b'].map((id) => ({
    id: `dismiss-${id}`,
    title: `Dismiss session ${id}`,
    mode: 'chat',
    status: 'idle',
    agentId: 'general'
  }));
  const saved = {
    id: 'saved',
    name: 'release-check',
    description: 'Release workflow',
    reason: '成功经验'.repeat(80),
    summary: '经过验证的详细步骤'.repeat(100),
    kind: 'new',
    status: 'saved'
  };
  const captures = [
    saved,
    ...['pending', 'processing', 'failed'].map((status) => ({
      ...saved,
      id: status,
      name: status,
      reason: '短理由',
      summary: '短概要',
      status,
      error: status === 'failed' ? 'Model unavailable' : undefined
    }))
  ];
  const writes: string[] = [];
  let polls = 0;
  page.on('request', (request) => {
    if (['POST', 'PATCH', 'DELETE'].includes(request.method()) && /skill|memory/.test(request.url())) {
      writes.push(request.url());
    }
  });
  await page.route((url) => url.pathname === '/api/sessions', (route) => route.fulfill({ json: { sessions } }));
  for (const session of sessions) {
    await page.route(new RegExp(`/api/sessions/${session.id}(?:\\?|$)`), (route) =>
      route.fulfill({
        json: {
          session,
          messages: [{ id: 'msg1', role: 'assistant', parts: [{ type: 'text', text: '对话内容仍可阅读' }] }],
          latestAssistant: '对话内容仍可阅读'
        }
      })
    );
    await page.route(`**/api/sessions/${session.id}/skill-captures`, (route) => {
      polls++;
      return route.fulfill({ json: { captures: session.id === 'dismiss-a' ? captures : [saved] } });
    });
  }
  await page.goto('/#/chat');
  await page.getByRole('button', { name: /Dismiss session a/ }).first().click();
  return { saved, captures, writes, polls: () => polls };
}

async function setupOperations(page: Page) {
  await mockPreferences(page);
  const sessions = ['a', 'b'].map((id) => ({
    id: `op-${id}`,
    title: `Operation ${id}`,
    mode: 'chat',
    status: 'idle',
    agentId: 'general'
  }));
  const operations = ['create', 'update', 'share', 'unshare', 'set_sharing', 'delete'].map((action) => ({
    id: action,
    name: action,
    affectedBotIds: [],
    input: { action, reason: '详细理由'.repeat(100), summary: 'x'.repeat(1000) },
    status: 'saved',
    error: undefined as string | undefined
  }));
  for (const status of ['pending', 'processing', 'rejected', 'failed']) {
    operations.push({
      ...operations[0],
      id: status,
      name: status,
      status,
      error: status === 'failed' ? 'Failure detail '.repeat(100) : undefined
    });
  }
  const captures = ['saved', 'rejected', 'failed'].map((status) => ({
    id: status,
    name: `capture-${status}`,
    kind: 'new',
    description: 'Description',
    reason: 'reason',
    summary: 'summary',
    status,
    error: status === 'failed' ? 'Capture failure '.repeat(100) : undefined
  }));
  let polls = 0;
  const writes: string[] = [];
  page.on('request', (r) => {
    if (['POST', 'PATCH', 'DELETE'].includes(r.method()) && /skill|memory/.test(r.url())) writes.push(r.url());
  });
  await page.route((url) => url.pathname === '/api/sessions', (r) => r.fulfill({ json: { sessions } }));
  for (const session of sessions) {
    await page.route(new RegExp(`/api/sessions/${session.id}(?:\\?|$)`), (r) =>
      r.fulfill({
        json: { session, messages: [{ id: 'text', role: 'assistant', parts: [{ type: 'text', text: '正文保留' }] }] }
      })
    );
    await page.route(`**/api/sessions/${session.id}/skill-operations`, (r) => {
      polls++;
      return r.fulfill({ json: { operations } });
    });
    await page.route(`**/api/sessions/${session.id}/skill-captures`, (r) => r.fulfill({ json: { captures } }));
  }
  await page.goto('/#/chat');
  await page.getByRole('button', { name: /Operation a/ }).first().click();
  return { operations, polls: () => polls, writes };
}

const opCard = (page: Page, id: string) =>
  page
    .getByRole('dialog', { name: '技能管理建议' })
    .filter({ has: page.getByRole('heading', { name: new RegExp(' · ' + id + '$') }) });

test('saved suggestions collapse, dismiss without changing skills, and retain other states [AC:skill-capture-dismissal#AC-1] [AC:skill-capture-dismissal#AC-2] [AC:skill-capture-dismissal#AC-4]', async ({
  page
}) => {
  const { writes } = await setupCaptures(page);
  const card = page.getByTestId('skill-capture-saved');
  await expect(card).toContainText('release-check');
  await expect(card).toContainText('已保存');
  await expect(card.locator('dl')).not.toBeVisible();
  await card.getByRole('button', { name: '查看详情', exact: true }).click();
  await expect(card.locator('dl')).toBeVisible();
  await card.getByRole('button', { name: '收起详情', exact: true }).click();
  await expect(card.locator('dl')).not.toBeVisible();
  await card.getByRole('button', { name: '关闭已保存提示', exact: true }).click();
  await expect(card).toHaveCount(0);
  await expect(page.getByTestId('skill-capture-pending').getByRole('button', { name: '确认并提炼' })).toBeVisible();
  await expect(page.getByTestId('skill-capture-processing')).toContainText('正在');
  await expect(page.getByTestId('skill-capture-failed').getByRole('alert')).toHaveText('Model unavailable');
  expect(writes).toEqual([]);
  await page.locator('#playInput').fill('继续对话');
  await expect(page.locator('#playInput')).toHaveValue('继续对话');
});

test('dismissal survives polling and session return, not new suggestions or other sessions [AC:skill-capture-dismissal#AC-3]', async ({
  page
}) => {
  await page.clock.install();
  const { captures, saved, polls } = await setupCaptures(page);
  await page.getByTestId('skill-capture-saved').getByRole('button', { name: '关闭已保存提示', exact: true }).click();
  await advancePoll(page, polls);
  await expect(page.getByTestId('skill-capture-saved')).toHaveCount(0);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('lab.skillCaptureDismissed.dismiss-a') ?? '[]'))).toContain(
    'saved'
  );
  captures.push({ ...saved, id: 'saved-next' });
  await advancePoll(page, polls);
  await expect(page.getByTestId('skill-capture-saved-next')).toBeVisible();
  await page.getByRole('button', { name: /Dismiss session b/ }).first().click();
  await expect(page.getByTestId('skill-capture-saved')).toBeVisible();
  await page.getByRole('button', { name: /Dismiss session a/ }).first().click();
  await expect(page.getByTestId('skill-capture-saved-next')).toBeVisible();
  await expect(page.getByTestId('skill-capture-saved')).toHaveCount(0);
});

test('saved card keyboard controls preserve usable chat on narrow viewport [AC:skill-capture-dismissal#AC-5]', async ({
  page
}) => {
  await page.setViewportSize({ width: 820, height: 804 });
  await setupCaptures(page);
  const card = page.getByTestId('skill-capture-saved');
  const expand = card.getByRole('button', { name: '查看详情', exact: true });
  await expand.focus();
  await page.keyboard.press('Enter');
  await expect(card.locator('dl')).toBeVisible();
  await card.getByRole('button', { name: '收起详情', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(card.locator('dl')).not.toBeVisible();
  await card.getByRole('button', { name: '关闭已保存提示', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(card).toHaveCount(0);
  await expect(page.getByTestId('skill-capture-pending')).toBeInViewport();
  await expect(page.locator('#playInput')).toBeInViewport();
  await page.locator('#playInput').fill('关闭后继续输入');
  await expect(page.locator('#playInput')).toHaveValue('关闭后继续输入');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('confirm intent once, show automatic save, keep composer usable [AC:skill-capture-intent-confirmation#AC-2] [AC:skill-capture-intent-confirmation#AC-3] [AC:skill-capture-intent-confirmation#AC-4]', async ({
  page
}) => {
  await mockPreferences(page);
  const sid = 'capture-ui-session';
  const session = { id: sid, title: 'capture-ui-check', mode: 'chat', status: 'idle', agentId: 'general' };
  const capture = {
    id: 'sc_123',
    name: 'release-check',
    description: '验证发布',
    reason: '发布流程已成功验证',
    summary: '检查构建与健康端点',
    kind: 'update',
    status: 'pending'
  };
  let confirmations = 0;
  await page.route((url) => url.pathname === '/api/sessions', (route) => route.fulfill({ json: { sessions: [session] } }));
  await page.route(new RegExp(`/api/sessions/${sid}(?:\\?|$)`), (route) =>
    route.fulfill({
      json: {
        session,
        messages: [{ role: 'assistant', parts: [{ type: 'text', text: '发布验证完成。' }] }],
        latestAssistant: '发布验证完成。'
      }
    })
  );
  await page.route(`**/api/sessions/${sid}/skill-captures`, (route) => route.fulfill({ json: { captures: [capture] } }));
  await page.route(`**/api/sessions/${sid}/skill-captures/sc_123/confirm`, async (route) => {
    confirmations++;
    capture.status = 'saved';
    await route.fulfill({ json: { capture } });
  });
  await page.goto('/#/chat');
  await page.getByRole('button', { name: /capture-ui-check/ }).first().click();
  const dialog = page.getByRole('dialog', { name: '技能沉淀建议' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('release-check');
  await expect(dialog).toContainText('发布流程已成功验证');
  await expect(dialog).toContainText('检查构建与健康端点');
  await expect(dialog).toContainText('更新');
  await expect(page.locator('#playInput')).toBeEnabled();
  await dialog.getByRole('button', { name: '确认并提炼' }).click();
  await expect(dialog).toContainText('已保存，可在后续对话中使用');
  await expect(dialog.getByRole('button', { name: '确认并提炼' })).toHaveCount(0);
  expect(confirmations).toBe(1);
});

test('reject persists across polling, failed capture is visible [AC:skill-capture-intent-confirmation#AC-4] [AC:skill-capture-intent-confirmation#AC-5]', async ({
  page
}) => {
  await mockPreferences(page);
  await page.clock.install();
  const sid = 'capture-reject-session';
  const session = { id: sid, title: 'capture-reject-check', mode: 'chat', status: 'idle', agentId: 'general' };
  const captures = [
    {
      id: 'sc_reject',
      name: 'release-check',
      description: '验证发布',
      reason: '成功经验',
      summary: '发布步骤',
      kind: 'new',
      status: 'pending'
    },
    {
      id: 'sc_fail',
      name: 'health-check',
      description: '验证健康状态',
      reason: '成功经验',
      summary: '检查步骤',
      kind: 'update',
      status: 'pending',
      error: ''
    }
  ];
  let polls = 0;
  await page.route((url) => url.pathname === '/api/sessions', (route) => route.fulfill({ json: { sessions: [session] } }));
  await page.route(new RegExp(`/api/sessions/${sid}(?:\\?|$)`), (route) =>
    route.fulfill({ json: { session, messages: [], latestAssistant: '' } })
  );
  await page.route(`**/api/sessions/${sid}/skill-captures`, (route) => {
    polls++;
    return route.fulfill({ json: { captures } });
  });
  await page.route(`**/api/sessions/${sid}/skill-captures/sc_reject/reject`, (route) => {
    captures[0].status = 'rejected';
    return route.fulfill({ json: { capture: captures[0] } });
  });
  await page.route(`**/api/sessions/${sid}/skill-captures/sc_fail/confirm`, (route) => {
    captures[1].status = 'failed';
    captures[1].error = 'Model unavailable';
    return route.fulfill({ json: { capture: captures[1] } });
  });
  await page.goto('/#/chat');
  await page.getByRole('button', { name: /capture-reject-check/ }).first().click();
  await page.getByTestId('skill-capture-sc_reject').getByRole('button', { name: '拒绝' }).click();
  const rejected = page.getByTestId('skill-capture-sc_reject');
  await expect(rejected).toContainText('已拒绝');
  await advancePoll(page, () => polls);
  await expect(rejected).toContainText('已拒绝');
  await expect(rejected.getByRole('button', { name: '确认并提炼' })).toHaveCount(0);
  await expect(rejected.getByRole('button', { name: '拒绝', exact: true })).toHaveCount(0);
  expect(captures[0].status).toBe('rejected');
  const failed = page.getByTestId('skill-capture-sc_fail');
  await failed.getByRole('button', { name: '确认并提炼' }).click();
  await expect(failed).toContainText('未修改技能');
  await expect(failed.getByRole('alert')).toContainText('Model unavailable');
});

test('completed operations compact and close without mutation [AC:skill-operation-card-dismissal#AC-1] [AC:skill-operation-card-dismissal#AC-2] [AC:skill-operation-card-dismissal#AC-4]', async ({
  page
}) => {
  const { writes } = await setupOperations(page);
  for (const id of ['create', 'update', 'share', 'unshare', 'set_sharing', 'delete']) {
    const row = opCard(page, id);
    await expect(row.getByRole('status')).toHaveText('已完成');
    await expect(row.getByText('详细理由'.repeat(100), { exact: true })).not.toBeVisible();
    await row.getByRole('button', { name: '查看详情', exact: true }).click();
    await expect(row.getByText('详细理由'.repeat(100), { exact: true })).toBeVisible();
    await row.getByRole('button', { name: '收起详情', exact: true }).click();
    await row.getByRole('button', { name: '关闭提示', exact: true }).click();
    await expect(row).toHaveCount(0);
  }
  await expect(opCard(page, 'pending').getByRole('button', { name: '确认并执行' })).toBeVisible();
  await expect(opCard(page, 'processing').getByRole('status')).toBeVisible();
  const failed = opCard(page, 'failed');
  await expect(failed.getByRole('status')).toContainText('失败');
  await failed.getByRole('button', { name: '查看详情', exact: true }).click();
  await expect(failed.getByRole('alert')).toBeVisible();
  expect(writes).toEqual([]);
});

test('operation dismissal persists and isolates sessions and new results [AC:skill-operation-card-dismissal#AC-3]', async ({
  page
}) => {
  await page.clock.install();
  const { operations, polls } = await setupOperations(page);
  await opCard(page, 'create').getByRole('button', { name: '关闭提示', exact: true }).click();
  await advancePoll(page, polls);
  await expect(opCard(page, 'create')).toHaveCount(0);
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem('lab.skillOperationDismissed.op-a') ?? '[]'))
  ).toContain('create');
  operations.push({ ...operations[0], id: 'new', name: 'new' });
  await advancePoll(page, polls);
  await expect(opCard(page, 'new')).toBeVisible();
  await page.getByRole('button', { name: /Operation b/ }).first().click();
  await expect(opCard(page, 'create')).toBeVisible();
  await page.getByRole('button', { name: /Operation a/ }).first().click();
  await expect(opCard(page, 'new')).toBeVisible();
  await expect(opCard(page, 'create')).toHaveCount(0);
});

test('rejected capture and operation can close persistently [AC:skill-operation-card-dismissal#AC-7]', async ({
  page
}) => {
  const { writes } = await setupOperations(page);
  for (const row of [opCard(page, 'rejected'), page.getByTestId('skill-capture-rejected')]) {
    await expect(row.getByRole('status')).toContainText('拒绝');
    await expect(row.getByRole('button', { name: '查看详情', exact: true })).toBeVisible();
    await row.getByRole('button', { name: '关闭提示', exact: true }).click();
    await expect(row).toHaveCount(0);
  }
  await page.getByRole('button', { name: /Operation b/ }).first().click();
  await page.getByRole('button', { name: /Operation a/ }).first().click();
  await expect(opCard(page, 'pending')).toBeVisible();
  await expect(opCard(page, 'rejected')).toHaveCount(0);
  await expect(page.getByTestId('skill-capture-rejected')).toHaveCount(0);
  expect(writes).toEqual([]);
});

test('failed details collapse without losing failure status [AC:skill-operation-card-dismissal#AC-8]', async ({
  page
}) => {
  await setupOperations(page);
  const operation = opCard(page, 'failed');
  await expect(operation.getByRole('status')).toContainText('失败');
  await expect(operation.getByRole('alert')).not.toBeVisible();
  await expect(operation.getByRole('button', { name: '关闭提示', exact: true })).toBeVisible();
  await operation.getByRole('button', { name: '查看详情', exact: true }).click();
  await expect(operation.getByRole('alert')).toBeVisible();
  await operation.getByRole('button', { name: '收起详情', exact: true }).click();
  await expect(operation.getByRole('alert')).not.toBeVisible();
  await expect(operation.getByRole('status')).toContainText('失败');
  const capture = page.getByTestId('skill-capture-failed');
  await expect(capture.getByRole('alert')).toBeVisible();
  await capture.getByRole('button', { name: '收起详情', exact: true }).click();
  await expect(capture.getByRole('alert')).not.toBeVisible();
  await expect(capture.getByRole('status')).toContainText('失败');
  await expect(capture.getByRole('button', { name: '关闭提示', exact: true })).toHaveCount(0);
  await capture.getByRole('button', { name: '查看详情', exact: true }).click();
  await expect(capture.getByRole('alert')).toBeVisible();
});

test('keyboard dismissal leaves usable conversation on narrow viewport [AC:skill-operation-card-dismissal#AC-5] [AC:skill-operation-card-dismissal#AC-6]', async ({
  page
}) => {
  await page.setViewportSize({ width: 820, height: 804 });
  await setupOperations(page);
  await page.getByTestId('skill-capture-saved').getByRole('button', { name: '关闭已保存提示' }).click();
  const row = opCard(page, 'create');
  await row.getByRole('button', { name: '查看详情', exact: true }).focus();
  await page.keyboard.press('Enter');
  expect(await row.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await row.getByRole('button', { name: '收起详情', exact: true }).click();
  await row.getByRole('button', { name: '关闭提示', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(row).toHaveCount(0);
  await expect(opCard(page, 'update')).toBeInViewport();
  await expect(page.locator('#playInput')).toBeInViewport();
  await page.locator('#playInput').fill('继续');
  await expect(page.locator('#playInput')).toHaveValue('继续');
  await page.getByRole('button', { name: /Operation b/ }).first().click();
  await page.getByRole('button', { name: /Operation a/ }).first().click();
  await expect(opCard(page, 'update')).toBeVisible();
  await expect(row).toHaveCount(0);
  await expect(page.getByTestId('skill-capture-saved')).toHaveCount(0);
  await expect(page.getByText('正文保留', { exact: true })).toBeVisible();
});
