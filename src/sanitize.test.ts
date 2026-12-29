import { describe, it } from 'node:test';
import assert from 'node:assert';
import { displayWidth, padEndDisplay, sanitizeForTerminal, stringifyForTerminal, stripTerminalEscapes } from './sanitize.js';

describe('sanitizeForTerminal', () => {
  it('strips ESC-based ANSI/CSI sequences', () => {
    const out = sanitizeForTerminal('\x1b[2J\x1b[H malicious \x1b[31mred\x1b[0m');
    assert.ok(!out.includes('\x1b'), 'ESC byte must be removed');
    assert.match(out, /malicious/);
    assert.match(out, /red/);
  });

  it('strips OSC sequences (e.g. window title / OSC 52 clipboard writes)', () => {
    const out = sanitizeForTerminal('\x1b]0;pwned\x07innocent text\x1b]52;c;ZGF0YQ==\x07');
    assert.ok(!out.includes('\x1b'));
    assert.ok(!out.includes('\x07'));
    assert.match(out, /innocent text/);
  });

  it('strips APC/PM strings whole (ESC _ / ESC ^, BEL or ST terminated)', () => {
    const out = sanitizeForTerminal('\x1b_payload\x07ok\x1b^secret\x1b\\');
    assert.ok(!out.includes('\x1b'));
    assert.ok(!out.includes('\x07'));
    assert.match(out, /ok/);
    assert.ok(!out.includes('payload'));
    assert.ok(!out.includes('secret'));
    // Parity with OSC: same input (different introducer) should produce same output
    assert.strictEqual(
      sanitizeForTerminal('\x1b_payload\x07'),
      sanitizeForTerminal('\x1b]0;payload\x07'),
    );
  });

  it('strips other C0 control characters and DEL/C1', () => {
    const out = sanitizeForTerminal('a\x00b\x01c\x08d\x0be\x0cf\x0dg\x7fh\x9fi');
    assert.strictEqual(out, 'a b c d e f g h i');
  });

  it('preserves newlines and tabs', () => {
    const out = sanitizeForTerminal('line one\nline\ttwo');
    assert.strictEqual(out, 'line one\nline\ttwo');
  });

  it('collapses runs of stripped characters and surrounding whitespace to a single space', () => {
    const out = sanitizeForTerminal('foo\x1b[31m\x1b[0mbar');
    assert.strictEqual(out, 'foo bar');
  });

  it('trims leading and trailing whitespace produced by stripping', () => {
    const out = sanitizeForTerminal('\x1b[31mhello\x1b[0m');
    assert.strictEqual(out, 'hello');
  });

  it('is a no-op for plain text', () => {
    assert.strictEqual(sanitizeForTerminal('plain excuse text'), 'plain excuse text');
  });
});

describe('sanitizeForTerminal string-control strips', () => {
  it('handles floods of unterminated OSC/APC/PM introducers quickly', () => {
    for (const intro of ['\x1b]', '\x1b_', '\x1b^']) {
      const start = Date.now();
      const out = sanitizeForTerminal(intro.repeat(20000) + 'tail');
      assert.ok(Date.now() - start < 500);
      assert.ok(out.endsWith('tail'));
      assert.ok(!out.includes('\x1b'));
    }
  });

  it('still consumes terminated strings whole', () => {
    assert.strictEqual(sanitizeForTerminal('a\x1b]0;title\x07b'), 'a b');
    assert.strictEqual(sanitizeForTerminal('a\x1b]0;title\x1b\\b'), 'a b');
    assert.strictEqual(sanitizeForTerminal('a\x1b_pay\x07b\x1b^pm\x1b\\c'), 'a b c');
  });

  it('consumes an unterminated introducer before a later terminated string', () => {
    assert.strictEqual(sanitizeForTerminal('\x1b]x\x1b]y\x07z'), 'z');
  });
});

