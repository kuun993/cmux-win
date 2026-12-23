import assert from 'node:assert/strict';
import test from 'node:test';
import {CodexColors} from '../../frontend/runtime/codex-colors.ts';

const encode = text => new TextEncoder().encode(text);
const rgb = '\x1b[38;2;238;238;238;48;2;68;68;68m';

test('Codex message colors survive every byte split including the prompt glyph and CJK text', () => {
  const raw = encode(rgb + '\x1b[K\x1b[1m\x1b[2m' + rgb + '› \x1b[22m中文👍\x1b[0m\r\n' +
    '\x1b[38;5;147;48;5;238m  [Image #1]\x1b[0m');
  const expected = Buffer.from('\x1b[39;40m\x1b[K\x1b[34;40m› \x1b[39m中文👍\x1b[0m\r\n' +
    '\x1b[34;40m  [Image #1]\x1b[0m');
  for (let i = 0; i <= raw.length; i++) {
    const colors = new CodexColors();
    assert.deepEqual(Buffer.concat([colors.apply(raw.subarray(0,i)), colors.apply(raw.subarray(i))]), expected);
  }
  const colors = new CodexColors();
  assert.deepEqual(Buffer.concat(Array.from(raw, byte => colors.apply(Uint8Array.of(byte)))), expected);
});

test('recognize explicit Codex dark, light and fallback palettes and separated SGR commands', () => {
  for (const [fg, bg] of [
    ['2;203;213;225', '2;49;50;55'], ['2;27;36;56', '2;249;249;249'],
    ['5;188', '5;236'], ['5;235', '5;231'], ['5;255', '5;238'],
  ]) {
    const colors = new CodexColors();
    const front = '\x1b[38;' + fg + 'm';
    const back = '\x1b[48;' + bg + 'm';
    const raw = front + back + 'a' + back + front + 'b\x1b[0;38;' + fg + ';48;' + bg + 'mc';
    assert.deepEqual(colors.apply(encode(raw)), encode('\x1b[39;40ma\x1b[39;40mb\x1b[0;39;40mc'));
  }
});

test('preserve unrelated colors, terminal controls and bytes after partial matches', () => {
  const raw = encode('\x1b[38;2;238;238;238;48;2;68;68;69mnear\x1b[0m' +
    '\x1b[1m\x1b[2m\x1b[38;5;255mtext\x1b[48;5;238m\x1b[K\x1b[6n\x1b]11;?\x1b\\');
  const colors = new CodexColors();
  assert.deepEqual(Buffer.concat(Array.from(raw, byte => colors.apply(Uint8Array.of(byte)))), Buffer.from(raw));
  const binary = Uint8Array.of(255, 234, 5, 0, 1);
  assert.equal(colors.apply(binary), binary);
});
