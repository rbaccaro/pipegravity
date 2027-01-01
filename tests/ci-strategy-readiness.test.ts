// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { inspectGithubHostingReadiness } from '../src/server/ci-strategy.mjs';

describe('inspectGithubHostingReadiness', () => {
  it('flags missing workflows on a brand-new repo', () => {
    const res = inspectGithubHostingReadiness({ workflows: [] });
    expect(res.ready).toBe(false);
    expect(res.gaps.map((g) => g.kind)).toEqual(['no_workflows']);
  });

  it('detects missing vars, secrets, environments, and env blocks (zero secret values)', () => {
    const res = inspectGithubHostingReadiness({
      workflows: [
        {
          file: 'deploy-staging.yml',
          content: `
name: 2 · Deploy to Staging
permissions:
  id-token: write
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - run: echo \${{ vars.GCP_PROJECT_ID }} \${{ vars.STAGE_URL }} \${{ secrets.API_KEY }} \${{ secrets.GITHUB_TOKEN }}
`,
        },
        {
          file: 'promote-production.yml',
          content: `
name: 3 · Promote to Production
jobs:
  promote:
    environment:
      name: production
      url: \${{ vars.PROD_URL }}
    runs-on: ubuntu-latest
    steps:
      - run: echo \${{ vars.GCP_PROJECT_ID }}
`,
        },
      ],
      ghVariables: ['GCP_PROJECT_ID'],
      ghSecrets: [],
      ghEnvironments: [],
    });

    expect(res.ready).toBe(false);
    expect(res.usesOidc).toBe(true);
    expect(res.usesLegacyKeys).toBe(false);
    expect(res.missingVars).toEqual(['PROD_URL', 'STAGE_URL']);
    expect(res.missingSecrets).toEqual(['API_KEY']);
    expect(res.missingEnvs).toEqual(['production']);
    expect(res.missingEnvBlocks).toEqual(['deploy-staging.yml']);
    expect(res.referencedSecrets).not.toContain('GITHUB_TOKEN');
  });

  it('flags legacy static JSON key secrets instead of keyless OIDC/WIF', () => {
    const res = inspectGithubHostingReadiness({
      workflows: [
        {
          file: 'deploy-staging.yml',
          content: `
jobs:
  deploy:
    environment: staging
    steps:
      - run: echo \${{ secrets.GCP_SA_KEY }}
`,
        },
      ],
      ghSecrets: ['GCP_SA_KEY'],
      ghEnvironments: ['staging'],
    });
    expect(res.ready).toBe(false);
    expect(res.usesLegacyKeys).toBe(true);
    expect(res.gaps.some((g) => g.kind === 'legacy_key')).toBe(true);
  });

  it('reports ready when all vars, secrets, environments, and keyless OIDC are present', () => {
    const res = inspectGithubHostingReadiness({
      workflows: [
        {
          file: 'deploy-staging.yml',
          content: `
permissions:
  id-token: write
jobs:
  deploy:
    environment: { name: staging, url: \${{ vars.STAGE_URL }} }
    steps:
      - run: echo \${{ vars.GCP_PROJECT_ID }}
`,
        },
      ],
      ghVariables: ['GCP_PROJECT_ID', 'STAGE_URL'],
      ghSecrets: [],
      ghEnvironments: ['staging'],
    });
    expect(res.ready).toBe(true);
    expect(res.gaps).toEqual([]);
  });
});
