/** The pre-configuration allowlist. Installing another plugin never opts a Worker into it. */
export const DEFAULT_WORKER_TOOLS = ['read', 'write', 'edit', 'read_image', 'glob', 'grep', 'bash', 'pwsh', 'job_output', 'job_list',
  'job_kill', 'web_search', 'web_fetch', 'skill', 'todo_write', 'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'interrupt_agent']

// Keep the control plane out of the catalog AND reject it in submitted settings. Native subagent controls
// operate within the delegation tree; session_* is a different, cross-Session API.
const reserved = /(?:^|[_.-])(?:orchestrator|superagent|tickets?|sessions?|schedules?|plugin_manager|goals?|settings|profiles?|permissions?|sandbox|workspaces?)(?:[_.-]|$)/i
const fixed = new Set(['repository_context', 'structured_output', 'run_code', 'ask_user_question', 'present', 'list_host', 'change_host', 'feishu_doc_edit'])
export function selectableWorkerTool(name: string): boolean {
  return /^[\w.-]+$/.test(name) && !reserved.test(name) && !fixed.has(name)
}
