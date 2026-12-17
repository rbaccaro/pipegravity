// SPDX-License-Identifier: AGPL-3.0-only

export const UI_MESSAGE_TIMEOUT_MS = 180_000;
export const UPDATE_CONTEXT_TIMEOUT_MS = 30_000;
export const AUX_PANE_TIMEOUT_MS = 15_000;

const LONG_NETWORK_TOOLS = new Set([
  'app_clone_repo',
  'app_create_pr',
  'app_create_draft_pr',
  'app_github_collab',
  'app_update_plugin',
  'app_propose_upstream',
]);

/**
 * Returns an appropriate JSON-RPC client timeout budget (ms) for a given PipeGravity MCP tool,
 * preventing `@modelcontextprotocol/ext-apps`'s default 60s timeout (`-32001`) from aborting
 * legitimate browser OAuth, Git network, or update workflows.
 */
export function getToolTimeoutMs(
  toolName: string,
  args: Record<string, unknown> = {},
): number {
  if (toolName === 'app_cloud_auth') {
    const action = String(args.action || '');
    if (action === 'login') return 210_000;
    if (action === 'create_project') return 90_000;
    return 30_000;
  }
  if (LONG_NETWORK_TOOLS.has(toolName)) {
    return 180_000;
  }
  if (toolName === 'app_get_status' && args.passive === true) {
    return 15_000;
  }
  if (toolName === 'app_log_diagnostic') {
    return 10_000;
  }
  return 90_000;
}

/**
 * Detects transient MCP JSON-RPC transport errors (`-32001` Request timed out,
 * `-32000` Connection closed / transport error, or `AbortError` frame teardown)
 * so UI can log a silent `mcp_timeout` diagnostic and show a calm toast instead
 * of firing the plugin crash banner.
 */
export function isTransientMcpTransportError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof Error && err.name === 'AbortError') return true;
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? Number((err as { code?: unknown }).code)
      : NaN;
  if (code === -32001 || code === -32000) return true;

  const msg =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : typeof err === 'object' && err !== null && 'message' in err
          ? String((err as { message?: unknown }).message || '')
          : String(err);

  return /(?:MCP error -32001|MCP error -32000|Request timed out|Connection closed|Not connected|AbortError)/i.test(
    msg,
  );
}

/**
 * Produces a concise, user-friendly toast message for MCP transport errors.
 */
export function formatMcpErrorForToast(err: unknown, fallback = 'Request did not complete.'): string {
  const msg = err instanceof Error ? err.message : String(err || '');
  if (/(?:-32001|Request timed out)/i.test(msg)) {
    return 'Request timed out — the operation may still be finishing. Click Refresh or retry.';
  }
  if (/(?:-32000|Connection closed|Not connected)/i.test(msg)) {
    return 'Connection to PipeGravity paused briefly — please retry.';
  }
  return fallback;
}

/**
 * Connects the MCP App client with bounded retry on transient transport errors.
 */
export async function connectWithRetry(
  connectFn: () => Promise<void>,
  {
    maxAttempts = 3,
    baseDelayMs = 250,
    delayFn = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
  }: {
    maxAttempts?: number;
    baseDelayMs?: number;
    delayFn?: (ms: number) => Promise<void>;
  } = {},
): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await connectFn();
      return;
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts || !isTransientMcpTransportError(err)) {
        throw err;
      }
      await delayFn(baseDelayMs * attempt);
    }
  }
  throw lastErr;
}

export const PLUGIN_DIAGNOSTIC_CATEGORIES = new Set([
  'ui_error',
  'server_error',
  'proxy_error',
]);

/**
 * Returns true strictly when a diagnostic entry represents an internal PipeGravity plugin error
 * (`ui_error`, `server_error`, `proxy_error`) and NOT a user-app preview runtime error
 * (`app_runtime_error`, e.g. HTTP 5xx from the previewed app), `preview_boot_error`,
 * `step_failure`, or transient `mcp_timeout` — even if legacy entries recorded `source: "ui"`.
 */
export function isPluginDiagnosticEntry(
  entry: { category?: string; source?: string; message?: string } | null | undefined,
): boolean {
  if (!entry || typeof entry !== 'object') return false;
  if (!PLUGIN_DIAGNOSTIC_CATEGORIES.has(String(entry.category || ''))) return false;
  if (isTransientMcpTransportError({ message: entry.message || '' })) return false;
  return true;
}