// Each case below pins one recogniser in stripTerminalEscapes with an input
// only that recogniser consumes whole: if its pattern regresses, the generic
// two-byte ESC rule or the final control-char sweep still removes the ESC
// byte, but the sequence's payload or final byte leaks into the output.
describe('stripTerminalEscapes', () => {
  it('strips a DCS string with a multi-character body whole (ESC P ... ST)', () => {
    assert.strictEqual(stripTerminalEscapes('a\x1bPq#0;2;0;0;0#0~~\x1b\\b'), 'a b');
  });

  it('strips charset-designation sequences whole (ESC ( B, ESC ) 0)', () => {
    assert.strictEqual(stripTerminalEscapes('a\x1b(Bb'), 'a b');
    assert.strictEqual(stripTerminalEscapes('a\x1b)0b'), 'a b');
  });

  it('strips keypad-mode sequences whole (ESC =, ESC >)', () => {
    assert.strictEqual(stripTerminalEscapes('a\x1b=b\x1b>c'), 'a b c');
  });

  it('strips nF intermediate-byte ESC sequences whole', () => {
    assert.strictEqual(stripTerminalEscapes('a\x1b#8b'), 'a b');
    assert.strictEqual(stripTerminalEscapes('a\x1b%Gb'), 'a b');
    assert.strictEqual(stripTerminalEscapes('a\x1b Fb'), 'a b');
    assert.strictEqual(stripTerminalEscapes('\x1b(xq'), ' q');
  });

  it('strips other two-byte ESC sequences whole (ESC M reverse index)', () => {
    assert.strictEqual(stripTerminalEscapes('a\x1bMb'), 'a b');
  });

  it('removes the final byte of Fs/Fp two-byte sequences (ESC c, ESC 7, ESC 8)', () => {
    assert.strictEqual(stripTerminalEscapes('a\x1bcb'), 'a b');
    assert.strictEqual(stripTerminalEscapes('a\x1b7b'), 'a b');
    assert.strictEqual(stripTerminalEscapes('a\x1b8b'), 'a b');
  });

  it('collapses a run of raw C0/C1 control bytes to one replacement', () => {
    assert.strictEqual(stripTerminalEscapes('a\x01\x02\x9b\x9dz'), 'a z');
  });

  it('removes bidi override, embedding and isolate controls', () => {
    for (const cp of [0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069]) {
      assert.strictEqual(sanitizeForTerminal(`a${String.fromCodePoint(cp)}b`), 'a b', `U+${cp.toString(16)}`);
    }
    assert.strictEqual(stripTerminalEscapes('x\u2067y\u2069z', ''), 'xyz');
    assert.strictEqual(stripTerminalEscapes('a\u202E\u2066b'), 'a b', 'a run collapses to one replacement');
  });

  it('leaves ZWJ in place so emoji sequences keep their width', () => {
    assert.strictEqual(sanitizeForTerminal('👨‍👩‍👧'), '👨‍👩‍👧');
    assert.strictEqual(displayWidth('👨‍👩‍👧'), 2);
  });

  it('defaults the replacement to a single space', () => {
    assert.strictEqual(stripTerminalEscapes('a\x01b'), 'a b');
    assert.strictEqual(stripTerminalEscapes('a\x01b', ''), 'ab');
  });

  it('keeps the word gap a horizontal cursor move draws, even with no-trace replacement', () => {
    // CUF (ESC[1C), HPR (ESC[2a), CHA (ESC[5G) and HPA (ESC[`) draw blank
    // cells between words on screen. The matcher-input callers strip with
    // '' so SGR codes cannot split phrases, but dropping the move joined
    // `standing` and `by` into `standingby`, which matches nothing (#616).
    assert.strictEqual(stripTerminalEscapes('standing\x1b[1Cby', ''), 'standing by');
    assert.strictEqual(stripTerminalEscapes('standing\x1b[2aby', ''), 'standing by');
    assert.strictEqual(stripTerminalEscapes('standing\x9b5Gby', ''), 'standing by');
    assert.strictEqual(stripTerminalEscapes('standing\x1b[`by', ''), 'standing by');
    // A leftward move (CUB) repositions over already-drawn text rather than
    // drawing a gap, so it leaves no trace like every other CSI sequence.
    assert.strictEqual(stripTerminalEscapes('standing\x1b[1Dby', ''), 'standingby');
  });
});

