// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateGithubSecurityHygiene, mergeRulesetRequiredChecks } from '../src/server/ci-strategy.mjs';

describe('evaluateGithubSecurityHygiene', () => {
  it('reports healthy when ruleset, required checks, merge defaults, Actions token, and prod env are configured', () => {
    const res = evaluateGithubSecurityHygiene({
      defaultBranch: 'trunk',
      hasCodeowners: true,
      repo: {
        allow_squash_merge: true,
        allow_merge_commit: false,
        allow_rebase_merge: false,
        delete_branch_on_merge: true,
      },
      rulesets: [
        {
          name: 'custom-branch-policy',
          enforcement: 'active',
          target: 'branch',
          rules: [
            { type: 'required_linear_history' },
            {
              type: 'pull_request',
              parameters: {
                dismiss_stale_reviews_on_push: true,
                required_review_thread_resolution: true,
                require_code_owner_review: true,
              },
            },
            {
              type: 'required_status_checks',
              parameters: {
                strict_required_status_checks_policy: true,
                required_status_checks: [{ context: 'build-and-test' }, { context: 'lint' }],
              },
            },
          ],
        },
      ],
      workflowPermissions: {
        default_workflow_permissions: 'read',
        can_approve_pull_request_reviews: false,
      },
      environments: [{ name: 'production', protection_rules: [{ type: 'required_reviewers' }] }],
    });

    expect(res.ok).toBe(true);
    expect(res.unavailable).toBe(false);
    expect(res.healthy).toBe(true);
    expect(res.rulesetNames).toEqual(['custom-branch-policy']);
    expect(res.defaults).toEqual({
      squashOnly: true,
      autoMergeDisabled: null,
      deleteBranchOnMerge: true,
      readOnlyActionsToken: true,
      blockPrApprovals: true,
      strictChecks: true,
      linearHistory: true,
      dismissStale: true,
      threadResolution: true,
      requireCodeOwnerReview: true,
    });
    expect(res.requiredCheckCount).toBe(2);
    expect(res.requiredApprovingReviewCount).toBe(null);
    expect(res.requiredChecks).toEqual(['build-and-test', 'lint']);
    expect(res.summary).toBe('Healthy · 2 required checks');
    expect(res.findings.some((f) => /Required approving reviews is 0/i.test(f.label))).toBe(true);
  });

  it('reports missing protections as false defaults and detects required_approving_review_count', () => {
    const res = evaluateGithubSecurityHygiene({
      defaultBranch: 'main',
      repo: {
        allow_squash_merge: true,
        allow_merge_commit: true,
        allow_rebase_merge: false,
        allow_auto_merge: true,
        delete_branch_on_merge: false,
      },
      rulesets: [
        {
          name: 'custom-policy',
          enforcement: 'active',
          target: 'branch',
          rules: [
            {
              type: 'pull_request',
              parameters: {
                dismiss_stale_reviews_on_push: false,
                required_review_thread_resolution: false,
                require_code_owner_review: false,
                required_approving_review_count: 0,
              },
            },
          ],
        },
      ],
      workflowPermissions: {
        default_workflow_permissions: 'write',
        can_approve_pull_request_reviews: true,
      },
    });
    expect(res.defaults).toEqual({
      squashOnly: false,
      autoMergeDisabled: false,
      deleteBranchOnMerge: false,
      readOnlyActionsToken: false,
      blockPrApprovals: false,
      strictChecks: false,
      linearHistory: false,
      dismissStale: false,
      threadResolution: false,
      requireCodeOwnerReview: false,
    });
    expect(res.requiredApprovingReviewCount).toBe(0);
    expect(res.findings.some((f) => /1\+ before adding collaborators/i.test(f.detail))).toBe(true);
  });

  it('warns prominently when active ruleset has 0 required_status_checks', () => {
    const res = evaluateGithubSecurityHygiene({
      defaultBranch: 'main',
      rulesets: [
        {
          name: 'basic-protection',
          enforcement: 'active',
          target: 'branch',
          rules: [{ type: 'required_linear_history' }],
        },
      ],
    });

    expect(res.ok).toBe(true);
    expect(res.healthy).toBe(false);
    expect(res.requiredCheckCount).toBe(0);
    expect(res.summary).toBe('Action needed · missing required checks');
    expect(res.findings.some((f) => f.severity === 'warning' && /0 required checks/i.test(f.detail))).toBe(true);
  });

  it('warns when can_approve_pull_request_reviews is true or token defaults to write', () => {
    const res = evaluateGithubSecurityHygiene({
      defaultBranch: 'main',
      rulesets: [
        {
          name: 'protect',
          enforcement: 'active',
          target: 'branch',
          rules: [
            {
              type: 'required_status_checks',
              parameters: { required_status_checks: [{ context: 'verify' }] },
            },
          ],
        },
      ],
      workflowPermissions: {
        default_workflow_permissions: 'write',
        can_approve_pull_request_reviews: true,
      },
    });

    expect(res.healthy).toBe(false);
    expect(res.findings.some((f) => f.severity === 'warning' && /approve pull requests/i.test(f.label))).toBe(true);
    expect(res.findings.some((f) => f.severity === 'warning' && /write-capable/i.test(f.label))).toBe(true);
  });

  it('adds an informational note when a production-like environment lacks protection rules', () => {
    const res = evaluateGithubSecurityHygiene({
      defaultBranch: 'main',
      rulesets: [
        {
          name: 'protect',
          enforcement: 'active',
          target: 'branch',
          rules: [
            {
              type: 'required_status_checks',
              parameters: { required_status_checks: [{ context: 'ci' }] },
            },
          ],
        },
      ],
      environments: [{ name: 'production', protection_rules: [] }],
    });

    expect(res.healthy).toBe(true);
    expect(res.findings.some((f) => f.severity === 'info' && /production/i.test(f.detail))).toBe(true);
  });

  it('degrades gracefully on HTTP 403 / non-admin permissions', () => {
    const res = evaluateGithubSecurityHygiene({ accessDenied: true });
    expect(res.ok).toBe(false);
    expect(res.unavailable).toBe(true);
    expect(res.healthy).toBe(false);
    expect(res.summary).toBe('Admin-only / unavailable');
    expect(res.checks).toEqual([]);
    expect(res.findings).toEqual([]);
  });

  it('preserves existing required status checks when updating a ruleset', () => {
    const existing = {
      name: 'protect-main',
      rules: [
        {
          type: 'required_status_checks',
          parameters: {
            strict_required_status_checks_policy: true,
            do_not_enforce_on_create: true,
            required_status_checks: [{ context: 'build' }, { context: 'security-scan' }],
          },
        },
      ],
    };
    const nextWithoutChecks = {
      name: 'protect-main',
      rules: [{ type: 'required_linear_history' }],
    };
    const mergedEmpty = mergeRulesetRequiredChecks(existing, nextWithoutChecks);
    const mergedRule = mergedEmpty.rules.find((r) => r.type === 'required_status_checks');
    expect(mergedRule?.parameters?.required_status_checks).toEqual([
      { context: 'build' },
      { context: 'security-scan' },
    ]);

    const nextWithExtra = {
      name: 'protect-main',
      rules: [
        {
          type: 'required_status_checks',
          parameters: {
            required_status_checks: [{ context: 'build' }, { context: 'e2e' }],
          },
        },
      ],
    };
    const mergedUnion = mergeRulesetRequiredChecks(existing, nextWithExtra);
    const unionRule = mergedUnion.rules.find((r) => r.type === 'required_status_checks');
    expect(unionRule?.parameters?.required_status_checks).toEqual([
      { context: 'build' },
      { context: 'security-scan' },
      { context: 'e2e' },
    ]);
  });

  it('marks GitHub Secret Scanning N/A on private repos without GHAS and notes CI secret scan coverage', () => {
    const res = evaluateGithubSecurityHygiene({
      defaultBranch: 'main',
      repo: {
        private: true,
        allow_squash_merge: true,
        allow_merge_commit: false,
        allow_rebase_merge: false,
        delete_branch_on_merge: true,
      },
      rulesets: [
        {
          name: 'protect',
          enforcement: 'active',
          target: 'branch',
          rules: [
            {
              type: 'required_status_checks',
              parameters: { required_status_checks: [{ context: 'Secret Leak Scan (Gitleaks)' }] },
            },
          ],
        },
      ],
    });
    const ss = res.checks.find((c) => c.label === 'Secret scanning + push guard');
    expect(ss).toBeDefined();
    expect(ss?.status).toBe('unavailable');
    expect(ss?.ok).toBe(true);
    expect(ss?.detail).toContain('N/A (not available on this plan');
    expect(ss?.detail).toContain('covered by CI secret scan');
  });

  it('renders a calm 3-section GitHub Protection layout with real ruleset names and interactive checkboxes for all editable GitHub rules', () => {
    const appTs = fs.readFileSync(path.join(process.cwd(), 'src/ui/app.ts'), 'utf8');
    expect(appTs).toContain('data-github-security-hygiene="1"');
    expect(appTs).toContain('data-gh-protect-section="ruleset"');
    expect(appTs).toContain('data-gh-protect-section="defaults"');
    expect(appTs).toContain('data-gh-protect-section="environments-access"');
    expect(appTs).toContain('hygRulesetNames.join');
    expect(appTs).not.toContain('Branch protection ruleset');
    expect(appTs).toContain('data-gh-protect-section="required-checks"');
    expect(appTs).not.toContain('data-hygiene-required-checks="1"');
    expect(appTs).toContain('data-hygiene-required-pills="1"');
    expect(appTs).toContain('data-approving-review-note="1"');
    expect(appTs).toContain('Recommended');
    expect(appTs).toContain('Protected');
    expect(appTs).toContain('data.defaults.squashOnly === true');
    expect(appTs).toContain('data.defaults.autoMergeDisabled === true');
    expect(appTs).toContain('data.defaults.deleteBranchOnMerge === true');
    expect(appTs).toContain('data.defaults.readOnlyActionsToken === true');
    expect(appTs).toContain('data.defaults.blockPrApprovals === true');
    expect(appTs).toContain('let selectedGhProtectionRules = new Set<string>();');
    expect(appTs).toContain('data-ghas-footnote="1"');
    expect(appTs).toContain('Open in GitHub ↗');
    expect(appTs).toContain('PRs must pass checks before merging, and changes are tracked in GitHub.');
    expect(appTs).toContain("defaultToggleRow('strictChecks'");
    expect(appTs).toContain("defaultToggleRow('linearHistory'");
    expect(appTs).toContain("defaultToggleRow('dismissStale'");
    expect(appTs).toContain("defaultToggleRow('threadResolution'");
    expect(appTs).toContain("defaultToggleRow('requireCodeOwnerReview'");
    expect(appTs).toContain("defaultToggleRow('squashOnly'");
    expect(appTs).toContain("defaultToggleRow('disableAutoMerge'");
    expect(appTs).toContain("defaultToggleRow('autoDeleteBranches'");
    expect(appTs).toContain("defaultToggleRow('readOnlyActionsToken'");
    expect(appTs).toContain("defaultToggleRow('blockPrApprovals'");
    expect(appTs).toContain('data-gh-req-check=');
    expect(appTs).toContain('replaceRequiredChecks = true');
    expect(appTs).toContain('applyOnlyProvided: true');
    expect(appTs).toContain('queueMicrotask');
    const stylesCss = fs.readFileSync(path.join(process.cwd(), 'src/ui/styles.css'), 'utf8');
    expect(stylesCss).toContain('.pg-details .pg-details');
    expect(stylesCss).toContain('.pg-subcard .pg-details');
    expect(appTs).not.toContain("defaultToggleRow('protectMainRuleset'");
    expect(appTs).not.toContain("defaultToggleRow('writeCodeowners'");
    expect(appTs).not.toContain("defaultToggleRow('writeWorkflows'");
    expect(appTs).not.toContain('Configure &amp; Apply');
    expect(appTs).not.toContain('Apply Selected Protection (');
    expect(appTs).toContain('No changes');
    expect(appTs).toContain('Apply ${dirtyCount} change');
    expect(appTs).toContain('ghProtectionDirty');
    expect(appTs).not.toMatch(/<details[^>]*data-github-protection-rules="1"[^>]*\bopen\b/);
    expect(appTs).toContain('btn-fix-gh-hygiene');
    expect(appTs).toContain('hygFindings.length > 0 && allowMsg');
    const srcStrategy = fs.readFileSync(path.join(process.cwd(), 'src/server/ci-strategy.mjs'), 'utf8');
    expect(srcStrategy).not.toContain('civic-center');
    expect(srcStrategy).not.toContain('CCOS_ALLOW_PUSH');
  });
});
