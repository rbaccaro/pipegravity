// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { auditWorkflowConsistency } from '../src/server/ci-strategy.mjs';

const STAGE_HEALTHY = `
name: Deploy to Staging
on: workflow_dispatch
concurrency:
  group: deploy-staging
  cancel-in-progress: false
env:
  STAGE_DATABASE: \${{ vars.STAGE_DATABASE || 'app_stage' }}
jobs:
  deploy:
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - uses: google-github-actions/deploy-cloudrun@v2
`;

const PROD_HEALTHY = `
name: Promote to Production
on: workflow_dispatch
concurrency:
  group: deploy-production
  cancel-in-progress: false
env:
  PROD_DATABASE: \${{ vars.PROD_DATABASE || 'app' }}
jobs:
  promote:
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - uses: google-github-actions/deploy-cloudrun@v2
`;

describe('auditWorkflowConsistency', () => {
  it('returns empty array for empty or pure CI repos (no false warnings)', () => {
    expect(auditWorkflowConsistency([])).toEqual([]);
    expect(
      auditWorkflowConsistency([
        {
          file: 'ci.yml',
          content: 'name: CI\non: pull_request\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n',
        },
      ]),
    ).toEqual([]);
  });

  it('returns empty array for healthy symmetrical Staging + Prod workflows', () => {
    const notes = auditWorkflowConsistency([
      { file: 'deploy-staging.yml', content: STAGE_HEALTHY },
      { file: 'promote-production.yml', content: PROD_HEALTHY },
    ]);
    expect(notes).toEqual([]);
  });

  it('flags missing concurrency guard on hosting workflows', () => {
    const noConcurrency = STAGE_HEALTHY.replace(/concurrency:[\s\S]*?cancel-in-progress:\s*false\n/, '');
    const notes = auditWorkflowConsistency([{ file: 'custom-stage.yml', content: noConcurrency }]);
    expect(notes).toHaveLength(1);
    expect(notes[0].id).toBe('missing-concurrency');
    expect(notes[0].file).toBe('custom-stage.yml');
  });

  it('flags cancel-in-progress: true on deploy workflows', () => {
    const unsafeCancel = STAGE_HEALTHY.replace('cancel-in-progress: false', 'cancel-in-progress: true');
    const notes = auditWorkflowConsistency([{ file: 'deploy-staging.yml', content: unsafeCancel }]);
    expect(notes).toHaveLength(1);
    expect(notes[0].id).toBe('unsafe-cancel-in-progress');
  });

  it('detects Staging <-> Prod env asymmetry (literal vs vars.*)', () => {
    const stageLiteral = STAGE_HEALTHY.replace(
      "${{ vars.STAGE_DATABASE || 'app_stage' }}",
      'app_stage',
    );
    const notes = auditWorkflowConsistency([
      { file: 'deploy-staging.yml', content: stageLiteral },
      { file: 'promote-production.yml', content: PROD_HEALTHY },
    ]);
    expect(notes).toHaveLength(1);
    expect(notes[0].id).toBe('env-var-asymmetry');
    expect(notes[0].file).toBe('deploy-staging.yml');
    expect(notes[0].detail).toContain('STAGE_DATABASE');
    expect(notes[0].detail).toContain('PROD_DATABASE');
  });

  it('flags missing timeout-minutes on hosting workflows', () => {
    const noTimeout = STAGE_HEALTHY.replace('    timeout-minutes: 20\n', '');
    const notes = auditWorkflowConsistency([{ file: 'deploy-staging.yml', content: noTimeout }]);
    expect(notes).toHaveLength(1);
    expect(notes[0].id).toBe('missing-timeout');
  });

  it('does not warn for single-environment repos or secret references', () => {
    const stageOnlyWithSecret = `
name: Deploy to Staging
on: workflow_dispatch
concurrency:
  group: deploy-staging
  cancel-in-progress: false
env:
  STAGE_DATABASE: app_stage
  STAGE_TOKEN: \${{ secrets.STAGE_TOKEN }}
jobs:
  deploy:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: google-github-actions/deploy-cloudrun@v2
`;
    expect(auditWorkflowConsistency([{ file: 'stage.yml', content: stageOnlyWithSecret }])).toEqual([]);
  });
});
