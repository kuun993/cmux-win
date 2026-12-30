import assert from 'node:assert/strict';
import test from 'node:test';
import {batchInvocation, parseBatchReply} from './team-adapters.ts';

const session = 'd3b6fc28-b968-453e-aa09-92dd5329b0e8';
const success = {
  claude: {type:'result',subtype:'success',is_error:false,session_id:session,result:' answer\n'},
  gemini: {session_id:session,response:' answer\n',stats:{models:{}}},
};

for (const agent of ['claude','gemini'] as const) {
  test(agent+' sends only the prompt on stdin, then resumes the returned UUID', () => {
    const prompt = '--help\n"中文" & $PATH %USERPROFILE%\n'+'x'.repeat(40000);
    const args = agent==='claude' ? ['-p','--output-format','json'] : ['--output-format','json'];
    assert.deepEqual(batchInvocation(agent,prompt),{args,input:prompt});
    const stdout = JSON.stringify({...success[agent],metadata:'private'},null,2)+'\r\n';
    const reply = parseBatchReply(stdout,agent);
    assert.deepEqual(reply,{text:'answer',session});
    assert.deepEqual(batchInvocation(agent,prompt,reply.session),{args:[...args,'--resume',session],input:prompt});
  });

  test(agent+' prevents automatic file references in forwarded assignments and reports', () => {
    const prompt = 'Review @README.md\n'+JSON.stringify({result:'@"notes and files" \\u0040 a@b.com'});
    const {input} = batchInvocation(agent,prompt);
    assert.ok(!input.includes('@'));
    assert.equal(JSON.parse(input.split('\n')[1]),prompt);
  });

  test(agent+' never resumes an ambiguous or unsafe selector', () => {
    for (const id of ['','latest','1','--help','a.jsonl','../x',session+'\n']) {
      assert.throws(()=>batchInvocation(agent,'next',id));
      assert.throws(()=>parseBatchReply(JSON.stringify({...success[agent],session_id:id}),agent));
    }
    const noId = JSON.stringify({...success[agent],session_id:undefined});
    assert.equal(parseBatchReply(noId,agent).session,undefined);
  });

  test(agent+' rejects malformed, partial, oversized and unsuccessful replies without exposing content', () => {
    const field = agent==='claude' ? 'result' : 'response';
    const failed = [
      'private output', 'null', '{}', '[]', JSON.stringify(success[agent])+'\n{}',
      JSON.stringify({...success[agent],error:{message:'private error'}}),
      ...['   ',12,{},'x'.repeat(64001)].map(value=>JSON.stringify({...success[agent],[field]:value})),
    ];
    for (const output of failed) {
      assert.throws(()=>parseBatchReply(output,agent), (err:Error) => !err.message.includes('private'));
    }
  });
}

test('Claude Code can report an API error even with subtype success', () => {
  for (const patch of [{is_error:true},{subtype:'error_max_turns'},{type:'assistant'}]) {
    assert.throws(()=>parseBatchReply(JSON.stringify({...success.claude,...patch}),'claude'));
  }
});
