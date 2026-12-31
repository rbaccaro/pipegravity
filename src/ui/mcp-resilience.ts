// SPDX-License-Identifier: Apache-2.0

export const UI_MESSAGE_TIMEOUT_MS = 180_000;
export const UPDATE_CONTEXT_TIMEOUT_MS = 30_000;
export const AUX_PANE_TIMEOUT_MS = 15_000;

/**
 * Antigravity's MCP Host Proxy enforces a hard 3m0s (180_000ms) gRPC deadline
 * (`MCP error 4: [deadline_exceeded]`) on `tools/call` for an app. Keep all
 * client tool timeouts strictly below this ceiling so long workflows use
 * non-blocking background polling or resolve cleanly before the host aborts.
 */
export const HOST_MCP_TOOL_DEADLINE_MS = 180_000;
export const MAX_SAFE_TOOL_TIMEOUT_MS = 150_000;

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
 * legitimate Git network or update workflows while staying strictly below Antigravity Host's
 * 180_000ms gRPC deadline (`MCP error 4: [deadline_exceeded]`).
 */
export function getToolTimeoutMs(
  toolName: string,
  args: Record<string, unknown> = {},
): number {
  if (toolName === 'app_cloud_auth') {
    const action = String(args.action || '');
    if (action === 'create_project') return 90_000;
    if (action === 'login_status' || action === 'cancel_login') return 25_000;
    // `login` launches non-blocking browser OAuth and returns immediately (<1s)
    return 30_000;
  }
  if (toolName === 'app_list_gcloud_resources') {
    return 35_000;
  }
  if (LONG_NETWORK_TOOLS.has(toolName)) {
    return MAX_SAFE_TOOL_TIMEOUT_MS;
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
 * Detects transient MCP JSON-RPC & Host gRPC transport errors:
 * - JSON-RPC `-32001` (`Request timed out`) and `-32000` (`Connection closed`)
 * - Antigravity Host gRPC `4` (`[deadline_exceeded]` / `context deadline exceeded`)
 *   and `14` (`[unavailable]`)
 * - `AbortError` frame teardown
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
  if (code === -32001 || code === -32000 || code === 4 || code === 14) return true;

  const msg =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : typeof err === 'object' && err !== null && 'message' in err
          ? String((err as { message?: unknown }).message || '')
          : String(err);

  return /(?:MCP error -32001|MCP error -32000|MCP error 4\b|MCP error 14\b|\[deadline_exceeded\]|\[unavailable\]|context deadline exceeded|timed out after \d+|Request timed out|Connection closed|Not connected|AbortError|MCP_SERVER_STATUS_PENDING|MCP_SERVER_STATUS_INITIALIZING|mcp server\s+"?[^"]*"?\s+is not ready|mcp server\s+"?[^"]*"?\s+(?:is\s+)?not found)/i.test(
    msg,
  );
}

/**
 * Produces a concise, user-friendly toast message for MCP transport errors.
 */
export function formatMcpErrorForToast(err: unknown, fallback = 'Request did not complete.'): string {
  const msg = err instanceof Error ? err.message : String(err || '');
  if (
    /(?:-32001|MCP error 4\b|\[deadline_exceeded\]|context deadline exceeded|timed out after \d+|Request timed out)/i.test(
      msg,
    )
  ) {
    return 'Request timed out — the operation may still be finishing. Click Refresh or retry.';
  }
  if (/(?:MCP_SERVER_STATUS_PENDING|MCP_SERVER_STATUS_INITIALIZING|mcp server\s+"?[^"]*"?\s+is not ready)/i.test(msg)) {
    return 'PipeGravity is still starting up — please wait a moment and retry.';
  }
  if (/mcp server\s+"?[^"]*"?\s+(?:is\s+)?not found/i.test(msg)) {
    return 'PipeGravity is restarting or unavailable — please wait a moment and retry.';
  }
  if (/(?:-32000|MCP error 14\b|\[unavailable\]|Connection closed|Not connected)/i.test(msg)) {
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
