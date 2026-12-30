// Shared by task and team code without importing Node's command discovery in the UI.
export const labels = {
  codex: 'Codex', kimi: 'Kimi Code', claude: 'Claude Code', gemini: 'Gemini CLI', manual: '本机终端',
};
export type Agent = keyof typeof labels;
export type CliAgent = Exclude<Agent, 'manual'>;