describe('stringifyForTerminal', () => {
  it('escapes DEL and C1 control code points that JSON.stringify leaves raw', () => {
    const out = stringifyForTerminal({ t: 'a\x7fb\x80c\x9bd\x9fe' });
    assert.ok(!/[\x7f-\x9f]/.test(out), 'no raw DEL/C1 code point may remain');
    assert.strictEqual(out, '{"t":"a\\u007fb\\u0080c\\u009bd\\u009fe"}');
  });

  it('escapes bidi controls without changing the parsed value', () => {
    const value = { '\u202akey': 'a\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069z' };
    const out = stringifyForTerminal(value);
    assert.strictEqual(out, '{"\\u202akey":"a\\u202a\\u202b\\u202c\\u202d\\u202e\\u2066\\u2067\\u2068\\u2069z"}');
    assert.deepStrictEqual(JSON.parse(out), value);
  });

  it('round-trips to the same value and keeps C0/ESC escaped', () => {
    const value = { s: '\x1b]0;x\x07\x9b2J\x00plain\u2028', n: [1, null, true] };
    const out = stringifyForTerminal(value, 2);
    assert.ok(!out.includes('\x1b') && !out.includes('\x9b') && !out.includes('\x00'));
    assert.deepStrictEqual(JSON.parse(out), value);
  });

  it('honours the indent argument like JSON.stringify', () => {
    assert.strictEqual(stringifyForTerminal({ a: 1 }, 2), JSON.stringify({ a: 1 }, null, 2));
    assert.strictEqual(stringifyForTerminal([1, 2]), '[1,2]');
  });
});

