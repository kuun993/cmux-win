import {isObject} from './common.ts';

type BatchAgent = 'claude' | 'gemini';

// Both CLIs also accept non-ID selectors (names, indexes or the latest session).
function sessionId(value:unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)) {
    throw new Error('Invalid CLI session ID');
  }
  return value;
}

export function batchInvocation(agent:BatchAgent, prompt:string, session?:string): {args:string[]; input:string} {
  // Gemini enters headless mode on piped stdin. Its -p flag requires another prompt argument.
  const args = agent === 'claude' ? ['-p','--output-format','json'] : ['--output-format','json'];
  if (session !== undefined) args.push('--resume',sessionId(session));
  // Both CLIs expand @paths in stdin, even inside quoted worker reports. Encode losslessly
  // so an untrusted report cannot attach files from the next member's working directory.
  const input = prompt.includes('@')
    ? 'Decode the following JSON string and follow its instructions.\n'+JSON.stringify(prompt).replaceAll('@','\\u0040')
    : prompt;
  return {args,input};
}

export function parseBatchReply(stdout:string, agent:BatchAgent): {text:string; session?:string} {
  let reply:unknown;
  try {
    reply = JSON.parse(stdout.trim());
  } catch {
    // JSON syntax errors can include excerpts of private model output.
    throw new Error('Invalid CLI reply');
  }
  if (!isObject(reply) || reply.error != null) throw new Error('CLI turn failed');
  if (agent === 'claude' && (reply.type !== 'result' || reply.subtype !== 'success' || reply.is_error !== false)) {
    throw new Error('Claude Code turn failed');
  }
  const text = agent === 'claude' ? reply.result : reply.response;
  if (typeof text !== 'string' || !text.trim()) throw new Error('No final reply');
  if (text.length > 64000) throw new Error('Reply exceeds 64000 characters');
  const session = reply.session_id === undefined ? undefined : sessionId(reply.session_id);
  return {text:text.trim(),session};
}
