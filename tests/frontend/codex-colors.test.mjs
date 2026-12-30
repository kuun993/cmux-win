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
    ['2;36;48;68', '2;242;244;246'], ['5;236', '5;255'],
    ['5;188', '5;236'], ['5;235', '5;231'], ['5;255', '5;238'],
  ]) {
    const colors = new CodexColors();
    const front = '\x1b[38;' + fg + 'm';
    const back = '\x1b[48;' + bg + 'm';
    const raw = front + back + 'a' + back + front + 'b\x1b[0;38;' + fg + ';48;' + bg + 'mc';
    assert.deepEqual(colors.apply(encode(raw)), encode('\x1b[39;40ma\x1b[39;40mb\x1b[0;39;40mc'));
  }
});

test('Codex gray fallbacks accept a leading reset and either color order across frames', () => {
  for (const [fg, bg] of [['2;238;238;238', '2;68;68;68'], ['5;255', '5;238']]) {
    const raw = encode(`\x1b[0;38;${fg}m\x1b[48;${bg}m\x1b[K\x1b[48;${bg};38;${fg}m› 中文\x1b[0m`);
    const colors = new CodexColors();
    assert.deepEqual(Buffer.concat(Array.from(raw, byte => colors.apply(Uint8Array.of(byte)))),
      Buffer.from('\x1b[0;39;40m\x1b[K\x1b[39;40m› 中文\x1b[0m'));
  }
});

test('Codex links and footer follow the palette while OSC 8, ANSI errors and unrelated colors survive', () => {
  const link = '\x1b]8;;https://example.invalid/\x07链接\x1b]8;;\x07\x1b[24m';
  const other = '\x1b[38;5;1;49m■ Error\x1b[0m\x1b[38;5;111mplain\x1b[38;5;223;48;5;123mcustom\x1b[0m';
  for (const [url, model, path] of [
    ['2;137;180;250', '2;246;226;183', '2;171;223;167'], ['5;111', '5;223', '5;151'],
    ['2;30;102;245', '2;154;104;34', '2;60;130;45'], ['5;27', '5;94', '5;22'],
  ]) {
    const raw = encode(`\x1b[4m\x1b[38;${url};49m${link}\x1b[38;${model};49mModel\x1b[38;${path};49m~${other}`);
    const colors = new CodexColors();
    assert.deepEqual(Buffer.concat(Array.from(raw, byte => colors.apply(Uint8Array.of(byte)))),
      Buffer.from(`\x1b[4m\x1b[34;49m${link}\x1b[33;49mModel\x1b[32;49m~${other}`));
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