// Generate sequences by the ECMA-48 byte classes (entry, parameters,
// intermediates, final), independent of the sanitizer's recognisers.
describe('ECMA-48 conformance corpus', () => {
  it('removes complete sequences while preserving surrounding text', () => {
    // Enumerate paths through a small reference grammar state machine.
    type State = 'entry' | 'csiParams' | 'csiIntermediate' | 'escIntermediate' | 'string' | 'done';
    const transitions: Record<State, Array<[string, State]>> = {
      entry: [['\x1b[', 'csiParams'], ['\x9b', 'csiParams'], ['\x1b', 'escIntermediate'], ...['\x1b]', '\x1bP', '\x1b_', '\x1b^', '\x1bX', '\x9d', '\x90', '\x9f', '\x9e', '\x98'].map(intro => [intro, 'string'] as [string, State])],
      csiParams: [['', 'csiIntermediate'], ['1;23', 'csiIntermediate'], ['?25', 'csiIntermediate']],
      csiIntermediate: ['', ' ', ' !'].flatMap(bytes => ['@', 'm', '~', 'C', 'a', 'G', '`'].map(final => [bytes + final, 'done'] as [string, State])),
      escIntermediate: [' ', '#', ' /'].flatMap(bytes => ['0', '8', 'G', '~'].map(final => [bytes + final, 'done'] as [string, State])),
      string: ['\x07', '\x1b\\', '\x9c'].map(end => ['0;payload' + end, 'done']),
      done: [],
    };
    const sequences: string[] = [];
    function generate(state: State, prefix: string): void {
      if (state === 'done') { sequences.push(prefix); return; }
      for (const [bytes, next] of transitions[state]) generate(next, prefix + bytes);
    }
    generate('entry', '');
    // Horizontal cursor moves (CSI finals C/a/G/`) draw a word gap on screen,
    // so they keep a single space even under the no-trace '' replacement the
    // matcher-input path uses (#616); every other sequence vanishes. The
    // introducer prefix separates them from the ESC-intermediate paths, whose
    // finals ('G', '~') overlap but are not cursor moves.
    const csiIntroducer = /^(?:\x1b\[|\x9b)/;
    const horizontalMove = (sequence: string) => csiIntroducer.test(sequence) && /[CaG`]$/.test(sequence);
    for (const sequence of sequences) {
      const gap = horizontalMove(sequence) ? ' ' : '';
      assert.strictEqual(stripTerminalEscapes(`before${sequence}after`, ''), `before${gap}after`, JSON.stringify(sequence));
      assert.strictEqual(stripTerminalEscapes(`before${sequence}after`), 'before after', JSON.stringify(sequence));
    }
  });

  it('does not swallow text between different terminators', () => {
    const input = '\x1b]0;title\x9c I cannot run the tests \x1b]2;x\x07 tail';
    assert.strictEqual(stripTerminalEscapes(input, ''), ' I cannot run the tests  tail');
  });
});

describe('displayWidth', () => {
  it('counts one cell per ASCII character', () => {
    assert.strictEqual(displayWidth(''), 0);
    assert.strictEqual(displayWidth('my-agent'), 8);
  });

  it('counts two cells for CJK, Hangul, kana and fullwidth characters', () => {
    assert.strictEqual(displayWidth('会话'), 4);
    assert.strictEqual(displayWidth('한국'), 4);
    assert.strictEqual(displayWidth('クロード'), 8);
    assert.strictEqual(displayWidth('ＡＢ'), 4);
    assert.strictEqual(displayWidth('\u{20000}'), 2, 'astral CJK extension B is one wide cluster, not two code units');
  });

  it('counts two cells per emoji cluster, including ZWJ sequences, flags and VS16', () => {
    assert.strictEqual(displayWidth('🚀'), 2);
    assert.strictEqual(displayWidth('👩‍💻'), 2);
    assert.strictEqual(displayWidth('🇯🇵'), 2);
    assert.strictEqual(displayWidth('❤️'), 2);
    assert.strictEqual(displayWidth('1️⃣'), 2);
  });

  it('keeps text-presentation symbols at one cell', () => {
    assert.strictEqual(displayWidth('❤'), 1);
    assert.strictEqual(displayWidth('●○'), 2);
  });

  it('adds no width for combining marks or format characters', () => {
    assert.strictEqual(displayWidth('e\u0301'), 1);
    assert.strictEqual(displayWidth('a\u200Bb'), 2);
    assert.strictEqual(displayWidth('\u0301'), 0);
  });

  it('counts a cluster of several marks or format characters as zero cells', () => {
    assert.strictEqual(displayWidth('\u0301\u0308'), 0, 'stacked combining marks are one zero-width cluster');
    assert.strictEqual(displayWidth('\u200D\u200D'), 0, 'adjacent ZWJs are one zero-width cluster');
  });

  it('counts a format-prefixed cluster by its base character, not as zero width', () => {
    // U+0600 ARABIC NUMBER SIGN is a Prepend format character: it joins the
    // following digit into one cluster that still occupies the digit's cell.
    assert.strictEqual(displayWidth('\u0600' + '1'), 1);
  });

  it('is wide only when the cluster starts with a wide code point', () => {
    // U+3099 is a combining mark inside the East Asian Wide range; attached to
    // an ASCII base it widens nothing.
    assert.strictEqual(displayWidth('a\u3099'), 1);
    assert.strictEqual(displayWidth('\u304B\u3099'), 2, 'wide base keeps the cluster wide');
  });
});

describe('padEndDisplay', () => {
  it('pads to the requested number of terminal cells', () => {
    assert.strictEqual(padEndDisplay('ab', 5), 'ab   ');
    assert.strictEqual(padEndDisplay('会话', 6), '会话  ');
    assert.strictEqual(padEndDisplay('🚀', 3), '🚀 ');
  });

  it('leaves text at or beyond the width unchanged', () => {
    assert.strictEqual(padEndDisplay('会话', 4), '会话');
    assert.strictEqual(padEndDisplay('会话会话', 3), '会话会话');
  });
});
