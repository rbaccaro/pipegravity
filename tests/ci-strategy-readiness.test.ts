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
      - uses: google-github-actions/auth@v2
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
    expect(res.usesOidc).toBe(true);
    expect(res.oidcMessage).toBe('Keyless OIDC / WIF active — no cloud secrets required.');
    expect(res.oidcEnvNote).toContain('attribute.repository');
  });

  it('treats optional guarded secrets and defaulted vars as satisfied (not missing gaps)', () => {
    const res = inspectGithubHostingReadiness({
      workflows: [
        {
          file: 'deploy-staging.yml',
          content: `
permissions:
  id-token: write
jobs:
  deploy:
    environment: staging
    steps:
      - uses: google-github-actions/auth@v2
      - name: Smoke test
        env:
          SMOKE_EMAIL: \${{ secrets.SMOKE_TEST_EMAIL }}
          SMOKE_PW: \${{ secrets.SMOKE_TEST_PASSWORD }}
          TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: |
          if [ -z "$SMOKE_EMAIL" ] || [ -z "$SMOKE_PW" ]; then
            echo "::warning::Skipping authenticated smoke test"
          fi
          echo "db=\${{ vars.PROD_PGDATABASE || 'civic_center' }}"
`,
        },
        {
          file: 'promote-production.yml',
          content: `
jobs:
  promote:
    environment: production
    steps:
      - name: Notify
        if: \${{ secrets.SLACK_WEBHOOK != '' }}
        run: echo "ok"
      - name: Optional hook
        continue-on-error: true
        run: echo "\${{ secrets.OPTIONAL_HOOK }}"
`,
        },
      ],
      ghVariables: [],
      ghSecrets: [],
      ghEnvironments: ['staging', 'production'],
    });

    expect(res.ready).toBe(true);
    expect(res.missingSecrets).toEqual([]);
    expect(res.optionalSecrets).toEqual(['OPTIONAL_HOOK', 'SLACK_WEBHOOK', 'SMOKE_TEST_EMAIL', 'SMOKE_TEST_PASSWORD']);
    expect(res.missingVars).toEqual([]);
    expect(res.defaultedVars).toEqual([{ name: 'PROD_PGDATABASE', defaultValue: 'civic_center' }]);
    expect(res.referencedSecrets).not.toContain('GITHUB_TOKEN');
    expect(res.gaps).toEqual([]);
  });

  it('does not flag cloud JSON key secrets when keyless OIDC/WIF is active', () => {
    const res = inspectGithubHostingReadiness({
      workflows: [
        {
          file: 'deploy-staging.yml',
          content: `
permissions:
  id-token: write
jobs:
  deploy:
    environment: staging
    steps:
      - uses: aws-actions/configure-aws-credentials@v4
      - run: echo \${{ secrets.LEGACY_CREDENTIALS }}
`,
        },
      ],
      ghSecrets: ['LEGACY_CREDENTIALS'],
      ghEnvironments: ['staging'],
    });
    expect(res.usesOidc).toBe(true);
    expect(res.usesLegacyKeys).toBe(false);
    expect(res.oidcMessage).toBe('Keyless OIDC / WIF active — no cloud secrets required.');
    expect(res.gaps).toEqual([]);
  });

  it('detects provider metadata and console deep links from workflows and non-secret vars', () => {
    const gcp = inspectGithubHostingReadiness({
      workflows: [{ file: 'deploy-staging.yml', content: 'uses: google-github-actions/auth@v2\nuses: google-github-actions/deploy-cloudrun@v2' }],
      ghVariableValues: { GCP_PROJECT_ID: 'acme-prod', GCP_REGION: 'us-west1', PROD_PGDATABASE: 'acme_db' },
      ghSecrets: ['OPTIONAL_NOTE'],
    });
    expect(gcp.provider).toBe('google-cloud-run');
    expect(gcp.providerLabel).toBe('Google Cloud Run');
    expect(gcp.projectId).toBe('acme-prod');
    expect(gcp.region).toBe('us-west1');
    expect(gcp.database).toBe('acme_db');
    expect(gcp.consoleUrl).toBe('https://console.cloud.google.com/run?project=acme-prod');
    expect(gcp.configuredVars).toEqual(['GCP_PROJECT_ID', 'GCP_REGION', 'PROD_PGDATABASE']);
    expect(gcp.configuredSecrets).toEqual(['OPTIONAL_NOTE']);

    const cf = inspectGithubHostingReadiness({
      workflows: [{ file: 'deploy.yml', content: 'uses: cloudflare/wrangler-action@v3' }],
      ghVariableValues: { CLOUDFLARE_ACCOUNT_ID: 'acct123' },
    });
    expect(cf.provider).toBe('cloudflare');
    expect(cf.consoleUrl).toBe('https://dash.cloudflare.com/acct123');
  });
});
