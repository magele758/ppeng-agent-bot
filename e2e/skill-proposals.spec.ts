import { test, expect } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SkillProposalStore } from '../packages/core/dist/skill-proposals/index.js';

const stateDir = process.env.PLAYWRIGHT_E2E_STATE_DIR;

test.describe('Skill proposals card', () => {
  // SkillProposalStore writes directly to daemon stateDir because no HTTP create route exists.
  test.skip(!stateDir, 'needs the e2e-run.mjs managed daemon state dir');

  test('enable switch, approve, reject with reason, and revoke installed skill [AC:skill-proposals#AC-1] [AC:skill-proposals#AC-2] [AC:skill-proposals#AC-3] [AC:skill-proposals#AC-4] [AC:skill-proposals#AC-5]', async ({
    page
  }) => {
    const store = new SkillProposalStore(stateDir!);
    const runbookBody = '# Runbook\n\n1. Do the thing.\n';
    store.create({
      name: 'e2e-release-checklist',
      description: 'Release checklist distilled from an e2e run',
      body: '# Release checklist\n\n1. Run the unit tests.\n2. Tag the release.\n',
      sessionId: 'sess_e2e_smoke'
    });
    store.create({ name: 'e2e-revoke-me', description: 'Will be revoked', body: runbookBody, sessionId: 'sess_e2e_revoke' });
    store.create({ name: 'e2e-reject-me', description: 'Will be rejected', body: runbookBody, sessionId: 'sess_e2e_revoke' });

    const skillNames = async () => {
      const res = await page.request.get('/api/skills');
      const data = (await res.json()) as { skills?: Array<{ name: string; source?: string }> };
      return data.skills ?? [];
    };

    try {
      await page.goto('/#/agents/skills');
      const card = page.locator('#card-skill-proposals');
      await expect(card.getByRole('heading', { name: '技能提案' })).toBeVisible({ timeout: 15_000 });

      const toggle = card.getByRole('checkbox', { name: /skill_propose/ });
      await expect(toggle).not.toBeChecked();
      await toggle.click();
      await expect(card.getByText('已保存，立即生效')).toBeVisible();
      await expect(toggle).toBeChecked();

      const approveRow = card.getByTestId('skill-proposal-e2e-release-checklist');
      await expect(approveRow).toBeVisible();
      await expect(approveRow.getByText('来源会话：sess_e2e_smoke')).toBeVisible();
      const approve = approveRow.getByRole('button', { name: '批准' });
      await expect(approve).toBeDisabled();
      await approveRow.getByRole('button', { name: '查看完整内容' }).click();
      await expect(approveRow.getByTestId('skill-proposal-body-e2e-release-checklist')).toContainText('Tag the release.');
      await expect(approve).toBeEnabled();
      await approve.click();
      await expect(card.getByText('已批准「e2e-release-checklist」', { exact: false })).toBeVisible();
      await expect(approveRow).toHaveCount(0);

      const installedChecklist = join(stateDir!, 'skills', 'e2e-release-checklist', 'SKILL.md');
      expect(existsSync(installedChecklist)).toBe(true);
      expect(readFileSync(installedChecklist, 'utf8')).toContain('Tag the release.');
      expect((await skillNames()).find((s) => s.name === 'e2e-release-checklist')?.source).toBe('user');

      const rejectRow = card.getByTestId('skill-proposal-e2e-reject-me');
      await rejectRow.getByRole('textbox', { name: '拒绝原因（可选）' }).fill('过于宽泛');
      await rejectRow.getByRole('button', { name: '拒绝' }).click();
      await expect(card.getByText('已拒绝「e2e-reject-me」', { exact: false })).toBeVisible();
      await expect(card.getByTestId('skill-decided-e2e-reject-me')).toContainText('原因：过于宽泛');
      expect(store.list({ status: 'rejected' }).find((p) => p.name === 'e2e-reject-me')?.rejectReason).toBe('过于宽泛');

      const revokeProposalRow = card.getByTestId('skill-proposal-e2e-revoke-me');
      await revokeProposalRow.getByRole('button', { name: '查看完整内容' }).click();
      await revokeProposalRow.getByRole('button', { name: '批准' }).click();
      const approvedRow = card
        .getByTestId('bot-skill-manager')
        .locator('article')
        .filter({ has: page.getByRole('heading', { name: 'e2e-revoke-me', exact: true }) });
      await expect(approvedRow).toBeVisible();
      const installedRevoke = join(stateDir!, 'skills', 'e2e-revoke-me', 'SKILL.md');
      expect(existsSync(installedRevoke)).toBe(true);
      expect((await skillNames()).map((x) => x.name)).toContain('e2e-revoke-me');

      page.once('dialog', (dialog) => void dialog.dismiss());
      await approvedRow.getByRole('button', { name: '撤销' }).click();
      await expect(approvedRow).toBeVisible();
      expect(existsSync(installedRevoke)).toBe(true);

      page.once('dialog', (dialog) => {
        expect(dialog.message()).toContain('e2e-revoke-me');
        void dialog.accept();
      });
      await approvedRow.getByRole('button', { name: '撤销' }).click();
      await expect
        .poll(() => store.list({ status: 'revoked' }).some((proposal) => proposal.name === 'e2e-revoke-me'))
        .toBe(true);
      await expect(approvedRow).toHaveCount(0);
      await expect(card.getByTestId('skill-decided-e2e-revoke-me')).toContainText('已撤销');
      expect(existsSync(join(stateDir!, 'skills', 'e2e-revoke-me'))).toBe(false);
      expect((await skillNames()).map((x) => x.name)).not.toContain('e2e-revoke-me');
    } finally {
      await page.request.patch('/api/skill-proposals/settings', { data: { enabled: false } }).catch(() => {});
    }
  });
});
